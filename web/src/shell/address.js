// One address for the three modes (records · graph · text). Records and graph mode share the
// trail — repeated `at` entries g:<collection>, c:<type>, t:<term>, or d:<a> <b> for a diff —
// and text mode reads `graph` and `focus`. carry() moves the place a reader is at from one mode
// to another; every other parameter (lens, text's own `mode`, …) is left as it was.

const KINDS = new Set(["g", "c", "t", "d"]);

/** The raw `at` entries, in order. Graph mode's trailFromSearch still decides what it can draw. */
export function trailOf(search) {
  const out = [];
  for (const at of new URLSearchParams(search).getAll("at")) {
    const cut = at.indexOf(":");
    if (cut < 1) continue;
    const kind = at.slice(0, cut);
    const name = at.slice(cut + 1);
    if (KINDS.has(kind) && name) out.push({ kind, name });
  }
  return out;
}

// The collection a trail stands in: its g: entry, or the first side of a diff.
function graphOf(trail) {
  if (trail[0]?.kind === "d") return trail[0].name.split(" ")[0] || null;
  return trail.find((e) => e.kind === "g")?.name ?? null;
}

const deepestOf = (trail) => [...trail].reverse().find((e) => e.kind === "c" || e.kind === "t")?.name ?? null;

const written = (params) => {
  const s = params.toString();
  return s ? `?${s}` : "";
};

function setTrail(params, entries) {
  params.delete("at");
  for (const e of entries) params.append("at", e);
}

/**
 * The address to show mode `to`, coming from mode `from`, as a query string (with its `?`, or
 * ""). `target` ({ graph, type?, term? }) names an explicit place instead of the current one.
 */
export function carry(search, from, to, target = null) {
  const params = new URLSearchParams(search);
  const trail = trailOf(search);
  const trailGraph = graphOf(trail);
  const deepest = deepestOf(trail);

  if (target?.graph) {
    params.set("graph", target.graph);
    if (to === "text") {
      const focus = target.term ?? target.type ?? null;
      focus ? params.set("focus", focus) : params.delete("focus");
      // The trail stays only while it stands in the same collection: it brings the level back.
      if (trailGraph !== target.graph) {
        params.delete("at");
        params.delete("sel");
      }
    } else {
      setTrail(params, [`g:${target.graph}`, ...(target.type ? [`c:${target.type}`] : []), ...(target.term ? [`t:${target.term}`] : [])]);
      params.delete("sel");
    }
    return written(params);
  }

  if (from === to) return search;

  if (to === "text") {
    if (trail.length) {
      if (trailGraph) params.set("graph", trailGraph);
      deepest ? params.set("focus", deepest) : params.delete("focus");
    } else {
      params.delete("focus");
    }
    return written(params);
  }

  if (from === "text") {
    const graph = params.get("graph");
    const focus = params.get("focus");
    if (!graph) {
      params.delete("at");
      params.delete("sel");
      return written(params);
    }
    if (trailGraph === graph) {
      if (!focus || focus === deepest) return search;
      setTrail(params, [`g:${graph}`, `t:${focus}`]);
      params.delete("sel");
      return written(params);
    }
    // Another collection: with a focus, that term; without one the collection is selected at
    // the top level (graph mode's "G selects, ↵ explores").
    focus ? setTrail(params, [`g:${graph}`, `t:${focus}`]) : params.delete("at");
    params.delete("sel");
    return written(params);
  }

  // Records and graph mode share the trail. A diff is graph mode's alone: Records shows its
  // first collection.
  if (to === "records" && trail[0]?.kind === "d") {
    setTrail(params, [`g:${trailGraph}`]);
    params.delete("sel");
    return written(params);
  }
  return search;
}
