/**
 * Settings → Workflow, the logic of the editor. One draft — the stage list
 * as the config holds it — is edited by two views, the canvas
 * (WorkflowCanvas.tsx) and the list (WorkflowEditor.tsx), and every edit
 * either makes is a function here: insert a stage on a connection, remove
 * one and reconnect what led to it, move one earlier or later or onto
 * another connection, retarget a connection, change the kind, rename, start
 * from a template; the history that undo and redo walk; which of the
 * server's problems belong to which stage and connection; and the nodes of
 * the read-only diagram. Pure: nothing here needs a page.
 *
 * The checks themselves are the server's (POST /api/workflow/check runs what
 * a save runs): the client holds no rule about what a valid workflow is.
 */
import type { Lifecycle, StageKind } from "../work/workflow";
import type { FieldError } from "./api";

export type StatusTarget = string | { status?: string; transition?: string };

/** One stage as the config holds it (`workflow.stages[]`). */
export interface StageDraft {
  id: string;
  label: string;
  kind: StageKind;
  /** Agent stage: the agent that works it ("" = none). */
  agent?: string;
  /** Where the stage hands on to (agent, wait) or where an approval leads (gate). */
  next?: string;
  /** Where a failure, a bug report or a rejection sends the item; for a question stage, where the answers go. */
  back?: string;
  /** Agent stage: how many times work may be sent back from here before the item is blocked. */
  retries?: number;
  /** Agent stage: an interrupted run is resumed. */
  recoverable?: boolean;
  /** Agent stage: its work is test rounds. Unset = it is when the stage's agent is the core testing agent. */
  testRounds?: boolean;
  /** Agent stage: what happens when its agent cannot run — "block" (wait for the person) or "skip" (pass the stage). */
  onMissing?: string;
  /** Wait: what it waits for. Agent stage: "pr-merged" = it holds the item while its pull requests are open. */
  until?: string;
  status?: StatusTarget;
  artefact?: string;
  budgetUsd?: number;
  [k: string]: unknown;
}

export interface WorkflowDraft {
  template?: string;
  stages: StageDraft[];
}

export interface TemplateInfo {
  id: string;
  title: string;
  description: string;
  stages: StageDraft[];
}

/** The fields each kind takes besides id, label, kind, status and artefact. */
const KIND_FIELDS: Record<StageKind, readonly string[]> = {
  agent: ["agent", "next", "back", "retries", "recoverable", "testRounds", "onMissing", "until", "budgetUsd"],
  gate: ["next", "back"],
  question: ["back"],
  wait: ["until", "next", "back"],
  terminal: [],
};
const COMMON = ["id", "label", "kind", "status", "artefact"];

/** Whether the work of a stage is test rounds: what it says, else whether its agent is the one that tests by default (`testAgent`, from the server). */
export const runsTestRounds = (s: StageDraft, testAgent: string | undefined): boolean => s.kind === "agent" && !!s.agent && (s.testRounds ?? (!!testAgent && s.agent === testAgent));
/** `testRounds` as it is stored for a choice: left out when the choice is what the stage's agent gives anyway. */
export const testRoundsValue = (s: StageDraft, on: boolean, testAgent: string | undefined): boolean | undefined => (on === (!!testAgent && s.agent === testAgent) ? undefined : on);

export const takes = (kind: StageKind, field: string): boolean => KIND_FIELDS[kind].includes(field);

/** The id of the template the stages are, or "custom". Order and every field count, except which agent works a stage: that is the installation's choice and leaves the lifecycle the template's. */
export function templateOf(stages: readonly StageDraft[], templates: readonly TemplateInfo[]): string {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const norm = (list: readonly StageDraft[]) => list.map((s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined && v !== "" || false).sort(([a], [b]) => a.localeCompare(b))));
  const shape = (list: readonly StageDraft[]) =>
    norm(list).map((s) => {
      const { agent: _agent, ...rest } = s;
      return rest;
    });
  return templates.find((t) => same(shape(t.stages), shape(stages)))?.id ?? "custom";
}

/** The stages of a template, as a fresh copy to edit. */
export function fromTemplate(t: TemplateInfo): StageDraft[] {
  return structuredClone(t.stages) as StageDraft[];
}

/** An id no stage has yet: `base`, else `base_2`, `base_3`, … */
export function freeId(stages: readonly StageDraft[], base: string): string {
  const ids = new Set(stages.map((s) => s.id));
  if (!ids.has(base)) return base;
  for (let n = 2; ; n++) if (!ids.has(`${base}_${n}`)) return `${base}_${n}`;
}

/**
 * A new stage after position `after` (-1 = first): an agent stage with no
 * agent yet, spliced into the flow — it hands on to what the stage before it
 * handed on to, and that stage now hands on to it.
 */
export function addStage(stages: readonly StageDraft[], after: number): StageDraft[] {
  const out = structuredClone(stages) as StageDraft[];
  const prev = after >= 0 ? out[after] : undefined;
  const id = freeId(out, "new_stage");
  const next = prev && (prev.kind === "agent" || prev.kind === "gate" || prev.kind === "wait") && prev.next ? prev.next : (out[after + 1]?.id ?? "done");
  const stage: StageDraft = { id, label: "New stage", kind: "agent", agent: "", next };
  if (prev && (prev.kind === "agent" || prev.kind === "gate" || prev.kind === "wait") && prev.next) prev.next = id;
  out.splice(after + 1, 0, stage);
  return out;
}

/**
 * The list without stage `index`. What pointed at it is repaired where there
 * is one right answer: a `next` goes on to what the removed stage handed on
 * to; a `back` that pointed at it goes to `backTo` when one is given and is
 * dropped otherwise (the server then says where one is needed).
 */
export function removeStage(stages: readonly StageDraft[], index: number, opts: { backTo?: string } = {}): StageDraft[] {
  const gone = stages[index];
  if (!gone) return [...stages];
  const out = (structuredClone(stages) as StageDraft[]).filter((_, i) => i !== index);
  for (const s of out) {
    if (s.next === gone.id) {
      if (gone.next && gone.next !== s.id) s.next = gone.next;
      else delete s.next;
    }
    if (s.back === gone.id) {
      if (opts.backTo && opts.backTo !== s.id && opts.backTo !== gone.id) s.back = opts.backTo;
      else delete s.back;
    }
  }
  return out;
}

/** The list with stage `index` moved one place up (-1) or down (+1). The order is what the board and the diagram show; where a stage leads is its `next`. */
export function moveStage(stages: readonly StageDraft[], index: number, by: -1 | 1): StageDraft[] {
  const to = index + by;
  if (to < 0 || to >= stages.length || !stages[index]) return [...stages];
  const out = structuredClone(stages) as StageDraft[];
  [out[index], out[to]] = [out[to], out[index]];
  return out;
}

/** The stage as another kind: what the new kind does not take is dropped, what it needs gets a start value. */
export function withKind(stage: StageDraft, kind: StageKind, stages: readonly StageDraft[]): StageDraft {
  const out: StageDraft = { id: stage.id, label: stage.label, kind };
  for (const k of [...COMMON, ...KIND_FIELDS[kind]]) if (stage[k] !== undefined && k !== "kind") out[k] = stage[k];
  const after = stages[stages.findIndex((s) => s.id === stage.id) + 1]?.id ?? "done";
  const before = stages[stages.findIndex((s) => s.id === stage.id) - 1]?.id;
  if (kind === "agent") {
    if (typeof out.agent !== "string") out.agent = "";
    if (!out.next) out.next = after;
    if (out.until !== "pr-merged") delete out.until;
  }
  if (kind === "gate") {
    if (!out.next) out.next = after;
    if (!out.back && before) out.back = before;
  }
  if (kind === "wait") {
    if (out.until !== "pr-merged" && out.until !== "signoff") out.until = "signoff";
    if (!out.next) out.next = after;
    if (out.until === "pr-merged") delete out.back;
  }
  return out;
}

/**
 * Why stage `index` cannot be given this id: none, one another stage has, or
 * a fixed stage's. Null when it can.
 *
 * An id is given as a whole (when the field is left, or with Enter), never
 * letter by letter: on the way from `implementing` to `review_prep` the text
 * reads `review`, another stage's id, and what pointed at the one could not
 * be told from what points at the other again.
 */
export function renameProblem(stages: readonly StageDraft[], index: number, id: string, fixed: readonly string[] = []): string | null {
  if (!id) return "A stage needs an id.";
  if (stages.some((s, i) => i !== index && s.id === id)) return `Another stage has the id '${id}': every stage needs its own.`;
  if (fixed.includes(id)) return `'${id}' is a stage every workflow has: choose another id.`;
  return null;
}

/** The stage with its id changed, and every `next` / `back` that named it following. Call it with an id `renameProblem` has nothing against. */
export function renameStage(stages: readonly StageDraft[], index: number, id: string): StageDraft[] {
  const old = stages[index]?.id;
  const out = structuredClone(stages) as StageDraft[];
  if (old === undefined) return out;
  // Followed only while the old id is one stage's alone: with a duplicate it is not known which was meant.
  const follow = old !== "" && stages.filter((s) => s.id === old).length === 1;
  out[index].id = id;
  if (follow)
    for (const s of out) {
      if (s.next === old) s.next = id;
      if (s.back === old) s.back = id;
    }
  return out;
}

/** The problems of stage `index` ("workflow.stages[2] (review): …" and "workflow.stages.2.kind: …"), as messages. */
export function stageErrors(errors: readonly FieldError[], index: number): string[] {
  const out: string[] = [];
  for (const e of errors) {
    const m = /^workflow\.stages(?:\[(\d+)\]|\.(\d+))(?:\.([A-Za-z]+))?/.exec(e.path);
    if (!m || Number(m[1] ?? m[2]) !== index) continue;
    out.push(m[3] ? `${m[3]}: ${e.message}` : e.message);
  }
  return [...new Set(out)];
}

/** The problems of the workflow that belong to no one stage. */
export function generalErrors(errors: readonly FieldError[]): string[] {
  return [...new Set(errors.filter((e) => /^workflow(\.|$)/.test(e.path) && !/^workflow\.stages(?:\[\d+\]|\.\d+)/.test(e.path)).map((e) => e.message))];
}

// ---------------------------------------------------------------------------
// The flow: connections, and the edits the canvas makes on them
// ---------------------------------------------------------------------------

/** Whether a stage of this kind hands on (`next`): an agent stage, a gate, a wait. A question stage sends its item back; a fixed end leads nowhere. */
export const leads = (s: Pick<StageDraft, "kind"> | undefined): boolean => !!s && (s.kind === "agent" || s.kind === "gate" || s.kind === "wait");

/** A stage of this kind may be given a `back`. */
export const sendsBack = (s: StageDraft | undefined): boolean => !!s && takes(s.kind, "back") && !(s.kind === "wait" && s.until === "pr-merged");

/** The index of the stage with this id (the first, when a draft has it twice); -1 when none has. */
export const indexOfStage = (stages: readonly StageDraft[], id: string | null | undefined): number => (id === null || id === undefined ? -1 : stages.findIndex((s) => s.id === id));

/** The stages that hand on to `id`, in the order of the list. */
export function predecessors(stages: readonly StageDraft[], id: string): StageDraft[] {
  return stages.filter((s) => leads(s) && s.next === id && s.id !== id);
}

/** The stages that send work back to `id` (a failure, a rejection, the answers to questions). */
export function sendBacksTo(stages: readonly StageDraft[], id: string): StageDraft[] {
  return stages.filter((s) => s.back === id && s.id !== id);
}

/**
 * A place in the flow where a stage can be put: on the connection from
 * `from` to `to`. `from: null` is before the stage `to` (the start of the
 * flow, when `to` is the first stage); `to: null` is the end of a branch —
 * after a stage that hands on to nothing yet.
 */
export interface FlowSlot {
  from: string | null;
  to: string | null;
}

/** The kinds a new stage can be. */
export type InsertKind = "agent" | "gate" | "question" | "wait";
export const INSERT_KINDS: readonly InsertKind[] = ["agent", "gate", "question", "wait"];

const NEW_STAGE: Record<InsertKind, { id: string; label: string }> = {
  agent: { id: "new_stage", label: "New stage" },
  gate: { id: "approval", label: "Approval" },
  question: { id: "questions", label: "Questions" },
  wait: { id: "sign_off", label: "Sign-off" },
};

/** Where a stage put at `at` belongs in the list: after `from`, else before `to`, else at the end. */
function listPlace(stages: readonly StageDraft[], at: FlowSlot): number {
  const f = indexOfStage(stages, at.from);
  if (f >= 0) return f + 1;
  const t = indexOfStage(stages, at.to);
  return t >= 0 ? t : stages.length;
}

/**
 * A new stage of `kind` at `at`, and the neighbours rewired: the stage
 * before it now hands on to it, and it hands on to what that stage handed
 * on to. Nothing else is chosen up front — an agent stage has no agent yet.
 *
 * A gate and a sign-off send a "no" back to the stage before them. A
 * question stage is not on the way from one stage to the next (agents send
 * work to it, and the answers go back to the stage that asked): it is added
 * beside `from` (after `to` where there is no `from`) and no connection changes.
 */
export function insertStage(stages: readonly StageDraft[], at: FlowSlot, kind: InsertKind): { stages: StageDraft[]; id: string } {
  const out = structuredClone(stages) as StageDraft[];
  const from = out[indexOfStage(out, at.from)];
  const id = freeId(out, NEW_STAGE[kind].id);
  const place = listPlace(out, at);
  if (kind === "question") {
    // Never the first of the list: that is where work enters.
    out.splice(from ? place : Math.min(out.length, place + 1), 0, { id, label: NEW_STAGE[kind].label, kind });
    return { stages: out, id };
  }
  const real = (target: string | null | undefined): string | undefined => (target ? target : undefined);
  const next = real(at.to) ?? (leads(from) ? real(from?.next) : undefined) ?? (from ? "done" : (out[place]?.id ?? "done"));
  const before = from && from.kind !== "terminal" && from.id ? from.id : undefined;
  const stage: StageDraft =
    kind === "agent"
      ? { id, label: NEW_STAGE[kind].label, kind, agent: "", next }
      : kind === "gate"
        ? { id, label: NEW_STAGE[kind].label, kind, next, ...(before ? { back: before } : {}) }
        : { id, label: NEW_STAGE[kind].label, kind, until: "signoff", next, ...(before ? { back: before } : {}) };
  if (leads(from)) from.next = id;
  out.splice(place, 0, stage);
  return { stages: out, id };
}

/** The list without the stage `id`; see `removeStage`. */
export function removeStageById(stages: readonly StageDraft[], id: string, opts: { backTo?: string } = {}): StageDraft[] {
  return removeStage(stages, indexOfStage(stages, id), opts);
}

export interface RemovalImpact {
  /** The work items in the stage now: once it is gone they are in a stage the workflow does not have, until they are moved. */
  items: string[];
  /** The stages that send work back to it. */
  sendBacks: Array<{ id: string; label: string; kind: StageKind; required: boolean }>;
  /** Where those could send work back to instead: what it sent work back to itself, else the stage before it. */
  suggestion?: string;
  /** What the stages before it will hand on to. */
  handsOnTo?: string;
}

/** What removing a stage does besides taking it out: asked before the removal when there is something to say. */
export function removalImpact(stages: readonly StageDraft[], id: string, items: Readonly<Record<string, readonly string[]>> = {}): RemovalImpact {
  const gone = stages[indexOfStage(stages, id)];
  const backs = sendBacksTo(stages, id);
  const exists = (t: string | undefined): t is string => !!t && t !== id && stages.some((s) => s.id === t && s.kind !== "terminal");
  const before = predecessors(stages, id)[0]?.id;
  const suggestion = exists(gone?.back) ? gone?.back : exists(before) ? before : undefined;
  return {
    items: [...(items[id] ?? [])],
    sendBacks: backs.map((s) => ({ id: s.id, label: s.label || s.id, kind: s.kind, required: s.kind === "gate" })),
    ...(suggestion && backs.some((s) => s.id !== suggestion) ? { suggestion } : {}),
    ...(gone && leads(gone) && gone.next ? { handsOnTo: gone.next } : {}),
  };
}

/**
 * The stage `id` taken out of where it is and put at `at`: what handed on
 * to it hands on to what it handed on to, the stage before the new place
 * hands on to it, and it hands on to the stage after. What sends work back
 * to it still does — a move is not a removal. Unchanged when `at` is one of
 * the stage's own connections.
 */
export function moveStageTo(stages: readonly StageDraft[], id: string, at: FlowSlot): StageDraft[] {
  const index = indexOfStage(stages, id);
  if (index < 0 || at.from === id || at.to === id) return [...stages];
  const out = structuredClone(stages) as StageDraft[];
  const stage = out[index];
  // A stage that hands on to nothing (a question stage) only changes its place in the list.
  if (!leads(stage)) {
    out.splice(index, 1);
    out.splice(listPlace(out, at), 0, stage);
    return out;
  }
  // Out of the flow: what led to it leads past it.
  for (const s of out) {
    if (s === stage || s.next !== id) continue;
    if (stage.next && stage.next !== s.id) s.next = stage.next;
    else delete s.next;
  }
  out.splice(index, 1);
  // Into the new place.
  const from = out[indexOfStage(out, at.from)];
  const next = at.to ?? (leads(from) ? from?.next : undefined) ?? "done";
  if (leads(from)) from.next = id;
  if (next !== id) stage.next = next;
  out.splice(listPlace(out, at), 0, stage);
  return out;
}

/** Where "move later" puts a stage: after the stage it hands on to. Undefined when it hands on to an end, or to nothing. */
export function laterSlot(stages: readonly StageDraft[], id: string): FlowSlot | undefined {
  const stage = stages[indexOfStage(stages, id)];
  if (!stage) return undefined;
  if (!leads(stage)) {
    const after = stages[indexOfStage(stages, id) + 1];
    return after ? { from: after.id, to: null } : undefined;
  }
  const after = stages[indexOfStage(stages, stage.next)];
  if (!after || !leads(after) || after.id === id) return undefined;
  return { from: after.id, to: after.next && after.next !== id ? after.next : null };
}

/** Where "move earlier" puts a stage: before the stage that hands on to it. Undefined for the stage nothing hands on to. */
export function earlierSlot(stages: readonly StageDraft[], id: string): FlowSlot | undefined {
  const index = indexOfStage(stages, id);
  const stage = stages[index];
  if (!stage) return undefined;
  if (!leads(stage)) {
    const before = stages[index - 1];
    return before ? { from: stages[index - 2]?.id ?? null, to: before.id } : undefined;
  }
  const before = predecessors(stages, id)[0];
  if (!before) return undefined;
  const first = predecessors(stages, before.id).find((s) => s.id !== id);
  return { from: first?.id ?? null, to: before.id };
}

/** The stage moved one step towards the start (-1) or the end (+1) of the flow; unchanged where there is no such step. */
export function shiftStage(stages: readonly StageDraft[], id: string, by: -1 | 1): StageDraft[] {
  const at = by < 0 ? earlierSlot(stages, id) : laterSlot(stages, id);
  if (!at) return [...stages];
  const stage = stages[indexOfStage(stages, id)];
  if (!leads(stage)) return moveStage(stages, indexOfStage(stages, id), by);
  return moveStageTo(stages, id, at);
}

/** A stage without the fields the form left empty (an agent set to "" stays: it means "no agent"). */
export function cleanStage(s: StageDraft): StageDraft {
  const out: StageDraft = { ...s };
  for (const k of Object.keys(out)) if (out[k] === undefined || (out[k] === "" && k !== "agent" && k !== "id" && k !== "label")) delete out[k];
  return out;
}

/** The list with stage `index` changed. */
export function patchStage(stages: readonly StageDraft[], index: number, patch: Partial<StageDraft>): StageDraft[] {
  return stages.map((s, i) => (i === index ? cleanStage({ ...s, ...patch }) : s));
}

/** The list with a connection of stage `id` pointed at another stage, or — `to` undefined — taken away. */
export function retarget(stages: readonly StageDraft[], id: string, field: "next" | "back", to: string | undefined): StageDraft[] {
  return patchStage(stages, indexOfStage(stages, id), { [field]: to });
}

/** Whether a connection can be taken away and leave a stage the server accepts: only a `back` that is optional (an agent stage's, a question stage's, a sign-off's). */
export function removable(stage: StageDraft | undefined, field: "next" | "back"): boolean {
  return !!stage && field === "back" && stage.kind !== "gate" && stage[field] !== undefined;
}

/**
 * The tracker status map after an edit of the stages: the entry of a stage
 * whose id changed follows it, and the entry of a stage that is gone goes
 * with it. A map that is not set (the one the stages give) stays unset.
 */
export function followStatusMap<T>(map: Readonly<Record<string, T>> | undefined, before: readonly StageDraft[], after: readonly StageDraft[]): Record<string, T> | undefined {
  if (!map) return undefined;
  const out: Record<string, T> = { ...map };
  const was = new Set(before.map((s) => s.id));
  const is = new Set(after.map((s) => s.id));
  if (before.length === after.length) {
    const changed = before.map((s, i) => [s.id, after[i].id] as const).filter(([a, b]) => a !== b);
    if (changed.length === 1) {
      const [from, to] = changed[0];
      if (from in out && !is.has(from)) {
        if (to && !(to in out)) out[to] = out[from];
        delete out[from];
      }
      return out;
    }
  }
  for (const id of was) if (!is.has(id) && id in out) delete out[id];
  return out;
}

// ---------------------------------------------------------------------------
// Undo and redo
// ---------------------------------------------------------------------------

/** The states an editing session went through: what undo and redo walk. */
export interface History<T> {
  past: T[];
  present: T;
  future: T[];
  /** What the last edit was an edit of: the next edit with the same tag continues it (a name being typed is one step, not one per letter). */
  tag?: string;
}

const HISTORY_LIMIT = 200;

export const historyOf = <T>(present: T): History<T> => ({ past: [], present, future: [] });

/** The history after an edit. An edit that changes nothing is not a step; one that continues the last (`tag`) replaces its result. */
export function record<T>(h: History<T>, next: T, tag?: string): History<T> {
  if (JSON.stringify(next) === JSON.stringify(h.present)) return h;
  if (tag !== undefined && tag === h.tag && h.past.length > 0) return { past: h.past, present: next, future: [], tag };
  return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: next, future: [], ...(tag !== undefined ? { tag } : {}) };
}

export const canUndo = <T>(h: History<T>): boolean => h.past.length > 0;
export const canRedo = <T>(h: History<T>): boolean => h.future.length > 0;

export function undo<T>(h: History<T>): History<T> {
  if (!h.past.length) return h;
  return { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] };
}

export function redo<T>(h: History<T>): History<T> {
  if (!h.future.length) return h;
  return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) };
}

// ---------------------------------------------------------------------------
// Problems, by the box or the connection they belong to
// ---------------------------------------------------------------------------

export interface Problem {
  severity: "error" | "warning";
  message: string;
  /** The stage it is about: its place in the list and its id. Absent for a problem of the workflow as a whole. */
  index?: number;
  stage?: string;
  /** The connection of that stage it is about. */
  edge?: "next" | "back";
}

const STAGE_PATH = /^workflow\.stages(?:\[(\d+)\]|\.(\d+))(?:\s*\([^)]*\))?(?:\.([A-Za-z]+))?/;

function problemOf(severity: Problem["severity"], path: string, message: string, stages: readonly StageDraft[]): Problem {
  const m = STAGE_PATH.exec(path);
  if (!m) return { severity, message };
  const index = Number(m[1] ?? m[2]);
  const text = m[3] ? `${m[3]}: ${message}` : message;
  const field = m[3] === "next" || m[3] === "back" ? m[3] : (/^(next|back)\b/.exec(message)?.[1] ?? /needs "(next|back)"/.exec(message)?.[1]);
  return { severity, message: text, index, ...(stages[index] ? { stage: stages[index].id } : {}), ...(field === "next" || field === "back" ? { edge: field } : {}) };
}

/**
 * The server's problems (and its warnings, which arrive as "path: text"
 * lines) sorted to what they are about: a stage — and, where the problem is
 * where the stage leads, that connection — or the workflow as a whole.
 * Only what is about the workflow is kept.
 */
export function problemsOf(errors: readonly FieldError[], warnings: readonly string[], stages: readonly StageDraft[]): Problem[] {
  const out: Problem[] = [];
  const seen = new Set<string>();
  const add = (p: Problem) => {
    const key = `${p.severity}|${p.index ?? ""}|${p.message}`;
    if (!seen.has(key)) (seen.add(key), out.push(p));
  };
  for (const e of errors) if (/^workflow(\.|$)/.test(e.path)) add(problemOf("error", e.path, e.message, stages));
  for (const w of warnings) {
    const m = /^(workflow\.stages(?:\[\d+\]|\.\d+)(?:\s*\([^)]*\))?(?:\.[A-Za-z]+)?):\s*(.*)$/s.exec(w);
    if (m) add(problemOf("warning", m[1], m[2], stages));
  }
  return out;
}

/** The problems of stage `index`. */
export const problemsAt = (problems: readonly Problem[], index: number): Problem[] => problems.filter((p) => p.index === index);

// ---------------------------------------------------------------------------
// The diagram
// ---------------------------------------------------------------------------

export interface DiagramNode {
  id: string;
  label: string;
  kind: "agent" | "idle" | "wait" | "end";
  /** One line under the label: the agent, what is waited for, why nothing happens. */
  detail: string;
  /** Work items pass this stage when its agent cannot run. */
  skipped: boolean;
  /** Where the stage leads when that is not the next one in the list. */
  next?: string;
  /** Where a "no" sends the work item. */
  back?: string;
}

const WAIT_TEXT: Record<"question" | "gate" | "signoff", string> = { question: "Waits for your answers", gate: "Waits for your approval", signoff: "Waits for your sign-off" };

/** The nodes of the diagram: the stages of the lifecycle in order, then where it ends. */
export function diagramNodes(lifecycle: Lifecycle, agentName: (id: string) => string = (id) => id): DiagramNode[] {
  const label = (id: string) => lifecycle.stages.find((s) => s.id === id)?.label ?? lifecycle.asides.find((s) => s.id === id)?.label ?? id;
  const nodes = lifecycle.stages.map((s, i): DiagramNode => {
    const following = lifecycle.stages[i + 1]?.id ?? "done";
    // Said only when the stage does not simply lead to the one drawn after it.
    const next = s.next && s.next !== following ? { next: `Then ${label(s.next)}` } : {};
    if (s.waits) {
      return { id: s.id, label: s.label, kind: "wait", detail: WAIT_TEXT[s.waits], skipped: false, ...next, ...(s.back ? { back: s.waits === "question" ? `Then back to ${label(s.back)}` : `A "no" goes back to ${label(s.back)}` } : {}) };
    }
    if (s.kind === "wait") return { id: s.id, label: s.label, kind: "wait", detail: s.until === "pr-merged" ? "Waits for the pull requests to be merged" : "Waits", skipped: false, ...next };
    const back = s.back ? { back: `Sends work back to ${label(s.back)}` } : {};
    const holds = s.until === "pr-merged" ? " · holds the item while its pull requests are open" : "";
    return s.agent
      ? { id: s.id, label: s.label, kind: "agent", detail: `${agentName(s.agent)}${holds}${s.skippable ? " · skipped when it cannot run" : ""}`, skipped: false, ...next, ...back }
      : { id: s.id, label: s.label, kind: "idle", detail: s.skippable ? "No agent: the stage is passed" : "No agent: work waits here until you move it", skipped: !!s.skippable, ...next, ...back };
  });
  if (nodes.length) nodes.push({ id: "done", label: label("done") === "done" ? "Done" : label("done"), kind: "end", detail: "Finished", skipped: false });
  return nodes;
}
