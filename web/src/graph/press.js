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
