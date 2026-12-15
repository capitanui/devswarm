/**
 * Deterministic engine CLI of the swarm
 *
 * The single brain that mutates swarm state on disk. The agents that work
 * the stages of the lifecycle and the UI server all go through this CLI to
 * read and mutate features under `.swarm/`. The lifecycle itself is data
 * (config `workflow.stages`, engine/lifecycle.ts): no command here knows a
 * stage by name but the fixed ones (done, canceled, failed, blocked, backlog,
 * candidate). Every command here is PURE and
 * DETERMINISTIC: it only reads/writes local JSON. No network, no LLM, no tracker
 * or code-host calls — those side effects belong to the agents that wrap this CLI.
 *
 * Usage (cwd = repo root):
 *   npx tsx engine/cli.ts <cmd> [args]
 *
 * Commands:
 *   features
 *       Print a JSON array of every Feature record.
 *
 *   feature <KEY>
 *       Print one Feature as JSON. Exit 1 if it does not exist.
 *
 *   run-create      stdin {agent: testing|analysis, target: {kind: pr, pr: "<url|owner/repo#n>"} |
 *                   {kind: branch, repo, branch, baseBranch?} | {kind: feature, featureKey}, instructions?,
 *                   options?: {layers?: [unit|integration|e2e|ui], environment?: auto|existing|none, environmentInstance?}}
 *                   (environment = the ephemeral test-environment provider of config testing.ephemeralEnv)
 *                   → an on-demand run RUN-<n> (engine/ondemand.ts). Never touches the board.
 *   runs | run <RUN-n> | run-claim <RUN-n> --by <who> | run-analysis <RUN-n> --by <who> (stdin)
 *   run-fail <RUN-n> --by <who> --error "<msg>" | run-cancel <RUN-n>
 *   test-start/test-env/test-case/test-finish/test-report also accept a RUN-<n> key.
 *   create-task
 *       stdin {title, description, taskKind: regression|bug|task|improvement, related?: string[],
 *       repos?: string[], priority?: 0-4, startNow?: bool}. Creates a LOCAL-<n> feature (no tracker
 *       issue) at the first stage of the workflow (or `backlog` when startNow=false). Prints the feature.
 *   issue-creates
 *       Local tasks with a pending tracker-issue creation that can run now (no live step holds them).
 *   claim-issue-create <KEY> --by <who>
 *       Lock for the task-tracker-creator. Refuses: not local, already linked, nothing pending,
 *       claimed < 30 min ago, or a live step holds the feature (re-keying would break it).
 *   link-issue <LOCAL-KEY>
 *       stdin: the new issue in the normalised shape (below; `key`, `id` and `url` required).
 *       Re-keys the local task to the issue key (old key kept as legacyKey), takes the issue's
 *       metadata, source → assigned, and queues a status sync for the current stage.
 *   fail-issue-create <KEY> --by <who> --error "<msg>"
 *       (The four commands above were `linear-creates`, `claim-linear-create`, `link-linear`
 *       and `fail-linear-create`; those names still work and are deprecated.)
 *   reconcile [--prune-pool]
 *       Read a JSON array of tracker issues on stdin and upsert each. Every issue is in the
 *       NORMALISED, provider-neutral shape (engine/tracker.ts `TrackerIssue`):
 *         {key, title,                      required
 *          id?,                             the tracker's internal id
 *          url?, team?, project?,
 *          status?,                         status name as the tracker shows it
 *          statusCategory?,                 triage|backlog|unstarted|started|completed|canceled
 *                                           (or the provider's own status type: it is mapped
 *                                           through config tracker.statusCategories)
 *          priority?,                       0 none, 1 urgent, 2 high, 3 medium, 4 low
 *          labels?, parent?,                parent = key of the parent issue
 *          branch?,                         branch name the tracker suggests
 *          assignee?, createdAt?, updatedAt?,
 *          source?}                         "assigned" (default) | "team-pool" | "manual"
 *       How a provider's fields map onto this is in the connector's usage notes, not here.
 *       The feature-record names (issueId, issueUrl, trackerStatus, trackerStatusCategory,
 *       parentKey, gitBranchName, issueCreatedAt, issueUpdatedAt) are accepted too.
 *       New assigned issues start at the first stage of the workflow, new pool/manual issues at `candidate`; a
 *       candidate now assigned to you is promoted. --prune-pool removes candidates missing
 *       from the input (claimed by someone else, closed, moved), except
 *       `manual` ones added by key. Candidates belong to the team backlog module
 *       (modules.teamPool): while it is off, pool and manual issues in the input are
 *       left out (reported as `ignored`) and nothing is pruned. Prints a JSON summary.
 *
 *   tracker-pending [--all]
 *       Print [{key, issueId, issueUrl, trackerStatus, trackerSync}] for every
 *       feature with a pending tracker write-back (status or transition, and/or assign-to-me)
 *       that may be written now. While the rule that writes them back (`automation.rules`,
 *       tracker-sync) is off, asks first, is a dry run or paused — or automation as a whole is
 *       paused — a write-back is listed only once the person released it from the Inbox; the
 *       ones left out are counted on stderr. --all lists them too (for the tick, which raises
 *       the Inbox item), each marked `held` with the reason: those are NOT to be written.
 *
 *   link-prs
 *       Read [{key, prs: LinkedPr[]}] on stdin (the pool PR check's result) and
 *       REPLACE each feature's linkedPrs, stamping linkedPrsCheckedAt. Pass
 *       prs: [] for keys checked with no match. Unknown keys are reported.
 *
 *   rekey <OLD_KEY> <NEW_KEY>
 *       Rename a feature record (e.g. OLD-123 → NEW-45), keeping
 *       its history and recording legacyKey.
 *
 *   apply-intents
 *       Drain `.swarm/inbox`, apply every intent (answer/approve/reject/
 *       trigger/stop/retry/park/resume/move/…) to the relevant feature, and print
 *       JSON {applied:[...]} describing what changed. When the last open
 *       question is answered, the feature returns to the stage the question
 *       stage names (`back`), or to the stage that asked. Approving a gate moves
 *       the feature to the gate's `next`, rejecting it to its `back`. `move`
 *       {key, stage, note?} is a person's move to any stage of the workflow —
 *       the way out for a feature whose stage the workflow no longer has.
 *
 *   next
 *       Print a JSON array [{key, stage, nextAgent|null, reason}] — for every
 *       feature, which specialist agent should act next. The stage → agent map
 *       is config `workflow.stages` (engine/workflow.ts). Blocked stages return
 *       a null nextAgent with a human-readable reason. A feature that has been
 *       "triggered" surfaces its nextAgent even when otherwise blocked-by-stage
 *       rules would normally still apply (trigger never overrides a human gate),
 *       and the trigger is cleared once reported.
 *       An agent whose required capabilities no connector provides is never
 *       dispatched. Per its `onMissing` policy the row is blocked with what to
 *       connect ({missing:[...]}), or the stage is skipped: the feature moves
 *       on with the reason in its history and log, and the row is for the
 *       stage it lands in.
 *       A blocked feature keeps the reason on its record (`hold`, and a log
 *       line when it changes) until the agent can run again. The tracker's
 *       capabilities are not required for a feature that has no tracker
 *       issue (a local task, a legacy record). A definition that does not
 *       parse blocks its stage the same way.
 *
 *   gate <KEY>
 *       `next` for one feature: prints its row, applies a skip, records or
 *       clears its hold. Leaves triggers alone. What the server asks before
 *       it starts a step outside a tick (the Trigger button, a new task).
 *
 *   render [--check] [--harness <id>] [--out <dir>]
 *       Write the harness files (.claude/agents, .claude/commands) from the
 *       canonical sources (agents/, commands/, the enabled packs/) and the
 *       config. --check writes nothing, also lints the sources, and exits 1
 *       when there is a problem.
 *
 *   set-stage <KEY> <stage> --by <who> [--note "..."] [--force]
 *       Transition a feature to <stage>, recording history. The move has to be
 *       one the workflow allows from the feature's stage (an agent stage: its
 *       `next`, its `back`, a question stage, blocked, failed), and an agent
 *       that works a stage may only move features out of its own; anything else
 *       is refused (exit 1) with what the definition does allow. A stage with
 *       `retries` that has sent the feature back that often already sends it to
 *       `blocked` instead. Entering a gate or a sign-off opens its pending
 *       approval (`gate-<stage>`). --force is a person's override: any stage of
 *       the workflow (never available to an agent that works a stage).
 *
 *   workflow [--check]
 *       The lifecycle in effect: {template, entry, question, stages (each with
 *       `leadsTo`), fixed, problems, orphaned}. `problems` is what is wrong with
 *       the definition (engine/lifecycle.ts `workflowProblems`, the agents'
 *       definitions included); `orphaned` lists features in a stage the workflow
 *       does not have. --check exits 1 when there is a problem.
 *
 *   patch <KEY>
 *       Read a partial Feature JSON on stdin and deep-merge it:
 *         - scalar fields overwrite (incl. repos[] — the touched-repo list),
 *         - questions/gates/testRuns merge-by-id, work merge-by-repo, else append,
 *         - logs/history append,
 *         - metrics shallow-merge.
 *       If the incoming stage differs from the current one, transition() is
 *       called (which pushes a history entry).
 *
 *   log <KEY> <agent> <level> <msg>
 *       Append a log entry to a feature.
 *
 *   lease <KEY> --agent <name>
 *       Claim the feature for the calling run (SWARM_RUN_ID / SWARM_SESSION_ID
 *       from the env). Exits 2 if another live run already holds it — the caller
 *       must stop rather than duplicate the work.
 *
 *   checkpoint <KEY> <phase> [--agent <name>] [--repo <r>] [--note "..."]
 *       Record a step-boundary progress marker (read back when resuming) and
 *       refresh the lease heartbeat.
 *
 *   release <KEY>
 *       Drop the calling run's lease (any stage transition drops it too).
 *
 *   test-start <KEY>
 *       Start (or resume) a test round for a feature in a stage whose work is test
 *       rounds (a stage with `testRounds`, or one the core testing agent works) — or an
 *       on-demand round for one in a stage that holds it for its pull requests (only a
 *       fail moves it). Refused in any other stage. Prints
 *       {n, evidenceDir} — save screenshots/logs anywhere; test-case copies them.
 *   test-env <KEY>
 *       Read TestEnv JSON on stdin ({kind: local|ephemeral|none, url, provider, instance, commits…}) and
 *       merge it into the running round.
 *   test-case <KEY>
 *       Read one TestCase (or an array) on stdin and record it in the running
 *       round, merged by id. pass/fail cases need ≥1 evidence item; evidence
 *       `path`s are copied into .swarm/evidence/<KEY>/<n>/.
 *   test-finish <KEY> --by <who>
 *       Read {summary, bugReport?, coverage?, manualChecks?} on stdin, compute
 *       the round's verdict from its cases and move the feature as its stage says:
 *       pass/partial → the stage's `next`, fail → its `back` (bugReport required) or
 *       blocked after testing.maxIterations rounds, blocked → blocked.
 *   test-report <KEY> [--json]
 *       Print the feature's test report as markdown (or the raw JSON).
 *   repos
 *       Print the repo registry (config.projects, checkout paths made absolute) as JSON.
 *   config [dotted.path]
 *       Print the effective config (defaults + .swarm/config.json +
 *       .swarm/config.local.json), validated, with secrets reduced to their
 *       status and projects[].path made absolute. With a path, print just that
 *       value, e.g. `config tracker` or `config server.port`.
 *   config-check
 *       Validate the config files; print warnings; exit 1 with the problems when invalid.
 *   start-ports --port <n> --client-port <n> [--from-config "PORT SWARM_CLIENT_PORT"]
 *       The ports scripts/start.sh uses: a taken default moves to a free one (saved locally); a taken chosen one stops it.
 *   pack list | pack new <name> | pack add <git URL | local folder> [--name <name>] [--no-typecheck] | pack remove <name> [--force]
 *       The packs under packs/ (engine/pack-cli.ts, docs/PACKS.md). Every directory there with a pack.ts
 *       is found by itself; `list` says for each whether it is enabled, where it came from and what it
 *       brings. `new` starts a pack from a copy of the demo pack, under names derived from <name>. `add`
 *       copies a folder or clones a repository there, rewrites the registry, compiles the pack against
 *       the core and prints what it brings; it enables nothing. `remove` deletes one; refused while the
 *       config lists the pack, unless --force.
 *   module-processes
 *       The separate processes of the enabled modules, one per line as
 *       `id|entry|ready|` or `id|entry|waiting|<what is missing>` (read by
 *       scripts/start.sh; never a value of a setting).
 *
 *   repo-add --name <n> [--path <dir>] [--repo <owner/repo>] [--description "..."]
 *       Register a repo the swarm may work in. Fails if the name is taken.
 *
 *   repo-remove <name> [--force]
 *       Unregister a repo. Refuses while unfinished features touch it unless
 *       --force; their worktrees and PRs are left alone.
 *
 * Machine-readable commands print JSON to stdout. Bad input or a missing
 * feature exits non-zero with a message on stderr.
 */

import fsSync, { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  SWARM_DIR,
  isBlocked,
  lifecycle,
  inTracker,
  nowIso,
  listFeatures,
  getFeature,
  saveFeature,
  deleteFeature,
  repoRegistry,
  statusMapOf,
  setStatusMap,
  upsertDiscovered,
  rekeyFeature,
  createLocalTask,
  linkTrackerIssue,
  TASK_KINDS,
  addRepo,
  removeRepo,
  transition,
  log as logFeature,
  drainInbox,
  enqueueIntent,
  type Feature,
  type Stage,
  type Question,
  type Gate,
  type TestRun,
  type WorkItem,
  type Inquiry,
  type Directive,
  type LogEntry,
  type HistoryEntry,
  type Intent,
  type InboxEnvelope,
  type FeatureSource,
  type LinkedPr,
  type TaskKind,
} from "./state.js";
import { installedModules, moduleOfIntent, moduleOn } from "./modules.js";
import { buildCatalog, checkGuards, effectiveRules, evaluateClaim, evaluateGate, evaluateSignoff, guardWords, policyWords, scheduleOpen, triggerWords, writeBackHold, type Catalog, type Condition, type EffectiveRule } from "./automation.js";
import { readPauses, readRecords, readRuleStates, writePause } from "./automation-store.js";
import { moduleProcessLines, moduleProcessStates } from "./module-processes.js";
import { choosePorts, setInConfigFile } from "./start-ports.js";
import { spawnSync } from "node:child_process";
import { CAPABILITIES } from "./connectors.js";
import { type SwarmConfig, ConfigError, STATUS_CATEGORIES, canonicalAgentId, isFeatureKey, isIssueKey, moduleEnabled, statusCategoryOf, isTrackerUrl, automationOf, loadConfig, loadConfigDetailed, publicConfig, saveConfig, statusTargetText, swarmRoot, trackerLabel } from "./config.js";
import { codeHostOf } from "./codehost.js";
import { LEGACY_CLI_COMMANDS, migrateIntent, migrateIssueFields } from "./migrations/state.js";
import { issueToFields } from "./tracker.js";
import { capabilityGate, findAgent, loadPacks, loadSources, trackerCapability } from "./agents.js";
import { HARNESS_CLIS, lintSources, renderAll } from "./render.js";
import { appendAudit, auditActor, auditCommands } from "./audit.js";
import { exportProfile, findExecutable, importProfile, onboardingDismissed, onboardingStatus, onboardingText } from "./settings.js";
import { addCheckpoint, leaseLive, readRuns, takeLease } from "./recovery.js";
import { computeNext, orphanedReason, stageAgents, type NextRow } from "./workflow.js";
import {
  SYSTEM_STAGES,
  allowedTargets,
  checkMove,
  finishableStages,
  hasStage,
  isIntakeStage,
  pullRequestStages,
  runsTestRounds,
  questionReturn,
  stageAgent,
  testRoundStages,
  stageOf,
  workflowProblems,
} from "./lifecycle.js";
import {
  DEFAULT_MAX_ITERATIONS,
  currentIteration,
  evidenceDir,
  failedRounds,
  nextStageFor,
  TESTING_AGENT,
  renderReportMarkdown,
  storeEvidence,
  validateCase,
  verdictOf,
  type TestCase,
  type TestEnv,
  type TestReport,
  type TestIteration,
  TEST_LAYERS,
} from "./testing.js";
import {
  RUN_AGENTS,
  getRun,
  isRunId,
  listRuns,
  logRun,
  nextRunId,
  saveRun,
  type OnDemandRun,
  type RunAgent,
  type RunTarget,
} from "./ondemand.js";

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const TRIGGERS_FILE = path.join(SWARM_DIR, "triggers.json");

function fail(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonInput<T>(raw: string, what: string): T {
  const trimmed = raw.trim();
  if (!trimmed) fail(`expected JSON ${what} on stdin, got nothing`);
  try {
    return JSON.parse(trimmed) as T;
  } catch (err: any) {
    return fail(`invalid JSON ${what} on stdin: ${err?.message ?? err}`);
  }
}

/**
 * A stage change asked for on the command line, checked against the
 * workflow: the stage it really leads to (a stage that has used up its
 * retries sends the item to `blocked`), or the process ends with the reason.
 */
function allowedMove(f: Feature, to: string, by: string, force: boolean): { to: Stage; note?: string } {
  const verdict = checkMove(lifecycle(), { from: f.stage, to, by, force, history: f.history });
  if (!verdict.ok) fail(`${f.key}: ${verdict.message}`);
  return { to: verdict.to, ...(verdict.note ? { note: verdict.note } : {}) };
}

// ---------------------------------------------------------------------------
// Trigger store — keys whose nextAgent must surface on the next `next` call.
// ---------------------------------------------------------------------------

async function readTriggers(): Promise<string[]> {
  try {
    const raw = await fs.readFile(TRIGGERS_FILE, "utf8");
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((k): k is string => typeof k === "string") : [];
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

async function writeTriggers(keys: string[]): Promise<void> {
  await fs.mkdir(SWARM_DIR, { recursive: true });
  const unique = Array.from(new Set(keys));
  const tmp = `${TRIGGERS_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(unique, null, 2));
  await fs.rename(tmp, TRIGGERS_FILE);
}

async function addTrigger(key: string): Promise<void> {
  const keys = await readTriggers();
  if (!keys.includes(key)) {
    keys.push(key);
    await writeTriggers(keys);
  }
}

async function clearTriggers(keysToClear: string[]): Promise<void> {
  if (keysToClear.length === 0) return;
  const keys = await readTriggers();
  const remaining = keys.filter((k) => !keysToClear.includes(k));
  if (remaining.length !== keys.length) await writeTriggers(remaining);
}

// ---------------------------------------------------------------------------
// argv flag parsing (no library)
// ---------------------------------------------------------------------------

/** Pull `--flag value` pairs out of a positional list. Returns flags + rest. */
function parseFlags(args: string[]): {
  flags: Record<string, string>;
  positionals: string[];
} {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = "true";
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdFeatures(): Promise<void> {
  printJson(await listFeatures());
}

async function cmdFeature(key: string | undefined): Promise<void> {
  if (!key) fail("usage: feature <KEY>");
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  printJson(f);
}

async function cmdReconcile(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const raw = parseJsonInput<Array<Record<string, unknown>>>(await readStdin(), "array");
  if (!Array.isArray(raw)) fail("reconcile expects a JSON array on stdin");
  const cfg = loadConfig();
  for (const item of raw) {
    if (!item || typeof item.key !== "string" || typeof item.title !== "string") fail(`reconcile item missing key/title: ${JSON.stringify(item)}`);
    // The key names the record's file and is what every other command looks the issue up by.
    // (A record that exists under the key is refreshed whatever today's pattern says; that creates no file.)
    if (!isFeatureKey(cfg, item.key) && !(await getFeature(item.key))) fail(`reconcile item has a key that is not an issue key: ${JSON.stringify(item.key)} (config tracker.keyPattern: ${cfg.tracker.keyPattern}). Nothing was written.`);
  }
  // The normalised issue shape (engine/tracker.ts) → the record's fields.
  const all = raw.map((item) => issueToFields(cfg, item));
  // Backlog candidates belong to the team backlog module (engine/team-pool.ts, loaded only while it is on): while it
  // is off none is taken in and none is pruned.
  const pool = await teamPool(cfg);
  const ignored = pool ? [] : all.filter((i) => i.source === "team-pool" || i.source === "manual").map((i) => i.key);
  const input = pool ? all : all.filter((i) => !ignored.includes(i.key));
  const created: string[] = [];
  const updated: string[] = [];
  const promoted: string[] = [];
  for (const item of input) {
    if (item.source !== undefined && !["assigned", "team-pool", "manual"].includes(item.source)) {
      fail(`reconcile item has bad source '${item.source}' (expected assigned|team-pool|manual)`);
    }
    const res = await upsertDiscovered({ ...item, source: item.source ?? "assigned" });
    (res.created ? created : updated).push(item.key);
    if (res.promoted) promoted.push(item.key);
  }

  // The candidates that left the backlog are dropped (the module's own rule).
  const pruned = pool && flags["prune-pool"] === "true" ? await pool.pruneCandidates(new Set(input.map((i) => i.key))) : [];

  printJson({ reconciled: input.length, created, updated, promoted, pruned, ...(ignored.length ? { ignored, note: "backlog issues were left out: the team backlog module is off (modules.teamPool.enabled)" } : {}) });
}

const PR_STATES = ["open", "closed", "merged", "draft"];

async function cmdLinkPrs(): Promise<void> {
  const input = parseJsonInput<Array<{ key: string; prs: LinkedPr[] }>>(await readStdin(), "array");
  if (!Array.isArray(input)) fail("link-prs expects a JSON array on stdin");
  const ts = nowIso();
  const linked: Record<string, number> = {};
  const unknown: string[] = [];
  for (const item of input) {
    if (!item || typeof item.key !== "string" || !Array.isArray(item.prs)) {
      fail(`link-prs item needs {key, prs: []}: ${JSON.stringify(item)}`);
    }
    for (const pr of item.prs) {
      if (typeof pr?.url !== "string" || typeof pr.number !== "number" || !PR_STATES.includes(pr.state)) {
        fail(`bad PR for ${item.key}: ${JSON.stringify(pr)} (needs url, number, state open|closed|merged|draft)`);
      }
    }
    const f = await getFeature(item.key);
    if (!f) {
      unknown.push(item.key);
      continue;
    }
    // De-dupe by URL; newest activity first.
    const byUrl = new Map(item.prs.map((p) => [p.url.replace(/\/$/, ""), p]));
    f.linkedPrs = [...byUrl.values()].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    f.linkedPrsCheckedAt = ts;
    await saveFeature(f);
    linked[f.key] = f.linkedPrs.length;
  }
  printJson({ checked: Object.keys(linked).length, withPrs: Object.entries(linked).filter(([, n]) => n > 0).map(([k]) => k), unknown });
}

/** The catalog and the rules in effect, as the server computes them. */
function automationInEffect(cfg: SwarmConfig): { catalog: Catalog; rules: EffectiveRule[]; auto: ReturnType<typeof automationOf> } {
  const lc = lifecycle();
  const catalog = buildCatalog({ agents: loadSources(CHECKOUT, cfg).agents, stages: lc.stages, modules: installedModules(), moduleOn: (m) => moduleOn(cfg, m), isWriteCapability: (c) => CAPABILITIES[c]?.write === true });
  const auto = automationOf(cfg);
  return { catalog, auto, rules: effectiveRules(auto, catalog, lc.stages.filter((st) => st.kind === "agent").map((st) => st.id)) };
}

async function cmdTrackerPending(args: string[] = []): Promise<void> {
  const { flags } = parseFlags(args);
  // Whether write-backs may be written without a person is the rule's to say: whoever flushes them (pr-sync, the analyst) reads this list.
  const { auto, rules } = automationInEffect(loadConfig());
  const hold = writeBackHold(auto, rules, readPauses(path.join(swarmRoot(), ".swarm")));
  const pending = (await listFeatures()).filter((f) => f.trackerSync?.status === "pending");
  const held = (f: Feature): boolean => !!hold && !f.trackerSync?.releasedAt;
  const rows = pending
    .filter((f) => flags.all === "true" || !held(f))
    .map((f) => ({
      key: f.key,
      issueId: f.issueId,
      issueUrl: f.issueUrl,
      trackerStatus: f.trackerStatus,
      trackerSync: f.trackerSync,
      ...(held(f) ? { held: hold } : {}),
    }));
  const left = pending.filter(held).length;
  if (left && flags.all !== "true") process.stderr.write(`tracker-pending: ${left} write-back(s) not listed — ${hold}. They are written once you release them in the Inbox, or once the rule writes them again; do not write them.\n`);
  printJson(rows);
}

// ---------------------------------------------------------------------------
// Local tasks (not on the tracker yet)
// ---------------------------------------------------------------------------

async function cmdCreateTask(): Promise<void> {
  const raw = parseJsonInput<any>(await readStdin(), "object");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("create-task expects a JSON object");
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  if (title.length < 3 || title.length > 200) fail("title must be 3–200 characters");
  if (description.length < 10) fail("description must say what happened (at least 10 characters)");
  if (description.length > 20000) fail("description is too long (max 20,000 characters)");
  const taskKind = (raw.taskKind ?? "task") as TaskKind;
  if (!TASK_KINDS.includes(taskKind)) fail(`taskKind must be ${TASK_KINDS.join("|")}`);
  const strList = (v: unknown, what: string): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(`${what} must be an array of strings`);
    return [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))].slice(0, 20);
  };
  const related = strList(raw.related, "related");
  const repos = strList(raw.repos, "repos");
  if (repos?.length) {
    const known = new Set(repoRegistry().map((r) => r.name));
    const unknown = repos.filter((r) => !known.has(r));
    if (unknown.length) fail(`unknown repo(s): ${unknown.join(", ")} (see config.repos)`);
  }
  if (raw.priority !== undefined && (!Number.isInteger(raw.priority) || raw.priority < 0 || raw.priority > 4)) fail("priority must be 0-4");
  const f = await createLocalTask({ title, description, taskKind, related, repos, priority: raw.priority, startNow: raw.startNow !== false });
  printJson(f);
}

function issueCreateClaimable(f: Feature, now = Date.now()): string | null {
  if (f.source !== "local") return "not a local task";
  if (f.issueId || f.issueUrl) return "already has a tracker issue";
  const lc = f.trackerCreate;
  if (!lc || lc.status !== "pending") return "no pending issue creation";
  if (lc.claimedAt && now - Date.parse(lc.claimedAt) < ISSUE_CREATE_CLAIM_STALE_MS) return `claimed by ${lc.claimedBy} at ${lc.claimedAt}`;
  if (leaseLive(f, readRuns())) return `a ${f.lease?.agent ?? "step"} run is working on it — re-keying now would break that run; retry after it finishes`;
  return null;
}

async function cmdIssueCreates(): Promise<void> {
  const out = [];
  for (const f of await listFeatures()) {
    if (f.trackerCreate?.status !== "pending") continue;
    const why = issueCreateClaimable(f);
    out.push({ key: f.key, title: f.title, stage: f.stage, ready: why === null, reason: why ?? "ready", team: f.trackerCreate.team, note: f.trackerCreate.note });
  }
  printJson(out);
}

async function cmdClaimIssueCreate(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: claim-issue-create <KEY> --by <who>";
  if (!flags.by || !positionals[0]) fail(usage);
  const f = await getFeature(positionals[0]);
  if (!f) fail(`feature not found: ${positionals[0]}`);
  const why = issueCreateClaimable(f);
  if (why) fail(`refused: ${f.key}: ${why}`);
  f.trackerCreate = { ...f.trackerCreate!, claimedAt: nowIso(), claimedBy: flags.by };
  logFeature(f, flags.by, "info", "claimed tracker issue creation");
  await saveFeature(f);
  const cfg = loadConfig();
  printJson({
    ok: true,
    key: f.key,
    team: f.trackerCreate.team ?? (cfg.tracker.team || undefined),
    // Where the new issue should stand for the task's current stage: a status name, or {status?, transition?}.
    status: statusMapOf(cfg)[f.stage] ?? null,
    note: f.trackerCreate.note,
  });
}

async function cmdLinkIssue(args: string[]): Promise<void> {
  const localKey = args[0];
  if (!localKey) fail("usage: link-issue <LOCAL-KEY>  (issue JSON on stdin)");
  const given = parseJsonInput<any>(await readStdin(), "object");
  const cfg = loadConfig();
  if (!given || typeof given !== "object") fail("link-issue expects the issue as a JSON object");
  const raw = issueToFields(cfg, { title: "", ...given });
  if (!isIssueKey(cfg, raw.key)) fail(`issue.key must be an issue key matching ${cfg.tracker.keyPattern} (config tracker.keyPattern)`);
  if (typeof raw.issueId !== "string" || !raw.issueId) fail("issue.id (the tracker's internal id of the issue) required");
  if (!isTrackerUrl(cfg, raw.issueUrl)) fail(`issue.url must be the address of the issue page${cfg.tracker.issueUrlTemplate ? ` (config tracker.issueUrlTemplate: ${cfg.tracker.issueUrlTemplate})` : ""}`);
  try {
    const f = await linkTrackerIssue(localKey, raw as typeof raw & { issueId: string; issueUrl: string });
    printJson({ ok: true, from: localKey, to: f.key, stage: f.stage, trackerSync: f.trackerSync ?? null });
  } catch (err: any) {
    fail(err?.message ?? String(err));
  }
}

async function cmdFailIssueCreate(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = 'usage: fail-issue-create <KEY> --by <who> --error "<msg>"';
  if (!flags.by || !flags.error || !positionals[0]) fail(usage);
  const f = await getFeature(positionals[0]);
  if (!f) fail(`feature not found: ${positionals[0]}`);
  if (!f.trackerCreate) fail(`${f.key} has no issue creation request`);
  f.trackerCreate = { ...f.trackerCreate, status: "failed", error: flags.error, claimedAt: undefined, claimedBy: undefined };
  logFeature(f, flags.by, "error", `tracker issue creation failed: ${flags.error}`);
  await saveFeature(f);
  printJson({ ok: true, key: f.key, trackerCreate: f.trackerCreate });
}

async function cmdRekey(args: string[]): Promise<void> {
  const [oldKey, newKey] = args;
  if (!oldKey || !newKey) fail("usage: rekey <OLD_KEY> <NEW_KEY>");
  try {
    const f = await rekeyFeature(oldKey, newKey);
    printJson({ ok: true, from: oldKey, to: f.key, stage: f.stage });
  } catch (err: any) {
    fail(err?.message ?? String(err));
  }
}

interface AppliedChange {
  intent: Intent["kind"];
  key: string;
  ok: boolean;
  detail: string;
}

async function applyAnswer(
  f: Feature,
  intent: Extract<Intent, { kind: "answer" }>,
): Promise<AppliedChange> {
  const q = f.questions.find((x) => x.id === intent.questionId);
  if (!q) {
    return { intent: "answer", key: f.key, ok: false, detail: `no question ${intent.questionId}` };
  }
  q.answer = intent.answer;
  q.answeredAt = nowIso();
  logFeature(f, "ui", "info", `answered question ${q.id}`);
  let detail = `answered ${q.id}`;
  const allAnswered =
    f.questions.length > 0 && f.questions.every((x) => x.answer !== undefined && x.answer !== "");
  const lc = lifecycle();
  if (allAnswered && stageOf(lc, f.stage)?.kind === "question") {
    // Answers feed back INTO the work that asked: the stage the question stage
    // leads back to (its `back`, else the stage that raised the questions) runs
    // again to incorporate them. We do NOT jump past it — that would skip the
    // agent's chance to act on the answers.
    const back = questionReturn(lc, f.stage, f.history);
    transition(f, back, "ui", `all questions answered; back to ${back}`);
    detail += `; all answered -> ${back} (its agent incorporates the answers)`;
  }
  await saveFeature(f);
  return { intent: "answer", key: f.key, ok: true, detail };
}

async function applyApprove(
  f: Feature,
  intent: Extract<Intent, { kind: "approve" }>,
): Promise<AppliedChange> {
  const g = f.gates.find((x) => x.id === intent.gateId);
  if (!g) {
    return { intent: "approve", key: f.key, ok: false, detail: `no gate ${intent.gateId}` };
  }
  // Who decided: a person through the UI, or the automation rule that did (`automation:<rule>`): the history says which.
  const by = intent.by ?? "ui";
  g.status = "approved";
  g.decidedAt = nowIso();
  if (intent.note) g.note = intent.note;
  logFeature(f, by, "info", `approved gate ${g.id}${intent.note ? `: ${intent.note}` : ""}`);
  let detail = `approved ${g.id}`;
  // Approving a gate while the feature is blocked on it advances to the stage
  // the gate guards: the one the decision names, else the `next` of the stage
  // the feature waits in (when the decision names a stage the workflow no longer has).
  if (isBlocked(f.stage)) {
    const lc = lifecycle();
    const to = hasStage(lc, g.stage) ? g.stage : stageOf(lc, f.stage)?.next;
    if (!to || !hasStage(lc, to)) {
      await saveFeature(f);
      return { intent: "approve", key: f.key, ok: false, detail: `approved ${g.id}, but '${g.stage}' is not a stage of the current workflow — move the item to a stage that exists` };
    }
    transition(f, to, by, intent.note ?? "gate approved");
    detail += ` -> ${to}`;
  }
  await saveFeature(f);
  return { intent: "approve", key: f.key, ok: true, detail };
}

async function applyReject(
  f: Feature,
  intent: Extract<Intent, { kind: "reject" }>,
): Promise<AppliedChange> {
  const g = f.gates.find((x) => x.id === intent.gateId);
  if (!g) {
    return { intent: "reject", key: f.key, ok: false, detail: `no gate ${intent.gateId}` };
  }
  g.status = "rejected";
  g.decidedAt = nowIso();
  if (intent.note) g.note = intent.note;
  logFeature(f, "ui", "warn", `rejected gate ${g.id}${intent.note ? `: ${intent.note}` : ""}`);
  const lc = lifecycle();
  const named = [g.onReject, stageOf(lc, f.stage)?.back].find((s) => hasStage(lc, s));
  const back: Stage = named ?? lc.entry;
  transition(f, back, "ui", intent.note ?? "gate rejected");
  await saveFeature(f);
  return { intent: "reject", key: f.key, ok: true, detail: `rejected ${g.id} -> ${back}` };
}

async function applyTrigger(
  f: Feature,
  _intent: Extract<Intent, { kind: "trigger" }>,
): Promise<AppliedChange> {
  await addTrigger(f.key);
  // Starting work on a fresh issue is visible at once: a stage that only
  // queues work for the next stage of the same agent hands on right away
  // (which also queues the mapped tracker status, e.g. "In Progress").
  const lc = lifecycle();
  if (isIntakeStage(lc, f.stage)) {
    transition(f, stageOf(lc, f.stage)!.next!, "ui", "work started (triggered)");
  }
  logFeature(f, "ui", "info", "triggered: next step requested now");
  await saveFeature(f);
  return { intent: "trigger", key: f.key, ok: true, detail: `marked for next-step trigger (stage=${f.stage})` };
}

async function applyStop(
  f: Feature,
  _intent: Extract<Intent, { kind: "stop" }>,
): Promise<AppliedChange> {
  if (f.stage === "blocked") {
    return { intent: "stop", key: f.key, ok: true, detail: "already blocked" };
  }
  transition(f, "blocked", "ui", "stopped by user");
  logFeature(f, "ui", "warn", "stopped by user");
  await saveFeature(f);
  return { intent: "stop", key: f.key, ok: true, detail: "-> blocked" };
}

async function applyAsk(
  f: Feature,
  intent: Extract<Intent, { kind: "ask" }>,
): Promise<AppliedChange> {
  const id = randomUUID().slice(0, 8);
  f.inquiries = f.inquiries ?? [];
  f.inquiries.push({ id, question: intent.question, askedAt: nowIso(), status: "pending" });
  logFeature(f, "ui", "info", `inquiry posted: ${intent.question.slice(0, 80)}`);
  await saveFeature(f);
  return { intent: "ask", key: f.key, ok: true, detail: `inquiry ${id} queued` };
}

async function applyInstruct(
  f: Feature,
  intent: Extract<Intent, { kind: "instruct" }>,
): Promise<AppliedChange> {
  const id = randomUUID().slice(0, 8);
  f.directives = f.directives ?? [];
  f.directives.push({ id, instruction: intent.instruction, requestedAt: nowIso(), status: "pending" });
  logFeature(f, "ui", "info", `instruction posted: ${intent.instruction.slice(0, 80)}`);
  await saveFeature(f);
  return { intent: "instruct", key: f.key, ok: true, detail: `directive ${id} queued` };
}

async function applyPark(
  f: Feature,
  _intent: Extract<Intent, { kind: "park" }>,
): Promise<AppliedChange> {
  if (f.stage === "backlog") {
    return { intent: "park", key: f.key, ok: true, detail: "already in backlog" };
  }
  f.parkedFrom = f.stage; // remember where to resume to
  transition(f, "backlog", "ui", "parked to backlog by user");
  logFeature(f, "ui", "info", `parked to backlog (was ${f.parkedFrom})`);
  await saveFeature(f);
  return { intent: "park", key: f.key, ok: true, detail: `-> backlog (from ${f.parkedFrom})` };
}

async function applyResume(
  f: Feature,
  _intent: Extract<Intent, { kind: "resume" }>,
): Promise<AppliedChange> {
  if (f.stage !== "backlog") {
    return { intent: "resume", key: f.key, ok: false, detail: "not in backlog" };
  }
  const lc = lifecycle();
  // A stage the workflow no longer has is not a place to resume to: start over at the first stage.
  const target: Stage = f.parkedFrom && hasStage(lc, f.parkedFrom) ? f.parkedFrom : lc.entry;
  f.parkedFrom = undefined;
  transition(f, target, "ui", "resumed from backlog");
  logFeature(f, "ui", "info", `resumed from backlog -> ${target}`);
  await saveFeature(f);
  return { intent: "resume", key: f.key, ok: true, detail: `-> ${target}` };
}

async function applyRetry(
  f: Feature,
  _intent: Extract<Intent, { kind: "retry" }>,
): Promise<AppliedChange> {
  if (!RETRYABLE_STAGES.includes(f.stage)) {
    return {
      intent: "retry",
      key: f.key,
      ok: false,
      detail: `not failed/blocked (stage=${f.stage}); ignored`,
    };
  }
  if (leaseLive(f, readRuns())) {
    return { intent: "retry", key: f.key, ok: false, detail: `a ${f.lease?.agent ?? "step"} run is still working on it; retry after it finishes` };
  }
  const from = f.stage;
  const target = retryTarget(f);
  f.error = undefined;
  transition(f, target, "ui", `retry from ${from}`);
  logFeature(f, "ui", "info", `retry: ${from} -> ${target} (re-runs that step)`);
  await saveFeature(f);
  return { intent: "retry", key: f.key, ok: true, detail: `${from} -> ${target}` };
}

/** Stages Retry can bring a feature back from. */
const RETRYABLE_STAGES: Stage[] = ["failed", "blocked"];

/**
 * The stage to re-enter on Retry: the one the feature was in when it last
 * entered failed/blocked. Walks back past failed↔blocked hops (e.g. stopped
 * while already failed) so it lands on a real working stage.
 */
function retryTarget(f: Feature): Stage {
  const lc = lifecycle();
  for (let i = f.history.length - 1; i >= 0; i--) {
    const h = f.history[i];
    // A stage the workflow no longer has is skipped: retry lands on the last working stage that still exists.
    if (RETRYABLE_STAGES.includes(h.to) && h.from && !RETRYABLE_STAGES.includes(h.from) && hasStage(lc, h.from)) return h.from;
  }
  return lc.entry;
}

async function applyFinish(
  f: Feature,
  _intent: Extract<Intent, { kind: "finish" }>,
): Promise<AppliedChange> {
  if (f.stage === "done") {
    return { intent: "finish", key: f.key, ok: true, detail: "already done" };
  }
  // Finishable: the stages where the change is out for review or merged (the first one that holds its pull requests, and those after it), and blocked.
  const finishable = finishableStages(lifecycle());
  if (!finishable.includes(f.stage)) {
    return {
      intent: "finish",
      key: f.key,
      ok: false,
      detail: `refused: can only finish from ${finishable.join("/")} (stage=${f.stage})`,
    };
  }
  // transition() queues the tracker write-back for the mapped done status; the
  // tracker-sync agent performs it and flips trackerSync to "done".
  transition(f, "done", "ui", "marked done by user");
  const target = f.trackerSync?.status === "pending" ? statusTargetText(f.trackerSync.transition ? { transition: f.trackerSync.transition, status: f.trackerSync.target } : f.trackerSync.target) : undefined;
  logFeature(f, "ui", "info", target ? `marked done; tracker → ${target} queued` : "marked done");
  await saveFeature(f);
  return {
    intent: "finish",
    key: f.key,
    ok: true,
    detail: target ? `-> done; tracker→${target} queued` : "-> done",
  };
}

/**
 * The engine side of the team backlog module (./team-pool.ts): loaded while
 * the module is on, null while it is off — then no candidate is taken in and
 * its intents (`claim`, `dismiss`) are refused.
 */
async function teamPool(cfg: Parameters<typeof moduleEnabled>[0]): Promise<typeof import("./team-pool.js") | null> {
  return moduleEnabled(cfg, "teamPool") ? import("./team-pool.js") : null;
}

/** The answer to an intent of a module that is off. */
function moduleOffChange(intent: Intent, owner: { id: string; title: string }): AppliedChange {
  return { intent: intent.kind, key: intent.key, ok: false, detail: `refused: '${intent.kind}' belongs to the module '${owner.id}' (${owner.title}), which is switched off (modules.${owner.id}.enabled)` };
}

/**
 * Close a task from ANY stage — typically old/stale work, or a pool candidate
 * nobody will pick up. Moves it to a terminal stage (`canceled` by default, or
 * `done`); the transition queues the tracker status from statusMap so the
 * issue closes on the tracker too. Local branches/worktrees/PRs are left alone.
 */
async function applyClose(
  f: Feature,
  intent: Extract<Intent, { kind: "close" }>,
): Promise<AppliedChange> {
  const to: Stage = intent.resolution === "done" ? "done" : "canceled";
  if (f.stage === to) {
    return { intent: "close", key: f.key, ok: true, detail: `already ${to}` };
  }
  const from = f.stage;
  f.dismissed = undefined;
  f.parkedFrom = undefined;
  transition(f, to, "ui", intent.note ?? `closed by user (was ${from})`);
  const target = f.trackerSync?.status === "pending" ? statusTargetText(f.trackerSync.transition ? { transition: f.trackerSync.transition, status: f.trackerSync.target } : f.trackerSync.target) : undefined;
  const openPrs = f.work.filter((w) => w.prStatus === "open" || w.prStatus === "approved" || w.prStatus === "changes_requested");
  logFeature(
    f,
    "ui",
    "info",
    `closed as ${to} (was ${from})${target ? `; tracker → ${target} queued` : ""}` +
      (openPrs.length ? `; ${openPrs.length} PR(s) still open — close them on the code host if needed` : ""),
  );
  await saveFeature(f);
  return {
    intent: "close",
    key: f.key,
    ok: true,
    detail: `${from} -> ${to}${target ? `; tracker→${target} queued` : " (no tracker issue)"}`,
  };
}

const ISSUE_CREATE_CLAIM_STALE_MS = 30 * 60 * 1000;

async function applyCreateIssue(
  f: Feature,
  intent: Extract<Intent, { kind: "create-issue" }>,
): Promise<AppliedChange> {
  const res = (ok: boolean, detail: string): AppliedChange => ({ intent: "create-issue", key: f.key, ok, detail });
  if (f.source !== "local") return res(false, "only local tasks get a tracker issue created here");
  if (f.issueId || f.issueUrl) return res(true, "already has a tracker issue");
  if (!f.analysis?.trim()) return res(false, "analyze it first — the tracker issue is created from a confirmed analysis");
  const lc = f.trackerCreate;
  if (lc?.status === "pending" && lc.claimedAt && Date.now() - Date.parse(lc.claimedAt) < ISSUE_CREATE_CLAIM_STALE_MS)
    return res(true, `already being created (${lc.claimedBy})`);
  f.trackerCreate = { status: "pending", requestedAt: nowIso(), team: intent.team?.trim() || undefined, note: intent.note?.trim() || undefined };
  logFeature(f, "ui", "info", `tracker issue requested${intent.team ? ` in ${intent.team}` : ""}`);
  await saveFeature(f);
  return res(true, "tracker issue creation queued");
}

/**
 * A person's move of an item to any stage of the workflow — the way out for a
 * record whose stage the workflow no longer has, and an override otherwise.
 */
async function applyMove(
  f: Feature,
  intent: Extract<Intent, { kind: "move" }>,
): Promise<AppliedChange> {
  const res = (ok: boolean, detail: string): AppliedChange => ({ intent: "move", key: f.key, ok, detail });
  const lc = lifecycle();
  if (!hasStage(lc, intent.stage)) return res(false, `refused: '${intent.stage}' is not a stage of the current workflow (${[...lc.stages, ...lc.system].map((s) => s.id).join(", ")})`);
  if (intent.stage === "candidate") return res(false, "refused: an item cannot be moved back to the team backlog");
  if (f.stage === intent.stage) return res(true, `already in ${intent.stage}`);
  if (leaseLive(f, readRuns())) return res(false, `a ${f.lease?.agent ?? "step"} run is still working on it; move it after it finishes (or stop it first)`);
  const from = f.stage;
  f.error = undefined;
  if (intent.stage !== "backlog") f.parkedFrom = undefined;
  transition(f, intent.stage, intent.by ?? "ui", intent.note ?? `moved by user (was ${from})`);
  logFeature(f, intent.by ?? "ui", "info", `moved${intent.by ? "" : " by user"}: ${from} -> ${intent.stage}`);
  await saveFeature(f);
  return res(true, `${from} -> ${intent.stage}`);
}

async function applyDelete(
  f: Feature,
  _intent: Extract<Intent, { kind: "delete" }>,
): Promise<AppliedChange> {
  // Only finished features (or unclaimed pool candidates) may be deleted from
  // the board. Anything still in flight (or parked/blocked/failed) must be
  // resolved first, so an errant delete can never discard active work.
  if (f.stage !== "done" && f.stage !== "canceled" && f.stage !== "candidate") {
    return {
      intent: "delete",
      key: f.key,
      ok: false,
      detail: `refused: only 'done', 'canceled' or 'candidate' features can be deleted (stage=${f.stage})`,
    };
  }
  const removed = await deleteFeature(f.key);
  return {
    intent: "delete",
    key: f.key,
    ok: removed,
    detail: removed ? "deleted" : "already gone",
  };
}

async function cmdApplyIntents(): Promise<void> {
  const envelopes: InboxEnvelope[] = await drainInbox();
  const applied: AppliedChange[] = [];
  const intentCfg = loadConfig();

  for (const env of envelopes) {
    const intent = env.intent;
    const f = await getFeature(intent.key);
    if (!f) {
      applied.push({
        intent: intent.kind,
        key: intent.key,
        ok: false,
        detail: "feature not found",
      });
      continue;
    }
    switch (intent.kind) {
      case "answer":
        applied.push(await applyAnswer(f, intent));
        break;
      case "approve":
        applied.push(await applyApprove(f, intent));
        break;
      case "reject":
        applied.push(await applyReject(f, intent));
        break;
      case "trigger":
        applied.push(await applyTrigger(f, intent));
        break;
      case "stop":
        applied.push(await applyStop(f, intent));
        break;
      case "retry":
        applied.push(await applyRetry(f, intent));
        break;
      case "park":
        applied.push(await applyPark(f, intent));
        break;
      case "resume":
        applied.push(await applyResume(f, intent));
        break;
      case "ask":
        applied.push(await applyAsk(f, intent));
        break;
      case "instruct":
        applied.push(await applyInstruct(f, intent));
        break;
      case "finish":
        applied.push(await applyFinish(f, intent));
        break;
      case "delete":
        applied.push(await applyDelete(f, intent));
        break;
      case "move":
        applied.push(await applyMove(f, intent));
        break;
      case "claim":
      case "dismiss": {
        // Intents of the team backlog module: applied by its engine file, refused while it is off.
        const pool = await teamPool(intentCfg);
        if (!pool) applied.push(moduleOffChange(intent, moduleOfIntent(intent.kind) ?? { id: "teamPool", title: "Team backlog" }));
        else applied.push(intent.kind === "claim" ? await pool.applyClaim(f, intent) : await pool.applyDismiss(f, intent));
        break;
      }
      case "close":
        applied.push(await applyClose(f, intent));
        break;
      case "create-issue":
        applied.push(await applyCreateIssue(f, intent));
        break;
      default: {
        // Exhaustiveness guard.
        const _never: never = intent;
        applied.push({
          intent: (_never as any)?.kind ?? "unknown",
          key: (_never as any)?.key ?? "?",
          ok: false,
          detail: "unknown intent kind",
        });
      }
    }
  }

  printJson({ applied });
}

/** The swarm checkout this CLI runs from: holds agents/, commands/ and packs/. */
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The dispatch decision for every feature, or for one (`only`). Skipped
 * stages are applied, and a feature whose agent cannot be started gets the
 * reason on record (`hold`, plus a log line when it changes) so the board can
 * say what to connect.
 */
async function decideNext(only?: string): Promise<{ rows: NextRow[]; cleared: string[] }> {
  const runs = readRuns();
  const cfg = loadConfig();
  const { packs } = loadPacks(CHECKOUT, cfg.packs);
  // An agent whose required capabilities are not connected is never dispatched: its policy says what happens instead.
  // The tracker's capabilities are not required for a feature that has no tracker issue.
  const gate = (agent: string, f: Feature) => capabilityGate(findAgent(CHECKOUT, cfg, agent), cfg, packs, inTracker(f) ? {} : { exempt: trackerCapability });
  const triggered = only ? [] : await readTriggers();
  const load = async (): Promise<Feature[]> => {
    if (!only) return listFeatures();
    const f = await getFeature(only);
    return f ? [f] : [];
  };
  const lc = lifecycle();
  const decide = async () => computeNext({ features: await load(), lifecycle: lc, agents: stageAgents(cfg), triggered, leaseLive: (f) => leaseLive(f, runs), gate });
  let result = await decide();
  // Stages the engine passes itself (skipped, or a wait that is over): move the feature on with the reason on record, then decide again for the stage it lands in.
  for (let pass = 0; pass <= lc.stages.length && result.rows.some((r) => r.skipTo); pass++) {
    for (const row of result.rows.filter((r) => r.skipTo)) {
      const f = await getFeature(row.key);
      if (!f || f.stage !== row.stage) continue;
      logFeature(f, "engine", row.reason.startsWith("skipped") ? "warn" : "info", `stage ${row.stage} ${row.reason}`);
      transition(f, row.skipTo!, "engine", row.reason);
      await saveFeature(f);
    }
    result = await decide();
  }
  // Held features: record why, once per reason; clear it when the agent can run again.
  for (const row of result.rows) {
    const held = (row.missing !== undefined && !row.skipTo) || row.orphaned === true;
    const f = await getFeature(row.key);
    if (!f || f.stage !== row.stage) continue;
    if (held && f.hold?.reason !== row.reason) {
      f.hold = { agent: stageAgents(cfg)[f.stage] ?? "", missing: row.missing ?? [], reason: row.reason, since: nowIso() };
      logFeature(f, "engine", "warn", `stage ${f.stage} ${row.reason}`);
      await saveFeature(f);
    } else if (!held && f.hold) {
      logFeature(f, "engine", "info", `stage ${f.stage}: ${f.hold.agent || "the item"} can ${f.hold.agent ? "run" : "move"} again`);
      f.hold = undefined;
      await saveFeature(f);
    }
  }
  return result;
}

async function cmdNext(): Promise<void> {
  const result = await decideNext();
  await clearTriggers(result.cleared);
  printJson(result.rows);
}

/** `next` for one feature: the row, with skips applied and a hold recorded. Triggers are left alone. */
async function cmdGate(key: string | undefined): Promise<void> {
  if (!key) fail("usage: gate <KEY>");
  const { rows } = await decideNext(key);
  if (!rows.length) fail(`feature not found: ${key}`);
  printJson(rows[0]);
}

/**
 * Write the harness files (agent and command definitions) from the canonical
 * sources and the config. `--check` writes nothing and fails when a source
 * has a problem; `--harness <id>` renders for another harness than the
 * default; `--out <dir>` writes below another directory.
 */
function cmdRender(args: string[]): void {
  const { flags } = parseFlags(args);
  const cfg = loadConfig();
  const result = renderAll({
    root: CHECKOUT,
    config: cfg,
    configRoot: swarmRoot(),
    ...(typeof flags.harness === "string" ? { harness: flags.harness } : {}),
    ...(typeof flags.out === "string" ? { outDir: path.resolve(flags.out) } : {}),
    dryRun: !!flags.check,
  });
  const lint = flags.check ? lintSources(loadSources(CHECKOUT, cfg), CHECKOUT).filter((p) => !result.problems.includes(p)) : [];
  const problems = [...result.problems, ...lint];
  printJson({
    harness: result.harness,
    agents: result.files.filter((f) => f.tools).length,
    commands: result.files.filter((f) => !f.tools).length,
    written: result.written,
    unchanged: result.unchanged.length,
    removed: result.removed,
    problems,
  });
  if (flags.check && problems.length) process.exit(1);
}

async function cmdSetStage(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const [key, stage] = positionals;
  if (!key || !stage) fail('usage: set-stage <KEY> <stage> --by <who> [--note "..."] [--force]');
  const by = flags.by;
  if (!by) fail("set-stage requires --by <who>");
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  const move = allowedMove(f, stage, by, flags.force === "true");
  if (move.to !== stage) {
    f.error = move.note;
    logFeature(f, "engine", "warn", `${by} asked for ${stage}: ${move.note}`);
  }
  transition(f, move.to, by, move.to !== stage ? move.note : flags.note);
  await saveFeature(f);
  printJson(f);
}

/** Merge an array of records by `id`: matching ids deep-merge, else append. */
function mergeById<T extends { id: string }>(current: T[], incoming: T[] | undefined): T[] {
  return mergeByKey(current, incoming, "id");
}

/** Merge an incoming array into current, matching items on `keyField` (else append). */
function mergeByKey<T extends Record<string, any>>(
  current: T[],
  incoming: T[] | undefined,
  keyField: keyof T,
): T[] {
  if (!incoming) return current;
  const out = current.slice();
  for (const item of incoming) {
    const idx = out.findIndex((x) => x[keyField] === item[keyField]);
    if (idx >= 0) {
      out[idx] = { ...out[idx], ...item };
    } else {
      out.push(item);
    }
  }
  return out;
}

type FeaturePatch = Partial<Feature>;

async function cmdPatch(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const key = positionals[0];
  if (!key) fail("usage: patch <KEY> [--by <who>] [--force]  (partial Feature JSON on stdin)");
  const patch = parseJsonInput<FeaturePatch>(await readStdin(), "object");
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    fail("patch expects a JSON object on stdin");
  }
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);

  // Field names of an earlier state version are accepted (and win over what the
  // record holds, like any patched field); the status category is stored as a
  // neutral category whatever name the tracker has for it.
  migrateIssueFields(patch);
  if (typeof (patch as any).trackerStatusCategory === "string") {
    const given = (patch as any).trackerStatusCategory as string;
    const status = typeof patch.trackerStatus === "string" ? patch.trackerStatus : undefined;
    const category = statusCategoryOf(loadConfig(), given, status);
    if (category) (patch as any).trackerStatusCategory = category;
    else {
      delete (patch as any).trackerStatusCategory;
      process.stderr.write(`patch: trackerStatusCategory ${JSON.stringify(given)} is not a status category (${STATUS_CATEGORIES.join(", ")}) nor one of the tracker's names for one (config tracker.statusCategories); left unchanged\n`);
    }
  }

  // Pull out fields with bespoke merge rules so the generic scalar copy below
  // does not clobber them.
  const {
    stage: incomingStage,
    questions,
    gates,
    testRuns,
    work,
    inquiries,
    directives,
    logs,
    history,
    metrics,
    testReport: _ignoreTestReport, // only the test-* commands write it
    key: _ignoreKey, // never let the key be rewritten
    createdAt: _ignoreCreated,
    updatedAt: _ignoreUpdated,
    ...scalars
  } = patch;

  // Scalar / plain fields: overwrite when present (skip undefined).
  for (const [k, v] of Object.entries(scalars)) {
    if (v !== undefined) (f as any)[k] = v;
  }

  // Arrays merged by id.
  f.questions = mergeById<Question>(f.questions, questions);
  f.gates = mergeById<Gate>(f.gates, gates);
  f.testRuns = mergeById<TestRun>(f.testRuns, testRuns);
  // Per-repo work merged by repo name so implementer (branch) and pr-manager
  // (prUrl) can each patch the same repo's entry without clobbering.
  f.work = mergeByKey<WorkItem>(f.work, work, "repo");
  // Inquiries (your questions to the agents) merged by id so an answer can be filled in.
  f.inquiries = mergeById<Inquiry>(f.inquiries ?? [], inquiries);
  // Directives (your instructions to the agents) merged by id so a result can be filled in.
  f.directives = mergeById<Directive>(f.directives ?? [], directives);

  // Append-only arrays.
  if (logs && logs.length) f.logs.push(...(logs as LogEntry[]));
  if (history && history.length) f.history.push(...(history as HistoryEntry[]));

  // metrics shallow-merge.
  if (metrics) {
    f.metrics = { ...(f.metrics ?? {}), ...metrics };
  }

  // Stage change goes through transition() (pushes a history entry).
  if (incomingStage && incomingStage !== f.stage) {
    if (typeof incomingStage !== "string") fail("stage in patch must be a stage id");
    const by = flags.by ?? "patch";
    const move = allowedMove(f, incomingStage, by, flags.force === "true");
    if (move.to !== incomingStage) {
      f.error = move.note;
      logFeature(f, "engine", "warn", `${by} asked for ${incomingStage}: ${move.note}`);
    }
    transition(f, move.to, by, move.to !== incomingStage ? move.note : "patched");
  }

  await saveFeature(f);
  printJson(f);
}

/** drop-repo <KEY> <repoName> — remove a repo from a feature's scope (repos[] + work[]). */
async function cmdDropRepo(args: string[]): Promise<void> {
  const [key, repo] = args;
  if (!key || !repo) fail("usage: drop-repo <KEY> <repoName>");
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  const before = { repos: f.repos.length, work: f.work.length };
  f.repos = f.repos.filter((r) => r !== repo);
  f.work = f.work.filter((w) => w.repo !== repo);
  if (f.repos.length === before.repos && f.work.length === before.work) {
    fail(`repo '${repo}' was not part of ${key}`);
  }
  logFeature(f, "ui", "info", `dropped repo '${repo}' from scope`);
  await saveFeature(f);
  printJson({ ok: true, key, dropped: repo, repos: f.repos, work: f.work.map((w) => w.repo) });
}

/** finish <KEY> — mark a feature done and queue its done-status sync on the tracker. */
async function cmdFinish(args: string[]): Promise<void> {
  const [key] = args;
  if (!key) fail("usage: finish <KEY>");
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  const res = await applyFinish(f, { kind: "finish", key });
  if (!res.ok) fail(res.detail);
  printJson({ ok: true, key, detail: res.detail, stage: f.stage, trackerSync: f.trackerSync });
}

/** delete <KEY> [--force] — remove a feature record. Only 'done' unless --force. */
async function cmdDelete(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const [key] = positionals;
  if (!key) fail("usage: delete <KEY> [--force]");
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  if (f.stage !== "done" && f.stage !== "canceled" && flags.force !== "true") {
    fail(`refused: ${key} is '${f.stage}', not 'done'/'canceled' (use --force to override)`);
  }
  const removed = await deleteFeature(key);
  printJson({ ok: removed, key, deleted: removed, stage: f.stage });
}

async function cmdLog(args: string[]): Promise<void> {
  const [key, agent, level, ...rest] = args;
  const msg = rest.join(" ");
  if (!key || !agent || !level || !msg) {
    fail("usage: log <KEY> <agent> <level> <msg>");
  }
  if (level !== "info" && level !== "warn" && level !== "error") {
    fail(`level must be info|warn|error, got: ${level}`);
  }
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  logFeature(f, agent, level, msg);
  await saveFeature(f);
  printJson({ ok: true, key, logged: { agent, level, msg } });
}

async function cmdLease(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const key = positionals[0];
  if (!key || !flags.agent) fail("usage: lease <KEY> --agent <name>");
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  try {
    takeLease(f, flags.agent);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(2);
  }
  await saveFeature(f);
  printJson({ ok: true, key, lease: f.lease });
}

async function cmdCheckpoint(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const [key, phase] = positionals;
  if (!key || !phase) fail('usage: checkpoint <KEY> <phase> [--agent <name>] [--repo <r>] [--note "..."]');
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  const agent = flags.agent ?? f.lease?.agent;
  if (!agent) fail("checkpoint needs --agent (no lease to take it from)");
  addCheckpoint(f, { agent, phase, repo: flags.repo, note: flags.note });
  await saveFeature(f);
  printJson({ ok: true, key, checkpoint: f.checkpoints!.at(-1) });
}

async function cmdRelease(args: string[]): Promise<void> {
  const key = args[0];
  if (!key) fail("usage: release <KEY>");
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  const runId = process.env.SWARM_RUN_ID || undefined;
  if (f.lease && (!f.lease.runId || f.lease.runId === runId)) f.lease = undefined;
  await saveFeature(f);
  printJson({ ok: true, key, released: !f.lease });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Validate a raw object as an Intent. Returns the typed intent or fails with a
 * clear message. Keeps the inbox honest so apply-intents never sees garbage.
 */
function validateIntent(raw: any): Intent {
  if (!raw || typeof raw !== "object") fail("intent must be a JSON object");
  const { kind, key } = raw;
  if (typeof key !== "string" || !key) fail("intent.key (string) is required");
  switch (kind) {
    case "create-issue":
      for (const f of ["team", "note"]) if (raw[f] !== undefined && typeof raw[f] !== "string") fail(`${f} must be a string`);
      return { kind, key, team: raw.team, note: raw.note };
    case "answer":
      if (typeof raw.questionId !== "string" || !raw.questionId)
        fail("answer intent needs questionId (string)");
      if (typeof raw.answer !== "string")
        fail("answer intent needs answer (string)");
      return { kind, key, questionId: raw.questionId, answer: raw.answer };
    case "approve":
    case "reject":
      if (typeof raw.gateId !== "string" || !raw.gateId)
        fail(`${kind} intent needs gateId (string)`);
      return { kind, key, gateId: raw.gateId, note: raw.note };
    case "ask":
      if (typeof raw.question !== "string" || !raw.question.trim())
        fail("ask intent needs a non-empty question (string)");
      return { kind, key, question: raw.question };
    case "instruct":
      if (typeof raw.instruction !== "string" || !raw.instruction.trim())
        fail("instruct intent needs a non-empty instruction (string)");
      return { kind, key, instruction: raw.instruction };
    case "close":
      if (raw.resolution !== undefined && raw.resolution !== "canceled" && raw.resolution !== "done")
        fail("close intent resolution must be canceled|done");
      return { kind, key, resolution: raw.resolution, note: raw.note };
    case "move":
      if (typeof raw.stage !== "string" || !raw.stage) fail("move intent needs stage (the id of a stage of the workflow)");
      if (raw.note !== undefined && typeof raw.note !== "string") fail("note must be a string");
      return { kind, key, stage: raw.stage, note: raw.note };
    case "trigger":
    case "stop":
    case "retry":
    case "park":
    case "resume":
    case "finish":
    case "delete":
    case "claim":
    case "dismiss":
      return { kind, key };
    default:
      return fail(
        `unknown intent kind: ${kind} (expected answer|approve|reject|trigger|stop|retry|park|resume|ask|instruct|finish|delete|claim|dismiss|close|move)`,
      );
  }
}

/**
 * enqueue <intentJson> — write a UI-style intent into the inbox so the next
 * apply-intents (tick) acts on it. Accepts the intent as an argv argument or,
 * if omitted, reads it from stdin. Used by the /swarm-answer and /swarm-approve
 * slash commands so the CLI and the UI share one path into the inbox.
 */
async function cmdEnqueue(args: string[]): Promise<void> {
  const rawText = args[0] ?? (await readStdin());
  const intent = validateIntent(migrateIntent(parseJsonInput<any>(rawText, "object")));
  const id = randomUUID();
  await enqueueIntent(intent, id);
  printJson({ enqueued: true, id, intent });
}

async function cmdRepos(): Promise<void> {
  printJson(repoRegistry());
}

/** Print the effective config, or the value at a dotted path. Secrets are never printed. */
function cmdConfig(args: string[]): void {
  const { config, warnings } = loadConfigDetailed();
  for (const w of warnings) process.stderr.write(`config warning: ${w}\n`);
  const view: Record<string, any> = { ...publicConfig(config), projects: config.projects.map((p, i) => ({ ...p, path: repoRegistry()[i].path })) };
  const at = args[0];
  if (!at) return printJson(view);
  let v: any = view;
  for (const part of at.split(".")) {
    v = Array.isArray(v) ? v.find((x) => x?.name === part) ?? v[Number(part)] : v?.[part];
    if (v === undefined) {
      // An optional setting nobody filled in is an answer, not a failure: nothing on stdout, a note on stderr.
      process.stderr.write(`config: '${at}' is not set\n`);
      return;
    }
  }
  if (typeof v === "object") printJson(v);
  else process.stdout.write(`${v}\n`);
}

/**
 * The ports scripts/start.sh starts on (engine/start-ports.ts): `start-ports
 * --port <n> --client-port <n> --from-config "<names>"`. Prints "<port>
 * <clientPort>"; a default port that is taken moves to a free one (saved in
 * config.local.json, said on stderr); a chosen one that is taken, or this
 * swarm already running, stops with the reason (exit 1).
 */
async function cmdStartPorts(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const port = Number(flags.port);
  const clientPort = Number(flags["client-port"]);
  if (!Number.isInteger(port) || !Number.isInteger(clientPort)) fail("usage: start-ports --port <n> --client-port <n> [--from-config \"PORT SWARM_CLIENT_PORT\"]");
  const root = swarmRoot();
  const fromConfig = new Set(String(flags["from-config"] ?? "").split(/\s+/).filter(Boolean));
  const holder = (p: number): string => {
    const pid = spawnSync("lsof", ["-ti", `:${p}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout?.split("\n")[0]?.trim();
    if (!pid) return "";
    const comm = spawnSync("ps", ["-o", "comm=", "-p", pid], { encoding: "utf8" }).stdout?.trim();
    return `pid ${pid}${comm ? `: ${comm}` : ""}`;
  };
  const out = await choosePorts(
    root,
    [
      { key: "server.port", env: "PORT", port, chosen: !fromConfig.has("PORT") || setInConfigFile(root, "server.port") },
      { key: "server.clientPort", env: "SWARM_CLIENT_PORT", port: clientPort, chosen: !fromConfig.has("SWARM_CLIENT_PORT") || setInConfigFile(root, "server.clientPort") },
    ],
    { holder },
  );
  if (!out.ok) fail(out.problems.join("\n  "));
  for (const m of out.moved) process.stderr.write(`⚠ port ${m.from} is in use (${holder(m.from) || "by another program"}) — using ${m.to} instead, saved as ${m.key} in this machine's config (change it in Settings → Server).\n`);
  process.stdout.write(`${out.port} ${out.clientPort}\n`);
}

/** The separate processes of the enabled modules, one per line: `id|entry|ready or waiting|what is missing` (for scripts/start.sh; engine/module-processes.ts). */
async function cmdModuleProcesses(): Promise<void> {
  process.stdout.write(moduleProcessLines(await moduleProcessStates({ root: swarmRoot(), appDir: CHECKOUT, env: process.env, config: loadConfig() })));
}

/**
 * What a working swarm still lacks, as a checklist — the same steps the
 * control panel's setup wizard walks through. `--json` prints the status
 * object. The harness is looked up on PATH; nothing is started.
 */
function cmdOnboarding(args: string[]): void {
  const { config, exists } = loadConfigDetailed();
  const id = config.harness.default;
  const cli = Object.hasOwn(HARNESS_CLIS, id) ? HARNESS_CLIS[id] : undefined;
  const file = cli ? findExecutable(cli) : undefined;
  const status = onboardingStatus(config, { harness: { id, registered: !!cli, available: !!file, path: file }, dismissed: onboardingDismissed(swarmRoot()), configExists: exists });
  if (args.includes("--json")) printJson(status);
  else process.stdout.write(`${onboardingText(status)}\n`);
}

/** The committable profile (no secrets, no identity, no machine paths) as JSON on stdout. */
function cmdProfileExport(): void {
  const out = exportProfile(loadConfig());
  for (const n of out.notes) process.stderr.write(`note: ${n}\n`);
  printJson(out);
}

/**
 * `automation list` — every rule in effect, with its trigger or policy in words and whether it is paused.
 * `automation explain <rule> [<item>]` — why it would or would not act now: each condition and its value.
 * `automation pause [<rule>]` / `automation resume [<rule>]` — one rule, or without one the global switch
 * (config `automation.paused`: nothing is started or decided automatically while it is set).
 * Works with or without the server running: a pause is read by the server each time a rule is about to act.
 */
async function cmdAutomation(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const [sub, id, itemKey] = positionals;
  const root = swarmRoot();
  const swarmDir = path.join(root, ".swarm");
  const cfg = loadConfig();
  const lc = lifecycle();
  const { catalog, auto, rules } = automationInEffect(cfg);
  const pauses = readPauses(swarmDir);
  const words = (r: EffectiveRule): string => {
    const point = catalog.decisions.find((p) => p.id === r.target);
    return point ? policyWords(point, r) : triggerWords(r.trigger, auto.schedule);
  };
  const audit = (action: string, target: Record<string, string>, changed: string[]): void =>
    appendAudit(root, { at: new Date().toISOString(), actor: auditActor(root), via: "local", action, target, status: 200, ok: true, changed });
  switch (sub) {
    case "list": {
      const rows = rules.map((r) => ({
        id: r.id,
        target: r.target,
        does: r.does,
        enabled: r.enabled,
        ...(r.dryRun ? { dryRun: true } : {}),
        ...(r.ask ? { ask: true } : {}),
        ...(pauses[r.id] ? { paused: pauses[r.id].reason } : {}),
        words: words(r),
        ...(r.guards ? { guards: guardWords(r.guards) } : {}),
        ...(r.problems.length ? { problems: r.problems } : {}),
        source: r.source,
      }));
      if (flags.json === "true") return void process.stdout.write(`${JSON.stringify({ paused: auto.paused, rules: rows }, null, 2)}\n`);
      process.stdout.write(`automation: ${auto.paused ? "PAUSED — nothing is started or decided automatically" : "running"}\n`);
      for (const r of rows) {
        const state = r.does === "start" && rules.find((x) => x.id === r.id)?.trigger?.kind === "manual" ? "manual" : !r.enabled ? "off" : r.paused ? "paused" : r.dryRun ? "dry run" : r.ask ? "asks first" : "on";
        process.stdout.write(`${r.id.padEnd(28)} ${state.padEnd(10)} ${r.words}${r.problems ? `  [NOT IN EFFECT: ${r.problems.join("; ")}]` : ""}\n`);
      }
      return;
    }
    case "explain": {
      const rule = rules.find((r) => r.id === id);
      if (!rule) fail(`automation explain: there is no rule '${id ?? ""}' (see: automation list)`);
      const state = readRuleStates(swarmDir)[rule.id] ?? { fires: [], failures: 0 };
      const conditions: Condition[] = [
        { id: "automation", label: "automation is not paused", value: auto.paused ? "paused" : "running", ok: !auto.paused },
        { id: "enabled", label: "the rule is switched on", value: rule.enabled ? "on" : "off", ok: rule.enabled },
        { id: "valid", label: "the rule is valid", value: rule.problems.join("; ") || "valid", ok: !rule.problems.length },
        { id: "notPaused", label: "the rule is not paused", value: pauses[rule.id]?.reason ?? `${state.failures} failure(s) in a row`, ok: !pauses[rule.id] },
      ];
      const guard = checkGuards(rule.guards, { now: new Date(), state, spentTodayUsd: 0, busy: false });
      if (rule.guards) conditions.push({ id: "guards", label: `guards: ${guardWords(rule.guards).join(", ")}`, value: guard.reason ?? "within its limits (budget and single-flight are known to the server only)", ok: guard.ok });
      if (rule.trigger?.kind === "schedule") {
        const open = scheduleOpen(rule.trigger, auto.schedule, new Date());
        conditions.push({ id: "window", label: "inside its days and hours", value: open.open ? "open now" : (open.reason ?? "closed"), ok: open.open });
      }
      const items: Array<{ key: string; pass: boolean; conditions: Condition[] }> = [];
      if (rule.does === "decide" && (rule.target.startsWith("gate:") || rule.target.startsWith("signoff:") || rule.target === "backlog.claim")) {
        const stage = rule.target.slice(rule.target.indexOf(":") + 1);
        const all = await listFeatures();
        const working = new Set(lc.stages.filter((st) => st.kind === "agent").map((st) => st.id));
        for (const f of all) {
          if (itemKey && f.key !== itemKey) continue;
          if (rule.target === "backlog.claim" ? f.stage !== "candidate" : f.stage !== stage) continue;
          const ev = rule.target === "backlog.claim" ? evaluateClaim(f as any, rule.policy, all.filter((x) => working.has(x.stage)).length) : rule.target.startsWith("gate:") ? evaluateGate(f as any, stage, rule.policy) : evaluateSignoff(f as any, stage, rule.policy);
          items.push({ key: f.key, pass: ev.pass, conditions: ev.conditions });
        }
      }
      const out = { rule: rule.id, target: rule.target, words: words(rule), ready: conditions.every((c) => c.ok), conditions, ...(items.length || rule.does === "decide" ? { items } : {}), lastSkip: state.lastSkip, lastFiredAt: state.lastFiredAt, last: readRecords(swarmDir, { rule: rule.id, limit: 5 }) };
      if (flags.json === "true") return void process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      process.stdout.write(`${rule.id}: ${out.words}\n${out.ready ? "It acts when its trigger fires." : "It does NOT act now:"}\n`);
      for (const c of conditions) process.stdout.write(`  ${c.ok ? "ok " : "NO "} ${c.label} — ${c.value}\n`);
      for (const it of items) {
        process.stdout.write(`  ${it.key}: ${it.pass ? "passes" : "does not pass"}\n`);
        for (const c of it.conditions) process.stdout.write(`    ${c.ok ? "ok " : "NO "} ${c.label} — ${c.value}\n`);
      }
      if (rule.does === "decide" && !items.length && !rule.target.includes(":") && rule.target !== "backlog.claim") process.stdout.write("  (what waits for this decision is known to the server: GET /api/automation/rules/<id>/explain)\n");
      if (state.lastSkip) process.stdout.write(`  last time it was due it did nothing: ${state.lastSkip.reason} (${state.lastSkip.count}x, last ${state.lastSkip.at})\n`);
      for (const r of out.last) process.stdout.write(`  ${r.at} ${r.outcome}: ${r.what}${r.reason ? ` — ${r.reason}` : ""}\n`);
      return;
    }
    case "pause":
    case "resume": {
      const pause = sub === "pause";
      if (!id) {
        saveConfig((layer) => void (((layer as any).automation ??= {}).paused = pause), { root });
        audit(`cli automation ${sub}`, {}, ["automation.paused"]);
        return void process.stdout.write(`automation ${pause ? "paused: nothing is started or decided automatically until 'automation resume'" : "resumed"}\n`);
      }
      if (!rules.some((r) => r.id === id)) fail(`automation ${sub}: there is no rule '${id}' (see: automation list)`);
      writePause(swarmDir, id, pause ? { at: new Date().toISOString(), reason: "paused by hand" } : null);
      audit(`cli automation ${sub}`, { rule: id }, []);
      return void process.stdout.write(`rule ${id} ${pause ? "paused" : "resumed"}\n`);
    }
    default:
      fail("usage: automation <list [--json] | explain <rule> [<item>] [--json] | pause [<rule>] | resume [<rule>]>");
  }
}

/**
 * Replace the profile with an exported one: `profile-import <file|-> [--dry-run] [--confirm-stdio]`.
 * A profile with stdio connectors makes this machine run their commands, so
 * those are printed and only imported with --confirm-stdio.
 */
async function cmdProfileImport(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  if (!positionals[0]) fail("usage: profile-import <file|-> [--dry-run] [--confirm-stdio]");
  let input: unknown;
  try {
    input = JSON.parse(positionals[0] === "-" ? await readStdin() : fsSync.readFileSync(positionals[0], "utf8"));
  } catch (e) {
    fail(`profile-import: cannot read the profile (${(e as Error).message})`);
  }
  const root = swarmRoot();
  const ctx = { root, appDir: CHECKOUT };
  const profile = (input as any)?.profile !== undefined && (input as any)?.kind !== undefined ? (input as any).profile : input;
  /** One line in the audit log for an import that was attempted for real: who, when, which command lines, what changed. */
  const audit = (ok: boolean, changed: string[]): void =>
    appendAudit(root, { at: new Date().toISOString(), actor: auditActor(root), via: "local", action: "cli profile-import", target: { file: positionals[0] === "-" ? "(stdin)" : path.basename(positionals[0]) }, commands: auditCommands(profile?.connectors), status: ok ? 200 : 400, ok, changed });
  const dry = importProfile(input, ctx, { dryRun: true });
  const dryRun = flags["dry-run"] === "true";
  if (!dry.ok) {
    if (!dryRun) audit(false, []);
    fail(`profile-import: ${dry.error}\n${dry.errors.map((e) => `  - ${e.path ? `${e.path}: ` : ""}${e.message}`).join("\n")}`);
  }
  for (const s of dry.stdio) process.stderr.write(`runs a command on this machine — ${s.id}: ${s.argv.join(" ")}\n`);
  for (const r of dry.removed) process.stderr.write(`removes what is in the config now — ${r}\n`);
  for (const k of dry.kept) process.stderr.write(`keeps this install's own value — ${k}\n`);
  for (const u of dry.unconfirmed) process.stderr.write(`NOT switched on — automation rule ${u.id} would act outside the swarm without you (${u.statement}). Confirm it in Settings → Workflow.\n`);
  if (dryRun) return printJson(dry);
  if (dry.stdio.length && flags["confirm-stdio"] !== "true") {
    audit(false, []);
    fail("profile-import: the profile has connectors that run a command on this machine (listed above) — pass --confirm-stdio to import it");
  }
  const res = importProfile(input, ctx, { confirmArgv: Object.fromEntries(dry.stdio.map((s) => [s.id, s.argv])) });
  audit(res.ok, res.ok ? res.changed : []);
  if (!res.ok) fail(`profile-import: ${res.error}`);
  printJson(res);
}

/** Whether an agent id has a definition in this checkout (agents/, or an enabled pack). */
function agentExistsIn(cfg: ReturnType<typeof loadConfig>): (id: string) => boolean {
  const ids = new Set(loadSources(CHECKOUT, cfg).agents.map((a) => a.id));
  return (id) => ids.has(canonicalAgentId(id));
}

/**
 * workflow [--check] — the lifecycle in effect, as the engine reads it: the
 * stages in order with what each leads to, the fixed stages, where work
 * enters, and what is wrong with the definition (agents without a definition
 * included). --check exits 1 when there is a problem.
 */
async function cmdWorkflow(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const cfg = loadConfig();
  const lc = lifecycle();
  const problems = workflowProblems(cfg.workflow, { agentExists: agentExistsIn(cfg) });
  const features = await listFeatures();
  const orphaned = features.filter((f) => !hasStage(lc, f.stage)).map((f) => ({ key: f.key, stage: f.stage }));
  printJson({
    template: lc.template ?? "custom",
    entry: lc.entry,
    question: lc.question ?? null,
    stages: lc.stages.map((s) => ({ ...s, leadsTo: allowedTargets(lc, s.id) })),
    fixed: SYSTEM_STAGES,
    problems,
    /** Records in a stage the workflow does not have: move each to a stage that exists. */
    orphaned,
  });
  if (flags.check && problems.length) process.exit(1);
}

function cmdConfigCheck(): void {
  try {
    const { warnings, exists, paths, config } = loadConfigDetailed();
    for (const w of warnings) process.stdout.write(`warning: ${w}\n`);
    const unknownAgents = workflowProblems(config.workflow, { agentExists: agentExistsIn(config) }).filter((p) => p.includes("there is no agent"));
    if (unknownAgents.length) fail(`${paths.profile} is not valid:\n${unknownAgents.map((p) => `  - ${p}`).join("\n")}`);
    process.stdout.write(exists ? `ok: ${paths.profile}\n` : `ok: no ${paths.profile} — running on built-in defaults\n`);
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }
}

async function cmdRepoAdd(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  if (!flags.name) fail("usage: repo-add --name <n> [--path <dir>] [--repo <owner/repo>] [--description ...]");
  try {
    const repos = await addRepo({ name: flags.name, path: flags.path, githubRepo: flags.repo ?? flags.github /* the flag's earlier name */, description: flags.description });
    printJson({ added: flags.name, repos });
  } catch (e) {
    fail((e as Error).message);
  }
}

async function cmdRepoRemove(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  if (!positionals[0]) fail("usage: repo-remove <name> [--force]");
  try {
    const repos = await removeRepo(positionals[0], flags.force === "true");
    printJson({ removed: positionals[0], repos });
  } catch (e) {
    fail((e as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Test report (the stages whose work is test rounds) — see engine/testing.ts
// ---------------------------------------------------------------------------

/**
 * A test round's owner: a swarm feature (stage-driven) or an on-demand run (RUN-<n>,
 * never moves any stage). The test-* commands work on either.
 */
interface TestSubject {
  key: string;
  report: () => TestReport | undefined;
  save: () => Promise<void>;
  log: (agent: string, level: LogEntry["level"], msg: string) => void;
}

async function cmdRunTestStart(key: string): Promise<void> {
  const r = await getRun(key);
  if (!r) fail(`run not found: ${key}`);
  if (r.agent !== "testing") fail(`${key} is an analysis-only run; it has no test round`);
  if (!["queued", "analyzing", "testing"].includes(r.status)) fail(`${key} is ${r.status}`);
  if (!r.analysis) fail(`${key}: record the change analysis first (run-analysis ${key})`);
  r.testReport ??= { iterations: [] };
  let it = r.testReport.iterations.at(-1);
  if (!it || it.result !== "running") {
    it = { n: r.testReport.iterations.length + 1, startedAt: nowIso(), result: "running", cases: [], onDemand: true };
    r.testReport.iterations.push(it);
    r.testReport.verdict = undefined;
    r.testReport.updatedAt = nowIso();
    logRun(r, "testing-agent", "info", `test round ${it.n} started`);
  }
  r.status = "testing";
  await saveRun(r);
  printJson({ key, n: it.n, onDemand: true, resumed: it.cases.length > 0, cases: it.cases.length, evidenceDir: evidenceDir(key, it.n), options: r.options ?? {} });
}

// ---------------------------------------------------------------------------
// On-demand runs (engine/ondemand.ts)
// ---------------------------------------------------------------------------

const RUN_CLAIM_STALE_MS = 2 * 60 * 60 * 1000;

async function cmdRunCreate(): Promise<void> {
  const raw = parseJsonInput<any>(await readStdin(), "object");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("run-create expects a JSON object");
  const agent = (raw.agent ?? "testing") as RunAgent;
  if (!RUN_AGENTS.includes(agent)) fail(`agent must be ${RUN_AGENTS.join("|")}`);
  const cfg = loadConfig();
  const t = raw.target ?? {};
  let target: RunTarget;
  let title: string;
  if (t.kind === "pr") {
    const host = codeHostOf(cfg.codeHost);
    const ref = typeof t.pr === "string" ? host.parsePrRef(t.pr) : t.repo && t.prNumber ? host.parsePrRef(`${t.repo}#${t.prNumber}`) : null;
    if (!ref) fail("target pr must be a PR URL or owner/repo#123");
    target = { kind: "pr", repo: ref.slug, prNumber: ref.number, prUrl: ref.url };
    title = `${ref.repo}#${ref.number}`;
  } else if (t.kind === "branch") {
    const repo = typeof t.repo === "string" ? t.repo.trim() : "";
    const branch = typeof t.branch === "string" ? t.branch.trim() : "";
    if (!/^[\w.-]+(\/[\w.-]+)?$/.test(repo)) fail("target repo must be owner/repo or a config repo name");
    if (!/^[\w./-]{1,200}$/.test(branch) || branch.includes("..")) fail("target branch is not a valid branch name");
    const known = repoRegistry().find((r) => r.name === repo || r.githubRepo === repo);
    const full = repo.includes("/") ? repo : known?.githubRepo ?? codeHostOf(cfg.codeHost).qualifyRepo(repo);
    const base = typeof t.baseBranch === "string" && t.baseBranch.trim() ? t.baseBranch.trim() : known?.defaultBranch;
    target = { kind: "branch", repo: full, branch, baseBranch: base };
    title = `${full.split("/")[1]} @ ${branch}`;
  } else if (t.kind === "feature") {
    const key = typeof t.featureKey === "string" ? t.featureKey.trim() : "";
    const f = key ? await getFeature(key) : null;
    if (!f) fail(`feature not found: ${key || "(none)"}`);
    if (!f.work.some((w) => w.branch || w.prUrl)) fail(`${key} has no branch or PR to test yet`);
    target = { kind: "feature", featureKey: f.key };
    title = `${f.key}: ${f.title}`.slice(0, 120);
  } else fail("target.kind must be pr|branch|feature");
  const opts = { ...(raw.options ?? {}) };
  if (opts.layers !== undefined && (!Array.isArray(opts.layers) || opts.layers.some((l: string) => !(TEST_LAYERS as readonly string[]).includes(l))))
    fail(`options.layers must be a subset of ${TEST_LAYERS.join(",")}`);
  if (opts.environment !== undefined && !["auto", "existing", "none"].includes(opts.environment)) fail("options.environment must be auto|existing|none");
  if (opts.environment === "existing" && !(typeof opts.environmentInstance === "string" && opts.environmentInstance.trim())) fail("options.environmentInstance is required for environment: existing");
  const instructions = typeof raw.instructions === "string" ? raw.instructions.trim().slice(0, 8000) : undefined;
  const ts = nowIso();
  const run: OnDemandRun = {
    id: await nextRunId(),
    agent,
    target,
    title,
    instructions: instructions || undefined,
    options: Object.keys(opts).length ? { layers: opts.layers, environment: opts.environment, environmentInstance: opts.environmentInstance?.trim() } : undefined,
    status: "queued",
    logs: [{ ts, agent: "ui", level: "info", msg: `${agent === "testing" ? "analyze + test" : "analysis"} run requested on ${title}` }],
    createdAt: ts,
    updatedAt: ts,
  };
  await saveRun(run);
  printJson(run);
}

async function mustRun(id: string | undefined, usage: string): Promise<OnDemandRun> {
  if (!id) fail(usage);
  if (!isRunId(id)) fail(`invalid run id: ${id}`);
  const r = await getRun(id);
  if (!r) fail(`run not found: ${id}`);
  return r;
}

async function cmdRunClaim(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: run-claim <RUN-n> --by <who>";
  if (!flags.by) fail(usage);
  const r = await mustRun(positionals[0], usage);
  if (["done", "failed", "canceled"].includes(r.status)) fail(`refused: ${r.id} is ${r.status}`);
  if (r.claimedAt && Date.now() - Date.parse(r.claimedAt) < RUN_CLAIM_STALE_MS && r.claimedBy !== flags.by)
    fail(`refused: ${r.id} is being worked by ${r.claimedBy} since ${r.claimedAt}`);
  r.claimedAt = nowIso();
  r.claimedBy = flags.by;
  if (r.status === "queued") r.status = "analyzing";
  logRun(r, flags.by, "info", "claimed");
  await saveRun(r);
  let feature: unknown = null;
  if (r.target.kind === "feature" && r.target.featureKey) {
    const f = await getFeature(r.target.featureKey);
    feature = f && { key: f.key, title: f.title, stage: f.stage, analysis: f.analysis, repos: f.repos, work: f.work };
  }
  printJson({ ok: true, run: r, feature });
}

async function cmdRunAnalysis(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = "usage: run-analysis <RUN-n> --by <who>  ({summary, riskAreas[], testPlan, diffStats?, openQuestions?, branch?, baseBranch?} on stdin)";
  const by = flags.by ?? "testing-agent";
  const r = await mustRun(positionals[0], usage);
  const a = parseJsonInput<any>(await readStdin(), "object");
  if (typeof a?.summary !== "string" || !a.summary.trim()) fail("analysis.summary required");
  if (!Array.isArray(a.riskAreas) || a.riskAreas.some((x: unknown) => typeof x !== "string")) fail("analysis.riskAreas must be string[]");
  if (typeof a.testPlan !== "string" || !a.testPlan.trim()) fail("analysis.testPlan required");
  r.analysis = {
    summary: a.summary,
    riskAreas: a.riskAreas,
    testPlan: a.testPlan,
    diffStats: a.diffStats,
    openQuestions: Array.isArray(a.openQuestions) ? a.openQuestions : undefined,
    analyzedAt: nowIso(),
    by,
  };
  // The agent learns the PR's head/base branch while analysing.
  if (typeof a.branch === "string" && a.branch) r.target.branch = a.branch;
  if (typeof a.baseBranch === "string" && a.baseBranch) r.target.baseBranch = a.baseBranch;
  if (r.agent === "analysis") {
    r.status = "done";
    r.finishedAt = nowIso();
  }
  logRun(r, by, "info", `analysis recorded (${r.analysis.riskAreas.length} risk areas)${r.agent === "analysis" ? "; run done" : "; testing next"}`);
  await saveRun(r);
  printJson({ ok: true, id: r.id, status: r.status });
}

async function cmdRunFail(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const usage = 'usage: run-fail <RUN-n> --by <who> --error "<msg>"';
  if (!flags.by || !flags.error) fail(usage);
  const r = await mustRun(positionals[0], usage);
  const it = r.testReport?.iterations.at(-1);
  if (it?.result === "running") {
    it.result = "blocked";
    it.finishedAt = nowIso();
    it.summary = `aborted: ${flags.error}`;
  }
  r.status = "failed";
  r.error = flags.error;
  r.finishedAt = nowIso();
  logRun(r, flags.by, "error", flags.error);
  await saveRun(r);
  printJson({ ok: true, id: r.id, status: r.status });
}

async function cmdRunCancel(args: string[]): Promise<void> {
  const r = await mustRun(args[0], "usage: run-cancel <RUN-n>");
  if (["done", "failed", "canceled"].includes(r.status)) return printJson({ ok: true, id: r.id, status: r.status });
  r.status = "canceled";
  r.finishedAt = nowIso();
  logRun(r, "ui", "info", "canceled");
  await saveRun(r);
  printJson({ ok: true, id: r.id, status: r.status });
}

async function cmdTestStart(args: string[]): Promise<void> {
  const key = args[0];
  if (!key) fail("usage: test-start <KEY|RUN-n>");
  if (isRunId(key)) return cmdRunTestStart(key);
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  // A round belongs to the stage when the workflow says the stage's work is test rounds (whichever agent works it); while a stage holds the feature for its pull requests a round is on demand (only a fail moves it).
  const lc = lifecycle();
  const own = runsTestRounds(stageOf(lc, f.stage));
  const prStage = pullRequestStages(lc).some((s) => s.id === f.stage);
  if (!own && !prStage) {
    const where = [...new Set([...testRoundStages(lc), ...pullRequestStages(lc)].map((s) => s.id))];
    fail(`${key} is in ${f.stage}, not ${where.length ? where.join(" or ") : `a stage the workflow tests in (no stage is marked "testRounds" or worked by ${TESTING_AGENT}, and none holds pull requests)`}`);
  }
  let it = currentIteration(f);
  if (!it) {
    f.testReport ??= { iterations: [] };
    const onDemand = !own || undefined;
    it = { n: f.testReport.iterations.length + 1, startedAt: nowIso(), result: "running", cases: [], onDemand };
    f.testReport.iterations.push(it);
    f.testReport.verdict = undefined;
    f.testReport.updatedAt = nowIso();
    logFeature(f, (own && stageAgent(lc, f.stage)) || TESTING_AGENT, "info", `test round ${it.n} started${onDemand ? " (on demand, PR open)" : ""}`);
    await saveFeature(f);
  }
  printJson({ key, n: it.n, onDemand: Boolean(it.onDemand), resumed: it.cases.length > 0, cases: it.cases.length, evidenceDir: evidenceDir(key, it.n) });
}

async function runningRound(key: string): Promise<{ subj: TestSubject; it: TestIteration; run?: OnDemandRun; f?: Feature }> {
  if (isRunId(key)) {
    const r = await getRun(key);
    if (!r) fail(`run not found: ${key}`);
    const it = r.testReport?.iterations.at(-1);
    if (!it || it.result !== "running") fail(`${key} has no running test round — run test-start first`);
    return {
      run: r,
      it,
      subj: { key, report: () => r.testReport, save: () => saveRun(r), log: (a, l, m) => logRun(r, a, l, m) },
    };
  }
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  const it = currentIteration(f);
  if (!it) fail(`${key} has no running test round — run test-start first`);
  return { f, it, subj: { key, report: () => f.testReport, save: () => saveFeature(f), log: (a, l, m) => logFeature(f, a, l, m) } };
}

async function cmdTestEnv(args: string[]): Promise<void> {
  const key = args[0];
  if (!key) fail("usage: test-env <KEY>  (TestEnv JSON on stdin)");
  const env = parseJsonInput<TestEnv>(await readStdin(), "object");
  if (env.kind !== undefined && !["local", "ephemeral", "none"].includes(env.kind)) fail("env.kind must be local|ephemeral|none");
  if (env.kind === "ephemeral" && !env.provider) env.provider = loadConfig().testing?.ephemeralEnv?.provider;
  const { subj, it, run } = await runningRound(key);
  it.env = { ...(it.env ?? { kind: "none" }), ...env, commits: { ...(it.env?.commits ?? {}), ...(env.commits ?? {}) } };
  subj.report()!.updatedAt = nowIso();
  if (run && env.commits) run.target.headShas = { ...(run.target.headShas ?? {}), ...env.commits };
  await subj.save();
  printJson({ key, n: it.n, env: it.env });
}

async function cmdTestCase(args: string[]): Promise<void> {
  const key = args[0];
  if (!key) fail("usage: test-case <KEY>  (TestCase JSON or array on stdin)");
  const input = parseJsonInput<Partial<TestCase> | Partial<TestCase>[]>(await readStdin(), "case");
  const incoming = Array.isArray(input) ? input : [input];
  const { subj, it } = await runningRound(key);
  for (const c of incoming) {
    try {
      validateCase(c);
      const evidence = await storeEvidence(key, it.n, c.id, c.evidence ?? []);
      const rec: TestCase = { ...c, evidence, recordedAt: nowIso() };
      const idx = it.cases.findIndex((x) => x.id === c.id);
      if (idx >= 0) it.cases[idx] = rec;
      else it.cases.push(rec);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  subj.report()!.updatedAt = nowIso();
  await subj.save();
  const tally = it.cases.reduce<Record<string, number>>((m, c) => ((m[c.status] = (m[c.status] ?? 0) + 1), m), {});
  printJson({ key, n: it.n, recorded: incoming.map((c) => c.id), tally });
}

async function cmdTestFinish(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const key = positionals[0];
  if (!key || !flags.by) fail("usage: test-finish <KEY> --by <who>  ({summary, bugReport?, coverage?, manualChecks?} on stdin)");
  const body = parseJsonInput<{ summary?: string; bugReport?: string; coverage?: string; manualChecks?: string }>(
    await readStdin(),
    "object",
  );
  const { it, run, f: maybeF } = await runningRound(key);
  if (it.cases.length === 0) fail(`round ${it.n} has no recorded cases`);
  const result = verdictOf(it.cases);
  if (run) {
    // On-demand run: record the verdict on the run; nothing else moves.
    if (result === "fail" && !body.bugReport) fail("tests failed: a bugReport (findings for the change's author) is required");
    const report = run.testReport!;
    it.result = result;
    it.finishedAt = nowIso();
    it.summary = body.summary;
    it.bugReport = body.bugReport;
    if (body.coverage !== undefined) report.coverage = body.coverage;
    if (body.manualChecks !== undefined) report.manualChecks = body.manualChecks;
    report.verdict = result;
    report.updatedAt = nowIso();
    run.verdict = result;
    run.findings = body.bugReport;
    run.status = "done";
    run.finishedAt = nowIso();
    const counts = it.cases.reduce<Record<string, number>>((m, c) => ((m[c.status] = (m[c.status] ?? 0) + 1), m), {});
    logRun(run, flags.by, result === "fail" ? "warn" : "info", `test round ${it.n}: ${result} (${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ")})`);
    await saveRun(run);
    printJson({ key, n: it.n, result, tally: counts, status: run.status });
    return;
  }
  const f = maybeF!;
  if (result === "fail" && !body.bugReport) fail("tests failed: a bugReport for the implementer is required");
  const report = f.testReport!;
  it.result = result;
  it.finishedAt = nowIso();
  it.summary = body.summary;
  it.bugReport = body.bugReport;
  if (body.coverage !== undefined) report.coverage = body.coverage;
  if (body.manualChecks !== undefined) report.manualChecks = body.manualChecks;
  const max = loadConfig().testing?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  // Where the round leads is the stage's own business: pass → its `next`, fail → its `back` (blocked when it has none).
  const lc = lifecycle();
  const here = stageOf(lc, f.stage);
  const flow = { next: here?.next && hasStage(lc, here.next) ? here.next : "blocked", back: here?.back && hasStage(lc, here.back) ? here.back : "blocked" };
  const next = nextStageFor(result, failedRounds(report), max, flow, it.onDemand ? f.stage : undefined);
  it.nextStage = next.stage;
  report.verdict = result === "fail" && next.stage !== "blocked" ? undefined : result;
  report.updatedAt = nowIso();
  const counts = it.cases.reduce<Record<string, number>>((m, c) => ((m[c.status] = (m[c.status] ?? 0) + 1), m), {});
  const tally = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ");
  logFeature(f, flags.by, result === "fail" ? "warn" : "info", `test round ${it.n}: ${result} (${tally}) → ${next.stage}`);
  if (result === "fail" && next.stage === "blocked") f.error = next.note;
  // An on-demand pass leaves the stage (and with it the PR jobs' view) alone.
  if (next.stage !== f.stage) transition(f, next.stage, flags.by, `round ${it.n}: ${next.note}`);
  await saveFeature(f);
  printJson({ key, n: it.n, result, tally: counts, stage: next.stage, note: next.note });
}

async function cmdTestReport(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const key = positionals[0];
  if (!key) fail("usage: test-report <KEY|RUN-n> [--json]");
  if (isRunId(key)) {
    const r = await getRun(key);
    if (!r) fail(`run not found: ${key}`);
    if (flags.json) printJson(r.testReport ?? null);
    else process.stdout.write(`${renderReportMarkdown({ key: r.id, title: r.title, testReport: r.testReport } as Feature)}\n`);
    return;
  }
  const f = await getFeature(key);
  if (!f) fail(`feature not found: ${key}`);
  if (flags.json) printJson(f.testReport ?? null);
  else process.stdout.write(`${renderReportMarkdown(f)}\n`);
}

async function main(): Promise<void> {
  const [given, ...args] = process.argv.slice(2);
  // Commands that were renamed keep working under their old name.
  const cmd = given !== undefined && Object.prototype.hasOwnProperty.call(LEGACY_CLI_COMMANDS, given) ? LEGACY_CLI_COMMANDS[given] : given;
  if (cmd !== given) process.stderr.write(`note: '${given}' is deprecated — use '${cmd}'\n`);
  // Stage transitions queue tracker status syncs from the configured map.
  if (cmd === "config-check") return cmdConfigCheck();
  if (cmd === "start-ports") return cmdStartPorts(args);
  // Installing, listing and removing packs needs no config (and must work while the config is not valid).
  if (cmd === "pack") return void process.exit(await (await import("./pack-cli.js")).runPackCli(args));
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    // An invalid config stops every command: say what is wrong, without a stack trace.
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }
  setStatusMap(statusMapOf(cfg));
  switch (cmd) {
    case "config":
      return cmdConfig(args);
    case "module-processes":
      return cmdModuleProcesses();
    case "onboarding":
      return cmdOnboarding(args);
    case "profile-export":
      return cmdProfileExport();
    case "profile-import":
      return cmdProfileImport(args);
    case "enqueue":
      return cmdEnqueue(args);
    case "features":
      return cmdFeatures();
    case "feature":
      return cmdFeature(args[0]);
    case "reconcile":
      return cmdReconcile(args);
    case "tracker-pending":
      return cmdTrackerPending(args);
    case "link-prs":
      return cmdLinkPrs();
    case "create-task":
      return cmdCreateTask();
    case "run-create":
      return cmdRunCreate();
    case "runs":
      return printJson((await listRuns()).map(({ testReport, logs, ...rest }) => ({ ...rest, rounds: testReport?.iterations.length ?? 0 })));
    case "run":
      return printJson(await mustRun(args[0], "usage: run <RUN-n>"));
    case "run-claim":
      return cmdRunClaim(args);
    case "run-analysis":
      return cmdRunAnalysis(args);
    case "run-fail":
      return cmdRunFail(args);
    case "run-cancel":
      return cmdRunCancel(args);
    case "issue-creates":
      return cmdIssueCreates();
    case "claim-issue-create":
      return cmdClaimIssueCreate(args);
    case "link-issue":
      return cmdLinkIssue(args);
    case "fail-issue-create":
      return cmdFailIssueCreate(args);
    case "rekey":
      return cmdRekey(args);
    case "apply-intents":
      return cmdApplyIntents();
    case "next":
      return cmdNext();
    case "gate":
      return cmdGate(args[0]);
    case "render":
      return cmdRender(args);
    case "set-stage":
      return cmdSetStage(args);
    case "patch":
      return cmdPatch(args);
    case "workflow":
      return cmdWorkflow(args);
    case "log":
      return cmdLog(args);
    case "lease":
      return cmdLease(args);
    case "checkpoint":
      return cmdCheckpoint(args);
    case "release":
      return cmdRelease(args);
    case "drop-repo":
      return cmdDropRepo(args);
    case "finish":
      return cmdFinish(args);
    case "delete":
      return cmdDelete(args);
    case "test-start":
      return cmdTestStart(args);
    case "test-env":
      return cmdTestEnv(args);
    case "test-case":
      return cmdTestCase(args);
    case "test-finish":
      return cmdTestFinish(args);
    case "test-report":
      return cmdTestReport(args);
    case "repos":
      return cmdRepos();
    case "automation":
      return cmdAutomation(args);
    case "repo-add":
      return cmdRepoAdd(args);
    case "repo-remove":
      return cmdRepoRemove(args);
    case undefined:
      fail("usage: tsx engine/cli.ts <features|feature|create-task|run-create|runs|run|run-claim|run-analysis|run-fail|run-cancel|issue-creates|claim-issue-create|link-issue|fail-issue-create|reconcile|tracker-pending|link-prs|rekey|apply-intents|next|gate|workflow|set-stage|patch|log|lease|checkpoint|release|enqueue|drop-repo|finish|delete|test-start|test-env|test-case|test-finish|test-report|repos|repo-add|repo-remove|automation|config|config-check|start-ports|module-processes|pack|render> [args]");
    default:
      fail(`unknown command: ${cmd}`);
  }
}

main().catch((err) => {
  process.stderr.write(`engine error: ${err?.stack ?? err}\n`);
  process.exit(1);
});
