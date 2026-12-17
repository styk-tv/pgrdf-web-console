import React, { useRef, useState } from "react";
import { pressKeys } from "./press.js";

// Places of interest: save where you are (b), go back with one click, rename, put away.

const ago = (at) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
};

export function PlacesPanel({ list, isHere, pathOf, suggested, canSave, whyNot, onSave, onGo, onRename, onRemove, onExport, onImport, onCopy, visited = [], nameOf, onVisit }) {
  const [name, setName] = useState("");
  const file = useRef(null);
  const [editing, setEditing] = useState(null);
  const [draft, setDraft] = useState("");
  // Esc cancels a rename: the blur that follows (the field goes away) must not save it.
  const cancelled = useRef(false);
  // After a rename the keyboard goes back to the place's own line, not to the page.
  const done = (row) => globalThis.requestAnimationFrame?.(() => row?.querySelector(".t")?.focus());
  const save = () => { if (!canSave) return; onSave(name.trim() || suggested); setName(""); };
  return (
    <>
      <div className="k-save">
        <input className="field" placeholder={suggested} value={name} aria-label="name for this place"
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); save(); } }}/>
        <button className="btn primary" disabled={!canSave} title={canSave ? "save where you are now (b)" : whyNot} onClick={save}>save</button>
      </div>
      {!list.length && <div className="dim">No places yet. Press b anywhere on the stage to keep where you are — the level, the trail that led there and what is selected — and come back in one click.</div>}
      {list.map((b) => (
        <div key={b.id} className={"row click" + (isHere(b) ? " sel" : "")} title={`${pathOf(b)}\ngo there`} onClick={() => editing !== b.id && onGo(b)}>
          <div className="t" {...pressKeys(() => onGo(b), editing !== b.id)} aria-label={`${b.name}: go there`}>
            {editing === b.id ? (
              <input className="field" autoFocus value={draft} aria-label="new name"
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => { if (cancelled.current) { cancelled.current = false; return; } onRename(b.id, draft); setEditing(null); }}
                onKeyDown={(e) => {
                  const row = e.currentTarget.closest(".row");
                  if (e.key === "Enter") { e.preventDefault(); cancelled.current = true; onRename(b.id, draft); setEditing(null); done(row); }
                  else if (e.key === "Escape") { e.stopPropagation(); cancelled.current = true; setEditing(null); done(row); }
                }}/>
            ) : <span className="name">{b.name}</span>}
            <span className="lab numf">{ago(b.at)}</span>
          </div>
          <small>{pathOf(b)}</small>
          {b.line && <small className="dim" title="what this level held when it was saved">{b.line}</small>}
          {b.lens && <small className="dim" title={`${b.lens}\ngoing there puts this SHACL lens on (its shapes read afresh)`}>with the lens of {b.lens.replace(/^.*[/#:]/, "") || b.lens}</small>}
          <div className="acts">
            <button className="lnk" title="rename this place" onClick={(e) => { e.stopPropagation(); cancelled.current = false; setDraft(b.name); setEditing(b.id); }}>rename</button>
            <button className="lnk" title="forget this place" onClick={(e) => { e.stopPropagation(); onRemove(b.id); }}>remove</button>
          </div>
        </div>
      ))}
      {/* Every level gone to in this tab, newest first: one click back, whatever the trail. */}
      {visited.length > 0 && (
        <div className="k-visited">
          <div className="subh">visited in this tab</div>
          {visited.map((v) => (
            <button key={JSON.stringify(v.trail)} className="row-lnk" title={`${pathOf(v)}${v.line ? `\n${v.line}` : ""}\ngo back there`} onClick={() => onVisit(v.trail)}>
              <span className="name">{nameOf(v)}</span> <span className="dim">{ago(v.at)}</span>
            </button>
          ))}
        </div>
      )}
      {/* Places as a file: to keep, or to carry to another browser. */}
      <div className="k-file">
        {onCopy && <button className="lnk" title="copy the address of the place on the stage: a link that opens it again in this console" onClick={onCopy}>copy address</button>}
        <button className="lnk" disabled={!list.length} title={list.length ? "save your places as a JSON file" : "no places to save yet"} onClick={onExport}>export</button>
        <button className="lnk" title="add the places from a file saved here or in another browser" onClick={() => file.current?.click()}>import…</button>
        <input ref={file} type="file" accept="application/json,.json" hidden
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void f.text().then(onImport); }}/>
      </div>
    </>
  );
}
