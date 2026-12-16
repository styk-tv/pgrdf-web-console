const STORAGE_KEY = "pgrdf.workbench.shell.v1";

const DEFAULT_SHELL_LAYOUT = {
  shellMode: "browse",
  panels: {
    left: true,
    right: true,
    bottom: true,
  },
  panelOverrides: {},
  sizes: {
    left: 260,
    right: 360,
    bottom: 280,
  },
};

const MODE_PRESETS = {
  browse: { left: true, right: true, bottom: true },
  compose: { left: true, right: false, bottom: true },
  inspect: { left: false, right: true, bottom: true },
};

function normalizeLayout(raw = {}) {
  return {
    ...DEFAULT_SHELL_LAYOUT,
    ...raw,
    panels: {
      ...DEFAULT_SHELL_LAYOUT.panels,
      ...(raw.panels || {}),
    },
    panelOverrides: {
      ...(raw.panelOverrides || {}),
    },
    sizes: {
      ...DEFAULT_SHELL_LAYOUT.sizes,
      ...(raw.sizes || {}),
    },
  };
}

function readStoredLayout() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? normalizeLayout(JSON.parse(raw)) : normalizeLayout();
  } catch {
    return normalizeLayout();
  }
}

function writeStoredLayout(layout) {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeLayout(layout)));
}

function readUrlState() {
  const params = new URLSearchParams(window.location.search);

  return {
    graphId: params.get("graph") || null,   // a graph is named by its IRI
    focus: params.get("focus"),
    shellMode: params.get("mode"),
  };
}

function writeUrlState(next, { replace = false } = {}) {
  const params = new URLSearchParams(window.location.search);

  next.graphId != null ? params.set("graph", String(next.graphId)) : params.delete("graph");
  next.focus ? params.set("focus", next.focus) : params.delete("focus");
  next.shellMode && next.shellMode !== DEFAULT_SHELL_LAYOUT.shellMode
    ? params.set("mode", next.shellMode)
    : params.delete("mode");

  const method = replace ? "replaceState" : "pushState";
  window.history[method](next, "", `${window.location.pathname}?${params.toString()}`);
}

export const WorkbenchState = {
  STORAGE_KEY,
  DEFAULT_SHELL_LAYOUT,
  MODE_PRESETS,
  normalizeLayout,
  readStoredLayout,
  writeStoredLayout,
  readUrlState,
  writeUrlState,
};
