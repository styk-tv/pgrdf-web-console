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
