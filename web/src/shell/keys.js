/** Typing in a field never triggers a shortcut. */
export const typing = (e) => !!e.target?.closest?.("input, textarea, select, [contenteditable='true']");
