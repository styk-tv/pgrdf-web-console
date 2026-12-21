// The console's feature catalog, written from features.json: a front page (index.md) with the ways to read it, all it
// holds and the pgRDF capability behind each part, and a page per section (<num>-<slug>.md) with each part's pictures
// in the dark and the light theme. Plain Markdown with a little HTML (anchors, <kbd>), so it reads the same on GitHub
// and in a VitePress site. Run: node docs/catalog/build.mjs
// The picture sets beside the originals are made with ImageMagick, from docs/catalog/img:
//   thumbs: for f in *.jpg; do magick "$f" -resize 480x480 -strip -quality 80 "thumbs/$f"; done
//   web:    for f in *.jpg; do magick "$f" -resize '960x>' -strip -quality 80 -define webp:method=6 "web/${f%.jpg}.webp"; done
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const F = JSON.parse(readFileSync(join(here, "features.json"), "utf8"));

const parts = new Map();
for (const s of F.sections) for (const p of s.parts) parts.set(p.num, { ...p, section: s });
const pageOf = (s) => `${s.num}-${s.slug}.md`;
const anchorOf = (p) => p.num.replace(/\./g, "-") + "-" + p.slug;
const linkTo = (num, from = "index") => {
  const p = parts.get(num);
  if (!p) throw new Error(`features.json names part ${num}, which no section holds`);
  const page = pageOf(p.section);
  return `[${p.num} ${p.title}](${from === page ? "" : page}#${anchorOf(p)})`;
};
const first = (text) => text.split(/(?<=[.?!])\s+(?=[A-Z0-9⇧↵])/)[0];
const kbd = (keys) => keys.map((k) => `<kbd>${k}</kbd>`).join(" ");
const capsOf = (num) => F.capabilities.filter((c) => c.parts.includes(num));
const THEMES = ["dark", "light"];

// every picture a part names must be there, in both themes, with its thumbnail
const missing = [];
for (const p of parts.values()) for (const t of THEMES) for (const f of [`img/${p.shot}.${t}.jpg`, `img/thumbs/${p.shot}.${t}.jpg`]) if (!existsSync(join(here, f))) missing.push(f);
if (missing.length) throw new Error(`missing pictures:\n  ${missing.join("\n  ")}`);
for (const c of F.capabilities) for (const n of c.parts) linkTo(n);
for (const w of F.paths) for (const n of w.parts) linkTo(n);

const head = `${F.subtitle} · console ${F.version} · ${F.engine} · pictures taken ${F.taken}`;
const pictures = (p) => {
  const cell = (t) => `[![${p.num} ${p.title}, ${t} theme](img/thumbs/${p.shot}.${t}.jpg)](img/${p.shot}.${t}.jpg)`;
  return `| Dark | Light |\n|:---:|:---:|\n| ${THEMES.map(cell).join(" | ")} |`;
};

// the front: what it is, ways to read it, all it holds, by capability, and the catalog on itself
const front = [];
front.push(`# ${F.title}`, "", `*${head}*`, "", F.lede, "");
const hero = parts.get("0.1");
front.push(`[![${hero.title}](img/${hero.shot}.dark.jpg)](${pageOf(hero.section)}#${anchorOf(hero)})`, "");
front.push(`<a id="ways-to-read-it"></a>`, "", "## Ways to read it", "");
for (const w of F.paths) front.push(`**${w.title}.** ${w.text}  `, w.parts.map((n) => linkTo(n)).join(" · "), "");
front.push(`<a id="all-it-holds"></a>`, "", "## All it holds", "");
for (const s of F.sections) {
  front.push(`### [§${s.num} ${s.title}](${pageOf(s)})`, "", `*${s.question}*`, "");
  for (const p of s.parts) front.push(`- ${linkTo(p.num)} — ${first(p.text)}`);
  front.push("");
}
front.push(`<a id="by-capability"></a>`, "", "## By pgRDF capability", "", "What the engine does behind each part. The console reads pgRDF's public SQL surface and nothing else.", "");
for (const c of F.capabilities) {
  front.push(`<a id="cap-${c.id}"></a>`, "", `### ${c.title}`, "", c.text, "", `Engine: ${c.engine.map((e) => `\`${e}\``).join(", ")}  `, `Shown in: ${c.parts.map((n) => linkTo(n)).join(" · ")}`, "");
}
front.push(`<a id="on-itself"></a>`, "", "## The catalog, on itself", "");
for (const a of F.about) front.push(a, "");
front.push(
  "Two pictures are made from others: §0.1 sets the class map (§2.1) and the workbench (§8.1) side by side, and §7.4 was taken in a 390 × 650 frame, the size of a phone held upright.",
  "",
  `Pictures are \`img/<part>.<theme>.jpg\` (1152 × 650 unless the part says otherwise), with 480-pixel thumbnails in \`img/thumbs/\` and 960-pixel WebP copies for the web in \`img/web/\`. The pages are written from \`features.json\` by \`build.mjs\`; edit the manifest, not the pages.`,
  "",
  "[What each surface is](surfaces.md) names every level, panel and MCP tool in words: what it is, what it reads, and what it never does. It is written by hand, not from the manifest.",
  "",
);
writeFileSync(join(here, "index.md"), front.join("\n"));

// a page per section
F.sections.forEach((s, k) => {
  const prev = F.sections[k - 1], next = F.sections[k + 1], page = pageOf(s);
  const out = [];
  out.push(`[${F.title}](index.md) › §${s.num} ${s.title}`, "", `# §${s.num} ${s.title}`, "", `> ${s.question}`, "");
  if (s.parts.length > 1) out.push(s.parts.map((p) => linkTo(p.num, page)).join(" · "), "");
  for (const p of s.parts) {
    out.push(`<a id="${anchorOf(p)}"></a>`, "", `## ${p.num} ${p.title}`, "", pictures(p), "", p.text, "");
    if (p.keys.length) out.push(`**Keys:** ${kbd(p.keys)}  `);
    const cs = capsOf(p.num);
    if (cs.length) out.push(`**pgRDF behind it:** ${cs.map((c) => `[${c.title}](index.md#cap-${c.id})`).join(" · ")}`);
    out.push("");
  }
  out.push("---", "", [prev ? `← [§${prev.num} ${prev.title}](${pageOf(prev)})` : null, "[All it holds](index.md#all-it-holds)", next ? `[§${next.num} ${next.title}](${pageOf(next)}) →` : null].filter(Boolean).join(" · "), "");
  writeFileSync(join(here, page), out.join("\n"));
});
console.log(`wrote index.md and ${F.sections.length} section pages (${parts.size} parts, ${parts.size * 2} pictures)`);
