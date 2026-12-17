import React from "react";
import { DEFAULTS, MOTION, SPACING, WHEEL } from "./prefs.js";
import { radioGroup } from "./press.js";

// The view knobs: how far apart the boxes sit, how the camera moves, what the wheel does, and
// which lines are drawn. Every change applies at once and is kept in this browser.

function Seg({ value, options, onPick, label }) {
  // One Tab stop; the arrows move between the choices.
  const rg = radioGroup(Object.keys(options), value, onPick);
  return (
    <div className="k-seg" role="radiogroup" aria-label={label} onKeyDown={rg.onKeyDown}>
      {Object.entries(options).map(([key, o]) => (
        <button key={key} role="radio" aria-checked={value === key} tabIndex={rg.tab(key)} className={value === key ? "on" : ""} title={o.title} onClick={() => onPick(key)}>{o.label}</button>
      ))}
    </div>
  );
}

function Check({ on, onFlip, children, title }) {
  return (
    <label className="k-check" title={title}>
      <input type="checkbox" checked={on} onChange={(e) => onFlip(e.target.checked)}/>
      <span>{children}</span>
    </label>
  );
}

export function ViewPanel({ prefs, setPrefs, tones, tone, onTone, onUnpin, onRelayout }) {
  const set = (k, v) => setPrefs({ ...prefs, [k]: v });
  return (
    <div className="k-view">
      <div className="k-knob">
        <span className="lab">spacing</span>
        <input type="range" min={SPACING.min} max={SPACING.max} step={SPACING.step} value={prefs.spacing}
          aria-label="spacing between boxes" title="how far apart the boxes sit ([ and ] step it)"
          onChange={(e) => set("spacing", Number(e.target.value))}/>
        <span className="numf acc">{prefs.spacing.toFixed(1)}×</span>
        <button className="btn" disabled={prefs.spacing === DEFAULTS.spacing} title={prefs.spacing === DEFAULTS.spacing ? "already at the default spacing" : "back to the default spacing (1.0×)"} onClick={() => set("spacing", DEFAULTS.spacing)}>1×</button>
      </div>
      <div className="k-knob"><span className="lab">motion</span><Seg label="motion" value={prefs.motion} options={MOTION} onPick={(v) => set("motion", v)}/></div>
      <div className="k-knob"><span className="lab">wheel</span><Seg label="wheel" value={prefs.wheel} options={WHEEL} onPick={(v) => set("wheel", v)}/></div>
      {tones && (
        <div className="k-knob"><span className="lab">tone</span><Seg label="tone" value={tone} options={tones} onPick={onTone}/></div>
      )}
      <div className="k-checks">
        <Check on={prefs.labels} onFlip={(v) => set("labels", v)} title="the predicate on each drawn row's line, when zoomed in">edge names</Check>
        <Check on={prefs.imports} onFlip={(v) => set("imports", v)} title="the dashed owl:imports lines between graphs on the catalog">owl:imports lines</Check>
        <Check on={prefs.zoomOpens} onFlip={(v) => set("zoomOpens", v)} title="zooming in brings more: on the catalog a closed namespace opens (zooming far out closes the ones it opened); inside a class its next page of instances is read">bring more as you zoom in</Check>
        <Check on={prefs.minimap} onFlip={(v) => set("minimap", v)} title="a small map of the whole drawing in the corner while part of it is out of sight (⇧M)">overview map</Check>
        <Check on={prefs.verdicts} onFlip={(v) => set("verdicts", v)} title="the engine's record on the catalog: which shapes judged each graph (green conforms, red fails), and what a graph was carved, copied or moved from">verdict lines</Check>
        <Check on={prefs.grid} onFlip={(v) => set("grid", v)} title="a quiet dotted ground that travels with the world">dotted ground</Check>
      </div>
      {(onUnpin || onRelayout) && (
        <div className="k-knob">
          <span className="lab">boxes</span>
          {onUnpin && <button className="btn" onClick={onUnpin} title="let every pinned box go (a double-click unpins one)">unpin all</button>}
          {onRelayout && <button className="btn" onClick={onRelayout} title="forget where this level's boxes were left and lay it out again">lay out afresh</button>}
        </div>
      )}
      <small className="dim">Trackpad: two fingers pan, pinch zooms. Mouse: the wheel zooms, drag pans; a quick drag coasts. Touch: one finger pans, two pinch.</small>
    </div>
  );
}
