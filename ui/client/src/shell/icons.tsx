import type { ReactNode } from "react";

/**
 * The shell's icons: 16px line drawings, stroke = currentColor, drawn by hand
 * (no icon library). Every icon is decorative — the control it sits in
 * carries the label.
 */
const svg = (d: ReactNode) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {d}
  </svg>
);

/** An icon given as the `d` of each path (the tabs of optional modules declare theirs this way). */
export const pathIcon = (paths: string[] | undefined): ReactNode => svg((paths ?? []).map((d, i) => <path key={i} d={d} />));

export const ShellIcons = {
  work: svg(
    <>
      <rect x="2" y="2.5" width="3.5" height="11" rx="1" />
      <rect x="6.25" y="2.5" width="3.5" height="7" rx="1" />
      <rect x="10.5" y="2.5" width="3.5" height="9" rx="1" />
    </>,
  ),
  runs: svg(
    <>
      <circle cx="3.5" cy="4" r="1.5" />
      <circle cx="3.5" cy="12" r="1.5" />
      <circle cx="12.5" cy="8" r="1.5" />
      <path d="M5 4h2.5a2 2 0 0 1 2 2v0a2 2 0 0 0 2 2M5 12h2.5a2 2 0 0 0 2-2" />
    </>,
  ),
  inbox: svg(
    <>
      <path d="M2 9.5 3.75 3.5h8.5L14 9.5v3H2z" />
      <path d="M2 9.5h3.5a2.5 2.5 0 0 0 5 0H14" />
    </>,
  ),
  insights: svg(
    <>
      <path d="M2.5 13.5h11" />
      <path d="M4.5 11V8M8 11V4.5M11.5 11V6.5" />
    </>,
  ),
  settings: svg(
    <>
      <path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6" />
      <circle cx="10" cy="4.5" r="1.5" />
      <circle cx="6" cy="11.5" r="1.5" />
    </>,
  ),
  module: svg(
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
    </>,
  ),
  plus: svg(<path d="M8 3.25v9.5M3.25 8h9.5" />),
  refresh: svg(
    <>
      <path d="M13.25 8A5.25 5.25 0 1 1 11.6 4.2" />
      <path d="M13.25 2.75V5.5H10.5" />
    </>,
  ),
  swap: svg(
    <>
      <path d="M2.5 5.5h11M11 3l2.5 2.5L11 8" />
      <path d="M13.5 10.5h-11M5 8l-2.5 2.5L5 13" />
    </>,
  ),
  search: svg(
    <>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.25 3.25" />
    </>,
  ),
  sun: svg(
    <>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" />
    </>,
  ),
  moon: svg(<path d="M13.25 9.5A5.75 5.75 0 1 1 6.5 2.75a4.5 4.5 0 0 0 6.75 6.75z" />),
  system: svg(
    <>
      <rect x="2" y="3" width="12" height="8" rx="1.5" />
      <path d="M6 13.5h4M8 11v2.5" />
    </>,
  ),
  collapse: (side: "left" | "right") =>
    svg(
      <>
        <rect x="2" y="2.5" width="12" height="11" rx="2" />
        <path d={side === "left" ? "M6 2.5v11" : "M10 2.5v11"} />
      </>,
    ),
  expand: (side: "left" | "right") =>
    svg(
      <>
        <rect x="2" y="2.5" width="12" height="11" rx="2" />
        <path d={side === "left" ? "M6 2.5v11M8.5 6.5 10 8l-1.5 1.5" : "M10 2.5v11M7.5 6.5 6 8l1.5 1.5"} />
      </>,
    ),
};
