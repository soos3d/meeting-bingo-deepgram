/**
 * WAV containers and the audio format every part of this app agrees on.
 *
 * Nothing here is Deepgram-specific, which is the point of keeping it separate:
 * `deepgram.ts` should read as API usage, not as byte-shuffling.
 *
 * The format itself is a deliberate choice, explained in `deepgram.ts` step 2 —
 * asking Aura-2 for the same encoding Nova-3 expects means no part of this
 * project ever converts audio.
 */

/** 16kHz mono linear16. The browser, the TTS output and the stream all use it. */
export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SAMPLE = 2;

/** Pull the raw samples out of a RIFF/WAVE file by walking its chunks. */
export function pcmFrom(wav: Buffer): Buffer {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Expected a RIFF/WAVE file');
  }

  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'data') return wav.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }

  throw new Error('No data chunk in the WAV');
}

export function wavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // format: PCM
  header.writeUInt16LE(1, 22); // channels
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28); // byte rate
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/** Wrap raw samples in a header, with a beat of silence after each clip. */
export function concatToWav(clips: readonly Buffer[], pauseMs: number): Buffer {
  const pause = Buffer.alloc(Math.round((SAMPLE_RATE * pauseMs) / 1000) * BYTES_PER_SAMPLE);
  const body = Buffer.concat(clips.flatMap((clip) => [clip, pause]));
  return Buffer.concat([wavHeader(body.length), body]);
}

export function durationSeconds(wav: Buffer): number {
  return pcmFrom(wav).length / BYTES_PER_SAMPLE / SAMPLE_RATE;
}
