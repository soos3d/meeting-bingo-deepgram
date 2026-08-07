/**
 * The back end: a static file server and a WebSocket relay.
 *
 * Audio goes browser -> here -> Deepgram, never browser -> Deepgram, so the API
 * key stays on this machine. Transcripts come back here, get matched against the
 * deck, and only square hits and their receipts go to the browser.
 *
 * Every Deepgram call this file makes lives in `deepgram.ts`.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';

import { createTracker, type Deck, type Tracker } from './match.ts';
import { DeckSchema, deckFromPhrases, loadDecks, SQUARES_PER_DECK } from './decks.ts';
import {
  assertApiKey,
  keytermsFor,
  openLiveTranscription,
  synthesizeMeeting,
  voiceFor,
  MAX_LINE_CHARS,
  MAX_SPOKEN_LINES,
  type LiveStream,
} from './deepgram.ts';
import { durationSeconds } from './wav.ts';
import { readJsonBody, resolveInside, safeJson, serveFile, serveJson } from './http.ts';

try {
  assertApiKey();
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const SAMPLE_DIR = path.join(ROOT, 'sample');

const PORT = Number(process.env.PORT ?? 3000);

const SpeakRequestSchema = z.object({
  /** One spoken line per entry. Voices rotate so it sounds like a meeting. */
  lines: z.array(z.string().trim().min(1).max(MAX_LINE_CHARS)).min(1).max(MAX_SPOKEN_LINES),
});

const CustomDeckRequestSchema = z.object({
  name: z.string().trim().min(1).max(60).default('Your Deck'),
  phrases: z.array(z.string().trim().min(1).max(80)).length(SQUARES_PER_DECK),
});

const StartMessageSchema = z.union([
  z.object({
    type: z.literal('start'),
    deckId: z.string().min(1).max(64),
    shadow: z.boolean().default(false),
  }),
  z.object({
    type: z.literal('start'),
    customDeck: DeckSchema,
    shadow: z.boolean().default(false),
  }),
]);

const decks = await loadDecks(path.join(ROOT, 'decks'));

// ---------------------------------------------------------------- http

async function handleCustomDeck(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = CustomDeckRequestSchema.safeParse(await readJsonBody(req));
  if (!parsed.success) {
    return serveJson(res, 400, {
      error: `Paste exactly ${SQUARES_PER_DECK} phrases, one per line, each under 80 characters.`,
    });
  }

  try {
    serveJson(res, 200, deckFromPhrases(parsed.data.name, parsed.data.phrases));
  } catch (error) {
    serveJson(res, 400, { error: (error as Error).message });
  }
}

/**
 * Speak a written meeting with Aura-2 and hand back a WAV.
 *
 * The browser then plays it into the same capture path the microphone uses, so
 * you can type jargon, hear Deepgram say it, and watch Deepgram hear it back.
 */
async function handleSpeak(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = SpeakRequestSchema.safeParse(await readJsonBody(req));
  if (!parsed.success) {
    return serveJson(res, 400, {
      error: `Write between 1 and ${MAX_SPOKEN_LINES} lines, each under ${MAX_LINE_CHARS} characters.`,
    });
  }

  try {
    const wav = await synthesizeMeeting(
      parsed.data.lines.map((text, index) => ({ text, voice: voiceFor(index) })),
    );

    const count = parsed.data.lines.length;
    console.log(
      `[bingo] spoke ${count} line${count === 1 ? '' : 's'} (${durationSeconds(wav).toFixed(1)}s)`,
    );
    res.writeHead(200, {
      'content-type': 'audio/wav',
      'content-length': wav.length,
      'cache-control': 'no-store',
    });
    res.end(wav);
  } catch (error) {
    console.error(`[bingo] text-to-speech failed: ${(error as Error).message}`);
    serveJson(res, 502, { error: `Could not synthesize audio: ${(error as Error).message}` });
  }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/api/speak' && req.method === 'POST') {
    return handleSpeak(req, res);
  }

  if (pathname === '/api/decks/custom' && req.method === 'POST') {
    return handleCustomDeck(req, res);
  }

  if (pathname === '/api/decks') {
    return serveJson(
      res,
      200,
      [...decks.values()].map((deck) => ({ id: deck.id, name: deck.name })),
    );
  }

  if (pathname.startsWith('/api/decks/')) {
    const deck = decks.get(decodeURIComponent(pathname.slice('/api/decks/'.length)));
    return deck ? serveJson(res, 200, deck) : serveJson(res, 404, { error: 'Unknown deck' });
  }

  const target = pathname.startsWith('/sample/')
    ? resolveInside(SAMPLE_DIR, pathname.slice('/sample'.length))
    : resolveInside(PUBLIC_DIR, pathname === '/' ? '/index.html' : pathname);

  if (target && (await serveFile(res, target))) return;

  serveJson(res, 404, { error: 'Not found' });
}

// ------------------------------------------------------------- session

interface Session {
  handleFrame(frame: Buffer): void;
  close(): void;
}

/**
 * One browser tab's listening session.
 *
 * The shadow tracker is the A/B: identical audio to a second Nova-3 connection
 * with no keyterms, driving a card nobody sees, so the summary can say what
 * keyterm prompting was worth.
 */
function startSession(client: WebSocket, deck: Deck, wantShadow: boolean): Session {
  const send = (message: unknown) => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  };

  const fail = (message: string) => {
    send({ type: 'error', message });
    client.close();
  };

  const tracker = createTracker(deck);
  const { keyterms, dropped } = keytermsFor(deck);
  if (dropped.length > 0) {
    console.warn(`[bingo] keyterm budget exceeded, dropped: ${dropped.join(', ')}`);
  }

  const primary = openLiveTranscription(keyterms, {
    onOpen: () => send({ type: 'listening', keyterms: keyterms.length }),
    onFailure: fail,
    onTranscript: (text, isFinal) => {
      // Interim: fast, revisable, nothing recorded. The square pulses.
      if (!isFinal) return send({ type: 'pulse', ...tracker.onInterim(text) });

      // Final: settled. Stamp it for good, with the sentence it came from.
      send({ type: 'stamp', ...tracker.onFinal(text) });
    },
  });

  const shadow = wantShadow ? startShadow(deck, send) : null;

  return {
    handleFrame(frame) {
      primary.send(frame);
      shadow?.send(frame);
    },
    close() {
      primary.close();
      shadow?.close();
    },
  };
}

/** A second connection with no keyterms, scoring the same audio in silence. */
function startShadow(deck: Deck, send: (message: unknown) => void): LiveStream {
  const tracker: Tracker = createTracker(deck);

  return openLiveTranscription([], {
    onFailure: (message) => console.warn(`[bingo] shadow: ${message}`),
    onTranscript: (text, isFinal) => {
      if (!isFinal) return;
      const update = tracker.onFinal(text);
      if (update.newlyStamped.length > 0) {
        send({ type: 'shadow', stamped: tracker.state().stamped });
      }
    },
  });
}

function resolveDeck(start: z.infer<typeof StartMessageSchema>): Deck {
  if ('customDeck' in start) return start.customDeck;

  const deck = decks.get(start.deckId);
  if (!deck) throw new Error(`Unknown deck "${start.deckId}"`);
  return deck;
}

function handleConnection(client: WebSocket): void {
  let session: Session | null = null;

  client.on('message', (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      session?.handleFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      return;
    }

    if (session) return; // Already started; ignore repeat control messages.

    const parsed = StartMessageSchema.safeParse(safeJson(data.toString()));
    if (!parsed.success) {
      client.send(JSON.stringify({ type: 'error', message: 'Malformed start message' }));
      client.close();
      return;
    }

    try {
      const deck = resolveDeck(parsed.data);
      client.send(JSON.stringify({ type: 'ready', deck }));
      session = startSession(client, deck, parsed.data.shadow);
    } catch (error) {
      client.send(JSON.stringify({ type: 'error', message: (error as Error).message }));
      client.close();
    }
  });

  client.on('close', () => {
    session?.close();
    session = null;
  });

  client.on('error', (error: Error) => {
    console.warn(`[bingo] client socket error: ${error.message}`);
  });
}

// ---------------------------------------------------------------- boot

const server = createServer((req, res) => {
  handleRequest(req, res).catch((error: Error) => {
    console.error(`[bingo] ${req.method} ${req.url} failed:`, error.message);
    if (!res.headersSent) serveJson(res, 500, { error: 'Internal error' });
  });
});

new WebSocketServer({ server }).on('connection', handleConnection);

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  const wantsDemo = process.argv.includes('--open-demo');

  console.log(`Meeting Bingo — ${url}`);
  console.log(`${decks.size} decks, ${SQUARES_PER_DECK} squares each`);
  if (wantsDemo) openBrowser(`${url}/?demo=1`);
});

function openBrowser(url: string): void {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  spawn(command, [url], { detached: true, stdio: 'ignore', shell: process.platform === 'win32' })
    .on('error', () => console.log(`Open ${url} in your browser.`))
    .unref();
}

export {};
