/**
 * The 5x5 card: rendering it, stamping it, and knowing when it is won.
 *
 * Positions run 0-24 across the grid. Position 12 is the free space, so the
 * deck's 24 squares fill everything around it.
 */

const SIZE = 5;
const FREE_POSITION = 12;

/** Rows, columns, both diagonals. */
export const LINES = buildLines();

function buildLines() {
  const rows = range(SIZE).map((r) => range(SIZE).map((c) => r * SIZE + c));
  const columns = range(SIZE).map((c) => range(SIZE).map((r) => r * SIZE + c));
  const diagonals = [
    range(SIZE).map((i) => i * SIZE + i),
    range(SIZE).map((i) => i * SIZE + (SIZE - 1 - i)),
  ];
  return [...rows, ...columns, ...diagonals];
}

function range(n) {
  return Array.from({ length: n }, (_, i) => i);
}

export function describeLine(positions) {
  const [first] = positions;
  if (positions.every((p) => Math.floor(p / SIZE) === Math.floor(first / SIZE))) {
    return `row ${Math.floor(first / SIZE) + 1}`;
  }
  if (positions.every((p) => p % SIZE === first % SIZE)) {
    return `column ${(first % SIZE) + 1}`;
  }
  return first === 0 ? 'the top-left diagonal' : 'the top-right diagonal';
}

/** Deck square index for a grid position, or null for the free space. */
function squareIndexAt(position) {
  if (position === FREE_POSITION) return null;
  return position < FREE_POSITION ? position : position - 1;
}

/**
 * A stable tilt per square, so the same card always stamps the same way.
 * Kept under 3 degrees: past that, a long term rotates into the cell border.
 */
function tiltFor(position) {
  return `${(((position * 37) % 61) / 10 - 3).toFixed(1)}deg`;
}

export function renderCard(container, deck) {
  const byId = new Map(deck.squares.map((square, index) => [square.id, index]));
  const cells = [];
  let stamped = new Set([FREE_POSITION]);
  let pulsing = new Set();

  container.replaceChildren(
    ...range(SIZE * SIZE).map((position) => {
      const index = squareIndexAt(position);
      const cell = document.createElement('div');
      cell.className = 'square';
      cell.setAttribute('role', 'listitem');
      cell.style.setProperty('--stamp-angle', tiltFor(position));

      if (index === null) {
        cell.classList.add('square-free');
        cell.dataset.stamped = 'true';
        cell.innerHTML = '<svg class="icon"><use href="#i-star" /></svg><span>FREE</span>';
      } else {
        const text = document.createElement('span');
        text.className = 'square-text';
        text.textContent = deck.squares[index].term;
        cell.append(text);
      }

      cell.setAttribute('aria-label', labelFor(position, deck, false));
      cells.push(cell);
      return cell;
    }),
  );

  const positionOf = (squareId) => {
    const index = byId.get(squareId);
    if (index === undefined) return null;
    return index < FREE_POSITION ? index : index + 1;
  };

  return {
    positionOf,

    setPulsing(squareIds) {
      const next = new Set(
        squareIds.map(positionOf).filter((p) => p !== null && !stamped.has(p)),
      );

      for (const position of pulsing) {
        if (!next.has(position)) delete cells[position].dataset.pulsing;
      }
      for (const position of next) {
        cells[position].dataset.pulsing = 'true';
      }
      pulsing = next;
    },

    /** Stamp squares for good. Returns the positions that actually changed. */
    stamp(squareIds) {
      const fresh = squareIds
        .map(positionOf)
        .filter((position) => position !== null && !stamped.has(position));

      for (const position of fresh) {
        const cell = cells[position];
        delete cell.dataset.pulsing;
        pulsing.delete(position);
        cell.dataset.stamped = 'true';
        cell.dataset.justStamped = 'true';
        cell.setAttribute('aria-label', labelFor(position, deck, true));
        cell.addEventListener(
          'animationend',
          () => delete cell.dataset.justStamped,
          { once: true },
        );
      }

      stamped = new Set([...stamped, ...fresh]);
      return fresh;
    },

    /** The first complete line, or null. */
    findBingo() {
      return LINES.find((line) => line.every((position) => stamped.has(position))) ?? null;
    },

    highlightLine(positions) {
      for (const position of positions) cells[position].dataset.winning = 'true';
    },

    stampedCount() {
      return stamped.size - 1; // The free space was never earned.
    },
  };
}

function labelFor(position, deck, isStamped) {
  const row = Math.floor(position / SIZE) + 1;
  const column = (position % SIZE) + 1;
  const index = squareIndexAt(position);
  const term = index === null ? 'free space' : deck.squares[index].term;
  const state = index === null || isStamped ? 'Stamped.' : 'Not stamped.';

  return `Row ${row}, column ${column}: ${term}. ${state}`;
}
