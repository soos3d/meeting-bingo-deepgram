/**
 * Phrase matching for bingo squares against a live transcript.
 *
 * Two things make this less trivial than a substring search:
 *
 * 1. Receipts. Showing the sentence a square was stamped from means mapping a
 *    match back to the *original* text, punctuation and capitals intact. So we
 *    tokenize into words that each remember where they came from, match over
 *    the normalized words, and slice the raw string using the remembered spans.
 *
 * 2. Tallies. Squares stamp once but keep counting, and Deepgram phrases can
 *    straddle the boundary between two finals. We carry the tail of the last
 *    final forward so boundary-spanning phrases still match, and only count a
 *    hit that reaches into the new text — otherwise every phrase near a
 *    boundary would be counted twice.
 */

/** How many words of context to show on either side of a hit in a receipt. */
const RECEIPT_CONTEXT_WORDS = 6;

const WORD_CHAR = /[\p{L}\p{N}]/u;
const APOSTROPHES = new Set(["'", '’', 'ʼ']);

export interface Square {
  readonly id: string;
  readonly term: string;
  readonly variants: readonly string[];
}

export interface Deck {
  readonly id: string;
  readonly name: string;
  readonly squares: readonly Square[];
}

/** A word, plus the span it occupies in the raw text it came from. */
export interface Token {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

export interface Hit {
  readonly squareId: string;
  /** The literal term or variant that matched, as written in the deck. */
  readonly phrase: string;
  readonly wordStart: number;
  readonly wordEnd: number;
}

export interface CountedHit {
  readonly squareId: string;
  readonly phrase: string;
  readonly receipt: string;
}

export interface FinalUpdate {
  readonly hits: readonly CountedHit[];
  readonly newlyStamped: readonly string[];
  readonly tallies: Readonly<Record<string, number>>;
}

export interface InterimUpdate {
  readonly pulsing: readonly string[];
}

export interface TrackerState {
  readonly stamped: readonly string[];
  readonly tallies: Readonly<Record<string, number>>;
}

export interface Tracker {
  onInterim(raw: string): InterimUpdate;
  onFinal(raw: string): FinalUpdate;
  state(): TrackerState;
}

interface CompiledPhrase {
  readonly squareId: string;
  readonly phrase: string;
  readonly words: readonly string[];
}

interface CompiledDeck {
  readonly phrases: readonly CompiledPhrase[];
  readonly squareIds: readonly string[];
  readonly longestPhraseWords: number;
}

/**
 * Split raw text into normalized words that remember their original span.
 *
 * Lowercases, drops apostrophes so "you're" and "youre" are the same word, and
 * treats every other non-alphanumeric character as a separator — which is why
 * "double-click" matches the square "double click".
 */
export function tokenize(raw: string): Token[] {
  const tokens: Token[] = [];
  let word = '';
  let start = 0;
  let end = 0;

  const flush = () => {
    if (word.length > 0) {
      tokens.push({ word, start, end });
      word = '';
    }
  };

  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i];

    if (APOSTROPHES.has(char)) continue;

    const lower = char.toLowerCase();
    if (WORD_CHAR.test(lower)) {
      if (word.length === 0) start = i;
      word += lower;
      end = i + 1;
      continue;
    }

    flush();
  }

  flush();
  return tokens;
}

/** Normalize a deck phrase into the same word form `tokenize` produces. */
export function normalizePhrase(phrase: string): string[] {
  return tokenize(phrase).map((token) => token.word);
}

export function compileDeck(deck: Deck): CompiledDeck {
  const phrases = deck.squares.flatMap((square) =>
    [square.term, ...square.variants]
      .map((phrase) => ({
        squareId: square.id,
        phrase,
        words: normalizePhrase(phrase),
      }))
      .filter((compiled) => compiled.words.length > 0),
  );

  return {
    phrases,
    squareIds: deck.squares.map((square) => square.id),
    longestPhraseWords: phrases.reduce((max, p) => Math.max(max, p.words.length), 1),
  };
}

function matchesAt(tokens: readonly Token[], at: number, words: readonly string[]): boolean {
  if (at + words.length > tokens.length) return false;
  return words.every((word, offset) => tokens[at + offset].word === word);
}

/**
 * Every occurrence of every deck phrase, in reading order.
 *
 * Within one square, overlapping matches collapse to the longest — "circle back
 * around" is one hit, not also a "circle back". Across squares they don't: two
 * squares are allowed to fire on the same words.
 */
function findInCompiled(tokens: readonly Token[], compiled: CompiledDeck): Hit[] {
  const bySquare = new Map<string, Hit[]>();

  for (const { squareId, phrase, words } of compiled.phrases) {
    for (let at = 0; at + words.length <= tokens.length; at += 1) {
      if (!matchesAt(tokens, at, words)) continue;
      const hit: Hit = { squareId, phrase, wordStart: at, wordEnd: at + words.length };
      bySquare.set(squareId, [...(bySquare.get(squareId) ?? []), hit]);
    }
  }

  const deduped = [...bySquare.values()].flatMap(dropOverlaps);
  return deduped.sort((a, b) => a.wordStart - b.wordStart || a.wordEnd - b.wordEnd);
}

/** Greedy longest-first pass so one square counts overlapping text once. */
function dropOverlaps(hits: readonly Hit[]): Hit[] {
  const ordered = [...hits].sort(
    (a, b) => a.wordStart - b.wordStart || b.wordEnd - a.wordEnd,
  );

  return ordered.reduce<Hit[]>((kept, hit) => {
    const previousEnd = kept.length > 0 ? kept[kept.length - 1].wordEnd : 0;
    return hit.wordStart >= previousEnd ? [...kept, hit] : kept;
  }, []);
}

export function findHits(tokens: readonly Token[], deck: Deck): Hit[] {
  return findInCompiled(tokens, compileDeck(deck));
}

/**
 * Quote the original sentence around a hit, with an ellipsis where it was cut.
 *
 * The window is a word count, but sentence boundaries win over it. Without that
 * a receipt drags in the tail of whatever was said before — technically true
 * context, reads like a bug — and loses the question mark that made the quote
 * funny.
 */
export function extractReceipt(
  raw: string,
  tokens: readonly Token[],
  hit: Hit,
  contextWords: number = RECEIPT_CONTEXT_WORDS,
): string {
  if (tokens.length === 0) return '';

  const first = Math.max(0, hit.wordStart - contextWords);
  const last = Math.min(tokens.length - 1, hit.wordEnd - 1 + contextWords);

  const lead = raw.slice(tokens[first].start, tokens[hit.wordStart].start);
  const brokeBefore = lastSentenceBreak(lead);
  const start = brokeBefore === null ? tokens[first].start : tokens[first].start + brokeBefore;

  // Scan as far as the next word outside the window, so punctuation hanging off
  // the final word of the quote still counts.
  const trailFrom = tokens[hit.wordEnd - 1].end;
  const trailLimit = last + 1 < tokens.length ? tokens[last + 1].start : raw.length;
  const brokeAfter = firstSentenceBreak(raw.slice(trailFrom, trailLimit));
  const end = brokeAfter === null ? tokens[last].end : trailFrom + brokeAfter;

  const prefix = brokeBefore === null && first > 0 ? '…' : '';
  const suffix = brokeAfter === null && last < tokens.length - 1 ? '…' : '';

  return `${prefix}${raw.slice(start, end).trim()}${suffix}`;
}

/** Offset just past the last sentence terminator in `text`, if there is one. */
function lastSentenceBreak(text: string): number | null {
  const matches = [...text.matchAll(/[.?!]+\s+/g)];
  const final = matches.at(-1);
  return final ? final.index + final[0].length : null;
}

/** Offset just past the first sentence terminator in `text`, if there is one. */
function firstSentenceBreak(text: string): number | null {
  const match = text.match(/[.?!]+(?=\s|$)/);
  return match?.index === undefined ? null : match.index + match[0].length;
}

export function createTracker(deck: Deck): Tracker {
  const compiled = compileDeck(deck);
  const carryWords = Math.max(0, compiled.longestPhraseWords - 1);

  let carryRaw = '';
  let carryTokens = 0;
  let stamped: string[] = [];
  let tallies: Record<string, number> = Object.fromEntries(
    compiled.squareIds.map((id) => [id, 0]),
  );

  const withCarry = (raw: string): string => (carryRaw ? `${carryRaw} ${raw}` : raw);

  /** Hits reaching into the new text. Anything wholly inside the carry already counted. */
  const freshHits = (tokens: readonly Token[]): Hit[] =>
    findInCompiled(tokens, compiled).filter((hit) => hit.wordEnd > carryTokens);

  const advanceCarry = (combined: string, tokens: readonly Token[]) => {
    const keep = Math.min(carryWords, tokens.length);
    carryTokens = keep;
    carryRaw = keep === 0 ? '' : combined.slice(tokens[tokens.length - keep].start);
  };

  return {
    onInterim(raw) {
      const tokens = tokenize(withCarry(raw));
      const pulsing = freshHits(tokens)
        .map((hit) => hit.squareId)
        .filter((id) => !stamped.includes(id));

      return { pulsing: [...new Set(pulsing)] };
    },

    onFinal(raw) {
      const combined = withCarry(raw);
      const tokens = tokenize(combined);
      const hits = freshHits(tokens);

      const nextTallies = { ...tallies };
      const newlyStamped: string[] = [];

      for (const hit of hits) {
        nextTallies[hit.squareId] = (nextTallies[hit.squareId] ?? 0) + 1;
        if (!stamped.includes(hit.squareId) && !newlyStamped.includes(hit.squareId)) {
          newlyStamped.push(hit.squareId);
        }
      }

      tallies = nextTallies;
      stamped = [...stamped, ...newlyStamped];
      advanceCarry(combined, tokens);

      return {
        hits: hits.map((hit) => ({
          squareId: hit.squareId,
          phrase: hit.phrase,
          receipt: extractReceipt(combined, tokens, hit),
        })),
        newlyStamped,
        tallies: { ...nextTallies },
      };
    },

    state() {
      return { stamped: [...stamped], tallies: { ...tallies } };
    },
  };
}
