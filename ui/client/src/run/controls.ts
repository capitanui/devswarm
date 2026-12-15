/**
 * What can be done to a run from its page: stop it, resume it, retry it.
 * Each goes through an endpoint the server already has, with that
 * endpoint's own guards; this decides only what is offered. Pure.
 *
 *   stop     POST /api/runs/:id/stop                 a run that is going
 *   resume   POST /api/features/:key/recover         an interrupted lifecycle step, where the run's harness can continue a session
 *   retry    POST /api/intents {kind: "retry"}       a work item that failed or is blocked: its step is run again
 *
 * A control the harness cannot support is not offered at all (resume without
 * session resume). Neither harness can take a message into a run that is
 * going, so there is no steering box.
 */
export interface ControlRun {
  id: string;
  status?: string;
  kind?: string;
  harness?: string;
  target?: { type: string; key?: string };
  /** Stopped by the engine at its cost cap or wall-clock limit: not resumed by itself. */
  limitStop?: string;
  supersededBy?: string;
}

export interface ControlInput {
  run?: ControlRun;
  /** The run is going (its trace has not ended). */
  live: boolean;
  /** The work item the run belongs to, when it is one and it is loaded. */
  feature?: { key: string; stage: string } | null;
  /** The capability flags of the run's harness (GET /api/harnesses); undefined while not known. */
  capabilities?: Record<string, boolean>;
  /** Something is already running on the work item. */
  busy?: boolean;
}

export type ControlId = "stop" | "resume" | "retry";

export interface Control {
  id: ControlId;
  label: string;
  enabled: boolean;
  /** What it does, or why it cannot be used now. */
  title: string;
  danger?: boolean;
}

const INTERRUPTED: ReadonlySet<string> = new Set(["interrupted", "orphaned"]);
const ENDED_SHORT: ReadonlySet<string> = new Set(["failed", "stopped", "interrupted", "orphaned"]);

export function runControls({ run, live, feature, capabilities, busy }: ControlInput): Control[] {
  const out: Control[] = [];
  if (live && (!run || run.status === undefined || run.status === "running")) {
    out.push({ id: "stop", label: "Stop", enabled: true, title: "Stop the run now. The agent is ended mid-run; half-done work stays as it is.", danger: true });
    return out;
  }
  if (!run || !run.status) return out;
  const key = run.target?.type === "feature" ? run.target.key : undefined;
  if (key && run.kind === "step" && INTERRUPTED.has(run.status) && capabilities?.resume === true) {
    const why = run.supersededBy ? `Another run (${run.supersededBy}) took this step over.` : busy ? "A run is already working on this work item." : feature && feature.stage !== undefined && ["done", "canceled", "failed", "blocked", "backlog"].includes(feature.stage) ? `The work item is in ${feature.stage}: there is no interrupted step to resume.` : "";
    out.push({ id: "resume", label: "Resume", enabled: !why, title: why || "Continue the interrupted step from where its session stopped." });
  }
  if (key && ENDED_SHORT.has(run.status) && feature && (feature.stage === "failed" || feature.stage === "blocked")) {
    out.push({ id: "retry", label: "Retry", enabled: !busy, title: busy ? "A run is already working on this work item." : "Go back to the step the work item was on, and run it again." });
  }
  return out;
}
