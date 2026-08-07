/**
 * The static file server and request helpers.
 *
 * Ordinary plumbing, kept out of `server.ts` so the interesting part of that
 * file is the Deepgram session rather than a MIME table.
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2',
};

export function serveJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Resolve a URL path inside a directory, refusing anything that escapes it. */
export function resolveInside(dir: string, urlPath: string): string | null {
  const resolved = path.resolve(dir, `.${path.posix.normalize(urlPath)}`);
  const prefix = `${path.resolve(dir)}${path.sep}`;
  return resolved.startsWith(prefix) ? resolved : null;
}

export async function serveFile(res: ServerResponse, filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;

    res.writeHead(200, {
      'content-type': MIME_TYPES[path.extname(filePath)] ?? 'application/octet-stream',
      'content-length': info.size,
      'cache-control': 'no-cache',
    });
    createReadStream(filePath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

/** Read a JSON request body, with a cap so a stray upload can't fill memory. */
export async function readJsonBody(
  req: IncomingMessage,
  limitBytes = 16_384,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('Request body too large');
    chunks.push(chunk as Buffer);
  }

  return safeJson(Buffer.concat(chunks).toString('utf8'));
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
