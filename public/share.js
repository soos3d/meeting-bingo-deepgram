/**
 * The artifact that travels: a 1200x630 PNG of the finished card, plus the
 * confetti behind the takeover.
 *
 * The share card uses a fixed light palette rather than the viewer's theme —
 * an image that gets posted somewhere shouldn't change depending on who
 * generated it.
 */

const WIDTH = 1200;
const HEIGHT = 630;
const MARGIN = 72;

const PAPER = '#f7f5ef';
const INK = '#191813';
const INK_SOFT = '#5c584c';
const STAMP = '#b02418';
const RULE = '#ddd8c9';

const FONT = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';

/**
 * @param {{deckName: string, elapsed: string, squareCount: number,
 *          lineLabel: string, offenders: Array<{term: string, count: number}>,
 *          receipt: string, shadowMissed: number|null}} summary
 * @returns {Promise<Blob>}
 */
export async function buildShareCard(summary) {
  await document.fonts.ready;

  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.strokeStyle = INK;
  ctx.lineWidth = 6;
  ctx.strokeRect(3, 3, WIDTH - 6, HEIGHT - 6);

  drawHeader(ctx, summary);
  drawOffenders(ctx, summary.offenders);
  drawReceipt(ctx, summary.receipt);
  drawFooter(ctx, summary.shadowMissed);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not render the share card'))),
      'image/png',
    );
  });
}

function drawHeader(ctx, { deckName, elapsed, squareCount, lineLabel }) {
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = STAMP;
  ctx.font = `800 76px ${FONT}`;
  ctx.letterSpacing = '14px';
  ctx.fillText('BINGO', MARGIN, 144);
  ctx.letterSpacing = '0px';

  ctx.fillStyle = INK_SOFT;
  ctx.font = `600 22px ${FONT}`;
  ctx.fillText(`${deckName.toUpperCase()} DECK`, MARGIN, 182);

  ctx.fillStyle = INK;
  ctx.font = `700 34px ${FONT}`;
  ctx.fillText(elapsed, MARGIN, 246);

  ctx.fillStyle = INK_SOFT;
  ctx.font = `400 22px ${FONT}`;
  const plural = squareCount === 1 ? 'square' : 'squares';
  ctx.fillText(`${squareCount} ${plural} · winning line: ${lineLabel}`, MARGIN, 280);

  line(ctx, MARGIN, 312, WIDTH - MARGIN, 312);
}

function drawOffenders(ctx, offenders) {
  ctx.fillStyle = INK_SOFT;
  ctx.font = `600 18px ${FONT}`;
  ctx.fillText('TOP OFFENDERS', MARGIN, 352);

  const columnRight = WIDTH / 2 - MARGIN / 2;

  offenders.slice(0, 3).forEach((offender, index) => {
    const y = 394 + index * 40;

    ctx.fillStyle = INK;
    ctx.font = `500 26px ${FONT}`;
    ctx.fillText(truncate(ctx, offender.term, columnRight - MARGIN - 70), MARGIN, y);

    ctx.fillStyle = STAMP;
    ctx.font = `700 26px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(`×${offender.count}`, columnRight, y);
    ctx.textAlign = 'left';
  });
}

function drawReceipt(ctx, receipt) {
  const left = WIDTH / 2 + MARGIN / 2;
  const width = WIDTH - MARGIN - left;

  ctx.fillStyle = INK_SOFT;
  ctx.font = `600 18px ${FONT}`;
  ctx.fillText('BEST RECEIPT', left, 352);

  ctx.font = `italic 400 24px ${FONT}`;
  const rows = wrap(ctx, `“${receipt}”`, width - 24).slice(0, 4);

  ctx.fillStyle = STAMP;
  ctx.fillRect(left, 378, 4, rows.length * 34 + 6);

  ctx.fillStyle = INK;
  rows.forEach((row, index) => ctx.fillText(row, left + 24, 404 + index * 34));
}

function drawFooter(ctx, shadowMissed) {
  line(ctx, MARGIN, HEIGHT - 108, WIDTH - MARGIN, HEIGHT - 108);

  ctx.fillStyle = INK_SOFT;
  ctx.font = `400 20px ${FONT}`;
  ctx.fillText('meeting-bingo · deepgram nova-3 keyterm prompting', MARGIN, HEIGHT - 66);

  if (shadowMissed === null) return;

  ctx.fillStyle = STAMP;
  ctx.font = `600 20px ${FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(
    `without keyterms: ${shadowMissed} missed`,
    WIDTH - MARGIN,
    HEIGHT - 66,
  );
  ctx.textAlign = 'left';
}

function line(ctx, x1, y1, x2, y2) {
  ctx.strokeStyle = RULE;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function wrap(ctx, text, maxWidth) {
  return text.split(/\s+/).reduce((rows, word) => {
    const last = rows[rows.length - 1];
    if (last && ctx.measureText(`${last} ${word}`).width <= maxWidth) {
      return [...rows.slice(0, -1), `${last} ${word}`];
    }
    return [...rows, word];
  }, []);
}

function truncate(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;

  let cut = text;
  while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href: url, download: filename });
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Confetti, in the card's own palette. Runs for a few seconds and stops.
 * Skipped entirely when the visitor asked for reduced motion.
 */
export function burstConfetti(canvas, { count = 140, seconds = 3.5 } = {}) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {};

  const ctx = canvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = canvas.clientWidth * dpr;
  canvas.height = canvas.clientHeight * dpr;
  ctx.scale(dpr, dpr);

  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const colors = [STAMP, INK, '#e8b23a', PAPER];

  const pieces = Array.from({ length: count }, () => ({
    x: width * (0.2 + Math.random() * 0.6),
    y: height * 0.35 + Math.random() * 40,
    vx: (Math.random() - 0.5) * 9,
    vy: -6 - Math.random() * 9,
    spin: (Math.random() - 0.5) * 0.35,
    angle: Math.random() * Math.PI,
    size: 5 + Math.random() * 7,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));

  let frame = 0;
  let raf = 0;
  const totalFrames = seconds * 60;

  const tick = () => {
    ctx.clearRect(0, 0, width, height);

    for (const piece of pieces) {
      piece.x += piece.vx;
      piece.y += piece.vy;
      piece.vy += 0.32;
      piece.vx *= 0.995;
      piece.angle += piece.spin;

      ctx.save();
      ctx.translate(piece.x, piece.y);
      ctx.rotate(piece.angle);
      ctx.globalAlpha = Math.max(0, 1 - frame / totalFrames);
      ctx.fillStyle = piece.color;
      ctx.fillRect(-piece.size / 2, -piece.size / 4, piece.size, piece.size / 2);
      ctx.restore();
    }

    frame += 1;
    if (frame < totalFrames) raf = requestAnimationFrame(tick);
    else ctx.clearRect(0, 0, width, height);
  };

  raf = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(raf);
}
