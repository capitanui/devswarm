/**
 * The workflow as the server describes it (GET /api/config `lifecycle`,
 * ui/server/workflow-view.ts): the lifecycle stages in order, the stages off
 * it, and the board's columns. The client has no stage list of its own — the
 * board, the stage badges, the stage rail, the hand-off timeline and the
 * workflow diagram are drawn from this, so a workflow edit shows in all of
 * them. Until the config has been read the workflow is empty.
 */
export type StageKind = "agent" | "gate" | "question" | "wait" | "terminal";

export interface LifecycleStage {
  id: string;
  label: string;
  kind: StageKind;
  agent?: string;
  waits?: "question" | "gate" | "signoff";
  /** What an external wait waits for; on an agent stage, "pr-merged" = it holds the item while its pull requests are open. */
  until?: string;
  /** Where the stage hands on to, or where an approval leads. */
  next?: string;
  artefact?: string;
  /** Where the work item goes back to: on a failure, a rejection, or once the questions are answered. */
  back?: string;
  /** The stage is passed when its agent cannot run or it has none. */
  skippable?: boolean;
}

export interface BoardColumn {
  id: string;
  title: string;
  stages: string[];
  /** The column of the work items whose stage the workflow does not have. */
  rest?: boolean;
}

export interface Lifecycle {
  /** Id of the built-in template the stages are, or "custom". */
  template: string;
  stages: LifecycleStage[];
  asides: Array<{ id: string; label: string }>;
  /** Every stage id the workflow has, the fixed ones included. */
  known: string[];
  /** Where a new work item starts. */
  entry: string;
  /** The stages where a work item waits on the person. */
  waiting: string[];
  /** The stages the person may mark a work item done from. */
  finishable: string[];
  board: BoardColumn[];
}

export const NO_LIFECYCLE: Lifecycle = { template: "custom", stages: [], asides: [], known: [], entry: "", waiting: [], finishable: [], board: [] };

const KINDS: readonly string[] = ["agent", "gate", "question", "wait", "terminal"];

/** What the server sent, kept only where it has the shape; anything else is the empty workflow. */
export function lifecycleFrom(raw: unknown): Lifecycle {
  if (!raw || typeof raw !== "object") return NO_LIFECYCLE;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter(str) : []);
  const stages = (Array.isArray(r.stages) ? r.stages : [])
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && str((s as { id?: unknown }).id))
    .map((s): LifecycleStage => {
      const waits = s.waits === "question" || s.waits === "gate" || s.waits === "signoff" ? (s.waits as LifecycleStage["waits"]) : undefined;
      // A description from before stages had a kind: what it waits for, or whether an agent works it, says which it is.
      const kind = (KINDS.includes(s.kind as string) ? s.kind : waits === "question" ? "question" : waits === "gate" ? "gate" : waits === "signoff" ? "wait" : "agent") as StageKind;
      return {
        id: s.id as string,
        label: str(s.label) ? s.label : (s.id as string),
        kind,
        ...(str(s.agent) ? { agent: s.agent } : {}),
        ...(waits ? { waits } : {}),
        ...(str(s.until) ? { until: s.until } : {}),
        ...(str(s.next) ? { next: s.next } : {}),
        ...(str(s.artefact) ? { artefact: s.artefact } : {}),
        ...(str(s.back) ? { back: s.back } : {}),
        ...(s.skippable === true ? { skippable: true } : {}),
      };
    });
  const asides = (Array.isArray(r.asides) ? r.asides : []).filter((s): s is { id: string; label?: unknown } => !!s && typeof s === "object" && str((s as { id?: unknown }).id)).map((s) => ({ id: s.id, label: str(s.label) ? s.label : s.id }));
  const board = (Array.isArray(r.board) ? r.board : [])
    .filter((c): c is { id: string; title?: unknown; stages?: unknown; rest?: unknown } => !!c && typeof c === "object" && str((c as { id?: unknown }).id))
    .map((c) => ({ id: c.id, title: str(c.title) ? c.title : c.id, stages: list(c.stages), ...(c.rest === true ? { rest: true } : {}) }));
  const known = list(r.known);
  const waiting = list(r.waiting);
  return {
    template: str(r.template) ? r.template : "custom",
    stages,
    asides,
    known: known.length ? known : [...stages.map((s) => s.id), ...asides.map((s) => s.id)],
    entry: str(r.entry) ? r.entry : (stages[0]?.id ?? ""),
    waiting: waiting.length ? waiting : [...stages.filter((s) => s.waits).map((s) => s.id), "blocked"],
    finishable: list(r.finishable),
    board,
  };
}

let current: Lifecycle = NO_LIFECYCLE;

/** The workflow in use: set when the config is read (appConfig.ts), read by the pure models. */
export function setLifecycle(next: Lifecycle): void {
  current = next;
}
export function lifecycleNow(): Lifecycle {
  return current;
}

/** The fixed stages every workflow has, for when the workflow has not been read yet. */
const FIXED = new Set(["done", "canceled", "failed", "blocked", "backlog", "candidate"]);

export function stageOf(l: Lifecycle, stage: string): LifecycleStage | undefined {
  return l.stages.find((s) => s.id === stage);
}

/** Whether the workflow has this stage. With no workflow read yet every stage counts as known: nothing is called lost before the server has said so. */
export function stageKnown(l: Lifecycle, stage: string): boolean {
  return l.known.length === 0 || l.known.includes(stage) || FIXED.has(stage);
}

/** How an id reads when nothing names it: "security_review" → "Security review". */
function plainLabel(id: string): string {
  const t = id.replace(/_/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** What a stage is called; its id when the workflow does not know it. */
export function stageLabelOf(l: Lifecycle, stage: string): string {
  return stageOf(l, stage)?.label ?? l.asides.find((s) => s.id === stage)?.label ?? stage;
}

/** The label for people: the workflow's, else the id made readable. */
export function stageText(l: Lifecycle, stage: string): string {
  const label = stageLabelOf(l, stage);
  return label !== stage ? label : plainLabel(stage);
}

/** Whether a work item in this stage waits on the person (a question, a gate, a sign-off, or blocked). */
export function waitsOnPerson(l: Lifecycle, stage: string): boolean {
  return stage === "blocked" || l.waiting.includes(stage) || !!stageOf(l, stage)?.waits;
}

export type StageTone = "done" | "bad" | "warn" | "muted" | "active" | "lost";

/** The colour a stage is shown in: from what kind of stage it is, never from its name. */
export function stageTone(l: Lifecycle, stage: string): StageTone {
  if (stage === "done") return "done";
  if (stage === "failed" || stage === "blocked") return "bad";
  if (stage === "canceled" || stage === "candidate" || stage === "backlog") return "muted";
  if (!stageKnown(l, stage)) return "lost";
  if (waitsOnPerson(l, stage)) return "warn";
  // A stage that only queues work for the agent of the next one: nothing has started yet.
  if (intakeNext(l, stage)) return "muted";
  return "active";
}

/** For a stage that only queues work for the next stage of the same agent: that next stage. */
export function intakeNext(l: Lifecycle, stage: string): string | undefined {
  const s = stageOf(l, stage);
  if (!s || s.kind !== "agent" || !s.agent || !s.next || s.next === s.id) return undefined;
  const next = stageOf(l, s.next);
  return next?.kind === "agent" && next.agent === s.agent ? next.id : undefined;
}

/** The stages a person can move a work item to by hand: those of the lifecycle, then blocked and backlog. */
export function moveTargets(l: Lifecycle): Array<{ id: string; label: string }> {
  return [...l.stages.map((s) => ({ id: s.id, label: s.label })), ...l.asides.filter((s) => s.id === "backlog" || s.id === "blocked").map((s) => ({ id: s.id, label: s.label }))];
}

/** The board column a stage is shown in; undefined for a stage that is not on the board. A stage the workflow does not have goes to the "rest" column. */
export function columnOf(columns: readonly BoardColumn[], stage: string, l: Lifecycle = current): string | undefined {
  const own = columns.find((c) => c.stages.includes(stage))?.id;
  if (own) return own;
  return stageKnown(l, stage) ? undefined : columns.find((c) => c.rest)?.id;
}
