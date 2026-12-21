import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import { farLabels, groupFrames, lineNames, nameSize, rounded, routeAll } from "./route.js";
import { carriedFrom } from "./carry.js";
import { forceBoxes, overlaps } from "./forces.js";
import { forgetPlace, readPlace, writePlace } from "./places.js";
import { boxInRoom, coastStep, flight, frameFocus, nearestNeighbours, pinchView, releaseVelocity, wheelIntent, zoomAbout } from "./camera.js";
import { DEFAULTS, MOTION } from "./prefs.js";
import { MINI, allSeen, boundsOf, boxesPath, centreOn, cornerRect, fromMini, miniFrame, quietCorner, seenRect } from "./minimap.js";

// The stage: boxes laid out by a force simulation that settles and then stops, joined by
// right-angle edges. React draws the elements once per model; every tick after that only
// moves them, so dragging stays smooth. The camera flies (out a little, across, in again)
// rather than jumps; a trackpad pans with two fingers and zooms with a pinch; a swipe coasts.

const KINDS = { door: 0, ns: 1, graph: 2 };

// A box the user pinned (the door is always fixed at the centre; that is not a pin).
const pinnedBox = (n) => !!n && n.kind !== "door" && n.fx != null;

// The tab's sessionStorage, or nothing where the browser refuses it.
const session = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };

const lerp = (a, b, t) => a + (b - a) * t;
// Which line names win a crowded spot: a link that was used over one only declared, over the
// rest (kinds, types, imports); among links of a kind, the most used.
const lineRank = (e) => (e.kind === "rel" ? 3 : e.kind === "rel decl" ? 2 : 1) * 1e9 + (e.n || 0);

// What a screen reader says a box is: its kind, its whole name, and what is written under it.
const KIND_WORD = { door: "centre", ns: "namespace", graph: "graph" };
const ROLE_WORD = { class: "class", pred: "predicate", iri: "term", lit: "literal", blank: "blank node", hub: "group", more: "more links", page: "more instances", graph: "graph", diff: "comparison", dpred: "predicate that differs", dclass: "class that differs", dblank: "blank nodes that differ" };
const spoken = (n) => {
  const name = String(n.iri || n.value || n.label || "");
  return [ROLE_WORD[n.role] || KIND_WORD[n.kind] || "box", name.length > 120 ? `${name.slice(0, 117)}…` : name, n.sub, n.val].filter(Boolean).join(", ");
};

export function Stage({ model, edgeMarks = null, place = "catalog", label = "the stage", selected, onSelect, onDouble, onSettle, room, focusRoom, fitSignal, onReady, marks, badges, navRef, mini = false, prefs = DEFAULTS }) {
  const lastPlace = useRef(null);
  const svgRef = useRef(null);
  const worldRef = useRef(null);
  const gridRef = useRef(null);
  const dotRef = useRef(null);
  const glowRef = useRef(null);
  const glowGradRef = useRef(null);
  const sim = useRef(null);
  const view = useRef({ k: 1, x: 0, y: 0, user: false });
  const glideId = useRef(0);
  const keyZoom = useRef(null);
  // The overview's corner of the free room (see quietCorner).
  const [corner, setCorner] = useState("bl");
  const cornerRef = useRef("bl");
  const els = useRef({ nodes: new Map(), edges: new Map(), labels: new Map(), frames: new Map() });
  const byId = useRef(new Map());
  const roomRef = useRef(room);
  roomRef.current = room;
  // Whether a graph's two lists stand stacked (an upright room) or side by side; turning a
  // phone flips it, and the lists move to the arrangement that fits.
  const listsUpright = !!room && model.nodes.some((n) => n.tx != null)
    && (room.y1 - room.y0) / Math.max(1, room.x1 - room.x0) / 0.6 > 1.4;
  const focusRoomRef = useRef(focusRoom);
  focusRoomRef.current = focusRoom || room;
  const modelRef = useRef(model);
  modelRef.current = model;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  // The pointer handlers are bound once; they call whatever onSelect is current.
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onDoubleRef = useRef(onDouble);
  onDoubleRef.current = onDouble;
  // A zoom by the user's own hand (wheel or pinch), told once it has come to rest: the zoom
  // and the world point in the middle of the free gap.
  const onSettleRef = useRef(onSettle);
  onSettleRef.current = onSettle;
  const settleTimer = useRef(0);
  // The zoom before the gesture began (`before`, from its first step): so a listener can tell in from out.
  const settleFrom = useRef(null);
  const settleSoon = (before) => {
    if (settleFrom.current == null && Number.isFinite(before)) settleFrom.current = before;
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      const v = view.current;
      const r = focusRoomRef.current;
      const centre = r ? { x: ((r.x0 + r.x1) / 2 - v.x) / v.k, y: ((r.y0 + r.y1) / 2 - v.y) / v.k } : { x: 0, y: 0 };
      const k0 = settleFrom.current;
      settleFrom.current = null;
      onSettleRef.current?.({ k: v.k, k0, centre, pos: byId.current });
    }, 450);
  };
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  const pace = () => MOTION[prefsRef.current?.motion]?.pace ?? 1;
  const spacing = prefs?.spacing ?? 1;

  // The overview in the room's corner: the boxes are redrawn when they move, the view
  // rectangle when the camera does; both at most once a frame.
  const miniRef = useRef(null);
  const miniPaths = useRef({ graphs: null, hubs: null, sel: null, view: null });
  const miniState = useRef({ frame: null, bounds: null, raf: 0, boxes: false });
  const drawMini = (boxes = false) => {
    const m = miniState.current;
    m.boxes = m.boxes || boxes;
    if (m.raf || !miniRef.current) return;
    m.raf = requestAnimationFrame(() => {
      m.raf = 0;
      const el = miniRef.current;
      const p = miniPaths.current;
      const r = roomRef.current;
      if (!el || !r) return;
      if (m.boxes || !m.frame) {
        m.boxes = false;
        const pos = byId.current;
        m.bounds = boundsOf(pos);
        m.frame = m.bounds && miniFrame(m.bounds);
        const nodes = [...pos.values()];
        const sel = selectedRef.current;
        if (m.frame) {
          p.graphs?.setAttribute("d", boxesPath(nodes, m.frame, (n) => n.kind === "graph" && n.id !== sel));
          p.hubs?.setAttribute("d", boxesPath(nodes, m.frame, (n) => n.kind !== "graph" && n.id !== sel));
          p.sel?.setAttribute("d", boxesPath(nodes, m.frame, (n) => n.id === sel));
        }
      }
      const seen = seenRect(view.current, r);
      // A drawing that overshoots the room by a few pixels is all in view, for this purpose; and
      // a free room too small to hold the map beside the drawing (a card or deck took the rest)
      // is better left to the drawing.
      const fr = focusRoomRef.current || r;
      const cramped = fr.x1 - fr.x0 < MINI.w * 3 || fr.y1 - fr.y0 < MINI.h * 2.2 + 40;
      const off = !m.frame || cramped || allSeen(m.bounds, seen, 16 / view.current.k);
      el.classList.toggle("off", off);
      // Once the camera rests, the overview takes the quietest corner (never mid-move).
      clearTimeout(m.pickT);
      if (!off) {
        m.pickT = setTimeout(() => {
          const c = quietCorner(byId.current.values(), view.current, focusRoomRef.current || roomRef.current, cornerRef.current);
          if (c !== cornerRef.current) { cornerRef.current = c; setCorner(c); }
        }, 600);
      }
      if (m.frame && p.view) {
        const f = m.frame;
        p.view.setAttribute("x", (seen.x0 * f.s + f.ox).toFixed(1));
        p.view.setAttribute("y", (seen.y0 * f.s + f.oy).toFixed(1));
        p.view.setAttribute("width", Math.max(2, (seen.x1 - seen.x0) * f.s).toFixed(1));
        p.view.setAttribute("height", Math.max(2, (seen.y1 - seen.y0) * f.s).toFixed(1));
      }
    });
  };
  useEffect(() => { drawMini(true); }, [mini, selected, room?.x0, room?.x1, room?.y0, room?.y1, focusRoom?.x1, focusRoom?.y1]);
  useEffect(() => () => { cancelAnimationFrame(miniState.current.raf); clearTimeout(miniState.current.pickT); }, []);

  // Detail follows the zoom: far out only names, farther out only namespaces. The dotted
  // ground moves with the world, its spacing stepping by four so it stays a quiet texture.
  const lod = useRef("");
  const gridStep = useRef(0);
  const apply = () => {
    const v = view.current;
    const w = worldRef.current;
    if (!w) return;
    const t = `translate(${v.x.toFixed(1)},${v.y.toFixed(1)}) scale(${v.k.toFixed(4)})`;
    w.setAttribute("transform", t);
    w.style.setProperty("--k", v.k.toFixed(3));
    const level = v.k < 0.32 ? "lod-far" : v.k < 0.6 ? "lod-mid" : v.k < 0.9 ? "lod-near" : "";
    if (level !== lod.current) {
      w.classList.remove("lod-far", "lod-mid", "lod-near");
      if (level) w.classList.add(level);
      lod.current = level;
    }
    hubNames(level, v.k);
    placeNames(v.k);
    drawMini();
    const grid = gridRef.current;
    if (grid) {
      let s = 32;
      while (s * v.k < 22) s *= 4;
      while (s * v.k > 88) s /= 4;
      if (s !== gridStep.current) {
        gridStep.current = s;
        grid.setAttribute("width", String(s));
        grid.setAttribute("height", String(s));
        dotRef.current?.setAttribute("cx", String(s / 2));
        dotRef.current?.setAttribute("cy", String(s / 2));
      }
      dotRef.current?.setAttribute("r", (0.9 / v.k).toFixed(3));
      grid.setAttribute("patternTransform", t);
    }
  };

  // Far out, hub names keep a fixed size on screen and would collide: the less important ones
  // are hidden. Panning moves them all alike, so only a zoom step or a move of the boxes asks
  // again.
  const litRef = useRef(new Set());
  const far = useRef({ k: 0, dirty: false, hidden: new Set() });
  const hubNames = (level, k) => {
    const f = far.current;
    if (level !== "lod-far") {
      if (f.hidden.size) {
        for (const id of f.hidden) els.current.nodes.get(id)?.querySelector("text.label")?.removeAttribute("visibility");
        f.hidden.clear();
      }
      f.k = 0;
      return;
    }
    if (!f.dirty && f.k && Math.abs(k - f.k) / k < 0.03) return;
    f.k = k;
    f.dirty = false;
    // Hubs, and the graphs the selection lights (their names stay on far out): a big
    // neighbourhood would pile its names up, so the less important ones are hidden too.
    const hubs = [...byId.current.values()].filter((n) => n.kind !== "graph" || litRef.current.has(n.id));
    const keep = farLabels(hubs, k, litRef.current, selectedRef.current);
    const hidden = new Set();
    for (const n of hubs) {
      const t = els.current.nodes.get(n.id)?.querySelector("text.label");
      if (!t) continue;
      if (keep.has(n.id)) t.removeAttribute("visibility");
      else { t.setAttribute("visibility", "hidden"); hidden.add(n.id); }
    }
    // A name hidden under the last selection whose box is no longer asked about (it is not
    // lit now) shows again: otherwise it would stay hidden at every zoom.
    for (const id of f.hidden) if (!hidden.has(id)) els.current.nodes.get(id)?.querySelector("text.label")?.removeAttribute("visibility");
    f.hidden = hidden;
  };

  // The glow at the edge a push travels toward: strong pushes glow brighter, then it fades.
  const glow = useRef({ x: 0, y: 0, raf: 0 });
  const fadeGlow = () => {
    const g = glow.current;
    g.x *= 0.86;
    g.y *= 0.86;
    const m = Math.hypot(g.x, g.y);
    const el = glowRef.current;
    const grad = glowGradRef.current;
    if (el && grad) {
      grad.setAttribute("cx", (0.5 + 0.52 * (m ? g.x / m : 0)).toFixed(3));
      grad.setAttribute("cy", (0.5 + 0.52 * (m ? g.y / m : 0)).toFixed(3));
      el.style.opacity = Math.min(0.6, m / 140).toFixed(3);
    }
    g.raf = m > 1.5 ? requestAnimationFrame(fadeGlow) : 0;
    if (!g.raf && el) el.style.opacity = "0";
  };
  const push = (dx, dy) => {
    if (!pace()) return;
    const g = glow.current;
    g.x = g.x * 0.7 + dx;
    g.y = g.y * 0.7 + dy;
    if (!g.raf) g.raf = requestAnimationFrame(fadeGlow);
  };

  // The view that shows every box in the room. `floor` keeps an automatic fit readable: a
  // big level then reaches past the window and is panned, rather than shrunk to specks.
  const fitTarget = (floor = 0.06) => {
    const ns = [...byId.current.values()];
    if (!ns.length || !roomRef.current) return null;
    // A graph's two lists are read by name: the automatic fit stays in the band where names
    // show (a long list then runs past the room, centred on the graph, and is panned); 0 still
    // fits everything.
    if (floor === AUTO_FLOOR && ns.some((n) => n.tx != null)) floor = LIST_FLOOR;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of ns) {
      x0 = Math.min(x0, n.x - n.w / 2); x1 = Math.max(x1, n.x + n.w / 2);
      y0 = Math.min(y0, n.y - n.h / 2); y1 = Math.max(y1, n.y + n.h / 2);
    }
    // The free part of the room: with a card docked, the drawing fits beside it, never under it.
    const gap = focusRoomRef.current || roomRef.current;
    const kOf = (r) => Math.max(floor, Math.min((r.x1 - r.x0) / (x1 - x0 + 40), (r.y1 - r.y0) / (y1 - y0 + 40), 1.25));
    const r = kOf(gap) < 0.45 && gap.wx0 != null ? { ...gap, x0: gap.wx0, x1: gap.wx1 } : gap;
    const k = kOf(r);
    return { k, x: r.x0 + (r.x1 - r.x0) / 2 - ((x0 + x1) / 2) * k, y: r.y0 + (r.y1 - r.y0) / 2 - ((y0 + y1) / 2) * k };
  };
  const AUTO_FLOOR = 0.24;
  const LIST_FLOOR = 0.34;
  const fit = (animate = false, floor = AUTO_FLOOR) => {
    const target = fitTarget(floor);
    if (!target) return;
    if (!animate) { glideId.current += 1; Object.assign(view.current, target); apply(); return; }
    glide(target);
  };
  // While a level lays itself out, the view eases toward the fit instead of jumping to it.
  const easeFit = () => {
    const target = fitTarget(AUTO_FLOOR);
    if (!target) return;
    const v = view.current;
    const t = pace() ? 0.14 : 1;
    v.k = lerp(v.k, target.k, t);
    v.x = lerp(v.x, target.x, t);
    v.y = lerp(v.y, target.y, t);
    apply();
  };

  // One flight at a time: a newer flight, a fit or the user's own wheel, pan or pinch ends it.
  const glide = (target) => {
    const id = (glideId.current += 1);
    const p = pace();
    const r = roomRef.current || { x0: 0, x1: innerWidth, y0: 0, y1: innerHeight };
    if (!p) { Object.assign(view.current, { k: target.k, x: target.x, y: target.y }); apply(); return; }
    const f = flight(view.current, target, r, p);
    const t0 = performance.now();
    const step = (t) => {
      if (id !== glideId.current) return;
      const q = Math.min(1, (t - t0) / f.ms);
      Object.assign(view.current, f.at(q));
      apply();
      if (q < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  // A selected box and its nearest neighbours fly into the free part of the room (the card
  // takes its corner): the focus is framed, never covered.
  const focusAt = useRef(0);
  const frameSelected = () => {
    const id = selectedRef.current;
    const n = id && byId.current.get(id);
    const r = focusRoomRef.current;
    if (!n || !r) return;
    const target = frameFocus(view.current, n, nearestNeighbours(byId.current, modelRef.current.edges, id), r);
    if (!target) return;
    view.current.user = true;
    glide(target);
  };
  useEffect(() => {
    if (!selected) return;
    focusAt.current = performance.now();
    frameSelected();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);
  // A window that changes size (a phone turned, a window dragged smaller): a selection the new
  // room no longer holds flies back into it; one still in view stays where it is.
  const frameRef = useRef(null);
  frameRef.current = frameSelected;
  useEffect(() => {
    let t = 0;
    const onResize = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        const n = selectedRef.current && byId.current.get(selectedRef.current);
        const r = focusRoomRef.current;
        if (n && r && !boxInRoom(view.current, n, r)) frameRef.current?.();
      }, 320);
    };
    addEventListener("resize", onResize);
    return () => { removeEventListener("resize", onResize); clearTimeout(t); };
  }, []);

  // For the keyboard: where the boxes are, the world point under the middle of the free gap,
  // and focusing a box (the selection's flight brings it into view).
  if (navRef) navRef.current = {
    pos: () => byId.current,
    centre: () => {
      const r = focusRoomRef.current;
      const v = view.current;
      return r ? { x: ((r.x0 + r.x1) / 2 - v.x) / v.k, y: ((r.y0 + r.y1) / 2 - v.y) / v.k } : { x: 0, y: 0 };
    },
    reveal: (id) => { els.current.nodes.get(id)?.focus({ preventScroll: true }); },
    // The selection's flight again (after a pan away): the same box, framed once more.
    frame: () => frameRef.current?.(),
    // The keyboard's zoom (+ and −): about the middle of the free room, eased, and told once
    // it has come to rest like a zoom by hand (so zooming in brings more here too).
    zoomBy: (factor) => {
      const r = focusRoomRef.current || roomRef.current;
      const cx = r ? (r.x0 + r.x1) / 2 : innerWidth / 2;
      const cy = r ? (r.y0 + r.y1) / 2 : innerHeight / 2;
      const from = { ...view.current };
      // Presses while one is still easing add up: the next aims from where the last was going.
      const going = keyZoom.current?.id === glideId.current ? keyZoom.current.k : from.k;
      const to = zoomAbout(from, (going * factor) / from.k, cx, cy);
      if (to.k === from.k) return;
      const id = (glideId.current += 1);
      keyZoom.current = { id, k: to.k };
      const dur = 280 * pace();
      // Motion "still" (or reduced motion): straight there.
      if (!dur) { Object.assign(view.current, to, { user: true }); apply(); settleSoon(from.k); return; }
      const t0 = performance.now();
      const step = (t) => {
        if (id !== glideId.current) return;
        // A frame stamped before t0 counts as the start, never as a step backwards.
        const u = Math.max(0, Math.min(1, (t - t0) / dur));
        const e = 1 - (1 - u) ** 3;
        Object.assign(view.current, zoomAbout(from, (to.k / from.k) ** e, cx, cy), { user: true });
        apply();
        if (u < 1) requestAnimationFrame(step); else settleSoon(from.k);
      };
      requestAnimationFrame(step);
    },
    // Lets every pinned box go; the layout eases round them. Says how many were pinned.
    unpin: () => {
      let n = 0;
      for (const b of byId.current.values()) {
        if (!pinnedBox(b)) continue;
        b.fx = undefined;
        b.fy = undefined;
        els.current.nodes.get(b.id)?.classList.remove("pinned");
        n += 1;
      }
      if (n) sim.current?.alpha(0.3).restart();
      return n;
    },
    // Forgets where this level's boxes were left and lays it out again from the start, the
    // camera following it.
    relayout: () => {
      forgetPlace(session(), lastPlace.current);
      const sp = spacing;
      [...byId.current.values()].forEach((b, i) => {
        els.current.nodes.get(b.id)?.classList.remove("pinned");
        if (b.kind === "door") { b.x = 0; b.y = 0; b.fx = 0; b.fy = 0; return; }
        const a = (i * 2.399963) % (Math.PI * 2);
        const r = (40 + KINDS[b.kind] * 120 + (i % 7) * 6) * sp;
        b.x = Math.cos(a) * r;
        b.y = Math.sin(a) * r;
        b.vx = 0;
        b.vy = 0;
        b.fx = undefined;
        b.fy = undefined;
      });
      view.current.user = false;
      sim.current?.alpha(1).restart();
    },
  };

  // Edges go around the boxes in their way. While the boxes move, every tick gets the small
  // default search budget (a few ms); once they rest, one thorough pass.
  const draw = (settled = false) => {
    const pos = byId.current;
    far.current.dirty = true;
    if (lod.current === "lod-far") hubNames("lod-far", view.current.k);
    drawMini(true);
    for (const [id, el] of els.current.nodes) {
      const n = pos.get(id);
      if (n) el.setAttribute("transform", `translate(${(n.x - n.w / 2).toFixed(1)},${(n.y - n.h / 2).toFixed(1)})`);
    }
    // A list's frame holds its hub and its leaves; the lines that only say "in this list" are not drawn.
    if (els.current.frames.size) {
      for (const [id, f] of groupFrames(pos, 14)) {
        const el = els.current.frames.get(id);
        if (!el) continue;
        el.setAttribute("x", f.x0.toFixed(1));
        el.setAttribute("y", f.y0.toFixed(1));
        el.setAttribute("width", (f.x1 - f.x0).toFixed(1));
        el.setAttribute("height", (f.y1 - f.y0).toFixed(1));
      }
    }
    const edges = modelRef.current.edges.filter((e) => !e.hidden);
    const paths = routeAll(edges, pos, settled ? { budget: 200000 } : undefined);
    const lines = [];
    for (const e of edges) {
      const el = els.current.edges.get(e.id);
      const pts = paths.get(e.id);
      if (el && pts) el.setAttribute("d", rounded(pts));
      const label = e.label && els.current.labels.get(e.id);
      if (label && pts) lines.push({ id: e.id, el: label, text: e.label, pts, rank: lineRank(e) });
    }
    const boxes = [];
    if (lines.length) for (const n of pos.values()) boxes.push({ x0: n.x - n.w / 2, y0: n.y - n.h / 2, x1: n.x + n.w / 2, y1: n.y + n.h / 2 });
    names.current = { lines, boxes, k: 0 };
    placeNames(view.current.k);
  };

  // Lines' names: the same size on screen, so the closer you get the more of them fit; far out
  // none, middling only the selection's. Panning moves them all alike, so only a zoom step or a
  // move of the boxes places them again.
  const names = useRef({ lines: [], boxes: [], k: 0 });
  const namesRef = useRef(null);
  const placeNames = (k) => {
    const nm = names.current;
    if (namesRef.current) namesRef.current.style.fontSize = `${nameSize(k).toFixed(2)}px`;
    if (!nm.lines.length || (nm.k && Math.abs(k - nm.k) / k < 0.03)) return;
    nm.k = k;
    for (const l of nm.lines) l.lit = l.el.classList.contains("hl");
    const at = lineNames(nm.lines, nm.boxes, k);
    for (const l of nm.lines) {
      const a = at.get(l.id);
      if (!a) { l.el.setAttribute("visibility", "hidden"); continue; }
      l.el.setAttribute("x", a.x.toFixed(1));
      l.el.setAttribute("y", a.y.toFixed(1));
      l.el.setAttribute("text-anchor", a.anchor);
      l.el.setAttribute("visibility", "visible");
    }
  };

  // A new model (or a new spacing): carry over the positions of boxes that stay, start the
  // new ones near their parent, and run the simulation until it settles. The more of the
  // level is already in place, the gentler the restart.
  const lastSpacing = useRef(spacing);
  useLayoutEffect(() => {
    const here = place;
    const arriving = lastPlace.current !== here;
    lastPlace.current = here;
    const respaced = lastSpacing.current !== spacing;
    lastSpacing.current = spacing;
    const old = byId.current;
    const saved = readPlace(session(), here);
    const next = new Map();
    // Soft edges (imports) are drawn but neither place a new box nor pull on the layout.
    // A new box starts beside a box it is linked to that is already placed, whichever end of the
    // edge that is (an instance's edge points at its class; a link in, at the term).
    const linked = new Map();
    for (const e of model.edges) {
      if (e.soft) continue;
      if (!linked.has(e.to)) linked.set(e.to, []);
      if (!linked.has(e.from)) linked.set(e.from, []);
      linked.get(e.to).push(e.from);
      linked.get(e.from).push(e.to);
    }
    // The pull to the middle follows the room's shape: a tall room (a phone held upright)
    // pulls harder sideways, so the level grows down the screen instead of past its edges.
    const r = roomRef.current;
    const tall = r ? Math.min(3, Math.max(1, (r.y1 - r.y0) / Math.max(1, r.x1 - r.x0) / 0.6)) : 1;
    const upright = tall > 1.4;
    let restored = 0;
    let known = 0;
    const unpack = (k) => k && { x: k.x, y: k.y, fx: k.pinned ? k.x : undefined, fy: k.pinned ? k.y : undefined };
    model.nodes.forEach((n, i) => {
      const live = old.get(n.id);
      // A box with a spot of its own (a list) goes back to the spot that fits this room; only
      // where the user pinned it is remembered.
      const kept = n.tx != null && !saved.get(n.id)?.pinned ? null : unpack(saved.get(n.id));
      // Arriving at a level, where the boxes were left here wins; within a level, where they are now.
      const was = carriedFrom(n, live, kept, arriving);
      // A list box with nowhere to come back to starts at its spot, so a list appears in place
      // instead of being laid out again from its hub.
      const spot = !was && n.tx != null ? { x: (upright ? n.ux ?? n.tx : n.tx) * spacing, y: (upright ? n.uy ?? n.ty : n.ty) * spacing } : null;
      if (was || spot) known += 1;
      if (was && was === kept) restored += 1;
      const p = (linked.get(n.id) || []).map((id) => next.get(id)).find(Boolean);
      const a = (i * 2.399963) % (Math.PI * 2);
      const r = (40 + KINDS[n.kind] * 120 + (i % 7) * 6) * spacing;
      next.set(n.id, {
        ...n,
        x: was ? was.x : spot ? spot.x : p ? p.x + Math.cos(a) * 60 * spacing : Math.cos(a) * r,
        y: was ? was.y : spot ? spot.y : p ? p.y + Math.sin(a) * 60 * spacing : Math.sin(a) * r,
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
    // each other far apart, so every namespace reads as its own cluster. The spacing knob
    // scales every distance; the pull to the middle is light, so a big level spreads out
    // past the window instead of being squeezed into it.
    const sp = spacing;
    // Boxes with a row (the class map's subclass tree) are drawn in rows, top-down.
    const rows = Math.max(0, ...nodes.map((n) => n.layer ?? 0));
    const rowY = (d) => (d.layer - rows / 2) * 120 * sp;
    const s = forceSimulation(nodes)
      .force("link", forceLink(links).id((d) => d.id)
        .distance((l) => sp * (l.target.kind === "graph" ? 12 + (l.target.w + l.source.w) / 4 : 30 + Math.sqrt(l.target.open ? l.target.count : 1) * 22))
        // A box with a spot of its own (a list) is held by its spot, not pulled round its hub;
        // a line between two such boxes does not pull at all (it bent the far columns inward).
        .strength((l) => (l.target.tx != null ? (l.source.tx != null ? 0 : 0.02) : l.target.kind === "graph" ? 1 : 0.6)))
      .force("near", forceManyBody().strength((d) => (d.kind === "graph" && d.tx == null ? -30 * sp : 0)).distanceMax(160 * sp))
      .force("far", forceManyBody().strength((d) => (d.kind === "graph" || d.tx != null ? 0 : (-120 - Math.sqrt(d.open ? d.count : 1) * 60) * sp)).distanceMax(1100 * sp))
      .force("collide", forceCollide((d) => (d.tx != null ? 12 : d.kind === "graph" ? Math.max(d.w * 0.42, 24) + 3 * sp : d.w * 0.45 + 8 * sp)).strength(0.85).iterations(2))
      .force("boxes", forceBoxes(14 * sp, 0.7))
      // Boxes with a spot of their own (a graph's two lists) are held there: side by side, or
      // stacked in an upright room.
      .force("x", forceX((d) => (d.tx != null ? (upright ? d.ux : d.tx) * sp : 0)).strength((d) => (d.tx != null ? 0.5 : 0.035 * tall)))
      .force("y", forceY((d) => (d.layer != null ? rowY(d) : d.tx != null ? (upright ? d.uy : d.ty) * sp : 0))
        .strength((d) => (d.layer != null ? 0.2 : d.tx != null ? 0.5 : 0.05 / tall)))
      .velocityDecay(0.5)
      .alphaDecay(0.03)
      .alphaMin(0.004);
    const share = nodes.length ? known / nodes.length : 0;
    s.alpha(respaced ? 0.7 : Math.max(0.3, 1 - 0.7 * share));
    const remember = () => writePlace(session(), here, nodes, pinnedBox);
    s.on("tick", () => {
      draw();
      if (!view.current.user) easeFit();
    });
    s.on("end", () => {
      draw(true);
      remember();
      // A selection made a moment ago is framed again where its neighbours came to rest.
      if (selectedRef.current && performance.now() - focusAt.current < 6000) frameSelected();
      else if (!view.current.user) fit(true);
    });
    sim.current = s;
    // Every box back where it was (some from this tab's memory): draw them there and do not
    // lay the level out again; a drag wakes the simulation as usual. Boxes that came back on
    // top of each other (their sizes changed since) are first eased apart.
    if (restored && known === nodes.length && !respaced && overlaps(nodes) > 0) s.alpha(0.2);
    else if (restored && known === nodes.length && !respaced) {
      s.stop();
      s.alpha(0);
      draw(true);
      // Arriving with a selection (a bookmark, a shared link): fly to it rather than fit.
      if (selectedRef.current && byId.current.has(selectedRef.current) && performance.now() - focusAt.current < 6000) frameSelected();
      else if (!view.current.user) fit();
    }
    onReady?.(() => fit(true, 0.06));
    return () => { s.stop(); if (nodes.length) remember(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model.key, spacing, listsUpright]);

  useEffect(() => { if (fitSignal) { view.current.user = false; fit(true, 0.06); } }, [fitSignal]);
  useEffect(() => { if (!view.current.user) fit(); }, [room?.x0, room?.x1, room?.y0, room?.y1]);

  // The wheel: a trackpad pans with two fingers and zooms with a pinch; a mouse wheel zooms at
  // the cursor (the preference can fix either). Dragging the background pans and a fast
  // release coasts; dragging a box moves and pins it; two fingers on a touch screen pinch.
  useEffect(() => {
    const svg = svgRef.current;
    const toWorld = (cx, cy) => ({ x: (cx - view.current.x) / view.current.k, y: (cy - view.current.y) / view.current.k });
    // The view that centres the room on the overview point under the pointer.
    const miniTarget = (e) => {
      const el = miniRef.current;
      const f = miniState.current.frame;
      const r = roomRef.current;
      if (!el || !f || !r) return null;
      const b = el.getBoundingClientRect();
      return centreOn(view.current, r, fromMini(f, e.clientX - b.left, e.clientY - b.top));
    };
    const memo = {};
    const onWheel = (e) => {
      e.preventDefault();
      const v = view.current;
      const it = wheelIntent(e, memo, performance.now(), prefsRef.current?.wheel);
      // Over the overview, a zoom keeps the middle of the room where it is.
      const r = e.target.closest?.(".k-mini") && roomRef.current;
      const at = r ? { x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 } : { x: e.clientX, y: e.clientY };
      if (it.kind === "zoom") { const k0 = v.k; Object.assign(v, zoomAbout(v, it.factor, at.x, at.y)); settleSoon(k0); }
      else { v.x += it.dx; v.y += it.dy; push(it.dx, it.dy); }
      v.user = true;
      glideId.current += 1;
      apply();
    };
    const coast = (vel) => {
      const id = (glideId.current += 1);
      let last = performance.now();
      const step = (t) => {
        if (id !== glideId.current) return;
        const s = coastStep(vel, Math.min(48, t - last));
        last = t;
        view.current.x += s.dx;
        view.current.y += s.dy;
        push(s.dx * 0.6, s.dy * 0.6);
        apply();
        vel = s;
        if (!s.done) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
    const touches = new Map();
    let pinch = null;
    let drag = null;
    const onDown = (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      // A press catches a flight or a coast where it is.
      glideId.current += 1;
      if (e.pointerType === "touch") {
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touches.size === 2) {
          const [a, b] = [...touches.values()];
          pinch = { a0: a, b0: b, v0: { ...view.current } };
          drag = null;
          svg.setPointerCapture(e.pointerId);
          return;
        }
      }
      // On the overview: a press flies there, a drag moves the view along.
      if (e.target.closest?.(".k-mini")) {
        drag = { kind: "mini", moved: false, sx: e.clientX, sy: e.clientY };
        svg.setPointerCapture(e.pointerId);
        return;
      }
      const g = e.target.closest?.("g.node");
      if (g) {
        const n = byId.current.get(g.dataset.id);
        if (!n) return;
        const w = toWorld(e.clientX, e.clientY);
        drag = { kind: "node", n, dx: n.x - w.x, dy: n.y - w.y, moved: false, sx: e.clientX, sy: e.clientY };
      } else {
        drag = { kind: "pan", x: e.clientX - view.current.x, y: e.clientY - view.current.y, moved: false, sx: e.clientX, sy: e.clientY, samples: [] };
      }
      svg.setPointerCapture(e.pointerId);
    };
    const onMove = (e) => {
      if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch) {
        if (touches.size < 2) return;
        const [a, b] = [...touches.values()];
        Object.assign(view.current, pinchView(pinch.v0, pinch.a0, pinch.b0, a, b));
        view.current.user = true;
        apply();
        settleSoon(pinch.v0.k);
        return;
      }
      if (!drag) return;
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 4) return;
      drag.moved = true;
      if (drag.kind === "mini") {
        const to = miniTarget(e);
        if (to) { Object.assign(view.current, to); view.current.user = true; apply(); }
        return;
      }
      if (drag.kind === "pan") {
        const nx = e.clientX - drag.x;
        const ny = e.clientY - drag.y;
        push(nx - view.current.x, ny - view.current.y);
        view.current.x = nx;
        view.current.y = ny;
        view.current.user = true;
        drag.samples.push({ t: performance.now(), x: e.clientX, y: e.clientY });
        if (drag.samples.length > 12) drag.samples.shift();
        apply();
        return;
      }
      const w = toWorld(e.clientX, e.clientY);
      drag.n.fx = w.x + drag.dx;
      drag.n.fy = w.y + drag.dy;
      els.current.nodes.get(drag.n.id)?.classList.add("pinned");
      sim.current?.alphaTarget(0.08).restart();
    };
    const onUp = (e) => {
      touches.delete(e.pointerId);
      svg.releasePointerCapture?.(e.pointerId);
      if (pinch) {
        // The pinch ends when a finger lifts; the other finger does not then select or pan.
        if (touches.size < 2) pinch = null;
        drag = null;
        return;
      }
      if (!drag) return;
      const d = drag;
      drag = null;
      sim.current?.alphaTarget(0);
      if (d.kind === "mini") {
        if (!d.moved) { const to = miniTarget(e); if (to) { view.current.user = true; glide(to); } }
        return;
      }
      if (d.moved) {
        view.current.user = true;
        if (d.kind === "pan" && pace()) {
          const vel = releaseVelocity(d.samples, performance.now());
          if (Math.hypot(vel.vx, vel.vy) > 0.25) coast(vel);
        }
        return;
      }
      onSelectRef.current(d.kind === "node" ? d.n.id : null, { shift: e.shiftKey });
    };
    const onDbl = (e) => {
      // Pointer capture sends the double-click to the svg itself: find the box under the pointer.
      const g = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("g.node");
      if (!g) return;
      const n = byId.current.get(g.dataset.id);
      if (!n) return;
      // A pinned box is unpinned; any other box is the caller's (expand it in place).
      if (!pinnedBox(n)) { onDoubleRef.current?.(n.id); return; }
      n.fx = undefined;
      n.fy = undefined;
      g.classList.remove("pinned");
      sim.current?.alpha(0.15).restart();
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
      cancelAnimationFrame(glow.current.raf);
      glow.current.raf = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A new selection lights other lines: their names come first, so place them again.
  useLayoutEffect(() => {
    names.current.k = 0;
    placeNames(view.current.k);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  // One tab stop for the whole stage (the selected box, else the first): Tab reaches the
  // stage once, and arrows and Tab move inside it.
  const tabStop = selected && model.nodes.some((n) => n.id === selected) ? selected : model.nodes[0]?.id;

  // What the selection lights: the box, its edges and the boxes at their other ends.
  const lit = new Set();
  litRef.current = lit;
  far.current.dirty = true;
  if (selected) {
    lit.add(selected);
    for (const e of model.edges) {
      if (e.from === selected || e.to === selected) { lit.add(e.id); lit.add(e.from); lit.add(e.to); }
    }
  }

  return (
    <svg ref={svgRef} className="k-stage" role="group" aria-label={`${label}: ${model.nodes.length} box${model.nodes.length === 1 ? "" : "es"}`}>
      <defs>
        <marker id="k-arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1,1 L7,4 L1,7" className="k-arrow"/>
        </marker>
        <pattern id="k-dots" ref={gridRef} patternUnits="userSpaceOnUse" width="32" height="32">
          <circle ref={dotRef} className="k-dot" cx="16" cy="16" r="1"/>
        </pattern>
        <radialGradient id="k-glow-g" ref={glowGradRef} cx="0.5" cy="0.5" r="0.42">
          <stop offset="0" className="k-glow-in"/>
          <stop offset="1" className="k-glow-out"/>
        </radialGradient>
      </defs>
      {prefs?.grid !== false && <rect className="k-grid" data-skip="" width="100%" height="100%" fill="url(#k-dots)"/>}
      <g ref={worldRef} className={selected ? "k-world focus" : "k-world"}>
        {/* A frame round each of a graph's two lists, under everything. */}
        <g className="k-frames">
          {model.nodes.filter((n) => model.nodes.some((x) => x.group === n.id)).map((h) => (
            <rect
              key={h.id}
              rx="10"
              ref={(el) => (el ? els.current.frames.set(h.id, el) : els.current.frames.delete(h.id))}
              className={"k-frame" + (lit.has(h.id) ? " hl" : "")}
            />
          ))}
        </g>
        <g className="k-edges">
          {model.edges.filter((e) => !e.hidden).map((e) => (
            <path
              key={e.id}
              ref={(el) => (el ? els.current.edges.set(e.id, el) : els.current.edges.delete(e.id))}
              className={"k-edge" + (e.kind ? ` ${e.kind}` : "") + (lit.has(e.id) ? " hl" : "") + (edgeMarks?.has(e.id) ? " lens-path" : "")}
              markerEnd="url(#k-arr)"
            >
              {(e.kind === "imports" || e.title || edgeMarks?.has(e.id)) && (
                <title>{[e.kind === "imports" ? "owl:imports" : null, e.title, edgeMarks?.has(e.id) ? `constrained by the lens's shapes:\n${edgeMarks.get(e.id).join("\n")}` : null].filter(Boolean).join("\n")}</title>
              )}
            </path>
          ))}
        </g>
        {/* An edge's own name (the predicate of a drawn row), on its longest run; near zoom only. */}
        {prefs?.labels !== false && (
          <g className="k-elabels" ref={namesRef}>
            {model.edges.filter((e) => e.label).map((e) => (
              <text
                key={e.id}
                ref={(el) => (el ? els.current.labels.set(e.id, el) : els.current.labels.delete(e.id))}
                className={"k-elabel" + (lit.has(e.id) ? " hl" : "")}
              >{e.label}</text>
            ))}
          </g>
        )}
        <g className="k-nodes">
          {/* Graphs first, hubs on top: a hub's name is never under a graph's box. */}
          {[...model.nodes].sort((a, b) => (a.kind === "graph" ? 0 : 1) - (b.kind === "graph" ? 0 : 1)).map((n) => (
            <g
              key={n.id}
              data-id={n.id}
              ref={(el) => (el ? els.current.nodes.set(n.id, el) : els.current.nodes.delete(n.id))}
              className={`node k-${n.kind} s-${n.state || "none"}${n.role === "page" || n.role === "more" ? " k-more" : ""}${n.id === selected ? " sel" : ""}${lit.has(n.id) ? " hl" : ""}${pinnedBox(byId.current.get(n.id)) ? " pinned" : ""}${marks?.get(n.id) ? ` ${marks.get(n.id)}` : ""}`}
              tabIndex={n.id === tabStop ? 0 : -1}
              role="button"
              aria-label={spoken(n)}
              aria-current={n.id === selected ? "true" : undefined}
            >
              {/* The whole name (or literal), what the box says under it, and its count: a cut label is never a dead end. */}
              <title>{[n.iri || n.value || n.label, [n.sub, n.val].filter(Boolean).join(" · "), badges?.get(n.id)?.title].filter(Boolean).join("\n")}</title>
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
                  {n.inf > 0 && (() => {
                    // The inferred share of the graph, at the end of its bar (amber when stale).
                    const full = Math.max(1, (n.w - 2) * n.size);
                    const w = Math.max(1.5, full * n.inf);
                    return <rect className={"meter-inf" + (n.stale ? " stale" : "")} x={1 + full - w} y={n.h - 3} width={w} height={2}><title>{`${n.inf < 0.001 ? "<0.1" : Math.round(n.inf * 1000) / 10}% inferred${n.stale ? " · stale: the data changed since" : ""}`}</title></rect>;
                  })()}
                </>
              )}
            </g>
          ))}
        </g>
      </g>
      <rect ref={glowRef} className="k-glow" data-skip="" width="100%" height="100%" fill="url(#k-glow-g)"/>
      {mini && room && (
        // In the free part of the room: above a card that lies along the bottom.
        <svg ref={miniRef} className="k-mini off" data-skip="" x={cornerRect(corner, focusRoom || room).x} y={cornerRect(corner, focusRoom || room).y} width={MINI.w} height={MINI.h}>
          <title>the whole drawing: click to fly there, drag to move the view (⇧M hides it)</title>
          <rect className="k-mini-bg" x={0.5} y={0.5} width={MINI.w - 1} height={MINI.h - 1} rx={3}/>
          <path ref={(el) => { miniPaths.current.hubs = el; }} className="k-mini-hubs"/>
          <path ref={(el) => { miniPaths.current.graphs = el; }} className="k-mini-graphs"/>
          <path ref={(el) => { miniPaths.current.sel = el; }} className="k-mini-sel"/>
          <rect ref={(el) => { miniPaths.current.view = el; }} className="k-mini-view" rx={1.5}/>
        </svg>
      )}
    </svg>
  );
}
