// Graph-mode preferences, kept in this browser: how far apart the boxes sit, how the camera
// moves, what the wheel does, and which lines are drawn. One JSON value in localStorage;
// anything missing or out of range falls back to its default.

export const PREFS_KEY = "pgrdf.graph.prefs";

export const MOTION = {
  calm: { pace: 1.25, label: "calm", title: "slow, gentle flights (the default)" },
  brisk: { pace: 0.7, label: "brisk", title: "shorter flights" },
  still: { pace: 0, label: "still", title: "no flights: the view jumps (also when the system asks for reduced motion)" },
};
export const WHEEL = {
  auto: { label: "auto", title: "a trackpad pans and pinches to zoom; a mouse wheel zooms" },
  pan: { label: "pan", title: "the wheel always pans; pinch or ctrl + wheel zooms" },
  zoom: { label: "zoom", title: "the wheel always zooms at the pointer" },
};
export const SPACING = { min: 0.6, max: 2.2, step: 0.1 };

export const DEFAULTS = { spacing: 1, motion: "calm", wheel: "auto", labels: true, imports: true, verdicts: true, grid: true, zoomOpens: true, minimap: true, schemaView: "map" };

const reducedMotion = () => {
  try { return !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
};

// Keep only what is known and in range.
export function clean(raw, reduce = false) {
  const p = { ...DEFAULTS, motion: reduce ? "still" : DEFAULTS.motion };
  if (!raw || typeof raw !== "object") return p;
  const s = Number(raw.spacing);
  if (Number.isFinite(s)) p.spacing = Math.round(Math.max(SPACING.min, Math.min(SPACING.max, s)) * 10) / 10;
  if (raw.motion in MOTION) p.motion = raw.motion;
  if (raw.wheel in WHEEL) p.wheel = raw.wheel;
  if (raw && (raw.schemaView === "map" || raw.schemaView === "lists")) p.schemaView = raw.schemaView;
  for (const k of ["labels", "imports", "verdicts", "grid", "zoomOpens", "minimap"]) if (typeof raw[k] === "boolean") p[k] = raw[k];
  return p;
}

export function readPrefs(store = globalThis.localStorage) {
  try { return clean(JSON.parse(store?.getItem(PREFS_KEY) || "null"), reducedMotion()); } catch { return clean(null, reducedMotion()); }
}

export function writePrefs(prefs, store = globalThis.localStorage) {
  try { store?.setItem(PREFS_KEY, JSON.stringify(clean(prefs))); } catch { /* private mode or full: the session keeps them */ }
}

// Tones: variants of each theme, remembered per theme (graph mode only).
export const TONES = {
  dark: {
    ink: { label: "ink", title: "black ground, yellow accent (the default)" },
    dusk: { label: "dusk", title: "a softer, warmer dark with an amber accent" },
    deep: { label: "deep", title: "a night blue with a cyan accent" },
  },
  light: {
    paper: { label: "paper", title: "warm paper, rust accent (the default)" },
    stone: { label: "stone", title: "a cooler, dimmer grey with a blue accent: less glare" },
    sepia: { label: "sepia", title: "an old-paper tone, dimmer than paper" },
  },
};
const toneKey = (theme) => `pgrdf.tone.${theme}`;
export function readTone(theme, store = globalThis.localStorage) {
  const all = TONES[theme] || TONES.dark;
  let t = null;
  try { t = store?.getItem(toneKey(theme)); } catch { /* private mode */ }
  return t && t in all ? t : Object.keys(all)[0];
}
export function writeTone(theme, tone, store = globalThis.localStorage) {
  if (!(tone in (TONES[theme] || {}))) return;
  try { store?.setItem(toneKey(theme), tone); } catch { /* private mode */ }
}
