/**
 * Recovery helpers shared by the engine CLI (lease / checkpoint / release /
 * next) and the UI server's recovery sweeper.
 *
 * The model: a working analyst/implementer holds a Lease on its feature tied
 * to the headless run that carries it (SWARM_RUN_ID). If that run is gone
 * while the feature is still in the lease's stage, the step was interrupted
 * and is owed a resume. Pure local state — no network.
 */
import fs from "node:fs";
import path from "node:path";

import { recoverableStages, type Lifecycle } from "./lifecycle.js";
import {
  SWARM_DIR,
  lifecycle,
  nowIso,
  type Checkpoint,
  type Feature,
  type RecoveryConfig,
  type Stage,
  type SwarmConfig,
} from "./state.js";

/** Stages whose agent run can be resumed after an interruption: the agent stages the workflow marks `recoverable`. */
export function recoverableStagesNow(lc: Lifecycle = lifecycle()): Stage[] {
  return recoverableStages(lc);
}

/** Whether a run cut off in `stage` is resumed. */
export function isRecoverable(stage: Stage, lc: Lifecycle = lifecycle()): boolean {
  return recoverableStages(lc).includes(stage);
}

/** A lease with no run id (interactive session) counts as live this long after its last heartbeat. */
export const UNTRACKED_LEASE_TTL_MS = 45 * 60 * 1000;

const MAX_CHECKPOINTS = 60;

/**
 * The recovery settings in effect. Whether an interrupted run is resumed without a person is not one of them: that
 * is the automation rule `recovery` (config `automation.rules`), carried out by the automation runtime like any
 * other rule — its switch, its trigger, the pauses, its guards, dry run and "ask first" (ui/server/recovery.ts).
 */
export type ResolvedRecovery = Required<RecoveryConfig>;

export function recoveryConfig(cfg: SwarmConfig | null): ResolvedRecovery {
  const r = cfg?.recovery ?? {};
  return {
    maxAttempts: r.maxAttempts ?? 3,
    backoffMinutes: r.backoffMinutes?.length ? r.backoffMinutes : [2, 10, 30],
    minFreeDiskGb: r.minFreeDiskGb ?? 3,
  };
}

/** Minimal view of a RunRegistry record (ui/server/runs.ts) read from .swarm/runs.json. */
export interface RunInfo {
  id: string;
  name: string;
  status: string;
  pid?: number;
  sessionId?: string;
  startedAt: string;
  endedAt?: string;
}

export function readRuns(): RunInfo[] {
  try {
    return JSON.parse(fs.readFileSync(path.join(SWARM_DIR, "runs.json"), "utf8"));
  } catch {
    return [];
  }
}

export function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/**
 * Is the feature's lease held by a live worker? A lease on a stage the feature
 * has left is never live. With a run id the run's process decides; without one
 * (an interactive Claude Code session) the heartbeat does.
 */
export function leaseLive(f: Feature, runs: RunInfo[] = readRuns()): boolean {
  const l = f.lease;
  if (!l || l.stage !== f.stage) return false;
  if (l.runId) {
    const run = runs.find((r) => r.id === l.runId);
    return !!run && run.status === "running" && pidAlive(run.pid);
  }
  return Date.now() - Date.parse(l.heartbeatAt) < UNTRACKED_LEASE_TTL_MS;
}

/** Take (or refresh) the lease for the calling run. Throws if another live worker holds it. */
export function takeLease(f: Feature, agent: string, env: NodeJS.ProcessEnv = process.env): void {
  const runId = env.SWARM_RUN_ID || undefined;
  const runs = readRuns();
  if (f.lease && f.lease.runId !== runId && leaseLive(f, runs)) {
    throw new Error(
      `${f.key} is already being worked by ${f.lease.agent} (run ${f.lease.runId ?? "interactive"}, heartbeat ${f.lease.heartbeatAt}) — stop, do not duplicate the work`,
    );
  }
  const ts = nowIso();
  const same = f.lease && f.lease.runId === runId && f.lease.stage === f.stage;
  f.lease = {
    agent,
    stage: f.stage,
    runId,
    sessionId: env.SWARM_SESSION_ID || undefined,
    startedAt: same ? f.lease!.startedAt : ts,
    heartbeatAt: ts,
  };
}

export function addCheckpoint(f: Feature, cp: Omit<Checkpoint, "ts" | "runId">, env: NodeJS.ProcessEnv = process.env): void {
  const runId = env.SWARM_RUN_ID || undefined;
  f.checkpoints = [...(f.checkpoints ?? []), { ts: nowIso(), runId, ...cp }].slice(-MAX_CHECKPOINTS);
  if (f.lease && f.lease.stage === f.stage && (!f.lease.runId || f.lease.runId === runId)) {
    f.lease.heartbeatAt = nowIso();
  }
}

/** Checkpoints recorded since the feature entered its current stage. */
export function stageCheckpoints(f: Feature): Checkpoint[] {
  const entered = [...f.history].reverse().find((h) => h.to === f.stage && h.from !== f.stage)?.ts ?? "";
  return (f.checkpoints ?? []).filter((c) => c.ts >= entered);
}
