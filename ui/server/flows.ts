/**
 * Task flows: how one feature travelled through agent executions.
 *
 * A feature's work happens in three places:
 *   - runs launched for it directly (step, ask, directive, test, tracker-sync,
 *     recovery): `run.target.key === key`;
 *   - subagents dispatched for it inside another run's session. The server
 *     starts every specialist as a run of its own (./dispatch.ts), so new runs
 *     have these only when a harness lets an agent use subagents itself; run
 *     logs from before the server-side dispatch have one per specialist. They
 *     show up in the log as a `subagent.started` event, events tagged with the
 *     dispatch's `parentId`, and a closing `subagent.ended` (normalised by the
 *     harness adapter). Each one becomes its own step, with its own trace;
 *   - human/UI actions and stage moves in `feature.history`.
 *
 * Stage transitions are attached to the step that made them: exactly by
 * `history.runId` (recorded since 2026-11-12), else by time window.
 */
import fs from "node:fs";
import { getHarness, harnessOf, type HarnessAdapter } from "./harness/index.ts";
import type { RunRecord } from "./runs.ts";
import { issueKeyRegex, loadConfig } from "../../engine/config.ts";
import type { Feature, HistoryEntry, Stage } from "../../engine/state.ts";

/** One subagent dispatched inside a coordinator run's session. */
export interface SubagentSegment {
  toolUseId: string;
  taskId?: string;
  agent: string;
  description: string;
  prompt: string;
  /** Issue keys the dispatch names (PROJ-12, LOCAL-3…). */
  keys: string[];
  startedAt?: string;
  endedAt?: string;
  status?: "running" | "done" | "failed" | "stopped";
  summary?: string;
  model?: string;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
}

export interface FlowTransition {
  ts: string;
  from: Stage | null;
  to: Stage;
  by: string;
  note?: string;
}

export interface FlowStep {
  type: "run" | "subagent";
  /** Stable id: run id, or `<runId>:<toolUseId>`. */
  id: string;
  runId: string;
  /** For subagents: the Agent tool_use id inside the parent run (trace filter). */
  toolUseId?: string;
  agent: string;
  label: string;
  /** How it was started: direct, recovery, resumed, or the coordinator it ran inside. */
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
  /** Stages in the order the feature visited them (consecutive repeats collapsed). */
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

/** Issue keys inside text: config `tracker.keyPattern`, plus the keys of local tasks. */
const keyRe = (): RegExp => {
  try {
    return new RegExp(`${issueKeyRegex(loadConfig()).source}|\\bLOCAL-\\d+\\b`, "g");
  } catch {
    return /\bLOCAL-\d+\b/g;
  }
};
/** Who in history is a person or the UI, not an agent. */
const HUMAN_BY = new Set(["ui", "human", "user", "slack", "cron", "cli"]);

// ---------------------------------------------------------------------------
// Coordinator log → subagent segments (cached per file by mtime + size)
// ---------------------------------------------------------------------------

const segCache = new Map<string, { mtimeMs: number; size: number; segs: SubagentSegment[] }>();


function minIso(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}
function maxIso(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

/** Every subagent dispatched in a run log, in dispatch order. */
export function subagentSegments(file: string, harness: HarnessAdapter = getHarness()): SubagentSegment[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return [];
  }
  const hit = segCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.segs;

  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const byId = new Map<string, SubagentSegment>();
  const order: string[] = [];
  const ensure = (id: string, init: Partial<SubagentSegment>): SubagentSegment => {
    let s = byId.get(id);
    if (!s) {
      s = { toolUseId: id, agent: "subagent", description: "", prompt: "", keys: [], ...init };
      byId.set(id, s);
      order.push(id);
    }
    return s;
  };

  for (const line of raw.split("\n")) {
    if (!line || line[0] !== "{") continue;
    for (const e of harness.parseLine(line)) {
      const ts = e.ts;
      const parent = e.parentId;

      if (e.type === "turn") {
        // A message of a subagent itself: it extends that subagent's time span.
        if (parent && byId.has(parent)) {
          const s = byId.get(parent)!;
          if (e.role === "assistant") {
            s.startedAt = minIso(s.startedAt, ts);
            s.endedAt = maxIso(s.endedAt, ts);
            if (e.model) s.model = e.model;
          } else {
            s.endedAt = maxIso(s.endedAt, ts);
          }
        }
      } else if (e.type === "tool.call") {
        // A dispatch by the coordinator itself.
        if (!parent && e.subagent) {
          const s = ensure(e.id, {});
          s.agent = e.subagent.agent ?? s.agent;
          s.description = e.subagent.description ?? s.description;
          s.prompt = e.subagent.prompt ?? s.prompt;
          s.startedAt = minIso(s.startedAt, ts);
        }
      } else if (e.type === "tool.result") {
        // The dispatch's result: final for a synchronous subagent, "launched" for a background one.
        if (!parent && byId.has(e.toolCallId)) {
          const s = byId.get(e.toolCallId)!;
          if (e.resolvedModel) s.model = s.model ?? e.resolvedModel;
          if (e.background) continue;
          s.summary = e.text.trim().slice(0, 2000) || s.summary;
          s.status = e.isError ? "failed" : "done";
          s.endedAt = maxIso(s.endedAt, ts);
        }
      } else if (e.type === "subagent.started") {
        const s = ensure(e.toolCallId, {});
        s.taskId = e.taskId;
        s.agent = e.agent;
        s.description = e.description ?? s.description;
        s.prompt = e.prompt ?? s.prompt;
        s.status = s.status ?? "running";
      } else if (e.type === "subagent.ended" && e.toolCallId && byId.has(e.toolCallId)) {
        const s = byId.get(e.toolCallId)!;
        const st = String(e.status ?? "");
        s.status = st === "completed" ? "done" : st === "failed" ? "failed" : st ? "stopped" : s.status;
        if (typeof e.summary === "string") s.summary = e.summary.slice(0, 2000);
        if (e.usage) {
          s.tokens = e.usage.totalTokens;
          s.toolUses = e.usage.toolUses;
          s.durationMs = e.usage.durationMs;
        }
      }
    }
  }

  const segs = order.map((id) => {
    const s = byId.get(id)!;
    s.keys = [...new Set(`${s.description}\n${s.prompt}`.match(keyRe()) ?? [])];
    if (s.durationMs && s.startedAt && !s.endedAt) {
      s.endedAt = new Date(Date.parse(s.startedAt) + s.durationMs).toISOString();
    }
    return s;
  });
  segCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, segs });
  return segs;
}

/** Runs that can dispatch subagents for many features (no single target). */
function isCoordinator(r: RunRecord): boolean {
  return !r.target?.key || r.target.type === "global";
}

function runVia(r: RunRecord): string {
  if (r.recoveryOf) return r.resumed ? "resumed" : "recovery";
  return r.kind === "step" ? "direct" : r.kind;
}

// ---------------------------------------------------------------------------
// Flow assembly
// ---------------------------------------------------------------------------

function directStep(r: RunRecord): FlowStep {
  return {
    type: "run",
    id: r.id,
    runId: r.id,
    agent: r.agent ?? r.name,
    label: r.label,
    via: runVia(r),
    status: r.status,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    model: r.model ?? (r.usage ? Object.keys(r.usage.byModel ?? {})[0] : undefined),
    costUsd: r.usage?.costUsd,
    tokens: r.usage?.totalTokens,
    summary: r.status === "running" ? undefined : (harnessOf(r).finalResult(r.logFile)?.slice(0, 2000) ?? r.endReason),
    stageAtStart: r.stage as Stage | undefined,
    transitions: [],
  };
}

function subagentStep(r: RunRecord, s: SubagentSegment): FlowStep {
  // A segment still "running" inside a run that has ended was cut off with it.
  const status = s.status === "running" || !s.status ? (r.status === "running" ? "running" : r.status === "done" ? "done" : r.status) : s.status;
  return {
    type: "subagent",
    id: `${r.id}:${s.toolUseId}`,
    runId: r.id,
    toolUseId: s.toolUseId,
    agent: s.agent,
    label: s.description || s.agent,
    via: `inside ${r.agentName ?? r.agent ?? r.name}`,
    parentAgent: r.agentName ?? r.agent,
    status,
    startedAt: s.startedAt ?? r.startedAt,
    endedAt: s.endedAt ?? (status === "running" ? undefined : r.endedAt),
    model: s.model,
    tokens: s.tokens,
    toolUses: s.toolUses,
    summary: s.summary,
    transitions: [],
  };
}

/** Every step (direct run or dispatched subagent) that worked on `key`, oldest first. */
function stepsFor(key: string, runs: RunRecord[]): FlowStep[] {
  const steps: FlowStep[] = [];
  for (const r of runs) {
    if (r.target?.key === key) {
      steps.push(directStep(r));
    } else if (isCoordinator(r)) {
      for (const s of subagentSegments(r.logFile, harnessOf(r))) {
        if (s.keys.includes(key)) steps.push(subagentStep(r, s));
      }
    }
  }
  return steps.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

const SLACK_MS = 90_000;

/** Attach each history entry to the step that made it; the rest become events. */
function attach(steps: FlowStep[], history: HistoryEntry[]): FlowEvent[] {
  const events: FlowEvent[] = [];
  history.forEach((h, i) => {
    const t: FlowTransition = { ts: h.ts, from: h.from, to: h.to, by: h.by, note: h.note };
    const human = HUMAN_BY.has(h.by);
    const ms = Date.parse(h.ts);
    const within = (s: FlowStep) =>
      Date.parse(s.startedAt) - 5_000 <= ms && ms <= (s.endedAt ? Date.parse(s.endedAt) : Date.now()) + SLACK_MS;
    let owner: FlowStep | undefined;
    if (!human) {
      const byRun = h.runId ? steps.filter((s) => s.runId === h.runId) : [];
      const pool = byRun.length ? byRun : steps;
      const cands = pool.filter(within);
      owner = cands.find((s) => s.agent === h.by) ?? (byRun.length ? (cands[0] ?? byRun[0]) : cands.find((s) => s.type === "run") ?? cands[0]);
    }
    if (owner) owner.transitions.push(t);
    else events.push({ type: "event", id: `h${i}`, ts: h.ts, by: h.by, from: h.from, to: h.to, note: h.note });
  });
  // Fill in the stage each step started from, when the run record didn't say.
  for (const s of steps) {
    if (s.stageAtStart) continue;
    const before = [...history].reverse().find((h) => h.ts <= s.startedAt);
    s.stageAtStart = before?.to;
  }
  return events;
}

function stagePath(history: HistoryEntry[]): Flow["path"] {
  const path: Flow["path"] = [];
  for (const h of history) {
    if (path.length === 0 && h.from) path.push({ stage: h.from, at: h.ts, by: h.by });
    if (path[path.length - 1]?.stage !== h.to) path.push({ stage: h.to, at: h.ts, by: h.by });
  }
  return path;
}

export function buildFlow(f: Feature, runs: RunRecord[]): Flow {
  const steps = stepsFor(f.key, runs);
  const events = attach(steps, f.history ?? []);
  const items: FlowItem[] = [...steps, ...events].sort((a, b) =>
    (a.type === "event" ? a.ts : a.startedAt).localeCompare(b.type === "event" ? b.ts : b.startedAt),
  );
  const totals = steps.reduce(
    (t, s) => {
      t.costUsd += s.costUsd ?? 0;
      t.tokens += s.tokens ?? 0;
      if (s.endedAt) t.durationMs += Date.parse(s.endedAt) - Date.parse(s.startedAt);
      return t;
    },
    { steps: steps.length, costUsd: 0, tokens: 0, durationMs: 0 },
  );
  return {
    key: f.key,
    title: f.title,
    stage: f.stage,
    issueUrl: f.issueUrl,
    path: stagePath(f.history ?? []),
    items,
    totals,
  };
}

/** One row per feature that has any agent work, most recently active first. */
export function listFlows(features: Feature[], runs: RunRecord[]): FlowSummary[] {
  const acc = new Map<string, { steps: number; costUsd: number; lastAt?: string; running: boolean }>();
  const bump = (key: string, at: string | undefined, cost: number, running: boolean) => {
    const a = acc.get(key) ?? { steps: 0, costUsd: 0, running: false };
    a.steps++;
    a.costUsd += cost;
    a.lastAt = maxIso(a.lastAt, at);
    a.running ||= running;
    acc.set(key, a);
  };
  for (const r of runs) {
    if (r.target?.key) {
      if (r.target.type !== "global") bump(r.target.key, r.endedAt ?? r.startedAt, r.usage?.costUsd ?? 0, r.status === "running");
    } else {
      for (const s of subagentSegments(r.logFile, harnessOf(r))) {
        for (const k of s.keys) bump(k, s.endedAt ?? s.startedAt ?? r.startedAt, 0, r.status === "running" && s.status === "running");
      }
    }
  }
  const out: FlowSummary[] = [];
  for (const f of features) {
    const a = acc.get(f.key);
    if (!a) continue;
    out.push({ key: f.key, title: f.title, stage: f.stage, steps: a.steps, costUsd: a.costUsd, lastAt: a.lastAt, running: a.running });
  }
  return out.sort((x, y) => (y.lastAt ?? "").localeCompare(x.lastAt ?? ""));
}
