import React from "react";

// Line icons on a 24-unit grid, drawn with the current text colour.
const PATHS = {
  stack: <><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/></>,
  query: <><circle cx="10" cy="10" r="6"/><path d="M15 15l6 6"/></>,
  shield: <><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M8.5 12l2.5 2.5 4.5-5"/></>,
  agents: <><circle cx="8" cy="9" r="3"/><circle cx="17" cy="10" r="2.5"/><path d="M3 20c0-3 2.5-5 5-5s5 2 5 5M14 20c0-2.5 1.5-4 3-4s3.5 1.5 3.5 4"/></>,
  door: <><path d="M5 21V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17"/><path d="M3 21h18M14 12h.01"/></>,
  list: <><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></>,
  table: <><rect x="3" y="5" width="18" height="14" rx="1"/><path d="M3 10h18M9 10v9"/></>,
  code: <><path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/></>,
  node: <><rect x="3" y="8" width="8" height="8" rx="1"/><rect x="14" y="3" width="7" height="6" rx="1"/><rect x="14" y="15" width="7" height="6" rx="1"/><path d="M11 12h1.5V6H14M12.5 12v6H14"/></>,
  fold: <path d="M5 12h14"/>,
  sun: <><circle cx="12" cy="12" r="5"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></>,
  moon: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>,
  full: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>,
  eye: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></>,
  fit: <><path d="M9 3H3v6M15 3h6v6M9 21H3v-6M15 21h6v-6"/><rect x="8" y="8" width="8" height="8" rx="1"/></>,
  play: <path d="M7 5l12 7-12 7V5z"/>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="1"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></>,
  pin: <><path d="M12 17v5M8 3h8l-1 6 3 3H6l3-3-1-6z"/></>,
  graph: <><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="9" cy="18" r="2.5"/><path d="M8.3 7.2l7.4.6M7 8.3l1.4 7.3M16.5 10l-6 6.3"/></>,
  text: <><path d="M4 6h16M4 10h16M4 14h10M4 18h7"/></>,
  records: <><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16M8 13h8M8 16h5"/></>,
  close: <path d="M6 6l12 12M18 6L6 18"/>,
  log: <path d="M4 6h2M9 6h11M4 12h2M9 12h11M4 18h2M9 18h7"/>,
  save: <path d="M12 4v11M7 10l5 5 5-5M5 19h14"/>,
  filter: <path d="M4 5h16l-6 7.5V19l-4-2v-4.5L4 5z"/>,
  sliders: <><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/></>,
  layers: <><path d="M12 3l9 4.5-9 4.5-9-4.5L12 3z"/><path d="M3 12l9 4.5 9-4.5M3 16.5L12 21l9-4.5"/></>,
};

export function Icon({ name, size = 15 }) {
  return (
    <svg className="ico-svg" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      {PATHS[name] || null}
    </svg>
  );
}
