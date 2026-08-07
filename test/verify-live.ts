/**
 * Checks your key and the whole pipeline against the real Deepgram API.
 *
 *   npm run verify              # keyterms on
 *   npm run verify -- --shadow  # also run the no-keyterm stream, to compare
 *
 * Streams sample/meeting.wav through server.ts at realtime pace and prints what
 * Nova-3 heard, which squares stamped, and the receipt for each. Costs about a
 * minute of transcription. If this passes, the browser will work.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import type { Deck } from '../match.ts';
import { pcmFrom } from '../wav.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 80ms of 16kHz mono int16, matching what the browser's worklet emits. */
const FRAME_BYTES = 2560;
const FRAME_MS = 80;
/** How long to keep listening after the audio ends, for the last finals. */
const DRAIN_MS = 3_000;

const withShadow = process.argv.includes('--shadow');

const startedAt = Date.now();
const stamp = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`.padStart(6);

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0);
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startServer(port: number): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['--env-file=.env', '--disable-warning=ExperimentalWarning', 'server.ts'],
    { cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[server] ${chunk}`));

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 10_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Meeting Bingo')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  return child;
}

const port = await freePort();
const server = await startServer(port);

const client = new WebSocket(`ws://127.0.0.1:${port}`);
const closed = once(client, 'close');
client.on('error', (error: Error) => console.error(`socket error: ${error.message}`));
await once(client, 'open');

let deck: Deck | null = null;
let reachedDeepgram = false;
let pulseCount = 0;
let tallies: Record<string, number> = {};
let shadowStamped: readonly string[] = [];
const stamped: string[] = [];
const failures: string[] = [];

const termFor = (squareId: string) =>
  deck?.squares.find((square) => square.id === squareId)?.term ?? squareId;

client.on('message', (raw) => {
  const message = JSON.parse(raw.toString());

  if (message.type === 'ready') {
    deck = message.deck;
    console.log(`${stamp()}  deck "${deck!.name}", ${deck!.squares.length} squares`);
  } else if (message.type === 'listening') {
    reachedDeepgram = true;
    console.log(`${stamp()}  connected — Deepgram accepted ${message.keyterms} keyterms\n`);
  } else if (message.type === 'pulse') {
    if (message.pulsing.length > 0) pulseCount += 1;
  } else if (message.type === 'shadow') {
    shadowStamped = message.stamped;
  } else if (message.type === 'stamp') {
    tallies = message.tallies;
    for (const hit of message.hits) {
      // `newlyStamped` is per message, so track locally: two hits on the same
      // square inside one final are one stamp and one repeat, not two stamps.
      const isNew = !stamped.includes(hit.squareId);
      if (isNew) stamped.push(hit.squareId);
      console.log(
        `${stamp()}  ${isNew ? 'STAMP ' : 'again '} ${termFor(hit.squareId).padEnd(30)} “${hit.receipt}”`,
      );
    }
  } else if (message.type === 'error') {
    failures.push(message.message);
    console.error(`${stamp()}  ERROR: ${message.message}`);
  }
});

client.send(JSON.stringify({ type: 'start', deckId: 'remote', shadow: withShadow }));

const pcm = pcmFrom(await readFile(path.join(ROOT, 'sample', 'meeting.wav')));
const frames = Math.floor(pcm.length / FRAME_BYTES);
console.log(
  `streaming ${((frames * FRAME_MS) / 1000).toFixed(0)}s of audio at realtime pace` +
    `${withShadow ? ', to two Nova-3 connections' : ''}…\n`,
);

for (let i = 0; i < frames && client.readyState === WebSocket.OPEN; i += 1) {
  client.send(pcm.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES));
  await new Promise((resolve) => setTimeout(resolve, FRAME_MS));
}

await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
client.close();
await closed;
server.kill();

const unique = [...new Set(stamped)];
const top = Object.entries(tallies)
  .filter(([, count]) => count > 0)
  .sort((a, b) => b[1] - a[1])
  .slice(0, 3);

console.log(`\n${'─'.repeat(74)}`);
console.log(`reached Deepgram      ${reachedDeepgram ? 'yes' : 'NO'}`);
console.log(`interim pulses        ${pulseCount}`);
console.log(`squares stamped       ${unique.length} of 24`);
console.log(`                      ${unique.map(termFor).join(', ')}`);
console.log(`top offenders         ${top.map(([id, n]) => `${termFor(id)} ×${n}`).join(', ')}`);
if (withShadow) {
  const missed = unique.filter((id) => !shadowStamped.includes(id));
  console.log(`without keyterms      ${shadowStamped.length} squares (${unique.length} with)`);
  console.log(
    `keyterms won          ${missed.length === 0 ? 'nothing on this audio' : missed.map(termFor).join(', ')}`,
  );
}
console.log('─'.repeat(74));

const ok = reachedDeepgram && unique.length > 0 && failures.length === 0;
console.log(ok ? 'Your key works and the pipeline is live.' : 'Something is wrong — see above.');
process.exit(ok ? 0 : 1);
