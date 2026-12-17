// A section of the drawing: a few boxes and what lies within some hops of them, everything
// else set aside. It is kept as its seeds and a hop count, not as a list of boxes, so a
// namespace opened or a term expanded inside it joins it by itself.

export const SECTION_HOPS = 4;

/** The boxes within `hops` links of the seeds, either way along a link. */
export function sectionIds(model, seeds, hops = 1) {
  const next = new Map();
  const add = (a, b) => { if (!next.has(a)) next.set(a, []); next.get(a).push(b); };
  for (const e of model.edges) { add(e.from, e.to); add(e.to, e.from); }
  const known = new Set(model.nodes.map((n) => n.id));
  let ring = seeds.filter((id) => known.has(id));
  const keep = new Set(ring);
  for (let h = 0; h < hops && ring.length; h++) {
    const out = [];
    for (const id of ring) for (const to of next.get(id) || []) if (!keep.has(to) && known.has(to)) { keep.add(to); out.push(to); }
    ring = out;
  }
  return keep;
}

/** The model cut down to a section; the same model when there is none (or nothing of it is left). */
export function isolate(model, section) {
  if (!section?.seeds?.length) return model;
  const keep = sectionIds(model, section.seeds, section.hops);
  if (!keep.size) return model;
  const nodes = model.nodes.filter((n) => keep.has(n.id));
  const edges = model.edges.filter((e) => keep.has(e.from) && keep.has(e.to));
  return { ...model, key: `${model.key}:o${section.hops}:${section.seeds.join("|")}`, nodes, edges, section: { shown: nodes.length, of: model.nodes.length } };
}

/** What `o` does: a box outside the seeds starts a new section on it; otherwise one more hop. */
export function widen(section, selected) {
  if (selected && !section?.seeds?.includes(selected)) return { seeds: [selected], hops: 1 };
  if (!section) return null;
  return { ...section, hops: Math.min(SECTION_HOPS, section.hops + 1) };
}
