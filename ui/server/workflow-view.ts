/**
 * The workflow as the UI draws it, worked out from the config: the lifecycle
 * stages in order — what each is called, its kind, which agent works it,
 * whether it waits on the person, where it leads and what it hands to the
 * next — the fixed stages that are off the lifecycle (parked, blocked,
 * failed, closed), and the columns of the board.
 *
 * The client holds none of this: it reads it from GET /api/config
 * (`lifecycle`), so an edit of the workflow — a stage added, removed, given
 * another agent or another label — changes the board's columns, the stage
 * labels, the stage rail and the hand-off timeline without a client change.
 *
 * The board: what needs the person first, then one column per stage an
 * agent works or that waits for something outside the swarm, in lifecycle
 * order; stages no agent works share one column (shown only when there are
 * any), then done, parked and failed. A last column takes every work item
 * whose stage the workflow does not have (shown only when there are any), so
 * a record left behind by a workflow edit is never off the board.
 */
import { lifecycleOfConfig, type SwarmConfig } from "../../engine/config.ts";
import { finishableStages, isSignoff, needsPerson, recoverableStages, stageLabel, waitingStages, type StageKind } from "../../engine/lifecycle.ts";

export interface LifecycleStage {
  id: string;
  label: string;
  kind: StageKind;
  /** The agent that works the stage; absent when no agent does. */
  agent?: string;
  /** The stage waits on the person: for an answer, an approval, a sign-off. */
  waits?: "question" | "gate" | "signoff";
  /** What an external wait waits for; on an agent stage, "pr-merged" = it holds the item while its pull requests are open. */
  until?: string;
  /** Where the stage hands on to (an agent stage, a wait) or where an approval leads (a gate). */
  next?: string;
  /** What the stage hands to the next one. */
  artefact?: string;
  /** Where the work item goes back to: on a failure (an agent stage), a rejection (a gate, a sign-off), or once the questions are answered. */
  back?: string;
  /** The stage is passed when its agent cannot run or it has none. */
  skippable?: boolean;
}

export interface BoardColumn {
  id: string;
  title: string;
  stages: string[];
  /** The column of the work items whose stage is in no other column and not a stage of the workflow. */
  rest?: true;
}

export interface Lifecycle {
  /** Id of the built-in template the stages are, or "custom". */
  template: string;
  /** The lifecycle, in order. A move to an earlier one is a bounce back. */
  stages: LifecycleStage[];
  /** The fixed stages off the lifecycle: parked, blocked, failed, closed. */
  asides: Array<{ id: string; label: string }>;
  /** Every stage id the workflow has (the fixed ones included): a work item in any other stage is "not in the workflow". */
  known: string[];
  /** Where a new work item starts. */
  entry: string;
  /** The stages where a work item waits on the person. */
  waiting: string[];
  /** The stages the person may mark a work item done from. */
  finishable: string[];
  /** The stages whose interrupted run is resumed. */
  recoverable: string[];
  board: BoardColumn[];
}

const ASIDES = ["backlog", "blocked", "failed", "canceled"] as const;
/** The id of the column for work items in a stage the workflow does not have. */
export const REST_COLUMN = "not_in_workflow";

export function lifecycleOf(cfg: Pick<SwarmConfig, "workflow">): Lifecycle {
  const lc = lifecycleOfConfig(cfg);
  const stages: LifecycleStage[] = lc.stages.map((s) => ({
    id: s.id,
    label: s.label,
    kind: s.kind,
    ...(s.kind === "agent" && s.agent ? { agent: s.agent } : {}),
    ...(s.kind === "question" ? { waits: "question" as const } : s.kind === "gate" ? { waits: "gate" as const } : isSignoff(s) ? { waits: "signoff" as const } : {}),
    ...(s.until ? { until: s.until } : {}),
    ...(s.next ? { next: s.next } : {}),
    ...(s.artefact ? { artefact: s.artefact } : {}),
    ...(s.back ? { back: s.back } : {}),
    ...(s.kind === "agent" && s.onMissing === "skip" ? { skippable: true as const } : {}),
  }));

  // A column of its own: a stage an agent works, and a wait for something outside the swarm. What waits on the person is in "Needs you".
  const flowing = lc.stages.filter((s) => !needsPerson(lc, s.id));
  const worked = flowing.filter((s) => s.kind !== "agent" || s.agent);
  const unworked = flowing.filter((s) => s.kind === "agent" && !s.agent);
  const board: BoardColumn[] = [
    { id: "needs_you", title: "Needs you", stages: waitingStages(lc) },
    ...worked.map((s) => ({ id: s.id, title: s.label, stages: [s.id] })),
    ...(unworked.length ? [{ id: "no_agent", title: "No agent", stages: unworked.map((s) => s.id) }] : []),
    { id: "done", title: stageLabel(lc, "done"), stages: ["done", "canceled"] },
    { id: "backlog", title: stageLabel(lc, "backlog"), stages: ["backlog"] },
    { id: "failed", title: stageLabel(lc, "failed"), stages: ["failed"] },
    { id: REST_COLUMN, title: "Not in this workflow", stages: [], rest: true },
  ];
  return {
    template: lc.template ?? "custom",
    stages,
    asides: [...ASIDES.map((id) => ({ id: id as string, label: stageLabel(lc, id) })), { id: "done", label: stageLabel(lc, "done") }, { id: "candidate", label: stageLabel(lc, "candidate") }],
    known: [...lc.stages.map((s) => s.id), ...lc.system.map((s) => s.id)],
    entry: lc.entry,
    waiting: waitingStages(lc),
    finishable: finishableStages(lc),
    recoverable: recoverableStages(lc),
    board,
  };
}
