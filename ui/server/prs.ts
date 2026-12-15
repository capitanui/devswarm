/**
 * "My pull requests" — the server side of the optional core module
 * `myPullRequests` (this file's `serverModule`): routes and background sync.
 * Loaded only while the module is on.
 *
 * Routes (contract in engine/prs.ts):
 *   GET  /api/prs                      → { snapshot, actions }
 *   POST /api/prs/refresh              → start a read-only my-prs-sync run
 *   POST /api/prs/actions              ← {prId, kind, instruction?}; queues the
 *                                        action and runs pr-doctor for that PR
 *   GET  /api/prs/actions/:id/runlog   → { active, events } (like feature runlogs)
 *   GET  /api/prs/stream               → SSE `update` events: {snapshot, actions}
 *
 * Actions on the SAME PR run one at a time (they share a worktree): the
 * pr-doctor job is single-flight per PR, and when it exits the next queued
 * action for that PR is launched. An action whose agent exits without
 * recording an outcome is marked failed so it never sits "running" forever.
 */
import { codeHostOf } from "../../engine/codehost.ts";
import fs from "node:fs";
import path from "node:path";

import type { FastifyInstance } from "fastify";

import type { ServerModule } from "./modules.ts";
import type { AutomationRuntime, DecisionHandler } from "./automation.ts";
import { matchFilter, type Condition, type EngineEvent, type ItemRef } from "../../engine/automation.ts";
import type { RunTarget } from "./runs.ts";


import {
  ACTION_KINDS,
  ACTIONS_DIR,
  PRS_DIR,
  PR_LOGS_DIR,
  SNAPSHOT_FILE,
  getAction,
  listActions,
  newlyReady,
  prTransitions,
  readNotifyState,
  writeNotifyState,
  autoUpdateStatus,
  readAutoState,
  writeAutoState,
  type PrNotification,
  parsePrId,
  readSnapshot,
  requestAction,
  saveAction,
  writeSnapshot,
  type ActionKind,
  type PullRequest,
  type PrAction,
} from "../../engine/prs.ts";
import { nowIso } from "../../engine/state.ts";
import { desktopNotify as showDesktopNote } from "./notify.ts";
import { randomUUID } from "node:crypto";
import { serverUrl } from "../../engine/server-config.ts";
import { loadConfig, prsOptionsOf, scheduleOf, serverEnv } from "../../engine/config.ts";

/** Where a notification without a PR link opens: the panel's PRs tab on the configured server address. */
const PANEL_PRS_URL = `${serverUrl(serverEnv())}/#prs`;

interface RunEvent {
  kind: "system" | "text" | "tool" | "result" | "final" | "error";
  text: string;
}

export interface PrDeps {
  spawnJob: (
    job: string,
    prompt: string,
    opts?: { logName?: string; onExit?: () => void; model?: string; label?: string; agent?: string; target?: RunTarget },
  ) => boolean;
  isJobRunning: (job: string) => boolean;
  parseRunLogFile: (file: string) => RunEvent[];
  parseInterval: (s: string | undefined) => number;
  log: (msg: string) => void;
  /** The automation runtime (./automation.ts): when the syncs run and which actions are taken without a person are its rules. */
  automation?: AutomationRuntime;
  launchedRun?: (name: string) => string | undefined;
}

const CLI = "npx tsx engine/prs-cli.ts";
const SYNC_JOB = "my-prs-sync";
const STATUS_JOB = "my-prs-status";
/**
 * Model for the full sync: config `schedules.myPrsSync.model` (env MY_PRS_SYNC_MODEL overrides).
 * It only reads PRs through the code-host tools and writes a snapshot, so a small model is enough.
 */
const syncModel = () => scheduleOf(loadConfig(), "myPrsSync").model;
/**
 * Small model for the mechanical status poll: `schedules.myPrsStatus.model` (env MY_PRS_STATUS_MODEL).
 * The poll itself is off by default (`schedules.myPrsStatus.interval` "0"): the hourly full sync
 * already refreshes CI, mergeability and reviews. Set an interval (e.g. "15m", or env
 * MY_PRS_STATUS_INTERVAL_MS) to bring it back.
 */
const statusModel = () => scheduleOf(loadConfig(), "myPrsStatus").model;

function statusPrompt(): string {
  return [
    "Run ONE pass of the swarm's my-prs-status job, following your agent definition exactly. cwd is the repo root.",
    `READ-ONLY on the code host. Write the batch with \`${CLI} upsert-prs --status\`. Be fast; no analysis. Then stop.`,
  ].join(" ");
}

function syncPrompt(): string {
  return [
    "Run ONE bounded pass of the swarm's my-prs-sync job, following your agent definition exactly. cwd is the repo root.",
    `It is READ-ONLY on the code host. Write the result with \`${CLI} sync\`; if the code host is unreachable, do NOT call sync. Then stop.`,
  ].join(" ");
}

function doctorPrompt(action: PrAction, logFile: string): string {
  return [
    `Run the swarm's pr-doctor for action ${action.id} on PR ${action.prId} ONLY, following it exactly. cwd is the repo root.`,
    `Start with \`${CLI} start-action ${action.id} --log ${logFile}\`; if it refuses, stop.`,
    "Only push to the PR's head branch; never merge, close, or push to the base branch; force-push only with --force-with-lease.",
    `Record the outcome with \`${CLI} finish-action ${action.id}\`, then stop.`,
  ].join(" ");
}

/** Job name for a PR's doctor runs — single-flight per PR. */
function doctorJob(prId: string): string {
  return `pr-doctor-${prId.replace(/[^A-Za-z0-9]+/g, "-")}`;
}

function actionLogName(id: string): string {
  return `pr-action-${id}.log`;
}

async function payload() {
  const [snapshot, actions, notify, auto] = await Promise.all([
    readSnapshot(),
    listActions(),
    readNotifyState(),
    readAutoState(),
  ]);
  const autoStatus: Record<string, { eligible: boolean; reason: string; enabled: boolean; paused?: string }> = {};
  for (const pr of snapshot.prs) {
    if ((pr.state ?? "open") !== "open") continue;
    const st = autoUpdateStatus(pr, auto, openKinds(actions, pr.id));
    autoStatus[pr.id] = {
      ...st,
      enabled: autoUpdateOn() && !auto.disabled[pr.id],
      paused: auto.paused[pr.id]?.reason,
    };
  }
  return { snapshot, actions, notifications: notify.recent, autoUpdate: { enabled: autoUpdateOn(), status: autoStatus } };
}

function openKinds(actions: PrAction[], prId: string): ActionKind[] {
  return actions.filter((a) => a.prId === prId && (a.status === "queued" || a.status === "running")).map((a) => a.kind);
}

// ---------------------------------------------------------------------------
// Auto update-branch
// ---------------------------------------------------------------------------

/** The rule `pr.update-branch` (config `automation.rules`; env AUTO_UPDATE_BRANCH=0) turns automatic update-branch off globally. */
const autoUpdateOn = () => prsOptionsOf(loadConfig()).autoUpdateBranch;

const AUTO_INSTRUCTION =
  "Automatic update: the ONLY thing blocking this PR's merge was being behind its base. " +
  "Update the branch via the code host (update-branch) only — no local merge or rebase. " +
  "If the code host refuses (e.g. conflicts), finish needs_you saying a Rebase is needed.";

async function pushNotification(deps: PrDeps, n: Omit<PrNotification, "id" | "at">, desktop: boolean): Promise<void> {
  const state = await readNotifyState();
  const full: PrNotification = { ...n, id: randomUUID().slice(0, 8), at: nowIso() };
  state.recent = [full, ...state.recent];
  await writeNotifyState(state);
  deps.log(`${n.kind}: ${n.title}`);
  if (desktop) desktopNotify(full, deps);
}

/**
 * The actions a rule may take on a pull request without a person
 * (`automation.rules`: pr.update-branch, pr.rebase, pr.fix-checks,
 * pr.address-review). Each queues the same action the button queues, marked
 * "auto", at most once per head commit of a pull request.
 */
const AUTO_KINDS: Record<string, { kind: ActionKind; label: string; when: (pr: PullRequest) => { ok: boolean; value: string }; instruction: string }> = {
  "pr.update-branch": { kind: "update-branch", label: "being behind its base is all that blocks it", when: () => ({ ok: true, value: "" }), instruction: AUTO_INSTRUCTION },
  "pr.rebase": {
    kind: "rebase",
    label: "it conflicts with its base",
    when: (pr) => ({ ok: pr.mergeState === "conflicting", value: pr.mergeState }),
    instruction: "Automatic rebase: the pull request got conflicts with its base. Rebase, resolve only what is safe to resolve, re-verify, push with --force-with-lease. If a conflict is not safe to resolve, finish needs_you saying which.",
  },
  "pr.fix-checks": {
    kind: "fix-checks",
    label: "its checks failed",
    when: (pr) => ({ ok: pr.checks.state === "failure", value: pr.checks.state === "failure" ? pr.checks.failing.map((f) => f.name).slice(0, 4).join(", ") || "failing" : pr.checks.state }),
    instruction: "Automatic fix: the pull request's checks failed. Reproduce the failure, fix it within the scope of the pull request, push. If the failure is not caused by this change, finish needs_you saying so.",
  },
  "pr.address-review": {
    kind: "address-review",
    label: "a reviewer requested changes",
    when: (pr) => ({ ok: pr.review.decision === "changes_requested", value: pr.review.decision }),
    instruction: "Automatic: a reviewer requested changes. Address the unresolved review threads within the scope of the pull request and push. Do not reply to or resolve threads. If a request is unclear or out of scope, finish needs_you saying which.",
  },
};

/** A pull request as what the rules read. The size is there only when both halves of it were reported: a filter on it does not pass on half a number. */
const prItem = (pr: PullRequest): ItemRef => ({
  kind: "pull-request",
  key: pr.id,
  facts: {
    repo: `${pr.owner}/${pr.repo}`,
    repos: pr.repo,
    labels: pr.labels ?? [],
    ...(typeof pr.additions === "number" && typeof pr.deletions === "number" ? { changedLines: pr.additions + pr.deletions } : {}),
    ...(typeof pr.changedFiles === "number" ? { changedFiles: pr.changedFiles } : {}),
    version: pr.headSha ?? pr.updatedAt ?? "",
  },
});

function prDecisionHandler(deps: PrDeps, point: string): DecisionHandler {
  const spec = AUTO_KINDS[point];
  const find = async (id: string | undefined) => (await readSnapshot()).prs.find((p) => p.id === id);
  return {
    async candidates() {
      const snapshot = await readSnapshot();
      if (!snapshot.syncedAt) return [];
      const open = snapshot.prs.filter((pr) => (pr.state ?? "open") === "open");
      if (point === "pr.update-branch") {
        // A new head commit lifts a pause (the user pushed a fix).
        const auto = await readAutoState();
        let changed = false;
        for (const pr of open) {
          const paused = auto.paused[pr.id];
          if (paused?.headSha && pr.headSha && paused.headSha !== pr.headSha) {
            delete auto.paused[pr.id];
            changed = true;
          }
        }
        if (changed) await writeAutoState(auto);
      }
      return open.map(prItem);
    },
    async evaluate(_p, item, rule) {
      const pr = await find(item.key);
      const what = `${spec.kind.replace("-", " ")} ${item.key ? shortId(item.key) : ""}`.trim();
      const c: Condition[] = [];
      if (!pr || (pr.state ?? "open") !== "open") return { pass: false, what, conditions: [{ id: "open", label: "the pull request is open", value: pr ? pr.state : "not listed", ok: false }] };
      const actions = await listActions();
      const busy = openKinds(actions, pr.id);
      if (point === "pr.update-branch") {
        const st = autoUpdateStatus(pr, await readAutoState(), busy);
        c.push({ id: "onlyBehind", label: spec.label, value: st.reason, ok: st.eligible });
      } else {
        const w = spec.when(pr);
        c.push({ id: "state", label: spec.label, value: w.value, ok: w.ok });
        c.push({ id: "notDraft", label: "it is not a draft", value: pr.draft ? "a draft" : "open for review", ok: !pr.draft });
        c.push({ id: "notFork", label: "its branch is not in a fork", value: pr.fromFork ? "in a fork" : "in the repository", ok: !pr.fromFork });
        c.push({ id: "idle", label: "no other action is queued or running on it", value: busy.join(", ") || "none", ok: busy.length === 0 });
        const minutes = rule.policy?.minMinutesBetween ?? 30;
        const last = actions.filter((a) => a.prId === pr.id && a.kind === spec.kind && a.trigger === "auto").map((a) => Date.parse(a.requestedAt)).sort((x, y) => y - x)[0];
        c.push({ id: "minMinutesBetween", label: `at least ${minutes} minutes since the last automatic ${spec.kind}`, value: last ? `${Math.round((Date.now() - last) / 60_000)} minutes ago` : "never", ok: !last || Date.now() - last >= minutes * 60_000 });
      }
      const p = rule.policy ?? {};
      // Read from the pull request as it is now, not from the item as it was listed. A size limit on a pull request whose size is not known does not pass.
      c.push(...matchFilter({ ...(p.repos?.length ? { repos: p.repos } : {}), ...(p.labels?.length ? { labels: p.labels } : {}), ...(p.maxChangedLines !== undefined ? { maxChangedLines: p.maxChangedLines } : {}) }, prItem(pr).facts).conditions);
      if (p.excludeLabels?.length) {
        const have = (pr.labels ?? []).map((l) => l.toLowerCase());
        c.push({ id: "excludeLabels", label: `has none of the labels: ${p.excludeLabels.join(", ")}`, value: (pr.labels ?? []).join(", ") || "none", ok: !p.excludeLabels.some((l) => have.includes(l.toLowerCase())) });
      }
      return { pass: c.every((x) => x.ok), what, conditions: c };
    },
    async perform(_p, item) {
      const pr = await find(item.key);
      if (!pr) throw new Error(`${item.key} is no longer listed`);
      const { action, created } = await requestAction(pr.id, spec.kind, spec.instruction, "auto");
      if (!created) throw new Error(`a ${spec.kind} action is already queued or running on ${shortId(pr.id)}`);
      if (point === "pr.update-branch") {
        const auto = await readAutoState();
        auto.last[pr.id] = { at: nowIso(), headSha: pr.headSha, actionId: action.id };
        await writeAutoState(auto);
        await pushNotification(
          deps,
          {
            prId: pr.id,
            kind: "auto-update",
            title: `Updating ${shortId(pr.id)} with ${pr.baseRef ?? "its base"}`,
            body: `${pr.title} — approved and green, only behind; merging the base in on the code host.`,
            url: pr.url,
            headSha: pr.headSha,
          },
          false,
        );
      }
      await launchNextForPr(deps, pr.id);
      const runId = deps.launchedRun?.(doctorJob(pr.id));
      return { ...(runId ? { runId } : {}), what: `queued ${spec.kind} on ${shortId(pr.id)} (action ${action.id})` };
    },
  };
}

/** Go through the pull requests for every action a rule may take without a person. */
async function autoUpdatePass(deps: PrDeps): Promise<void> {
  if (!deps.automation) return;
  for (const point of Object.keys(AUTO_KINDS)) {
    try {
      await deps.automation.decide(point, { kind: "decision", detail: "the pull-request list changed" });
    } catch (err: any) {
      deps.log(`automatic ${point} pass failed: ${err?.message ?? err}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Ready-to-merge notifications
// ---------------------------------------------------------------------------

/** Config `prs.notifyReady` (env NOTIFY_PR_READY=0) turns off the desktop notification (the in-app one stays). */
const desktopNotifyOn = () => prsOptionsOf(loadConfig()).notifyReady;

/** A PR id without the default organisation (config codeHost.org). */
function shortId(prId: string): string {
  return codeHostOf(loadConfig().codeHost).shortPrId(prId);
}

/** Desktop notification for a PR event, where the machine can show one (./notify.ts). Best effort. */
function desktopNotify(n: PrNotification, deps: PrDeps): void {
  if (!desktopNotifyOn()) return;
  showDesktopNote({ app: loadConfig().app.name, title: n.title, body: n.body, url: n.url, group: n.prId }, deps.log);
}

function readyReason(pr: { review: { decision: string }; checks: { state: string; total: number } }): string {
  const review = pr.review.decision === "approved" ? "approved" : "no review blocking";
  const ci = pr.checks.state === "none" ? "no checks" : `checks green (${pr.checks.total})`;
  return `${review}, ${ci}, merge is clean`;
}

let evaluating = false;

/** Compare the latest snapshot with what we've notified; notify newly-ready PRs. */
async function evaluateReady(deps: PrDeps): Promise<void> {
  if (evaluating) return;
  evaluating = true;
  try {
    const [snapshot, state] = await Promise.all([readSnapshot(), readNotifyState()]);
    if (!snapshot.syncedAt) return; // never synced — nothing trustworthy yet
    const firstRun = !state.seededAt;
    const fresh = newlyReady(snapshot, state);
    const out: PrNotification[] = [];
    if (firstRun) {
      // Seed silently, but tell the user once what's already mergeable.
      state.seededAt = nowIso();
      if (fresh.length) {
        out.push({
          id: randomUUID().slice(0, 8),
          prId: fresh[0].id,
          kind: "ready-to-merge",
          title: fresh.length === 1 ? `${shortId(fresh[0].id)} is ready to merge` : `${fresh.length} PRs are ready to merge`,
          body: fresh.map((p) => `${shortId(p.id)} ${p.title}`).join(" · ").slice(0, 240),
          url: fresh.length === 1 ? fresh[0].url : PANEL_PRS_URL,
          at: nowIso(),
        });
      }
    } else {
      for (const p of fresh) {
        out.push({
          id: randomUUID().slice(0, 8),
          prId: p.id,
          kind: "ready-to-merge",
          title: `${shortId(p.id)} is ready to merge`,
          body: `${p.title} — ${readyReason(p)}`.slice(0, 240),
          url: p.url,
          headSha: p.headSha,
          at: nowIso(),
        });
      }
    }
    // Good news, as events only (the rules of config `automation` may listen): approved, merged.
    const events: EngineEvent[] = [];
    for (const pr of snapshot.prs) {
      const was = state.lastSeen?.[pr.id];
      if (!was) continue;
      if ((pr.state ?? "open") === "open" && pr.review.decision === "approved" && was.decision !== "approved") events.push({ event: "pr.approved", item: prItem(pr), detail: `${shortId(pr.id)} was approved` });
      if (pr.state === "merged") events.push({ event: "pr.merged", item: prItem(pr), detail: `${shortId(pr.id)} was merged` });
    }
    // Bad news: checks went red, conflicts appeared, changes were requested.
    for (const t of prTransitions(snapshot, state)) {
      events.push({ event: ({ "checks-failed": "pr.checks_failed", conflicts: "pr.conflicts", "changes-requested": "pr.changes_requested" } as const)[t.kind], item: prItem(t.pr), detail: `${shortId(t.pr.id)}: ${t.detail}` });
      const label = { "checks-failed": "checks failed", conflicts: "has conflicts", "changes-requested": "changes requested" }[t.kind];
      out.push({
        id: randomUUID().slice(0, 8),
        prId: t.pr.id,
        kind: t.kind,
        title: `${shortId(t.pr.id)}: ${label}`,
        body: `${t.pr.title} — ${t.detail}`.slice(0, 240),
        url: t.pr.url,
        headSha: t.pr.headSha,
        at: nowIso(),
      });
    }
    state.recent = [...out.reverse(), ...state.recent];
    await writeNotifyState(state);
    for (const n of out) {
      deps.log(`${n.kind}: ${n.title}`);
      desktopNotify(n, deps);
    }
    for (const e of events) await deps.automation?.emit(e);
  } catch (err: any) {
    deps.log(`ready-to-merge check failed: ${err?.message ?? err}`);
  } finally {
    evaluating = false;
  }
}

function watchSnapshot(deps: PrDeps): void {
  fs.mkdirSync(PRS_DIR, { recursive: true });
  let timer: NodeJS.Timeout | null = null;
  const base = path.basename(SNAPSHOT_FILE);
  try {
    const w = fs.watch(PRS_DIR, (_ev, file) => {
      if (file && file !== base) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void evaluateReady(deps);
        void autoUpdatePass(deps);
      }, 500);
    });
    w.on("error", (err) => deps.log(`snapshot watch error: ${err.message}`));
  } catch (err: any) {
    deps.log(`could not watch ${PRS_DIR}: ${err?.message ?? err}`);
  }
}

// ---------------------------------------------------------------------------
// Launching
// ---------------------------------------------------------------------------

function launchSync(deps: PrDeps, reason: string): boolean {
  const launched = deps.spawnJob(SYNC_JOB, syncPrompt(), {
    label: reason === "manual refresh" ? "Full Sync (Manual)" : "Full Sync",
    model: syncModel(),
    agent: "my-prs-sync",
    onExit: () => {
      // Clear the "Syncing…" marker even if the agent bailed without syncing.
      void readSnapshot().then((s) => {
        if (s.syncRequestedAt) {
          delete s.syncRequestedAt;
          return writeSnapshot(s);
        }
      });
    },
  });
  if (launched) deps.log(`sync launched (${reason})`);
  return launched;
}

/** Run the oldest queued action for this PR, if its doctor isn't busy. */
async function launchNextForPr(deps: PrDeps, prId: string): Promise<boolean> {
  const job = doctorJob(prId);
  if (deps.isJobRunning(job)) return false;
  const next = (await listActions())
    .filter((a) => a.prId === prId && a.status === "queued")
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))[0];
  if (!next) return false;
  const logName = actionLogName(next.id);
  const logFile = path.join(PR_LOGS_DIR, logName);
  const launched = deps.spawnJob(job, doctorPrompt(next, logFile), {
    label: `${next.kind.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ")}${next.trigger === "auto" ? " (Auto)" : ""}`,
    agent: "pr-doctor",
    target: { type: "pr", key: prId },
    logName,
    onExit: () => void afterDoctorExit(deps, next.id, prId),
  });
  if (launched) deps.log(`pr-doctor ${next.kind} on ${prId} (action ${next.id})`);
  return launched;
}

async function afterDoctorExit(deps: PrDeps, actionId: string, prId: string): Promise<void> {
  await pauseAutoOnFailure(deps, actionId);
  const a = await getAction(actionId);
  if (a && (a.status === "queued" || a.status === "running")) {
    a.status = "failed";
    a.result = (a.result ? `${a.result}\n\n` : "") + "The agent exited without recording an outcome — see its activity log.";
    a.finishedAt = nowIso();
    if (!a.logFile) a.logFile = path.join(PR_LOGS_DIR, actionLogName(a.id));
    await saveAction(a);
  }
  await launchNextForPr(deps, prId);
}

/** An automatic update that didn't succeed pauses auto-update for that PR and tells the user. */
async function pauseAutoOnFailure(deps: PrDeps, actionId: string): Promise<void> {
  const a = await getAction(actionId);
  if (!a || a.trigger !== "auto" || a.status === "done") return;
  // Still queued/running means the agent died; afterDoctorExit marks it failed.
  const reason = (a.result ?? "the automatic update did not finish").split("\n")[0].replace(/[*_`]/g, "").slice(0, 160);
  const auto = await readAutoState();
  if (auto.paused[a.prId]) return;
  const pr = (await readSnapshot()).prs.find((p) => p.id === a.prId);
  auto.paused[a.prId] = { reason, at: nowIso(), headSha: pr?.headSha };
  await writeAutoState(auto);
  await pushNotification(
    deps,
    {
      prId: a.prId,
      kind: "auto-update-paused",
      title: `Auto-update paused for ${shortId(a.prId)}`,
      body: reason,
      url: pr?.url ?? PANEL_PRS_URL,
    },
    true,
  );
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerPrs(app: FastifyInstance, deps: PrDeps): Promise<void> {
  app.get("/api/prs", async () => payload());

  app.post("/api/prs/refresh", async () => {
    const snap = await readSnapshot();
    snap.syncRequestedAt = nowIso();
    await writeSnapshot(snap);
    const launched = launchSync(deps, "manual refresh");
    return { ok: true, launched, alreadyRunning: !launched };
  });

  app.post("/api/prs/actions", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const prIdRaw = b.prId;
    const kind = b.kind;
    const instruction = b.instruction;
    if (typeof prIdRaw !== "string" || !parsePrId(prIdRaw)) {
      reply.code(400);
      return { ok: false, error: "prId must be \"owner/repo#number\"" };
    }
    if (typeof kind !== "string" || !(ACTION_KINDS as readonly string[]).includes(kind)) {
      reply.code(400);
      return { ok: false, error: `kind must be one of ${ACTION_KINDS.join("|")}` };
    }
    if (instruction !== undefined && typeof instruction !== "string") {
      reply.code(400);
      return { ok: false, error: "instruction must be a string" };
    }
    if (kind === "instruct" && !instruction?.trim()) {
      reply.code(400);
      return { ok: false, error: "instruct needs an instruction" };
    }
    const pr = (await readSnapshot()).prs.find((p) => p.id === prIdRaw);
    if (!pr) {
      reply.code(404);
      return { ok: false, error: `PR not found: ${prIdRaw} (refresh first)` };
    }
    if ((pr.state ?? "open") !== "open") {
      reply.code(409);
      return { ok: false, error: `PR is ${pr.state}` };
    }
    // update-branch and close happen on the code host; everything else pushes to the head.
    if (pr.fromFork && kind !== "update-branch" && kind !== "close") {
      reply.code(409);
      return { ok: false, error: "head branch is in a fork; the agent won't push there" };
    }
    const { action, created } = await requestAction(pr.id, kind as ActionKind, instruction);
    const launched = await launchNextForPr(deps, pr.id);
    return { ok: true, action, created, launched };
  });

  // Per-PR auto-update switch: {prId, enabled?: boolean, resume?: true}
  app.post("/api/prs/auto", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.prId !== "string" || !parsePrId(b.prId)) {
      reply.code(400);
      return { ok: false, error: "prId must be \"owner/repo#number\"" };
    }
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") {
      reply.code(400);
      return { ok: false, error: "enabled must be a boolean" };
    }
    const auto = await readAutoState();
    if (b.enabled === false) auto.disabled[b.prId] = true;
    if (b.enabled === true) delete auto.disabled[b.prId];
    if (b.resume === true) delete auto.paused[b.prId];
    await writeAutoState(auto);
    void autoUpdatePass(deps);
    return { ok: true, enabled: !auto.disabled[b.prId], paused: auto.paused[b.prId]?.reason ?? null };
  });

  app.get<{ Params: { id: string } }>("/api/prs/actions/:id/runlog", async (req, reply) => {
    const a = await getAction(req.params.id);
    if (!a) {
      reply.code(404);
      return { error: "action not found" };
    }
    const file = path.join(PR_LOGS_DIR, actionLogName(a.id));
    return {
      active: a.status === "running" || (a.status === "queued" && deps.isJobRunning(doctorJob(a.prId))),
      events: deps.parseRunLogFile(file),
    };
  });

  app.get("/api/prs/stream", async (req, reply) => {
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write(": connected\n\n");

    let closed = false;
    let debounceTimer: NodeJS.Timeout | null = null;

    const pushUpdate = async () => {
      if (closed) return;
      try {
        reply.raw.write(`event: update\ndata: ${JSON.stringify(await payload())}\n\n`);
      } catch (err) {
        req.log.error({ err }, "failed to push prs SSE update");
      }
    };

    const scheduleUpdate = () => {
      if (closed) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void pushUpdate();
      }, 200);
    };

    // PRS_DIR for snapshot.json; ACTIONS_DIR for action records.
    const watchers: fs.FSWatcher[] = [];
    for (const dir of [PRS_DIR, ACTIONS_DIR]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const w = fs.watch(dir, () => scheduleUpdate());
        w.on("error", (err) => req.log.warn({ err, dir }, "fs.watch error"));
        watchers.push(w);
      } catch (err) {
        req.log.warn({ err, dir }, "could not watch dir");
      }
    }

    const heartbeat = setInterval(() => {
      if (!closed) reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
    }, 25_000);

    void pushUpdate();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* ignore */
        }
      }
    };
    req.raw.on("close", cleanup);
    reply.raw.on("close", cleanup);
    return reply;
  });
}

// ---------------------------------------------------------------------------
// Background sync
// ---------------------------------------------------------------------------

/**
 * Boot work of the module, and what of it the automation rules start: the
 * full sync and the status poll (rules `my-prs-sync`, `my-prs-status` —
 * scheduled from the snapshot's own timestamps, so a server restart does not
 * push the next refresh out by a whole interval), and the actions a rule may
 * take without a person. Also resumes queued actions left behind by a
 * previous server run.
 */
export async function startPrJobs(deps: PrDeps, rearm = false): Promise<void> {
  if (rearm) return;
  const rt = deps.automation;
  if (rt) {
    const busy = () => deps.isJobRunning(SYNC_JOB) || deps.isJobRunning(STATUS_JOB);
    const items = async () => (await readSnapshot()).prs.filter((p) => (p.state ?? "open") === "open").map(prItem);
    rt.registerStarter(SYNC_JOB, {
      lastRunAt: async () => {
        const at = (await readSnapshot()).syncedAt;
        return at ? Date.parse(at) : undefined;
      },
      items,
      start: () => {
        if (busy()) return { started: false, reason: "a sync or a status poll is running" };
        return launchSync(deps, "interval") ? { started: true, runId: deps.launchedRun?.(SYNC_JOB) } : { started: false, reason: "the sync could not be started" };
      },
    });
    rt.registerStarter(STATUS_JOB, {
      // The full sync refreshes the same fields: the poll is due by the younger of the two.
      lastRunAt: async () => {
        const snap = await readSnapshot();
        const at = [snap.syncedAt, snap.statusAt].filter((x): x is string => !!x).map((x) => Date.parse(x));
        return at.length ? Math.max(...at) : undefined;
      },
      items,
      start: async () => {
        if (busy()) return { started: false, reason: "a sync or a status poll is running" };
        if (!(await readSnapshot()).syncedAt) return { started: false, reason: "it waits for the first full sync" };
        if (!deps.spawnJob(STATUS_JOB, statusPrompt(), { model: statusModel(), label: "Status Poll", agent: "my-prs-status" })) return { started: false, reason: "the status poll could not be started" };
        deps.log(`status poll launched (${statusModel()})`);
        return { started: true, runId: deps.launchedRun?.(STATUS_JOB) };
      },
    });
    for (const point of Object.keys(AUTO_KINDS)) rt.registerDecision(point, prDecisionHandler(deps, point));
  }
  // Ready-to-merge notifications fire whenever a sync (or a doctor run) rewrites the snapshot.
  watchSnapshot(deps);
  await evaluateReady(deps);
  deps.log(`auto update-branch ${autoUpdateOn() ? "on" : "off (rule pr.update-branch is off, or AUTO_UPDATE_BRANCH=0)"}`);
  await autoUpdatePass(deps);

  // Actions "running" when the server last stopped lost their agent.
  for (const a of await listActions()) {
    if (a.status === "running") await afterDoctorExit(deps, a.id, a.prId);
  }
  const queuedPrs = new Set((await listActions()).filter((a) => a.status === "queued").map((a) => a.prId));
  for (const prId of queuedPrs) await launchNextForPr(deps, prId);
}

/** The module's server entry (engine/modules.ts `myPullRequests`): loaded, and its routes and timers set up, only while it is on. */
export const serverModule: ServerModule = {
  id: "myPullRequests",
  register: (app, ctx) => registerPrs(app, ctx),
  startJobs: (ctx, rearm) => startPrJobs(ctx, rearm),
  scheduleInputs: (cfg) => [cfg.schedules.myPrsSync, cfg.schedules.myPrsStatus, cfg.prs],
};
