import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCRIPT = [
  {
    interims: ['so can we', 'so can we circle back on'],
    final: 'So can we circle back on that next week?',
  },
  { final: "Sorry, you're on mute again." },
  { final: "Okay, let's take this" },
  { final: 'offline and move on.' },
];

interface Utterance {
  readonly interims?: readonly string[];
  readonly final: string;
}

interface Upstream {
  readonly url: string;
  /** Every keyterm the server asked for, per connection. */
  readonly keytermsSeen: string[][];
  readonly framesReceived: () => number;
  close(): Promise<void>;
}

/**
 * A stand-in for Deepgram's streaming endpoint.
 *
 * The SDK takes a `baseUrl`, so pointing it at a local socket is all it takes to
 * exercise the whole pipeline without a key or a minute of transcription. It
 * only has to emit `Results` events; the SDK handles the rest of the protocol.
 */
async function startUpstream(script: readonly Utterance[]): Promise<Upstream> {
  const keytermsSeen: string[][] = [];
  let framesReceived = 0;

  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));

  server.on('connection', async (socket, request) => {
    keytermsSeen.push(new URL(request.url ?? '/', 'http://x').searchParams.getAll('keyterm'));
    socket.on('message', (_data, isBinary) => {
      if (isBinary) framesReceived += 1;
    });

    const results = (transcript: string, isFinal: boolean) =>
      JSON.stringify({
        type: 'Results',
        is_final: isFinal,
        speech_final: isFinal,
        channel: { alternatives: [{ transcript, confidence: 0.98 }] },
      });

    for (const utterance of script) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (socket.readyState !== socket.OPEN) return;
      for (const interim of utterance.interims ?? []) socket.send(results(interim, false));
      socket.send(results(utterance.final, true));
    }
  });

  const { port } = server.address() as { port: number };

  return {
    url: `ws://127.0.0.1:${port}`,
    keytermsSeen,
    framesReceived: () => framesReceived,
    close: () =>
      new Promise((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0);
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startServer(upstreamUrl: string): Promise<{ port: number; child: ChildProcess }> {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'server.ts'],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        DEEPGRAM_API_KEY: 'fake-key-for-tests',
        DEEPGRAM_BASE_URL: upstreamUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 10_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Meeting Bingo')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => console.error(`[server] ${chunk}`));
  });

  return { port, child };
}

/**
 * Drive one full session and collect everything the server sends back.
 *
 * The close promise is registered up front: on a rejected start message the
 * server hangs up first, and waiting for 'close' after the fact waits forever.
 */
async function runSession(port: number, start: unknown): Promise<Array<Record<string, unknown>>> {
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  const closed = once(client, 'close');
  client.on('error', () => {}); // A server-side hangup is an expected outcome here.

  const received: Array<Record<string, unknown>> = [];
  client.on('message', (data) => received.push(JSON.parse(data.toString())));

  await once(client, 'open');
  client.send(JSON.stringify(start));
  client.send(Buffer.alloc(2560)); // One 80ms frame of silence.

  await new Promise((resolve) => setTimeout(resolve, 400));
  if (client.readyState === WebSocket.OPEN) client.close();

  await closed;
  return received;
}

test('the proxy transcribes, matches and reports square hits', async (t) => {
  let fake: Upstream | undefined;
  let server: { port: number; child: ChildProcess } | undefined;

  t.after(async () => {
    server?.child.kill();
    await fake?.close();
  });

  fake = await startUpstream(SCRIPT);
  server = await startServer(fake.url);

  const received = await runSession(server.port, { type: 'start', deckId: 'remote' });
  const types = received.map((message) => message.type);

  await t.test('hands the browser the deck and confirms the upstream is live', () => {
    assert.ok(types.includes('ready'));
    assert.ok(types.includes('listening'));

    const ready = received.find((m) => m.type === 'ready') as { deck: { id: string; squares: [] } };
    assert.equal(ready.deck.id, 'remote');
    assert.equal(ready.deck.squares.length, 24);
  });

  await t.test('sends all 24 square terms to Deepgram as keyterms', () => {
    assert.equal(fake!.keytermsSeen.length, 1);
    assert.equal(fake!.keytermsSeen[0].length, 24);
    assert.ok(fake!.keytermsSeen[0].includes("you're on mute"));
  });

  await t.test('forwards audio frames upstream', () => {
    assert.equal(fake!.framesReceived(), 1);
  });

  await t.test('pulses on interim results', () => {
    const pulses = received.filter((m) => m.type === 'pulse') as Array<{ pulsing: string[] }>;
    assert.ok(pulses.some((p) => p.pulsing.includes('circle-back')), JSON.stringify(pulses));
  });

  await t.test('stamps squares with the sentence they were heard in', () => {
    const stamps = received.filter((m) => m.type === 'stamp') as Array<{
      newlyStamped: string[];
      hits: Array<{ squareId: string; receipt: string }>;
    }>;

    const stampedIds = stamps.flatMap((s) => s.newlyStamped);
    assert.deepEqual(new Set(stampedIds), new Set(['circle-back', 'on-mute', 'take-this-offline']));

    const receipts = stamps.flatMap((s) => s.hits).map((hit) => hit.receipt);
    assert.ok(
      receipts.includes('So can we circle back on that next week?'),
      JSON.stringify(receipts),
    );
    assert.ok(receipts.includes("Sorry, you're on mute again."), JSON.stringify(receipts));
  });

  await t.test('matches a phrase split across two finals', () => {
    const stamps = received.filter((m) => m.type === 'stamp') as Array<{
      hits: Array<{ squareId: string; receipt: string }>;
    }>;
    const offline = stamps.flatMap((s) => s.hits).find((h) => h.squareId === 'take-this-offline');

    assert.ok(offline, 'expected the cross-boundary phrase to be caught');
    assert.ok(offline.receipt.includes('offline'), offline.receipt);
  });

  await t.test('reports a running tally per square', () => {
    const last = received.filter((m) => m.type === 'stamp').at(-1) as {
      tallies: Record<string, number>;
    };
    assert.equal(last.tallies['circle-back'], 1);
    assert.equal(Object.keys(last.tallies).length, 24);
  });
});

test('a malformed start message is rejected without opening an upstream', async (t) => {
  const fake = await startUpstream([]);
  const server = await startServer(fake.url);
  t.after(async () => {
    server.child.kill();
    await fake.close();
  });

  const received = await runSession(server.port, { type: 'start', deckId: 42 });

  assert.deepEqual(
    received.map((m) => m.type),
    ['error'],
  );
  assert.equal(fake.keytermsSeen.length, 0);
});

test('the speak endpoint validates before spending a text-to-speech call', async (t) => {
  const fake = await startUpstream([]);
  const server = await startServer(fake.url);
  t.after(async () => {
    server.child.kill();
    await fake.close();
  });

  const speak = async (body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  await t.test('refuses an empty script', async () => {
    const { status, body } = await speak({ lines: [] });
    assert.equal(status, 400);
    assert.match(body.error, /between 1 and 30 lines/);
  });

  await t.test('refuses more lines than Aura-2 should be asked for at once', async () => {
    assert.equal((await speak({ lines: Array(31).fill('quick sync') })).status, 400);
  });

  await t.test('refuses a line longer than the per-request character limit', async () => {
    assert.equal((await speak({ lines: ['x'.repeat(1001)] })).status, 400);
  });

  await t.test('refuses a body that is not a script at all', async () => {
    assert.equal((await speak({ text: 'circle back' })).status, 400);
  });
});

test('an unknown deck id is refused', async (t) => {
  const fake = await startUpstream([]);
  const server = await startServer(fake.url);
  t.after(async () => {
    server.child.kill();
    await fake.close();
  });

  const received = await runSession(server.port, { type: 'start', deckId: 'does-not-exist' });

  assert.equal(received[0].type, 'error');
  assert.match(String(received[0].message), /Unknown deck/);
  assert.equal(fake.keytermsSeen.length, 0);
});
