// Shared icon set — clean, thin, professional inline SVG line icons.
// NO emoji anywhere in this app. Every icon in the UI comes from here,
// matching the approved preview's inline-SVG icon map (eye, bell, lock,
// folder, file, star, fork, branch, history, code, ...).
// Repo-card blob colours follow the preview's language pastel classes:
// Python / JavaScript = butter, HTML = peach, CSS = lavender.
import React from 'react';

export const LANG_DOT = {
  Python: '#3572A5', JavaScript: '#f1e05a', HTML: '#e34c26', CSS: '#563d7c',
  PHP: '#4F5D95', TypeScript: '#3178c6', Java: '#b07219', Ruby: '#701516',
  Go: '#00ADD8', Rust: '#dea584', Kotlin: '#A97BFF', Swift: '#F05138',
};

const GITHUB_PATH =
  'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z';

const STAR_POINTS =
  '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2';

const ICONS = {
  github: { vb: '0 0 16 16', filled: true, el: <path d={GITHUB_PATH} /> },
  folder: {
    vb: '0 0 16 16', filled: true,
    el: <path d="M2.5 2h3l1.5 2h6.5A1.5 1.5 0 0 1 15 5.5v6A1.5 1.5 0 0 1 13.5 13h-11A1.5 1.5 0 0 1 1 11.5v-8A1.5 1.5 0 0 1 2.5 2Z" />,
  },
  starFilled: { vb: '0 0 24 24', filled: true, el: <polygon points={STAR_POINTS} /> },
  bell: {
    vb: '0 0 24 24',
    el: (<><path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9" /><path d="M10 20a2.2 2.2 0 0 0 4 0" /></>),
  },
  eye: {
    vb: '0 0 24 24',
    el: (<><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="3" /></>),
  },
  eyeOff: {
    vb: '0 0 24 24',
    el: (<><path d="M4 4l16 16" /><path d="M10.6 6.1A9.8 9.8 0 0 1 12 6c6 0 9.5 6 9.5 6a17 17 0 0 1-2.7 3.4" /><path d="M6.6 6.6A16.6 16.6 0 0 0 2.5 12s3.5 6 9.5 6c1.1 0 2.1-.2 3-.6" /></>),
  },
  lock: {
    vb: '0 0 24 24',
    el: (<><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>),
  },
  globe: {
    vb: '0 0 24 24',
    el: (<><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z" /></>),
  },
  star: { vb: '0 0 24 24', el: <polygon points={STAR_POINTS} /> },
  fork: {
    vb: '0 0 24 24',
    el: (<><circle cx="6" cy="5" r="2.2" /><circle cx="6" cy="19" r="2.2" /><circle cx="18" cy="9" r="2.2" /><path d="M6 7.2v9.6" /><path d="M18 11.2c0 3.6-4.8 3.4-8.9 5" /></>),
  },
  branch: {
    vb: '0 0 24 24',
    el: (<><circle cx="6" cy="6" r="2.2" /><circle cx="6" cy="18" r="2.2" /><circle cx="18" cy="8" r="2.2" /><path d="M6 8.2v7.6" /><path d="M18 10.2c0 4.2-5.2 3.8-9.6 5.2" /></>),
  },
  history: {
    vb: '0 0 24 24',
    el: (<><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /><path d="M12 8v4l3 2" /></>),
  },
  tag: {
    vb: '0 0 24 24',
    el: (<><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" /><circle cx="7.5" cy="7.5" r="1.4" /></>),
  },
  code: { vb: '0 0 24 24', el: (<><path d="m8 7-5 5 5 5" /><path d="m16 7 5 5-5 5" /></>) },
  search: {
    vb: '0 0 24 24',
    el: (<><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></>),
  },
  grid: {
    vb: '0 0 24 24',
    el: (<><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></>),
  },
  list: {
    vb: '0 0 24 24',
    el: (<><path d="M9 6h11M9 12h11M9 18h11" /><path d="M4 6h.01M4 12h.01M4 18h.01" /></>),
  },
  home: {
    // Preview quirk (I.home): the Home tab / repo icon is a BOOK outline,
    // not a house — copied verbatim from the approved preview.
    vb: '0 0 24 24',
    el: (<><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5Z" /><path d="M4 18.5V5.5" /><path d="M8 7.5h8M8 11h5" /></>),
  },
  user: {
    vb: '0 0 24 24',
    el: (<><circle cx="12" cy="8" r="3.8" /><path d="M5 20c1.2-3.4 3.8-5 7-5s5.8 1.6 7 5" /></>),
  },
  upload: {
    vb: '0 0 24 24',
    el: (<><path d="M12 16V4" /><path d="m6.5 9.5 5.5-5.5 5.5 5.5" /><path d="M4 20h16" /></>),
  },
  refresh: {
    vb: '0 0 24 24',
    el: (<><path d="M20 12a8 8 0 1 1-2.3-5.6" /><path d="M20 3v5h-5" /></>),
  },
  moon: { vb: '0 0 24 24', el: <path d="M20 13.5A8.5 8.5 0 0 1 10.5 4 8.5 8.5 0 1 0 20 13.5Z" /> },
  sun: {
    vb: '0 0 24 24',
    el: (<><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5 5l1.4 1.4M17.6 17.6 19 19M19 5l-1.4 1.4M6.4 17.6 5 19" /></>),
  },
  settings: {
    vb: '0 0 24 24',
    el: (<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1Z" /></>),
  },
  calendar: {
    vb: '0 0 24 24',
    el: (<><rect x="3.5" y="5" width="17" height="16" rx="2" /><path d="M3.5 10h17M8 3v4M16 3v4" /></>),
  },
  clock: {
    vb: '0 0 24 24',
    el: (<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>),
  },
  file: {
    vb: '0 0 24 24',
    el: (<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /></>),
  },
  fileText: {
    vb: '0 0 24 24',
    el: (<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h6" /></>),
  },
  folderOutline: {
    vb: '0 0 24 24',
    el: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />,
  },
  uploadFolder: {
    vb: '0 0 24 24',
    el: (<><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /><path d="M12 11v6M9.5 13.5 12 11l2.5 2.5" /></>),
  },
  folderPlus: {
    vb: '0 0 24 24',
    el: (<><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /><path d="M12 12v6M9 15h6" /></>),
  },
  archive: {
    vb: '0 0 24 24',
    el: (<><path d="M4 8h16" /><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" /><path d="M9 8V4h6v4" /><path d="M10 12h4" /></>),
  },
  archiveDown: {
    // Preview I.extract: archive/box outline with a DOWN arrow (Extract ZIP).
    vb: '0 0 24 24',
    el: (<><path d="M4 8h16" /><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" /><path d="M9 8V4h6v4" /><path d="M12 11v6M9.5 13.5 12 16l2.5-2.5" /></>),
  },
  package: {
    vb: '0 0 24 24',
    el: (<><path d="M12 3 3.5 7.5v9L12 21l8.5-4.5v-9Z" /><path d="M3.5 7.5 12 12l8.5-4.5" /><path d="M12 12v9" /></>),
  },
  copy: {
    vb: '0 0 24 24',
    el: (<><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></>),
  },
  trash: {
    vb: '0 0 24 24',
    el: (<><path d="M4 7h16" /><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /><path d="M6.5 7l1 13h9l1-13" /><path d="M10 11v6M14 11v6" /></>),
  },
  external: {
    vb: '0 0 24 24',
    el: (<><path d="M14 4h6v6" /><path d="M20 4 11 13" /><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" /></>),
  },
  link: {
    vb: '0 0 24 24',
    el: (<><path d="M10 14a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1 1" /><path d="M14 10a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1-1" /></>),
  },
  palette: {
    vb: '0 0 24 24',
    el: (<><path d="M12 3s6.5 6.6 6.5 11a6.5 6.5 0 0 1-13 0C5.5 9.6 12 3 12 3Z" /><path d="M9.5 14a2.5 2.5 0 0 0 2.5 2.5" /></>),
  },
  edit: {
    vb: '0 0 24 24',
    el: (<><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="M14.5 6.5l3 3" /></>),
  },
  repo: {
    vb: '0 0 24 24',
    el: (<><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5Z" /><path d="M4 18.5V5.5" /><path d="M8 7.5h8M8 11h5" /></>),
  },
  chevronDown: { vb: '0 0 24 24', el: <path d="m6 9 6 6 6-6" /> },
  chevronLeft: { vb: '0 0 24 24', el: <path d="m15 6-6 6 6 6" /> },
  menu: { vb: '0 0 24 24', el: <path d="M4 7h16M4 12h16M4 17h16" /> },
  inbox: {
    vb: '0 0 24 24',
    el: (<><path d="M3 13h5l2 3h4l2-3h5" /><path d="M5 6h14l2 7v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5Z" /></>),
  },
  people: {
    vb: '0 0 24 24',
    el: (<><circle cx="9" cy="8" r="3.2" /><path d="M3.5 19c.8-2.9 2.8-4.5 5.5-4.5s4.7 1.6 5.5 4.5" /><circle cx="17" cy="9" r="2.6" /><path d="M15.5 14.6c2.3.2 4.1 1.6 4.9 4.4" /></>),
  },
  activity: {
    vb: '0 0 24 24',
    el: <path d="M3 12h4l2.5-6 4 12L16 12h5" />,
  },
  download: {
    vb: '0 0 24 24',
    el: (<><path d="M12 4v11" /><path d="m7 11 5 5 5-5" /><path d="M4 20h16" /></>),
  },
  copilot: {
    vb: '0 0 24 24',
    el: (<><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" /><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z" /></>),
  },
  filePlus: {
    vb: '0 0 24 24',
    el: (<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /><path d="M12 12v6M9 15h6" /></>),
  },
  plus: { vb: '0 0 24 24', el: <path d="M12 5v14M5 12h14" /> },
  check: { vb: '0 0 24 24', el: <path d="m4.5 12.5 5 5 10-11" /> },
  centerContent: {
    vb: '0 0 24 24',
    el: (<><path d="M4 6h16" /><path d="M7 12h10" /><path d="M10 18h4" /></>),
  },
  issue: {
    vb: '0 0 16 16',
    el: (<><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><circle cx="8" cy="5.4" r="1" fill="currentColor" stroke="none" /><path d="M8 7.6v3.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></>),
  },
  pull: {
    vb: '0 0 16 16',
    el: (<><circle cx="4.5" cy="3.5" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" /><circle cx="4.5" cy="12.5" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" /><circle cx="11.5" cy="3.5" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M4.5 5.2v5.6M11.5 5.2c0 3.4-2.8 3.4-5 4.4" fill="none" stroke="currentColor" strokeWidth="1.4" /></>),
  },
  key: {
    vb: '0 0 24 24',
    el: (<><circle cx="8" cy="14" r="4.5" /><path d="m11.5 10.5 8-8" /><path d="M16 5l2.5 2.5M13.5 7.5 16 10" /></>),
  },
  x: { vb: '0 0 24 24', el: <path d="M6 6l12 12M18 6 6 18" /> },
};

export function Icon({ name, size = 20, className, style }) {
  const ic = ICONS[name];
  if (!ic) return null;
  return (
    <svg
      className={className}
      style={style}
      width={size}
      height={size}
      viewBox={ic.vb}
      fill={ic.filled ? 'currentColor' : 'none'}
      stroke={ic.filled ? 'none' : 'currentColor'}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ic.el}
    </svg>
  );
}
