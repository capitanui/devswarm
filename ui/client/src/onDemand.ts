/**
 * On-demand runs (mirror of engine/ondemand.ts) + data hook + the cross-tab
 * "run on demand" request used by the feature drawer and by a module's screen (a review request).
 */
import { useCallback, useEffect, useState } from "react";
import { BASE } from "./api";
import type { LogEntry, TestReport } from "./types";

export type RunAgent = "testing" | "analysis";
export type RunStatus = "queued" | "analyzing" | "testing" | "done" | "failed" | "canceled";
export type TestLayer = "unit" | "integration" | "e2e" | "ui";

export interface RunTarget {
  kind: "pr" | "branch" | "feature";
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  branch?: string;
  baseBranch?: string;
  featureKey?: string;
  headShas?: Record<string, string>;
}

export interface RunOptions {
  layers?: TestLayer[];
  /** The ephemeral test environment (config testing.ephemeralEnv): provision one, use an existing one, or none. */
  environment?: "auto" | "existing" | "none";
  environmentInstance?: string;
}

export interface RunAnalysis {
  summary: string;
  diffStats?: { files: number; additions: number; deletions: number };
  riskAreas: string[];
  testPlan: string;
  openQuestions?: string[];
  analyzedAt: string;
  by: string;
}

export interface OnDemandRun {
  id: string;
  agent: RunAgent;
  target: RunTarget;
  instructions?: string;
  options?: RunOptions;
  title: string;
  status: RunStatus;
  claimedBy?: string;
  analysis?: RunAnalysis;
  testReport?: TestReport;
  verdict?: "pass" | "partial" | "fail" | "blocked";
  findings?: string;
  error?: string;
  logs: LogEntry[];
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  /** Server: an agent run is live for it. */
  running?: boolean;
}

/** List rows omit the heavy fields. */
export type OnDemandRunLite = Omit<OnDemandRun, "testReport" | "logs" | "analysis"> & { rounds: number; hasAnalysis: boolean };

/** What the New Run form posts (engine/cli.ts run-create). */
export interface NewRun {
  agent: RunAgent;
  target: { kind: "pr"; pr: string } | { kind: "branch"; repo: string; branch: string; baseBranch?: string } | { kind: "feature"; featureKey: string };
  instructions?: string;
  options?: RunOptions;
}

export const ACTIVE: RunStatus[] = ["queued", "analyzing", "testing"];

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok || (body && body.ok === false)) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  return body as T;
}

export const fetchRun = async (id: string) => json<OnDemandRun>(await fetch(`${BASE}/api/ondemand/${encodeURIComponent(id)}`));

export async function startRun(run: NewRun): Promise<{ id: string; launched: boolean }> {
  return json(await fetch(`${BASE}/api/ondemand`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(run) }));
}

export async function cancelRun(id: string): Promise<void> {
  await json(await fetch(`${BASE}/api/ondemand/${encodeURIComponent(id)}/cancel`, { method: "POST" }));
}

export const reportUrl = (id: string) => `${BASE}/api/ondemand/${encodeURIComponent(id)}/test-report.md`;

/** Polls the run list: every 4 s while a run is active and the tab is shown, else every 30 s. */
export function useOnDemand(visible: boolean) {
  const [runs, setRuns] = useState<OnDemandRunLite[]>([]);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    fetch(`${BASE}/api/ondemand`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status}`))))
      .then((list: OnDemandRunLite[]) => {
        setRuns(Array.isArray(list) ? list : []);
        setError(null);
      })
      .catch((e) => setError((e as Error).message));
  }, []);
  const active = runs.some((r) => ACTIVE.includes(r.status));
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, visible && active ? 4000 : 30000);
    return () => clearInterval(t);
  }, [refresh, visible, active]);
  return { runs, error, refresh, active };
}

/** Prefill for the New Run form, requested from anywhere (feature drawer, a module's screen). */
export type OnDemandPrefill = Partial<NewRun> & { target?: NewRun["target"] };
const EVENT = "swarm:ondemand";

export function requestOnDemand(prefill: OnDemandPrefill): void {
  window.dispatchEvent(new CustomEvent<OnDemandPrefill>(EVENT, { detail: prefill }));
}

export function onOnDemandRequest(handler: (p: OnDemandPrefill) => void): () => void {
  const h = (e: Event) => handler((e as CustomEvent<OnDemandPrefill>).detail);
  window.addEventListener(EVENT, h);
  return () => window.removeEventListener(EVENT, h);
}
