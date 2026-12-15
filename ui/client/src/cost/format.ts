/** Formatting helpers (kept local so the explorer has no coupling to files under active edit). */
import type { CostRow, Metric } from "./types";

export function fmtUsd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n === 0) return "$0";
  if (Math.abs(n) < 0.01) return "<$0.01";
  return Math.abs(n) < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString()}`;
}

/** 1.2M / 340K / 812 */
export function fmtTokens(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function fmtMetric(n: number, metric: Metric): string {
  return metric === "usd" ? fmtUsd(n) : fmtTokens(n);
}

/** Axis tick label: $0 / $0.50 / $12 · 0 / 500K / 1.5M */
export function fmtAxis(n: number, metric: Metric, step: number): string {
  if (metric === "tokens") return n === 0 ? "0" : fmtTokens(n);
  if (n === 0) return "$0";
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
  return `$${n.toFixed(decimals)}`;
}

/** "4m 12s" / "1h 03m" */
export function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** "3m ago" / "2h ago" / "5d ago" */
export function fmtAgo(t: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function fmtDateTime(t: number): string {
  return new Date(t).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Span label for the projection caption: "18h", "3d". */
export function fmtSpan(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

/** "claude-opus-5-5-20260101" → "opus-5.5" */
export function shortModel(m: string): string {
  const x = /(opus|sonnet|haiku|fable)[-_]?(\d+)(?:[-_.](\d+))?/i.exec(m);
  return x ? `${x[1].toLowerCase()}-${x[2]}${x[3] && x[3].length <= 2 ? `.${x[3]}` : ""}` : m;
}

const KIND_LABEL: Record<string, string> = {
  step: "Step",
  ask: "Ask",
  directive: "Directive",
  "tracker-sync": "Tracker Sync",
  job: "Job",
};

export function kindLabel(k: string): string {
  return KIND_LABEL[k] ?? k.replace(/(^|[-_ ])(\w)/g, (_, sep: string, c: string) => `${sep ? " " : ""}${c.toUpperCase()}`);
}

export function targetLabel(r: Pick<CostRow, "target">): string {
  const t = r.target;
  if (!t) return "";
  if (t.key) return t.key;
  return t.type === "global" ? "Global" : t.type === "pool" ? "Team backlog" : t.type;
}

export function runDurationMs(r: CostRow): number | undefined {
  if (r.durationMs !== undefined && Number.isFinite(r.durationMs)) return r.durationMs;
  if (r.endedAt) {
    const d = Date.parse(r.endedAt) - r.t;
    return Number.isFinite(d) && d >= 0 ? d : undefined;
  }
  return undefined;
}

/** Output / input + cache write / cache read — the three token buckets the explorer splits on. */
export function tokenSplit(r: Pick<CostRow, "outputTokens" | "inputTokens" | "cacheWriteTokens" | "cacheReadTokens">) {
  return {
    output: r.outputTokens,
    input: r.inputTokens + r.cacheWriteTokens,
    cacheRead: r.cacheReadTokens,
  };
}
