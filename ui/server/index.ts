/**
 * UI server of the swarm.
 *
 * A small Fastify app that bridges the browser control panel and the `.swarm/`
 * state store. It reads features/config directly via the shared state helpers
 * and writes user intents into the inbox for the engine to drain.
 *
 * Run:  npx tsx index.ts      (cwd MUST be the repo root, or set SWARM_DATA_DIR)
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import fastifyStatic from "@fastify/static";
import Fastify from "fastify";

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  ROOT,
  FEATURES_DIR,
  INBOX_DIR,
  getFeature,
  listFeatures,
  saveFeature,
  nowIso,
  repoRegistry,
  enqueueIntent,
  addRepo,
  removeRepo,
  type Intent,
  type TrackerSync,
} from "../../engine/state.ts";
import { migrateIntent } from "../../engine/migrations/state.ts";
import { loadServerModules, modulesReport, type ModuleContext } from "./modules.ts";
import { enabledModules, installedModules, moduleIsStandalone, moduleOfIntent, moduleUi } from "../../engine/modules.ts";
import { ITEM_KEY_SHAPE, buildCatalog, triggerWords, type Catalog, type StartedBy } from "../../engine/automation.ts";
import { AutomationRuntime } from "./automation.ts";
import { HOOK_ROUTE, registerAutomationRoutes } from "./automation-routes.ts";
import { registerLifecycleDecisions } from "./automation-lifecycle.ts";
import { registerAgentSettings } from "./agent-settings.ts";
import { renderAll, rendererFor } from "../../engine/render.ts";
import { STAGE_ID_EXPECT, STAGE_ID_RE, pullRequestStages, stageLabel, stageOf, waitingStages, type Lifecycle } from "../../engine/lifecycle.ts";
import { TESTING_AGENT } from "../../engine/testing.ts";
import { codeHostOf } from "../../engine/codehost.ts";
import { registerConnectors } from "./connectors.ts";
import { CAPABILITIES } from "../../engine/connectors.ts";
import { SlackStatus, registerSlack, statusView } from "./slack.ts";
import { moduleProcessStates, writeModuleProcesses } from "../../engine/module-processes.ts";
import { appendAudit, auditActor, auditFile, registerAudit } from "./audit.ts";
import { registerRestart } from "./restart.ts";
import { removeInstance, writeInstance } from "../../engine/start-ports.ts";
import { HumanTrace, INBOX_ORDER, automationItems, buildInbox, inboxCounts, type InboxConnector, type InboxKind } from "./inbox.ts";
import { listConnectors } from "./connectors.ts";
import { registerSettings } from "./settings.ts";
import { registerPackRoutes } from "./packs.ts";
import { loadSources, renderValues } from "../../engine/agents.ts";
import { RunRegistry, agentDisplayName, harnessForAgent, type RunRecord, type RunTarget } from "./runs.ts";
import { LifecycleDispatcher, cliFailure, engineCli, runAndWait, type StepSpec, type TickSummary } from "./dispatch.ts";
import {
  ConfigError,
  MODULES,
  dataDirEnv,
  loadConfig,
  loadConfigDetailed,
  automationOf,
  maxConcurrentStepsOf,
  moduleEnabled,
  resolveSecret,
  secretTemplateName,
  onConfigChange,
  publicConfig,
  scheduleOf,
  serverEnv,
  lifecycleOfConfig,
  stageAgentsOf,
  useLastGoodConfig,
  watchConfig,
  type ScheduleJob,
  type SwarmConfig,
  statusMapOf,
  trackerLabel,
} from "../../engine/config.ts";
import { getHarness, hasHarness, harnessEntrySecrets, harnessOf, listHarnesses, type HarnessAdapter } from "./harness/index.ts";
import { parseRunLogFile, type ActivityEvent } from "./run-log.ts";
import { clearScheduled, describeSchedule, every, loadSyncSchedule, syncSchedule, syncWindowOpen } from "./schedule.ts";
import { EVIDENCE_DIR, renderReportMarkdown } from "../../engine/testing.ts";
import { getRun, isRunId, listRuns } from "../../engine/ondemand.ts";
import { recoverNow, startRecovery } from "./recovery.ts";
import { buildFlow, listFlows } from "./flows.ts";
import { TraceStore } from "./trace-store.ts";
import { registerTraceRoutes } from "./trace-routes.ts";
import { lifecycleOf } from "./workflow-view.ts";
import {
  allowedHosts,
  allowedOrigins,
  devClientUrl,
  isLoopbackAddress,
  wasForwarded,
  loadOrCreateServerToken,
  serverHost,
  serverPort,
  serverUrl,
  sessionCookieValue,
  setByEnvironment,
  tokenCookieName,
  tokenFile,
  tokenMatches,
} from "../../engine/server-config.ts";

const execFileP = promisify(execFile);

/**
 * The repo checkout (engine/, agents/, packs/) — where the engine CLI and the
 * headless agents must run. Distinct from ROOT, which only says where `.swarm/`
 * lives (SWARM_DATA_DIR); children get it — under that name and its earlier
 * one, SWARM_ROOT — so both agree on the data directory.
 */
const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CHILD_ENV = { ...process.env, ...dataDirEnv(ROOT) };

/** Every headless agent run goes through this registry (Agents tab, single-flight, stop). */
const runs = new RunRegistry(path.join(ROOT, ".swarm"), REPO_DIR, CHILD_ENV);
// A run the engine's missing-capability policy does not allow is not started (runs.ts `launchRefusal`); say so once per agent and reason.
runs.onRefused((agent, reason, o) => app.log.warn(`[runs] ${o.name} not started — ${reason}`));

/** `engine/cli.ts` as a function returning its JSON output (used for the per-feature dispatch decision). */
const engineGate = engineCli("engine/cli.ts", { cwd: REPO_DIR, env: CHILD_ENV });

/** The agent that owns a stage, from config `workflow.stages` (undefined for human gates and terminal stages). */
const stageAgent = (stage: string): string | undefined => stageAgentsOf(currentConfig())[stage];
/** The agent that runs on-demand test rounds and on-demand runs. */
const ON_DEMAND_AGENT = TESTING_AGENT;
/** The lifecycle in effect (config `workflow`), read fresh so a workflow edit applies to the next step without a restart. */
const currentLifecycle = (): Lifecycle => lifecycleOfConfig(currentConfig());

/** Stage agents already reported as having no definition, so each is logged once until it is fixed. */
const undefinedAgents = new Set<string>();

/**
 * Whether a lifecycle step may be run as `agent`: it must have a definition
 * the harness can run it with. `workflow.stages.<stage>.agent` is free text
 * in the config; an id with no definition file would otherwise be launched
 * without `--agent`, i.e. with no tool allowlist and no MCP server, and
 * told to follow a file that does not exist. Such a step is refused — by the
 * tick, the Trigger button and recovery alike — and the feature stays where
 * it is until the definition exists or the config names another agent.
 */
function canRunAgent(agent: string): boolean {
  const swarmDir = path.join(ROOT, ".swarm");
  let ok = false;
  try {
    // Judged for the harness that would run this agent, not for the default one.
    ok = getHarness(harnessForAgent(swarmDir, REPO_DIR, CHILD_ENV, agent)).hasAgentDefinition({ swarmDir, repoDir: REPO_DIR }, agent);
  } catch {
    ok = false;
  }
  if (ok) undefinedAgents.delete(agent);
  else if (!undefinedAgents.has(agent)) {
    undefinedAgents.add(agent);
    app.log.warn(`[dispatch] agent '${agent}' has no definition (agents/${agent}.md, or an enabled pack's) — steps for it are not started. Add the definition or change workflow.stages.`);
  }
  return ok;
}

/** Stage agents of a config that have no definition, as config warnings ("workflow.stages.<stage>.agent: …"). */
function undefinedStageAgents(cfg: Parameters<typeof stageAgentsOf>[0]): string[] {
  return Object.entries(stageAgentsOf(cfg))
    .filter(([, agent]) => !canRunAgent(agent))
    .map(([stage, agent]) => `workflow.stages (${stage}): the agent '${agent}' has no agent definition (agents/${agent}.md, or an enabled pack's) — features in this stage will not be worked`);
}

/**
 * Write the harness's agent and command files from the canonical sources
 * (agents/, commands/, the enabled packs) and the config. They are build
 * artefacts: rendered at start, whenever the config changes (connectors,
 * packs, tier map, projects all show in them) and when a definition is saved.
 * A problem is logged, never fatal: a run renders its own agent again at launch.
 *
 * The files go into the checkout (REPO_DIR), not the data directory: Claude
 * Code reads agent and command files from the directory a run starts in, and
 * that must be the checkout (the engine CLI lives there). Two data
 * directories served from one checkout therefore share these files; each run
 * writes its own agent's file from its own config just before it starts
 * (harness/claude-code.ts `ensureAgentFile`), the command files are those of
 * the last render. Use one checkout per data directory.
 */
function renderHarnessFiles(cfg: SwarmConfig, why: string): void {
  try {
    // Every harness that runs agents from files gets them, not only the default one: an agent may name
    // another harness, or fall back to it. A harness that takes its prompts inline has nothing to render.
    const preferred = hasHarness(cfg.harness.default) ? cfg.harness.default : getHarness().id;
    const ids = [...new Set([preferred, ...listHarnesses().map((h) => h.id)])].filter((id) => rendererFor(id));
    for (const harness of ids) {
      const r = renderAll({ root: REPO_DIR, config: cfg, configRoot: ROOT, harness });
      for (const p of r.problems) app.log.warn(`[render] ${p}`);
      if (r.written.length || r.removed.length) app.log.info(`[render] ${why}: ${r.written.length} file(s) written, ${r.removed.length} removed, ${r.unchanged.length} unchanged (${harness})`);
    }
  } catch (err: any) {
    app.log.error(`[render] ${why}: ${err?.message ?? err}`);
  }
}

/** Run git in a repo and capture stdout (empty string on failure). */
async function git(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): Promise<string> {
  try {
    const { stdout } = await execFileP("git", args, { cwd, maxBuffer });
    return stdout;
  } catch {
    return "";
  }
}

/** A repo's default branch: the configured `projects[].defaultBranch`, else detected from the checkout (origin/HEAD → master → main). */
async function defaultBranch(repoPath: string, configured?: string): Promise<string> {
  if (configured) return configured;
  const head = (await git(repoPath, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
  if (head) return head.replace(/^origin\//, "");
  for (const b of ["master", "main"]) {
    if ((await git(repoPath, ["rev-parse", "--verify", "--quiet", b])).trim()) return b;
  }
  return "master";
}

const DIFF_CAP = 400_000; // chars; guard against giant diffs

/** Build the per-repo diff payload for a feature from its `work` entries. */
async function featureDiff(key: string) {
  const feature = await getFeature(key);
  if (!feature) return { error: "feature not found", repos: [] as any[] };
  const byName = new Map(repoRegistry().map((r) => [r.name, r]));
  const repos = [];
  for (const w of feature.work ?? []) {
    const cfgRepo = byName.get(w.repo);
    const repoPath = cfgRepo?.path;
    const entry: any = {
      repo: w.repo,
      branch: w.branch ?? null,
      prUrl: w.prUrl ?? null,
      githubRepo: cfgRepo?.githubRepo ?? null,
    };
    if (!repoPath) {
      entry.error = "no local path registered for this repo (projects[].path in .swarm/config.local.json)";
    } else if (!w.branch) {
      entry.error = "no branch recorded yet";
    } else if (!(await git(repoPath, ["rev-parse", "--verify", "--quiet", w.branch])).trim()) {
      entry.error = `branch '${w.branch}' not found in ${repoPath}`;
    } else {
      const base = await defaultBranch(repoPath, cfgRepo?.defaultBranch);
      entry.base = base;
      entry.stat = (await git(repoPath, ["diff", "--stat", `${base}...${w.branch}`])).trim();
      const raw = await git(repoPath, ["diff", `${base}...${w.branch}`]);
      entry.truncated = raw.length > DIFF_CAP;
      entry.diff = entry.truncated ? raw.slice(0, DIFF_CAP) + "\n… (diff truncated)\n" : raw;
    }
    repos.push(entry);
  }
  return { key, repos };
}

/**
 * Apply queued intents immediately so UI actions (answer/approve/park/stop/…)
 * take effect at once instead of waiting for the next swarm tick. The agents
 * that *advance* a feature are started by the tick (or the Trigger button) —
 * this only applies the deterministic state mutations.
 */
/** Run an engine CLI command with `stdin`; resolves with its exit code and output. */
function runCliStdin(args: string[], stdin: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn("npx", ["tsx", "engine/cli.ts", ...args], { cwd: REPO_DIR, env: CHILD_ENV });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    p.on("error", (err) => resolve({ code: 1, stdout, stderr: String(err) }));
    p.stdin.end(stdin);
  });
}

/**
 * Create the tracker issue for a local task (task-tracker-creator). Skipped while a
 * lifecycle step holds the feature — re-keying mid-step would break that run; the
 * tick's `issue-creates` pass retries once it's free.
 */
function spawnIssueCreate(key: string): boolean {
  if (runs.isRunning(`step:${key}`)) return false;
  return automation.fireSync("task-tracker-creator", { event: "issue.create_requested", item: { kind: "work-item", key } }).started;
}

function launchIssueCreate(key: string): RunRecord | null {
  if (runs.isRunning(`step:${key}`)) return null;
  const run = runs.launch({
    name: `issue-create:${key}`,
    kind: "job",
    label: "Create Tracker Issue",
    agent: "task-tracker-creator",
    target: { type: "feature", key },
    model: jobModel("issueCreate"),
    prompt: [
      `Run the swarm's task-tracker-creator for local task ${key} ONLY, following it exactly. cwd is the repo root.`,
      `Start with: npx tsx engine/cli.ts claim-issue-create ${key} --by task-tracker-creator  — if it refuses, print why and stop.`,
      `Create exactly ONE tracker issue (check for an existing one first), attach open PRs, then link it with engine link-issue. Do not touch code or other issues. Then stop.`,
    ].join(" "),
  });
  return run;
}

function applyIntentsNow(): Promise<void> {
  return new Promise((resolve) => {
    const p = spawn("npx", ["tsx", "engine/cli.ts", "apply-intents"], {
      cwd: REPO_DIR, env: CHILD_ENV,
      stdio: "ignore",
    });
    p.on("close", () => resolve());
    p.on("error", () => resolve()); // best-effort; the next tick will catch up
  });
}

/**
 * Trigger = run one real step for ONE feature. We launch a headless Claude Code
 * run scoped to that single key: it acts as whichever specialist owns the
 * feature's current stage (per agents/*.md), using the connected services,
 * and writes all state back through the engine CLI. The post-analysis gate is
 * still enforced, so a triggered analyst run is read-only externally and never
 * implements without a prior human approval.
 *
 * Manual mode: nothing runs autonomously; this fires only when the user clicks
 * Trigger. One run per key at a time.
 */

function stepLogPath(key: string): string {
  return path.join(ROOT, ".swarm", "logs", `step-${key}.log`);
}

/**
 * Carry out the user's pending directives for a feature (the "Instruct the
 * agents" feature). This agent TAKES ACTION (edit code / git / state) — scoped
 * to the one feature, with guardrails. Logs to directive-<key>.log.
 */
function spawnDirective(key: string): void {
  const prompt = [
    `You are carrying out the user's instruction(s) for swarm feature ${key}. cwd is the repo root.`,
    `Run: npx tsx engine/cli.ts feature ${key}  — read its analysis, repos, work[] (branch/worktree), and directives[].`,
    `For EACH directive with status "pending", DO what it says, scoped to THIS feature only.`,
    `You may edit code in the feature's worktrees, run git locally, and change feature state via the engine CLI`,
    `(e.g. to remove a repo from scope: npx tsx engine/cli.ts drop-repo ${key} <repoName>, then clean up its local worktree/branch with git worktree remove + git branch -D).`,
    `GUARDRAILS: stay within feature ${key}; do NOT push, open/merge PRs, or delete REMOTE branches unless the instruction explicitly says so; prefer reversible local actions; never touch other features.`,
    `When done, record the outcome by merging the directive by id:`,
    `echo '{"directives":[{"id":"<id>","result":"<markdown: what you did>","status":"done","finishedAt":"<ISO now>"}]}' | npx tsx engine/cli.ts patch ${key}`,
    `(use status "failed" with a result explaining why if you could not safely do it). Then stop.`,
  ].join(" ");
  runs.launch({
    name: `directive:${key}`,
    kind: "directive",
    label: "Carry Out Instruction",
    agent: "directive-runner",
    target: { type: "feature", key },
    prompt,
  });
}

/**
 * Answer the user's pending inquiries for a feature (the "Ask the agents"
 * feature). This is a SIDE conversation: it must NOT change the feature's stage
 * or implement anything — just read the code/analysis and write answers. Runs
 * headless, logging to a separate ask-<key>.log so it never disturbs the
 * lifecycle activity feed.
 */
function spawnAnswerInquiry(key: string): void {
  const prompt = [
    `You are answering the user's implementation question(s) about swarm feature ${key}. cwd is the repo root.`,
    `Run: npx tsx engine/cli.ts feature ${key}  — read its analysis, repos, work[] (branch/worktree), and inquiries[].`,
    `For EACH inquiry with status "pending", research the ANSWER grounded in the real code:`,
    `use the repo worktrees in work[] (or the checkout paths printed by 'npx tsx engine/cli.ts repos', or the code-host tools this run was given: codehost.code.read, codehost.pr.read) to inspect actual files, diffs, schema, etc.`,
    `Be concrete and cite file paths. If uncertain, say so.`,
    `Write each answer back by merging the inquiry by id:`,
    `echo '{"inquiries":[{"id":"<id>","answer":"<markdown answer>","status":"answered","answeredAt":"<ISO now>"}]}' | npx tsx engine/cli.ts patch ${key}`,
    `CRITICAL: do NOT change the feature's stage, do NOT edit code, do NOT open PRs. Answer only, then stop.`,
  ].join(" ");
  runs.launch({
    name: `ask:${key}`,
    kind: "ask",
    label: "Answer Questions",
    agent: "inquiry-answerer",
    target: { type: "feature", key },
    prompt,
  });
}

/**
 * A run log as the activity feed a log view shows: redacted like the run's
 * trace (the stored secrets, and credentials by how they are written), so the
 * log view shows nothing the trace hides.
 */
function shownRunLog(file: string, parent?: string, harness?: HarnessAdapter): ActivityEvent[] {
  return parseRunLogFile(file, parent, harness, traces.logRedactor());
}

/** Every text of a value read from run logs (a hand-off timeline: briefs, summaries), redacted like the trace. */
function redactTexts<T>(value: T): T {
  const r = traces.logRedactor();
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return r.text(v);
    if (v === null || typeof v !== "object" || depth > 40) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, depth + 1)]));
  };
  return walk(value, 0) as T;
}

/** Parse the latest lifecycle-step log for a feature into a readable activity feed. */
function parseRunLog(key: string): ActivityEvent[] {
  const run = runs.latest(`step:${key}`);
  return shownRunLog(run?.logFile ?? stepLogPath(key), undefined, harnessOf(run));
}

/**
 * The run for one lifecycle step: `agent` (the owner of `stage`, from config
 * `workflow.stages`) works feature `key` once. Used by the tick's dispatch
 * and by the Trigger button alike.
 */
function stepSpec(key: string, stage: string, agent: string, by?: StartedBy): StepSpec {
  const lc = currentLifecycle();
  const budgetUsd = stageOf(lc, stage)?.budgetUsd;
  // Where an agent has nothing to do: what waits on the person, and the fixed stages.
  const handsOff = [...waitingStages(lc).filter((s) => s !== "blocked"), "backlog", "blocked", "done", "canceled", "failed"].join(", ");
  return {
    name: `step:${key}`,
    kind: "step",
    label: `Lifecycle Step (${stageLabel(lc, stage)})`,
    agent,
    target: { type: "feature", key },
    stage,
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(by ? { startedBy: by } : {}),
    prompt: [
      `Run ONE step of the swarm's lifecycle for feature ${key} only, as the ${agent}, following its agent definition exactly. cwd is the repo root.`,
      `First run: npx tsx engine/cli.ts feature ${key}  — note its "stage" (expected: ${stage}).`,
      `CRITICAL: respect the gate — if the stage is one your definition does not own, or is one of ${handsOff}, do nothing and stop.`,
      `Use the MCP tools your definition prescribes.`,
      `Write ALL state changes via "npx tsx engine/cli.ts" (feature/patch/set-stage/log). The engine state is the hand-off: the server starts the next specialist from the stage you leave the feature in, so do not message or start other agents.`,
      `Do exactly one step for ${key} and stop. Do NOT touch any other feature.`,
    ].join(" "),
  };
}

/**
 * Run one step for one feature now (the Trigger button, a new local task).
 * The engine decides, exactly as it does for a tick (`engine/cli.ts gate`):
 * a human gate, a terminal stage, a live lease or an agent whose required
 * capabilities are not connected starts nothing, and the reason comes back —
 * for a missing capability it is also on the feature (`hold`).
 */
async function spawnStepForKey(key: string): Promise<{ launched: boolean; reason?: string }> {
  if (runs.isRunning(`step:${key}`)) return { launched: false, reason: "a step for this feature is already running" };
  let row: { stage?: string; nextAgent?: string | null; reason?: string };
  try {
    row = (await engineGate(["gate", key])) as typeof row;
  } catch (err: any) {
    return { launched: false, reason: String(err?.message ?? err) };
  }
  const agent = row?.nextAgent;
  if (!agent || !row.stage) return { launched: false, reason: row?.reason ?? "nothing for an agent to do in this stage" };
  // No definition: never run a step without its tool allowlist.
  if (!canRunAgent(agent)) return { launched: false, reason: `agent '${agent}' has no definition (workflow.stages)` };
  if (runs.launch(stepSpec(key, row.stage, agent)) !== null) return { launched: true };
  return { launched: false, reason: runs.lastRefusal(agent) ?? "a step for this feature is already running" };
}

/**
 * Flush pending tracker write-backs (status moves, claim assignments) for one
 * feature now, instead of waiting for the next tick/pr-sync pass. Follows
 * agents/tracker-sync.md. Returns whether a run started.
 */
function spawnTrackerSync(key: string): boolean {
  // A write-back is the rule `tracker-sync` (event: a write-back was queued): it starts the run, asks first, or — paused — leaves it queued.
  return automation.fireSync("tracker-sync", { event: "tracker.write_back_queued", item: { kind: "work-item", key } }).started;
}

/** The tracker-sync run itself (the starter of the rule above, and of "Run" on an ask-first item). */
function launchTrackerSync(key: string): RunRecord | null {
  const prompt = [
    `Run ONE pass of the swarm's tracker-sync, following your agent definition exactly, for feature ${key} ONLY. cwd is the repo root.`,
    `Run: npx tsx engine/cli.ts tracker-pending  — if it does not list ${key}, do nothing and stop (there is no write-back, or it is held for the person). The row is the feature's trackerSync.`,
    `Otherwise apply it to the tracker issue with the capability \`tracker.issue.update\`: when trackerSync.transition is set, perform that transition; otherwise move the issue to the status trackerSync.target; and assign it to the user if trackerSync.assignToMe. Your agent definition names the tool and how this tracker expects it. Then record the outcome with engine patch as the agent prescribes.`,
    `Do NOT change the feature's stage or touch code. Then stop.`,
  ].join(" ");
  const run = runs.launch({
    name: `tracker-sync:${key}`,
    kind: "tracker-sync",
    // Mechanical tracker write-back: a small model costs ~$0.02/run vs ~$0.53 on the largest.
    model: jobModel("trackerSync"),
    label: "Sync Tracker Status",
    agent: "tracker-sync",
    target: { type: "feature", key },
    prompt,
  });
  return run;
}

// ---------------------------------------------------------------------------
// Background PR jobs — internal timers (no external cron). Each fires a single
// bounded headless agent run that scans ALL features and acts. A per-job lock
// prevents overlapping runs if one takes longer than the interval.
// ---------------------------------------------------------------------------

/**
 * The config for a job launch or a (re-)arm. An invalid config file must not
 * take the server down, so this falls back to the last config that loaded.
 */
/** The config as loaded at start (this first load is also what migrates a pre-schema file). An invalid file stops the start. */
const BOOT_CONFIG = loadConfigDetailed();
// From here on a config file that turns invalid keeps the last good config for
// every reader in this process (repo registry, module settings, run budgets);
// the watcher logs the problem and GET /api/config reports it.
useLastGoodConfig(true);
let lastGoodConfig: SwarmConfig = BOOT_CONFIG.config;
function currentConfig(): SwarmConfig {
  try {
    lastGoodConfig = loadConfig();
  } catch {
    /* keep the last good one; the watcher reports the problem */
  }
  return lastGoodConfig;
}

/** The non-fatal findings of the config as it is on disk now (none while the file cannot be read: the watcher reports that). */
function configWarnings(): string[] {
  try {
    return loadConfigDetailed().warnings;
  } catch {
    return [];
  }
}

/** Model for a job's agent run: config `schedules.<job>.model`, or its env override (see SCHEDULE_ENV). */
/**
 * Run traces: the normalised event stream of every run (./trace.ts), stored
 * under `.swarm/traces/` and kept up to date with the run's log.
 */
const traces = new TraceStore({
  swarmDir: path.join(ROOT, ".swarm"),
  getRun: (id) => runs.get(id),
  allRuns: () => runs.all(),
  harnessOf: (r) => harnessOf(r),
  config: () => {
    try {
      return currentConfig();
    } catch {
      return null;
    }
  },
  // A run on a harness-provided connector is given the harness's own entry of that server: its credentials are scrubbed like the swarm's own.
  harnessSecrets: (cfg) => harnessEntrySecrets(cfg.connectors ?? {}, { swarmDir: path.join(ROOT, ".swarm"), repoDir: REPO_DIR }, CHILD_ENV),
});
// What a failed run said as it ended is kept on its record as the trace keeps it: without the secrets.
runs.redactReasonsWith((s) => traces.logRedactor().text(s));
runs.onLaunch((run, launch) => traces.recordLaunch(run.id, launch));
runs.onRunEnd((run) => traces.runEnded(run.id));

/**
 * Gates and questions as steps of the run that raised them: a request when
 * one appears, the answer when it is decided (./inbox.ts). Brought up to
 * date whenever a work item changes, a run ends or a decision is sent; the
 * ledger next to the traces keeps a restart from writing anything twice.
 */
const humanTrace = new HumanTrace({
  file: path.join(ROOT, ".swarm", "traces", "human.json"),
  append: (runId, body) => traces.append(runId, body),
  actor: (by) => (by === "ui" || by === "human" || by === "user" ? auditActor(ROOT) : by),
});
let humanSyncTimer: NodeJS.Timeout | null = null;
async function syncHumanTrace(): Promise<void> {
  try {
    humanTrace.sync(await listFeatures(), runs.list(300), lifecycleOfConfig(currentConfig()));
  } catch {
    /* tried again at the next change */
  }
}
function scheduleHumanSync(): void {
  if (humanSyncTimer) return;
  humanSyncTimer = setTimeout(() => {
    humanSyncTimer = null;
    void syncHumanTrace();
  }, 300);
  humanSyncTimer.unref();
}
runs.onRunEnd(() => scheduleHumanSync());
try {
  fs.mkdirSync(FEATURES_DIR, { recursive: true });
  fs.watch(FEATURES_DIR, () => scheduleHumanSync())
    .on("error", () => undefined)
    .unref();
} catch {
  /* without the watcher the sync still runs when a run ends, a decision is sent and the inbox is read */
}
scheduleHumanSync();
// A secret or a connector added in Settings is taken out of what is traced from then on, not after a delay.
onConfigChange(() => traces.invalidateSecrets());
traces.start();

// ---------------------------------------------------------------------------
// Automation — what starts each job and agent, and which decisions are made
// without a person (engine/automation.ts, ./automation.ts). The timers that
// used to be set here, and the runs that were chained in code, are rules now.
// ---------------------------------------------------------------------------

let catalogCache: { key: string; catalog: Catalog } | null = null;
/** Everything that can be started or decided in this process: the modules it was started with, the agents in use, the lifecycle's stages. */
function automationCatalog(): Catalog {
  const cfg = currentConfig();
  const key = JSON.stringify([cfg.workflow, cfg.packs]);
  if (catalogCache?.key === key) return catalogCache.catalog;
  let agents: ReturnType<typeof loadSources>["agents"] = [];
  try {
    agents = loadSources(REPO_DIR, cfg).agents;
  } catch {
    /* a pack that cannot be read is reported by the renderer */
  }
  const catalog = buildCatalog({
    agents,
    stages: lifecycleOfConfig(cfg).stages,
    modules: installedModules(),
    moduleOn: (id) => bootModule(id),
    agentTitle: (id) => agentDisplayName(id),
    isWriteCapability: (c) => CAPABILITIES[c]?.write === true,
  });
  catalogCache = { key, catalog };
  return catalog;
}

const automation = new AutomationRuntime({
  swarmDir: path.join(ROOT, ".swarm"),
  automation: () => {
    const cfg = currentConfig();
    return (automationCache?.cfg === cfg ? automationCache : (automationCache = { cfg, value: automationOf(cfg) })).value;
  },
  catalog: automationCatalog,
  stageIds: () => lifecycleOfConfig(currentConfig()).stages.filter((st) => st.kind === "agent").map((st) => st.id),
  log: (msg) => app.log.info(`[automation] ${msg}`),
  features: () => listFeatures(),
  // An automatic decision is an audit event like a person's: the actor is the rule.
  audit: (e) =>
    appendAudit(ROOT, {
      at: new Date().toISOString(),
      actor: `automation${e.target.rule ? `:${e.target.rule}` : ""}`,
      via: "local",
      action: e.action,
      target: e.target,
      status: e.ok ? 200 : 500,
      ok: e.ok,
      changed: [],
      // The facts the rule evaluated: its conditions, each with what it found (never a secret: they are read from the item).
      ...(e.facts?.length ? { facts: e.facts.map((c) => ({ id: c.id, label: c.label.slice(0, 200), value: c.value.slice(0, 200), ok: c.ok })) } : {}),
    }),
  secret: (template) => {
    try {
      const name = secretTemplateName(template);
      return name ? resolveSecret(name, { root: ROOT }) : "";
    } catch {
      return "";
    }
  },
  slackScopes: () => slackStatus.get()?.scopes,
  slackUser: () => (moduleEnabled(currentConfig(), "slack") ? (currentConfig().slack?.user?.id ?? slackStatus.get()?.userId) : undefined),
  title: (id) => automationCatalog().startables.find((x) => x.id === id)?.title ?? id,
});
let automationCache: { cfg: SwarmConfig; value: ReturnType<typeof automationOf> } | null = null;
runs.onRunEnd((run) => void automation.runEnded(run).catch((err) => app.log.warn(`[automation] after run ${run.id}: ${err?.message ?? err}`)));
onConfigChange(() => {
  catalogCache = null;
  automation.invalidate();
  automation.start();
});

const jobModel = (job: ScheduleJob) => scheduleOf(currentConfig(), job).model;
/**
 * Cadence of a job: config `schedules.<job>.interval` or its env override,
 * else `fallbackMs`. 0 (or negative) disables the job.
 */
function jobIntervalMs(job: ScheduleJob, fallbackMs: number): number {
  const ms = scheduleOf(currentConfig(), job).intervalMs;
  return Number.isNaN(ms) ? fallbackMs : ms;
}

/** Parse a duration like "15m", "1h", "30s", or a plain ms number. NaN if bad. */
function parseInterval(s: string | undefined): number {
  if (s === undefined) return NaN;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/.exec(s);
  if (!m) return NaN;
  const n = Number(m[1]);
  switch (m[2]) {
    case "h": return n * 60 * 60 * 1000;
    case "m": return n * 60 * 1000;
    case "s": return n * 1000;
    default: return n; // "ms" or unitless
  }
}

interface JobOptions {
  /** Log file name under .swarm/logs (default: run-<id>.log). */
  logName?: string;
  /** Called once the run exits (or fails to start), with its final record. */
  onExit?: (run: RunRecord) => void;
  /** Model alias/id for this run (e.g. "haiku" for mechanical jobs); default = CLI default. */
  model?: string;
  /** What the run is for, for the Agents tab. */
  target?: RunTarget;
  label?: string;
  agent?: string;
}

/**
 * Spawn a bounded headless agent for a background job; single-flight per job.
 * Returns false when a run with the same job name is still going (skipped).
 */
function spawnJob(job: string, prompt: string, opts: JobOptions = {}): boolean {
  const run = runs.launch({
    name: job,
    kind: "job",
    label: opts.label ?? job,
    agent: opts.agent,
    target: opts.target ?? { type: "global" },
    model: opts.model,
    logName: opts.logName,
    prompt,
    onExit: (run) => opts.onExit?.(run),
  });
  return run !== null;
}

/** Merged-PR and tracker finisher. Follows agents/pr-sync.md. */
function runPrSyncJob(): boolean {
  return spawnJob(
    "pr-sync",
    [
      "Run ONE bounded pass of the swarm's PR-sync job, following your agent definition exactly. cwd is the repo root.",
      "List features with: npx tsx engine/cli.ts features.",
      "For every feature in a stage that holds it for its pull requests (your definition lists them) with open PRs: refresh each repo's prStatus from the code host; if ALL PRs are merged, hand it on to the stage your definition names for it (the engine queues the tracker status move).",
      "Then flush every pending tracker write-back listed by `npx tsx engine/cli.ts tracker-pending`, as step 4 of your definition describes.",
      "Write all state via npx tsx engine/cli.ts (patch/set-stage/log). Do not touch code. One pass, then stop.",
    ].join(" "),
    { label: "Merged PRs → Testing, Tracker Sync", agent: "pr-sync", target: { type: "global" }, model: jobModel("prSync") }
  );
}

/** Hourly conflict monitor. Follows agents/pr-conflict-monitor.md. */
function runPrConflictJob(): boolean {
  return spawnJob(
    "pr-conflicts",
    [
      "Run ONE bounded pass of the swarm's PR conflict monitor, following your agent definition exactly. cwd is the repo root.",
      "List features with: npx tsx engine/cli.ts features.",
      "For every feature in a stage that holds it for its pull requests (your definition names them) with an open PR (prStatus open/changes_requested): check whether its branch conflicts with the repo's default branch.",
      "If it conflicts, rebase onto origin/<default> in the feature's worktree, resolve conflicts safely (guided by analysis; never blindly discard code), re-run that repo's build/tests, then push with --force-with-lease.",
      "If a conflict is NOT safe to auto-resolve, abort the rebase, append a blocking question describing it, move the feature to the question stage your definition names, and stop for that feature.",
      "Write all state via npx tsx engine/cli.ts. One pass across features, then stop.",
    ].join(" "),
    { label: "Check Open PRs For Conflicts", agent: "pr-conflict-monitor", target: { type: "global" }, model: jobModel("prConflict") }
  );
}

// ---------------------------------------------------------------------------
// Lifecycle tick — a deterministic server loop (see ./dispatch.ts): one small
// discovery run, then the engine decides (`apply-intents`, `next`) and every
// feature with a next agent gets its own `step:<KEY>` run, at most
// `runs.maxConcurrentSteps` at a time. Runs on config `schedules.tick.interval`
// (env TICK_INTERVAL_MS overrides; default 15m; "0" disables it), on
// POST /api/tick, and from `npm run tick` / the /swarm-tick command.
// ---------------------------------------------------------------------------

/** The discovery run: list tracker issues and hand them to `engine/cli.ts reconcile`. Nothing else. */
function discoverySpec(): StepSpec {
  return {
    name: "discovery",
    kind: "job",
    label: "Discover Tracker Issues",
    agent: "tracker-discovery",
    target: { type: "global" },
    prompt: [
      "Run ONE discovery pass as the swarm's tracker-discovery agent, following your agent definition exactly. cwd is the repo root.",
      "List the tracker issues your definition names, as config.tracker says, and pipe them to `npx tsx engine/cli.ts reconcile` exactly as your definition's hand-over step writes the command. READ-ONLY on the tracker.",
      "If the tracker is unavailable, do NOT reconcile. Do not apply intents, sync statuses, or start or message any other agent. One pass, then stop.",
    ].join(" "),
  };
}

const lifecycle = new LifecycleDispatcher({
  cli: engineCli("engine/cli.ts", { cwd: REPO_DIR, env: CHILD_ENV }),
  launcher: runs,
  maxConcurrent: () => maxConcurrentStepsOf(currentConfig()),
  // Discovery is the rule "tracker-discovery, after tick": the first step of every tick, unless that rule is off.
  discovery: () => {
    const go = automation.inline("tracker-discovery", "tick");
    if (!go.run) app.log.info(`[tick] discovery skipped — ${go.reason}`);
    return go.run ? { ...discoverySpec(), startedBy: go.by } : null;
  },
  // The discovery run has a cost cap of its own; this only stops a hung run from holding the tick.
  discoveryTimeoutMs: 15 * 60 * 1000,
  // A stage whose rule is set to "manual" is not dispatched: its items wait for Trigger.
  step: (row) => (automation.stageAutomatic(row.stage) && canRunAgent(row.nextAgent as string) ? stepSpec(row.key, row.stage, row.nextAgent as string, { kind: "stage", rule: `stage:${row.stage}` }) : null),
  trackerSync: spawnTrackerSync,
  issueCreate: spawnIssueCreate,
  log: (msg) => app.log.info(`[tick] ${msg}`),
});

let lastTick: { at: string; summary: TickSummary } | null = null;

/** Run one lifecycle tick (single-flight: joins the tick in progress, if any). */
function runTick(opts: { discover?: boolean } = {}): Promise<TickSummary> {
  return lifecycle.tick(opts).then(async (summary) => {
    lastTick = { at: new Date().toISOString(), summary };
    // What runs "after tick", and the decisions on what the tick left waiting.
    await automation.finished("tick").catch((err) => app.log.warn(`[automation] after tick: ${err?.message ?? err}`));
    await automation.evaluate();
    return summary;
  });
}

/**
 * Discovery only: refresh the work items from the tracker WITHOUT applying
 * intents, flushing write-backs or dispatching any specialist — safe to run
 * while the autonomous tick is off. For the optional modules (`runDiscovery`).
 */
function runDiscoveryOnly(opts: { label?: string; onExit?: () => void } = {}): boolean {
  const run = runs.launch({ ...discoverySpec(), ...(opts.label ? { label: opts.label } : {}), onExit: () => opts.onExit?.() });
  return run !== null;
}

/**
 * The server's own jobs, as what the automation rules start. When each runs
 * is its rule (`automation.rules`: tick, pr-sync, pr-conflict-monitor, …);
 * nothing here sets a timer.
 */
function registerCoreStarters(): void {
  automation.registerStarter("tick", {
    start: () => {
      if (lifecycle.ticking) return { started: false, reason: "a tick is already running" };
      void runTick().catch((err) => app.log.warn(`[jobs] tick failed: ${err?.message ?? err}`));
      return { started: true };
    },
  });
  automation.registerStarter("tracker-discovery", {
    inlineAfter: ["tick"],
    runNames: ["discovery"],
    start: () => (runDiscoveryOnly() ? { started: true } : { started: false, reason: runs.lastRefusal("tracker-discovery") ?? "a discovery run is already going" }),
  });
  const job = (name: string, agent: string, run: () => boolean) =>
    automation.registerStarter(agent, {
      runNames: [name],
      start: () => (run() ? { started: true, runId: runs.running().find((r) => r.name === name)?.id } : { started: false, reason: runs.lastRefusal(agent) ?? "it is already running" }),
    });
  job("pr-sync", "pr-sync", runPrSyncJob);
  job("pr-conflicts", "pr-conflict-monitor", runPrConflictJob);
  const forItem = (agent: string, launch: (key: string) => RunRecord | null) =>
    automation.registerStarter(agent, {
      start: ({ item }) => {
        if (!item?.key) return { started: false, reason: "it runs for one work item: none was named" };
        const run = launch(item.key);
        return run ? { started: true, runId: run.id } : { started: false, reason: runs.lastRefusal(agent) ?? "a run for this work item is already going" };
      },
    });
  /** Change the pending write-back of a work item (the person released or dismissed it). */
  const writeBack = async (key: string | undefined, change: (sync: TrackerSync) => void): Promise<void> => {
    const f = key ? await getFeature(key) : null;
    if (!f?.trackerSync || f.trackerSync.status !== "pending") return;
    change(f.trackerSync);
    await saveFeature(f);
  };
  automation.registerStarter("tracker-sync", {
    start: ({ item }) => {
      if (!item?.key) return { started: false, reason: "it runs for one work item: none was named" };
      const run = launchTrackerSync(item.key);
      return run ? { started: true, runId: run.id } : { started: false, reason: runs.lastRefusal("tracker-sync") ?? "a run for this work item is already going" };
    },
    // "Do It" on an ask-first item: the write-back may now be written (by this run, or by whichever sync flushes write-backs next).
    released: (item) => writeBack(item?.key, (sync) => void (sync.releasedAt = nowIso())),
    // "Dismiss": it is not written — not now, and not by a later sync either.
    dismissed: (item) =>
      writeBack(item?.key, (sync) => {
        sync.status = "skipped";
        sync.note = "not written: you dismissed it in the Inbox";
      }),
  });
  forItem("task-tracker-creator", launchIssueCreate);
  registerLifecycleDecisions(automation, {
    features: () => listFeatures(),
    feature: (key) => getFeature(key),
    enqueue: (intent, id) => enqueueIntent(intent, id),
    apply: () => applyIntentsNow(),
    workingStages: () => currentLifecycle().stages.filter((st) => st.kind === "agent").map((st) => st.id),
    stageLabel: (stage) => stageLabel(currentLifecycle(), stage),
    stopStep: (key) => {
      const run = runs.running().find((r) => r.name === `step:${key}`);
      if (run) runs.stop(run.id);
    },
    afterClaim: (key) => void spawnTrackerSync(key),
  });
}

/** What an optional module gets from the server (./modules.ts). */
const moduleContext = (id: string): ModuleContext => ({
  spawnJob,
  isJobRunning: (job: string) => runs.isRunning(job),
  runStep: (spec) => runAndWait(runs, spec),
  engineEnv: CHILD_ENV,
  parseInterval,
  log: (msg: string) => app.log.info(`[${id}] ${msg}`),
  runningJobs: () => runs.running().filter((r) => runs.isRunning(r.name)).map((r) => r.name),
  runDiscovery: runDiscoveryOnly,
  whyNotStarted: (agent: string) => runs.lastRefusal(agent),
  automation,
  launchedRun: (name: string) => runs.running().find((r) => r.name === name)?.id,
  // Served to the browser (e.g. the log of a module's run): redacted like every other log view.
  parseRunLogFile: (file: string) => shownRunLog(file),
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Server address: env HOST/PORT, else config `server`, else the built-in default. Fixed for the life of the process. */
const SERVER_ENV = serverEnv();
const HOST = serverHost(SERVER_ENV);
const PORT = serverPort(SERVER_ENV);
/** The port of the dev client this process allows as an origin (SWARM_CLIENT_PORT, else `server.clientPort`, else the default). Undefined when its address has no port. */
const DEV_CLIENT_PORT = ((): number | undefined => {
  try {
    return Number(new URL(devClientUrl(SERVER_ENV)).port) || undefined;
  } catch {
    return undefined;
  }
})();
/**
 * Optional modules are decided at boot: the modules enabled then are loaded,
 * their routes registered and their jobs armed. A module that is off is not
 * loaded at all.
 */
const BOOT_MODULE_IDS = new Set(enabledModules(lastGoodConfig).map((m) => m.id));
const bootModule = (name: string): boolean => BOOT_MODULE_IDS.has(name);
const BOOT_MODULES = Object.fromEntries(MODULES.map((id) => [id, { enabled: bootModule(id) }]));
const CLIENT_DIST = path.resolve(__dirname, "../client/dist");

const app = Fastify({ logger: true });

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------
//
// Every run uses bypassPermissions and the API can rewrite agent prompts and
// start runs, so reaching this server is equivalent to running code as the
// user. Four checks, applied to every request before any route runs:
//
//   1. Host header must be one of the server's own names (blocks DNS rebinding).
//   2. A browser request from another origin is refused: an Origin header must
//      be the server's own or the dev client's, and Sec-Fetch-Site, when sent,
//      must be same-origin or none. The one exception is a top-level GET
//      navigation to a page (a link to the panel clicked in Slack, the tracker or
//      the code host), which only returns the static client. This covers every
//      method, so it covers every mutation. There is no CORS: the dev client
//      reaches the API through the Vite proxy.
//   3. A mutation that carries a body must be application/json, so a plain HTML
//      form or a text/plain "simple request" can never reach a handler.
//   4. Every route needs the token unless it is on the short open list below
//      (health check, static client files). The decision uses the route the
//      router matched, never the raw URL, so an encoded path (/%61pi/...) or
//      an absolute-form request line cannot dodge it, and a route added later
//      is protected without being listed anywhere.
//
// The token is generated on first start and kept in `.swarm/server-token`
// (0600, gitignored). How each caller presents it:
//   - Slack bot and scripts read the file and send `Authorization: Bearer`.
//   - Dev client: the Vite proxy reads the file and adds the header to the
//     requests it forwards, so the token never reaches the browser.
//   - Built client served from here: a page load over loopback sets an
//     HttpOnly, SameSite=Strict session cookie. Page scripts cannot read it
//     and other sites cannot send it. Its value is derived from the token
//     and is accepted from loopback peers only (see sessionCookieValue).

const SERVER_TOKEN = loadOrCreateServerToken(ROOT);
const SESSION_COOKIE = sessionCookieValue(SERVER_TOKEN);
const ALLOWED_HOSTS = allowedHosts(SERVER_ENV);
const ALLOWED_ORIGINS = allowedOrigins(SERVER_ENV);
const TOKEN_COOKIE = tokenCookieName(PORT);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Routes that answer without the token, by the pattern they were registered
 * with: the health check, the static client files ("/*" is @fastify/static's
 * wildcard; "/" is the placeholder shown when the client is not built).
 * Unmatched GETs are open too: they get the SPA fallback or a 404.
 */
const OPEN_ROUTES = new Set(["/health", "/", "/*"]);

function isOpenRoute(req: { method: string; is404: boolean; routeOptions: { url?: string } }): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return req.is404 || OPEN_ROUTES.has(req.routeOptions.url ?? "");
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function isAuthenticated(req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }): boolean {
  const auth = req.headers.authorization;
  const bearer = typeof auth === "string" ? /^Bearer\s+(\S+)\s*$/i.exec(auth)?.[1] : undefined;
  if (bearer !== undefined) return tokenMatches(bearer, SERVER_TOKEN);
  // The cookie stands for "a page opened on this machine": not for a request a proxy or tunnel relayed here.
  if (!isLoopbackAddress(req.socket.remoteAddress) || wasForwarded(req.headers)) return false;
  const cookie = cookieValue(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined, TOKEN_COOKIE);
  return tokenMatches(cookie, SESSION_COOKIE);
}

/** The request path as the client sent it, without query string (used only to decide about the cookie, never for access). */
const rawPath = (url: string) => url.split("?")[0];

app.addHook("onRequest", async (req, reply) => {
  const host = String(req.headers.host ?? "").toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    return reply.code(403).send({ error: "forbidden: unexpected Host header" });
  }

  // A webhook call carries its hook's own secret instead of the server token (./automation-routes.ts verifies it).
  const hookCall = req.method === "POST" && req.routeOptions.url === HOOK_ROUTE;
  const open = isOpenRoute(req) || hookCall;
  const fetchSite = req.headers["sec-fetch-site"];
  const fetchDest = req.headers["sec-fetch-dest"];

  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(String(origin))) {
    return reply.code(403).send({ error: "forbidden: cross-origin request" });
  }
  if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
    // Another site (or another port on this host). Only following a link to a page is allowed.
    const pageNavigation = open && !hookCall && req.headers["sec-fetch-mode"] === "navigate" && fetchDest === "document";
    if (!pageNavigation) {
      return reply.code(403).send({ error: "forbidden: cross-site request" });
    }
  }

  if (!SAFE_METHODS.has(req.method)) {
    const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (hasBody && type !== "application/json") {
      return reply.code(415).send({ error: "unsupported media type: send application/json" });
    }
  }

  if (!open) {
    if (!isAuthenticated(req)) {
      return reply
        .code(401)
        .header("WWW-Authenticate", "Bearer")
        .send({ error: "unauthorized: send 'Authorization: Bearer <token>' (the token is in .swarm/server-token of the data directory)" });
    }
    return;
  }

  // A page load of the client over loopback gets the session cookie: a
  // document navigation, or "/" from a client that sends no Sec-Fetch-Dest.
  const path = rawPath(req.url);
  const isPageLoad = fetchDest === "document" || (fetchDest === undefined && (path === "/" || path === "/index.html"));
  if (req.method === "GET" && isPageLoad && req.routeOptions.url !== "/health" && isLoopbackAddress(req.socket.remoteAddress) && !wasForwarded(req.headers)) {
    reply.header("Set-Cookie", `${TOKEN_COOKIE}=${SESSION_COOKIE}; Path=/api; HttpOnly; SameSite=Strict`);
  }
});

// Every settings mutation (sections, connectors, secrets, agent definitions,
// projects, profile import) is written to the audit log: who, when, which
// route and item, which config paths changed — never a value.
registerAudit(app, { root: ROOT });

// ---------------------------------------------------------------------------
// Intent validation
// ---------------------------------------------------------------------------

/**
 * Validate an untyped request body against the Intent union. Returns the
 * narrowed Intent on success, or an error message string on failure.
 */
function validateIntent(body: unknown): { intent: Intent } | { error: string } {
  if (typeof body !== "object" || body === null) {
    return { error: "body must be a JSON object" };
  }
  // An intent kind renamed since (a browser tab or a bot still on an earlier build) is accepted under its old name.
  const b = migrateIntent({ ...(body as Record<string, unknown>) });
  const kind = b.kind;
  const key = b.key;

  if (typeof kind !== "string") return { error: "missing 'kind'" };
  if (typeof key !== "string" || key.length === 0) {
    return { error: "missing 'key'" };
  }
  // A key ends up in agents' prompts and file names: it has the shape of one, it is never free text.
  if (!ITEM_KEY_SHAPE.test(key)) return { error: "'key' is not an item key" };
  // An intent of an optional module (engine/modules.ts `intents`) exists only while this process runs the module.
  const owner = moduleOfIntent(kind);
  if (owner && !bootModule(owner.id)) return { error: `'${kind}' belongs to the module '${owner.id}' (${owner.title}), which is switched off — switch it on in Settings → Modules` };

  switch (kind) {
    case "answer": {
      if (typeof b.questionId !== "string" || b.questionId.length === 0) {
        return { error: "'answer' requires a string 'questionId'" };
      }
      if (typeof b.answer !== "string") {
        return { error: "'answer' requires a string 'answer'" };
      }
      return { intent: { kind, key, questionId: b.questionId, answer: b.answer } };
    }
    case "approve":
    case "reject": {
      if (typeof b.gateId !== "string" || b.gateId.length === 0) {
        return { error: `'${kind}' requires a string 'gateId'` };
      }
      if (b.note !== undefined && typeof b.note !== "string") {
        return { error: "'note' must be a string when provided" };
      }
      return {
        intent: { kind, key, gateId: b.gateId, note: b.note as string | undefined },
      };
    }
    case "ask": {
      const question = (body as any).question;
      if (typeof question !== "string" || !question.trim()) return { error: "ask needs a question" };
      return { intent: { kind, key, question } };
    }
    case "instruct": {
      const instruction = (body as any).instruction;
      if (typeof instruction !== "string" || !instruction.trim()) return { error: "instruct needs an instruction" };
      return { intent: { kind, key, instruction } };
    }
    case "trigger":
    case "stop":
    case "retry":
    case "park":
    case "resume":
    case "finish":
    case "delete":
    case "claim":
    case "dismiss":
      return { intent: { kind, key } };
    case "move": {
      // Where to is checked by the engine against the workflow in effect when the intent is applied.
      if (typeof b.stage !== "string" || !STAGE_ID_RE.test(b.stage)) return { error: `'move' requires 'stage': ${STAGE_ID_EXPECT}` };
      if (b.note !== undefined && typeof b.note !== "string") return { error: "'note' must be a string when provided" };
      return { intent: { kind, key, stage: b.stage, note: b.note as string | undefined } };
    }
    case "create-issue": {
      for (const f of ["team", "note"] as const)
        if (b[f] !== undefined && (typeof b[f] !== "string" || (b[f] as string).length > 1000)) return { error: `'${f}' must be a short string` };
      return { intent: { kind, key, team: b.team as string | undefined, note: b.note as string | undefined } };
    }
    case "close": {
      const resolution = b.resolution;
      if (resolution !== undefined && resolution !== "canceled" && resolution !== "done") {
        return { error: "'close' resolution must be canceled|done" };
      }
      if (b.note !== undefined && typeof b.note !== "string") {
        return { error: "'note' must be a string when provided" };
      }
      return { intent: { kind, key, resolution, note: b.note as string | undefined } };
    }
    default:
      return { error: `unknown intent kind '${kind}'` };
  }
}

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------

app.get("/health", async () => ({ ok: true }));

// Settings → Server → Restart: asks the start script to start the whole swarm again (ui/server/restart.ts).
registerRestart(app, {
  repoDir: REPO_DIR,
  restartFile: process.env.SWARM_RESTART_FILE?.trim() ?? "",
  env: process.env,
  configPorts: () => currentConfig().server,
});

app.get("/api/features", async () => {
  return listFeatures();
});

app.get<{ Params: { key: string } }>("/api/features/:key", async (req, reply) => {
  const feature = await getFeature(req.params.key);
  if (!feature) {
    reply.code(404);
    return { error: `feature '${req.params.key}' not found` };
  }
  return feature;
});

/** Which features have an agent working on them right now (for card spinners). */
app.get("/api/running", async () => {
  const keysOf = (kind: string) =>
    runs.running().filter((r) => r.kind === kind && r.target?.key).map((r) => r.target!.key!);
  return {
    steps: keysOf("step"),
    asking: keysOf("ask"),
    directives: keysOf("directive"),
    trackerSync: keysOf("tracker-sync"),
    testing: keysOf("test"),
  };
});

/** All agent runs: what is running now, recent history (Agents tab). */
app.get<{ Querystring: { limit?: string } }>("/api/runs", async (req) => {
  const limit = Math.min(Number(req.query.limit ?? 100) || 100, 300);
  return { running: runs.running(), recent: runs.list(limit) };
});

/** Cumulative token/cost usage per agent, model, kind and day. ?since=ISO or ?days=N. */
app.get<{ Querystring: { since?: string; days?: string } }>("/api/runs/usage", async (req) => {
  const days = Number(req.query.days);
  const since = req.query.since ?? (days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined);
  return runs.usageSummary(since);
});

/** Per-run cost/token rows (oldest first) for the cost explorer. ?since=ISO or ?days=N. */
app.get<{ Querystring: { since?: string; days?: string } }>("/api/runs/usage/series", async (req) => {
  const days = Number(req.query.days);
  const since = req.query.since ?? (days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined);
  return { since: since ?? null, runs: runs.usageSeries(since) };
});

app.get<{ Params: { id: string }; Querystring: { parent?: string } }>("/api/runs/:id/log", async (req, reply) => {
  const r = runs.get(req.params.id);
  if (!r) {
    reply.code(404);
    return { error: "run not found" };
  }
  const parent = req.query.parent && /^[A-Za-z0-9_-]+$/.test(req.query.parent) ? req.query.parent : undefined;
  return { run: r, active: r.status === "running", parent: parent ?? null, events: shownRunLog(r.logFile, parent, harnessOf(r)) };
});

// The run's normalised event stream: a page after a cursor, a live tail, large payloads by reference.
registerTraceRoutes(app, traces);

/** Everything that waits on the person: questions, gates, sign-offs, failed and blocked work items, connectors that cannot work. */
app.get("/api/inbox", async () => {
  const features = await listFeatures();
  const recent = runs.list(300);
  const lc = lifecycleOfConfig(currentConfig());
  humanTrace.sync(features, recent, lc);
  let connectors: InboxConnector[] = [];
  try {
    connectors = (listConnectors({ root: ROOT }).body.connectors ?? []) as InboxConnector[];
  } catch {
    /* a config that cannot be read is reported by GET /api/config */
  }
  const items = buildInbox(features, recent, connectors, { lifecycle: lc }).map((i) => {
    if (i.kind !== "gate" && i.kind !== "signoff" && i.kind !== "question") return i;
    // The step is where the request was written — not where it would be: a request that reached no trace has no step to link to.
    const at = humanTrace.where(i.id);
    const { node: _node, ...rest } = i;
    return at && runs.get(at.runId) ? { ...rest, ...at } : rest;
  });
  // What automation asks about or stopped doing waits on the person like anything else; what it did is listed apart ("Done automatically").
  const auto = automation.inbox();
  const title = (rule: string): string => automationCatalog().startables.find((x) => x.id === rule)?.title ?? automationCatalog().decisions.find((x) => x.id === rule)?.title ?? rule;
  const all = [...items, ...automationItems(auto, title)];
  const rank = (k: InboxKind) => INBOX_ORDER.indexOf(k);
  all.sort((a, b) => rank(a.kind) - rank(b.kind) || a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
  return { items: all, counts: inboxCounts(all), automation: { paused: auto.paused, done: auto.done.slice(0, 50), keepDone: automation.config()?.keepDone ?? "24h" } };
});

/** Tasks with agent work, most recently active first (Agents → Flows). */
app.get("/api/flows", async () => {
  return { flows: listFlows(await listFeatures(), runs.list(300)) };
});

/** One task's journey: every agent step (direct runs + subagents inside ticks), human actions, stage moves. */
app.get<{ Params: { key: string } }>("/api/flows/:key", async (req, reply) => {
  const f = await getFeature(req.params.key);
  if (!f) {
    reply.code(404);
    return { error: "feature not found" };
  }
  return redactTexts(buildFlow(f, runs.list(300)));
});

app.post<{ Params: { id: string } }>("/api/runs/:id/stop", async (req, reply) => {
  const res = runs.stop(req.params.id);
  if (!res.ok) reply.code(409);
  return res;
});

app.get<{ Params: { key: string } }>("/api/features/:key/runlog", async (req) => {
  const key = req.params.key;
  return { active: runs.isRunning(`step:${key}`), events: parseRunLog(key) };
});

/** Resume an interrupted analyst/implementer step now (skips backoff; works with auto-recovery off). */
/**
 * On-demand test round for a feature whose PR is open (it is in a stage that
 * holds it for its pull requests). The feature stays there so the PR jobs
 * keep watching it; only a failing round moves
 * it (to the implementer). Follows agents/testing-agent.md.
 */
app.post<{ Params: { key: string } }>("/api/features/:key/test", async (req, reply) => {
  const f = await getFeature(req.params.key);
  if (!f) {
    reply.code(404);
    return { error: `feature '${req.params.key}' not found` };
  }
  if (!pullRequestStages(currentLifecycle()).some((s) => s.id === f.stage) || !f.work.some((w) => w.branch)) {
    reply.code(409);
    return { error: `${f.key} is not in PR review with a branch to test (stage ${f.stage})` };
  }
  const prompt = [
    `Act as the testing-agent for feature ${f.key}, following your agent definition exactly, including its "On-demand round" section. cwd is the repo root.`,
    `${f.key} is in ${f.stage} with its PR open: run ONE on-demand test round across unit, integration, e2e and UI, recording every case with evidence via engine/cli.ts test-start/test-env/test-case/test-finish.`,
    `Do not take the lease, test the PR head in a throwaway worktree, never edit or push code, and do not touch any other feature. Stop after test-finish.`,
  ].join(" ");
  const run = runs.launch({
    name: `test:${f.key}`,
    kind: "test",
    label: "On-Demand Test Round",
    agent: ON_DEMAND_AGENT,
    target: { type: "feature", key: f.key },
    stage: f.stage,
    prompt,
  });
  if (!run) {
    reply.code(409);
    return { error: `tests are already running for ${f.key}` };
  }
  return { ok: true, runId: run.id };
});

app.post<{ Params: { key: string } }>("/api/features/:key/recover", async (req, reply) => {
  const res = await recoverNow(req.params.key);
  if (!res.ok) reply.code(409);
  return res;
});

const EVIDENCE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".json": "application/json; charset=utf-8",
  ".html": "text/plain; charset=utf-8", // never render captured HTML as a page
};

/** The test report as a markdown download, evidence linked through the route below. */
app.get<{ Params: { key: string } }>("/api/features/:key/test-report.md", async (req, reply) => {
  const feature = await getFeature(req.params.key);
  if (!feature) {
    reply.code(404);
    return { error: `feature '${req.params.key}' not found` };
  }
  const base = `/api/features/${encodeURIComponent(feature.key)}/evidence/`;
  reply
    .type("text/markdown; charset=utf-8")
    .header("content-disposition", `attachment; filename="${feature.key}-test-report.md"`);
  return renderReportMarkdown(feature, (p) => base + p.split("/").map(encodeURIComponent).join("/"));
});

/** One evidence file (screenshot, log excerpt…) recorded by the testing-agent. */
app.get<{ Params: { key: string; "*": string } }>("/api/features/:key/evidence/*", async (req, reply) => {
  const dir = path.join(EVIDENCE_DIR, req.params.key);
  const file = path.resolve(dir, req.params["*"]);
  if (!/^[A-Za-z0-9_-]+$/.test(req.params.key) || !file.startsWith(dir + path.sep) || !existsSync(file)) {
    reply.code(404);
    return { error: "evidence not found" };
  }
  reply.type(EVIDENCE_TYPES[path.extname(file).toLowerCase()] ?? "text/plain; charset=utf-8");
  return fs.createReadStream(file);
});

app.get<{ Params: { key: string } }>("/api/features/:key/diff", async (req) => {
  return featureDiff(req.params.key);
});

/** The tick: whether one is running, what waits for a free slot, and the last summary. */
app.get("/api/tick", async () => ({
  ticking: lifecycle.ticking,
  queued: lifecycle.queued(),
  runningSteps: runs.running().filter((r) => r.kind === "step" && runs.isLive(r)).length,
  maxConcurrentSteps: maxConcurrentStepsOf(currentConfig()),
  last: lastTick,
}));

/**
 * Run one lifecycle tick now. Body (optional): {discover?: false} skips the
 * discovery run. Answers at once; follow it with GET /api/tick.
 */
app.post<{ Body: { discover?: unknown } | undefined }>("/api/tick", async (req) => {
  const alreadyRunning = lifecycle.ticking;
  void runTick({ discover: req.body?.discover !== false }).catch((err) => app.log.error(err, "[tick] failed"));
  return { ok: true, started: !alreadyRunning, alreadyRunning };
});

// ---------------------------------------------------------------------------
// Repository registry (config.repos) — the UI's Repos tab
// ---------------------------------------------------------------------------

/** The "owner/repo" a git remote URL names on the configured code host (ssh or https form). */
function repoSlugFromRemote(url: string): string | undefined {
  return codeHostOf(currentConfig().codeHost).repoFromRemote(url);
}

/** Every registered repo with local checkout health and the features touching it. */
app.get("/api/repos", async () => {
  const features = await listFeatures();
  return Promise.all(
    repoRegistry().map(async (r) => {
      const pathExists = !!r.path && existsSync(r.path);
      const isGit = pathExists && (await git(r.path!, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
      const using = features.filter((f) => f.repos.includes(r.name));
      return {
        ...r,
        pathExists,
        isGit,
        branch: isGit ? (await git(r.path!, ["rev-parse", "--abbrev-ref", "HEAD"])).trim() || undefined : undefined,
        defaultBranch: r.defaultBranch ?? (isGit ? await defaultBranch(r.path!) : undefined),
        activeFeatures: using.filter((f) => f.stage !== "done" && f.stage !== "canceled").map((f) => ({ key: f.key, stage: f.stage })),
        finishedFeatures: using.length - using.filter((f) => f.stage !== "done" && f.stage !== "canceled").length,
      };
    })
  );
});

/**
 * Register a repo. Only `path` is required for a local checkout: the name
 * defaults to the folder name and githubRepo to the origin remote.
 */
app.post<{ Body: { path?: string; name?: string; githubRepo?: string; description?: string } }>("/api/repos", async (req, reply) => {
  const b = req.body ?? {};
  const repoPath = b.path?.trim().replace(/^~(?=\/|$)/, process.env.HOME ?? "~").replace(/\/+$/, "") || undefined;
  let githubRepo = b.githubRepo?.trim() || undefined;
  if (repoPath) {
    if (!path.isAbsolute(repoPath) || !existsSync(repoPath)) {
      reply.code(400);
      return { ok: false, error: `no folder at '${repoPath}' (use an absolute path)` };
    }
    if ((await git(repoPath, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") {
      reply.code(400);
      return { ok: false, error: `'${repoPath}' is not a git checkout` };
    }
    githubRepo ??= repoSlugFromRemote(await git(repoPath, ["remote", "get-url", "origin"]));
  }
  const name = b.name?.trim() || (repoPath ? path.basename(repoPath) : githubRepo?.split("/")[1]);
  if (!name) {
    reply.code(400);
    return { ok: false, error: "give a local path or an owner/repo on the code host" };
  }
  try {
    const repos = await addRepo({ name, path: repoPath, githubRepo, description: b.description?.trim() || undefined });
    return { ok: true, repo: repos.find((r) => r.name === name), repos };
  } catch (e) {
    reply.code(400);
    return { ok: false, error: (e as Error).message };
  }
});

/** Unregister a repo; ?force=true even while unfinished features touch it. */
app.delete<{ Params: { name: string }; Querystring: { force?: string } }>("/api/repos/:name", async (req, reply) => {
  try {
    const repos = await removeRepo(req.params.name, req.query.force === "true");
    return { ok: true, repos };
  } catch (e) {
    reply.code(400);
    return { ok: false, error: (e as Error).message };
  }
});

/**
 * The validated effective config (defaults + profile + local file). Secrets
 * are reduced to their status: neither a value nor a reference leaves the
 * process. `modules` reflects the routes this process registered at boot.
 */
/**
 * The name and description of every agent in use (the core ones and those of
 * the enabled packs), with the placeholders of the description filled in.
 * An agent whose definition cannot be read is left out.
 */
function agentSummaries(config: SwarmConfig): Record<string, { name: string; description: string }> {
  const out: Record<string, { name: string; description: string }> = {};
  try {
    const values = renderValues({ root: REPO_DIR, config, configRoot: ROOT });
    for (const def of loadSources(REPO_DIR, config).agents) {
      const description = def.description.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? values[name] : whole));
      out[def.id] = { name: agentDisplayName(def.id), description };
    }
  } catch {
    /* no definitions to read: the client falls back to the ids */
  }
  return out;
}

app.get("/api/config", async (_req, reply) => {
  try {
    const { config, warnings, exists } = loadConfigDetailed();
    const host = codeHostOf(config.codeHost);
    return {
      ...publicConfig(config),
      // Derived values the client and the Slack bot would otherwise have to work out themselves.
      tracker: { ...config.tracker, label: trackerLabel(config), statusMap: statusMapOf(config) },
      codeHost: { ...config.codeHost, host: host.host, label: host.label },
      stageAgents: stageAgentsOf(config),
      // The workflow as the board, the stage rail and the hand-off timeline draw it: the client holds no stage list of its own.
      lifecycle: lifecycleOf(config),
      // What each agent is called and what it does, from its definition: the client names no agent itself.
      agents: agentSummaries(config),
      onDemandAgent: ON_DEMAND_AGENT,
      projects: repoRegistry().map((r, i) => ({ ...config.projects[i], path: r.path })),
      modules: BOOT_MODULES,
      // The tabs and sections of the modules this process runs: the client builds its navigation from them.
      moduleUi: moduleUi(bootModule),
      meta: {
        exists,
        warnings: [...warnings, ...undefinedStageAgents(config)],
        restartNeeded: MODULES.filter((m) => moduleEnabled(config, m) !== bootModule(m)),
        /** Where the data lives and where the app runs from: separate directories (SWARM_DATA_DIR). */
        dataDir: ROOT,
        appDir: REPO_DIR,
      },
    };
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    reply.code(500);
    return { ok: false, error: err.message, problems: err.problems };
  }
});

// Client build version — the built index.html's mtime changes on every rebuild.
// The client polls this and auto-reloads when it changes, so UI updates appear
// without a manual hard-refresh.
app.get("/api/version", async () => {
  try {
    const st = fs.statSync(path.join(CLIENT_DIST, "index.html"));
    return { version: String(Math.floor(st.mtimeMs)) };
  } catch {
    return { version: "dev" };
  }
});

// ---------------------------------------------------------------------------
// On-demand runs (engine/ondemand.ts): analyse + test any PR/branch/task
// ---------------------------------------------------------------------------

function spawnOnDemandRun(id: string, agent: string): boolean {
  const run = runs.launch({
    name: `ondemand:${id}`,
    kind: "test",
    label: agent === "analysis" ? "Analyze Change (On Demand)" : "Analyze + Test (On Demand)",
    agent: ON_DEMAND_AGENT,
    target: { type: "global", key: id },
    prompt: [
      `Act as the swarm's testing-agent for on-demand run ${id}, following your agent definition exactly, in particular its "On-demand run (RUN-<n>)" section. cwd is the repo root.`,
      `Start with: npx tsx engine/cli.ts run-claim ${id} --by testing-agent  — if it refuses, stop.`,
      `Follow the run's instructions. Analyse the change first (run-analysis ${id}), then${agent === "analysis" ? " stop — it is an analysis-only run." : ` run ONE test round with test-start/test-env/test-case/test-finish ${id}, every case with evidence.`}`,
      `Test in a throwaway worktree at the head SHA and remove it after. Never edit, commit or push code, never comment on the PR, never change any swarm feature. Then stop.`,
    ].join(" "),
  });
  return run !== null;
}

/** Start an on-demand run. Body: see engine/cli.ts run-create. */
app.post("/api/ondemand", async (req, reply) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    reply.code(400);
    return { ok: false, error: "body must be a JSON object" };
  }
  const { code, stdout, stderr } = await runCliStdin(["run-create"], JSON.stringify(body));
  if (code !== 0) {
    reply.code(400);
    return { ok: false, error: cliFailure(stderr) || "could not create the run" };
  }
  const r = JSON.parse(stdout) as { id: string; agent: string };
  const launched = spawnOnDemandRun(r.id, r.agent);
  return { ok: true, id: r.id, launched };
});

app.get("/api/ondemand", async () =>
  (await listRuns()).map(({ testReport, logs, analysis, ...rest }) => ({
    ...rest,
    rounds: testReport?.iterations.length ?? 0,
    hasAnalysis: Boolean(analysis),
    running: runs.isRunning(`ondemand:${rest.id}`),
  })),
);

app.get<{ Params: { id: string } }>("/api/ondemand/:id", async (req, reply) => {
  const r = isRunId(req.params.id) ? await getRun(req.params.id) : null;
  if (!r) {
    reply.code(404);
    return { error: "run not found" };
  }
  return { ...r, running: runs.isRunning(`ondemand:${r.id}`) };
});

/** Stop the agent (if running) and mark the run canceled. */
app.post<{ Params: { id: string } }>("/api/ondemand/:id/cancel", async (req, reply) => {
  const id = req.params.id;
  if (!isRunId(id) || !(await getRun(id))) {
    reply.code(404);
    return { ok: false, error: "run not found" };
  }
  const live = runs.running().find((x) => x.name === `ondemand:${id}`);
  if (live) runs.stop(live.id);
  const { code, stderr } = await runCliStdin(["run-cancel", id], "");
  if (code !== 0) {
    reply.code(500);
    return { ok: false, error: stderr.trim() };
  }
  return { ok: true, stopped: Boolean(live) };
});

app.get<{ Params: { id: string } }>("/api/ondemand/:id/test-report.md", async (req, reply) => {
  const r = isRunId(req.params.id) ? await getRun(req.params.id) : null;
  if (!r) {
    reply.code(404);
    return { error: "run not found" };
  }
  const base = `/api/features/${encodeURIComponent(r.id)}/evidence/`;
  const head = [
    `# On-demand run ${r.id} — ${r.title}`,
    "",
    r.target.prUrl ? `PR: ${r.target.prUrl}` : r.target.branch ? `Branch: ${r.target.repo} @ ${r.target.branch}` : "",
    r.instructions ? `\n**Instructions:** ${r.instructions}` : "",
    r.analysis ? `\n## Change analysis\n\n${r.analysis.summary}\n\n**Risk areas**\n${r.analysis.riskAreas.map((x) => `- ${x}`).join("\n")}\n\n**Test plan**\n\n${r.analysis.testPlan}` : "",
    r.findings ? `\n## Findings for the author\n\n${r.findings}` : "",
    "",
  ].join("\n");
  reply.type("text/markdown; charset=utf-8").header("content-disposition", `attachment; filename="${r.id}-report.md"`);
  return head + "\n" + renderReportMarkdown({ key: r.id, title: r.title, testReport: r.testReport } as never, (p) => base + p.split("/").map(encodeURIComponent).join("/"));
});

/**
 * Create a local task (not on the tracker yet) — e.g. a regression of an earlier fix.
 * Body: {title, description, taskKind, related?, repos?, priority?, startNow?}.
 * It enters the lifecycle at the first stage of the workflow and its agent starts
 * at once, unless startNow is false (then it waits in Backlog).
 */
app.post("/api/tasks", async (req, reply) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    reply.code(400);
    return { ok: false, error: "body must be a JSON object" };
  }
  const { code, stdout, stderr } = await runCliStdin(["create-task"], JSON.stringify(body));
  if (code !== 0) {
    reply.code(400);
    return { ok: false, error: cliFailure(stderr) || "could not create the task" };
  }
  const f = JSON.parse(stdout) as { key: string; stage: string };
  const step: { launched: boolean; reason?: string } = f.stage === currentLifecycle().entry ? await spawnStepForKey(f.key) : { launched: false };
  // `reason` says why the analysis did not start (e.g. what to connect); the task waits in its stage.
  const agent = step.launched ? stageAgent(f.stage) : undefined;
  return { ok: true, key: f.key, stage: f.stage, analyzing: step.launched, ...(agent ? { agent, agentName: agentDisplayName(agent) } : {}), ...(step.reason ? { reason: step.reason } : {}) };
});

app.post("/api/intents", async (req, reply) => {
  const result = validateIntent(req.body);
  if ("error" in result) {
    reply.code(400);
    return { ok: false, error: result.error };
  }
  // A move names its target: one the workflow does not have is refused here, with what there is, not silently dropped later.
  if (result.intent.kind === "move") {
    const lc = currentLifecycle();
    if (!lc.byId.has(result.intent.stage)) {
      reply.code(400);
      return { ok: false, error: `'${result.intent.stage}' is not a stage of the current workflow (stages: ${[...lc.stages, ...lc.system].map((st) => st.id).join(", ")})` };
    }
  }
  const id = randomUUID();
  await enqueueIntent(result.intent, id);
  // Apply right away so the action is reflected without waiting for a tick.
  await applyIntentsNow();
  // A decision (an approval, a rejection, an answer) is an audit event — who and which item, never the text — and a step of the run that asked.
  if (result.intent.kind === "approve" || result.intent.kind === "reject" || result.intent.kind === "answer") {
    const it = result.intent;
    appendAudit(ROOT, {
      at: new Date().toISOString(),
      actor: auditActor(ROOT),
      via: typeof req.headers.authorization === "string" ? "bearer" : "session",
      from: req.socket.remoteAddress,
      action: `decision ${it.kind}`,
      target: { key: it.key, ...(it.kind === "answer" ? { question: it.questionId } : { gate: it.gateId }) },
      status: 200,
      ok: true,
      changed: [],
    });
    await syncHumanTrace();
  }
  // Trigger launches a scoped lifecycle step; ask launches a Q&A answer run.
  if (result.intent.kind === "trigger") {
    const step = await spawnStepForKey(result.intent.key);
    // Trigger may have moved the item out of an intake stage; push that to the tracker now.
    spawnTrackerSync(result.intent.key);
    return { ok: true, id, applied: true, launched: step.launched, ...(step.reason ? { reason: step.reason } : {}) };
  }
  if (result.intent.kind === "ask") {
    spawnAnswerInquiry(result.intent.key);
    return { ok: true, id, applied: true, answering: true };
  }
  if (result.intent.kind === "instruct") {
    spawnDirective(result.intent.key);
    return { ok: true, id, applied: true, acting: true };
  }
  if (result.intent.kind === "create-issue") {
    const f = await getFeature(result.intent.key);
    if (f?.trackerCreate?.status !== "pending") {
      reply.code(409);
      return { ok: false, id, error: f?.analysis ? "could not queue the tracker issue" : "analyze the task first — the tracker issue is created from its analysis" };
    }
    const launched = spawnIssueCreate(result.intent.key);
    return { ok: true, id, applied: true, launched, ...(launched ? {} : { note: "a step is running on this task; the tracker issue is created when it finishes" }) };
  }
  // Finishing or claiming queued a tracker write-back (trackerSync=pending);
  // flush it now instead of waiting for the next tick / pr-sync pass.
  if (result.intent.kind === "finish" || result.intent.kind === "claim" || result.intent.kind === "close") {
    spawnTrackerSync(result.intent.key);
    return { ok: true, id, applied: true, syncing: true };
  }
  return { ok: true, id, applied: true };
});

// ---------------------------------------------------------------------------
// Server-Sent Events: stream the full features list on any .swarm change.
// ---------------------------------------------------------------------------

app.get("/api/stream", async (req, reply) => {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // Disable proxy buffering so events flush promptly.
    "X-Accel-Buffering": "no",
  });
  // Flush headers immediately.
  reply.raw.write(": connected\n\n");

  let closed = false;
  let debounceTimer: NodeJS.Timeout | null = null;

  const pushUpdate = async () => {
    if (closed) return;
    try {
      const features = await listFeatures();
      reply.raw.write(`event: update\ndata: ${JSON.stringify(features)}\n\n`);
    } catch (err) {
      req.log.error({ err }, "failed to push SSE update");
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

  // Ensure dirs exist before watching so fs.watch doesn't throw.
  for (const dir of [FEATURES_DIR, INBOX_DIR]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* best effort */
    }
  }

  const watchers: fs.FSWatcher[] = [];
  for (const dir of [FEATURES_DIR, INBOX_DIR]) {
    try {
      const w = fs.watch(dir, () => scheduleUpdate());
      w.on("error", (err) => req.log.warn({ err, dir }, "fs.watch error"));
      watchers.push(w);
    } catch (err) {
      req.log.warn({ err, dir }, "could not watch dir");
    }
  }

  // Heartbeat comment to keep the connection alive through proxies.
  const heartbeat = setInterval(() => {
    if (closed) return;
    reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
  }, 25_000);

  // Send the current snapshot right away.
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

  // Keep the handler open; Fastify resolves when we hijack the raw socket.
  return reply;
});

// Optional modules: the server entry of each module enabled at boot is loaded
// and adds its routes. A module that is off has none (its addresses answer 404).
const LOADED_MODULES = await loadServerModules(REPO_DIR, enabledModules(lastGoodConfig));
/** The routes each module registered, as "METHOD /pattern" (GET /api/modules lists them). */
const MODULE_ROUTES: Record<string, string[]> = {};
{
  let registering: string | null = null;
  app.addHook("onRoute", (route) => {
    if (!registering) return;
    // Fastify adds a HEAD route to every GET: it is the same route.
    for (const method of [route.method].flat()) if (method !== "HEAD") (MODULE_ROUTES[registering] ??= []).push(`${method} ${route.url}`);
  });
  for (const m of LOADED_MODULES) {
    registering = m.def.id;
    try {
      await m.server.register(app, moduleContext(m.def.id));
    } finally {
      registering = null;
    }
  }
}

/**
 * The separate processes of the modules (the Slack bot): the start script
 * starts and stops them from a list this server keeps current
 * (engine/module-processes.ts) — rewritten at boot, on every config change
 * and when a module's own settings change. Without the start script
 * (`npm run ui:server` on its own) nothing reads the list.
 */
const SUPERVISED = process.env.SWARM_MODULE_SUPERVISOR === "1";
async function publishModuleProcesses(): Promise<void> {
  try {
    writeModuleProcesses(ROOT, await moduleProcessStates({ root: ROOT, appDir: REPO_DIR, env: process.env, config: currentConfig() }));
  } catch (err) {
    app.log.warn(`[modules] the list of module processes could not be written: ${(err as Error).message}`);
  }
}
/** What the Slack bot last said about itself (POST /api/slack/heartbeat). */
const slackStatus = new SlackStatus();
/** How a module's own process is doing, for the module list. Only the Slack bot reports. */
const moduleProcessStatus = (id: string): Record<string, unknown> | undefined => {
  if (id !== "slack") return undefined;
  const { running, connected, state, summary } = statusView(slackStatus.get(), moduleEnabled(currentConfig(), "slack"), Date.now());
  return { running, connected, state, summary };
};

/** Every installed module, whether this process runs it, and the tabs of the ones it runs. */
app.get("/api/modules", async () => modulesReport(currentConfig(), bootModule, (id) => moduleEnabled(currentConfig(), id), (id) => MODULE_ROUTES[id] ?? [], moduleProcessStatus, configWarnings()));

await registerAgentSettings(app, {
  repoDir: REPO_DIR,
  swarmDir: path.join(ROOT, ".swarm"),
  runs: () => runs.all(),
  log: (msg: string) => app.log.info(`[agent-settings] ${msg}`),
  rerender: () => renderHarnessFiles(currentConfig(), "an agent definition was saved"),
  env: CHILD_ENV,
});

await registerConnectors(app, { root: ROOT, repoDir: REPO_DIR, log: (msg: string) => app.log.info(`[connectors] ${msg}`) });

await registerSlack(app, {
  root: ROOT,
  appDir: REPO_DIR,
  status: slackStatus,
  supervised: SUPERVISED,
  onChanged: publishModuleProcesses,
  log: (msg: string) => app.log.info(`[slack] ${msg}`),
});

registerAutomationRoutes(app, {
  root: ROOT,
  runtime: automation,
  catalog: automationCatalog,
  stageIds: () => lifecycleOfConfig(currentConfig()).stages.filter((st) => st.kind === "agent").map((st) => st.id),
  baseUrl: () => serverUrl(SERVER_ENV),
  log: (msg) => app.log.info(`[automation] ${msg}`),
  slackScopes: () => slackStatus.get()?.scopes,
  moduleTitle: (id) => installedModules().find((m) => m.id === id)?.title ?? id,
});
// Installing and removing packs (Settings → Modules). Audited like every settings change.
registerPackRoutes(app, { root: ROOT, log: (msg) => app.log.info(`[packs] ${msg}`) });

await registerSettings(app, {
  root: ROOT,
  appDir: REPO_DIR,
  boot: {
    modules: Object.fromEntries(MODULES.map((id) => [id, bootModule(id)])),
    host: HOST,
    port: PORT,
    hostFromEnv: setByEnvironment("HOST"),
    portFromEnv: setByEnvironment("PORT"),
    ...(DEV_CLIENT_PORT !== undefined ? { clientPort: DEV_CLIENT_PORT } : {}),
    clientPortFromEnv: setByEnvironment("SWARM_CLIENT_PORT") || !!process.env.SWARM_CLIENT_URL?.trim(),
  },
  serverInfo: () => ({
    /** What this process listens on (fixed until it restarts). */
    bound: { host: HOST, port: PORT },
    url: serverUrl(SERVER_ENV),
    /** Set when the environment decides the address: the stored value is then not what is bound. */
    envOverrides: { HOST: setByEnvironment("HOST"), PORT: setByEnvironment("PORT"), SWARM_CLIENT_PORT: setByEnvironment("SWARM_CLIENT_PORT"), SWARM_CLIENT_URL: !!process.env.SWARM_CLIENT_URL?.trim() },
    /** Where the API token is kept (0600). The token itself is never sent. */
    tokenFile: tokenFile(ROOT),
    auditLog: auditFile(ROOT),
    dataDir: ROOT,
    appDir: REPO_DIR,
    clientUrl: devClientUrl(SERVER_ENV),
    platform: process.platform,
    /** Whether Restart can work: only the start script can start the swarm again. */
    restartable: !!process.env.SWARM_RESTART_FILE?.trim(),
  }),
  agentExists: (agent: string) => {
    try {
      const swarmDir = path.join(ROOT, ".swarm");
      return getHarness(harnessForAgent(swarmDir, REPO_DIR, CHILD_ENV, agent)).hasAgentDefinition({ swarmDir, repoDir: REPO_DIR }, agent);
    } catch {
      return false;
    }
  },
  jobs: {
    tick: {
      title: "Lifecycle tick: discover, reconcile, dispatch",
      running: () => lifecycle.ticking,
      run: () => {
        if (lifecycle.ticking) return false;
        void runTick().catch((err) => app.log.error(err, "[tick] failed"));
        return true;
      },
    },
    prSync: { title: "Pull-request sync: status, merges, tracker write-backs", running: () => runs.isRunning("pr-sync"), run: runPrSyncJob },
    prConflict: { title: "Pull-request conflicts: rebase branches that fell behind", running: () => runs.isRunning("pr-conflicts"), run: runPrConflictJob },
  },
  log: (msg: string) => app.log.info(`[settings] ${msg}`),
});

// ---------------------------------------------------------------------------
// Static client (built Vite app) — registered last so /api wins.
// ---------------------------------------------------------------------------

/**
 * The built client is only safe to serve when it's at least as new as its
 * sources. A stale dist (e.g. built weeks ago, while day-to-day work runs on
 * Vite) silently serves old UI code against the current API — clicks can go
 * nowhere. So when the dist is older than ui/client/src, HTML routes redirect
 * to the live Vite client instead (SWARM_CLIENT_URL, default :5173).
 */
const CLIENT_SRC = path.resolve(__dirname, "../client/src");
const DEV_CLIENT_URL = devClientUrl(SERVER_ENV);

function newestMtime(dir: string): number {
  let newest = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestMtime(p) : fs.statSync(p).mtimeMs);
  }
  return newest;
}

function distIsStale(): boolean {
  try {
    return fs.statSync(path.join(CLIENT_DIST, "index.html")).mtimeMs < newestMtime(CLIENT_SRC);
  } catch {
    return true;
  }
}

if (existsSync(CLIENT_DIST)) {
  // Checked per HTML request (cheap: a stat walk of ui/client/src), so a
  // rebuild or a source edit takes effect without restarting the server.
  app.addHook("onRequest", async (req, reply) => {
    const url = req.url;
    if (req.method !== "GET" || url.startsWith("/api") || url === "/health" || url.startsWith("/assets/")) return;
    if (process.env.SWARM_SERVE_DIST === "1" || !distIsStale()) return;
    req.log.warn(`client dist is older than ui/client/src — redirecting ${url} to ${DEV_CLIENT_URL}`);
    reply.redirect(`${DEV_CLIENT_URL}${url}`, 302);
  });
  await app.register(fastifyStatic, {
    root: CLIENT_DIST,
    prefix: "/",
  });
  // SPA fallback: serve index.html for non-API, non-file routes.
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith("/api") || req.url === "/health") {
      reply.code(404).send({ error: "not found" });
      return;
    }
    reply.sendFile("index.html");
  });
} else {
  app.get("/", async () => {
    return {
      ok: true,
      message:
        `${currentConfig().app.name} UI server is running, but the client has not been built yet. ` +
        "Build it with `npm run build` in ui/client, then reload. " +
        "API is available under /api/*.",
    };
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

let lastServer = lastGoodConfig.server;

/** The parts of the config the background timers are derived from. */
const scheduleInputs = (cfg: SwarmConfig): string =>
  JSON.stringify([cfg.schedules, cfg.automation, ...LOADED_MODULES.map((m) => m.server.scheduleInputs?.(cfg) ?? null)]);
let lastArmed = scheduleInputs(lastGoodConfig);

/**
 * Arm every background timer from the current config. `rearm` = after a
 * config change: the timers set earlier are dropped first, and the jobs' one-
 * time boot work is not repeated. Optional modules stay as decided at boot.
 */
async function armJobs(rearm: boolean): Promise<void> {
  if (rearm) clearScheduled();
  await loadSyncSchedule();
  app.log.info(`[jobs] sync schedule: ${describeSchedule()}`);
  if (!rearm) registerCoreStarters();
  const withJobs = LOADED_MODULES.filter((m) => m.server.startJobs);
  app.log.info(`[jobs] optional module jobs: ${withJobs.map((m) => m.def.id).join(", ") || "none"}`);
  for (const m of withJobs) await m.server.startJobs!(moduleContext(m.def.id), rearm);
  automation.invalidate();
  automation.start();
  for (const r of automation.rules()) {
    if (r.does === "start" && r.enabled && r.trigger && r.trigger.kind !== "manual" && r.trigger.kind !== "stage" && !r.target.startsWith("stage:")) app.log.info(`[automation] ${r.id}: ${triggerWords(r.trigger, automation.config()!.schedule)}${r.problems.length ? ` — NOT IN EFFECT: ${r.problems.join("; ")}` : ""}`);
  }
  if (automation.paused) app.log.warn("[automation] paused: nothing is started or decided automatically until it is resumed");
}

app
  .listen({ port: PORT, host: HOST })
  .then(async () => {
    app.log.info(`${currentConfig().app.name} UI server listening on ${HOST}:${PORT} — reach it at ${serverUrl(SERVER_ENV)}`);
    app.log.info(`API token file (0600): ${tokenFile(ROOT)}`);
    // Where this swarm runs, for the next `npm start` of the same data directory (engine/start-ports.ts): it is not started twice.
    writeInstance(ROOT, { pid: process.pid, port: PORT, ...(DEV_CLIENT_PORT !== undefined ? { clientPort: DEV_CLIENT_PORT } : {}) });
    process.once("exit", () => removeInstance(ROOT, process.pid));
    if (!isLoopbackAddress(HOST) && HOST !== "localhost") {
      app.log.warn(`HOST=${HOST} is not a loopback address: the API is reachable from the network (token still required)`);
    }
    const boot = BOOT_CONFIG;
    for (const note of boot.migration ?? []) app.log.info(`[config] ${note}`);
    for (const w of boot.warnings) app.log.warn(`[config] ${w}`);
    if (!boot.exists) app.log.warn(`[config] no ${boot.paths.profile} — running on built-in defaults (optional modules off)`);
    if (!hasHarness(boot.config.harness.default)) app.log.warn(`[config] harness.default '${boot.config.harness.default}' is not a registered harness — using the built-in default`);
    renderHarnessFiles(boot.config, "server start");
    undefinedStageAgents(boot.config); // warns once per stage agent that has no definition
    app.log.info(`[config] modules: ${MODULES.map((m) => `${m}=${bootModule(m) ? "on" : "off"}`).join(", ")}`);
    await armJobs(false);
    await publishModuleProcesses();
    startRecovery({
      runs,
      repoDir: REPO_DIR,
      stageAgent,
      canRun: canRunAgent,
      parseRunLogFile,
      log: (msg) => app.log.info(`[recovery] ${msg}`),
      automation,
    });
    // Config changes (Settings, `engine/cli.ts`, a hand edit) re-arm the schedulers without a restart.
    onConfigChange((cfg) => {
      lastGoodConfig = cfg;
      void publishModuleProcesses(); // a module with a process of its own is started or stopped by the start script
      renderHarnessFiles(cfg, "config changed");
      undefinedStageAgents(cfg);
      const stale = MODULES.filter((m) => !moduleIsStandalone(m) && moduleEnabled(cfg, m) !== bootModule(m));
      if (stale.length) app.log.warn(`[config] modules changed (${stale.join(", ")}) — restart the server to add or remove their routes and jobs`);
      if (cfg.server.host !== lastServer.host || cfg.server.port !== lastServer.port) app.log.warn("[config] server.host/port changed — restart the server to rebind");
      lastServer = cfg.server;
      // Only what the timers are built from re-arms them; e.g. adding a project does not.
      const armed = scheduleInputs(cfg);
      if (armed === lastArmed) return;
      lastArmed = armed;
      app.log.info("[config] changed — re-arming background jobs");
      void armJobs(true).catch((err) => app.log.error(err, "[config] re-arming background jobs failed"));
    });
    watchConfig({ onError: (err) => app.log.error(`[config] ${err.message} — keeping the previous config`) });
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
