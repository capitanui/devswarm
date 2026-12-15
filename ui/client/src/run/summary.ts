/** What the run page's header says about a run: read from its trace, and from the run's record where the trace is silent. Pure. */
import { startedByWords, type StartedBy } from "../settings/automationModel";
import { ROOT_ID, runTotals, type CostCover, type StepStatus, type TraceState, type TraceTree } from "./traceModel";
import type { CostSource, TokenUsage, TraceTarget } from "./traceTypes";

/** The fields of a run record (runTypes.ts) the header uses. */
export interface RunRecordLike {
  id: string;
  label?: string;
  agentName?: string;
  agent?: string;
  model?: string;
  harness?: string;
  status?: string;
  startedAt?: string;
  endedAt?: string;
  endReason?: string;
  target?: TraceTarget;
  stage?: string;
  recoveryOf?: string;
  fallbackOf?: string;
  /** What started the run: a person, the tick, a schedule, another run, an event, a webhook, Slack, an automation rule. */
  startedBy?: { kind: string; rule?: string; detail?: string };
  /** The harness session this run carried on. */
  resumedFrom?: string;
  supersededBy?: string;
  logFile?: string;
}

export interface RunLink {
  label: string;
  runId: string;
}

export interface RunSummary {
  agent: string;
  label?: string;
  harness?: string;
  model?: string;
  stage?: string;
  /** In words: Running, Done, Failed … */
  status: string;
  tone: StepStatus;
  live: boolean;
  reason?: string;
  durationMs?: number;
  tokens?: TokenUsage;
  tokenTotal?: number;
  costUsd?: number;
  cost: CostCover;
  costSource?: CostSource;
  /** The figures are those of the run so far, or do not cover all of it. */
  partial: boolean;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  target?: TraceTarget;
  links: RunLink[];
  /** The harness session this run carried on (a session id, not a run id). */
  resumedFrom?: string;
  /** What started the run, in words; absent on records from before that was kept. */
  startedBy?: string;
}

const cap = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** A text of the run's record or of its trace: anything else (an object, a number) is not one. */
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The record with only the fields that are what they should be. */
function cleanRecord(r: RunRecordLike | undefined): RunRecordLike | undefined {
  if (!r || typeof r !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) if (k !== "target" && typeof v === "string") out[k] = v;
  const t = r.target as unknown;
  if (t && typeof t === "object" && typeof (t as TraceTarget).type === "string") out.target = { type: (t as TraceTarget).type, ...(typeof (t as TraceTarget).key === "string" ? { key: (t as TraceTarget).key } : {}) };
  const by = r.startedBy as unknown;
  if (by && typeof by === "object" && typeof (by as { kind?: unknown }).kind === "string") {
    const { kind, rule, detail } = by as { kind: string; rule?: unknown; detail?: unknown };
    out.startedBy = { kind, ...(typeof rule === "string" ? { rule } : {}), ...(typeof detail === "string" ? { detail } : {}) };
  }
  return out as unknown as RunRecordLike;
}

/**
 * `missing`: the server knows no trace for this run. Without a record of it
 * either, the run is not found — it is not said to be running.
 */
export function summarise(state: TraceState, tree: TraceTree, rawRecord?: RunRecordLike, now?: number, missing = false): RunSummary {
  const record = cleanRecord(rawRecord);
  const started = state.started;
  const ended = state.ended;
  const root = tree.steps.get(ROOT_ID);
  const live = !missing && !ended && state.live && (record?.status === undefined || record.status === "running");
  const status = (typeof ended?.status === "string" && ended.status) || (live ? "running" : (record?.status ?? (missing ? "not found" : "unknown")));
  const tone: StepStatus = live ? "streaming" : ended ? (ended.isError ? "error" : ended.status === "done" ? "ok" : "cut") : status === "done" ? "ok" : status === "failed" ? "error" : "cut";
  const start = root?.startMs ?? (record?.startedAt ? Date.parse(record.startedAt) : undefined);
  const recordEnd = record?.endedAt ? Date.parse(record.endedAt) : undefined;
  const durationMs = ended?.durationMs ?? (start === undefined ? undefined : Math.max(0, (live ? Math.max(now ?? 0, root?.endMs ?? start) : (recordEnd ?? root?.endMs ?? start)) - start));
  // What the harness counted when the run ended stands; a figure it did not give is counted from the steps.
  const totals = runTotals(ended);
  const counted = { turns: 0, toolCalls: 0, toolErrors: 0 };
  for (const s of tree.steps.values()) {
    if (s.kind === "llm") counted.turns++;
    else if (s.kind === "tool" || s.kind === "subagent") {
      counted.toolCalls++;
      if (s.status === "error") counted.toolErrors++;
    }
  }
  const turns = totals.turns ?? counted.turns;
  const toolCalls = totals.toolCalls ?? counted.toolCalls;
  const toolErrors = totals.toolErrors ?? counted.toolErrors;
  const links: RunLink[] = [];
  const link = (label: string, runId: string | undefined) => {
    if (runId && !links.some((l) => l.runId === runId)) links.push({ label, runId });
  };
  link("Recovery of", str(started?.recoveryOf) ?? record?.recoveryOf);
  link("Took over from", str(started?.fallbackOf) ?? record?.fallbackOf);
  link("Carries on from", str(started?.parentRunId));
  link("Taken over by", record?.supersededBy);
  const target = started?.target ?? record?.target;
  const resumedFrom = str(started?.resumedFrom) ?? record?.resumedFrom;
  const label = str(started?.label) ?? record?.label;
  const harness = str(started?.harness) ?? record?.harness;
  const model = str(started?.model) ?? record?.model;
  const stage = str(started?.stage) ?? record?.stage;
  const reason = str(ended?.reason) ?? record?.endReason;
  return {
    agent: str(started?.agentName) ?? str(started?.agent) ?? record?.agentName ?? record?.agent ?? "Run",
    ...(label ? { label } : {}),
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    ...(stage ? { stage } : {}),
    status: cap(String(status)),
    tone,
    live,
    ...(reason ? { reason } : {}),
    ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
    ...(root?.tokens ? { tokens: root.tokens } : {}),
    ...(root?.tokenTotal !== undefined ? { tokenTotal: root.tokenTotal } : {}),
    ...(root?.costUsd !== undefined ? { costUsd: root.costUsd } : {}),
    cost: root?.cost ?? "none",
    ...(ended ? { costSource: totals.costSource } : {}),
    partial: ended ? totals.partial : true,
    turns,
    toolCalls,
    toolErrors,
    ...(target ? { target } : {}),
    links,
    ...(resumedFrom ? { resumedFrom } : {}),
    ...(record?.startedBy ? { startedBy: startedByWords(record.startedBy as StartedBy) } : {}),
  };
}
