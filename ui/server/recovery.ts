/**
 * Recovery sweeper — resumes the runs of the stages the workflow marks
 * `recoverable` that were interrupted (server restart, crash, machine sleep,
 * disk full, network or API outage) instead of leaving the feature stuck there.
 *
 * Every minute it looks for features in a recoverable stage whose working run
 * is gone without the step having finished: the run named by the feature's
 * lease (see engine/recovery.ts) or, for agents that never took one, the
 * feature's last `step:<KEY>` run. After a backoff it launches a recovery run:
 *
 *   - resume: the interrupted run's harness session is continued, so the agent
 *     keeps its whole context and just re-checks the last action it took;
 *   - fresh: a new run briefed with the checkpoints and the tail of the
 *     interrupted run's activity, when the session can't be resumed (tick-
 *     dispatched subagent, missing transcript, a resume that already failed).
 *
 * Each interrupted step gets `maxAttempts` tries; then the feature is failed
 * with the reason (Retry resets the budget). A run the user stopped is never
 * resumed. Neither is one the engine stopped at its cost cap or wall-clock
 * limit (`RunRecord.limitStop`): a resume or a re-run would start with a new
 * budget and a new clock, so the feature is failed with the reason at once
 * and waits for a person (raise the limit, then Retry). Config: `.swarm/config.json` → `recovery` (maxAttempts,
 * backoffMinutes, minFreeDiskGb).
 *
 * Whether a resume happens without a person is the automation rule `recovery`
 * (engine/automation.ts: "recovery, on the event run.interrupted"), like every
 * other automatic start. The sweeper only finds interruptions, keeps the
 * attempts and the backoff, and raises the event: once for every rule that
 * listens to it when an interruption is first seen, and — when a resume is due —
 * for the rule that starts `recovery`, through the runtime (./automation.ts
 * `fire`). So the rule's switch, its trigger set to manual, the global pause,
 * a pause of the rule, its guards, a dry run and "ask first" all hold here, a
 * resume is in the automation record, and a rule whose resumes keep failing
 * pauses itself. The Resume button (`recoverNow`) is a person's start and
 * goes through none of that.
 */
import { loadConfig, type SwarmConfig } from "../../engine/config.ts";
import fs from "node:fs";
import path from "node:path";

import {
  ROOT,
  getFeature,
  listFeatures,
  log as logFeature,
  nowIso,
  saveFeature,
  transition,
  type Feature,
} from "../../engine/state.ts";
import { isRecoverable, leaseLive, recoveryConfig, stageCheckpoints, type ResolvedRecovery } from "../../engine/recovery.ts";
import { featureFacts, type EngineEvent } from "../../engine/automation.ts";
import type { AutomationRuntime } from "./automation.ts";
import { lifecycleOfConfig } from "../../engine/config.ts";
import { isIntakeStage, stageLabel, stageOf, waitingStages, type Lifecycle } from "../../engine/lifecycle.ts";
import { harnessOf } from "./harness/index.ts";
import { pinnedHarnessRefusal, type RunRecord, type RunRegistry } from "./runs.ts";

export interface RecoveryDeps {
  runs: RunRegistry;
  /** Repo checkout the headless runs use as cwd (decides the session transcript dir). */
  repoDir: string;
  /** The agent that owns a stage (config `workflow.stages`). */
  stageAgent: (stage: string) => string | undefined;
  /** Whether a step may be run as this agent (it has a definition); a refused agent is not recovered either. */
  canRun?: (agent: string) => boolean;
  parseRunLogFile: (file: string) => { kind: string; text: string }[];
  log: (msg: string) => void;
  /** The automation runtime: whether and when an interrupted run is resumed without a person is its rule `recovery`. */
  automation: AutomationRuntime;
}

const SWEEP_MS = 60_000;
/** Launch at most this many recovery runs per sweep, so a mass interruption doesn't stampede. */
const MAX_LAUNCHES_PER_SWEEP = 2;
/** How long to wait before re-checking when the disk is too full to resume. */
const DISK_RETRY_MS = 5 * 60_000;
const GB = 1024 ** 3;

/** Statuses of a run that stopped short of finishing its step. */
const SHORT_END = new Set(["interrupted", "failed", "done"]);
/** Without a lease, only resume step runs interrupted this recently (not stale history). */
const UNLEASED_MAX_AGE_MS = 24 * 60 * 60_000;

let deps: RecoveryDeps | null = null;

/** The config, or null when the file is invalid (recovery then runs on its defaults). */
function safeConfig(): SwarmConfig | null {
  try {
    return loadConfig();
  } catch {
    return null;
  }
}

/** The lifecycle in effect; with an unreadable config, the built-in default's (nothing is lost: the sweep runs again). */
function safeLifecycle(): Lifecycle {
  return lifecycleOfConfig(safeConfig() ?? undefined);
}

/** Whether a rule in effect resumes interrupted runs by itself (the rule `recovery`, or another that starts it on the same event). */
function autoResume(): boolean {
  const rule = deps?.automation.startRule("recovery", "event");
  return !!rule && rule.trigger?.kind === "event" && rule.trigger.event === "run.interrupted";
}

const interruption = (f: Feature, reason: string): EngineEvent => ({ event: "run.interrupted", item: { kind: "work-item", key: f.key, facts: featureFacts(f) }, detail: `the run working ${f.key} was interrupted: ${reason}` });

export function startRecovery(d: RecoveryDeps): void {
  deps = d;
  // What the rule `recovery` starts (and what "Do It" on its ask-first item starts): the resume of one work item's interrupted step.
  d.automation.registerStarter("recovery", {
    start: async ({ item, by }) => {
      if (!item?.key) return { started: false, reason: "it resumes one work item: none was named" };
      const res = await resume(item.key, by.kind === "person");
      return res.ok ? { started: true, runId: res.runId } : { started: false, reason: res.error };
    },
  });
  const sweep = () => void sweepOnce().catch((err) => d.log(`sweep error: ${err?.message ?? err}`));
  setTimeout(sweep, 30_000).unref();
  setInterval(sweep, SWEEP_MS).unref();
  d.log(`recovery sweeper every ${SWEEP_MS / 1000}s`);
}

/** Resume a feature's interrupted step now, skipping backoff and whatever the rule `recovery` says: a person's start. */
export function recoverNow(key: string): Promise<{ ok: boolean; error?: string; runId?: string }> {
  return resume(key, true);
}

/** Launch the resume of one work item's interrupted step. `manual` = a person asked (the Resume button, "Do It" in the Inbox). */
async function resume(key: string, manual: boolean): Promise<{ ok: boolean; error?: string; runId?: string }> {
  if (!deps) return { ok: false, error: "recovery not started" };
  const f = await getFeature(key);
  if (!f) return { ok: false, error: "feature not found" };
  if (!isRecoverable(f.stage, safeLifecycle())) return { ok: false, error: `stage ${f.stage} is not resumable (use Retry for failed)` };
  const cfg = recoveryConfig(safeConfig());
  const found = findInterruption(f);
  if (!found) return { ok: false, error: "nothing to resume: no interrupted run for this step" };
  if (!(await sight(f, found.run, found.reason, cfg, manual))) return { ok: false, error: f.error ?? f.recovery?.reason ?? "it is not resumed" };
  const run = await launch(f, found.run, found.reason, cfg, manual);
  return run ? { ok: true, runId: run.id } : { ok: false, error: f.recovery?.reason ?? "could not launch" };
}

/** One sweep. Exported for the tests. */
export async function sweepOnce(): Promise<void> {
  if (!deps) return;
  const cfg = recoveryConfig(safeConfig());
  const lc = safeLifecycle();
  let launched = 0;
  for (const f of await listFeatures()) {
    if (launched >= MAX_LAUNCHES_PER_SWEEP) break;
    if (!isRecoverable(f.stage, lc)) continue;
    const found = findInterruption(f);
    if (!found) continue;
    const before = f.recovery?.interruptedRunId;
    if (!(await sight(f, found.run, found.reason, cfg, false))) continue;
    // Seen for the first time: the event, for every rule that listens to it (the resume itself comes after the backoff).
    if (f.recovery?.status === "interrupted" && f.recovery.interruptedRunId !== before) {
      await deps.automation.emit(interruption(f, found.reason), { exceptTarget: "recovery" });
      continue;
    }
    // Due: the rule that resumes interrupted runs decides — on, paused, limited, a dry run, ask first.
    if (!autoResume()) continue;
    // It was held back by the rule as it was then (a dry run, ask first): it stays so while the rule says the same.
    const rule = deps.automation.startRule("recovery", "event");
    const heldAs = !f.recovery?.held ? undefined : /dry run/.test(f.recovery.held) ? "dry-run" : "asked";
    if (heldAs && heldAs === (rule?.dryRun ? "dry-run" : rule?.ask ? "asked" : undefined)) continue;
    if (f.recovery?.nextAt && Date.now() < Date.parse(f.recovery.nextAt)) continue;
    const res = await deps.automation.fire("recovery", interruption(f, found.reason));
    if (res.started) launched++;
    else if (res.outcome === "dry-run" || res.outcome === "asked") {
      // The rule spoke once for this interruption: it now waits for the person (Resume, or the Inbox item).
      const fresh = await getFeature(f.key);
      if (fresh?.recovery && fresh.recovery.status === "interrupted") {
        fresh.recovery.held = res.outcome === "asked" ? "the rule that resumes interrupted runs asks first: see the Inbox, or use Resume" : "the rule that resumes interrupted runs is a dry run: use Resume";
        fresh.recovery.nextAt = undefined;
        logFeature(fresh, "recovery", "info", `not resumed automatically — ${fresh.recovery.held}`);
        await saveFeature(fresh);
      }
    }
  }
}

/**
 * The run that left this feature's current step unfinished, if any. Null when
 * something is working it, the user stopped it, or the step completed.
 */
function findInterruption(f: Feature): { run: RunRecord; reason: string } | null {
  const runs = deps!.runs;
  if (runs.isRunning(`step:${f.key}`) || leaseLive(f)) return null;

  // Already tracking an interruption: keep judging the same runs (a recovery
  // run may die before it takes the lease, which then still names the old one).
  const rec = f.recovery;
  if (rec?.status === "recovering" && rec.runId) {
    const r = runs.get(rec.runId);
    if (r?.status === "running") return null;
    if (r) return { run: r, reason: endReason(r) };
  }
  if (rec?.status === "interrupted" && rec.interruptedRunId) {
    const r = runs.get(rec.interruptedRunId);
    if (r && r.status !== "running" && r.status !== "stopped") return { run: r, reason: rec.reason ?? endReason(r) };
  }

  let run: RunRecord | undefined;
  if (f.lease && f.lease.stage === f.stage && f.lease.runId) {
    run = runs.get(f.lease.runId);
  } else if (!f.lease) {
    // Agents that never took a lease: fall back to the feature's last step run,
    // if it ran in this stage and nothing has moved the feature since.
    const r = runs.latest(`step:${f.key}`);
    // A run started from an intake stage (one that only queues work for the next) counts as a run of the stage it moved the item to.
    const lc = safeLifecycle();
    const sameStage = r && (r.stage === f.stage || (!!r.stage && isIntakeStage(lc, r.stage) && stageOf(lc, r.stage)?.next === f.stage));
    const lastMove = f.history.at(-1)?.ts ?? "";
    const recent = r?.endedAt && Date.now() - Date.parse(r.endedAt) < UNLEASED_MAX_AGE_MS;
    if (r && sameStage && recent && r.status === "interrupted" && lastMove <= r.endedAt!) run = r;
  }
  if (!run || run.status === "running" || run.status === "stopped") return null;
  if (!SHORT_END.has(run.status)) return null;
  // A clean `done` only counts when it still held the lease: it ended without handing off.
  if (run.status === "done" && !(f.lease && f.lease.runId === run.id)) return null;
  return { run, reason: endReason(run) };
}

function endReason(r: RunRecord): string {
  if (r.status === "done") return "run ended without finishing the step (no handoff)";
  return r.endReason ?? `run ${r.status}`;
}

/**
 * Bookkeep the interruption: record it when it is seen for the first time (with the time its resume is due, when a
 * rule resumes by itself), give up when its attempts are used up or it was stopped at a limit. False = there is
 * nothing to resume (it gave up).
 */
async function sight(f: Feature, run: RunRecord, reason: string, cfg: ResolvedRecovery, manual: boolean): Promise<boolean> {
  const rec = f.recovery;
  const attempts = rec?.attempts ?? 0;
  const now = Date.now();
  const auto = autoResume();

  if (rec?.status === "exhausted") return false;

  // Stopped at a limit: not an interruption. Every further attempt would get a fresh budget and clock.
  if (run.limitStop) {
    const what = run.limitStop === "budget" ? "cost cap" : "wall-clock limit";
    await giveUp(f, attempts, reason, `${run.agentName ?? run.agent ?? "agent"} run ${run.id} was stopped at its ${what} and is not resumed: ${reason}`);
    return false;
  }

  // First sighting of this interruption: record it and schedule the attempt.
  const known = rec && (rec.interruptedRunId === run.id || rec.runId === run.id);
  if (!known || rec!.status === "recovering") {
    if (attempts >= cfg.maxAttempts) {
      await giveUp(f, attempts, reason);
      return false;
    }
    const waitMin = cfg.backoffMinutes[Math.min(attempts, cfg.backoffMinutes.length - 1)];
    f.recovery = {
      status: "interrupted",
      attempts,
      maxAttempts: cfg.maxAttempts,
      reason,
      interruptedRunId: run.id,
      interruptedAt: run.endedAt ?? nowIso(),
      nextAt: auto ? new Date(now + waitMin * 60_000).toISOString() : undefined,
    };
    logFeature(
      f,
      "recovery",
      "warn",
      `${run.agentName ?? run.agent ?? "agent"} run ${run.id} was interrupted: ${reason}` +
        (auto ? ` — resuming in ${waitMin}m (attempt ${attempts + 1}/${cfg.maxAttempts})` : " — auto-recovery is off (the automation rule `recovery`); use Resume"),
    );
    await saveFeature(f);
  }
  void manual;
  return true;
}

/** Launch the recovery run of an interruption `sight` recorded. */
async function launch(f: Feature, run: RunRecord, reason: string, cfg: ResolvedRecovery, manual: boolean): Promise<RunRecord | null> {
  const d = deps!;
  const attempts = f.recovery?.attempts ?? 0;
  const now = Date.now();

  const lowDisk = diskShortfall(f, cfg.minFreeDiskGb);
  if (lowDisk) {
    if (f.recovery!.reason !== lowDisk) logFeature(f, "recovery", "warn", `waiting to resume: ${lowDisk}`);
    f.recovery!.reason = lowDisk;
    f.recovery!.nextAt = new Date(now + DISK_RETRY_MS).toISOString();
    await saveFeature(f);
    return null;
  }

  const agent = d.stageAgent(f.stage) ?? "lifecycle-step";
  if (d.canRun && d.stageAgent(f.stage) && !d.canRun(agent)) return null;
  // Only a feature step run's own session can be resumed;
  // a resume that already died once gets a clean, briefed run.
  const harness = harnessOf(run);
  const resumable =
    !!run.sessionId &&
    run.kind === "step" &&
    !run.resumed &&
    harness.capabilities.resume &&
    harness.canResume({ swarmDir: path.join(ROOT, ".swarm"), repoDir: d.repoDir }, run.sessionId) &&
    // A resume is pinned to its harness: when the agent can no longer run there (a connector it needs is now another
    // harness's), the work is started fresh on a harness that can.
    !pinnedHarnessRefusal(path.join(ROOT, ".swarm"), d.repoDir, agent, harness.id, { type: "feature", key: f.key });
  const mode: "resume" | "fresh" = resumable ? "resume" : "fresh";
  const prompt = mode === "resume" ? resumePrompt(f, reason) : freshPrompt(f, run, reason, agent);

  const next = d.runs.launch({
    name: `step:${f.key}`,
    kind: "step",
    label: `Recover (${stageLabel(safeLifecycle(), f.stage)})`,
    agent,
    target: { type: "feature", key: f.key },
    stage: f.stage,
    ...(stageOf(safeLifecycle(), f.stage)?.budgetUsd !== undefined ? { budgetUsd: stageOf(safeLifecycle(), f.stage)!.budgetUsd } : {}),
    recoveryOf: run.id,
    // A session can only be resumed by the harness that owns it: a resume is
    // pinned to it. A fresh run carries no session, so the harness is chosen
    // for the agent as for any launch.
    harness: mode === "resume" ? harness.id : undefined,
    resumeSessionId: mode === "resume" ? run.sessionId : undefined,
    prompt,
  });
  if (!next) return null;

  f.recovery = {
    ...f.recovery!,
    status: "recovering",
    attempts: attempts + 1,
    maxAttempts: cfg.maxAttempts,
    runId: next.id,
    mode,
    lastAt: nowIso(),
    nextAt: undefined,
    held: undefined,
  };
  logFeature(
    f,
    "recovery",
    "info",
    `${manual ? "resume requested" : "auto-recovery"} attempt ${attempts + 1}/${cfg.maxAttempts}: run ${next.id} (${
      mode === "resume" ? `resumes session ${run.sessionId}` : "fresh run with recovery brief"
    })`,
  );
  await saveFeature(f);
  d.log(`${f.key}: recovery run ${next.id} (${mode}) for interrupted run ${run.id}`);
  return next;
}

async function giveUp(f: Feature, attempts: number, reason: string, why?: string): Promise<void> {
  const msg = why ?? `auto-recovery gave up after ${attempts} attempt(s); last interruption: ${reason}`;
  f.error = msg;
  transition(f, "failed", "recovery", msg);
  f.recovery = { status: "exhausted", attempts, maxAttempts: attempts, reason };
  logFeature(f, "recovery", "error", `${msg}. Fix the cause, then Retry.`);
  await saveFeature(f);
  deps!.log(`${f.key}: ${msg}`);
}

/** Message when the swarm dir or a worktree's disk is below the threshold, else null. */
function diskShortfall(f: Feature, minGb: number): string | null {
  const dirs = [ROOT, ...(f.work ?? []).map((w) => w.worktree).filter((p): p is string => !!p && fs.existsSync(p))];
  for (const dir of dirs) {
    try {
      const st = fs.statfsSync(dir);
      const free = (st.bavail * st.bsize) / GB;
      if (free < minGb) return `only ${free.toFixed(1)} GB free on the disk holding ${dir} (need ${minGb} GB)`;
    } catch {
      /* unknown → don't block */
    }
  }
  return null;
}

const RECHECK = [
  "Your last action may not have completed, and its result is unknown: re-check state before acting —",
  "npx tsx engine/cli.ts feature <KEY> (stage, checkpoints, analysisDraft, questions, work[]),",
  "and for code work each worktree's `git status` and `git log --oneline origin/<branch>..HEAD`.",
  "Do not redo steps that are already done; never discard uncommitted work in a worktree (no reset --hard / checkout -- . / clean).",
].join(" ");

function resumePrompt(f: Feature, reason: string): string {
  return [
    `You were interrupted (${reason}) while working swarm feature ${f.key}. Continue the SAME task from where you stopped.`,
    RECHECK.replace(/<KEY>/g, f.key),
    `Take the lease again first: npx tsx engine/cli.ts lease ${f.key} --agent ${f.lease?.agent ?? deps!.stageAgent(f.stage) ?? "lifecycle-step"} — if it exits 2, another run has the feature: stop.`,
    `Then finish the step exactly as your agent definition prescribes, and stop.`,
  ].join(" ");
}

function freshPrompt(f: Feature, run: RunRecord, reason: string, agent: string): string {
  const cps = stageCheckpoints(f)
    .slice(-15)
    .map((c) => `- ${c.ts} ${c.phase}${c.repo ? ` [${c.repo}]` : ""}${c.note ? `: ${c.note}` : ""}`)
    .join("\n");
  const tail = deps!
    .parseRunLogFile(run.logFile)
    .filter((e) => e.kind !== "system")
    .slice(-25)
    .map((e) => `- ${e.kind}: ${e.text.replace(/\s+/g, " ").slice(0, 300)}`)
    .join("\n");
  return [
    `RECOVERY RUN for swarm feature ${f.key} (stage ${f.stage}). cwd is the repo root.`,
    `A previous ${agent} run (${run.id}) was interrupted: ${reason}. Pick its work up — do not start over.`,
    `Act as ${agent}, following its agent definition exactly, including its "Resuming after an interruption" section.`,
    RECHECK.replace(/<KEY>/g, f.key),
    `Checkpoints recorded in this stage:\n${cps || "- (none)"}`,
    `Last activity of the interrupted run (most recent last):\n${tail || "- (no log)"}`,
    `CRITICAL: respect the gates — never move the feature past a stage that waits on the person (${waitingStages(safeLifecycle()).join(", ")}) yourself. Do exactly this one step for ${f.key} and stop. Do NOT touch any other feature.`,
  ].join("\n\n");
}
