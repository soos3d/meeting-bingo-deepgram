/**
 * Loading and validating decks.
 *
 * Two sources, one schema: the JSON files in `decks/`, and whatever a user
 * pastes into the "make your own" box. The pasted kind arrives over the wire
 * and ends up in a Deepgram query string, so it gets validated at this
 * boundary and nowhere later.
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import type { Deck } from './match.ts';
import { SQUARES_PER_DECK } from './public/limits.js';

export { SQUARES_PER_DECK };

/** A deck plus the presentation-only fields the matcher has no use for. */
export type LoadedDeck = Deck & { readonly order: number };

const IdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'ids are lowercase letters, digits and dashes');

const SquareSchema = z.object({
  id: IdSchema,
  term: z.string().trim().min(1).max(80),
  variants: z.array(z.string().trim().min(1).max(80)).max(12).default([]),
});

export const DeckSchema = z
  .object({
    id: IdSchema,
    name: z.string().trim().min(1).max(60),
    /** Position in the deck picker. Lower comes first; ties fall back to name. */
    order: z.number().int().min(0).max(999).default(500),
    squares: z.array(SquareSchema).length(SQUARES_PER_DECK),
  })
  .superRefine((deck, ctx) => {
    const ids = new Set(deck.squares.map((square) => square.id));
    if (ids.size !== deck.squares.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'square ids must be unique' });
    }
  });

/**
 * Read every deck in a directory, keyed by id.
 *
 * Lookups happen against this map rather than the filesystem, so a deck id from
 * the network can never become a path.
 */
export async function loadDecks(dir: string): Promise<Map<string, LoadedDeck>> {
  const entries = await readdir(dir);
  const files = entries.filter((name) => name.endsWith('.json')).sort();

  const loaded = await Promise.all(
    files.map(async (file) => {
      const fullPath = path.join(dir, file);
      return parseDeck(JSON.parse(await readFile(fullPath, 'utf8')), fullPath);
    }),
  );

  if (loaded.length === 0) throw new Error(`No deck files found in ${dir}`);

  const ordered = [...loaded].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  return new Map(ordered.map((deck) => [deck.id, deck]));
}

export function parseDeck(input: unknown, source: string): LoadedDeck {
  const result = DeckSchema.safeParse(input);
  if (result.success) return result.data;

  const detail = result.error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  throw new Error(`Invalid deck in ${source} — ${detail}`);
}

/**
 * Turn 24 pasted lines into a deck. Terms only; a custom deck has no variants
 * until someone writes them by hand in a JSON file.
 */
export function deckFromPhrases(name: string, phrases: readonly string[]): LoadedDeck {
  const squares = phrases.map((term, index) => ({
    id: `${slug(term) || 'square'}-${index}`,
    term: term.trim(),
    variants: [],
  }));

  return parseDeck({ id: 'custom', name, squares }, 'your pasted deck');
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}
