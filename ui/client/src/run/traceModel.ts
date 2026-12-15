/**
 * The run model the run page reads: the trace events of a run, kept as they
 * arrive (applyEvents), and the tree of steps they describe (buildTree).
 * The waterfall, the graph and the inspector are projections of that one
 * tree, so a step selected in one is the same step in the others.
 *
 *   run
 *   ├─ llm turn                      the run's own turns, in order
 *   │  ├─ tool call
 *   │  └─ sub-agent (a tool call)    its turns hang under it
 *   │     └─ llm turn
 *   │        └─ tool call
 *   ├─ human request                 a gate, a question, a tool approval
 *   └─ note                          an annotation that is about no step
 *
 * Pure: no clock, no network. Events are applied by `seq`, so a page read
 * twice (a reconnect that overlaps) changes nothing.
 *
 * The events come over the network from a log another program wrote, so
 * nothing here trusts their shape: an event that cannot be placed (no seq,
 * no id) is skipped, a field of the wrong type (an object where a text
 * belongs) is dropped, and a field that is missing is read as empty. A
 * malformed trace is drawn as far as it goes; it does not throw.
 */
import type { CostSource, Ev, Payload, RunTotals, TokenUsage, TraceEvent, TsSource, TurnBlock } from "./traceTypes";

export interface TurnState {
  id: string;
  parentStepId: string | null;
  model?: string;
  startedAt: string;
  endedAt?: string;
  stopReason?: string;
  usage?: TokenUsage;
  costUsd?: number;
  costSource: CostSource;
  blocks: TurnBlock[];
  partial: boolean;
  /** Streamed text that is not in a block yet. */
  delta: string;
  /** The seq of the turn's first event (its place among its siblings) and of its last. */
  seq: number;
  lastSeq: number;
  tsSource: TsSource;
  line?: number;
}

export interface CallState {
  id: string;
  call?: Ev<"tool.call">;
  /** Its final result. */
  result?: Ev<"tool.result">;
  /** A result that says the call carries on in the background. */
  background?: Ev<"tool.result">;
  seq: number;
}

export interface SubState {
  id: string;
  started?: Ev<"subagent.started">;
  ended?: Ev<"subagent.ended">;
}

export interface HumanState {
  id: string;
  request?: Ev<"human.request">;
  response?: Ev<"human.response">;
  seq: number;
}

export interface TraceState {
  runId: string;
  epoch: number;
  lastSeq: number;
  /** More events may come. */
  live: boolean;
  final: boolean;
  started?: Ev<"run.started">;
  ended?: Ev<"run.ended">;
  turns: Map<string, TurnState>;
  calls: Map<string, CallState>;
  subs: Map<string, SubState>;
  humans: Map<string, HumanState>;
  annotations: Ev<"annotation">[];
  /** The time of the latest event: how far an open step reaches. */
  lastTs?: string;
  /** Events applied. */
  count: number;
}

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const COST_SOURCES: readonly unknown[] = ["reported", "computed", "unknown"];
const costSourceOf = (v: unknown): CostSource => (COST_SOURCES.includes(v) ? (v as CostSource) : "unknown");

/** Token figures as four numbers, whatever was sent; undefined when nothing was. */
function usageOf(u: unknown): TokenUsage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const o = u as Record<string, unknown>;
  return { input: num(o.input), output: num(o.output), cacheRead: num(o.cacheRead), cacheWrite: num(o.cacheWrite) };
}

/** The blocks of a turn event that are blocks: a missing list is an empty one. */
function blocksOf(v: unknown): TurnBlock[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((b): b is TurnBlock => !!b && typeof b === "object" && ((b as TurnBlock).kind === "text" || (b as TurnBlock).kind === "thinking"))
    .map((b) => {
      const text = cleanField(b.text, "p") as Payload | undefined;
      return text === b.text ? b : { kind: b.kind, text: text ?? { value: "", size: 0 } };
    });
}

/** The totals a `run.ended` carries, as far as it carries them. Without any, the figures are unknown and partial. */
export function runTotals(ended: Ev<"run.ended"> | undefined): Partial<RunTotals> & Pick<RunTotals, "costSource" | "partial"> {
  const t: Partial<RunTotals> = ended?.totals && typeof ended.totals === "object" ? ended.totals : {};
  const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const tokens = usageOf(t.tokens);
  const costUsd = count(t.costUsd);
  const turns = count(t.turns);
  const toolCalls = count(t.toolCalls);
  const toolErrors = count(t.toolErrors);
  return {
    ...(tokens ? { tokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    costSource: ended?.totals ? costSourceOf(t.costSource) : "unknown",
    ...(turns !== undefined ? { turns } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(toolErrors !== undefined ? { toolErrors } : {}),
    partial: ended?.totals && typeof t.partial === "boolean" ? t.partial : true,
  };
}

/** How many sub-agents a `run.ended` counts, and how many of them failed. */
export function subagentStats(ended: Ev<"run.ended"> | undefined): { count: number; failed: number } {
  const s = ended?.subagents && typeof ended.subagents === "object" ? ended.subagents : undefined;
  return { count: num(s?.count), failed: num(s?.failed) };
}

/**
 * What each field of an event must be to be read: s a text, n a finite
 * number, p a payload, l a list of texts, t a target. The fields the reducer
 * checks itself (seq, ids, usage, blocks, totals) are not listed.
 */
type FieldKind = "s" | "n" | "p" | "l" | "t";
const META_FIELDS: Record<string, FieldKind> = { ts: "s", tsSource: "s", line: "n" };
const EVENT_FIELDS: Record<string, Record<string, FieldKind>> = {
  "run.started": { runId: "s", parentRunId: "s", resumedFrom: "s", recoveryOf: "s", fallbackOf: "s", agent: "s", agentName: "s", kind: "s", label: "s", target: "t", stage: "s", harness: "s", model: "s", sessionId: "s", tools: "l", connectors: "l", effort: "s", budgetUsd: "n", prompt: "p" },
  "llm.turn": { parentStepId: "s", model: "s", startedAt: "s", endedAt: "s", stopReason: "s", costUsd: "n", blocksFrom: "n" },
  "llm.delta": { parentStepId: "s", text: "s" },
  "tool.call": { parentStepId: "s", subagentId: "s", name: "s", connector: "s", tool: "s", input: "p", startedAt: "s" },
  "tool.result": { output: "p", endedAt: "s", durationMs: "n" },
  "subagent.started": { agentType: "s", description: "s", prompt: "p", taskId: "s" },
  "subagent.ended": { status: "s", summary: "s", model: "s", tokens: "n", toolUses: "n", durationMs: "n" },
  "human.request": { kind: "s", prompt: "s", options: "l" },
  "human.response": { kind: "s", answer: "s", actor: "s" },
  annotation: { kind: "s", text: "s", stepId: "s", subagentId: "s" },
  "run.ended": { status: "s", reason: "s", result: "p", durationMs: "n", durationApiMs: "n", ttftMs: "n", openToolCalls: "n" },
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The field as it can be read, or undefined when it is not what it should be. */
function cleanField(v: unknown, kind: FieldKind): unknown {
  switch (kind) {
    case "s":
      // A number or a yes/no where a text belongs still reads as one; an object or a list does not.
      return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" || typeof v === "bigint" ? String(v) : undefined;
    case "n":
      return typeof v === "number" && Number.isFinite(v) ? v : undefined;
    case "l":
      return Array.isArray(v) ? (v.every((x) => typeof x === "string") ? v : v.filter((x) => typeof x === "string")) : undefined;
    case "t":
      return isObject(v) && typeof v.type === "string" && (v.key === undefined || typeof v.key === "string") ? v : isObject(v) && typeof v.type === "string" ? { type: v.type } : undefined;
    case "p": {
      if (!isObject(v)) return undefined;
      const sized = typeof v.size === "number" && Number.isFinite(v.size);
      const flagged = v.truncated === undefined || v.truncated === true;
      const ref = v.blobRef === undefined || typeof v.blobRef === "string";
      if (sized && flagged && ref) return v;
      return { value: v.value, size: sized ? v.size : 0, ...(v.truncated ? { truncated: true } : {}), ...(typeof v.blobRef === "string" ? { blobRef: v.blobRef } : {}) };
    }
  }
}

/**
 * The event with every field that is not what it should be taken out, so it
 * is read as missing: a text that came as an object or a number is never
 * handed to the page as a text. The event itself when nothing is wrong with it.
 */
export function cleanEvent(e: TraceEvent): TraceEvent {
  const fields = EVENT_FIELDS[e.type as string];
  const src = e as unknown as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  const check = (name: string, kind: FieldKind) => {
    const v = src[name];
    if (v === undefined) return;
    const c = cleanField(v, kind);
    if (c === v) return;
    out ??= { ...src };
    if (c === undefined) delete out[name];
    else out[name] = c;
  };
  for (const [name, kind] of Object.entries(META_FIELDS)) check(name, kind);
  if (fields) for (const [name, kind] of Object.entries(fields)) check(name, kind);
  return out ? (out as unknown as TraceEvent) : e;
}

export function emptyTrace(runId: string, epoch = 0): TraceState {
  return { runId, epoch, lastSeq: 0, live: true, final: false, turns: new Map(), calls: new Map(), subs: new Map(), humans: new Map(), annotations: [], count: 0 };
}

/**
 * The state with these events added. Events at or before the state's cursor
 * are skipped. The maps are shared with the state given: it is used up, the
 * one returned takes its place.
 */
export function applyEvents(state: TraceState, events: readonly TraceEvent[], snapshot: { epoch?: number; live?: boolean; final?: boolean } = {}): TraceState {
  const s: TraceState = { ...state };
  if (snapshot.epoch !== undefined) s.epoch = snapshot.epoch;
  for (const sent of events) {
    // Not an event, or one with no place in the stream.
    if (!sent || typeof sent !== "object" || typeof sent.seq !== "number" || !Number.isFinite(sent.seq)) continue;
    if (sent.seq <= s.lastSeq) continue;
    // A field of the wrong type is read as a missing one.
    const e = cleanEvent(sent);
    s.lastSeq = e.seq;
    s.count++;
    // What a person is asked or answers after the run has ended is not the run going on: it does not move the run's last moment.
    if (isText(e.ts) && !(s.ended && (e.type === "human.request" || e.type === "human.response")) && (!s.lastTs || e.ts > s.lastTs)) s.lastTs = e.ts;
    switch (e.type) {
      case "run.started":
        s.started = e;
        break;
      case "run.ended":
        s.ended = e;
        break;
      case "llm.turn": {
        if (!isText(e.id)) break;
        const prev = s.turns.get(e.id);
        const blocks = prev ? prev.blocks : [];
        const added = blocksOf(e.blocks);
        blocks.length = Math.min(blocks.length, Math.max(0, num(e.blocksFrom)));
        blocks.push(...added);
        // Text that was streamed is now in a block (or the turn is closed): the streamed copy goes.
        const covered = !e.partial || added.some((b) => b.kind === "text");
        const usage = usageOf(e.usage);
        s.turns.set(e.id, {
          id: e.id,
          // A turn first seen as streamed text keeps the place that text gave it when the turn's own event names none.
          parentStepId: isText(e.parentStepId) ? e.parentStepId : (prev?.parentStepId ?? null),
          ...(e.model ? { model: e.model } : {}),
          startedAt: isText(e.startedAt) ? e.startedAt : (prev?.startedAt ?? e.ts),
          ...(e.endedAt ? { endedAt: e.endedAt } : {}),
          ...(e.stopReason ? { stopReason: e.stopReason } : {}),
          ...(usage ? { usage } : {}),
          ...(typeof e.costUsd === "number" && Number.isFinite(e.costUsd) ? { costUsd: e.costUsd } : {}),
          costSource: costSourceOf(e.costSource),
          blocks,
          partial: !!e.partial,
          delta: covered ? "" : (prev?.delta ?? ""),
          seq: prev?.seq ?? e.seq,
          lastSeq: e.seq,
          tsSource: e.tsSource,
          ...(e.line !== undefined ? { line: e.line } : {}),
        });
        break;
      }
      case "llm.delta": {
        if (!isText(e.turnId)) break;
        const text = typeof e.text === "string" ? e.text : "";
        const t = s.turns.get(e.turnId);
        if (t) s.turns.set(e.turnId, { ...t, delta: t.delta + text, lastSeq: e.seq });
        // The turn's own event has not come yet: the text says whose turn it is (a sub-agent's hangs under that sub-agent).
        else s.turns.set(e.turnId, { id: e.turnId, parentStepId: isText(e.parentStepId) ? e.parentStepId : null, startedAt: e.ts, costSource: "unknown", blocks: [], partial: true, delta: text, seq: e.seq, lastSeq: e.seq, tsSource: e.tsSource });
        break;
      }
      case "tool.call": {
        if (!isText(e.id)) break;
        const prev = s.calls.get(e.id);
        s.calls.set(e.id, { ...prev, id: e.id, call: e, seq: prev?.call ? prev.seq : e.seq });
        break;
      }
      case "tool.result": {
        if (!isText(e.id)) break;
        const prev = s.calls.get(e.id) ?? { id: e.id, seq: e.seq };
        s.calls.set(e.id, e.background ? { ...prev, background: e } : { ...prev, result: e });
        break;
      }
      case "subagent.started":
        if (!isText(e.id)) break;
        s.subs.set(e.id, { ...s.subs.get(e.id), id: e.id, started: e });
        break;
      case "subagent.ended":
        if (!isText(e.id)) break;
        s.subs.set(e.id, { ...s.subs.get(e.id), id: e.id, ended: e });
        break;
      case "human.request":
        if (!isText(e.id)) break;
        s.humans.set(e.id, { ...s.humans.get(e.id), id: e.id, request: e, seq: s.humans.get(e.id)?.seq ?? e.seq });
        break;
      case "human.response":
        if (!isText(e.id)) break;
        s.humans.set(e.id, { ...s.humans.get(e.id), id: e.id, response: e, seq: s.humans.get(e.id)?.seq ?? e.seq });
        break;
      case "annotation":
        s.annotations.push(e);
        break;
    }
  }
  s.final = snapshot.final ?? (s.final || !!s.ended);
  s.live = snapshot.live ?? !s.final;
  if (s.ended) {
    s.final = true;
    s.live = false;
  }
  return s;
}

// ---------------------------------------------------------------------------
// The tree of steps
// ---------------------------------------------------------------------------

export type StepKind = "run" | "llm" | "tool" | "subagent" | "human" | "annotation";
/** `cut`: the run ended while the step was open. */
export type StepStatus = "queued" | "streaming" | "ok" | "error" | "denied" | "waiting" | "cut";
/** Whether a cost figure covers the step: all of it, part of it, none of it — or there is nothing to cost. */
export type CostCover = "known" | "partial" | "unknown" | "none";

export interface Step {
  id: string;
  kind: StepKind;
  parentId: string | null;
  depth: number;
  children: string[];
  title: string;
  /** One line more: a tool's main argument, a turn's model. */
  detail?: string;
  status: StepStatus;
  /** From the start of the step to the end of the last step under it. */
  startMs?: number;
  endMs?: number;
  /** The step's own duration, when it is known. */
  ownMs?: number;
  model?: string;
  /** A tool call: the tool's full name, its name on its connector, and the connector. */
  name?: string;
  tool?: string;
  connector?: string;
  /** With everything under it. */
  tokens?: TokenUsage;
  tokenTotal?: number;
  /** A model turn: its own tokens. */
  ownTokens?: number;
  costUsd?: number;
  cost: CostCover;
  /** Steps that failed or were refused: the step itself and those under it (for the run: those under it). */
  errors: number;
  /** Steps under it. */
  size: number;
  seq: number;
  line?: number;
  /** A sub-agent that is running: what it is doing now. */
  doing?: string;
}

export const ROOT_ID = "run";
/** The connector of a tool that belongs to none: the harness's own tools. */
export const BUILT_IN = "built-in";

export interface TraceTree {
  steps: Map<string, Step>;
  /** Every step, parents before children, siblings in the order they started. */
  order: string[];
  startMs?: number;
  endMs?: number;
  /** Steps but the root. */
  count: number;
}

const ms = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : undefined;
};

/** A payload as text: a string as it is, anything else as indented JSON. */
export function payloadText(p: Payload | undefined): string {
  if (!p) return "";
  if (typeof p.value === "string") return p.value;
  try {
    return JSON.stringify(p.value, null, 2) ?? "";
  } catch {
    return String(p.value);
  }
}

export function oneLine(s: string | undefined | null, max = 120): string {
  const t = (typeof s === "string" ? s : s === undefined || s === null ? "" : String(s)).replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const MAIN_ARGS = ["command", "file_path", "path", "pattern", "query", "url", "description", "prompt", "name"];

/** The one argument that says what a tool call is about. */
export function inputSummary(input: Payload | undefined): string | undefined {
  const v = input?.value;
  if (typeof v === "string") return v.trim() ? oneLine(v) : undefined;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  for (const k of MAIN_ARGS) if (typeof o[k] === "string" && (o[k] as string).trim()) return oneLine(o[k] as string);
  for (const x of Object.values(o)) if (typeof x === "string" && x.trim()) return oneLine(x);
  return undefined;
}

export function tokenSum(u: TokenUsage | undefined): number | undefined {
  return u ? u.input + u.output + u.cacheRead + u.cacheWrite : undefined;
}

const addTokens = (a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined => (!a ? b : !b ? a : { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });

function turnTitle(t: TurnState): string {
  const text = t.blocks.find((b) => b.kind === "text" && payloadText(b.text).trim() !== "");
  const said = text ? oneLine(payloadText(text.text), 90) : t.delta ? oneLine(t.delta, 90) : "";
  if (said) return said;
  return t.blocks.some((b) => b.kind === "thinking") ? REASONING_TURN : WORDLESS_TURN;
}

const WORDLESS_TURN = "Model turn";
const REASONING_TURN = "Reasoning";

/** What a turn without words is called: the tools it called, each once, with a count where it called one more than once. */
export function callsTitle(names: readonly string[]): string {
  if (!names.length) return "";
  const count = new Map<string, number>();
  for (const n of names) count.set(n, (count.get(n) ?? 0) + 1);
  const parts = [...count].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
  const shown = parts.slice(0, 3).join(", ");
  return `Calls ${shown}${parts.length > 3 ? ` and ${parts.length - 3} more` : ""}`;
}

/** The steps of a trace as a tree, with times, tokens, cost and error counts rolled up to parents. */
export function buildTree(state: TraceState): TraceTree {
  const steps = new Map<string, Step>();
  const openEnd = ms(state.lastTs);
  const live = state.live && !state.ended;
  const open: StepStatus = live ? "streaming" : "cut";
  const denied = new Set<string>();
  for (const a of state.annotations) if (a.kind === "permission-denial" && a.stepId) denied.add(a.stepId);

  const blank = (id: string, kind: StepKind, seq: number, title: string): Step => ({ id, kind, parentId: null, depth: 0, children: [], title, status: "ok", cost: "none", errors: 0, size: 0, seq });

  const started = state.started;
  const root = blank(ROOT_ID, "run", 0, started?.agentName || started?.agent || started?.label || "Run");
  root.detail = started?.label;
  root.model = started?.model;
  root.status = state.ended ? (state.ended.isError ? "error" : state.ended.status === "done" ? "ok" : "cut") : live ? "streaming" : "cut";
  root.startMs = ms(started?.ts);
  steps.set(ROOT_ID, root);
  /** When the run ended, once it has: nothing a person does later is drawn past it. */
  const runEnd = state.ended ? (state.ended.durationMs !== undefined && root.startMs !== undefined ? Math.max(root.startMs + state.ended.durationMs, ms(state.ended.ts) ?? 0) : ms(state.ended.ts)) : undefined;

  for (const t of state.turns.values()) {
    const s = blank(t.id, "llm", t.seq, turnTitle(t));
    s.model = t.model;
    s.detail = t.model;
    s.status = t.partial ? open : "ok";
    s.startMs = ms(t.startedAt);
    s.endMs = ms(t.endedAt) ?? openEnd;
    if (s.startMs !== undefined && s.endMs !== undefined && s.endMs < s.startMs) s.endMs = s.startMs;
    if (!t.partial && s.startMs !== undefined && s.endMs !== undefined) s.ownMs = s.endMs - s.startMs;
    s.tokens = t.usage;
    s.ownTokens = tokenSum(t.usage);
    s.costUsd = t.costUsd;
    s.cost = t.costUsd !== undefined ? "known" : "unknown";
    s.line = t.line;
    steps.set(s.id, s);
  }
  for (const c of state.calls.values()) {
    if (steps.has(c.id)) continue;
    const sub = state.subs.get(c.id);
    const name = c.call?.name ?? "unknown";
    const s = blank(c.id, sub ? "subagent" : "tool", c.seq, sub ? sub.started?.agentType || "Sub-agent" : c.call?.tool ?? name);
    s.name = name;
    s.tool = c.call?.tool ?? name;
    s.connector = c.call?.connector ?? BUILT_IN;
    s.detail = sub ? sub.started?.description || inputSummary(c.call?.input) : inputSummary(c.call?.input);
    s.model = sub?.ended?.model;
    s.startMs = ms(c.call?.startedAt) ?? ms(c.result?.endedAt);
    s.endMs = ms(c.result?.endedAt) ?? openEnd;
    if (s.startMs !== undefined && s.endMs !== undefined && s.endMs < s.startMs) s.endMs = s.startMs;
    if (c.result?.durationMs !== undefined) s.ownMs = c.result.durationMs;
    else if (sub?.ended?.durationMs !== undefined) s.ownMs = sub.ended.durationMs;
    const subFailed = !!sub?.ended?.status && /fail|error/i.test(sub.ended.status);
    s.status = denied.has(c.id) ? "denied" : c.result?.isError || subFailed ? "error" : c.result || (sub?.ended && !c.result) ? "ok" : open;
    s.line = c.call?.line ?? c.result?.line;
    steps.set(s.id, s);
  }
  for (const h of state.humans.values()) {
    const kind = h.request?.kind ?? h.response?.kind ?? "question";
    const s = blank(`human:${h.id}`, "human", h.seq, kind === "gate" ? "Gate" : kind === "tool-approval" ? "Tool approval" : "Question");
    s.detail = h.request?.prompt ? oneLine(h.request.prompt) || undefined : undefined;
    s.status = h.response ? "ok" : "waiting";
    const asked = ms(h.request?.ts) ?? ms(h.response?.ts);
    const answered = ms(h.response?.ts);
    // How long the person took is the step's own duration. Its place on the run's time axis ends with the run:
    // a gate is raised as the run ends and decided hours or days later, and must not stretch the axis to that.
    if (h.response && asked !== undefined && answered !== undefined) s.ownMs = Math.max(0, answered - asked);
    const clamp = (t: number | undefined): number | undefined => (t !== undefined && runEnd !== undefined ? Math.min(t, runEnd) : t);
    s.startMs = clamp(asked);
    s.endMs = clamp(answered ?? openEnd ?? asked);
    if (s.startMs !== undefined && s.endMs !== undefined && s.endMs < s.startMs) s.endMs = s.startMs;
    steps.set(s.id, s);
  }
  for (const a of state.annotations) {
    const s = blank(`note:${a.seq}`, "annotation", a.seq, oneLine(a.text, 90) || a.kind || "Note");
    s.detail = a.kind || undefined;
    s.status = a.kind === "permission-denial" ? "denied" : "ok";
    s.startMs = s.endMs = ms(a.ts);
    s.line = a.line;
    steps.set(s.id, s);
  }

  // Parents.
  const known = (id: string | null | undefined): id is string => !!id && id !== ROOT_ID && steps.has(id);
  for (const t of state.turns.values()) steps.get(t.id)!.parentId = known(t.parentStepId) && t.parentStepId !== t.id ? t.parentStepId : ROOT_ID;
  for (const c of state.calls.values()) {
    const s = steps.get(c.id)!;
    if (s.kind !== "tool" && s.kind !== "subagent") continue;
    s.parentId = known(c.call?.parentStepId) ? c.call!.parentStepId : known(c.call?.subagentId) && c.call!.subagentId !== c.id ? c.call!.subagentId : ROOT_ID;
  }
  for (const h of state.humans.values()) steps.get(`human:${h.id}`)!.parentId = ROOT_ID;
  for (const a of state.annotations) steps.get(`note:${a.seq}`)!.parentId = known(a.stepId) ? a.stepId : known(a.subagentId) ? a.subagentId : ROOT_ID;

  const all = [...steps.values()].filter((s) => s.id !== ROOT_ID).sort((a, b) => a.seq - b.seq);
  for (const s of all) (steps.get(s.parentId!) ?? root).children.push(s.id);

  // A turn that said nothing is called by what it did: "Calls Bash", "Calls Read, Grep ×2".
  for (const s of all) {
    if (s.kind !== "llm" || (s.title !== WORDLESS_TURN && s.title !== REASONING_TURN)) continue;
    const called = callsTitle(s.children.map((id) => steps.get(id)).filter((c): c is Step => !!c && (c.kind === "tool" || c.kind === "subagent")).map((c) => c.title));
    if (called) s.title = called;
  }

  // Parents before children; a step that is its own ancestor (a malformed log) is left out of the walk and hung under the run.
  const order: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string, depth: number): void => {
    const stack: [string, number][] = [[id, depth]];
    while (stack.length) {
      const [cur, d] = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const s = steps.get(cur)!;
      s.depth = d;
      order.push(cur);
      for (let i = s.children.length - 1; i >= 0; i--) stack.push([s.children[i], d + 1]);
    }
  };
  walk(ROOT_ID, 0);
  for (const s of all) {
    if (seen.has(s.id)) continue;
    const parent = steps.get(s.parentId!);
    if (parent) parent.children = parent.children.filter((c) => c !== s.id);
    s.parentId = ROOT_ID;
    root.children.push(s.id);
    walk(s.id, 1);
  }

  // Roll up, children before parents.
  const llmUnder = new Map<string, { known: number; all: number }>();
  for (let i = order.length - 1; i >= 0; i--) {
    const s = steps.get(order[i])!;
    const own = s.kind === "llm" ? { known: s.costUsd !== undefined ? 1 : 0, all: 1 } : { known: 0, all: 0 };
    // The run's own outcome is its status; its count is of the steps under it.
    s.errors = s.id !== ROOT_ID && (s.status === "error" || s.status === "denied") ? 1 : 0;
    let doing: Step | undefined;
    for (const id of s.children) {
      const c = steps.get(id)!;
      if (c.startMs !== undefined) s.startMs = s.startMs === undefined ? c.startMs : Math.min(s.startMs, c.startMs);
      if (c.endMs !== undefined) s.endMs = s.endMs === undefined ? c.endMs : Math.max(s.endMs, c.endMs);
      s.tokens = addTokens(s.tokens, c.tokens);
      if (c.costUsd !== undefined) s.costUsd = (s.costUsd ?? 0) + c.costUsd;
      s.errors += c.errors;
      s.size += 1 + c.size;
      const u = llmUnder.get(id)!;
      own.known += u.known;
      own.all += u.all;
      if (c.kind !== "annotation") doing = c;
    }
    llmUnder.set(s.id, own);
    s.cost = own.all === 0 ? "none" : own.known === own.all ? "known" : own.known === 0 ? "unknown" : "partial";
    s.tokenTotal = tokenSum(s.tokens);
    if (s.kind === "subagent") {
      const ended = state.subs.get(s.id)?.ended;
      // A harness that reports a sub-agent's tokens as one figure, and none per turn.
      if (s.tokenTotal === undefined && ended?.tokens !== undefined) s.tokenTotal = ended.tokens;
      if (s.status === "streaming" && doing) s.doing = doing.children.length ? (steps.get(doing.children[doing.children.length - 1])?.title ?? doing.title) : doing.title;
    }
  }

  // The run: what the harness reported when it ended stands; before that, the sum so far.
  if (state.ended) {
    const t = runTotals(state.ended);
    root.tokens = t.tokens ?? root.tokens;
    root.tokenTotal = tokenSum(root.tokens);
    if (t.costSource !== "unknown" && t.costUsd !== undefined) {
      root.costUsd = t.costUsd;
      root.cost = t.partial ? "partial" : "known";
    } else {
      root.costUsd = undefined;
      root.cost = "unknown";
    }
    const end = state.ended.durationMs !== undefined && root.startMs !== undefined ? root.startMs + state.ended.durationMs : ms(state.ended.ts);
    if (end !== undefined) root.endMs = root.endMs === undefined ? end : Math.max(root.endMs, end);
    if (state.ended.durationMs !== undefined) root.ownMs = state.ended.durationMs;
  } else {
    if (openEnd !== undefined) root.endMs = root.endMs === undefined ? openEnd : Math.max(root.endMs, openEnd);
    if (root.cost === "known") root.cost = "partial";
  }
  return { steps, order, startMs: root.startMs, endMs: root.endMs, count: order.length - 1 };
}

/** The steps from the root down to this one. */
export function pathTo(tree: TraceTree, id: string): string[] {
  const out: string[] = [];
  let cur: string | null = id;
  while (cur && tree.steps.has(cur) && out.length <= tree.order.length) {
    out.unshift(cur);
    cur = tree.steps.get(cur)!.parentId;
  }
  return out;
}

/** How long a step took: its own duration when the harness gave one, else its span. */
export function stepDuration(s: Step): number | undefined {
  // A call the harness logs only when it has ended has an end and no start: its length is not known, and is not zero.
  if (s.kind === "tool" && s.ownMs === undefined && s.children.length === 0 && s.status !== "streaming" && s.status !== "cut" && s.startMs === s.endMs) return undefined;
  if (s.ownMs !== undefined && s.children.length === 0) return s.ownMs;
  if (s.startMs !== undefined && s.endMs !== undefined) return Math.max(0, s.endMs - s.startMs);
  return s.ownMs;
}
