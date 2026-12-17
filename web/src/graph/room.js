// Where the card of a selection goes: beside the drawing (on the right of the free room) or
// below it (a sheet along the bottom). Whichever leaves the free room's shorter side longer: a
// selection and its neighbours want a room that is not a sliver either way.

/** The sheet's height in a room of height `h`. */
export const sheetHeight = (h) => Math.round(Math.min(300, h * 0.42));

/** True when the card should be a sheet along the bottom of `room` rather than beside it. */
export function cardBelow(room, cardW) {
  if (!room) return false;
  const w = room.x1 - room.x0;
  const h = room.y1 - room.y0;
  const beside = Math.min(w - cardW - 20, h);
  const below = Math.min(w, h - sheetHeight(h) - 12);
  return below > beside;
}
