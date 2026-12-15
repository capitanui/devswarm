/**
 * Team backlog (module `teamPool`) — UI server routes and the backlog's jobs.
 *
 * The lifecycle works the issues assigned to the user. This module adds the
 * team's backlog next to it: with the module on, discovery also lists the
 * backlog (its fragment for the discovery agent, agents/fragments/teamPool/)
 * and the issues land as `candidate` records the person can claim.
 *
 * Routes:
 *   POST /api/pool/refresh     → run discovery by itself (no intents, no dispatch); the PR check follows it by its rule
 *   POST /api/pool/check-prs   → find pull requests that reference backlog issues (read-only)
 *   POST /api/pool/fetch       ← {key}; add one tracker issue, any team's, as a candidate
 *   GET  /api/pool/status      → which of these are running
 *
 * Each POST answers { launched, alreadyRunning } and, when the job was neither
 * started nor already going, `reason`: why its agent could not be started (a
 * capability no connector provides, …).
 *
 * Claiming, dismissing and closing a candidate are intents of the feature
 * store (POST /api/intents), like every other change to a work item.
 */
import type { FastifyInstance } from "fastify";

import { isIssueKey, loadConfig, scheduleOf } from "../../engine/config.ts";
import { getFeature, listFeatures } from "../../engine/state.ts";
import type { ModuleContext, ServerModule } from "./modules.ts";

const PR_CHECK_JOB = "pool-pr-check";
const FETCH_PREFIX = "pool-fetch:";

const PR_CHECK_PROMPT = [
  "Run ONE bounded pass of the swarm's pool-pr-check job, following your agent definition exactly. cwd is the repo root.",
  "It is READ-ONLY on the code host and the tracker. Record results with `npx tsx engine/cli.ts link-prs`; if the code host is unreachable, do not call it. Then stop.",
].join(" ");

/** Find pull requests that reference the backlog issues' keys (read-only). */
function runPrCheck(ctx: ModuleContext): boolean {
  return ctx.spawnJob(PR_CHECK_JOB, PR_CHECK_PROMPT, { label: "Find PRs For Backlog Issues", agent: "pool-pr-check", target: { type: "pool" } }) === true;
}

const DISCOVERY_JOB = "discovery";
const DISCOVERY_AGENT = "tracker-discovery";

/**
 * Start a job that runs one at a time, and say what happened: started, already
 * going, or refused — then with the reason, so "nothing was started" is not
 * reported as "already running".
 */
function startOnce(ctx: ModuleContext, job: string, agent: string, start: () => boolean): { launched: boolean; alreadyRunning: boolean; reason?: string } {
  if (ctx.isJobRunning(job)) return { launched: false, alreadyRunning: true };
  if (start()) return { launched: true, alreadyRunning: false };
  // Lost a race with another request for the same job, or the launch was refused.
  if (ctx.isJobRunning(job)) return { launched: false, alreadyRunning: true };
  return { launched: false, alreadyRunning: false, reason: ctx.whyNotStarted(agent) ?? "the run could not be started" };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Set by Refresh: the check that follows that discovery runs whether or not one is due (the person asked for a fresh backlog). */
let checkAfterRefresh = false;

/**
 * What the rule "pool-pr-check, after tracker-discovery" starts. After a tick's discovery: check the candidates
 * for pull requests when one was never checked or the last check is over a day old. After a Refresh: always.
 */
async function prCheckIfDue(ctx: ModuleContext): Promise<{ started: boolean; reason?: string }> {
  const asked = checkAfterRefresh;
  checkAfterRefresh = false;
  const candidates = (await listFeatures()).filter((f) => f.stage === "candidate");
  const due = asked || candidates.some((f) => !f.linkedPrsCheckedAt || Date.now() - Date.parse(f.linkedPrsCheckedAt) > DAY_MS);
  if (!due) return { started: false, reason: candidates.length ? "every candidate was checked within the last day" : "there is no backlog candidate to check" };
  return runPrCheck(ctx) ? { started: true } : { started: false, reason: "the check is already running" };
}

/**
 * Fetch ONE tracker issue by key — typically another team's, outside the
 * backlog query — and add it as a `manual` candidate the user can claim.
 * Read-only on the tracker. Single-flight per key.
 */
function runFetch(ctx: ModuleContext, key: string): boolean {
  return (
    ctx.spawnJob(
      `${FETCH_PREFIX}${key}`,
      [
        `Add tracker issue ${key} to the swarm's team backlog. cwd is the repo root. READ-ONLY on the tracker.`,
        `Read the issue "${key}" with the capability \`tracker.issue.get\`: it is the one connector tool this run was given, and the notes at the end of this prompt say how this tracker expects it.`,
        `If the issue doesn't exist or the tracker is unavailable, print "NOT FOUND: ${key}" (or the error) and stop without calling the engine.`,
        `Otherwise map it to ONE object in the engine's normalised issue shape — {"key","title","id","url","team","project","status","statusCategory","priority","labels","parent","branch","assignee","createdAt","updatedAt"} (statusCategory: triage|backlog|unstarted|started|completed|canceled, or the tracker's own status type; priority a number 0-4; parent = the parent issue's key; leave out what the tracker does not have) — with "source":"manual",`,
        `and run: echo '[<object>]' | npx tsx engine/cli.ts reconcile   (NO --prune-pool). Do not claim, assign, apply intents or start any agent. Then stop.`,
      ].join(" "),
      {
        label: "Add To Backlog By ID",
        agent: "pool-fetch",
        target: { type: "pool", key },
        // One lookup + one reconcile: no need for a big model.
        model: scheduleOf(loadConfig(), "poolFetch").model,
      },
    ) === true
  );
}

export function registerPool(app: FastifyInstance, ctx: ModuleContext): void {
  // Discovery only: refresh the board and the backlog from the tracker WITHOUT applying intents, flushing
  // write-backs or dispatching any specialist — safe to run while the tick is off. The PR check that follows is
  // not chained here: it is the rule "pool-pr-check, after tracker-discovery", which fires when the discovery run
  // ends (and does nothing when that rule is off or automation is paused — then "Check PRs" is the button).
  app.post("/api/pool/refresh", async () => {
    const res = startOnce(ctx, DISCOVERY_JOB, DISCOVERY_AGENT, () => ctx.runDiscovery({ label: "Refresh From Tracker" }));
    if (res.launched) checkAfterRefresh = true;
    return { ok: true, ...res };
  });

  app.post("/api/pool/check-prs", async () => {
    return { ok: true, ...startOnce(ctx, PR_CHECK_JOB, PR_CHECK_JOB, () => runPrCheck(ctx)) };
  });

  /** Add one tracker issue (any team) by key, so it can be claimed. */
  app.post<{ Body: { key?: unknown } }>("/api/pool/fetch", async (req, reply) => {
    const cfg = loadConfig();
    const key = typeof req.body?.key === "string" ? req.body.key.trim().toUpperCase() : "";
    if (!isIssueKey(cfg, key)) {
      reply.code(400);
      return { ok: false, error: `'${key}' doesn't look like an issue key (config tracker.keyPattern: ${cfg.tracker.keyPattern})` };
    }
    const existing = await getFeature(key);
    if (existing) return { ok: true, key, launched: false, alreadyRunning: false, exists: { stage: existing.stage, dismissed: !!existing.dismissed } };
    return { ok: true, key, ...startOnce(ctx, `${FETCH_PREFIX}${key}`, "pool-fetch", () => runFetch(ctx, key)) };
  });

  /** Which backlog jobs are running right now (for the tab's buttons). */
  app.get("/api/pool/status", async () => ({
    refreshing: ctx.isJobRunning(DISCOVERY_JOB),
    checkingPrs: ctx.isJobRunning(PR_CHECK_JOB) || ctx.isJobRunning(DISCOVERY_JOB),
    fetching: ctx
      .runningJobs()
      .filter((name) => name.startsWith(FETCH_PREFIX))
      .map((name) => name.slice(FETCH_PREFIX.length)),
  }));

  // Discovery is followed by the PR check when it is due: the rule "pool-pr-check, after tracker-discovery" (config `automation.rules`).
  ctx.automation.registerStarter("pool-pr-check", { runNames: [PR_CHECK_JOB], start: () => prCheckIfDue(ctx) });
}

export const serverModule: ServerModule = {
  id: "teamPool",
  register: (app, ctx) => registerPool(app, ctx),
};
