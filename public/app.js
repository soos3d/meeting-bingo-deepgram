/**
 * Wiring: deck picker -> card -> WebSocket -> stamps -> bingo -> share card.
 *
 * Matching happens on the server (it owns the transcript), so what arrives here
 * is already "square X was hit, and here's the sentence it came from".
 */

import { startCapture, createSounds } from './audio.js';
import { renderCard, describeLine } from './card.js';
import { buildShareCard, downloadBlob, burstConfetti } from './share.js';
import { SQUARES_PER_DECK, MAX_SPOKEN_LINES } from './limits.js';

const SAMPLE_URL = '/sample/meeting.wav';

const el = {
  deckSelect: document.getElementById('deck-select'),
  listen: document.getElementById('listen'),
  listenLabel: document.getElementById('listen-label'),
  status: document.getElementById('status'),
  statusDot: document.querySelector('.status-dot'),
  statusText: document.getElementById('status-text'),
  error: document.getElementById('error'),
  card: document.getElementById('card'),
  receipt: document.getElementById('receipt'),
  elapsed: document.getElementById('stat-elapsed'),
  squares: document.getElementById('stat-squares'),
  offender: document.getElementById('stat-offender'),
  phrases: document.getElementById('custom-phrases'),
  phraseCount: document.getElementById('custom-count'),
  applyCustom: document.getElementById('custom-apply'),
  speakLines: document.getElementById('speak-lines'),
  speakCount: document.getElementById('speak-count'),
  speakPlay: document.getElementById('speak-play'),
  speakLabel: document.getElementById('speak-label'),
  shadowToggle: document.getElementById('shadow-toggle'),
  takeover: document.getElementById('takeover'),
  takeoverLine: document.getElementById('takeover-line'),
  takeoverReceipt: document.getElementById('takeover-receipt'),
  confetti: document.getElementById('confetti'),
  download: document.getElementById('download-card'),
  keepGoing: document.getElementById('keep-going'),
};

const sounds = createSounds();
const isDemo = new URLSearchParams(location.search).get('demo') === '1';

let deck = null;
let card = null;
let socket = null;
let capture = null;
let timer = null;
let startedAt = 0;
let tallies = {};
let lastReceipt = null;
let bestReceipt = null;
let shadowStamped = [];
let won = false;
let captureSource = 'mic';
/** Object URL for audio Aura-2 just spoke, released when the session ends. */
let spokenUrl = null;

// ---------------------------------------------------------------- view

function setStatus(state, text) {
  el.statusDot.dataset.state = state;
  el.statusText.textContent = text;
}

function showError(message) {
  el.error.textContent = message;
  el.error.hidden = false;
}

function clearError() {
  el.error.hidden = true;
  el.error.textContent = '';
}

function formatClock(ms) {
  const total = Math.floor(ms / 1000);
  const seconds = String(total % 60).padStart(2, '0');
  const minutes = total < 3600 ? String(Math.floor(total / 60)) : String(Math.floor(total / 60) % 60).padStart(2, '0');
  return total < 3600 ? `${minutes}:${seconds}` : `${Math.floor(total / 3600)}:${minutes}:${seconds}`;
}

function formatDuration(ms) {
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  return minutes === 0 ? `${total} sec` : `${minutes} min ${total % 60} sec`;
}

function termFor(squareId) {
  return deck?.squares.find((square) => square.id === squareId)?.term ?? squareId;
}

function rankedOffenders() {
  return Object.entries(tallies)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([squareId, count]) => ({ term: termFor(squareId), count }));
}

function renderStats() {
  el.squares.textContent = String(card?.stampedCount() ?? 0);
  const [top] = rankedOffenders();
  el.offender.textContent = top ? `${top.term} ×${top.count}` : '—';
}

function renderReceipt(hit) {
  lastReceipt = hit;
  if (!bestReceipt || hit.receipt.length > bestReceipt.receipt.length) bestReceipt = hit;

  const body = document.createElement('span');
  const term = document.createElement('span');
  term.className = 'receipt-term';
  term.textContent = termFor(hit.squareId);
  body.append(term, document.createTextNode(hit.receipt));

  el.receipt.replaceChildren(svgIcon('#i-quote'), body);
}

function svgIcon(href) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', href);
  svg.append(use);
  return svg;
}

// ---------------------------------------------------------------- deck

async function loadDeckList() {
  const decks = await fetchJson('/api/decks');
  el.deckSelect.replaceChildren(
    ...decks.map((entry) =>
      Object.assign(document.createElement('option'), { value: entry.id, textContent: entry.name }),
    ),
  );
  return decks;
}

async function selectDeck(deckId) {
  await useDeck(await fetchJson(`/api/decks/${encodeURIComponent(deckId)}`));
  el.deckSelect.value = deckId;
}

async function useDeck(nextDeck) {
  await stopListening();
  deck = nextDeck;
  tallies = Object.fromEntries(deck.squares.map((square) => [square.id, 0]));
  lastReceipt = null;
  bestReceipt = null;
  shadowStamped = [];
  won = false;

  card = renderCard(el.card, deck);
  el.receipt.replaceChildren(
    Object.assign(document.createElement('span'), {
      className: 'receipt-empty',
      textContent: 'Receipts appear here — the actual sentence each square heard.',
    }),
  );
  el.elapsed.textContent = '0:00';
  renderStats();

  el.listen.disabled = false;
  el.deckSelect.disabled = false;
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body?.error ?? `Request to ${url} failed`);
  return body;
}

// ------------------------------------------------------------ listening

function isListening() {
  return socket !== null;
}

/**
 * Start a session. `source` is 'mic' or a URL to audio; leaving it out picks
 * the sample file in demo mode and the microphone otherwise.
 */
async function startListening(source) {
  if (!deck) return; // The controls are disabled until a deck is dealt.

  captureSource = source ?? (isDemo ? SAMPLE_URL : 'mic');
  clearError();
  sounds.unlock();
  setStatus('connecting', 'Connecting…');
  el.listen.dataset.listening = 'true';
  el.listenLabel.textContent = 'Stop';
  el.listen.querySelector('use').setAttribute('href', '#i-stop');

  const url = new URL('/', location.href);
  url.protocol = url.protocol.replace('http', 'ws');
  socket = new WebSocket(url);

  socket.addEventListener('open', () => {
    socket.send(
      JSON.stringify({
        type: 'start',
        ...(deck.id === 'custom' ? { customDeck: deck } : { deckId: deck.id }),
        shadow: el.shadowToggle.checked,
      }),
    );
  });

  socket.addEventListener('message', (event) => {
    Promise.resolve()
      .then(() => handleServerMessage(JSON.parse(event.data)))
      .catch((error) => showError(`Something went wrong handling a result: ${error.message}`));
  });
  socket.addEventListener('error', () => showError('Lost the connection to the server.'));
  socket.addEventListener('close', () => {
    if (isListening()) stopListening();
  });
}

async function handleServerMessage(message) {
  if (message.type === 'ready') return beginCapture();

  if (message.type === 'listening') {
    return setStatus(
      'listening',
      isDemo ? 'Listening to the sample meeting.' : 'Listening. Audio is streaming to Deepgram.',
    );
  }

  if (message.type === 'pulse') return card.setPulsing(message.pulsing);
  if (message.type === 'stamp') return applyStamps(message);
  if (message.type === 'shadow') {
    shadowStamped = message.stamped;
    return;
  }
  if (message.type === 'error') {
    showError(message.message);
    await stopListening();
  }
}

async function beginCapture() {
  try {
    capture = await startCapture(captureSource, {
      onFrame: (frame) => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(frame);
      },
      onEnded: () => stopListening(),
    });
  } catch (error) {
    showError(describeCaptureFailure(error));
    await stopListening();
    return;
  }

  startedAt = Date.now();
  timer = setInterval(() => {
    el.elapsed.textContent = formatClock(Date.now() - startedAt);
  }, 500);
}

function describeCaptureFailure(error) {
  if (error?.name === 'NotAllowedError') {
    return 'Microphone permission was denied. Allow it in the address bar, then hit Listen again.';
  }
  if (error?.name === 'NotFoundError') return 'No microphone found.';
  return error?.message ?? 'Could not start audio capture.';
}

async function stopListening() {
  clearInterval(timer);
  timer = null;

  const openSocket = socket;
  socket = null;
  openSocket?.close();

  const running = capture;
  capture = null;
  await running?.stop().catch(() => {});

  if (spokenUrl) {
    URL.revokeObjectURL(spokenUrl);
    spokenUrl = null;
  }

  card?.setPulsing([]);
  el.listen.dataset.listening = 'false';
  el.listenLabel.textContent = isDemo ? 'Play sample meeting' : 'Listen';
  el.listen.querySelector('use').setAttribute('href', '#i-mic');
  setStatus('idle', 'Not listening. Nothing is being sent anywhere.');
}

// --------------------------------------------------------------- stamps

function applyStamps({ hits, newlyStamped, tallies: nextTallies }) {
  tallies = nextTallies;

  const fresh = card.stamp(newlyStamped);
  if (fresh.length > 0) sounds.thunk();

  const lastHit = hits.at(-1);
  if (lastHit) renderReceipt(lastHit);
  renderStats();

  const line = card.findBingo();
  if (line && !won) celebrate(line);
}

function celebrate(line) {
  won = true;
  card.highlightLine(line);
  sounds.fanfare();

  el.takeoverLine.textContent = `${card.stampedCount()} squares · ${describeLine(line)}`;
  el.takeoverReceipt.textContent = bestReceipt ? `“${bestReceipt.receipt}”` : '';
  el.takeover.hidden = false;
  el.download.focus();
  burstConfetti(el.confetti);
}

function summary() {
  return {
    deckName: deck.name,
    elapsed: formatDuration(Date.now() - startedAt),
    squareCount: card.stampedCount(),
    lineLabel: describeLine(card.findBingo() ?? []),
    offenders: rankedOffenders(),
    receipt: bestReceipt?.receipt ?? 'nothing quotable, somehow',
    shadowMissed: el.shadowToggle.checked
      ? Math.max(0, card.stampedCount() - shadowStamped.length)
      : null,
  };
}

// ---------------------------------------------------------------- wire

el.listen.addEventListener('click', async () => {
  if (isListening()) return stopListening();
  await startListening();
});

el.deckSelect.addEventListener('change', (event) => {
  selectDeck(event.target.value).catch((error) => showError(error.message));
});

el.phrases.addEventListener('input', () => {
  const count = readPhrases().length;
  el.phraseCount.textContent = `${count} of ${SQUARES_PER_DECK} phrases`;
  el.applyCustom.disabled = count !== SQUARES_PER_DECK;
});

el.applyCustom.addEventListener('click', async () => {
  try {
    clearError();
    const custom = await fetchJson('/api/decks/custom', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phrases: readPhrases() }),
    });
    await useDeck(custom);
    el.deckSelect.value = '';
  } catch (error) {
    showError(error.message);
  }
});

el.speakLines.addEventListener('input', () => {
  const count = readSpokenLines().length;
  el.speakCount.textContent = `${count} of ${MAX_SPOKEN_LINES} lines`;
  el.speakPlay.disabled = count === 0 || count > MAX_SPOKEN_LINES;
});

/**
 * Aura-2 speaks what you wrote, then it goes into the same capture path the
 * microphone uses — so the card fills in from your own words, no mic required.
 */
el.speakPlay.addEventListener('click', async () => {
  const lines = readSpokenLines();
  if (lines.length === 0) return;

  clearError();
  await stopListening();
  sounds.unlock();

  el.speakPlay.disabled = true;
  el.speakLabel.textContent = 'Speaking…';

  try {
    const response = await fetch('/api/speak', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lines }),
    });

    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error ?? 'Could not synthesize audio');
    }

    spokenUrl = URL.createObjectURL(await response.blob());
    await startListening(spokenUrl);
  } catch (error) {
    showError(error.message);
  } finally {
    el.speakPlay.disabled = false;
    el.speakLabel.textContent = 'Speak it and listen';
  }
});

function readSpokenLines() {
  return el.speakLines.value
    .split('\n')
    .map((row) => row.trim())
    .filter((row) => row.length > 0);
}

function readPhrases() {
  return el.phrases.value
    .split('\n')
    .map((row) => row.trim())
    .filter((row) => row.length > 0);
}

el.download.addEventListener('click', async () => {
  try {
    downloadBlob(await buildShareCard(summary()), `meeting-bingo-${deck.id}.png`);
  } catch (error) {
    showError(error.message);
  }
});

el.keepGoing.addEventListener('click', () => {
  el.takeover.hidden = true;
  el.listen.focus();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el.takeover.hidden) el.keepGoing.click();
});

// ---------------------------------------------------------------- boot

// Nothing is clickable until there is a deck to listen for. Hitting Listen
// mid-fetch used to open a socket with no deck, which failed silently.
el.applyCustom.disabled = true;
el.listen.disabled = true;
el.deckSelect.disabled = true;

loadDeckList()
  .then((decks) => selectDeck(new URLSearchParams(location.search).get('deck') ?? decks[0].id))
  .then(() => {
    if (isDemo) el.listenLabel.textContent = 'Play sample meeting';
  })
  .catch((error) => showError(`Could not load decks: ${error.message}`));
