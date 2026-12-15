import { useCallback, useEffect, useRef, useState } from "react";
import type { CostRow, CostSeriesPayload } from "./types";

export type CostLoadStatus = "loading" | "ready" | "unavailable" | "error";

export interface CostSeriesState {
  status: CostLoadStatus;
  rows: CostRow[];
  error?: string;
  /** True while a refetch runs over already-rendered data (charts dim, frame stays). */
  refreshing: boolean;
  loadedAt?: number;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

function sanitize(raw: CostSeriesPayload["runs"]): CostRow[] {
  const out: CostRow[] = [];
  for (const r of raw) {
    const t = Date.parse(r?.startedAt);
    if (!r || !r.id || !Number.isFinite(t)) continue;
    out.push({
      ...r,
      agentName: r.agentName || r.agent || "Unknown",
      label: r.label || "",
      kind: r.kind || "job",
      models: Array.isArray(r.models) ? r.models : Object.keys(r.byModel ?? {}),
      costUsd: num(r.costUsd),
      totalTokens: num(r.totalTokens),
      inputTokens: num(r.inputTokens),
      outputTokens: num(r.outputTokens),
      cacheReadTokens: num(r.cacheReadTokens),
      cacheWriteTokens: num(r.cacheWriteTokens),
      byModel: r.byModel ?? {},
      t,
    });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Fetches ALL retained usage rows once (≤ a few hundred) and filters client-side, so series colors
 * stay bound to the same agents across every filter change. Polls every `pollMs`.
 */
export function useCostSeries(pollMs = 60_000): CostSeriesState & { reload: () => void } {
  const [state, setState] = useState<CostSeriesState>({ status: "loading", rows: [], refreshing: false });
  const inflight = useRef(false);

  const load = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    setState((s) => ({ ...s, refreshing: s.status !== "loading" }));
    try {
      const res = await fetch("/api/runs/usage/series");
      if (res.status === 404) {
        setState({ status: "unavailable", rows: [], refreshing: false, loadedAt: Date.now() });
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as Partial<CostSeriesPayload>;
      const rows = sanitize(Array.isArray(body.runs) ? body.runs : []);
      setState({ status: "ready", rows, refreshing: false, loadedAt: Date.now() });
    } catch (err) {
      // Keep whatever we had on screen; only surface the error.
      setState((s) => ({
        ...s,
        status: s.rows.length ? "ready" : "error",
        error: err instanceof Error ? err.message : String(err),
        refreshing: false,
      }));
    } finally {
      inflight.current = false;
    }
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, pollMs);
    return () => window.clearInterval(id);
  }, [load, pollMs]);

  return { ...state, reload: () => void load() };
}
