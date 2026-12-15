/**
 * Agent run registry — every headless agent run the UI server launches goes
 * through `launch()` here, so the Agents tab can show what is running, for
 * which work item, pull request or module item, and its log.
 *
 * The registry owns single-flight, persistence, adoption and recovery state.
 * Everything specific to the agent CLI (command line, environment, log format,
 * end state, usage, cancel) is delegated to a harness adapter (./harness).
 *
 * Runs are persisted to `.swarm/runs.json` (newest first, capped). Children are
 * spawned detached, so they outlive a server restart (tsx watch reloads on every
 * edit); on boot we re-check each "running" pid and keep tracking it, which also
 * keeps single-flight working across restarts.
 *
 * A run that ends without its final `result` event (killed, crashed, machine
 * slept, disk full) or with a transient API/infra error is `interrupted`, not
 * `done` — the recovery sweeper (recovery.ts) resumes those. Every run gets a
 * known session id (chosen at launch when the harness takes one, read from
 * the log otherwise) so it can be resumed.
 *
 * Which harness runs an agent is decided here, per launch (harness/select.ts):
 * the agent's own harness or the default, skipping one that is not installed
 * or lacks what the agent needs. When a run ends on a transient failure (rate
 * limit, outage) or its CLI cannot be started, the next harness of the
 * agent's fallbacks takes the task over as a fresh, briefed run — never as a
 * resume: a session belongs to the harness that made it.
 *
 * The registry also enforces what a harness does not (harness/watchdog.ts): a
 * cost cap computed from reported tokens and a price table, and a wall-clock
 * limit per run. A run stopped at either is marked (`limitStop`) and is not
 * taken over by a fallback or resumed by recovery.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { capabilityAlternatives, capabilityGate, effectiveAbilities, effectiveCapabilities, findAgent, loadPacks, missingRequired, trackerCapability } from "../../engine/agents.ts";
import { connectedCapabilities, connectorsForHarness, harnessBoundCapabilities } from "../../engine/connectors.ts";
import { agentCapabilities } from "./job-capabilities.ts";
import { DEFAULT_CONFIG, canonicalAgentId, loadConfig } from "../../engine/config.ts";
import { moduleOfAgent, moduleOn, moduleRunMetadata } from "../../engine/modules.ts";
import { inTracker } from "../../engine/state.ts";
import type { StartedBy } from "../../engine/automation.ts";
import { currentStarter } from "./started-by.ts";
import {
  DEFAULT_HARNESS,
  checkLimits,
  getHarness,
  harnessOf,
  hasHarness,
  isTransientReason,
  listHarnesses,
  selectHarness,
  type HarnessSelection,
  type LaunchPolicy,
  type LimitKind,
  type PolicyExplanation,
  type RunEnd,
  type RunUsage,
} from "./harness/index.ts";

export { agentVersionOf } from "./harness/index.ts";
export type { LaunchPolicy, RunUsage, RunsConfig } from "./harness/index.ts";

export type RunKind = "step" | "ask" | "directive" | "tracker-sync" | "test" | "job";
export type RunStatus = "running" | "done" | "failed" | "stopped" | "interrupted" | "orphaned";

export interface RunTarget {
  /** A work item ("feature"), a pull request, the team backlog, nothing in particular ("global") — or a kind of item a module has: the tab that names it in `opens` shows it. */
  type: "feature" | "pr" | "pool" | "global" | (string & {});
  key?: string;
}


/**
 * Display name for an agent id: one PascalCase word ("pr-doctor" → "PrDoctor",
 * "my-prs-sync" → "MyPrsSync"). Ids match agents/<id>.md where one exists.
 */
export function agentDisplayName(id: string): string {
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join("");
}

/** Run names, labels and caps the installed optional modules declare for their agents. */
const MODULE_RUNS = moduleRunMetadata();

/** Infer the agent id from a run's single-flight name (for runs recorded before agent ids). */
export function agentFromName(name: string): string {
  if (name.startsWith("step:")) return "lifecycle-step";
  if (name.startsWith("ask:")) return "inquiry-answerer";
  if (name.startsWith("directive:")) return "directive-runner";
  if (name.startsWith("tracker-sync:")) return "tracker-sync";
  // "linear-create:" = the name of these runs in records written before the tracker was configurable.
  if (name.startsWith("issue-create:") || name.startsWith("linear-create:")) return "task-tracker-creator";
  if (name.startsWith("ondemand:")) return "testing-agent";
  // What the optional modules declare for their own runs (engine/modules.ts).
  for (const [prefix, agent] of Object.entries(MODULE_RUNS.agentByPrefix)) if (name.startsWith(prefix)) return agent;
  const jobs: Record<string, string> = {
    ...MODULE_RUNS.agentByName,
    // Coordinator jobs of before the server-side dispatch. Nothing launches
    // them any more; the names only label old records in runs.json.
    tick: "swarm-orchestrator",
    discovery: "tracker-discovery",
    "pr-conflicts": "pr-conflict-monitor",
  };
  return jobs[name] ?? name;
}

/** Default Title Case action per agent, for runs recorded with old free-text labels. */
const DEFAULT_ACTION: Record<string, string> = {
  "tracker-sync": "Sync Tracker Status",
  "lifecycle-step": "Lifecycle Step",
  "inquiry-answerer": "Answer Questions",
  "directive-runner": "Carry Out Instruction",
  "task-tracker-creator": "Create Tracker Issue",
  "swarm-orchestrator": "Lifecycle Tick",
  "tracker-discovery": "Discover Tracker Issues",
  "pr-sync": "Merged PRs → Testing, Tracker Sync",
  "pr-conflict-monitor": "Check Open PRs For Conflicts",
  ...MODULE_RUNS.actions,
};

/** Old labels were lowercase sentences embedding agent/target ("tracker sync for PROJ-85"). */
function isLegacyLabel(r: { label: string; target?: { key?: string } }): boolean {
  return /^[a-z]/.test(r.label) || (!!r.target?.key && r.label.includes(r.target.key)) || /^My PRs /.test(r.label);
}

export interface RunRecord {
  id: string;
  /** Single-flight name, e.g. "step:PROJ-92", "my-prs-status", "pr-doctor-…". */
  name: string;
  kind: RunKind;
  /** What the run does, in Title Case, WITHOUT the agent or target (e.g. "Full Sync", "Sync Status"). */
  label: string;
  /** Canonical agent id (kebab-case, = agents/<id>.md where one exists). */
  agent?: string;
  /** One-word PascalCase display name of `agent` (e.g. "PrDoctor"); filled by the registry. */
  agentName?: string;
  target?: RunTarget;
  /** Harness (agent CLI) the run was executed with; absent on older records = "claude-code". */
  harness?: string;
  model?: string;
  /** Agent definition the run was started with (`--agent`), when it has one. */
  agentDef?: string;
  /** Version (content hash) of that definition at launch — groups cost/cache stats per prompt version. */
  agentVersion?: string;
  /** Cost cap: the harness's own when it has one, else enforced by the registry (`engineBudget`). */
  budgetUsd?: number;
  /** The registry enforces the cost cap, from the tokens the run reports and the harness's price table. */
  engineBudget?: boolean;
  /** Wall-clock limit in ms; the registry stops the run after it. */
  timeoutMs?: number;
  /** Harnesses passed over when this one was chosen, with the reason (e.g. "codex: its CLI is not installed"). */
  harnessSkipped?: string[];
  /** The run on another harness this one took over from (a fallback: fresh run, no session carried over). */
  fallbackOf?: string;
  /** The fallback run that took this run's task over. */
  supersededBy?: string;
  effort?: string;
  /** Session this run was forked from when it resumed an interrupted run. */
  resumedFrom?: string;
  pid?: number;
  status: RunStatus;
  exitCode?: number | null;
  startedAt: string; // ISO
  endedAt?: string; // ISO
  /** Absolute path of the run's log (the harness's own event stream). */
  logFile: string;
  /** Harness session id (assigned at launch; a resume forks into a new one). */
  sessionId?: string;
  /** Feature stage when a feature step was launched. */
  stage?: string;
  /** Run this one recovers (auto-recovery), and how. */
  recoveryOf?: string;
  resumed?: boolean;
  /** Why it ended short (interrupted/failed), from its log. */
  endReason?: string;
  /** Set when the registry stopped the run at a limit (cost cap or wall clock). Such a run is not taken over, resumed or re-run by itself. */
  limitStop?: LimitKind;
  /** Filled when the run ends (from its log's result event); absent if it never reported. */
  usage?: RunUsage;
  /** Who or what started it: a person, the tick, a schedule, another run, an event, a webhook, a Slack message — and the automation rule, when one did. Absent on older records. */
  startedBy?: StartedBy;
}


export interface UsageBucket {
  key: string;
  runs: number;
  /** Runs that reported usage (failed/stopped runs often don't). */
  measured: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  avgCostUsd: number;
  avgTokens: number;
  avgDurationMs: number;
}

export interface LaunchOptions {
  name: string;
  kind: RunKind;
  label: string;
  prompt: string;
  agent?: string;
  target?: RunTarget;
  /**
   * Run with exactly this harness: no selection and no fallback. For a resume
   * (the session's own harness). Default: chosen for the agent (harness/select.ts).
   */
  harness?: string;
  /** Set by the registry for a fallback run: the run it takes over from and the harnesses already tried. */
  fallbackOf?: string;
  triedHarnesses?: string[];
  model?: string;
  /** Fixed log file name under .swarm/logs (default: run-<id>.log). */
  logName?: string;
  onExit?: (run: RunRecord) => void;
  /** Continue this harness session instead of starting a new one. */
  resumeSessionId?: string;
  stage?: string;
  /** The cost cap the workflow gives the stage this run works (`workflow.stages[].budgetUsd`); goes before the per-agent caps. */
  budgetUsd?: number;
  recoveryOf?: string;
  /**
   * For an agent without a definition file: the capabilities (engine/connectors.ts)
   * this run needs. Default: the agent's list (./job-capabilities.ts).
   */
  capabilities?: string[];
  /** Who or what starts it. Default: what the caller runs under (./started-by.ts), else a person. */
  startedBy?: StartedBy;
}

const MAX_RUNS = 300;

/**
 * Launch policy and log reading of the default harness, under their old names —
 * for callers that don't have a run record. With a record, use
 * `harnessOf(run)` so the run's own harness reads its log.
 */
export function classifyEnd(logFile: string): RunEnd {
  return getHarness().classifyEnd(logFile);
}

export function readUsage(logFile: string): RunUsage | undefined {
  return getHarness().readUsage(logFile);
}

/** Harness flags for one run (besides prompt, output format, session and permission flags). */
export function launchPolicy(swarmDir: string, repoDir: string, o: Pick<LaunchOptions, "agent" | "name" | "model" | "harness" | "capabilities">): LaunchPolicy {
  return getHarness(o.harness).launchPolicy({ swarmDir, repoDir }, { agent: o.agent ?? agentFromName(o.name), model: o.model, capabilities: o.capabilities });
}

/** Where each launch setting of an agent comes from — for the Agent Settings view. */
export function explainPolicy(swarmDir: string, repoDir: string, agent: string, model?: string, harness?: string): PolicyExplanation {
  return getHarness(harness).explainPolicy({ swarmDir, repoDir }, agent, model);
}


/**
 * The harness for runs that name none: config `harness.default` when it is a
 * registered harness, else the registry's default (also when the config
 * cannot be read — a launch never fails on it).
 */
export function configuredHarness(swarmDir: string): string | undefined {
  try {
    const id = loadConfig({ root: path.dirname(swarmDir) }).harness.default;
    return hasHarness(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Directory holding the push guard's `git` wrapper (scripts/push-guard/bin) in a swarm checkout. */
export function pushGuardBin(repoDir: string): string {
  return path.join(repoDir, "scripts", "push-guard", "bin");
}

/** Directory holding the push guard's git hooks (scripts/push-guard/hooks) in a swarm checkout. */
export function pushGuardHooks(repoDir: string): string {
  return path.join(repoDir, "scripts", "push-guard", "hooks");
}

/**
 * The environment of a run with the push guard in place. Harness-independent —
 * it is applied to every run, whatever CLI executes it. Two layers:
 *
 *   - git's `core.hooksPath` set to the guard's hooks directory through
 *     GIT_CONFIG_COUNT/KEY/VALUE, so the guard's pre-push hook runs for every
 *     push of the run, in every repository and worktree, whichever `git`
 *     binary the agent's shell resolves. This is the layer the guard rests on:
 *     environment variables survive a login shell, PATH order does not (macOS
 *     path_helper moves /usr/bin to the front). The repository's own hooks
 *     still run (the guard's hooks hand over to them);
 *   - the guard's `git` wrapper first on PATH, which refuses a force push it
 *     can see on the command line with a clearer message.
 *
 * The configured default branches go in SWARM_PROTECTED_BRANCHES. Unchanged
 * when the checkout has no guard or config `runs.pushGuard` is false.
 */
export function pushGuardEnv(swarmDir: string, repoDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = pushGuardBin(repoDir);
  const hooks = pushGuardHooks(repoDir);
  if (!fs.existsSync(path.join(bin, "git")) || !fs.existsSync(path.join(hooks, "pre-push"))) return env;
  let branches: string[] = [];
  try {
    const cfg = loadConfig({ root: path.dirname(swarmDir) });
    if (cfg.runs?.pushGuard === false) return env;
    branches = cfg.projects.map((p) => p.defaultBranch).filter((b): b is string => !!b);
  } catch {
    /* no readable config: the guard still applies, with its built-in branch names */
  }
  const parts = (env.PATH ?? "").split(path.delimiter).filter((d) => d && d !== bin);
  // Appended after any config the caller's environment already carries: the last entry wins.
  const count = /^\d+$/.test(env.GIT_CONFIG_COUNT ?? "") ? Number(env.GIT_CONFIG_COUNT) : 0;
  return {
    ...env,
    PATH: [bin, ...parts].join(path.delimiter),
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "core.hooksPath",
    [`GIT_CONFIG_VALUE_${count}`]: hooks,
    ...(branches.length ? { SWARM_PROTECTED_BRANCHES: [...new Set(branches)].join(" ") } : {}),
  };
}

/**
 * Why a run of `agent` must not be started with the current config, or null
 * when it may: the engine's missing-capability policy (engine/agents.ts
 * `capabilityGate`) applied at the one place every run goes through. An agent
 * whose required capabilities no connector provides is not started unless its
 * policy is `degrade`; neither is one whose definition does not parse. For a
 * feature that has no tracker issue the tracker's capabilities are not
 * required. An agent that belongs to an optional module is refused while that
 * module is off in the config as it is now (routes and timers of a module are
 * fixed at boot, the config is not: switched off without a restart, its agent
 * must not run as "an agent without a definition"). An agent without a
 * canonical definition that belongs to no module, and a config that cannot be
 * read, are not judged here.
 */
export function launchRefusal(swarmDir: string, repoDir: string, agent: string, target?: RunTarget): string | null {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig({ root: path.dirname(swarmDir) });
  } catch {
    return null;
  }
  const owner = moduleOfAgent(canonicalAgentId(agent));
  if (owner && !moduleOn(cfg, owner.id)) {
    const pack = owner.pack && !(cfg.packs ?? []).includes(owner.pack) ? ` and list the pack '${owner.pack}' in packs` : "";
    return `blocked: ${canonicalAgentId(agent)} belongs to the module '${owner.id}' (${owner.title}), which is switched off — set modules.${owner.id}.enabled${pack} in Settings to run it`;
  }
  const def = findAgent(repoDir, cfg, agent);
  if (!def) return null;
  const local = isLocalTask(swarmDir, target);
  const gate = capabilityGate(def, cfg, loadPacks(repoDir, cfg.packs ?? []).packs, local ? { exempt: trackerCapability } : {});
  return gate.action === "run" ? null : gate.reason;
}

/** Whether a run's target is a feature that has no tracker issue (a local task): the tracker's capabilities are not required for it. */
function isLocalTask(swarmDir: string, target?: RunTarget): boolean {
  if (target?.type !== "feature" || !target.key || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(target.key)) return false;
  try {
    return !inTracker(JSON.parse(fs.readFileSync(path.join(swarmDir, "features", `${target.key}.json`), "utf8")));
  } catch {
    return false; // no such feature record: judged as a tracker issue
  }
}

/**
 * Why `agent` cannot run on `harness` with the connectors as they are, or
 * undefined when it can: a capability it must have comes only from a
 * connector that another harness provides (such a server exists on its own
 * harness only). What the agent must have is what the capability gate
 * requires of it (`launchRefusal`): its required capabilities — without the
 * tracker's for a local task — or, for a job without a definition, its
 * capability list. A capability that no harness has is not this function's
 * to report (the gate does).
 */
export function harnessUnusable(cfg: ReturnType<typeof loadConfig> | null, repoDir: string, agent: string, harness: string, o: { local?: boolean } = {}): string | undefined {
  const id = canonicalAgentId(agent);
  const def = findAgent(repoDir, cfg ?? DEFAULT_CONFIG, id);
  const packs = def ? loadPacks(repoDir, cfg?.packs ?? []).packs : [];
  const connectors = cfg?.connectors ?? {};
  const needed = def
    ? def.onMissing === "degrade"
      ? []
      : effectiveCapabilities(def, packs).required.filter((entry) => !(o.local && capabilityAlternatives(entry).every(trackerCapability)))
    : agentCapabilities(cfg, id);
  const everywhere = missingRequired(needed, connectedCapabilities(connectors));
  const here = missingRequired(needed, connectedCapabilities(connectorsForHarness(connectors, harness))).filter((c) => !everywhere.includes(c));
  if (!here.length) return undefined;
  const from = harnessBoundCapabilities(connectors, here.flatMap(capabilityAlternatives));
  const owners = [...new Set(from.flatMap((b) => b.harnesses))];
  const via = [...new Set(from.flatMap((b) => b.connectors))];
  return `${here.join(", ")} ${here.length === 1 ? "is" : "are"} provided by ${via.length === 1 ? "the connector" : "the connectors"} ${via.map((c) => `'${c}'`).join(", ")}, which only the harness ${owners.join(", ")} has`;
}

/**
 * Why a launch that names its harness (a resume) must not be started on it,
 * or null: the same judgement `chooseHarness` makes for each harness of a
 * chain, for the one harness the launch is pinned to.
 */
export function pinnedHarnessRefusal(swarmDir: string, repoDir: string, agent: string, harness: string, target?: RunTarget): string | null {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig({ root: path.dirname(swarmDir) });
  } catch {
    return null;
  }
  const why = harnessUnusable(cfg, repoDir, agent, harness, { local: isLocalTask(swarmDir, target) });
  return why ? `blocked: ${canonicalAgentId(agent)} cannot run on the harness ${harness} — ${why}` : null;
}

/**
 * The harness for a run of `agent`: the configured chain filtered by what is
 * installed (looked up on the PATH of `env`) and by what the agent needs —
 * for a run of `target`, as the capability gate judges it (a local task does
 * not need the tracker). A launch that names its harness is judged by
 * `pinnedHarnessRefusal` instead.
 */
export function chooseHarness(swarmDir: string, repoDir: string, env: NodeJS.ProcessEnv, agent: string, exclude: string[] = [], target?: RunTarget): HarnessSelection {
  let cfg: ReturnType<typeof loadConfig> | null = null;
  try {
    cfg = loadConfig({ root: path.dirname(swarmDir) });
  } catch {
    /* no readable config: the defaults decide */
  }
  const local = isLocalTask(swarmDir, target);
  const harnessCfg = { ...(cfg?.harness ?? DEFAULT_CONFIG.harness) };
  // A default this build does not have falls back to the built-in one, as it always did.
  if (!hasHarness(harnessCfg.default)) harnessCfg.default = DEFAULT_HARNESS;
  const id = canonicalAgentId(agent);
  const def = findAgent(repoDir, cfg ?? DEFAULT_CONFIG, id);
  const abilities = def ? effectiveAbilities(def, loadPacks(repoDir, cfg?.packs ?? []).packs) : undefined;
  return selectHarness({
    // A connector the harness provides exists on that harness only: a capability that comes from one rules the others out.
    unusable: (harness) => harnessUnusable(cfg, repoDir, id, harness, { local }),
    agent: id,
    ...(def ? { definition: { harness: def.harness, fallbacks: def.fallbacks, abilities } } : {}),
    config: harnessCfg,
    harnesses: listHarnesses().map((h) => ({ id: h.id, capabilities: h.capabilities, available: h.detect(env).available })),
    exclude,
  });
}

/** The harness a run of `agent` would be started with now (the chosen one; with none installed, the first of its chain). */
export function harnessForAgent(swarmDir: string, repoDir: string, env: NodeJS.ProcessEnv, agent: string): string {
  const sel = chooseHarness(swarmDir, repoDir, env, agent);
  return sel.harness ?? sel.notInstalled ?? configuredHarness(swarmDir) ?? DEFAULT_HARNESS;
}

/** What a fallback run is told about the run it takes over from. */
function fallbackBrief(prompt: string, prev: RunRecord): string {
  return [
    prompt,
    "",
    `NOTE — this is a fresh run that takes the task over from run ${prev.id}, which ran on another harness (${prev.harness}) and ended early: ${prev.endReason ?? prev.status}.`,
    "You have none of its context. Before you act, check what it already did: the engine state of the item you are working on, and `git status` and `git log` in any worktree it used.",
    "Do not redo steps that are already done, and never discard uncommitted work.",
  ].join("\n");
}

export interface RunRegistryOptions {
  /** How often running runs are re-checked (ended? over a limit?), in ms. Default 5000. */
  watchIntervalMs?: number;
}

export class RunRegistry {
  private runs: RunRecord[] = [];
  private readonly file: string;
  private readonly logsDir: string;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly swarmDir: string,
    private readonly repoDir: string,
    private readonly env: NodeJS.ProcessEnv,
    opts: RunRegistryOptions = {},
  ) {
    this.file = path.join(swarmDir, "runs.json");
    this.logsDir = path.join(swarmDir, "logs");
    this.load();
    this.sweepRunFiles();
    // Re-check running runs: adopted ones (from before a restart) have no close event, and limits are enforced here.
    setInterval(() => {
      this.reapAdopted();
      this.enforceLimits();
    }, opts.watchIntervalMs ?? 5000).unref();
  }

  private load(): void {
    try {
      this.runs = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      this.runs = [];
    }
    for (const r of this.runs) {
      if (r.status === "running" && !alive(r.pid)) {
        // Died while the server was down: the log says whether it finished.
        const end = harnessOf(r).classifyEnd(r.logFile);
        r.status = end.status;
        r.endReason = end.reason;
        r.endedAt = r.endedAt ?? new Date().toISOString();
      }
      // Backfill usage for finished runs recorded before usage tracking existed.
      if (r.status !== "running" && !r.usage) r.usage = harnessOf(r).readUsage(r.logFile);
      if (!r.sessionId) r.sessionId = harnessOf(r).sessionIdOf?.(r.logFile);
      // Backfill canonical agent ids/names for runs recorded before them.
      // (… or under the name of a module's coordinator job of before the server-side dispatch.)
      if (!r.agent || Object.prototype.hasOwnProperty.call(MODULE_RUNS.agentByName, r.agent)) r.agent = agentFromName(r.name);
      r.agent = canonicalAgentId(r.agent); // runs recorded under an agent's earlier id
      r.agentName = agentDisplayName(r.agent);
      if (isLegacyLabel(r)) {
        const manual = /manual refresh/.test(r.label) ? " (Manual)" : "";
        r.label = (DEFAULT_ACTION[r.agent] ?? agentDisplayName(r.agent)) + manual;
      }
    }
    this.save();
  }

  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.runs = this.runs.slice(0, MAX_RUNS);
      try {
        fs.mkdirSync(this.swarmDir, { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.runs, null, 2));
        fs.renameSync(tmp, this.file);
      } catch {
        /* best effort */
      }
    }, 100);
  }

  /**
   * Remove per-run files (MCP configs holding resolved secrets) left behind
   * by runs this process did not see end: everything older than the oldest
   * run still going. A harness reads its config at start, so a file is only
   * needed while its run starts.
   */
  private sweepRunFiles(): void {
    const dir = path.join(this.swarmDir, "run", "mcp");
    const oldest = Math.min(Date.now(), ...this.running().map((r) => Date.parse(r.startedAt)).filter((t) => !Number.isNaN(t)));
    try {
      for (const f of fs.readdirSync(dir)) {
        const file = path.join(dir, f);
        if (fs.statSync(file).mtimeMs < oldest - 60_000) fs.rmSync(file, { force: true });
      }
    } catch {
      /* no such dir */
    }
  }

  private endListeners: ((run: RunRecord) => void)[] = [];

  /**
   * Call `fn` whenever a run ends, whoever started it and however it ended:
   * a run this process spawned, one adopted after a restart (noticed by the
   * 5s re-check), one stopped from the UI. Unlike `LaunchOptions.onExit` it
   * needs no hand in the launch, so the dispatch loop hears about step runs
   * it did not start (Trigger, recovery).
   */
  onRunEnd(fn: (run: RunRecord) => void): void {
    this.endListeners.push(fn);
  }

  private redactText: (s: string) => string = (s) => s;

  /**
   * How a run's end reason is stored. The reason is what the harness said as
   * it failed — text of the model's or a tool's, which can hold a secret —
   * and the record is shown as it is (the Runs list, the run page, the
   * inbox), so it is kept redacted like the run's trace. The reasons already
   * on record are redacted now.
   */
  redactReasonsWith(fn: (s: string) => string): void {
    this.redactText = fn;
    let changed = false;
    for (const r of this.runs) {
      if (!r.endReason) continue;
      const shown = this.reason(r.endReason);
      if (shown !== r.endReason) {
        r.endReason = shown;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private reason(s: string | undefined): string | undefined {
    if (s === undefined) return undefined;
    try {
      return this.redactText(s);
    } catch {
      return "[redacted]";
    }
  }

  private emitEnd(run: RunRecord): void {
    for (const fn of this.endListeners) {
      try {
        fn(run);
      } catch {
        /* a listener never breaks the registry */
      }
    }
  }

  private launchListeners: ((run: RunRecord, launch: { prompt: string; tools?: string[]; connectors?: string[] }) => void)[] = [];

  /**
   * Call `fn` for every run that was started, with what it was launched with:
   * the prompt as the caller gave it (no connector notes, no secret), the
   * tool allowlist when the run has one, and its connectors. The run trace
   * (./trace-store.ts) records it.
   */
  onLaunch(fn: (run: RunRecord, launch: { prompt: string; tools?: string[]; connectors?: string[] }) => void): void {
    this.launchListeners.push(fn);
  }

  /** Runs this process didn't spawn (adopted after a restart) end without events. */
  private adopted = new Set<string>();

  private reapAdopted(): void {
    for (const r of this.runs) {
      if (r.status !== "running") continue;
      if (!this.children.has(r.id)) this.adopted.add(r.id);
      if (this.adopted.has(r.id) && !alive(r.pid)) {
        const end = harnessOf(r).classifyEnd(r.logFile);
        r.status = end.status;
        r.endReason = this.reason(end.reason);
        r.endedAt = new Date().toISOString();
        r.usage = harnessOf(r).readUsage(r.logFile);
        if (!r.sessionId) r.sessionId = harnessOf(r).sessionIdOf?.(r.logFile);
        this.adopted.delete(r.id);
        this.save();
        this.emitEnd(r);
      }
    }
  }

  private children = new Map<string, ReturnType<typeof spawn>>();

  /** Log size at the last limit check per run: the log is only read again when it grew. */
  private watched = new Map<string, { size: number; usage?: RunUsage }>();

  /**
   * Stop every running run that is over its wall-clock limit or — for a
   * harness without a cost cap of its own — whose computed cost is over its
   * budget (harness/watchdog.ts). Also covers runs adopted after a restart:
   * the limits are on the run record.
   */
  private enforceLimits(): void {
    for (const r of this.runs) {
      if (r.status !== "running") {
        this.watched.delete(r.id);
        continue;
      }
      if (!r.timeoutMs && !r.engineBudget) continue;
      const harness = harnessOf(r);
      const breach = checkLimits(r, Date.now(), () => {
        let size = -1;
        try {
          size = fs.statSync(r.logFile).size;
        } catch {
          /* no log yet */
        }
        const seen = this.watched.get(r.id);
        if (seen && seen.size === size) return seen.usage;
        // A harness that reports usage per turn: the open turn is estimated, so the cap also holds inside one.
        const usage = harness.estimateUsage ? harness.estimateUsage(r.logFile) : harness.readUsage(r.logFile);
        this.watched.set(r.id, { size, usage });
        if (!r.sessionId) r.sessionId = harness.sessionIdOf?.(r.logFile);
        return usage;
      });
      if (!breach || !alive(r.pid)) continue;
      // A deliberate stop: failed, with the reason, and marked so that nothing resumes it into the same limit.
      r.status = "failed";
      r.endReason = breach.reason;
      r.limitStop = breach.kind;
      r.endedAt = new Date().toISOString();
      // What it had used when it was stopped: inside a turn that is the estimate it was stopped on.
      r.usage = harness.readUsage(r.logFile) ?? (breach.kind === "budget" ? this.watched.get(r.id)?.usage : undefined);
      harness.cancel(r.pid as number);
      this.watched.delete(r.id);
      this.save();
      // A run of this process reports its end when the child closes; an adopted one has no such event.
      if (!this.children.has(r.id)) this.emitEnd(r);
    }
  }

  isRunning(name: string): boolean {
    return this.runs.some((r) => r.name === name && r.status === "running" && alive(r.pid));
  }

  running(): RunRecord[] {
    return this.runs.filter((r) => r.status === "running");
  }

  /** Whether this very run is still going: recorded as running and its process alive. */
  isLive(run: RunRecord): boolean {
    return run.status === "running" && alive(run.pid);
  }

  /** Every recorded run (newest first). */
  all(): RunRecord[] {
    return this.runs;
  }

  list(limit = 100): RunRecord[] {
    return this.runs.slice(0, limit);
  }

  get(id: string): RunRecord | undefined {
    return this.runs.find((r) => r.id === id);
  }

  /** Latest run (any status) for a single-flight name — e.g. a feature's step log. */
  latest(name: string): RunRecord | undefined {
    return this.runs.find((r) => r.name === name);
  }

  /** Agents last refused a launch, with the reason (cleared when a launch of the agent goes through). */
  private refused = new Map<string, string>();
  private refusalListeners: ((agent: string, reason: string, o: LaunchOptions) => void)[] = [];

  /** Subscribe to refused launches. Called once per agent and reason, not for every attempt. */
  onRefused(fn: (agent: string, reason: string, o: LaunchOptions) => void): void {
    this.refusalListeners.push(fn);
  }

  /** Why the last launch of `agent` was refused, if it was (see `launchRefusal`). */
  lastRefusal(agent: string): string | undefined {
    return this.refused.get(canonicalAgentId(agent));
  }

  /**
   * Start a headless agent run. Returns null — nothing is started and no run
   * is recorded — when one with the same name is still running, or when the
   * agent may not run with what is connected (`launchRefusal`; the reason is
   * kept in `lastRefusal`).
   */
  launch(o: LaunchOptions): RunRecord | null {
    if (this.isRunning(o.name)) return null;
    // A launch that names its harness (a resume) runs with it; otherwise the one chosen for the agent.
    let selection: HarnessSelection | undefined;
    {
      const agent = o.agent ?? agentFromName(o.name);
      const id = canonicalAgentId(agent);
      let reason = launchRefusal(this.swarmDir, this.repoDir, agent, o.target);
      if (!reason && !o.harness) {
        selection = chooseHarness(this.swarmDir, this.repoDir, this.env, agent, o.triedHarnesses, o.target);
        reason = selection.refusal ?? null;
      } else if (!reason && o.harness) {
        // Pinned to a harness: it must still have the servers the agent needs (a connector another harness provides is not there).
        reason = pinnedHarnessRefusal(this.swarmDir, this.repoDir, agent, o.harness, o.target);
      }
      if (reason) {
        if (this.refused.get(id) !== reason) {
          this.refused.set(id, reason);
          for (const fn of this.refusalListeners) {
            try {
              fn(agent, reason, o);
            } catch {
              /* a listener must not break a launch */
            }
          }
        }
        return null;
      }
      this.refused.delete(id);
    }
    const harness = getHarness(o.harness ?? selection?.harness ?? selection?.notInstalled ?? configuredHarness(this.swarmDir));
    const ctx = { swarmDir: this.swarmDir, repoDir: this.repoDir };
    const id = randomUUID().slice(0, 8);
    fs.mkdirSync(this.logsDir, { recursive: true });
    const logFile = path.join(this.logsDir, o.logName ?? `run-${id}.log`);
    let out: number;
    try {
      out = fs.openSync(logFile, "w");
    } catch {
      return null;
    }
    // A resume forks into a new session, so the interrupted transcript stays
    // intact if the resumed run dies too.
    const sessionId = harness.newSessionId();
    const agent = o.agent ?? agentFromName(o.name);
    // Both steps below read the config and the connectors; neither may take the caller down.
    let policy: ReturnType<typeof harness.launchPolicy>;
    let policyError: unknown;
    try {
      policy = harness.launchPolicy(ctx, { agent, model: o.model, capabilities: o.capabilities, env: this.env, ...(o.budgetUsd !== undefined ? { budgetUsd: o.budgetUsd } : {}) });
    } catch (err) {
      policy = { args: [] };
      policyError = err;
    }
    const run: RunRecord = {
      id,
      name: o.name,
      kind: o.kind,
      label: o.label,
      agent,
      agentName: agentDisplayName(agent),
      target: o.target,
      harness: harness.id,
      model: o.model,
      agentDef: policy.agentDef,
      agentVersion: policy.agentVersion,
      budgetUsd: policy.budgetUsd,
      ...(policy.engineBudget ? { engineBudget: true } : {}),
      ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}),
      ...(selection?.skipped.length ? { harnessSkipped: selection.skipped.map((s) => `${s.harness}: ${s.reason}`) } : {}),
      ...(o.fallbackOf ? { fallbackOf: o.fallbackOf } : {}),
      effort: policy.effort,
      resumedFrom: o.resumeSessionId,
      status: "running",
      startedAt: new Date().toISOString(),
      logFile,
      sessionId,
      stage: o.stage,
      recoveryOf: o.recoveryOf,
      resumed: o.resumeSessionId ? true : undefined,
      startedBy: o.startedBy ?? currentStarter() ?? (o.recoveryOf ? { kind: "recovery" } : o.fallbackOf ? undefined : { kind: "person" }),
    };
    // Connector secrets are resolved here and go to the child process only:
    // `cmd` is never logged and nothing of it is stored on the run record.
    let cmd: ReturnType<typeof harness.buildCommand>;
    try {
      if (policyError) throw policyError;
      cmd = harness.buildCommand(ctx, {
        prompt: o.prompt,
        sessionId,
        resumeSessionId: o.resumeSessionId,
        policy,
        baseEnv: this.env,
      });
    } catch (err) {
      // E.g. a connector whose secret is not set: the run is recorded as failed, with the reason.
      try { fs.closeSync(out); } catch { /* noop */ }
      run.status = "failed";
      run.endReason = this.reason(`could not start: ${(err as Error).message}`);
      run.endedAt = new Date().toISOString();
      this.runs.unshift(run);
      this.save();
      setImmediate(() => {
        o.onExit?.(run);
        this.emitEnd(run);
      });
      return run;
    }
    const removeRunFiles = () => {
      for (const f of cmd.cleanup ?? []) fs.rmSync(f, { force: true });
    };
    if (cmd.logPreamble) {
      try {
        fs.writeSync(out, `${cmd.logPreamble}\n`);
      } catch {
        /* the run still starts; its cost is then read without the preamble */
      }
    }
    const p = spawn(cmd.command, cmd.args, {
      cwd: this.repoDir,
      env: {
        ...pushGuardEnv(this.swarmDir, this.repoDir, cmd.env),
        // Lets the agent's lease/checkpoint calls name the run that holds the feature.
        SWARM_RUN_ID: id,
        SWARM_SESSION_ID: sessionId,
      },
      stdio: [cmd.stdin === undefined ? "ignore" : "pipe", out, out],
      detached: true,
    });
    if (cmd.stdin !== undefined && p.stdin) {
      // The prompt, for a CLI that reads it from standard input. A process that is gone already must not take the server down.
      p.stdin.on("error", () => {});
      p.stdin.end(cmd.stdin);
    }
    run.pid = p.pid;
    this.runs.unshift(run);
    this.children.set(id, p);
    this.save();
    for (const fn of this.launchListeners) {
      try {
        fn(run, { prompt: o.prompt, ...(policy.toolAllowlist ? { tools: policy.toolAllowlist } : {}), ...(policy.mcp ? { connectors: policy.mcp.servers } : {}) });
      } catch {
        /* a listener never breaks a launch */
      }
    }
    let ended = false;
    const finish = (code: number | null, failed: boolean) => {
      if (ended) return;
      ended = true;
      this.children.delete(id);
      removeRunFiles();
      try { fs.closeSync(out); } catch { /* noop */ }
      if (run.status === "running") {
        if (failed) {
          run.status = "failed";
          run.endReason = `could not start ${cmd.command}`;
        } else {
          const end = harness.classifyEnd(logFile);
          run.status = end.status;
          run.endReason = this.reason(end.reason);
        }
      }
      run.exitCode = code;
      run.endedAt = run.endedAt ?? new Date().toISOString();
      // A run stopped inside a turn reported nothing: the estimate it was stopped on stays.
      run.usage = harness.readUsage(logFile) ?? (run.limitStop ? run.usage : undefined);
      if (!run.sessionId) run.sessionId = harness.sessionIdOf?.(logFile);
      this.watched.delete(id);
      // A transient failure, or a CLI that could not be started: the next harness of the agent's chain takes the task over.
      const next = this.fallBack(o, run, failed);
      this.save();
      // The caller's onExit goes with the task: it fires when the run that finally carries it ends.
      if (!next) o.onExit?.(run);
      this.emitEnd(run);
    };
    p.on("close", (code) => finish(code, false));
    p.on("error", () => finish(null, true));
    p.unref();
    return run;
  }

  /**
   * Start the task of an ended run again on the next harness that can run
   * its agent, when the run ended on a transient failure (rate limit, outage,
   * network) or its CLI could not be started — and only for a run whose
   * harness was chosen here: a launch that named its harness (a resume) is
   * left to the recovery sweeper. The new run is fresh and briefed; the
   * session of the ended run is never carried over to another harness.
   */
  private fallBack(o: LaunchOptions, run: RunRecord, couldNotStart: boolean): RunRecord | null {
    if (o.harness || o.resumeSessionId || !run.harness || run.limitStop) return null;
    const transient = run.status === "interrupted" && isTransientReason(run.endReason);
    if (!couldNotStart && !transient) return null;
    const tried = [...(o.triedHarnesses ?? []), run.harness];
    const agent = o.agent ?? agentFromName(o.name);
    if (!chooseHarness(this.swarmDir, this.repoDir, this.env, agent, tried, o.target).harness) return null;
    // A caller that fixed the log's name reads the task's log there (and may have put the path in the prompt): the
    // run that carries the task on writes to it, and the ended run's log moves aside under its own id.
    if (o.logName) {
      const ext = path.extname(o.logName);
      const aside = path.join(this.logsDir, `${path.basename(o.logName, ext)}.${run.id}${ext}`);
      try {
        fs.renameSync(run.logFile, aside);
        run.logFile = aside;
      } catch {
        return null; // the log cannot be kept: leave the run as it ended, no fallback
      }
    }
    const next = this.launch({
      ...o,
      // A run that never started left nothing behind to brief about.
      prompt: couldNotStart ? o.prompt : fallbackBrief(o.prompt, run),
      triedHarnesses: tried,
      fallbackOf: run.id,
    });
    if (next) run.supersededBy = next.id;
    return next;
  }

  /**
   * Cumulative usage grouped by agent (or job name), model, kind and day,
   * over finished runs started at or after `since` (ISO), plus a total.
   */
  usageSummary(since?: string) {
    const rows = this.runs.filter((r) => r.status !== "running" && (!since || r.startedAt >= since));
    const groups = {
      byAgent: new Map<string, RunRecord[]>(),
      byKind: new Map<string, RunRecord[]>(),
      byDay: new Map<string, RunRecord[]>(),
    };
    const add = (m: Map<string, RunRecord[]>, k: string, r: RunRecord) => m.set(k, [...(m.get(k) ?? []), r]);
    for (const r of rows) {
      add(groups.byAgent, r.agentName ?? agentDisplayName(r.agent ?? agentFromName(r.name)), r);
      add(groups.byKind, r.kind, r);
      add(groups.byDay, r.startedAt.slice(0, 10), r);
    }
    const bucket = (key: string, rs: RunRecord[]): UsageBucket => {
      const m = rs.filter((r) => r.usage);
      const t = (f: keyof RunUsage) => m.reduce((a, r) => a + ((r.usage![f] as number) ?? 0), 0);
      const cost = t("costUsd");
      const tokens = t("totalTokens");
      const dur = m.reduce((a, r) => a + (r.usage!.durationMs ?? 0), 0);
      return {
        key,
        runs: rs.length,
        measured: m.length,
        inputTokens: t("inputTokens"),
        outputTokens: t("outputTokens"),
        cacheReadTokens: t("cacheReadTokens"),
        cacheWriteTokens: t("cacheWriteTokens"),
        totalTokens: tokens,
        costUsd: cost,
        avgCostUsd: m.length ? cost / m.length : 0,
        avgTokens: m.length ? tokens / m.length : 0,
        avgDurationMs: m.length ? dur / m.length : 0,
      };
    };
    // Per model: split each run's usage by the models it actually used.
    const byModel = new Map<string, UsageBucket>();
    for (const r of rows) {
      for (const [model, mu] of Object.entries(r.usage?.byModel ?? {})) {
        const b = byModel.get(model) ?? bucket(model, []);
        b.runs += 1;
        b.measured += 1;
        b.inputTokens += mu.inputTokens;
        b.outputTokens += mu.outputTokens;
        b.cacheReadTokens += mu.cacheReadTokens;
        b.cacheWriteTokens += mu.cacheWriteTokens;
        b.totalTokens += mu.inputTokens + mu.outputTokens + mu.cacheReadTokens + mu.cacheWriteTokens;
        b.costUsd += mu.costUsd;
        b.avgCostUsd = b.costUsd / b.measured;
        b.avgTokens = b.totalTokens / b.measured;
        byModel.set(model, b);
      }
    }
    const sorted = (m: Map<string, RunRecord[]>) =>
      [...m].map(([k, rs]) => bucket(k, rs)).sort((a, b) => b.costUsd - a.costUsd);
    return {
      since: since ?? null,
      total: bucket("total", rows),
      byAgent: sorted(groups.byAgent),
      byModel: [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd),
      byKind: sorted(groups.byKind),
      byDay: sorted(groups.byDay).sort((a, b) => a.key.localeCompare(b.key)),
    };
  }

  /**
   * One row per finished run with usage, oldest first — for the cost explorer
   * (per-run cost/tokens and cumulative curves, client-side filtering).
   */
  usageSeries(since?: string) {
    return this.runs
      .filter((r) => r.status !== "running" && r.usage && (!since || r.startedAt >= since))
      .map((r) => ({
        id: r.id,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        agent: r.agent,
        agentName: r.agentName,
        label: r.label,
        kind: r.kind,
        status: r.status,
        target: r.target,
        models: Object.keys(r.usage!.byModel),
        costUsd: r.usage!.costUsd,
        totalTokens: r.usage!.totalTokens,
        inputTokens: r.usage!.inputTokens,
        outputTokens: r.usage!.outputTokens,
        cacheReadTokens: r.usage!.cacheReadTokens,
        cacheWriteTokens: r.usage!.cacheWriteTokens,
        turns: r.usage!.turns,
        durationMs: r.usage!.durationMs,
        byModel: r.usage!.byModel,
      }))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /** Stop a running run (the harness cancels it: SIGTERM to its process group). */
  stop(id: string): { ok: boolean; error?: string } {
    const r = this.get(id);
    if (!r) return { ok: false, error: "run not found" };
    if (r.status !== "running" || !alive(r.pid)) return { ok: false, error: `run is ${r.status}` };
    const res = harnessOf(r).cancel(r.pid as number);
    if (!res.ok) return res;
    r.status = "stopped";
    r.endedAt = new Date().toISOString();
    this.save();
    // A run of this process reports its end when the child closes; an adopted one has no such event.
    if (!this.children.has(r.id)) this.emitEnd(r);
    return { ok: true };
  }
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}
