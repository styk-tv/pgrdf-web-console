import React, { useEffect, useLayoutEffect, useRef } from "react";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import { declutter, labelAt, labelBox, rounded, routeAll } from "./route.js";
import { forceBoxes } from "./forces.js";
import { readPlace, writePlace } from "./places.js";

// The stage: boxes laid out by a force simulation that settles and then stops, joined by
// right-angle edges. React draws the elements once per model; every tick after that only
// moves them, so dragging stays smooth.

const KINDS = { door: 0, ns: 1, graph: 2 };

// A box the user pinned (the door is always fixed at the centre; that is not a pin).
const pinnedBox = (n) => !!n && n.kind !== "door" && n.fx != null;

// The tab's sessionStorage, or nothing where the browser refuses it.
const session = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };

export function Stage({ model, place = "catalog", selected, onSelect, room, fitSignal, onReady, marks, badges, navRef }) {
  const lastPlace = useRef(null);
  const svgRef = useRef(null);
  const worldRef = useRef(null);
  const sim = useRef(null);
  const view = useRef({ k: 1, x: 0, y: 0, user: false });
  const glideId = useRef(0);
  const els = useRef({ nodes: new Map(), edges: new Map(), labels: new Map() });
  const byId = useRef(new Map());
  const roomRef = useRef(room);
  roomRef.current = room;
  // The pointer handlers are bound once; they call whatever onSelect is current.
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  // Detail follows the zoom: far out only names, farther out only namespaces.
  const lod = useRef("");
  const apply = () => {
    const v = view.current;
    const w = worldRef.current;
    if (!w) return;
    w.setAttribute("transform", `translate(${v.x.toFixed(1)},${v.y.toFixed(1)}) scale(${v.k.toFixed(4)})`);
    w.style.setProperty("--k", v.k.toFixed(3));
    const level = v.k < 0.32 ? "lod-far" : v.k < 0.6 ? "lod-mid" : v.k < 0.9 ? "lod-near" : "";
    if (level !== lod.current) {
      w.classList.remove("lod-far", "lod-mid", "lod-near");
      if (level) w.classList.add(level);
      lod.current = level;
    }
  };

  const fit = (animate = false) => {
    const ns = [...byId.current.values()];
    if (!ns.length || !roomRef.current) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of ns) {
      x0 = Math.min(x0, n.x - n.w / 2); x1 = Math.max(x1, n.x + n.w / 2);
      y0 = Math.min(y0, n.y - n.h / 2); y1 = Math.max(y1, n.y + n.h / 2);
    }
    const gap = roomRef.current;
    const kOf = (r) => Math.max(0.12, Math.min((r.x1 - r.x0) / (x1 - x0 + 40), (r.y1 - r.y0) / (y1 - y0 + 40), 1.25));
    const r = kOf(gap) < 0.45 && gap.wx0 != null ? { ...gap, x0: gap.wx0, x1: gap.wx1 } : gap;
    const k = kOf(r);
    const target = { k, x: r.x0 + (r.x1 - r.x0) / 2 - ((x0 + x1) / 2) * k, y: r.y0 + (r.y1 - r.y0) / 2 - ((y0 + y1) / 2) * k };
    if (!animate) { glideId.current += 1; Object.assign(view.current, target); apply(); return; }
    glide(target);
  };

  // One glide at a time: a newer glide, a fit or the user's own wheel or pan ends it.
  const glide = (target) => {
    const id = (glideId.current += 1);
    const from = { ...view.current };
    const t0 = performance.now();
    const step = (t) => {
      if (id !== glideId.current) return;
      const p = Math.min(1, (t - t0) / 260);
      const e = 1 - (1 - p) ** 3;
      view.current.k = from.k + (target.k - from.k) * e;
      view.current.x = from.x + (target.x - from.x) * e;
      view.current.y = from.y + (target.y - from.y) * e;
      apply();
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  // For the keyboard: where the boxes are, the world point under the middle of the free gap,
  // and bringing a box into that gap (the zoom stays; the view only moves if the box is out).
  if (navRef) navRef.current = {
    pos: () => byId.current,
    centre: () => {
      const r = roomRef.current;
      const v = view.current;
      return r ? { x: ((r.x0 + r.x1) / 2 - v.x) / v.k, y: ((r.y0 + r.y1) / 2 - v.y) / v.k } : { x: 0, y: 0 };
    },
    reveal: (id) => {
      const n = byId.current.get(id);
      const r = roomRef.current;
      els.current.nodes.get(id)?.focus({ preventScroll: true });
      if (!n || !r) return;
      const v = view.current;
      const m = 32;
      const sx = n.x * v.k + v.x;
      const sy = n.y * v.k + v.y;
      const hw = (n.w * v.k) / 2;
      const hh = (n.h * v.k) / 2;
      if (sx - hw >= r.x0 + m && sx + hw <= r.x1 - m && sy - hh >= r.y0 + m && sy + hh <= r.y1 - m) return;
      v.user = true;
      glide({ k: v.k, x: (r.x0 + r.x1) / 2 - n.x * v.k, y: (r.y0 + r.y1) / 2 - n.y * v.k });
    },
  };

  // Edges go around the boxes in their way. While the boxes move, every tick gets the small
  // default search budget (a few ms); once they rest, one thorough pass.
  const draw = (settled = false) => {
    const pos = byId.current;
    for (const [id, el] of els.current.nodes) {
      const n = pos.get(id);
      if (n) el.setAttribute("transform", `translate(${(n.x - n.w / 2).toFixed(1)},${(n.y - n.h / 2).toFixed(1)})`);
    }
    const paths = routeAll(model.edges, pos, settled ? { budget: 200000 } : undefined);
    const labels = [];
    for (const e of model.edges) {
      const el = els.current.edges.get(e.id);
      const pts = paths.get(e.id);
      if (el && pts) el.setAttribute("d", rounded(pts));
      const label = e.label && els.current.labels.get(e.id);
      const at = label && labelAt(pts);
      if (at) {
        label.setAttribute("x", at.x.toFixed(1));
        label.setAttribute("y", at.y.toFixed(1));
        label.setAttribute("text-anchor", at.anchor);
        labels.push({ id: e.id, el: label, box: labelBox(e.label, at) });
      }
    }
    // A label that would sit on another label or on a box is left out.
    if (labels.length) {
      const boxes = [];
      for (const n of pos.values()) boxes.push({ x0: n.x - n.w / 2, y0: n.y - n.h / 2, x1: n.x + n.w / 2, y1: n.y + n.h / 2 });
      const keep = declutter(labels, boxes);
      for (const l of labels) l.el.setAttribute("visibility", keep.has(l.id) ? "visible" : "hidden");
    }
  };

  // A new model: carry over the positions of boxes that stay, start the new ones near
  // their parent, and run the simulation until it settles.
  useLayoutEffect(() => {
    const here = place;
    const arriving = lastPlace.current !== here;
    lastPlace.current = here;
    const old = byId.current;
    const saved = readPlace(session(), here);
    const next = new Map();
    // Soft edges (imports) are drawn but neither place a new box nor pull on the layout.
    const parent = new Map(model.edges.filter((e) => !e.soft).map((e) => [e.to, e.from]));
    let restored = 0;
    let known = 0;
    const unpack = (k) => k && { x: k.x, y: k.y, fx: k.pinned ? k.x : undefined, fy: k.pinned ? k.y : undefined };
    model.nodes.forEach((n, i) => {
      const live = old.get(n.id);
      const kept = unpack(saved.get(n.id));
      // Arriving at a level, where the boxes were left here wins; within a level, where they are now.
      const was = arriving ? (kept || live) : (live || kept);
      if (was) known += 1;
      if (was && was === kept) restored += 1;
      const p = next.get(parent.get(n.id));
      const a = (i * 2.399963) % (Math.PI * 2);
      const r = 40 + KINDS[n.kind] * 120 + (i % 7) * 6;
      next.set(n.id, {
        ...n,
        x: was ? was.x : p ? p.x + Math.cos(a) * 60 : Math.cos(a) * r,
        y: was ? was.y : p ? p.y + Math.sin(a) * 60 : Math.sin(a) * r,
        fx: was?.fx ?? (n.kind === "door" ? 0 : undefined),
        fy: was?.fy ?? (n.kind === "door" ? 0 : undefined),
      });
    });
    byId.current = next;
    const nodes = [...next.values()];
    for (const n of nodes) els.current.nodes.get(n.id)?.classList.toggle("pinned", pinnedBox(n));
    const links = model.edges.filter((e) => !e.soft).map((e) => ({ source: e.from, target: e.to, id: e.id }));
    sim.current?.stop();
    // Graphs keep close to their namespace and only nudge their neighbours; namespaces push
    // each other far apart, so every namespace reads as its own cluster.
    const s = forceSimulation(nodes)
      .force("link", forceLink(links).id((d) => d.id)
        .distance((l) => (l.target.kind === "graph" ? 12 + (l.target.w + l.source.w) / 4 : 30 + Math.sqrt(l.target.open ? l.target.count : 1) * 22))
        .strength((l) => (l.target.kind === "graph" ? 1 : 0.6)))
      .force("near", forceManyBody().strength((d) => (d.kind === "graph" ? -30 : 0)).distanceMax(160))
      .force("far", forceManyBody().strength((d) => (d.kind === "graph" ? 0 : -120 - Math.sqrt(d.open ? d.count : 1) * 60)).distanceMax(1100))
      .force("collide", forceCollide((d) => (d.kind === "graph" ? Math.max(d.w * 0.42, 24) + 3 : d.w * 0.45 + 8)).strength(0.85).iterations(2))
      .force("boxes", forceBoxes(14, 0.7))
      .force("x", forceX(0).strength(0.06))
      .force("y", forceY(0).strength(0.09))
      .alphaDecay(0.03)
      .alphaMin(0.004);
    const remember = () => writePlace(session(), here, nodes, pinnedBox);
    let ticks = 0;
    s.on("tick", () => {
      ticks += 1;
      draw();
      if (!view.current.user && ticks % 8 === 0) fit();
    });
    s.on("end", () => { draw(true); remember(); if (!view.current.user) fit(true); });
    sim.current = s;
    // Every box back where it was (some from this tab's memory): draw them there and do not
    // lay the level out again; a drag wakes the simulation as usual.
    if (restored && known === nodes.length) {
      s.stop();
      s.alpha(0);
      draw(true);
      if (!view.current.user) fit();
    }
    onReady?.(() => fit(true));
    return () => { s.stop(); if (nodes.length) remember(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model.key]);

  useEffect(() => { if (fitSignal) { view.current.user = false; fit(true); } }, [fitSignal]);
  useEffect(() => { if (!view.current.user) fit(); }, [room?.x0, room?.x1, room?.y0, room?.y1]);

  // Wheel zooms at the cursor; dragging the background pans; dragging a box moves and pins it.
  useEffect(() => {
    const svg = svgRef.current;
    const toWorld = (cx, cy) => ({ x: (cx - view.current.x) / view.current.k, y: (cy - view.current.y) / view.current.k });
    const onWheel = (e) => {
      e.preventDefault();
      const v = view.current;
      const k = Math.max(0.08, Math.min(4, v.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018))));
      v.x = e.clientX - ((e.clientX - v.x) * k) / v.k;
      v.y = e.clientY - ((e.clientY - v.y) * k) / v.k;
      v.k = k;
      v.user = true;
      glideId.current += 1;
      apply();
    };
    let drag = null;
    const onDown = (e) => {
      if (e.button !== 0) return;
      const g = e.target.closest?.("g.node");
      if (g) {
        const n = byId.current.get(g.dataset.id);
        if (!n) return;
        const w = toWorld(e.clientX, e.clientY);
        drag = { kind: "node", n, dx: n.x - w.x, dy: n.y - w.y, moved: false, sx: e.clientX, sy: e.clientY };
      } else {
        drag = { kind: "pan", x: e.clientX - view.current.x, y: e.clientY - view.current.y, moved: false, sx: e.clientX, sy: e.clientY };
      }
      svg.setPointerCapture(e.pointerId);
    };
    const onMove = (e) => {
      if (!drag) return;
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 3) return;
      drag.moved = true;
      if (drag.kind === "pan") {
        view.current.x = e.clientX - drag.x;
        view.current.y = e.clientY - drag.y;
        view.current.user = true;
        glideId.current += 1;
        apply();
        return;
      }
      const w = toWorld(e.clientX, e.clientY);
      drag.n.fx = w.x + drag.dx;
      drag.n.fy = w.y + drag.dy;
      els.current.nodes.get(drag.n.id)?.classList.add("pinned");
      sim.current?.alphaTarget(0.18).restart();
    };
    const onUp = (e) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      svg.releasePointerCapture?.(e.pointerId);
      sim.current?.alphaTarget(0);
      if (d.moved) { view.current.user = true; return; }
      onSelectRef.current(d.kind === "node" ? d.n.id : null);
    };
    const onDbl = (e) => {
      // Pointer capture sends the double-click to the svg itself: find the box under the pointer.
      const g = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("g.node");
      if (!g) return;
      const n = byId.current.get(g.dataset.id);
      if (!n || n.kind === "door") return;
      n.fx = undefined;
      n.fy = undefined;
      g.classList.remove("pinned");
      sim.current?.alpha(0.3).restart();
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    svg.addEventListener("pointerdown", onDown);
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerup", onUp);
    svg.addEventListener("pointercancel", onUp);
    svg.addEventListener("dblclick", onDbl);
    return () => {
      svg.removeEventListener("wheel", onWheel);
      svg.removeEventListener("pointerdown", onDown);
      svg.removeEventListener("pointermove", onMove);
      svg.removeEventListener("pointerup", onUp);
      svg.removeEventListener("pointercancel", onUp);
      svg.removeEventListener("dblclick", onDbl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One tab stop for the whole stage (the selected box, else the first): Tab reaches the
  // stage once, and arrows and Tab move inside it.
  const tabStop = selected && model.nodes.some((n) => n.id === selected) ? selected : model.nodes[0]?.id;

  // What the selection lights: the box, its edges and the boxes at their other ends.
  const lit = new Set();
  if (selected) {
    lit.add(selected);
    for (const e of model.edges) {
      if (e.from === selected || e.to === selected) { lit.add(e.id); lit.add(e.from); lit.add(e.to); }
    }
  }

  return (
    <svg ref={svgRef} className="k-stage" aria-label="graphs">
      <defs>
        <marker id="k-arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1,1 L7,4 L1,7" className="k-arrow"/>
        </marker>
      </defs>
      <g ref={worldRef} className={selected ? "k-world focus" : "k-world"}>
        <g className="k-edges">
          {model.edges.map((e) => (
            <path
              key={e.id}
              ref={(el) => (el ? els.current.edges.set(e.id, el) : els.current.edges.delete(e.id))}
              className={"k-edge" + (e.kind ? ` ${e.kind}` : "") + (lit.has(e.id) ? " hl" : "")}
              markerEnd="url(#k-arr)"
            >
              {e.kind === "imports" && <title>owl:imports</title>}
            </path>
          ))}
        </g>
        {/* An edge's own name (the predicate of a drawn row), on its longest run; near zoom only. */}
        <g className="k-elabels">
          {model.edges.filter((e) => e.label).map((e) => (
            <text
              key={e.id}
              ref={(el) => (el ? els.current.labels.set(e.id, el) : els.current.labels.delete(e.id))}
              className={"k-elabel" + (lit.has(e.id) ? " hl" : "")}
            >{e.label}</text>
          ))}
        </g>
        <g className="k-nodes">
          {/* Graphs first, hubs on top: a hub's name is never under a graph's box. */}
          {[...model.nodes].sort((a, b) => (a.kind === "graph" ? 0 : 1) - (b.kind === "graph" ? 0 : 1)).map((n) => (
            <g
              key={n.id}
              data-id={n.id}
              ref={(el) => (el ? els.current.nodes.set(n.id, el) : els.current.nodes.delete(n.id))}
              className={`node k-${n.kind} s-${n.state || "none"}${n.id === selected ? " sel" : ""}${lit.has(n.id) ? " hl" : ""}${pinnedBox(byId.current.get(n.id)) ? " pinned" : ""}${marks?.get(n.id) ? ` ${marks.get(n.id)}` : ""}`}
              tabIndex={n.id === tabStop ? 0 : -1}
            >
              <title>{[n.iri || n.label, badges?.get(n.id)?.title].filter(Boolean).join("\n")}</title>
              <rect className="box" width={n.w} height={n.h} rx={3}/>
              <circle className="led" cx={11} cy={n.h / 2 - (n.kind === "graph" ? 4 : 5)} r={3}/>
              <text className="label" x={20} y={n.h / 2 - (n.kind === "graph" ? 1 : 2)}>{n.short}</text>
              <text className="sub" x={20} y={n.h / 2 + 10}>{n.subShort ?? n.sub}</text>
              <text className="val" x={n.w - 7} y={n.h / 2 - (n.kind === "graph" ? 1 : 2)}>{n.val}</text>
              {badges?.get(n.id) && (() => {
                const b = badges.get(n.id);
                const w = b.text.length * 5.5 + 8;
                return (
                  <g className="k-badge" transform={`translate(${(n.w - w - 4).toFixed(1)},-7)`}>
                    <rect width={w} height={12} rx={2}/>
                    <text x={w / 2} y={9}>{b.text}</text>
                  </g>
                );
              })()}
              {n.size != null && (
                <>
                  <rect className="meter" x={1} y={n.h - 3} width={n.w - 2} height={2}/>
                  <rect className="meter-fill" x={1} y={n.h - 3} width={Math.max(1, (n.w - 2) * n.size)} height={2}/>
                </>
              )}
            </g>
          ))}
        </g>
      </g>
    </svg>
  );
}
