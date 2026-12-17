// A row that acts on a click acts on the keyboard too: it is a button in the Tab order, and
// ↵ or space presses it (only when the row itself has focus, not a button inside it).
export function pressable(act, enabled = true) {
  if (!enabled) return {};
  return {
    role: "button",
    tabIndex: 0,
    onClick: act,
    onKeyDown: (e) => {
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      e.stopPropagation();
      act(e);
    },
  };
}

/**
 * The keyboard half of pressable, for the header line of a row that holds buttons of its own:
 * the row keeps its click, and only this line is the button (a button is never inside another).
 */
export function pressKeys(act, enabled = true) {
  const p = pressable(act, enabled);
  if (!enabled) return {};
  return { role: p.role, tabIndex: p.tabIndex, onKeyDown: p.onKeyDown };
}

const RADIO_STEP = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/** The choice an arrow (or Home/End) moves to in a radio group, wrapping; null for any other key. */
export function nextRadio(keys, current, key) {
  if (!keys.length) return null;
  if (key === "Home") return keys[0];
  if (key === "End") return keys[keys.length - 1];
  const step = RADIO_STEP[key];
  if (!step) return null;
  const i = keys.indexOf(current);
  if (i < 0) return keys[0];
  return keys[(i + step + keys.length) % keys.length];
}

/**
 * A radio group as one Tab stop (the ARIA radio pattern): only the checked choice is in the
 * Tab order (`tab(key)` is its tabIndex), and the arrows pick the next choice and move the
 * focus with it.
 */
export function radioGroup(keys, current, pick) {
  const checked = keys.includes(current) ? current : null;
  return {
    tab: (k) => (k === checked || (checked == null && k === keys[0]) ? 0 : -1),
    onKeyDown: (e) => {
      const next = nextRadio(keys, current, e.key);
      if (next == null) return;
      e.preventDefault();
      e.stopPropagation();
      pick(next);
      const group = e.currentTarget;
      globalThis.requestAnimationFrame?.(() => group?.querySelector?.('[aria-checked="true"]')?.focus());
    },
  };
}
