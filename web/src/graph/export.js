// The stage as a standalone SVG file: a copy of what is drawn, with every colour and font
// written onto the elements (the page's stylesheet does not travel with the file), cut to
// the drawing with a margin, on the theme's background.

const PROPS = ["fill", "stroke", "stroke-width", "stroke-dasharray", "stroke-linejoin", "stroke-linecap", "opacity",
  "font-family", "font-size", "font-weight", "font-style", "letter-spacing", "text-transform", "paint-order", "text-anchor"];

export function stageSvg(svg) {
  const world = svg.querySelector(".k-world");
  if (!world) return null;
  const box = world.getBBox();
  const pad = 24;
  const copy = svg.cloneNode(true);
  // Styles are read from the live elements and written onto their copies, in the same order.
  const live = [svg, ...svg.querySelectorAll("*")];
  const copies = [copy, ...copy.querySelectorAll("*")];
  const drop = [];
  live.forEach((el, i) => {
    const c = copies[i];
    const cs = getComputedStyle(el);
    // Hidden elements, and the screen-only ground and glow (data-skip), stay out of the file.
    if (el.hasAttribute?.("data-skip") || cs.display === "none" || cs.visibility === "hidden") { drop.push(c); return; }
    c.removeAttribute("class");
    c.removeAttribute("tabindex");
    c.removeAttribute("data-id");
    const style = PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(";");
    if (el !== svg) c.setAttribute("style", style);
  });
  for (const c of drop) c.remove();
  // Text content is transformed in CSS (uppercase labels): write it out as shown.
  copy.querySelectorAll("text").forEach((t) => {
    if (/uppercase/.test(t.getAttribute("style") || "")) t.textContent = t.textContent.toUpperCase();
  });
  // Undo the pan and zoom: the file is drawn in world units.
  copies[live.indexOf(world)]?.removeAttribute("transform");
  const bg = getComputedStyle(svg.closest(".kframe") || document.body).getPropertyValue("--bg").trim() || "#000";
  copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  copy.setAttribute("viewBox", `${box.x - pad} ${box.y - pad} ${box.width + pad * 2} ${box.height + pad * 2}`);
  copy.setAttribute("width", String(Math.round(box.width + pad * 2)));
  copy.setAttribute("height", String(Math.round(box.height + pad * 2)));
  copy.removeAttribute("style");
  copy.removeAttribute("aria-label");
  const back = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  back.setAttribute("x", String(box.x - pad));
  back.setAttribute("y", String(box.y - pad));
  back.setAttribute("width", String(box.width + pad * 2));
  back.setAttribute("height", String(box.height + pad * 2));
  back.setAttribute("fill", bg);
  copy.insertBefore(back, copy.firstChild);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(copy)}`;
}

/** Saves `text` as a file the browser downloads (the user's own click starts it). */
export function save(text, name, type = "image/svg+xml") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Rows as CSV (RFC 4180): a header of the variable names, every field quoted when it holds a
// comma, a quote or a line break. A text that a spreadsheet would run as a formula (=, +, -,
// @ at the start, unless it is a plain number) gets a leading apostrophe.
const FORMULA = /^[=+\-@\t\r]/;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
export function csvField(v) {
  let s = v == null ? "" : String(v);
  if (FORMULA.test(s) && !NUMBER.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(cols, rows) {
  const lines = [cols.map((c) => csvField(c.label ?? c.v)).join(",")];
  for (const r of rows) lines.push(r.map(csvField).join(","));
  return lines.join("\r\n") + "\r\n";
}
