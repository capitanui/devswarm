/** Small marks for the work screens and the inbox: a state is always an icon and a word, never a colour alone. */
import type { ReactNode } from "react";

const svg = (d: ReactNode) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {d}
  </svg>
);

export const Marks = {
  running: svg(
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M6.75 5.75v4.5L10.5 8z" fill="currentColor" stroke="none" />
    </>,
  ),
  ok: svg(<path d="m3.5 8.5 3 3 6-6.5" />),
  error: svg(<path d="m4.25 4.25 7.5 7.5M11.75 4.25l-7.5 7.5" />),
  warn: svg(
    <>
      <path d="M8 2.5 14 13H2z" />
      <path d="M8 6.5v3M8 11.2v.1" />
    </>,
  ),
  waiting: svg(
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.25l2 1.25" />
    </>,
  ),
  gate: svg(
    <>
      <path d="M8 2 13.5 8 8 14 2.5 8z" />
    </>,
  ),
  question: svg(
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M6.4 6.4a1.7 1.7 0 1 1 2.5 1.5c-.6.35-.9.7-.9 1.35M8 11.3v.1" />
    </>,
  ),
  signoff: svg(
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="m5.25 8.25 2 2 3.5-4" />
    </>,
  ),
  connector: svg(
    <>
      <path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11.5v2" />
    </>,
  ),
  bounce: svg(<path d="M12.5 4.5h-6a3 3 0 0 0 0 6h6M10 8l2.5 2.5L10 13" />),
  forward: svg(<path d="M8 2.5v10M4.5 9.5 8 13l3.5-3.5" />),
  aside: svg(<path d="M3 8h10M9.5 4.5 13 8l-3.5 3.5" />),
  stop: svg(<rect x="4" y="4" width="8" height="8" rx="1.5" />),
} as const;

export type MarkName = keyof typeof Marks;
export type Tone = "running" | "ok" | "error" | "warn" | "waiting" | "info" | "neutral";

/** An icon and its word, in the colour of the state. `compact` keeps the word for screen readers only. */
export function StateMark({ icon, tone, label, compact, title }: { icon: MarkName; tone: Tone; label: string; compact?: boolean; title?: string }) {
  return (
    <span className={`sm sm-${tone}`} title={title ?? (compact ? label : undefined)}>
      <span className="sm-icon">{Marks[icon]}</span>
      <span className={compact ? "sr-only" : "sm-label"}>{label}</span>
    </span>
  );
}

/** The mark of a run status (running, done, failed, stopped, interrupted, orphaned). */
export function RunStatusMark({ status, compact }: { status: string; compact?: boolean }) {
  const map: Record<string, [MarkName, Tone]> = { running: ["running", "running"], done: ["ok", "ok"], failed: ["error", "error"], stopped: ["stop", "neutral"], interrupted: ["warn", "warn"], orphaned: ["warn", "warn"] };
  const [icon, tone] = map[status] ?? ["waiting", "neutral"];
  return <StateMark icon={icon} tone={tone} label={status ? status.charAt(0).toUpperCase() + status.slice(1) : "Unknown"} compact={compact} />;
}
