// One Tab stop per list: the buttons inside a list are walked with ↑ ↓ (and ← → across a row),
// Home and End; Tab leaves the list. The stop is the last button used.
const items = (list) => [...list.querySelectorAll("button:not([disabled])")];

/** Makes `list`'s first button its one Tab stop (call after each render). */
export function rovingStops(list) {
  if (!list) return;
  const all = items(list);
  if (!all.length) return;
  const stop = all.find((b) => b.tabIndex === 0) ?? all[0];
  for (const b of all) b.tabIndex = b === stop ? 0 : -1;
}

/** The list's keydown: moves focus and the Tab stop. */
export function rovingKey(e) {
  const list = e.currentTarget;
  const all = items(list);
  const at = all.indexOf(document.activeElement);
  if (at < 0) return;
  const to = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  const next = all[Math.max(0, Math.min(all.length - 1, to))];
  for (const b of all) b.tabIndex = b === next ? 0 : -1;
  next.focus();
}

/** The list's focus: the button focused (by a click too) becomes the stop. */
export function rovingFocus(e) {
  const list = e.currentTarget;
  if (e.target?.tagName !== "BUTTON") return;
  for (const b of items(list)) b.tabIndex = b === e.target ? 0 : -1;
}
