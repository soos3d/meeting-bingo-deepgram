/**
 * Numbers the server and the page both have to agree on.
 *
 * It lives in `public/` because the browser has to be able to fetch it; the
 * server imports it from here rather than keeping a second copy. When these two
 * drift you get a card that lets you submit 24 phrases to an endpoint that
 * wants 25, and the error arrives from the wrong side.
 */

/** A 5x5 card minus the free space. */
export const SQUARES_PER_DECK = 24;

/** How many lines Aura-2 will be asked to speak in one go. */
export const MAX_SPOKEN_LINES = 30;

/** Aura-2 caps a single request, so the server speaks line by line. */
export const MAX_LINE_CHARS = 1000;
