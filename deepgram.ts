/**
 * Every line in this project that talks to Deepgram.
 *
 * Nothing else imports `@deepgram/sdk`. If you are here to learn the API rather
 * than to read a bingo game, this is the only file you need — the six steps
 * below are the same six sections in the README.
 *
 *   1. The client, and where the API key lives
 *   2. The audio contract
 *   3. Keyterm prompting, and its budget
 *   4. Opening a live stream — the connect arguments are the configuration
 *   5. Interim results are a UI primitive
 *   6. Speaking text back with Aura-2
 */

import { DeepgramClient, type listen } from '@deepgram/sdk';

import type { Deck } from './match.ts';
import { concatToWav, pcmFrom, SAMPLE_RATE } from './wav.ts';
import { MAX_LINE_CHARS, MAX_SPOKEN_LINES } from './public/limits.js';

export { MAX_LINE_CHARS, MAX_SPOKEN_LINES };

// ------------------------------------------- 1. the client, and the key

/**
 * The key is read once, here, and never leaves the server.
 *
 * A browser `WebSocket` cannot set request headers, so a page that talks to
 * Deepgram directly has to ship the key to the client or mint temporary ones.
 * Proxying through your own server is simpler and strictly safer, which is why
 * `server.ts` relays audio instead of handing the browser a connection.
 */
const apiKey = process.env.DEEPGRAM_API_KEY ?? '';

/**
 * Call this at startup. Entry points check it before doing anything else so a
 * missing key prints one actionable line instead of a stack trace from
 * whichever request happened to run first.
 */
export function assertApiKey(): void {
  if (apiKey) return;
  throw new Error(
    'DEEPGRAM_API_KEY is not set.\n' +
      'Copy .env.example to .env and paste a free key from https://console.deepgram.com',
  );
}

/**
 * Overridable so the integration test can point the SDK at a local stand-in.
 * The SDK joins `/v1/listen` onto this, so it is a base URL, not a full one.
 */
const baseUrl = process.env.DEEPGRAM_BASE_URL;

const client = new DeepgramClient({ apiKey, ...(baseUrl ? { baseUrl } : {}) });

// -------------------------------------------------- 2. the audio contract

/**
 * Deepgram cannot infer the shape of raw PCM, so `encoding`, `sample_rate` and
 * `channels` have to describe the bytes you actually send. Get one wrong and you
 * get confident nonsense back rather than an error.
 *
 * Asking Aura-2 for this same format in step 6 means nothing in this project
 * ever resamples or converts audio. Picking that pair deliberately makes a whole
 * class of bugs impossible.
 */
const AUDIO = {
  encoding: 'linear16',
  sample_rate: SAMPLE_RATE,
  channels: 1,
} as const;

// ------------------------------------------------- 3. keyterm prompting

/** Deepgram allows 500 tokens of keyterm prompt. Stay comfortably under it. */
const KEYTERM_WORD_BUDGET = 400;

/**
 * The `keyterm` values for a deck, trimmed to the prompt budget.
 *
 * Over-budget returns an error rather than a truncation, so a wordy custom deck
 * would fail the connection outright. Dropping the tail is the better failure.
 * Twenty-four squares costs roughly 60 tokens, so this only ever bites on a
 * deck someone wrote by hand to be difficult.
 *
 * Only the square *terms* go to Deepgram. The hand-written variants in the deck
 * files ("circling back", "loop back") stay local to `match.ts`: they exist to
 * catch conjugations in the transcript, and padding the prompt with
 * near-duplicates spends budget without buying accuracy.
 */
export function keytermsFor(deck: Deck): { keyterms: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  let words = 0;

  for (const square of deck.squares) {
    const cost = square.term.split(/\s+/).length;
    if (words + cost > KEYTERM_WORD_BUDGET) {
      dropped.push(square.term);
      continue;
    }
    kept.push(square.term);
    words += cost;
  }

  return { keyterms: kept, dropped };
}

// --------------------------------------------- 4. opening a live stream

/** Deepgram drops a stream that goes quiet for 10s. Nudge it well inside that. */
const KEEPALIVE_MS = 5_000;

/** Frames buffered while the socket is still opening (~2s of audio). */
const MAX_PENDING_FRAMES = 25;

/** WebSocket readyState. The SDK re-exports the standard numbers. */
const OPEN = 1;

export interface LiveHandlers {
  /** `isFinal` false means fast and revisable; true means settled. Step 5. */
  onTranscript(text: string, isFinal: boolean): void;
  onOpen?(): void;
  onFailure(message: string): void;
}

export interface LiveStream {
  send(frame: Buffer): void;
  close(): void;
}

/**
 * Open a Nova-3 stream biased toward `keyterms`.
 *
 * Streaming has no config message: everything is set once, at connect time, and
 * is immutable for the life of the connection. The SDK turns these arguments
 * into query parameters on the socket URL, which is worth knowing when you read
 * the network tab or the docs.
 *
 * Returns a handle synchronously and buffers frames until the socket opens, so
 * callers never have to think about the connecting window.
 */
export function openLiveTranscription(
  keyterms: readonly string[],
  handlers: LiveHandlers,
): LiveStream {
  let socket: Awaited<ReturnType<typeof client.listen.v1.connect>> | null = null;
  let pending: Buffer[] = [];
  let keepAlive: NodeJS.Timeout | undefined;
  let closed = false;

  const stopKeepAlive = () => {
    clearInterval(keepAlive);
    keepAlive = undefined;
  };

  client.listen.v1
    .connect({
      model: 'nova-3', // Keyterm prompting needs Nova-3. On Nova-2 you get the older `keywords`.
      language: 'en',
      ...AUDIO,
      // These three are query-string flags, so the SDK types them as the
      // strings that actually go on the wire, not as booleans.
      interim_results: 'true', // The fast, revisable results. Step 5.
      smart_format: 'true',
      punctuate: 'true',
      // Milliseconds of silence before an utterance is called done. The default
      // is 10ms, tuned for voice bots that must barge in fast. A meeting has
      // natural pauses, so 300-500ms tracks it far better.
      endpointing: 300,
      // Self-serve accounts join the Model Improvement Program by default, which
      // persists a fraction of audio for training. A bingo card is not worth
      // anyone's meeting audio, so opt out per request.
      mip_opt_out: true,
      // One array, one repeated `keyterm=` parameter per entry. Not a
      // comma-separated list, which fails silently, and no `term:weight`
      // syntax, which belongs to the older `keywords` parameter.
      keyterm: [...keyterms],
      // The WS handshake needs the key as a header. The client's `apiKey` covers
      // REST calls (step 6) but the socket takes its own, because browsers
      // cannot set headers and the SDK models both environments the same way.
      Authorization: `Token ${apiKey}`,
      // The SDK will otherwise silently retry a dead connection 30 times, which
      // turns a bad key or a revoked project into a slow hang instead of an
      // error. Fail loudly and let the caller decide.
      reconnectAttempts: 0,
    })
    .then((live) => {
      if (closed) return live.close();
      socket = live;

      live.on('open', () => {
        for (const frame of pending) live.sendMedia(frame);
        pending = [];
        keepAlive = setInterval(() => {
          if (live.readyState === OPEN) live.sendKeepAlive({ type: 'KeepAlive' });
        }, KEEPALIVE_MS);
        handlers.onOpen?.();
      });

      live.on('message', (message) => routeResult(message, handlers));

      live.on('error', (error: Error) => {
        handlers.onFailure(`Deepgram connection failed: ${error.message}`);
      });

      live.on('close', (event) => {
        stopKeepAlive();
        if (closed) return;
        if (event.code !== 1000 && event.code !== 1005) {
          handlers.onFailure(`Deepgram closed the stream (${event.code})`);
        }
      });

      live.connect();
    })
    .catch((error: Error) => {
      handlers.onFailure(`Could not reach Deepgram: ${error.message}`);
    });

  return {
    send(frame) {
      // Buffer until the socket is genuinely OPEN, not merely created. The
      // send methods throw rather than queue, and there is a real window
      // between `connect()` resolving and the handshake completing.
      if (socket?.readyState === OPEN) {
        socket.sendMedia(frame);
      } else if (pending.length < MAX_PENDING_FRAMES) {
        pending = [...pending, frame];
      }
    },

    /**
     * `CloseStream` tells Deepgram to flush any audio it has not processed yet
     * and return the last results before hanging up. Dropping the socket
     * instead loses the tail of whatever was being said.
     */
    close() {
      closed = true;
      stopKeepAlive();
      pending = [];
      if (!socket) return;
      if (socket.readyState === OPEN) socket.sendCloseStream({ type: 'CloseStream' });
      socket.close();
    },
  };
}

// ------------------------------------- 5. interim results are a UI primitive

/**
 * Turn one socket event into a transcript, or drop it.
 *
 * This is the part most worth stealing. Every result carries `is_final`: false
 * means fast and revisable, and the text *will* change; true means that segment
 * is settled and will never be revised. Most demos throw the interims away and
 * print the finals, which wastes the more interesting half — `is_final` maps
 * cleanly onto two UI states nobody bothers to distinguish: *maybe* and
 * *committed*.
 *
 * Here, an interim match pulses a square with a dashed outline and records
 * nothing; a final stamps it for good. A square that was pulsing but is missing
 * from the final quietly fades. The interface feels alive and never lies.
 *
 * (There is also `speech_final`, which means the speaker actually paused. You
 * get `is_final` without it when someone stops mid-thought, so buffer finals and
 * flush on `speech_final` if you need whole utterances. This app doesn't.)
 */
function routeResult(
  message:
    | listen.ListenV1Results
    | listen.ListenV1Metadata
    | listen.ListenV1UtteranceEnd
    | listen.ListenV1SpeechStarted,
  handlers: LiveHandlers,
): void {
  // `Results` is not the only event on this socket. `Metadata` arrives on close,
  // and `SpeechStarted` / `UtteranceEnd` show up depending on your parameters.
  // Match on the type rather than assuming every frame is a transcript.
  if (message.type !== 'Results') return;

  const text = message.channel?.alternatives?.[0]?.transcript;
  // Empty transcripts arrive constantly during silence. Filter them or your UI
  // will flicker.
  if (typeof text !== 'string' || text.trim() === '') return;

  handlers.onTranscript(text, message.is_final === true);
}

// ------------------------------------------------ 6. text to speech

/**
 * The SDK types `model` as the published voice catalogue. Any Aura-2 voice name
 * is valid and the list grows, so a script may name one this build has never
 * heard of; the API is the authority, not the union.
 */
type SpeakModel = Parameters<typeof client.speak.v1.audio.generate>[0]['model'];

/** Silence between lines, so it sounds like turn-taking rather than one voice. */
const PAUSE_MS = 550;

/**
 * Distinct enough to read as different people in a meeting. Any Aura-2 voice
 * works — the catalogue is at developers.deepgram.com/docs/tts-models.
 */
export const MEETING_VOICES = ['thalia', 'orion', 'luna'] as const;

export interface SpokenLine {
  readonly text: string;
  /** An Aura-2 voice name. Defaults to rotating through MEETING_VOICES. */
  readonly voice?: string;
}

export function voiceFor(index: number): string {
  return MEETING_VOICES[index % MEETING_VOICES.length];
}

/** Speak one line and return its raw samples. */
async function speak(text: string, voice: string): Promise<Buffer> {
  try {
    const response = await client.speak.v1.audio.generate({
      text,
      model: `aura-2-${voice}-en` as SpeakModel,
      // The same format step 2 sends upstream, so nothing converts anything.
      encoding: 'linear16',
      container: 'wav',
      sample_rate: SAMPLE_RATE,
      mip_opt_out: true,
    });

    return pcmFrom(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    throw new Error(`Aura-2 failed for voice "${voice}": ${(error as Error).message}`);
  }
}

/**
 * Speak every line and stitch the results into one WAV.
 *
 * This closes the loop: Aura-2 says the jargon, the browser plays it into the
 * same capture path the microphone uses, and Nova-3 hears it back. Type a
 * meeting, watch the card fill in, no microphone required.
 */
export async function synthesizeMeeting(lines: readonly SpokenLine[]): Promise<Buffer> {
  if (lines.length === 0) throw new Error('Nothing to say');

  const clips = await Promise.all(
    lines.map((line, index) => speak(line.text, line.voice ?? voiceFor(index))),
  );

  return concatToWav(clips, PAUSE_MS);
}
