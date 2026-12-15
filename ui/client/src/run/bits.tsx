/** Small pieces the run page's views share: icons (drawn by hand, decorative), a status with its label, a copy button, marked search hits. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { StepKind, StepStatus } from "./traceModel";
import { highlight } from "./traceSearch";

const svg = (d: ReactNode, size = 14) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {d}
  </svg>
);

export type IconName = StepKind | "agent" | "model" | "connector" | "toolkind" | "more" | "search" | "fit" | "plus" | "minus" | "copy" | "chevron" | "back" | "follow";

const ICONS: Record<IconName, ReactNode> = {
  run: svg(<path d="M8 1.5 13.5 4.75v6.5L8 14.5 2.5 11.25v-6.5z" />),
  agent: svg(
    <>
      <path d="M8 1.5 13.5 4.75v6.5L8 14.5 2.5 11.25v-6.5z" />
      <circle cx="8" cy="8" r="1.75" />
    </>,
  ),
  llm: svg(
    <>
      <path d="M8 2v3M8 11v3M2 8h3M11 8h3" />
      <path d="m4 4 1.5 1.5M10.5 10.5 12 12M12 4l-1.5 1.5M5.5 10.5 4 12" />
    </>,
  ),
  model: svg(
    <>
      <rect x="4" y="4" width="8" height="8" rx="1.5" />
      <path d="M6.5 1.75V4M9.5 1.75V4M6.5 12v2.25M9.5 12v2.25M1.75 6.5H4M1.75 9.5H4M12 6.5h2.25M12 9.5h2.25" />
    </>,
  ),
  tool: svg(
    <>
      <path d="m3 5 3 3-3 3" />
      <path d="M8 11.5h5" />
    </>,
  ),
  toolkind: svg(
    <>
      <path d="m3 5 3 3-3 3" />
      <path d="M8 11.5h5" />
    </>,
  ),
  connector: svg(
    <>
      <path d="M6 2v3.5M10 2v3.5" />
      <path d="M4 5.5h8v2.25a4 4 0 0 1-8 0z" />
      <path d="M8 11.75V14.5" />
    </>,
  ),
  subagent: svg(
    <>
      <circle cx="4" cy="3.5" r="1.5" />
      <circle cx="4" cy="12.5" r="1.5" />
      <circle cx="12" cy="8" r="1.5" />
      <path d="M4 5v6M4 8h6.5" />
    </>,
  ),
  human: svg(
    <>
      <circle cx="8" cy="5" r="2.5" />
      <path d="M3 14a5 5 0 0 1 10 0" />
    </>,
  ),
  annotation: svg(
    <>
      <path d="M3 2.5h10v8H8.5L5.5 13.5v-3H3z" />
    </>,
  ),
  more: svg(
    <>
      <circle cx="3.5" cy="8" r="0.75" />
      <circle cx="8" cy="8" r="0.75" />
      <circle cx="12.5" cy="8" r="0.75" />
    </>,
  ),
  search: svg(
    <>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.25 3.25" />
    </>,
  ),
  fit: svg(<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />),
  plus: svg(<path d="M8 3v10M3 8h10" />),
  minus: svg(<path d="M3 8h10" />),
  copy: svg(
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </>,
  ),
  chevron: svg(<path d="m6 3.5 4.5 4.5L6 12.5" />, 12),
  back: svg(<path d="M9.5 3.5 5 8l4.5 4.5" />),
  follow: svg(
    <>
      <path d="M8 2.5v8" />
      <path d="m4.5 7.5 3.5 3.5 3.5-3.5" />
      <path d="M3 13.5h10" />
    </>,
  ),
};

export function Icon({ name }: { name: IconName }) {
  return <span className="ri">{ICONS[name]}</span>;
}

const STATUS_ICON: Record<StepStatus, ReactNode> = {
  queued: svg(
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.5" />
    </>,
    12,
  ),
  streaming: svg(<circle cx="8" cy="8" r="3.5" fill="currentColor" stroke="none" />, 12),
  ok: svg(<path d="m3 8.5 3.25 3.25L13 4.75" />, 12),
  error: svg(<path d="m4 4 8 8M12 4l-8 8" />, 12),
  denied: svg(
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="m4.25 11.75 7.5-7.5" />
    </>,
    12,
  ),
  waiting: svg(
    <>
      <path d="M4 2.5h8M4 13.5h8" />
      <path d="M5 2.5c0 3 3 3.5 3 5.5s-3 2.5-3 5.5M11 2.5c0 3-3 3.5-3 5.5s3 2.5 3 5.5" />
    </>,
    12,
  ),
  cut: svg(<rect x="4" y="4" width="8" height="8" rx="1" />, 12),
};

export const STATUS_LABEL: Record<StepStatus, string> = {
  queued: "Queued",
  streaming: "In progress",
  ok: "Done",
  error: "Failed",
  denied: "Refused",
  waiting: "Waiting on a person",
  cut: "Cut off",
};

export const KIND_LABEL: Record<StepKind, string> = {
  run: "Run",
  llm: "Model turn",
  tool: "Tool call",
  subagent: "Sub-agent",
  human: "Human request",
  annotation: "Note",
};

/** A status as an icon and its name: the colour is never the only signal. `compact` keeps the name for screen readers only. */
export function StatusMark({ status, compact, label }: { status: StepStatus; compact?: boolean; label?: string }) {
  const text = label ?? STATUS_LABEL[status];
  return (
    <span className={`rs rs-${status}`} title={compact ? text : undefined}>
      <span className="rs-icon">{STATUS_ICON[status]}</span>
      <span className={compact ? "sr-only" : "rs-label"}>{text}</span>
    </span>
  );
}

/** Copies a text to the clipboard and says so. */
export function CopyButton({ text, label = "Copy", title }: { text: string | (() => string); label?: string; title?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(typeof text === "function" ? text() : text);
      setState("done");
    } catch {
      setState("failed");
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1500);
  };
  return (
    <button type="button" className="btn btn-ghost btn-sm run-copy" onClick={copy} title={title}>
      <Icon name="copy" />
      <span aria-live="polite">{state === "done" ? "Copied" : state === "failed" ? "Copy failed" : label}</span>
    </button>
  );
}

/** A text with the search words marked. */
export function Marked({ text, query }: { text: string; query?: string }) {
  if (!query || !query.trim()) return <>{typeof text === "string" ? text : text === undefined || text === null ? "" : String(text)}</>;
  return (
    <>
      {highlight(text, query).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
    </>
  );
}
