/**
 * Regenerates sample/meeting.wav from sample/script.json using Deepgram TTS.
 *
 *   npm run sample
 *
 * The demo audio is synthesized rather than recorded, which means anyone can
 * change the script and regenerate it on any platform. It also means the sample
 * is Deepgram speaking to Deepgram, which is a reasonable way to show both ends
 * of the API in one file.
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import {
  assertApiKey,
  MAX_LINE_CHARS,
  MAX_SPOKEN_LINES,
  synthesizeMeeting,
  voiceFor,
} from '../deepgram.ts';
import { durationSeconds } from '../wav.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const ScriptSchema = z.object({
  voice: z.record(z.string(), z.string()).optional(),
  lines: z
    .array(
      z.object({
        voice: z.string().optional(),
        text: z.string().trim().min(1).max(MAX_LINE_CHARS),
      }),
    )
    .min(1)
    .max(MAX_SPOKEN_LINES),
});

try {
  assertApiKey();
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const script = ScriptSchema.parse(
  JSON.parse(await readFile(path.join(HERE, 'script.json'), 'utf8')),
);

/** A line's `voice` names a speaker; the script's `voice` map turns it into an Aura-2 voice. */
const lines = script.lines.map((line, index) => ({
  text: line.text,
  voice: (line.voice && script.voice?.[line.voice]) ?? voiceFor(index),
}));

console.log(`Speaking ${lines.length} lines with Aura-2…`);

const wav = await synthesizeMeeting(lines);
const output = path.join(HERE, 'meeting.wav');
await writeFile(output, wav);

console.log(`Wrote ${output} — ${durationSeconds(wav).toFixed(1)}s`);
