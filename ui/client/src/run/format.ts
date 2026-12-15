/** How the run page writes durations, token counts, money and sizes. Pure. */
import type { CostCover } from "./traceModel";
import type { TokenUsage } from "./traceTypes";

/** 320ms · 4.2s · 3m 05s · 1h 02m */
export function fmtMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** 1.2M · 340K · 812 */
export function fmtTokens(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function fmtUsd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n === 0) return "$0";
  if (n < 0.01) return "<$0.01";
  return n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString("en-US")}`;
}

/** A cost that says what it covers: never a partial sum written as a total. */
export function fmtCost(costUsd: number | undefined, cover: CostCover): string {
  if (cover === "none") return "—";
  if (cover === "unknown" || costUsd === undefined) return "unknown";
  return cover === "partial" ? `${fmtUsd(costUsd)} (partial)` : fmtUsd(costUsd);
}

export function fmtBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function tokenParts(u: TokenUsage | undefined): { label: string; value: number }[] {
  if (!u) return [];
  return [
    { label: "Input", value: u.input },
    { label: "Output", value: u.output },
    { label: "Cache read", value: u.cacheRead },
    { label: "Cache write", value: u.cacheWrite },
  ];
}

/** A time of day with milliseconds, in UTC (the same for every reader of a shared link). */
export function fmtClock(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  return new Date(ms).toISOString().slice(11, 23);
}
