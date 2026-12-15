/**
 * The lifecycle as data.
 *
 * Config `workflow.stages` is an ordered list of stage definitions; this
 * module gives it meaning: the built-in templates, the checks a definition
 * has to pass, the resolved form the engine reads (`resolveLifecycle`), and
 * which moves it allows (`checkMove`). Nothing else in the engine knows the
 * name of a stage that a definition lists.
 *
 * A stage has a kind:
 *
 *   agent     an agent works the item: it hands on to `next`, sends a failure
 *             or a bug report back to `back`, and may raise questions
 *   gate      a person approves (→ `next`) or rejects (→ `back`)
 *   question  the item waits for answers, then returns to `back` (or, with
 *             no `back`, to the stage that asked)
 *   wait      the item waits for something outside the swarm (`until`):
 *             its pull requests merged, or a person's sign-off; then `next`
 *   terminal  one of the fixed ends (below); listed only to rename it or to
 *             map it to a tracker status
 *
 * Six stages are fixed and always exist, whatever the definition says:
 * `done`, `canceled`, `failed`, `blocked` (the terminal stages), `backlog`
 * (parked by the person) and `candidate` (an unclaimed issue of the team
 * backlog). Every other stage id is free-form.
 *
 * Pure: Node built-ins only, no imports from the rest of the engine.
 */
import type { StatusTarget } from "./config.js";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const STAGE_KINDS = ["agent", "gate", "question", "wait", "terminal"] as const;
export type StageKind = (typeof STAGE_KINDS)[number];

/** What an external wait waits for. */
export const WAIT_CONDITIONS = ["pr-merged", "signoff"] as const;
export type WaitCondition = (typeof WAIT_CONDITIONS)[number];

/** What a stage does when its agent cannot run for lack of a capability (and its definition says skip), or when it has no agent. */
export const STAGE_MISSING_POLICIES = ["block", "skip"] as const;
export type StageMissingPolicy = (typeof STAGE_MISSING_POLICIES)[number];

/** The ends of the lifecycle. Their meaning is fixed. */
export const TERMINAL_STAGES = ["done", "canceled", "failed", "blocked"] as const;
export type TerminalStage = (typeof TERMINAL_STAGES)[number];

/** The stages every lifecycle has: the terminal ones, plus parked and unclaimed. */
export const SYSTEM_STAGES = [...TERMINAL_STAGES, "backlog", "candidate"] as const;
export type SystemStage = (typeof SYSTEM_STAGES)[number];

/** A stage id: free-form for the stages of a definition, one of SYSTEM_STAGES for the fixed ones. */
export type Stage = string;

export const STAGE_ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const STAGE_ID_EXPECT = 'a stage id: a lowercase letter, then lowercase letters, digits and "_" (at most 40 characters)';

const SYSTEM_LABELS: Record<SystemStage, string> = { done: "Done", canceled: "Canceled", failed: "Failed", blocked: "Blocked", backlog: "Backlog", candidate: "Candidate" };
/** Where the tracker issue goes on the fixed ends, unless the definition or `tracker.statusMap` says otherwise. */
const SYSTEM_STATUS: Partial<Record<SystemStage, StatusTarget>> = { done: "Done", canceled: "Canceled" };

export const isSystemStage = (id: string): id is SystemStage => (SYSTEM_STAGES as readonly string[]).includes(id);
export const isTerminalStage = (id: string): id is TerminalStage => (TERMINAL_STAGES as readonly string[]).includes(id);

// ---------------------------------------------------------------------------
// Definition
// ---------------------------------------------------------------------------

/** One stage of `workflow.stages`. Which fields apply depends on `kind`. */
export interface StageDefinition {
  id: string;
  /** What the stage is called on the board and everywhere else. */
  label: string;
  kind: StageKind;
  /** agent: id of the agent that works the stage. "" = none (the stage is skipped or waits, per `onMissing`). */
  agent?: string;
  /** agent: what the agent hands on to. gate: where an approval leads. wait: where the item goes once the wait is over. */
  next?: string;
  /** agent: where a failure or a bug report sends the item back to. gate, wait (sign-off): where a rejection leads. question: where the answers lead (unset = back to the stage that asked). */
  back?: string;
  /** agent: how many times the stage may send an item back before it is blocked for the person. Unset = no limit. */
  retries?: number;
  /** agent: a run that was cut off in this stage is resumed by the recovery sweeper. */
  recoverable?: boolean;
  /**
   * agent: the work of the stage is test rounds — `test-start` in it opens a round of the stage itself and
   * `test-finish` moves the item on the round's verdict (pass → `next`, fail → `back`). Unset = it is when the
   * stage's agent is the core testing agent; set it for a test stage worked by an agent of your own or a pack's.
   */
  testRounds?: boolean;
  /** agent: `skip` = when the agent's required capabilities are not connected and its definition says to skip, or when the stage has no agent, the item moves on to `next`. Default `block`: it waits, with the reason shown. */
  onMissing?: StageMissingPolicy;
  /** wait: what the stage waits for. agent: `pr-merged` marks the stage as the one that holds the item while its pull requests are open (the pull-request jobs watch it; its agent hands it on). */
  until?: WaitCondition;
  /** Where the tracker issue goes when an item enters the stage; `tracker.statusMap` overrides it. */
  status?: StatusTarget;
  /** What the stage hands to the next one, for the hand-off timeline ("analysis", "diff", …). */
  artefact?: string;
  /** agent: cost cap in USD of one run of this stage (before `runs.budgetsUsd`). */
  budgetUsd?: number;
}

export interface WorkflowDefinition {
  /** Id of the built-in template the stages are (whichever agents work them); "custom" (or unset) once the stages themselves were edited. */
  template?: string;
  stages: StageDefinition[];
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export interface WorkflowTemplate {
  id: string;
  title: string;
  description: string;
  stages: StageDefinition[];
}

const discovered = (next: string): StageDefinition => ({ id: "discovered", label: "Discovered", kind: "agent", agent: "feature-analyst", next, artefact: "issue" });
const analyzing = (next: string): StageDefinition => ({ id: "analyzing", label: "Analyzing", kind: "agent", agent: "feature-analyst", next, recoverable: true, status: "In Progress", artefact: "analysis" });
const awaitingAnswers: StageDefinition = { id: "awaiting_answers", label: "Awaiting answers", kind: "question", back: "analyzing", artefact: "answers" };
const awaitingApproval: StageDefinition = { id: "awaiting_approval", label: "Awaiting approval", kind: "gate", next: "implementing", back: "analyzing", artefact: "approved analysis" };
const implementing = (next: string): StageDefinition => ({ id: "implementing", label: "Implementing", kind: "agent", agent: "feature-implementer", next, recoverable: true, status: "In Progress", artefact: "diff" });
const review = (next: string): StageDefinition => ({ id: "review", label: "Code review", kind: "agent", agent: "code-reviewer", next, back: "implementing", onMissing: "skip", artefact: "review verdict" });
const inReview = (next: string): StageDefinition => ({ id: "in_review", label: "PR review", kind: "agent", agent: "pr-manager", next, back: "implementing", until: "pr-merged", status: "In Review", artefact: "merged change" });

/** The built-in lifecycles, smallest first. `full` is the lifecycle every installation had before the lifecycle became configurable. */
export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: "minimal",
    title: "Minimal",
    description: "Analyse, implement, open a pull request, done. No approval gate, no internal review, no test stages, no metrics check.",
    stages: [discovered("analyzing"), analyzing("implementing"), awaitingAnswers, implementing("in_review"), inReview("done")],
  },
  {
    id: "standard",
    title: "Standard",
    description: "Analysis with an approval gate, implementation, an internal code review, a pull request, done.",
    stages: [discovered("analyzing"), analyzing("awaiting_approval"), awaitingAnswers, awaitingApproval, implementing("review"), review("in_review"), inReview("done")],
  },
  {
    id: "full",
    title: "Full",
    description: "Standard, plus tests of the branch before the pull request, a test of the merged change with a sign-off by you, and a metrics check after release.",
    stages: [
      discovered("analyzing"),
      analyzing("awaiting_approval"),
      awaitingAnswers,
      awaitingApproval,
      implementing("review"),
      review("verifying"),
      { id: "verifying", label: "Testing branch", kind: "agent", agent: "testing-agent", next: "in_review", back: "implementing", onMissing: "skip", artefact: "test report" },
      inReview("testing"),
      { id: "testing", label: "Testing", kind: "agent", agent: "release-tester", next: "awaiting_test_signoff", back: "implementing", artefact: "test results" },
      { id: "awaiting_test_signoff", label: "Awaiting test sign-off", kind: "wait", until: "signoff", next: "analyzing_metrics", back: "implementing", artefact: "sign-off" },
      { id: "analyzing_metrics", label: "Analyzing metrics", kind: "agent", agent: "metrics-analyst", next: "done", onMissing: "skip", artefact: "metrics" },
    ],
  },
];

/** The template a new installation starts on. */
export const DEFAULT_TEMPLATE = "standard";
/** The template that is the lifecycle of before templates existed: what a migrated installation gets. */
export const LEGACY_TEMPLATE = "full";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function workflowTemplate(id: string): WorkflowTemplate | undefined {
  return WORKFLOW_TEMPLATES.find((t) => t.id === id);
}

/** The stages of a template, as the caller's own copy. Throws for an id no template has. */
export function templateStages(id: string): StageDefinition[] {
  const t = workflowTemplate(id);
  if (!t) throw new Error(`no workflow template '${id}' (known: ${WORKFLOW_TEMPLATES.map((x) => x.id).join(", ")})`);
  return clone(t.stages);
}

/** Every stage id a built-in template uses, for the lint that keeps them out of core prompts. */
export function templateStageIds(): string[] {
  return [...new Set(WORKFLOW_TEMPLATES.flatMap((t) => t.stages.map((s) => s.id)))];
}

/**
 * The id of the template whose lifecycle these stages are, else "custom".
 * A template is the shape of the lifecycle — the stages, their order, kinds
 * and targets. Which agent works a stage is the installation's own choice (as
 * it was before the lifecycle became configurable) and does not make the
 * lifecycle another one: the full template with a reviewer of one's own, or
 * with no agent on a check stage, is still "full".
 */
export function matchingTemplate(stages: unknown): string {
  const shape = (list: unknown): string =>
    JSON.stringify(
      Array.isArray(list)
        ? list.map((s) => {
            if (!isObject(s)) return s;
            const { agent: _agent, ...rest } = s;
            return rest;
          })
        : list,
    );
  const text = shape(stages);
  return WORKFLOW_TEMPLATES.find((t) => shape(t.stages) === text)?.id ?? "custom";
}

// ---------------------------------------------------------------------------
// Resolved lifecycle
// ---------------------------------------------------------------------------

/** A definition as the engine reads it: the listed stages in order, the fixed stages added, and look-ups. */
export interface Lifecycle {
  template?: string;
  /** The stages of the flow, in order: everything the definition lists except terminal entries. */
  stages: StageDefinition[];
  /** The fixed stages (with the label and status a terminal entry of the definition gave them). */
  system: StageDefinition[];
  /** Where a new work item starts: the first stage. */
  entry: string;
  /** The stage an agent moves an item to when it has blocking questions; undefined when the definition has no question stage. */
  question?: string;
  byId: ReadonlyMap<string, StageDefinition>;
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The lifecycle of a `workflow` value. Never throws: entries that are not
 * stages are left out (validation reports them), and a definition with no
 * usable stage at all yields a lifecycle whose entry is `blocked`, so an
 * item is never lost.
 */
export function resolveLifecycle(workflow: Partial<WorkflowDefinition> | undefined | null): Lifecycle {
  const listed = (Array.isArray(workflow?.stages) ? workflow!.stages : []).filter((s): s is StageDefinition => isObject(s) && typeof s.id === "string" && typeof s.kind === "string");
  const byId = new Map<string, StageDefinition>();
  const stages: StageDefinition[] = [];
  for (const s of listed) {
    if (s.kind === "terminal" || isSystemStage(s.id) || byId.has(s.id)) continue;
    const def = { ...s, label: typeof s.label === "string" && s.label ? s.label : s.id };
    stages.push(def);
    byId.set(def.id, def);
  }
  const system = SYSTEM_STAGES.map((id): StageDefinition => {
    const own = listed.find((s) => s.id === id && s.kind === "terminal");
    const status = own?.status ?? SYSTEM_STATUS[id];
    return { id, label: typeof own?.label === "string" && own.label ? own.label : SYSTEM_LABELS[id], kind: "terminal", ...(status !== undefined ? { status } : {}) };
  });
  for (const s of system) byId.set(s.id, s);
  return {
    ...(typeof workflow?.template === "string" ? { template: workflow.template } : {}),
    stages,
    system,
    entry: stages[0]?.id ?? "blocked",
    question: stages.find((s) => s.kind === "question")?.id,
    byId,
  };
}

/** A stage of the lifecycle; undefined for an id it does not have (a record left in a stage that was removed). */
export function stageOf(lc: Lifecycle, id: string | undefined | null): StageDefinition | undefined {
  return id ? lc.byId.get(id) : undefined;
}

export function hasStage(lc: Lifecycle, id: string | undefined | null): boolean {
  return !!id && lc.byId.has(id);
}

/** What a stage is called; its id when the lifecycle does not have it. */
export function stageLabel(lc: Lifecycle, id: string): string {
  return lc.byId.get(id)?.label ?? id;
}

/** The agent that works a stage: set only for an agent stage that names one. */
export function stageAgent(lc: Lifecycle, id: string): string | undefined {
  const s = lc.byId.get(id);
  return s?.kind === "agent" && s.agent ? s.agent : undefined;
}

/** stage → agent, for every agent stage that names one. */
export function stageAgentMap(lc: Lifecycle): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of lc.stages) if (s.kind === "agent" && s.agent) out[s.id] = s.agent;
  return out;
}

/** The stages an agent is given, in order. */
export function stagesOfAgent(lc: Lifecycle, agent: string): StageDefinition[] {
  return lc.stages.filter((s) => s.kind === "agent" && s.agent === agent);
}

/**
 * The stage an agent does its work in: the first one it is given that does
 * not merely hand on to another stage of its own (in the built-in templates
 * the analyst is given `discovered`, which only queues work for `analyzing`).
 */
export function workStageOf(lc: Lifecycle, agent: string): StageDefinition | undefined {
  const own = stagesOfAgent(lc, agent);
  return own.find((s) => !own.some((o) => o.id === s.next && o.id !== s.id)) ?? own[0];
}

/** Whether a stage only queues work for the next stage of the same agent: entering work there moves the item on at once. */
export function isIntakeStage(lc: Lifecycle, id: string): boolean {
  const s = lc.byId.get(id);
  if (!s || s.kind !== "agent" || !s.agent || !s.next || s.next === s.id) return false;
  const next = lc.byId.get(s.next);
  return next?.kind === "agent" && next.agent === s.agent;
}

/** A wait for a person's sign-off (decided like a gate: approve → `next`, reject → `back`). */
export const isSignoff = (s: StageDefinition | undefined): boolean => s?.kind === "wait" && s.until === "signoff";
/** A stage a person decides with approve / reject: a gate, or a wait for a sign-off. */
export const isDecision = (s: StageDefinition | undefined): boolean => s?.kind === "gate" || isSignoff(s);

/** Whether an item in this stage waits on the person: a gate, a question, a sign-off, or `blocked`. */
export function needsPerson(lc: Lifecycle, id: string): boolean {
  if (id === "blocked") return true;
  const s = lc.byId.get(id);
  return !!s && (s.kind === "gate" || s.kind === "question" || isSignoff(s));
}

/** The stages where an item waits on the person, in order, `blocked` last. */
export function waitingStages(lc: Lifecycle): string[] {
  return [...lc.stages.filter((s) => needsPerson(lc, s.id)).map((s) => s.id), "blocked"];
}

/** The core agent that tests: a stage it works runs test rounds unless the stage says otherwise. */
export const DEFAULT_TEST_AGENT = "testing-agent";

/** Whether the work of a stage is test rounds (`testRounds`; unset = its agent is the core testing agent). */
export function runsTestRounds(s: StageDefinition | undefined): boolean {
  return !!s && s.kind === "agent" && !!s.agent && (s.testRounds ?? s.agent === DEFAULT_TEST_AGENT);
}

/** The stages whose work is test rounds, in order. */
export function testRoundStages(lc: Lifecycle): StageDefinition[] {
  return lc.stages.filter(runsTestRounds);
}

/** Stages whose interrupted run is resumed. */
export function recoverableStages(lc: Lifecycle): string[] {
  return lc.stages.filter((s) => s.kind === "agent" && s.recoverable === true).map((s) => s.id);
}

/** The stages that hold an item while its pull requests are open. */
export function pullRequestStages(lc: Lifecycle): StageDefinition[] {
  return lc.stages.filter((s) => s.until === "pr-merged");
}

/**
 * The stages the person may mark an item done from: the first stage that
 * holds it for its pull requests and every stage after it — the change is
 * out for review or merged there — plus `blocked`.
 */
export function finishableStages(lc: Lifecycle): string[] {
  const from = lc.stages.findIndex((s) => s.until === "pr-merged");
  return [...(from < 0 ? [] : lc.stages.slice(from).map((s) => s.id)), "blocked"];
}

/** Where an item goes when its stage is skipped; undefined for a stage that cannot be skipped. */
export function skipTarget(lc: Lifecycle, id: string): string | undefined {
  const s = lc.byId.get(id);
  return s?.kind === "agent" && s.onMissing === "skip" && s.next && lc.byId.has(s.next) ? s.next : undefined;
}

/** stage → tracker target as the definition gives it (the fixed ends included). `tracker.statusMap`, when set, is used instead. */
export function definedStatusMap(lc: Lifecycle): Record<string, StatusTarget> {
  const out: Record<string, StatusTarget> = {};
  for (const s of [...lc.stages, ...lc.system]) if (s.status !== undefined && s.status !== "") out[s.id] = s.status;
  return out;
}

/** Whether every pull request of a work item is merged (and it has at least one). */
export function pullRequestsMerged(work: ReadonlyArray<{ prUrl?: string; prStatus?: string }> | undefined): boolean {
  const prs = (work ?? []).filter((w) => w.prUrl);
  return prs.length > 0 && prs.every((w) => w.prStatus === "merged");
}

/** Where the answers to a question stage lead: its `back`, else the stage the item was in when the questions were raised. */
export function questionReturn(lc: Lifecycle, stage: string, history: ReadonlyArray<{ from: string | null; to: string }>): string {
  const s = lc.byId.get(stage);
  if (s?.back && lc.byId.has(s.back)) return s.back;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h.to === stage && h.from && h.from !== stage && lc.byId.has(h.from) && !isSystemStage(h.from)) return h.from;
  }
  return lc.entry;
}

// ---------------------------------------------------------------------------
// Moves
// ---------------------------------------------------------------------------

export interface MoveRequest {
  from: string;
  to: string;
  /** Who asks: an agent id, or anything else (a job, "ui", "engine"). */
  by: string;
  /** A person's override: any stage of the lifecycle may be the target. An agent that works a stage never has it. */
  force?: boolean;
  /** Stage changes so far, oldest first; read for the retry limit. */
  history?: ReadonlyArray<{ from: string | null; to: string }>;
}

export type MoveVerdict =
  | { ok: true; to: string; note?: string }
  | { ok: false; message: string };

const quote = (ids: string[]): string => ids.map((i) => `'${i}'`).join(", ");

/** The stages the definition lets an item go to from `from`, without a person's override. */
export function allowedTargets(lc: Lifecycle, from: string): string[] {
  const s = lc.byId.get(from);
  const out = new Set<string>();
  const add = (id: string | undefined) => void (id && lc.byId.has(id) && id !== from && out.add(id));
  if (!s) return [];
  switch (s.kind) {
    case "agent":
      add(s.next);
      add(s.back);
      for (const q of lc.stages) if (q.kind === "question") add(q.id);
      add("blocked");
      add("failed");
      break;
    case "gate":
      add(s.next);
      add(s.back);
      add("blocked");
      break;
    case "wait":
      add(s.next);
      add(s.back);
      add("blocked");
      break;
    case "question":
      if (s.back) add(s.back);
      else for (const a of lc.stages) if (a.kind === "agent") add(a.id);
      add("blocked");
      break;
    case "terminal":
      break;
  }
  return [...out];
}

/**
 * Whether a move is one the definition allows, and for whom.
 *
 *  - The target has to be a stage of the lifecycle.
 *  - An agent that works some stage may only move an item out of a stage it
 *    works itself, and never with the override.
 *  - Without the override the target has to be one the current stage leads
 *    to (`allowedTargets`); staying in the same stage is always fine.
 *  - A stage with a retry limit that has sent the item back that often
 *    already sends it to `blocked` instead (the verdict says so).
 */
export function checkMove(lc: Lifecycle, req: MoveRequest): MoveVerdict {
  const target = lc.byId.get(req.to);
  if (!target) {
    return { ok: false, message: `'${req.to}' is not a stage of the current workflow (stages: ${[...lc.stages, ...lc.system].map((s) => s.id).join(", ")})` };
  }
  if (req.to === req.from) return { ok: true, to: req.to };
  const from = lc.byId.get(req.from);
  const owned = stagesOfAgent(lc, req.by);
  if (owned.length) {
    if (req.force) return { ok: false, message: `${req.by} works a stage of the workflow and cannot override it: only a person can move an item to any stage` };
    if (!owned.some((s) => s.id === req.from)) {
      const owner = from?.kind === "agent" && from.agent ? `${from.agent} works it` : from ? `it is ${from.kind === "terminal" ? "a fixed stage" : `a ${from.kind} stage`}, which no agent works` : "it is not a stage of the current workflow";
      return { ok: false, message: `${req.by} may not move an item out of '${req.from}': ${owner} (${req.by} works ${quote(owned.map((s) => s.id))})` };
    }
  }
  if (req.force) return { ok: true, to: req.to };
  if (!from) {
    return { ok: false, message: `'${req.from}' is not a stage of the current workflow, so the workflow does not say where an item in it goes — a person can move it to a stage that exists (Work → the item → Move, or set-stage with --force)` };
  }
  const allowed = allowedTargets(lc, req.from);
  if (!allowed.includes(req.to)) {
    return {
      ok: false,
      message: `the workflow does not allow '${req.from}' → '${req.to}': from '${req.from}' (${from.kind}) an item can go to ${allowed.length ? quote(allowed) : "no other stage"}${from.kind === "terminal" ? " — retry, resume or a person's move (set-stage --force) brings it back" : " — or a person moves it with set-stage --force"}`,
    };
  }
  if (from.kind === "agent" && from.retries !== undefined && from.back === req.to && req.to !== from.next) {
    const sent = (req.history ?? []).filter((h) => h.from === req.from && h.to === req.to).length;
    if (sent >= from.retries) {
      return { ok: true, to: "blocked", note: `'${req.from}' sent it back to '${req.to}' ${sent} time${sent === 1 ? "" : "s"} already (limit ${from.retries}); needs you` };
    }
  }
  return { ok: true, to: req.to };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface WorkflowCheckOptions {
  /** Whether an agent id has a definition. Left out = agents are not checked. */
  agentExists?: (id: string) => boolean;
  /** Path the problems are reported under (default "workflow"). */
  at?: string;
}

const KIND_FIELDS: Record<StageKind, string[]> = {
  agent: ["agent", "next", "back", "retries", "recoverable", "testRounds", "onMissing", "until", "budgetUsd"],
  gate: ["next", "back"],
  question: ["back"],
  wait: ["until", "next", "back"],
  terminal: [],
};
const COMMON_FIELDS = ["id", "label", "kind", "status", "artefact"];
const ALL_FIELDS = [...new Set([...COMMON_FIELDS, ...Object.values(KIND_FIELDS).flat()])];

/**
 * Everything that is wrong with a workflow definition, one line each, saying
 * where and what. Empty for a definition the engine can run. Shape problems
 * of single fields (a label that is not text) are the config schema's; this
 * checks what the definition means: ids, references, reachability, the way
 * to `done`, cycles nobody works, and — when the caller can tell — agents.
 */
export function workflowProblems(workflow: unknown, opts: WorkflowCheckOptions = {}): string[] {
  const at = opts.at ?? "workflow";
  const problems: string[] = [];
  if (!isObject(workflow)) return [`${at}: expected an object with "stages"`];
  if (workflow.template !== undefined && typeof workflow.template !== "string") problems.push(`${at}.template: expected the id of a template (${WORKFLOW_TEMPLATES.map((t) => t.id).join(", ")}) or "custom"`);
  else if (typeof workflow.template === "string" && workflow.template !== "custom" && !workflowTemplate(workflow.template)) {
    problems.push(`${at}.template: there is no template '${workflow.template}' (known: ${WORKFLOW_TEMPLATES.map((t) => t.id).join(", ")}, or "custom")`);
  }
  const raw = workflow.stages;
  if (!Array.isArray(raw)) return [...problems, `${at}.stages: expected a list of stages, in the order of the lifecycle`];
  const here = (i: number): string => `${at}.stages[${i}]${isObject(raw[i]) && typeof raw[i].id === "string" && raw[i].id ? ` (${raw[i].id})` : ""}`;

  // Each entry on its own.
  const seen = new Map<string, number>();
  const usable: Array<{ s: StageDefinition; i: number }> = [];
  raw.forEach((s, i) => {
    if (!isObject(s)) return void problems.push(`${here(i)}: expected a stage (an object with id, label and kind)`);
    let ok = true;
    const bad = (msg: string) => {
      problems.push(`${here(i)}: ${msg}`);
      ok = false;
    };
    if (typeof s.id !== "string" || !STAGE_ID_RE.test(s.id)) bad(`id ${JSON.stringify(s.id)} is not ${STAGE_ID_EXPECT}`);
    else if (seen.has(s.id)) bad(`the id '${s.id}' is used twice (also by stages[${seen.get(s.id)}]) — every stage needs its own id`);
    else seen.set(s.id, i);
    if (!(STAGE_KINDS as readonly string[]).includes(s.kind)) bad(`kind ${JSON.stringify(s.kind)} is not one of ${STAGE_KINDS.join(", ")}`);
    if (!ok) return;
    const kind = s.kind as StageKind;
    if (kind === "terminal" && !isTerminalStage(s.id)) bad(`a terminal stage is one of the fixed ends (${TERMINAL_STAGES.join(", ")}); '${s.id}' is not — give it another kind`);
    if (kind !== "terminal" && isSystemStage(s.id)) bad(`'${s.id}' is a fixed stage of every workflow${isTerminalStage(s.id) ? ' (list it with kind "terminal" to rename it or map it to a tracker status)' : ""} — choose another id`);
    for (const k of Object.keys(s)) {
      if (s[k] === undefined) continue;
      if (!ALL_FIELDS.includes(k)) continue; // an unknown key is the schema's warning
      if (!COMMON_FIELDS.includes(k) && !KIND_FIELDS[kind].includes(k)) bad(`"${k}" does not apply to a ${kind} stage (it takes: ${KIND_FIELDS[kind].join(", ") || "label and status only"})`);
    }
    if (kind === "agent") {
      if (typeof s.agent !== "string") bad('an agent stage needs "agent": the id of the agent that works it ("" = none)');
      if (typeof s.next !== "string" || !s.next) bad('an agent stage needs "next": the stage its agent hands on to');
      if (s.until !== undefined && s.until !== "pr-merged") bad(`on an agent stage "until" can only be "pr-merged" (the stage holds the item while its pull requests are open)`);
    }
    if (kind === "gate") {
      if (typeof s.next !== "string" || !s.next) bad('a gate needs "next": where an approval leads');
      if (typeof s.back !== "string" || !s.back) bad('a gate needs "back": where a rejection leads');
    }
    if (kind === "wait") {
      if (!(WAIT_CONDITIONS as readonly string[]).includes(s.until)) bad(`a wait needs "until": what it waits for (${WAIT_CONDITIONS.join(", ")})`);
      if (typeof s.next !== "string" || !s.next) bad('a wait needs "next": where the item goes once the wait is over');
      if (s.until === "pr-merged" && s.back !== undefined) bad('"back" does not apply to a wait for merged pull requests (nobody rejects there)');
    }
    if (ok) usable.push({ s: s as StageDefinition, i });
  });

  const flow = usable.filter(({ s }) => s.kind !== "terminal");
  if (!flow.length) {
    if (!problems.length || raw.length === 0) problems.push(`${at}.stages: the workflow has no stage — it needs at least one that an agent works`);
    return problems;
  }
  // Agents.
  if (opts.agentExists) {
    for (const { s, i } of flow) {
      if (s.kind === "agent" && s.agent && !opts.agentExists(s.agent)) {
        problems.push(`${here(i)}: there is no agent '${s.agent}' — it needs a definition (agents/${s.agent}.md, or agents/${s.agent}.md of an enabled pack)`);
      }
    }
  }
  // A stage that is wrong in itself is not part of the flow yet: what the flow as a whole would say (a reference to
  // it, what can be reached without it) would only repeat the one mistake in other words.
  if (usable.length !== raw.length) return problems;

  const ids = new Set<string>([...flow.map(({ s }) => s.id), ...TERMINAL_STAGES]);
  const known = (id: string): boolean => ids.has(id);
  const guess = (id: string): string => {
    const near = [...ids].find((k) => k.startsWith(id.slice(0, 4)) || id.startsWith(k.slice(0, 4)));
    return near ? ` (did you mean '${near}'?)` : "";
  };

  // References.
  let refsOk = true;
  for (const { s, i } of flow) {
    for (const field of ["next", "back"] as const) {
      const to = s[field];
      if (typeof to !== "string" || !to) continue;
      if (to === s.id) {
        problems.push(`${here(i)}: ${field} points at the stage itself`);
        refsOk = false;
      } else if (!known(to)) {
        problems.push(`${here(i)}: ${field} '${to}' is not a stage of this workflow${to === "backlog" || to === "candidate" ? " that an item can be handed to" : guess(to)}`);
        refsOk = false;
      }
    }
  }

  // The first stage.
  const first = flow[0];
  if (first.s.kind === "question") problems.push(`${here(first.i)}: the first stage is where work enters, and a question stage only holds work that an agent sent there — start with a stage an agent works, a gate or a wait`);

  if (!refsOk) return problems; // the graph checks below need every reference to resolve

  // The graph: where an item in a stage can go.
  const hasAgentStage = flow.some(({ s }) => s.kind === "agent");
  const questionIds = flow.filter(({ s }) => s.kind === "question").map(({ s }) => s.id);
  // A question stage without "back" returns the item to the stage that asked. From the first stage that adds nothing
  // (whoever asked was reached already), so it is left out there: else every agent stage would count as reachable.
  const edges = (s: StageDefinition, answersGoAnywhere: boolean): string[] => {
    const out: string[] = [];
    if (s.next) out.push(s.next);
    if (s.back) out.push(s.back);
    if (s.kind === "agent") out.push(...questionIds);
    if (s.kind === "question" && !s.back && answersGoAnywhere) out.push(...flow.filter(({ s: a }) => a.kind === "agent").map(({ s: a }) => a.id));
    return out;
  };
  const defOf = new Map(flow.map(({ s }) => [s.id, s]));
  const reach = (start: string, answersGoAnywhere = true): Set<string> => {
    const seenIds = new Set<string>([start]);
    const queue = [start];
    while (queue.length) {
      const s = defOf.get(queue.shift()!);
      if (!s) continue;
      for (const to of edges(s, answersGoAnywhere)) if (!seenIds.has(to)) (seenIds.add(to), queue.push(to));
    }
    return seenIds;
  };

  // Unreachable stages.
  const fromEntry = reach(first.s.id, false);
  for (const { s, i } of flow) {
    if (fromEntry.has(s.id)) continue;
    problems.push(
      s.kind === "question" && !hasAgentStage
        ? `${here(i)}: cannot be reached — only an agent raises questions, and the workflow has no agent stage`
        : `${here(i)}: cannot be reached from the first stage ('${first.s.id}') — no stage hands on to it or sends work back to it`,
    );
  }

  // The way to done.
  if (!fromEntry.has("done")) {
    problems.push(`${at}.stages: no path leads from the first stage ('${first.s.id}') to 'done' — the last stage of the flow has to hand on to 'done'`);
  } else {
    for (const { s, i } of flow) {
      if (fromEntry.has(s.id) && !reach(s.id).has("done")) problems.push(`${here(i)}: an item that gets here can never reach 'done' — no path leads from this stage to it`);
    }
  }

  // Cycles that nothing works: stages an item passes through on its own.
  const passive = (s: StageDefinition): boolean => (s.kind === "wait" && s.until === "pr-merged") || (s.kind === "agent" && s.agent === "" && s.onMissing === "skip");
  const reported = new Set<string>();
  for (const { s } of flow) {
    if (!passive(s) || reported.has(s.id)) continue;
    const path = [s.id];
    let cur = defOf.get(s.next ?? "");
    while (cur && passive(cur) && !path.includes(cur.id)) {
      path.push(cur.id);
      cur = defOf.get(cur.next ?? "");
    }
    if (cur && cur.id === s.id) {
      for (const id of path) reported.add(id);
      problems.push(`${at}.stages: ${[...path, s.id].map((id) => `'${id}'`).join(" → ")} is a cycle with no agent and no person in it — an item would go round for ever; give one of these stages an agent, or put a gate in the cycle`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

/**
 * A definition without one of its stages: whatever handed on to it now hands
 * on to what it handed on to, and whatever sent work back to it no longer
 * does. The caller validates the result.
 */
export function withoutStage(stages: StageDefinition[], id: string): StageDefinition[] {
  const gone = stages.find((s) => s.id === id);
  if (!gone) return stages;
  return stages
    .filter((s) => s.id !== id)
    .map((s) => {
      const out = { ...s };
      if (out.next === id) {
        if (gone.next && gone.next !== s.id) out.next = gone.next;
        else delete out.next;
      }
      if (out.back === id) delete out.back;
      return out;
    });
}
