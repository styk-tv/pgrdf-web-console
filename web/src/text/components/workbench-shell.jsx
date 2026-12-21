import React from "react";
function PanelIcon({ side }) {
  const accent =
    side === "left"
      ? <rect x="2" y="2" width="4" height="12" rx="1" fill="currentColor"/>
      : side === "bottom"
        ? <rect x="2" y="10" width="12" height="4" rx="1" fill="currentColor"/>
        : <rect x="10" y="2" width="4" height="12" rx="1" fill="currentColor"/>;

  return (
    <svg className="panel-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="1.5" width="13" height="13" rx="2" stroke="currentColor" strokeWidth="1"/>
      {accent}
    </svg>
  );
}

function WorkbenchShell({
  shellMode,
  panels,
  surfaceMode,
  onSelectMode,
  onSetSurfaceMode,
  onTogglePanel,
}) {
  const modes = ["browse", "compose", "inspect"];
  const surfaces = [
    { key: "visual", label: "Explorer" },
    { key: "sparql", label: "SPARQL" },
    { key: "sql", label: "SQL" },
  ];
  const panelButtons = [
    { key: "left", label: "Left panel", ariaLabel: "Toggle left panel", icon: "left" },
    { key: "bottom", label: "Bottom tray", ariaLabel: "Toggle bottom tray", icon: "bottom" },
    { key: "right", label: "Inspector", ariaLabel: "Toggle inspector", icon: "right" },
  ];

  return (
    <div className="workbench-shell">
      <div className="mode-strip" role="tablist" aria-label="Workbench modes">
        {modes.map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={shellMode === mode ? "true" : "false"}
            onClick={() => onSelectMode(mode)}
          >
            {mode[0].toUpperCase() + mode.slice(1)}
          </button>
        ))}
      </div>

      <div className="workspace-strip" role="tablist" aria-label="Workspace surfaces">
        {surfaces.map((surface) => (
          <button
            key={surface.key}
            type="button"
            aria-pressed={surfaceMode === surface.key ? "true" : "false"}
            onClick={() => onSetSurfaceMode(surface.key)}
          >
            {surface.label}
          </button>
        ))}
      </div>

      <div className="panel-strip">
        {panelButtons.map((panel) => (
          <button
            key={panel.key}
            type="button"
            aria-label={panel.ariaLabel}
            title={panel.label}
            aria-pressed={panels[panel.key] ? "true" : "false"}
            onClick={() => onTogglePanel(panel.key)}
          >
            <PanelIcon side={panel.icon}/>
          </button>
        ))}
      </div>
    </div>
  );
}

export { WorkbenchShell };
