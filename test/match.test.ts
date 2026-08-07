import test from 'node:test';
import assert from 'node:assert/strict';

import {
  tokenize,
  findHits,
  extractReceipt,
  createTracker,
  type Deck,
} from '../match.ts';

const deck = (...squares: Array<{ term: string; variants?: string[] }>): Deck => ({
  id: 'test',
  name: 'Test',
  squares: squares.map((s, i) => ({
    id: `s${i}`,
    term: s.term,
    variants: s.variants ?? [],
  })),
});

test('tokenize lowercases and records raw spans', () => {
  const raw = 'Circle Back, please.';
  const tokens = tokenize(raw);

  assert.deepEqual(
    tokens.map((t) => t.word),
    ['circle', 'back', 'please'],
  );
  assert.equal(raw.slice(tokens[0].start, tokens[0].end), 'Circle');
  assert.equal(raw.slice(tokens[1].start, tokens[1].end), 'Back');
  assert.equal(raw.slice(tokens[2].start, tokens[2].end), 'please');
});

test('tokenize strips apostrophes inside words but keeps span over the original', () => {
  const raw = "You're on mute";
  const tokens = tokenize(raw);

  assert.deepEqual(
    tokens.map((t) => t.word),
    ['youre', 'on', 'mute'],
  );
  assert.equal(raw.slice(tokens[0].start, tokens[0].end), "You're");
});

test('tokenize treats a curly apostrophe the same as a straight one', () => {
  assert.deepEqual(
    tokenize('you’re on mute').map((t) => t.word),
    ['youre', 'on', 'mute'],
  );
});

test('tokenize splits hyphenated words so "double-click" matches "double click"', () => {
  assert.deepEqual(
    tokenize('double-click into that').map((t) => t.word),
    ['double', 'click', 'into', 'that'],
  );
});

test('tokenize keeps digits attached to letters', () => {
  assert.deepEqual(
    tokenize('a 10x return, AI-native').map((t) => t.word),
    ['a', '10x', 'return', 'ai', 'native'],
  );
});

test('findHits matches a multi-word phrase across punctuation', () => {
  const d = deck({ term: 'circle back' });
  const hits = findHits(tokenize('So, can we circle -- back on this?'), d);

  assert.equal(hits.length, 1);
  assert.equal(hits[0].squareId, 's0');
  assert.equal(hits[0].phrase, 'circle back');
});

test('findHits respects word boundaries and does not match inside a longer word', () => {
  const d = deck({ term: 'ping' });
  assert.deepEqual(findHits(tokenize('everyone was sleeping through it'), d), []);
});

test('findHits matches hand-written variants', () => {
  const d = deck({ term: 'circle back', variants: ['circling back', 'loop back'] });
  const hits = findHits(tokenize('circling back on the loop back thing'), d);

  assert.deepEqual(
    hits.map((h) => h.phrase),
    ['circling back', 'loop back'],
  );
});

test('findHits prefers the longest phrase and does not count it twice for one square', () => {
  const d = deck({ term: 'circle back', variants: ['circle back around'] });
  const hits = findHits(tokenize('let me circle back around to that'), d);

  assert.equal(hits.length, 1);
  assert.equal(hits[0].phrase, 'circle back around');
});

test('findHits reports every separate occurrence', () => {
  const d = deck({ term: 'quick sync' });
  const hits = findHits(tokenize('a quick sync then another quick sync'), d);

  assert.equal(hits.length, 2);
  assert.ok(hits[0].wordStart < hits[1].wordStart);
});

test('two different squares may both hit overlapping text', () => {
  const d = deck({ term: 'take this offline' }, { term: 'this offline' });
  const hits = findHits(tokenize('lets take this offline'), d);

  assert.deepEqual(new Set(hits.map((h) => h.squareId)), new Set(['s0', 's1']));
});

test('extractReceipt quotes the original text with its punctuation and case', () => {
  const raw = 'Sorry, You’re on mute again — classic.';
  const tokens = tokenize(raw);
  const d = deck({ term: "you're on mute" });
  const [hit] = findHits(tokens, d);

  const receipt = extractReceipt(raw, tokens, hit, 2);
  assert.ok(receipt.includes('You’re on mute'), receipt);
  assert.ok(receipt.startsWith('Sorry'), receipt);
});

test('extractReceipt trims to a context window on long text', () => {
  const raw = `${'filler '.repeat(40)}quick sync ${'filler '.repeat(40)}`.trim();
  const tokens = tokenize(raw);
  const [hit] = findHits(tokens, deck({ term: 'quick sync' }));

  const receipt = extractReceipt(raw, tokens, hit, 3);
  assert.ok(receipt.length < 100, receipt);
  assert.ok(receipt.includes('quick sync'), receipt);
  assert.ok(receipt.startsWith('…'), receipt);
  assert.ok(receipt.endsWith('…'), receipt);
});

test('extractReceipt keeps the punctuation that ends the sentence', () => {
  const raw = 'So can we circle back on that next week? Anyway.';
  const tokens = tokenize(raw);
  const [hit] = findHits(tokens, deck({ term: 'circle back' }));

  assert.equal(extractReceipt(raw, tokens, hit), 'So can we circle back on that next week?');
});

test('extractReceipt does not reach back into the previous sentence', () => {
  const raw = "…on that next week? Sorry, you're on mute again.";
  const tokens = tokenize(raw);
  const [hit] = findHits(tokens, deck({ term: "you're on mute" }));

  assert.equal(extractReceipt(raw, tokens, hit), "Sorry, you're on mute again.");
});

test('tracker stamps a square once but keeps counting it', () => {
  const tracker = createTracker(deck({ term: 'quick sync' }));

  const first = tracker.onFinal('can we do a quick sync');
  assert.deepEqual(first.newlyStamped, ['s0']);
  assert.equal(first.tallies.s0, 1);

  const second = tracker.onFinal('another quick sync please');
  assert.deepEqual(second.newlyStamped, []);
  assert.equal(second.tallies.s0, 2);
});

test('tracker counts two occurrences inside a single final', () => {
  const tracker = createTracker(deck({ term: 'quick sync' }));
  const result = tracker.onFinal('a quick sync after the quick sync');

  assert.equal(result.tallies.s0, 2);
  assert.equal(result.hits.length, 2);
});

test('tracker matches a phrase split across two finals', () => {
  const tracker = createTracker(deck({ term: "let's take this offline" }));

  assert.deepEqual(tracker.onFinal('okay so lets take this').newlyStamped, []);
  assert.deepEqual(tracker.onFinal('offline if that works').newlyStamped, ['s0']);
});

test('tracker does not double count a phrase that sat in the carry window', () => {
  const tracker = createTracker(deck({ term: 'circle back' }));

  assert.equal(tracker.onFinal('we should circle back').tallies.s0, 1);
  assert.equal(tracker.onFinal('on that next week').tallies.s0, 1);
});

test('tracker receipt spans the boundary between two finals', () => {
  const tracker = createTracker(deck({ term: "let's take this offline" }));

  tracker.onFinal('Okay so let’s take this');
  const result = tracker.onFinal('offline if that works.');

  assert.ok(result.hits[0].receipt.includes('take this'), result.hits[0].receipt);
  assert.ok(result.hits[0].receipt.includes('offline'), result.hits[0].receipt);
});

test('interim results pulse without stamping or counting', () => {
  const tracker = createTracker(deck({ term: 'quick sync' }));

  const interim = tracker.onInterim('can we do a quick sync');
  assert.deepEqual(interim.pulsing, ['s0']);
  assert.deepEqual(tracker.state().stamped, []);
  assert.equal(tracker.state().tallies.s0, 0);
});

test('a pulsing square that the final drops leaves no trace', () => {
  const tracker = createTracker(deck({ term: 'quick sync' }));

  assert.deepEqual(tracker.onInterim('a quick sync').pulsing, ['s0']);
  const final = tracker.onFinal('a quick sink');

  assert.deepEqual(final.newlyStamped, []);
  assert.equal(final.tallies.s0, 0);
});

test('an already stamped square does not pulse again', () => {
  const tracker = createTracker(deck({ term: 'quick sync' }));

  tracker.onFinal('a quick sync');
  assert.deepEqual(tracker.onInterim('another quick sync').pulsing, []);
});

test('interim state does not leak into the next final', () => {
  const tracker = createTracker(deck({ term: 'circle back' }));

  tracker.onInterim('circle back');
  tracker.onInterim('circle back around to');
  const final = tracker.onFinal('circle back around to that');

  assert.equal(final.tallies.s0, 1);
});
