// Where a box starts when the stage draws a new model.

/**
 * The position a box carries over: where it was left at this level (`kept`) or where it is now
 * (`live`), arriving at a level the former first. A box with a spot of its own (a list) does
 * not carry a position from a drawing where it had none (the class map shares its ids): it
 * starts at its spot. Returns the position to start from, or null.
 */
export function carriedFrom(n, live, kept, arriving) {
  const now = live && (n.tx == null || live.tx != null) ? live : null;
  return (arriving ? kept || now : now || kept) || null;
}
