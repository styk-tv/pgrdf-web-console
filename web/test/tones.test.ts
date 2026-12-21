import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TONES, readTone, writeTone } from "../src/graph/prefs.js";

// Every tone's text colours stay at WCAG AA (4.5:1) on its ground, its boxes and its panels.
const css = readFileSync(new URL("../src/shell/tokens.css", import.meta.url), "utf8");

const lum = (hex: string) => {
  let h = hex.replace("#", "");
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const hex = (rgb: string) => "#" + rgb.split(",").slice(0, 3).map((n) => Number(n.trim()).toString(16).padStart(2, "0")).join("");

const block = (selector: string) => {
  const i = css.indexOf(selector + " {");
  assert.ok(i >= 0, `no block for ${selector}`);
  const body = css.slice(i, css.indexOf("}", i));
  const v = (name: string) => body.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim();
  return v;
};

const blocks: Record<string, string> = {
  ink: ".kframe, .krec",
  paper: ':root[data-theme="light"] .kframe, :root[data-theme="light"] .krec',
  dusk: ':root[data-theme="dark"][data-tone="dusk"] .kframe, :root[data-theme="dark"][data-tone="dusk"] .krec',
  deep: ':root[data-theme="dark"][data-tone="deep"] .kframe, :root[data-theme="dark"][data-tone="deep"] .krec',
  stone: ':root[data-theme="light"][data-tone="stone"] .kframe, :root[data-theme="light"][data-tone="stone"] .krec',
  sepia: ':root[data-theme="light"][data-tone="sepia"] .kframe, :root[data-theme="light"][data-tone="sepia"] .krec',
};

test("every tone named in prefs has its block, and every block's text is AA", () => {
  for (const theme of Object.keys(TONES) as (keyof typeof TONES)[]) {
    for (const tone of Object.keys(TONES[theme])) assert.ok(blocks[tone], `tone ${tone} has no CSS block listed`);
  }
  for (const [tone, sel] of Object.entries(blocks)) {
    const v = block(sel);
    const grounds = [v("bg")!, v("box")!, hex(v("panel")!.replace(/rgba?\(|\)/g, ""))];
    for (const c of ["fg", "dim", "label", "accent", "cool"]) {
      const colour = v(c)!;
      for (const g of grounds) {
        const r = ratio(colour, g);
        assert.ok(r >= 4.5, `${tone}: --${c} ${colour} on ${g} is ${r.toFixed(2)}:1`);
      }
    }
  }
});

test("a tone is remembered per theme; an unknown one falls back to the first", () => {
  const m = new Map<string, string>();
  const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  assert.equal(readTone("dark", s), "ink");
  writeTone("dark", "deep", s);
  writeTone("light", "deep", s);
  assert.equal(readTone("dark", s), "deep");
  assert.equal(readTone("light", s), "paper");
  m.set("pgrdf.tone.light", "neon");
  assert.equal(readTone("light", s), "paper");
});
