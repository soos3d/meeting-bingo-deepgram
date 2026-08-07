# Meeting Bingo

A 5×5 bingo card of corporate jargon that fills itself in while you sit in a meeting. Someone
says "let's take that offline" and you get BINGO.

It is also a working reference for the Deepgram SDK. Every line that touches `@deepgram/sdk`
is in [`deepgram.ts`](./deepgram.ts), in the six steps below.

## Try it

```bash
npm install
cp .env.example .env      # paste a free key from console.deepgram.com
npm run verify            # check the key and the whole pipeline against the real API
npm run demo              # the sample meeting, in the browser
npm run dev               # your microphone
```

`npm run verify` prints every square it stamps with the sentence it heard, so you find out
your key works before you find out in a meeting:

```
  3.8s  STAMP  can you hear me       “Can you hear me?”
 16.8s  STAMP  let's park that       “So on the roadmap item, let's park that for now.”
```

`npm test` runs 39 tests with no key and no network. Node 23.6+, no build step.

A bingo card is a list of exact phrases you are hoping to hear, which is what keyterm
prompting takes as input. The game piece is the API parameter.

## 1. The client, and where the key lives

Deepgram authenticates with a header and a browser `WebSocket` cannot set headers, so a page
that connects directly has to ship the key to the client or mint temporary ones. Proxy
instead: browser → your server → Deepgram, with raw PCM as the only thing crossing that
boundary.

```ts
const client = new DeepgramClient({ apiKey });
```

The live socket takes its own `Authorization` argument even though the client already has the
key. The SDK models browser and server the same way, and a browser can't send a header, so
the connect call carries it explicitly.

## 2. The audio contract

Deepgram cannot infer the shape of raw PCM, so `encoding`, `sample_rate` and `channels` must
describe the bytes you actually send. Get one wrong and you get confident nonsense back rather
than an error.

Ask the browser for the rate up front and it resamples for you, no library needed:

```js
// public/audio.js
const context = new AudioContext({ sampleRate: 16000 });
await context.audioWorklet.addModule('/pcm-worklet.js');
```

The worklet buffers 128-sample render quanta into 80ms frames and converts float32 to int16.
An AudioWorklet only runs while it's connected to the destination, which catches most people
once: connect it through a zero-gain node, or your microphone echoes out of your speakers.

## 3. Keyterm prompting

`keyterm` biases decoding toward phrases you name up front. It is the difference between
"let's take this off line" and "let's take this offline" on a noisy call, and it is the
cheapest accuracy win for any domain with vocabulary a general model has never seen: product
names, SKUs, drug names, ticker symbols, internal acronyms.

Pass an array and the SDK emits one repeated parameter per entry, up to 100 terms and 500
tokens:

```ts
keyterm: ['circle back', "you're on mute", 'low hanging fruit']
// ?keyterm=circle+back&keyterm=you%27re+on+mute&keyterm=low+hanging+fruit
```

The SDK saves you from the first two of these, but they're what you'll hit hand-rolling it:

- **Weights don't exist here.** `keyterm=offline:0.15` is the old `keywords` syntax.
- **Comma-separated lists don't error, they just don't work.** One parameter per term.
- **Over 500 tokens returns an error,** not a truncation, so `keytermsFor` budgets and drops
  the tail rather than letting the connection fail.

## 4. Opening a live stream

Streaming has no config message. Everything is set once, at connect time, and is immutable for
the life of the connection. The SDK turns these arguments into query parameters on the socket
URL, which is worth knowing when you read the network tab or the REST docs.

```ts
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
  reconnectAttempts: 0,
});
```

| Parameter | Why this value |
|---|---|
| `model=nova-3` | Keyterm prompting needs Nova-3 (or Flux). On Nova-2 you get the older `keywords`. |
| `interim_results='true'` | The fast, revisable results (step 5). A string, not a boolean: these are query-string flags and the SDK types them as what goes on the wire. |
| `endpointing=300` | Milliseconds of silence before an utterance is called done. The default is 10ms, tuned for voice bots that must barge in fast. A meeting wants 300–500ms. |
| `smart_format` / `punctuate` | Real punctuation and casing. This app quotes transcripts back at you, so it matters more than usual. |
| `mip_opt_out=true` | Opt this request out of model-improvement retention. |
| `reconnectAttempts=0` | Defaults to **30**, so a bad key or a revoked project becomes a slow silent hang instead of an error. Pick a number that matches whether your app can meaningfully continue. |

Two more things the SDK won't do for you. Ten seconds of silence with no keepalive and
Deepgram closes with `NET-0001`, and a meeting has plenty of ten-second gaps:

```ts
setInterval(() => {
  if (live.readyState === OPEN) live.sendKeepAlive({ type: 'KeepAlive' });
}, 5_000);
```

And `sendCloseStream` tells Deepgram to flush unprocessed audio and return the last results
before hanging up. Dropping the socket loses the tail of whatever was being said.

## 5. Interim results are a UI primitive

`is_final` false means fast and revisable, and the text will change; true means that segment is
settled and will never be revised. `speech_final` true means the speaker actually paused. You
get `is_final` without it when someone stops mid-thought, so buffer finals and flush on
`speech_final` if you need whole utterances.

Most demos throw the interims away and print the finals. That's a waste, because `is_final`
maps cleanly onto two UI states nobody bothers to distinguish: *maybe* and *committed*.

```ts
// server.ts
onTranscript: (text, isFinal) => {
  // Interim: fast, revisable, nothing recorded. The square pulses.
  if (!isFinal) return send({ type: 'pulse', ...tracker.onInterim(text) });

  // Final: settled. Stamp it for good, with the sentence it came from.
  send({ type: 'stamp', ...tracker.onFinal(text) });
},
```

An interim match pulses a square with a dashed outline and records nothing. When the final
arrives it stamps for good, and any square that was pulsing but isn't in the final quietly
fades. The same shape works for a live caption that firms up, a search box that commits, a
form field that validates.

Routing is unremarkable, because the SDK hands you parsed, typed events:

```ts
if (message.type !== 'Results') return;

const text = message.channel?.alternatives?.[0]?.transcript;
if (typeof text !== 'string' || text.trim() === '') return;

handlers.onTranscript(text, message.is_final === true);
```

Two things bite anyway. `Results` is not the only event on the socket: `Metadata` arrives on
close, and `SpeechStarted` and `UtteranceEnd` show up depending on your parameters. And empty
transcripts arrive constantly during silence, so filter them or your UI will flicker.

## 6. Speaking text back with Aura-2

Type some jargon into **"Write a meeting for it to hear"** and Aura-2 says it into the same
capture path the microphone uses, so Nova-3 hears it back. No meeting required.

```ts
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
format step 2 sends upstream, so nothing in this project ever converts audio. Aura-2 caps a
request at 2000 characters, which is why the server speaks line by line, rotating voices so a
script reads as several people. `npm run sample` uses the same path to regenerate
`sample/meeting.wav`, which is why the demo is reproducible anywhere instead of shipping a
recording.

This is `speak.v1` with Aura-2, which is GA. The newer
[Flux TTS](https://developers.deepgram.com/docs/flux-tts/overview) is streaming-first and aimed
at voice agents, but it's Early Access and its own docs say the API surface may change.

## Matching a phrase across a stream

Three traps, none of them Deepgram's fault, all of them yours to handle:

- **Phrases straddle final boundaries.** "Let's take this" arrives in one final and "offline"
  in the next. Carry the last few words forward, sized to the longest phrase in your vocabulary.
- **That carry window will double-count you.** A phrase sitting entirely inside the carry gets
  counted again next round. `match.ts` only counts hits whose `wordEnd` reaches into the new
  text. Exact tallies, bounded memory, no dedup heuristics.
- **Normalizing destroys your ability to quote.** Lowercase and strip punctuation into a new
  string and you can no longer point back at the original sentence, which is the whole appeal
  of a receipt. `match.ts` tokenizes into words that each remember their span in the raw text.

## Did keyterms actually help?

Tick **"Run a second Nova-3 stream with no keyterms"** and the same frames fan out to two
connections. Only the keyterm one drives the card; the other scores a shadow card you never
see. From the CLI, `npm run verify -- --shadow`. On the bundled sample:

```
squares stamped       17 of 24
without keyterms      17 squares (17 with)
keyterms won          nothing on this audio
```

Nothing. Nova-3 landed all seventeen without being told what to listen for, twice in a row. The
sample is clean Aura-2 speech, one speaker at a time, no crosstalk, no accents, every phrase
common English. Close to the best case for Nova-3 alone, so there's very little room for a
prompt to add anything.

Keyterm prompting earns its keep in the opposite conditions: laptop mics, crosstalk, accents,
and above all vocabulary the model has never seen. "Circle back" is not that. Your product
names, SKUs and internal acronyms are. Put twenty-four of your own proper nouns in a deck and
run it against a real call.

## Make it yours

Anywhere you know in advance which words matter, hand them to Nova-3 up front and pair the
interim-pulse / final-commit split with whatever your version of a square is. Drop a JSON file
in `decks/` with exactly 24 squares:

```json
{
  "id": "remote",
  "name": "Remote Meetings",
  "squares": [
    { "id": "circle-back", "term": "circle back", "variants": ["circling back", "loop back"] }
  ]
}
```

`term` becomes a keyterm and the square's label. `variants` stay local to the matcher, for the
conjugations Deepgram renders faithfully but a literal match would miss, and they're kept out
of the prompt because near-duplicates spend budget without buying much. Zod validates at load,
so a malformed deck fails at startup with the field name rather than halfway through a meeting.

## Before you run this in a real meeting

- **Your audio goes to Deepgram.** Browser → the server on your machine → Deepgram.
- **The API key never reaches the browser,** and nothing is written to disk. No audio file, no
  transcript log, no database.
- **Every request sends `mip_opt_out`.** Self-serve accounts are enrolled in the
  [Model Improvement Program](https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program)
  by default, which persists a fraction of audio for training. Check the pricing note before
  copying that into something high-volume.
- **The other people in the meeting have not agreed to any of this.** Consent laws vary. The
  polite move is to say something.

## What's in the box

```
deepgram.ts   every Deepgram call, in six steps        start here
server.ts     http + websocket relay                   the API key lives here
match.ts      normalize, match, receipts, tallies      the part worth testing
decks.ts      deck loading and validation
public/       card render, mic capture, stamps, share card
sample/       the demo meeting, and the script that generates it
```

`test/server.test.ts` points the SDK's `baseUrl` at a local WebSocket that emits `Results`
events. Twenty-five lines, and enough to test keyterm injection, interim pulses, final stamps
and phrases spanning a boundary with no key and no minutes spent. Worth copying for any API
you'd rather not hit in CI.

`npm run typecheck` earns its keep even with no build step: the SDK types `interim_results`,
`smart_format` and `punctuate` as the strings that go on the wire rather than as booleans, and
passing `true` works at runtime while being quietly wrong.

MIT.
