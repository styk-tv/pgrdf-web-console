import React, { useState } from "react";

// Places of interest: save where you are (b), go back with one click, rename, put away.

const ago = (at) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
};

export function PlacesPanel({ list, isHere, pathOf, suggested, canSave, whyNot, onSave, onGo, onRename, onRemove }) {
  const [name, setName] = useState("");
  const [editing, setEditing] = useState(null);
  const [draft, setDraft] = useState("");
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
          <div className="t">
            {editing === b.id ? (
              <input className="field" autoFocus value={draft} aria-label="new name"
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => { onRename(b.id, draft); setEditing(null); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { onRename(b.id, draft); setEditing(null); }
                  else if (e.key === "Escape") { e.stopPropagation(); setEditing(null); }
                }}/>
            ) : <span className="name">{b.name}</span>}
            <span className="lab numf">{ago(b.at)}</span>
          </div>
          <small>{pathOf(b)}</small>
          <div className="acts">
            <button className="lnk" title="rename this place" onClick={(e) => { e.stopPropagation(); setDraft(b.name); setEditing(b.id); }}>rename</button>
            <button className="lnk" title="forget this place" onClick={(e) => { e.stopPropagation(); onRemove(b.id); }}>remove</button>
          </div>
        </div>
      ))}
    </>
  );
}
