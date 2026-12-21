// The three modes, from meaning to mechanics: Records reads meaning in plain words, graph mode
// shows how things link, text mode is the workbench. One key each.
export const MODES = ["records", "graph", "text"];
export const MODE_KEYS = { r: "records", g: "graph", x: "text" };

/** The mode remembered in localStorage; a first visit (or anything unknown) opens graph mode. */
export const modeFrom = (stored) => (MODES.includes(stored) ? stored : "graph");
