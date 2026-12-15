/** UI-side mirror of ui/server/runs.ts — every headless agent run the server launched. */
import { BASE } from "./api";
import { agentDisplayName, type RunEvent, type Stage } from "./types";

/** The run's agent name: server-provided, else derived from the agent id / job name. */
export function runAgentName(r: { agentName?: string; agent?: string; name: string }): string {
  return r.agentName || agentDisplayName(r.agent ?? r.name.split(":")[0]);
}

export type RunKind = "step" | "ask" | "directive" | "tracker-sync" | "test" | "job";
export type RunStatus = "running" | "done" | "failed" | "stopped" | "interrupted" | "orphaned";

export interface RunTarget {
  /** A work item ("feature"), a pull request, the team backlog, nothing in particular ("global") — or a kind of item a module has: the tab that names it in `opens` shows it. */
  type: "feature" | "pr" | "pool" | "global" | (string & {});
  key?: string;
}

export interface RunRecord {
  id: string;
  name: string;
  kind: RunKind;
  /** Title Case action, without agent or target, e.g. "Fix Checks (Auto)". */
  label: string;
  agent?: string;
  /** One-word PascalCase agent name from the server, e.g. "PrDoctor". */
  agentName?: string;
  target?: RunTarget;
  model?: string;
  pid?: number;
  status: RunStatus;
  exitCode?: number | null;
  startedAt: string;
  endedAt?: string;
  logFile: string;
  usage?: RunUsage;
  sessionId?: string;
  /** The harness session this run carried on, when it resumed one. */
  resumedFrom?: string;
  stage?: string;
  /** Run this one recovers, when launched by auto-recovery. */
  recoveryOf?: string;
  /** What started the run: a person, the tick, a schedule, another run, an event, a webhook, Slack, an automation rule. */
  startedBy?: { kind: "person" | "tick" | "stage" | "schedule" | "after" | "event" | "webhook" | "slack" | "decision" | "recovery"; rule?: string; detail?: string };
  /** Harness (agent CLI) the run was executed with; absent on older records. */
  harness?: string;
  /** Harnesses passed over when this one was chosen, with the reason. */
  harnessSkipped?: string[];
  /** The run on another harness this one took over from. */
  fallbackOf?: string;
  /** The fallback run that took this run's task over. */
  supersededBy?: string;
  resumed?: boolean;
  /** Why it ended short (interrupted/failed). */
  endReason?: string;
  /** Set when the engine stopped the run at its cost cap or wall-clock limit. */
  limitStop?: "budget" | "timeout";
}

export interface RunsPayload {
  running: RunRecord[];
  /** Newest first; includes running. */
  recent: RunRecord[];
}

export interface RunLogPayload {
  run: RunRecord;
  active: boolean;
  events: RunEvent[];
}

export const RUN_STATUS_TONE: Record<RunStatus, string> = {
  running: "active",
  done: "done",
  failed: "bad",
  stopped: "muted",
  interrupted: "warn",
  orphaned: "warn",
};

export const RUN_STATUS_TIP: Partial<Record<RunStatus, string>> = {
  interrupted: "Cut off before finishing (restart, crash, sleep, disk full, API outage); feature steps are resumed automatically",
  orphaned: "Server lost track of it (restart)",
  stopped: "Stopped by you",
};

/** "4m 12s" / "1h 03m" */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function runDuration(r: RunRecord, now = Date.now()): number {
  return (r.endedAt ? Date.parse(r.endedAt) : now) - Date.parse(r.startedAt);
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const b = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`${res.status}${b.error ? ` ${b.error}` : ""}`);
  }
  return res.json() as Promise<T>;
}

export async function fetchRuns(limit = 100): Promise<RunsPayload | null> {
  const res = await fetch(`${BASE}/api/runs?limit=${limit}`);
  if (res.status === 404) return null; // not deployed
  const p = await json<Partial<RunsPayload>>(res);
  return { running: Array.isArray(p.running) ? p.running : [], recent: Array.isArray(p.recent) ? p.recent : [] };
}

/** A run's trace; with `parent` (an Agent tool_use id), only that dispatched subagent's part. */
export async function fetchRunLog(id: string, parent?: string): Promise<RunLogPayload> {
  const q = parent ? `?parent=${encodeURIComponent(parent)}` : "";
  const p = await json<RunLogPayload>(await fetch(`${BASE}/api/runs/${encodeURIComponent(id)}/log${q}`));
  return { ...p, events: Array.isArray(p.events) ? p.events : [] };
}

export async function stopRun(id: string): Promise<void> {
  await json(await fetch(`${BASE}/api/runs/${encodeURIComponent(id)}/stop`, { method: "POST" }));
}

// ---------------------------------------------------------------------------
// Token / cost usage
// ---------------------------------------------------------------------------

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

/** Set when a run ends (includes subagents it dispatched); absent for runs that never reported. */
export interface RunUsage extends ModelUsage {
  totalTokens: number;
  turns?: number;
  durationMs?: number;
  byModel: Record<string, ModelUsage>;
  /** Part of it is the engine's estimate (a run stopped inside a turn on a harness that reports usage per turn). */
  estimated?: boolean;
}

export interface UsageBucket {
  key: string;
  runs: number;
  /** Runs that actually reported usage. */
  measured: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgCostUsd: number;
  avgTokens: number;
  avgDurationMs: number;
}

export interface UsageReport {
  since?: string;
  total: UsageBucket;
  byAgent: UsageBucket[];
  byModel: UsageBucket[];
  byKind: UsageBucket[];
  /** Ascending. */
  byDay: UsageBucket[];
}

export async function fetchUsage(days?: number): Promise<UsageReport | null> {
  const res = await fetch(`${BASE}/api/runs/usage${days ? `?days=${days}` : ""}`);
  if (res.status === 404) return null;
  const r = await json<UsageReport>(res);
  return {
    ...r,
    byAgent: r.byAgent ?? [],
    byModel: r.byModel ?? [],
    byKind: r.byKind ?? [],
    byDay: r.byDay ?? [],
  };
}

export function fmtUsd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n === 0) return "$0";
  if (n < 0.01) return "<$0.01";
  return n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString()}`;
}

/**
 * The cost of something that used tokens. A cost of zero beside tokens that
 * were used is not a cost: the harness reported none and no price is set for
 * the model (Settings → Harnesses). It is written as unknown, never as $0.
 */
export function fmtCostOf(u: { costUsd: number; totalTokens: number } | undefined): string {
  if (!u) return "—";
  return u.costUsd === 0 && u.totalTokens > 0 ? "unknown" : fmtUsd(u.costUsd);
}
export const NO_PRICE_TIP = "Tokens were used but no cost is known: the harness reported none and no price is set for the model (Settings → Harnesses).";

/** 1.2M / 340K / 812 */
export function fmtTokens(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}

/** "claude-opus-5-5-20260101" → "opus-5.5" */
export function shortModel(m: string): string {
  const x = /(opus|sonnet|haiku|fable)[-_]?(\d+)(?:[-_.](\d+))?/i.exec(m);
  return x ? `${x[1].toLowerCase()}-${x[2]}${x[3] && x[3].length <= 2 ? `.${x[3]}` : ""}` : m;
}

export function usageTooltip(u: RunUsage): string {
  return [
    `in ${u.inputTokens.toLocaleString()} · out ${u.outputTokens.toLocaleString()}`,
    `cache read ${u.cacheReadTokens.toLocaleString()} · cache write ${u.cacheWriteTokens.toLocaleString()}`,
    `total ${u.totalTokens.toLocaleString()} tokens${u.turns ? ` · ${u.turns} turns` : ""}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Task flows (mirror of ui/server/flows.ts)
// ---------------------------------------------------------------------------

export interface FlowTransition {
  ts: string;
  from: Stage | null;
  to: Stage;
  by: string;
  note?: string;
}

export interface FlowStep {
  type: "run" | "subagent";
  id: string;
  runId: string;
  toolUseId?: string;
  agent: string;
  label: string;
  via: string;
  parentAgent?: string;
  status: string;
  startedAt: string;
  endedAt?: string;
  model?: string;
  costUsd?: number;
  tokens?: number;
  toolUses?: number;
  summary?: string;
  stageAtStart?: Stage;
  transitions: FlowTransition[];
}

export interface FlowEvent {
  type: "event";
  id: string;
  ts: string;
  by: string;
  from: Stage | null;
  to: Stage;
  note?: string;
}

export type FlowItem = FlowStep | FlowEvent;

export interface Flow {
  key: string;
  title: string;
  stage: Stage;
  issueUrl?: string;
  path: { stage: Stage; at: string; by: string }[];
  items: FlowItem[];
  totals: { steps: number; costUsd: number; tokens: number; durationMs: number };
}

export interface FlowSummary {
  key: string;
  title: string;
  stage: Stage;
  steps: number;
  costUsd: number;
  lastAt?: string;
  running: boolean;
}

export async function fetchFlows(): Promise<FlowSummary[]> {
  const p = await json<{ flows: FlowSummary[] }>(await fetch(`${BASE}/api/flows`));
  return Array.isArray(p.flows) ? p.flows : [];
}

export async function fetchFlow(key: string): Promise<Flow> {
  return json<Flow>(await fetch(`${BASE}/api/flows/${encodeURIComponent(key)}`));
}
