# Meeting Bingo

A 5×5 bingo card of corporate jargon that fills itself in while you sit in a meeting.
Open the page, hit listen, leave it in a tab. Squares stamp themselves as people say them.
Someone says "let's take that offline" and you get BINGO.

It is also a working reference for Deepgram: a key-safe streaming proxy, keyterm prompting,
interim-versus-final handling, and Aura-2 speaking the audio that Nova-3 then hears back.

Every line that talks to Deepgram lives in one file, [`deepgram.ts`](./deepgram.ts), in six
numbered sections. They are the six sections below. If you are here to learn the API rather
than to read a bingo game, that file is the whole thing — 347 lines, one dependency.

## Try it

```bash
npm install
cp .env.example .env      # paste a free key from console.deepgram.com — no credit card, $200 credit
npm run verify            # check the key and the whole pipeline, ~1 min of audio
npm run demo              # the sample meeting, real Nova-3, in the browser
npm run dev               # your microphone, real Nova-3
```

`npm run verify` streams the sample meeting through the server to the real API and prints
every square it stamps with the sentence it heard, so you find out your key works before
you find out in a meeting:

```
  3.8s  STAMP  can you hear me                “Can you hear me?”
 10.1s  STAMP  can everyone see my screen     “Can everyone see my screen?”
 16.8s  STAMP  let's park that                “So on the roadmap item, let's park that for now.”
 25.1s  STAMP  low hanging fruit              “I do think there's some low hanging fruit in the migration.”
```

`npm test` needs no key and no network — it runs the matcher and the whole proxy against a
local stand-in. Node 23.6 or newer. No build step, no ffmpeg, no Docker.

## Can I run this in a real meeting?

Worth answering before you click allow-microphone.

- **Your audio goes to Deepgram.** That's what does the transcription. It travels browser →
  the server on your machine → Deepgram.
- **The API key never reaches the browser.** See the next section; it's the first thing the
  architecture is for.
- **Nothing is written to disk.** No audio file, no transcript log, no database. The server
  holds a rolling window of a few words in memory and drops it as it goes.
- **Every request sends `mip_opt_out`.** Self-serve Deepgram accounts are enrolled in the
  [Model Improvement Program](https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program)
  by default, which persists a fraction of audio for training. This opts out per request, on
  both the transcription and the text-to-speech side. Check the pricing note in Deepgram's
  docs before you copy that setting into something high-volume. Deepgram still keeps limited
  data for support; their [data security page](https://deepgram.com/data-security) has the
  details.
- **The other people in the meeting have not agreed to any of this.** That's your call, not
  the software's. Consent laws vary. The polite move is to say something.

---

## How the Deepgram part works

The joke and the demo are the same object. A bingo card is a list of exact phrases you are
hoping to hear, which is exactly what keyterm prompting takes as input. The game piece is
the API parameter.

```
browser mic ──► your server ──────────► Deepgram Nova-3
 AudioWorklet    holds the key           listen.v1.connect({
 16kHz linear16  injects keyterms          model: 'nova-3',
 80ms frames                               keyterm: ['circle back', …×24],
                                         })
                 ◄──── transcripts ─────
   square hit ◄── match.ts
   + receipt
```

### 1. The key never touches the browser

Deepgram authenticates with a header, and a browser `WebSocket` cannot set headers. Every
tutorial that connects straight from the page therefore ships the key to the client, or
hands out temporary keys. Proxying is simpler and strictly safer: the browser talks to
your server, your server talks to Deepgram.

```ts
// deepgram.ts, step 1
const client = new DeepgramClient({ apiKey });
```

The browser sends raw PCM frames over its own socket; the server relays them upstream
untouched. Audio is the only thing crossing that boundary. This also means the browser
never learns which model you're on, what your keyterms are, or what you're paying.

One wrinkle worth knowing: the live socket takes its own `Authorization` argument even
though the client already has the key. The SDK models browser and server the same way, and
a browser can't send a header, so the connect call carries it explicitly.

### 2. The connect arguments *are* the configuration

Streaming has no config message. Everything is set once, at connect time, and is immutable
for the life of the connection. The SDK turns these arguments into query parameters on the
socket URL, which is worth knowing when you read the network tab or the REST docs.

```ts
// deepgram.ts, step 4
const socket = await client.listen.v1.connect({
  model: 'nova-3',
  language: 'en',
  encoding: 'linear16',
  sample_rate: 16000,
  channels: 1,
  interim_results: 'true',
  smart_format: 'true',
  punctuate: 'true',
  endpointing: 300,
  mip_opt_out: true,
  keyterm: [...keyterms],
  Authorization: `Token ${apiKey}`,
});
```

| Parameter | Why this value |
|---|---|
| `model=nova-3` | Keyterm prompting needs Nova-3 (or Flux). On Nova-2 you get the older `keywords`. |
| `language=en` | A choice, not a constraint. Nova-3 keyterms work monolingual and multilingual; change this and rewrite the decks. |
| `encoding` / `sample_rate` / `channels` | Must describe the bytes you actually send. Deepgram cannot infer them from raw PCM. |
| `interim_results='true'` | Turns on the fast, revisable results. Section 4. A string, not a boolean — these are query-string flags and the SDK types them as what goes on the wire. |
| `endpointing=300` | Milliseconds of silence before an utterance is called done. The default is 10ms, tuned for voice bots that must barge in fast. For a meeting, 300–500ms tracks natural pauses. |
| `smart_format` / `punctuate` | Real punctuation and casing. This app quotes transcripts back at you, so it matters more than usual. |
| `mip_opt_out=true` | Opt this request out of model-improvement retention. |

### 3. Keyterm prompting

`keyterm` biases decoding toward phrases you name up front. It is the difference between
"let's take this off line" and "let's take this offline" on a noisy call, and it is the
cheapest accuracy win available to any domain with vocabulary a general model has never
seen: product names, SKUs, drug names, ticker symbols, your own company's acronyms.

Pass an array and the SDK emits one repeated parameter per entry, up to 100 terms and 500
tokens total:

```ts
keyterm: ['circle back', "you're on mute", 'low hanging fruit']
// ?keyterm=circle+back&keyterm=you%27re+on+mute&keyterm=low+hanging+fruit
```

Three things the docs are right to warn about. The SDK saves you from the first two, but
they're worth knowing because they're what you'll hit hand-rolling it or debugging someone
else's integration:

- **Weights don't exist here.** `keyterm=offline:0.15` is the old `keywords` syntax. Not
  supported.
- **Comma-separated lists don't error, they just don't work.**
  `keyterm=circle back,quick sync` boosts nothing. One parameter per term.
- **Over 500 tokens returns an error,** not a truncation. Twenty-four bingo squares costs
  around 60 tokens, so there is enormous headroom. A custom deck of long phrases could
  still reach it, which is why `keytermsFor` budgets and drops the tail rather than letting
  the connection fail.

Note that this app sends the 24 square *terms* and keeps the hand-written variants
("circling back", "loop back") local to the matcher. Padding the prompt with near-duplicates
spends budget without buying much; keyterms are for the canonical phrase.

### 4. Interim results are a UI primitive

This is the part most worth stealing. Every result carries two flags:

- `is_final` — false means fast and revisable, and the text will change. True means that
  segment is settled and will never be revised.
- `speech_final` — true means the speaker paused, so the utterance is over. You get
  `is_final: true` *without* it when someone stops mid-thought, which is why you buffer
  finals and flush on `speech_final` if you need whole utterances.

Most demos throw the interims away and print the finals. That's a waste, because
`is_final` maps cleanly onto two UI states nobody bothers to distinguish: *maybe* and
*committed*.

```ts
// server.ts
onTranscript: (text, isFinal) => {
  // Interim: fast, revisable, nothing recorded. The square pulses.
  if (!isFinal) return send({ type: 'pulse', ...tracker.onInterim(text) });

  // Final: settled. Stamp it for good, with the sentence it came from.
  send({ type: 'stamp', ...tracker.onFinal(text) });
},
```

An interim match makes a square pulse with a dashed outline. Nothing is recorded. When the
final arrives, a confirmed match stamps the square for good with a rotation and a
synthesized thunk, and any square that was pulsing but *isn't* in the final quietly fades
out. The interface feels alive and never lies to you. The same shape works for a live
caption that firms up, a search box that commits, a form field that validates.

The SDK hands you parsed, typed events, so routing is unremarkable:

```ts
// deepgram.ts, step 5
if (message.type !== 'Results') return;

const text = message.channel?.alternatives?.[0]?.transcript;
if (typeof text !== 'string' || text.trim() === '') return;

handlers.onTranscript(text, message.is_final === true);
```

Two things that bite anyway. `Results` is not the only event on the socket — `Metadata`
arrives on close, and `SpeechStarted` and `UtteranceEnd` show up depending on your
parameters, so match on `type` rather than assuming every frame is a transcript. And empty
transcripts arrive constantly during silence; filter them or your UI will flicker.

### 5. Closing the loop with text-to-speech

Open **"Write a meeting for it to hear"**, type some jargon, and hit Speak. Aura-2 says it,
the audio goes into the same capture path the microphone uses, and Nova-3 hears it back.
Your words come out the other end as stamped squares with receipts, no microphone and no
meeting required.

It's one call. Text in, WAV out:

```ts
// deepgram.ts, step 6
const response = await client.speak.v1.audio.generate({
  text,
  model: `aura-2-${voice}-en`,
  encoding: 'linear16',
  container: 'wav',
  sample_rate: 16000,
  mip_opt_out: true,
});

const wav = Buffer.from(await response.arrayBuffer());
```

Asking for `linear16` at 16000 in a `wav` container means the output is already exactly the
format the STT side wants, so nothing in this project ever converts audio. Pick that pair
deliberately and a whole class of resampling bugs never happens.

Each line gets a different voice from `MEETING_VOICES`, rotating, so a script reads as
several people rather than one narrator. There are around ninety Aura-2 voices; swap the
three in `deepgram.ts` for whichever you like. Aura-2 caps a request at 2000 characters,
which is why the server speaks line by line and stitches the PCM together.

This is also how `sample/meeting.wav` is made — `npm run sample` reads `sample/script.json`
and speaks it. The committed sample is Deepgram talking to Deepgram, which is both a
reasonable way to show the two APIs together and the reason the demo is reproducible
anywhere instead of depending on some platform's built-in voice.

A note on which endpoint: this uses `speak.v1` with Aura-2, which is GA. Deepgram's newer
[Flux TTS](https://developers.deepgram.com/docs/flux-tts/overview) is streaming-first, aimed
at voice agents where latency to first byte matters. It's Early Access and its own docs say
the API surface and voice catalogue may change, so for a repo people clone, the stable
endpoint is the better default.

### 6. Getting audio into the right shape

Deepgram wants what you told it you'd send. The browser makes this easy if you let it:

```js
// public/audio.js — ask for 16kHz and the browser resamples for you
const SAMPLE_RATE = 16000;

const context = new AudioContext({ sampleRate: SAMPLE_RATE });
await context.audioWorklet.addModule('/pcm-worklet.js');
```

No hand-rolled resampler, no library. The AudioWorklet then buffers 128-sample render
quanta into 80ms frames and converts float32 to int16:

```js
// public/pcm-worklet.js
const clamped = Math.max(-1, Math.min(1, samples[i]));
pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
```

One more thing that isn't obvious: an AudioWorklet only runs while it's connected to the
destination. Connect it through a zero-gain node, or your microphone echoes out of your
speakers.

---

## Six things that cost me time

**1. Silence kills the connection.** Ten seconds with no audio and no keepalive and
Deepgram closes with `NET-0001`. A meeting has plenty of ten-second gaps. The SDK does not
do this for you — send `KeepAlive` on a timer well inside the window:

```ts
// deepgram.ts, step 4
/** Deepgram drops a stream that goes quiet for 10s. Nudge it well inside that. */
const KEEPALIVE_MS = 5_000;

keepAlive = setInterval(() => {
  if (live.readyState === OPEN) live.sendKeepAlive({ type: 'KeepAlive' });
}, KEEPALIVE_MS);
```

**2. Close the stream properly.** `sendCloseStream` tells Deepgram to flush any unprocessed
audio and return the last results before hanging up. Dropping the socket instead loses the
tail of whatever was being said.

**3. The SDK retries thirty times by default.** `reconnectAttempts` defaults to 30, so a
bad key, a revoked project or a network that isn't coming back turns into a slow silent
hang instead of an error. This is the single most surprising thing in the migration, and
it's invisible until you deliberately break your key:

```ts
// deepgram.ts, step 4
reconnectAttempts: 0,
```

Zero is right for this app because a dropped stream should surface in the UI. Pick a number
that matches whether your app can meaningfully continue.

**4. Phrases straddle final boundaries.** "Let's take this" arrives in one final and
"offline" in the next. Match each final in isolation and you miss it. The fix is to carry
the last few words forward, sized to the longest phrase in your vocabulary.

**5. The carry window will double-count you.** This one is a genuine trap. Once you're
matching `carry + newFinal`, a phrase that sat entirely inside the carry gets counted again
on the next round. `match.ts` only counts hits that reach into the new text:

```ts
/** Hits reaching into the new text. Anything wholly inside the carry already counted. */
const freshHits = (tokens: readonly Token[]): Hit[] =>
  findInCompiled(tokens, compiled).filter((hit) => hit.wordEnd > carryTokens);
```

Anything ending inside the carry was already counted. Exact tallies, bounded memory, no
deduplication heuristics.

**6. Normalizing destroys your ability to quote.** The best feature in this app is the
receipt: when a square stamps, it shows the real sentence it heard, punctuation and capitals
intact. If you lowercase and strip punctuation into a new string to match against, you can
no longer point back at the original. So `match.ts` tokenizes into words that each remember
their span in the raw text:

```ts
export interface Token {
  readonly word: string;  // normalized
  readonly start: number; // offset in the original
  readonly end: number;
}
```

A match at word indices `i..j` maps straight back to exact characters. Thirty extra lines,
and it's what makes the quotes trustworthy. Sentence boundaries then beat the word window,
so a receipt never drags in the tail of the previous utterance or loses the question mark
that made it funny.

## Showing whether the feature actually did something

Tick **"Run a second Nova-3 stream with no keyterms"** and the same audio frames fan out to
two connections. Only the keyterm one drives the card; the other scores a shadow card you
never see. The share card then prints what the second one missed.

Run it yourself with `npm run verify -- --shadow`. On the bundled sample:

```
squares stamped       17 of 24
without keyterms      17 squares (17 with)
keyterms won          nothing on this audio
```

Nothing. Nova-3 landed every one of those seventeen squares without being told what to
listen for, twice in a row.

That is the honest result and it belongs here rather than in a drawer. The sample is clean
Aura-2 speech at a steady pace, one speaker at a time, no crosstalk, no accents, and every
phrase is common English a general model has heard a million times. That is close to the
best case for Nova-3 on its own, so there is very little room for a prompt to add anything.

Keyterm prompting earns its keep in the opposite conditions: laptop mics, crosstalk,
accents, and above all vocabulary the model has never seen. "Circle back" is not that.
Your product names, SKUs, drug names and internal acronyms are, and that is where the gap
opens up. If you want to see it, put twenty-four of your own proper nouns in a deck and run
this against a real call.

The mechanism is one extra socket and one counter. It is worth stealing for any feature
people otherwise take on faith — including, as here, when it tells you the feature bought
you nothing on the audio you happened to test.

## Build something with this

The interesting part generalizes immediately. Anywhere you know in advance which words
matter, hand them to Nova-3 up front, and pair the interim-pulse / final-commit split with
whatever your version of a square is. That gets you an interface that feels instant and
still never lies about what it heard.

Swap `decks/remote.json` for:

- **Your product vocabulary.** SKUs, feature names, the acronym only your company uses.
  This is the actual production use case, and a bingo card is a good way to see it work.
- **A support-call checklist** that ticks itself when the agent says the required
  disclosures.
- **A language drill** that lights up when you land the phrase you were practising.
- **A D&D session tracker**, because someone will say "roll for initiative".

Everything you'd change lives in a JSON file. Drop one in `decks/` with an `id`, a `name`,
an optional `order` for the picker, and exactly 24 squares:

```json
{
  "id": "remote",
  "name": "Remote Meetings",
  "order": 0,
  "squares": [
    {
      "id": "circle-back",
      "term": "circle back",
      "variants": ["circling back", "circle back around", "loop back"]
    }
  ]
}
```

`term` becomes a keyterm and the square's label. `variants` stay local to the matcher, for
the conjugations Deepgram will render faithfully but a literal match would miss. Zod
validates the file at load, so a malformed deck fails at startup with the field name rather
than halfway through a meeting. To try one without a file, use **"Make your own deck"** on
the page and paste 24 lines.

## What's in the box

```
deepgram.ts   every Deepgram call, in six steps        start here
server.ts     http + websocket relay                   the API key lives here
match.ts      normalize, match, receipts, tallies      the part worth testing
decks.ts      deck loading and validation
http.ts       static files and request helpers
wav.ts        RIFF assembly and the audio format
public/       card render, mic capture, stamps, share card
decks/        four decks, plain JSON
sample/       the demo meeting, and the script that generates it
test/         39 tests
```

```bash
npm test              # the matcher, and the proxy end to end — no key needed
npm run typecheck     # tsc --noEmit; nothing is ever emitted, Node strips types itself
npm run test:coverage # match.ts sits at 100% lines
npm run verify        # the real API, for when you want to be sure
npm run sample        # regenerate sample/meeting.wav from sample/script.json, via Aura-2
```

There is still no build step: Node 23 runs the `.ts` files directly by stripping types, and
`tsconfig.json` exists only so editors and `npm run typecheck` can see them. It earns its
keep — the SDK types `interim_results`, `smart_format` and `punctuate` as the strings that
go on the wire rather than as booleans, and passing `true` works at runtime while being
quietly wrong. Nothing but a typechecker catches that.

The split is deliberate: `npm test` never touches the network, so it runs in CI and on a
plane. `npm run verify` is the one that spends money, and you run it when you actually
want to know.

`test/server.test.ts` points the SDK's `baseUrl` at a local WebSocket that emits `Results`
events. That's about twenty-five lines, and it's enough to test the whole pipeline —
keyterm injection, interim pulses, final stamps, phrases spanning a boundary — with no key
and no minutes spent. Worth copying for any API you'd rather not hit in CI.

The sample meeting is Aura-2 rather than a real recording, deliberately: edit
`sample/script.json`, run `npm run sample`, and you have new audio on any platform. Drop
your own 16kHz mono wav at `sample/meeting.wav` and the demo picks that up instead.

## License

MIT.
