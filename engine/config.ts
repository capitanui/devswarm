/**
 * Swarm configuration: one schema, one loader, one writer.
 *
 * Layers, later ones win:
 *   1. built-in defaults (DEFAULT_CONFIG; every optional module off)
 *   2. profile  `.swarm/config.json`        committable, no machine paths, no secrets
 *   3. local    `.swarm/config.local.json`  gitignored: checkout paths, identity,
 *                                           secret references, per-machine overrides
 * A few values can also be overridden by environment variables (schedules,
 * server address); those are applied by the accessor functions at the bottom,
 * never written back.
 *
 * Secrets are never stored here. A secret is a *reference* — `env:NAME` or
 * `file:path` — resolved at the moment it is used (`resolveSecret`). Resolved
 * values are not cached, not written back and not returned by `publicConfig`.
 * A connector (`connectors.<id>`, an external service reached through MCP)
 * names a secret as `${secret:NAME}` in its MCP entry.
 *
 * The file carries a `version`. A file of an earlier version has an older
 * shape; `loadConfig` migrates it to the current version on first load,
 * keeping a `.bak` copy. The old shapes are known only to
 * `engine/migrations/`. A file without a version is refused: nothing in the
 * core can say what shape it has.
 *
 * Node built-ins only and no imports from the rest of the engine: the engine,
 * the UI server, the Slack bot and the Vite config all load this file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RENAMED_AGENTS } from "./migrations/agent-aliases.js";
import { migrateV1Layer } from "./migrations/config-v1.js";
import { migrateV2Layer } from "./migrations/config-v2.js";
import { hasV3Shape, migrateV3Layer } from "./migrations/config-v3.js";
import { formerModuleBlock, migrateV4Layer } from "./migrations/config-v4.js";
import { hasV5Shape, migrateV5Layer } from "./migrations/config-v5.js";
import { AUTOMATION_SCHEMA, DEFAULT_AUTOMATION, ruleConsent, type AutomationConfig, type Day } from "./automation.js";
import {
  DEFAULT_TEMPLATE,
  STAGE_ID_EXPECT,
  STAGE_ID_RE,
  STAGE_KINDS,
  STAGE_MISSING_POLICIES,
  WAIT_CONDITIONS,
  definedStatusMap,
  matchingTemplate,
  resolveLifecycle,
  stageAgentMap,
  templateStages,
  workflowProblems,
  workflowTemplate,
  type Lifecycle,
  type StageDefinition,
  type WorkflowDefinition,
} from "./lifecycle.js";
import { findModule, installedModules, installedPacks, moduleOn, type PackDefinition } from "./modules.js";

export const CONFIG_VERSION = 6;

export type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// Schema (types)
// ---------------------------------------------------------------------------

export type Audience = "customer" | "internal";

/** Who the swarm acts as. Belongs in the local layer. */
export interface IdentityConfig {
  /** The user on the tracker (name, e-mail or id). Unset = the tracker's "me". */
  trackerUser?: string;
  /** Login on the code host, used to recognise the user's own pull requests. */
  codeHostLogin?: string;
}

/** What the product calls itself in the UI, the Slack bot and prompts. */
export interface AppConfig {
  name: string;
  description: string;
}

/**
 * Provider-neutral status categories. Every tracker status belongs to one;
 * `tracker.statusCategories` says which of the provider's own status types
 * or names fall under each when they are not called the same.
 */
export const STATUS_CATEGORIES = ["triage", "backlog", "unstarted", "started", "completed", "canceled"] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

/**
 * Where a stage moves the issue: a status name, or — for a tracker whose
 * workflow is driven by transitions (Jira) — the transition to perform, by
 * name or id. With a transition, `status` is the status it ends in: the
 * engine uses it to see that the issue is already there.
 */
export type StatusTarget = string | { status?: string; transition?: string };

/**
 * Issue tracker settings, provider-neutral. Agents read these and reach the
 * tracker through whatever connector provides the `tracker.*` capabilities;
 * how a query or a status change is expressed on that provider is in the
 * connector's usage notes, not here.
 */
export interface TrackerConfig {
  /** Free label of the tracker behind the connector, e.g. "linear", "jira". "" = none set up. */
  provider: string;
  /** What to call it in the UI and prompts; default: derived from `provider`, else "tracker". */
  label?: string;
  /** Default team (or Jira project) for new issues and status lookups: name, key or id. */
  team: string;
  /** Narrower scope inside the team, when the tracker has one (a project, a board, a component). */
  project?: string;
  /**
   * Address of an issue page with `{key}` where the issue key goes, e.g.
   * "https://tracker.example/browse/{key}". Without `{key}` (an origin
   * only) it validates issue URLs but builds no links. "" = neither.
   */
  issueUrlTemplate: string;
  /** Regular expression (unanchored source) an issue key must match in full. */
  keyPattern: string;
  /** Active work: issues assigned to the user. */
  assigned: {
    /** Status categories to leave out (default: completed, canceled). */
    excludeCategories?: StatusCategory[];
    /** A query in the provider's own language (e.g. JQL) that replaces "assigned to the user, outside those categories". */
    query?: string;
  };
  /**
   * Candidate pool: issues of these teams and categories that are NOT
   * assigned to the user. They land as `candidate` until claimed. Omit to
   * disable the pool.
   */
  pool?: {
    teams: string[];
    /** Default: triage, backlog, unstarted. */
    categories?: StatusCategory[];
    /** Only pull unassigned issues into the pool (default false: show all). */
    unassignedOnly?: boolean;
    /** Max issues per team per discovery pass (default 100). */
    limit?: number;
    /** A query in the provider's own language that replaces the team/category selection. */
    query?: string;
  };
  /**
   * Swarm stage → where the issue goes. When a feature enters a mapped stage
   * the engine queues a trackerSync to that target. Unmapped stages leave
   * the tracker alone. Omitted = what the stages of the workflow say (their `status`).
   */
  statusMap?: Record<string, StatusTarget>;
  /**
   * Category → the provider's own status types or status names that belong
   * to it, where they are not simply the category's name. Used to normalise
   * what discovery reports and to tell agents what to ask the provider for.
   */
  statusCategories?: Partial<Record<StatusCategory, string[]>>;
}

/** Code hosts this build implements (engine/codehost.ts). */
export const CODE_HOST_PROVIDERS = ["github"] as const;
export type CodeHostProvider = (typeof CODE_HOST_PROVIDERS)[number];

export interface CodeHostConfig {
  provider: CodeHostProvider;
  /** Host name of the code host's web UI; default: the provider's public host. */
  host?: string;
  /** Default organisation/owner for repo discovery and bare repo names. */
  org?: string;
}

/** A repository the swarm may work in. */
export interface ProjectConfig {
  /** Short stable name agents refer to the repo by. */
  name: string;
  /** "owner/repo" on the code host. */
  repo?: string;
  /**
   * Local checkout. Absolute, relative to the swarm root, or using `~` and
   * `${VAR}`. Machine-specific: keep it in the local layer.
   */
  path?: string;
  description?: string;
  /** Who the code serves; a module that grades the risk of a change may weigh it. */
  audience?: Audience;
  /** Default branch (unset = detected from the checkout). */
  defaultBranch?: string;
  /** Command that builds the project, run from its checkout. */
  build?: string;
  /** Command that runs its tests, run from its checkout. */
  test?: string;
  /** Command that lints or statically checks it, run from its checkout. */
  lint?: string;
}

/** A project as the engine consumes it: path made absolute, legacy field name for the slug. */
export interface RepoConfig {
  name: string;
  /** "owner/repo" on the code host (ProjectConfig.repo). */
  githubRepo?: string;
  /** Absolute path of the local checkout, when one is configured and resolvable. */
  path?: string;
  description?: string;
  audience?: Audience;
  defaultBranch?: string;
  build?: string;
  test?: string;
  lint?: string;
}

export interface JobSchedule {
  /** Cadence, e.g. "15m", "1h", "30s"; "0" switches the job off. Unset = the shared `sync` cadence. */
  interval?: string;
  /** Model alias or id for the job's agent run. */
  model?: string;
}

/** Background jobs of the UI server. Each value can be overridden by the env var named in SCHEDULE_ENV. */
export interface SchedulesConfig {
  /** Lifecycle tick: discover, reconcile, dispatch. */
  tick: JobSchedule;
  prSync: JobSchedule;
  prConflict: JobSchedule;
  /** Model only: runs on demand. */
  trackerSync: JobSchedule;
  /** Model only: runs on demand. */
  issueCreate: JobSchedule;
  /** Model only: runs on demand. */
  poolFetch: JobSchedule;
  myPrsSync: JobSchedule;
  myPrsStatus: JobSchedule;
}
export type ScheduleJob = keyof SchedulesConfig;

export interface PrsConfig {
  /** Desktop notification when a PR becomes ready to merge (env NOTIFY_PR_READY=0 turns it off). */
  notifyReady: boolean;
}

export interface ServerConfig {
  /** Interface the UI server binds (env HOST overrides). */
  host: string;
  /** Port the UI server binds (env PORT overrides). */
  port: number;
  /** Port of the dev client started by scripts/start.sh (env SWARM_CLIENT_PORT overrides; 5173 when unset). */
  clientPort?: number;
}

export interface HarnessConfig {
  /** Id of the harness that executes runs which name none. */
  default: string;
  /**
   * Harnesses to try, in order, when the chosen one cannot run an agent (not
   * installed, lacks something the agent needs) or its run ended on a
   * transient failure. Used for an agent that names no fallbacks of its own.
   */
  fallbacks?: string[];
  /** Per agent id: the harness to run it with and its fallbacks. Wins over the agent definition's own `harness` / `fallbacks`. */
  agents?: Record<string, { harness?: string; fallbacks?: string[] }>;
}

/** How much model an agent needs. Agent definitions name a tier; each harness maps it to one of its models. */
export const MODEL_TIERS = ["fast", "standard", "reasoning"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

/** Per-harness settings, by harness id. */
export interface HarnessSettings {
  /** Model tier → the model (alias or id) this harness runs it on. A tier left out keeps the harness's built-in model. */
  tiers?: Partial<Record<ModelTier, string>>;
  /**
   * Price per model in USD per million tokens, for a harness that reports
   * tokens but not cost: the engine computes a run's cost from it (usage
   * figures and the budget watchdog). A model without an entry costs 0 and
   * cannot be capped by budget.
   */
  prices?: Record<string, { input: number; cachedInput?: number; output: number; cacheWrite?: number }>;
  /**
   * Sandbox of the harness's shell and file tools, for a harness that has
   * one. Default: by the agent's abilities (read-only for an agent that only
   * reads, workspace-write otherwise). `danger-full-access` switches the
   * sandbox off.
   */
  sandbox?: HarnessSandbox;
  /** Whether sandboxed commands may use the network (default true: git fetch and push, package installs). */
  networkAccess?: boolean;
}

export const HARNESS_SANDBOXES = ["read-only", "workspace-write", "danger-full-access"] as const;
export type HarnessSandbox = (typeof HARNESS_SANDBOXES)[number];

/** One stage of the lifecycle (engine/lifecycle.ts). */
export type WorkflowStageConfig = StageDefinition;
/** The lifecycle: an ordered list of stage definitions, and the template they were taken from (engine/lifecycle.ts). */
export type WorkflowConfig = WorkflowDefinition;

/** Ids of the installed optional modules: the core ones and those of the installed packs (engine/modules.ts). */
export const MODULES: readonly string[] = installedModules().map((m) => m.id);
export type ModuleName = string;
/** Module id → its switch. An id no installed module has is ignored, and reported (`uninstalledModules`). */
export type ModulesConfig = Record<string, { enabled: boolean }>;

export interface ReviewsConfig {
  /** Code-host team slugs ("org/team") whose review requests count. */
  teams: string[];
}

/**
 * A provider of short-lived hosted test environments (one per branch or
 * image), reached through the connector that provides `testenv.provision`.
 * How an environment is created, reused and removed on that provider is in
 * the connector's usage notes or a knowledge pack.
 */
export interface EphemeralEnvConfig {
  /** Name of the provider, as the agents and the UI call it. */
  provider?: string;
  /** Let the testing agent provision environments for e2e and UI tests (default true when a provider is named). */
  enabled?: boolean;
  /** Keep the environment after a final verdict instead of removing it (default false). */
  keep?: boolean;
}

export interface TestingConfig {
  /** Failing test rounds before the feature is blocked for the human (default 3). */
  maxIterations?: number;
  /** The ephemeral test-environment provider, if there is one. */
  ephemeralEnv?: EphemeralEnvConfig;
}

export interface RecoveryConfig {
  /** Attempts per interrupted step before the feature is failed (default 3). */
  maxAttempts?: number;
  /** Wait before attempt n (minutes), last value repeats (default [2, 10, 30]). */
  backoffMinutes?: number[];
  /** Don't start a recovery run below this much free disk (default 3 GB). */
  minFreeDiskGb?: number;
}

/** Overrides for the harness launch policy. All optional. */
export interface RunsConfig {
  /** Start runs with `--agent <name>` when .claude/agents/<name>.md exists (default true). */
  agentMode?: boolean;
  /** Load only the MCP servers a run can use (default true). */
  strictMcp?: boolean;
  /** Load project settings only — skips user hooks, plugins and statusline (default true). */
  projectSettingsOnly?: boolean;
  /** Fall back to a smaller/other model when the main one is overloaded (default true). */
  fallback?: boolean;
  /** Per-agent cost cap in USD; 0 disables the cap for that agent. */
  budgetsUsd?: Record<string, number>;
  /** Cap for agents with no entry, overriding the per-model default. */
  defaultBudgetUsd?: number;
  /** Per-agent effort (low|medium|high|xhigh|max). */
  effort?: Record<string, string>;
  /**
   * How many lifecycle step runs (one per feature) may run at the same time
   * (default 3). The tick queues the rest and starts them as runs finish.
   */
  maxConcurrentSteps?: number;
  /**
   * Give every run the push guard (default true): git's hooks path set to the
   * guard's hooks through the environment, and the guard's `git` wrapper first
   * on PATH — so a push to the default branch, or a force push over commits
   * the checkout has not fetched, is refused whatever the harness and
   * whichever `git` the agent's shell finds.
   */
  pushGuard?: boolean;
  /**
   * Capabilities (engine/connectors.ts) of an agent that has no definition
   * file, by agent id. Such a run gets the MCP servers that provide these and
   * no others. Replaces the built-in list for that agent.
   */
  capabilities?: Record<string, string[]>;
  /**
   * Limit a run that is not started from an agent definition to an explicit
   * tool allowlist (default true): the built-in tools of `jobTools` plus the
   * connector tools its capabilities resolve to. false = such a run may call
   * every tool of the servers it is given.
   */
  restrictJobTools?: boolean;
  /** The built-in tools of a run without an agent definition, in the harness's naming. Replaces the harness's default list. */
  jobTools?: string[];
  /** Per-agent wall-clock limit in minutes; 0 = none. The server stops a run that exceeds it, whatever the harness. */
  timeoutMinutes?: Record<string, number>;
  /**
   * Wall-clock limit for agents with no entry; 0 = none. Default: none on a
   * harness that enforces a cost cap itself, 120 minutes on one that does
   * not (there the limit is what bounds a run between usage reports).
   */
  defaultTimeoutMinutes?: number;
  /**
   * Stored run traces (the normalised event stream the run view reads, under
   * `.swarm/traces/`). A trace that was removed is built again from the run's
   * log when it is opened, as long as the log exists.
   */
  traces?: {
    /** Keep the traces of this many newest runs (default 300). */
    maxRuns?: number;
    /** Remove the trace of a run that ended more than this many days ago (default 30; 0 = no age limit). */
    maxAgeDays?: number;
  };
}

/** What a connector is for. `generic` = any MCP server, including a gateway in front of several services. */
export const CONNECTOR_KINDS = ["tracker", "codehost", "ci", "observability", "cloud", "docs", "testenv", "generic"] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

export const MCP_TRANSPORTS = ["http", "sse", "stdio"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/**
 * The MCP server of a connector. `http` (streamable HTTP) and `sse` take a
 * `url` and `headers`; `stdio` takes a `command` with `args` and `env` and is
 * started without a shell.
 *
 * `url`, header values, `args` and env values may contain `${secret:NAME}`
 * (an entry of `config.secrets`) and `${env:NAME}` (an environment variable
 * of the server). They are replaced when a run is launched or a connection is
 * tested, never before, and the result is not stored anywhere. A header or
 * env variable that carries a credential must use one.
 */
export interface McpServerConfig {
  transport: McpTransport;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** The tool list of a harness-provided connector's server, as it was last read. */
export interface ListedTools {
  /** When it was read (ISO time). */
  at: string;
  /** `direct`: by the swarm's own MCP client; `harness`: through one invocation of the harness; `manual`: typed in by the user. */
  via: "direct" | "harness" | "manual";
  tools: string[];
}

/**
 * An external service the agents reach through MCP. The key it is stored
 * under in `config.connectors` is its id, which is also the MCP server name
 * the harness sees.
 */
export interface ConnectorConfig {
  kind: ConnectorKind;
  /** Free label of the service behind it, e.g. "linear", "github", "jenkins". */
  provider: string;
  enabled: boolean;
  description?: string;
  /**
   * Where the MCP server comes from. Left out = the swarm declares it itself
   * (`mcp`, with its secrets). `"harness"` = the harness already has it
   * (configured and signed in there): the connector names it with `harness`
   * and `server`, has no `mcp` entry and no secret, and can only be used by
   * runs on that harness.
   */
  source?: "harness";
  /** `source: "harness"`: id of the harness that has the server. */
  harness?: string;
  /** `source: "harness"`: the server's name as that harness knows it. */
  server?: string;
  /**
   * `source: "harness"`: the tools that server really has, as last listed
   * (names only). Until it is there the connector provides nothing; with it,
   * a capability is provided when every tool it maps is in the list.
   */
  listed?: ListedTools;
  /** The MCP server entry of a connector the swarm declares itself. */
  mcp?: McpServerConfig;
  /** Abstract capability (engine/connectors.ts) → the tool names on this server that provide it. */
  capabilities: Record<string, string[]>;
  /** Per capability: how to do it on this server, for prompts. */
  notes?: Record<string, string>;
  /** false = the capability map came from a template and has not been checked against the server's tool list. */
  toolsConfirmed?: boolean;
  /**
   * Tool-name prefixes this server uses interchangeably (it exposes the same
   * tools under either): prefix → its other spelling. A tool used under one
   * name counts as used under the other.
   */
  toolAliases?: Record<string, string>;
  /** Id of the preset it was created from. */
  preset?: string;
}

/**
 * The Slack bot's own settings (module `slack`). The two tokens are never
 * written here: each is a `${secret:NAME}` reference to an entry of
 * `secrets`, like a connector's credential. The environment variables
 * SLACK_BOT_TOKEN, SLACK_APP_TOKEN, SLACK_USER_ID and SLACK_USER_EMAIL win
 * over this block (slack/settings.ts).
 */
export interface SlackConfig {
  /** The one person who may use the bot: their member id, or the email of their account. */
  user?: { id?: string; email?: string };
  /** Bot User OAuth Token (xoxb-…), as `${secret:NAME}`. */
  botToken?: string;
  /** App-level token with connections:write (xapp-…), as `${secret:NAME}`. */
  appToken?: string;
}

export interface SwarmConfig {
  version: typeof CONFIG_VERSION;
  /** Product name and description shown to people. */
  app: AppConfig;
  identity: IdentityConfig;
  tracker: TrackerConfig;
  codeHost: CodeHostConfig;
  /** The repository registry. May be empty. */
  projects: ProjectConfig[];
  /** The model each background job runs on. What starts a job is in `automation`. */
  schedules: SchedulesConfig;
  /** What starts each agent and job, and which decisions are made without a person (engine/automation.ts). */
  automation: AutomationConfig;
  prs: PrsConfig;
  server: ServerConfig;
  harness: HarnessConfig;
  /** Settings of each harness, by id: the model each tier runs on. */
  harnesses: Record<string, HarnessSettings>;
  /** Knowledge packs (`packs/<name>/`) whose prompt fragments, agents and commands are rendered. None for a fresh install. */
  packs: string[];
  /** Set by the migration of a file from an earlier version: that version, and the packs that were installed then. A pack installed later gets its part of the migration when it is first there. */
  migrated?: { from: number; packs: string[] };
  /** The lifecycle: its stages in order — what works each, where it hands on to and sends back to (engine/lifecycle.ts). */
  workflow: WorkflowConfig;
  /** Optional features. Off for a fresh install. */
  modules: ModulesConfig;
  reviews?: Partial<ReviewsConfig>;
  /** The Slack bot (module `slack`): who may use it and where its tokens are kept. */
  slack?: SlackConfig;
  /** Auto-recovery of interrupted analyst/implementer runs (engine/recovery.ts). */
  recovery?: RecoveryConfig;
  /** Pre-PR testing by the testing-agent (engine/testing.ts). */
  testing?: TestingConfig;
  /** Harness launch policy overrides. */
  runs?: RunsConfig;
  /** External services, by connector id. Empty for a fresh install. */
  connectors: Record<string, ConnectorConfig>;
  /** Named secret references: `env:NAME` or `file:path`. Never literal values. */
  secrets: Record<string, string>;
}

type DeepPartial<T> = T extends Array<infer U> ? Array<DeepPartial<U>> : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

/** One file's content: any subset of the config. */
export type ConfigLayer = DeepPartial<SwarmConfig>;
export type LayerName = "profile" | "local";

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_KEY_PATTERN = "[A-Z][A-Z0-9]+-\\d+";
export const DEFAULT_APP_NAME = "Swarm";

/** Layer 1. A fresh install: no projects, no optional modules. */
export const DEFAULT_CONFIG: SwarmConfig = {
  version: CONFIG_VERSION,
  app: { name: DEFAULT_APP_NAME, description: "A development agent swarm: takes tracker issues through analysis, implementation, review, testing and release, with a human gate after analysis." },
  identity: {},
  tracker: {
    provider: "",
    team: "",
    issueUrlTemplate: "",
    keyPattern: DEFAULT_KEY_PATTERN,
    assigned: { excludeCategories: ["completed", "canceled"] },
  },
  codeHost: { provider: "github" },
  projects: [],
  schedules: {
    tick: {},
    prSync: { model: "haiku" },
    prConflict: {},
    trackerSync: { model: "haiku" },
    issueCreate: { model: "sonnet" },
    poolFetch: { model: "haiku" },
    myPrsSync: { model: "haiku" },
    myPrsStatus: { model: "haiku" },
  },
  automation: DEFAULT_AUTOMATION,
  prs: { notifyReady: true },
  server: { host: "127.0.0.1", port: 7717 },
  harness: { default: "claude-code" },
  harnesses: { "claude-code": { tiers: { fast: "haiku", standard: "sonnet", reasoning: "opus" } } },
  packs: [],
  workflow: { template: DEFAULT_TEMPLATE, stages: templateStages(DEFAULT_TEMPLATE) },
  modules: Object.fromEntries(MODULES.map((id) => [id, { enabled: false }])),
  connectors: {},
  secrets: {},
};

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/**
 * The data directory: the directory that contains `.swarm/` (config, feature
 * records, logs, the server token). SWARM_DATA_DIR names it; SWARM_ROOT is
 * the earlier name of the same setting and is still read. With neither it is
 * the working directory. It is separate from the application directory (the
 * checkout with engine/, agents/ and ui/): one checkout can serve a data
 * directory anywhere on the machine.
 */
export function swarmRoot(env: Env = process.env): string {
  return env.SWARM_DATA_DIR?.trim() || env.SWARM_ROOT || process.cwd();
}

/** The environment a child process is given so that it uses the same data directory under either name. */
export function dataDirEnv(root: string): { SWARM_DATA_DIR: string; SWARM_ROOT: string } {
  return { SWARM_DATA_DIR: root, SWARM_ROOT: root };
}

export interface ConfigPaths {
  dir: string;
  profile: string;
  local: string;
  lock: string;
}

export function configPaths(root: string = swarmRoot()): ConfigPaths {
  const dir = path.join(root, ".swarm");
  return {
    dir,
    profile: path.join(dir, "config.json"),
    local: path.join(dir, "config.local.json"),
    lock: path.join(dir, "config.lock"),
  };
}

export function configExists(root: string = swarmRoot()): boolean {
  return fs.existsSync(configPaths(root).profile);
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[], where: string) {
    super(`invalid swarm config (${where}):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

function readLayerFile(file: string): Record<string, any> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return undefined;
    throw err;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err: any) {
    throw new ConfigError([`not valid JSON: ${err?.message ?? err}`], file);
  }
  if (!isObject(data)) throw new ConfigError(["the top level must be a JSON object"], file);
  return data;
}

/** Write via a private temp file and rename, so a reader never sees a partial file. Keeps the trailing newline. */
function writeFileAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Lock — one writer at a time, across processes
// ---------------------------------------------------------------------------

const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 10_000;
/** Roots whose lock this process holds (the critical section is synchronous, so this only guards re-entry). */
const heldLocks = new Set<string>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/**
 * Run `fn` holding the config lock. The lock is a file created with O_EXCL;
 * the whole critical section is synchronous, so within one process calls are
 * serialised by the event loop and across processes by the file. A lock whose
 * owner died, or that is older than LOCK_STALE_MS, is taken over.
 */
function withLock<T>(paths: ConfigPaths, fn: () => T): T {
  if (heldLocks.has(paths.lock)) return fn();
  fs.mkdirSync(paths.dir, { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const mine = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}`;
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(paths.lock, mine, { flag: "wx" });
      break;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
    // Held by someone else: take it over only if that holder is gone.
    try {
      const seen = fs.readFileSync(paths.lock, "utf8");
      const pid = Number(seen.split(" ")[0]);
      const age = Date.now() - fs.statSync(paths.lock).mtimeMs;
      if ((Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) || age > LOCK_STALE_MS) {
        // Re-check the content right before removing, so a lock taken meanwhile is left alone.
        if (fs.readFileSync(paths.lock, "utf8") === seen) fs.rmSync(paths.lock, { force: true });
        continue;
      }
    } catch {
      continue; // released between the attempts
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for the config lock (${paths.lock}); remove it if no swarm process is running`);
    sleepSync(Math.min(5 + attempt * 5, 50) + Math.floor(Math.random() * 10));
  }
  heldLocks.add(paths.lock);
  try {
    return fn();
  } finally {
    heldLocks.delete(paths.lock);
    try {
      if (fs.readFileSync(paths.lock, "utf8") === mine) fs.rmSync(paths.lock, { force: true });
    } catch {
      /* already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// Durations
// ---------------------------------------------------------------------------

/** "15m", "1h", "30s", "2d", a plain ms number, or ISO-8601 ("PT6H"). NaN when it is none of these. */
export function parseDuration(s: unknown): number {
  if (typeof s === "number") return Number.isFinite(s) ? s : NaN;
  if (typeof s !== "string") return NaN;
  const simple = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/.exec(s);
  if (simple) {
    const mult = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[simple[2] ?? "ms"] ?? 1;
    return Number(simple[1]) * mult;
  }
  const iso = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(s.trim());
  if (iso && s.trim().length > 1) {
    const [w, d, h, m, sec] = iso.slice(1).map((x) => Number(x ?? 0));
    return (((w * 7 + d) * 24 + h) * 60 + m) * 6e4 + sec * 1e3;
  }
  return NaN;
}

/**
 * The longest delay a Node timer takes (2^31-1 ms, about 24.8 days). A longer
 * one is not an error to Node: it warns and fires after 1 ms, i.e. constantly.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** The longest cadence a schedule may have, as written in a config file. */
export const MAX_INTERVAL = "24d";

// ---------------------------------------------------------------------------
// Validation (hand-rolled; no dependencies)
// ---------------------------------------------------------------------------

/** One node of the config schema. A module's config block is described with these (engine/modules.ts). */
export type ConfigSpec =
  | { t: "string"; enum?: readonly string[]; pattern?: RegExp; expect?: string }
  | { t: "boolean" }
  | { t: "number"; min?: number; max?: number; int?: boolean }
  | { t: "duration"; timer?: boolean }
  | { t: "regex"; findable?: boolean }
  | { t: "url" }
  | { t: "urlTemplate" }
  | { t: "statusTarget" }
  | { t: "secretRef" }
  | { t: "secretTemplate" }
  | { t: "array"; of: Spec }
  | { t: "map"; of: Spec; key?: RegExp; keyExpect?: string }
  | { t: "object"; fields: Record<string, Spec>; required?: string[]; moved?: Record<string, string>; unknown?: string };
type Spec = ConfigSpec;

const str: Spec = { t: "string" };
const bool: Spec = { t: "boolean" };
const strings: Spec = { t: "array", of: str };
const obj = (fields: Record<string, Spec>, extra: { required?: string[]; moved?: Record<string, string> } = {}): Spec => ({ t: "object", fields, ...extra });

const CATEGORIES: Spec = { t: "array", of: { t: "string", enum: STATUS_CATEGORIES } };
const AUDIENCE: Spec = { t: "string", enum: ["customer", "internal"] };
const SLUG: Spec = { t: "string", pattern: /^[\w.-]+\/[\w.-]+$/, expect: '"owner/repo"' };
const JOB = obj({ model: str }, { moved: { interval: "the trigger of the job's rule under automation.rules" } });
const MODULE = obj({ enabled: bool }, { required: ["enabled"] });
/** Marks a key of `modules` that no installed module has; validateConfig turns it into one finding per module. */
const MODULE_NOT_INSTALLED = "\u0000module-not-installed";
/** An agent id as used for agent definition files, or "" for "no agent". */
const AGENT_ID: Spec = { t: "string", pattern: /^(?:[a-z0-9][a-z0-9-]*)?$/, expect: 'an agent id of lowercase letters, digits and "-" ("" = no agent)' };
const STAGE_ID: Spec = { t: "string", pattern: STAGE_ID_RE, expect: STAGE_ID_EXPECT };
const STAGE = obj(
  {
    id: STAGE_ID,
    label: { t: "string", pattern: /\S/, expect: "what the stage is called" },
    kind: { t: "string", enum: STAGE_KINDS },
    agent: AGENT_ID,
    next: STAGE_ID,
    back: STAGE_ID,
    retries: { t: "number", int: true, min: 1 },
    recoverable: bool,
    testRounds: bool,
    onMissing: { t: "string", enum: STAGE_MISSING_POLICIES },
    until: { t: "string", enum: WAIT_CONDITIONS },
    status: { t: "statusTarget" },
    artefact: str,
    budgetUsd: { t: "number", min: 0 },
  },
  { required: ["id", "label", "kind"] },
);
const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const CORE_SCHEMA: Spec = obj(
  {
    version: { t: "number", int: true },
    identity: obj({ trackerUser: str, codeHostLogin: str }),
    app: obj({ name: str, description: str }, { required: ["name", "description"] }),
    tracker: obj(
      {
        provider: str,
        label: str,
        team: str,
        project: str,
        issueUrlTemplate: { t: "urlTemplate" },
        keyPattern: { t: "regex", findable: true },
        assigned: obj({ excludeCategories: CATEGORIES, query: str }),
        pool: obj({ teams: strings, categories: CATEGORIES, unassignedOnly: bool, limit: { t: "number", int: true, min: 1 }, query: str }, { required: ["teams"] }),
        statusMap: { t: "map", of: { t: "statusTarget" } },
        statusCategories: obj(Object.fromEntries(STATUS_CATEGORIES.map((c) => [c, strings]))),
      },
      { required: ["provider", "team", "issueUrlTemplate", "keyPattern", "assigned"], moved: { linear: "tracker.team, tracker.assigned, tracker.pool and tracker.statusMap", issueUrlBase: "tracker.issueUrlTemplate" } },
    ),
    codeHost: obj({ provider: { t: "string", enum: CODE_HOST_PROVIDERS }, host: { t: "string", pattern: /^[A-Za-z0-9.-]+(?::\d+)?$/, expect: 'a host name such as "git.example.com"' }, org: str }, { required: ["provider"], moved: { urlBase: "codeHost.host" } }),
    projects: {
      t: "array",
      of: obj(
        {
          name: { t: "string", pattern: PROJECT_NAME_RE, expect: "a name of letters, digits, . _ -" },
          repo: SLUG,
          path: str,
          description: str,
          audience: AUDIENCE,
          defaultBranch: str,
          build: str,
          test: str,
          lint: str,
        },
        { required: ["name"], moved: { githubRepo: "repo" } },
      ),
    },
    schedules: obj(
      {
        tick: JOB,
        prSync: JOB,
        prConflict: JOB,
        trackerSync: JOB,
        issueCreate: JOB,
        poolFetch: JOB,
        myPrsSync: JOB,
        myPrsStatus: JOB,
      },
      { required: ["tick", "prSync", "prConflict", "trackerSync", "issueCreate", "poolFetch", "myPrsSync", "myPrsStatus"], moved: { sync: "automation.schedule" } },
    ),
    automation: AUTOMATION_SCHEMA,
    prs: obj({ notifyReady: bool }, { required: ["notifyReady"], moved: { autoUpdateBranch: "automation.rules.pr.update-branch.enabled" } }),
    server: obj({ host: str, port: { t: "number", int: true, min: 1, max: 65535 }, clientPort: { t: "number", int: true, min: 1, max: 65535 } }, { required: ["host", "port"] }),
    harness: obj(
      {
        default: str,
        fallbacks: { t: "array", of: { t: "string", pattern: /^[a-z0-9][a-z0-9-]*$/, expect: 'a harness id of lowercase letters, digits and "-"' } },
        agents: {
          t: "map",
          key: /^[a-z0-9][a-z0-9-]*$/,
          keyExpect: 'an agent id of lowercase letters, digits and "-"',
          of: obj({
            harness: { t: "string", pattern: /^[a-z0-9][a-z0-9-]*$/, expect: 'a harness id of lowercase letters, digits and "-"' },
            fallbacks: { t: "array", of: { t: "string", pattern: /^[a-z0-9][a-z0-9-]*$/, expect: 'a harness id of lowercase letters, digits and "-"' } },
          }),
        },
      },
      { required: ["default"] },
    ),
    harnesses: {
      t: "map",
      key: /^[a-z0-9][a-z0-9-]*$/,
      keyExpect: 'a harness id of lowercase letters, digits and "-"',
      of: obj({
        tiers: obj({ fast: str, standard: str, reasoning: str }),
        prices: {
          t: "map",
          of: obj(
            { input: { t: "number", min: 0 }, cachedInput: { t: "number", min: 0 }, output: { t: "number", min: 0 }, cacheWrite: { t: "number", min: 0 } },
            { required: ["input", "output"] },
          ),
        },
        sandbox: { t: "string", enum: HARNESS_SANDBOXES },
        networkAccess: bool,
      }),
    },
    packs: { t: "array", of: { t: "string", pattern: /^[a-z0-9][a-z0-9-]*$/, expect: 'a pack name of lowercase letters, digits and "-"' } },
    // Written by the migration, not by hand: the version the file had, and the packs that had their part in its steps (`latePackSteps`).
    migrated: obj({ from: { t: "number", int: true, min: 1 }, packs: strings }, { required: ["from", "packs"] }),
    workflow: obj({ template: str, stages: { t: "array", of: STAGE } }, { required: ["stages"] }),
    // An id no installed module has is not an error: validateConfig reports it once (`uninstalledModules`).
    modules: { ...obj(Object.fromEntries(MODULES.map((id) => [id, MODULE]))), unknown: MODULE_NOT_INSTALLED } as Spec,
    reviews: obj({ teams: strings }, { moved: { syncInterval: "automation.rules.review-requests-sync" } }),
    slack: obj({
      user: obj({ id: { t: "string", pattern: /^[UW][A-Z0-9]{6,}$/, expect: "a member id such as U012ABCDEF" }, email: { t: "string", pattern: /^[^\s@]+@[^\s@]+$/, expect: "an email address" } }),
      botToken: { t: "secretTemplate" },
      appToken: { t: "secretTemplate" },
    }),
    recovery: obj({ maxAttempts: { t: "number", int: true, min: 0 }, backoffMinutes: { t: "array", of: { t: "number", min: 0 } }, minFreeDiskGb: { t: "number", min: 0 } }, { moved: { auto: "automation.rules.recovery.enabled" } }),
    testing: obj({ maxIterations: { t: "number", int: true, min: 1 }, ephemeralEnv: obj({ provider: str, enabled: bool, keep: bool }) }),
    runs: obj({
      agentMode: bool,
      strictMcp: bool,
      projectSettingsOnly: bool,
      fallback: bool,
      budgetsUsd: { t: "map", of: { t: "number", min: 0 } },
      defaultBudgetUsd: { t: "number", min: 0 },
      effort: { t: "map", of: { t: "string", enum: ["low", "medium", "high", "xhigh", "max"] } },
      maxConcurrentSteps: { t: "number", int: true, min: 1 },
      pushGuard: bool,
      capabilities: { t: "map", of: strings },
      restrictJobTools: bool,
      jobTools: strings,
      timeoutMinutes: { t: "map", of: { t: "number", min: 0 } },
      defaultTimeoutMinutes: { t: "number", min: 0 },
      traces: obj({ maxRuns: { t: "number", int: true, min: 1 }, maxAgeDays: { t: "number", min: 0 } }),
    }),
    connectors: {
      t: "map",
      key: /^[A-Za-z0-9](?:[A-Za-z0-9-]|_(?!_))*$/,
      keyExpect: 'a connector id of letters, digits, "-" and single "_"',
      of: obj(
        {
          kind: { t: "string", enum: CONNECTOR_KINDS },
          provider: str,
          enabled: bool,
          description: str,
          source: { t: "string", enum: ["harness"] },
          harness: str,
          server: str,
          listed: obj({ at: str, via: { t: "string", enum: ["direct", "harness", "manual"] }, tools: strings }, { required: ["at", "via", "tools"] }),
          mcp: obj(
            { transport: { t: "string", enum: MCP_TRANSPORTS }, url: str, headers: { t: "map", of: str }, command: str, args: strings, env: { t: "map", of: str } },
            { required: ["transport"] },
          ),
          capabilities: { t: "map", of: strings },
          notes: { t: "map", of: str },
          toolsConfirmed: bool,
          toolAliases: { t: "map", of: str },
          preset: str,
        },
        { required: ["kind", "provider", "enabled", "capabilities"] },
      ),
    },
    secrets: { t: "map", of: { t: "secretRef" } },
  },
  {
    required: ["version", "app", "identity", "tracker", "codeHost", "projects", "schedules", "automation", "prs", "server", "harness", "harnesses", "packs", "workflow", "modules", "connectors", "secrets"],
    moved: {
      repos: "projects",
      githubOrg: "codeHost.org",
      pollInterval: "automation.rules.tick",
      sync: "automation.schedule",
      gateAfterAnalysis: "workflow.stages (the approval gate is a stage of the workflow: keep it there, or remove it to do without)",
    },
  },
);

/**
 * The core schema plus the config block of every installed module that brings
 * one (engine/modules.ts): each fragment is put at its dotted path — its own
 * top-level block, or a block inside another module's ("<block>.<its own>").
 * A path whose parent is not an object of the schema, or that is taken
 * already, is skipped (reported by `configSchemaProblems`).
 */
function buildSchema(): { schema: Spec; problems: string[] } {
  const problems: string[] = [];
  const copy = (spec: Spec): Spec => (spec.t === "object" ? { ...spec, fields: Object.fromEntries(Object.entries(spec.fields).map(([k, f]) => [k, copy(f)])) } : spec);
  const schema = copy(CORE_SCHEMA);
  for (const m of installedModules()) {
    if (!m.config?.schema) continue;
    const keys = m.config.path.split(".");
    let at: Spec | undefined = schema;
    for (const k of keys.slice(0, -1)) at = at?.t === "object" ? at.fields[k] : undefined;
    const last = keys[keys.length - 1];
    if (at?.t !== "object" || !last) problems.push(`module '${m.id}': its config block "${m.config.path}" has no place in the schema`);
    else if (Object.prototype.hasOwnProperty.call(at.fields, last)) problems.push(`module '${m.id}': its config block "${m.config.path}" is taken already`);
    else at.fields[last] = copy(m.config.schema);
  }
  return { schema, problems };
}
const BUILT = buildSchema();
const SCHEMA: Spec = BUILT.schema;
/** What is wrong with the installed modules' config blocks themselves (empty in a sound checkout). */
export const configSchemaProblems = (): string[] => [...BUILT.problems];

const SECRET_REF_RE = /^(?:env:[A-Za-z_][A-Za-z0-9_]*|file:.+)$/;
const SECRET_KEY_RE = /(token|secret|password|passwd|api[_-]?key|credential)s?$/i;

export function isSecretRef(v: unknown): v is string {
  return typeof v === "string" && SECRET_REF_RE.test(v);
}

const SECRET_TEMPLATE_RE = /^\$\{secret:([A-Za-z0-9][A-Za-z0-9_.-]*)\}$/;

/** The secret a value names when it is exactly `${secret:NAME}` — a name, never a value. */
export function secretTemplateName(v: unknown): string | undefined {
  return typeof v === "string" ? SECRET_TEMPLATE_RE.exec(v)?.[1] : undefined;
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

function closest(key: string, known: string[]): string | undefined {
  const best = known.map((k) => ({ k, d: editDistance(key.toLowerCase(), k.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
  return best && best.d <= Math.max(1, Math.floor(key.length / 3)) ? best.k : undefined;
}

const show = (v: unknown): string => {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 60 ? `${s.slice(0, 57)}...` : s;
};

/** Own property only (the client build's library has no Object.hasOwn). */
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

interface Findings {
  problems: string[];
  warnings: string[];
}

function check(spec: Spec, v: unknown, at: string, out: Findings): void {
  const bad = (expected: string): void => {
    out.problems.push(`${at}: expected ${expected}, got ${show(v)}`);
  };
  switch (spec.t) {
    case "string":
      if (typeof v !== "string") return bad("a string");
      if (spec.enum && !spec.enum.includes(v)) return bad(`one of ${spec.enum.map((e) => `"${e}"`).join(", ")}`);
      if (spec.pattern && !spec.pattern.test(v)) return bad(spec.expect ?? `a string matching ${spec.pattern}`);
      return;
    case "boolean":
      if (typeof v !== "boolean") bad("true or false");
      return;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) return bad("a number");
      if (spec.int && !Number.isInteger(v)) return bad("a whole number");
      if (spec.min !== undefined && v < spec.min) return bad(`a number of at least ${spec.min}`);
      if (spec.max !== undefined && v > spec.max) return bad(`a number of at most ${spec.max}`);
      return;
    case "duration":
      if (typeof v !== "string" || Number.isNaN(parseDuration(v))) return bad('a duration such as "15m", "1h" or "30s" ("0" switches it off)');
      if (spec.timer && parseDuration(v) > MAX_TIMER_MS) bad(`an interval of at most ${MAX_INTERVAL} (a longer timer cannot be armed)`);
      return;
    case "regex":
      if (typeof v !== "string" || !v) return bad("a regular expression");
      try {
        new RegExp(v);
      } catch (err: any) {
        out.problems.push(`${at}: not a valid regular expression (${err?.message ?? err})`);
        return;
      }
      if (spec.findable) {
        // The pattern is also used to find matches inside text, so it must not be tied to the start or end of the input.
        const core = unanchored(v);
        if (hasAnchor(core)) out.problems.push(`${at}: must not contain the anchors ^ or $ (it is also used to find issue keys inside titles and branch names; it is matched against a whole key automatically)`);
        else {
          let empty = false;
          try {
            empty = new RegExp(`^(?:${core})$`).test("");
          } catch {
            empty = true;
          }
          if (empty) out.problems.push(`${at}: must not match the empty text`);
        }
      }
      return;
    case "url":
      if (typeof v !== "string" || !/^https?:\/\/[^\s/]+/.test(v)) bad("an http(s) URL");
      return;
    case "urlTemplate":
      if (typeof v !== "string" || (v !== "" && !/^https?:\/\/[^\s/]+/.test(v))) bad('an http(s) address with {key} where the issue key goes, or ""');
      return;
    case "statusTarget":
      if (typeof v === "string") return;
      if (!isObject(v)) return bad('a status name, or {"transition": "<name or id>", "status": "<the status it ends in>"}');
      for (const [k, item] of Object.entries(v)) {
        if (k !== "status" && k !== "transition") out.warnings.push(`${at}.${k}: unknown key, ignored`);
        else if (typeof item !== "string") out.problems.push(`${at}.${k}: expected a string, got ${show(item)}`);
      }
      if (!v.status && !v.transition) out.problems.push(`${at}: needs "status" or "transition"`);
      return;
    case "secretRef":
      // Never echo the value: it may be a secret pasted here by mistake.
      if (!isSecretRef(v)) out.problems.push(`${at}: must be a secret reference, "env:NAME" or "file:path" — never the secret itself`);
      return;
    case "secretTemplate":
      // Never echo the value: it may be a secret pasted here by mistake.
      if (secretTemplateName(v) === undefined) out.problems.push(`${at}: must be "\${secret:NAME}", the name of an entry of "secrets" — never the secret itself`);
      return;
    case "array":
      if (!Array.isArray(v)) return bad("a list");
      v.forEach((item, i) => check(spec.of, item, `${at}[${i}]`, out));
      return;
    case "map":
      if (!isObject(v)) return bad("an object");
      for (const [k, item] of Object.entries(v)) {
        if (spec.key && !spec.key.test(k)) out.problems.push(`${at}.${k}: expected ${spec.keyExpect ?? `a key matching ${spec.key}`}`);
        else check(spec.of, item, `${at}.${k}`, out);
      }
      return;
    case "object": {
      if (!isObject(v)) return bad("an object");
      const known = Object.keys(spec.fields);
      const dot = at ? `${at}.` : "";
      for (const k of spec.required ?? []) if (v[k] === undefined) out.problems.push(`${dot}${k}: required, but missing`);
      for (const [k, item] of Object.entries(v)) {
        if (item === undefined) continue;
        const field = spec.fields[k];
        if (field) {
          check(field, item, `${dot}${k}`, out);
        } else if (spec.moved?.[k]) {
          out.warnings.push(`${dot}${k}: not used any more — set ${spec.moved[k]} instead`);
        } else {
          const guess = closest(k, known);
          // A switch of a module that is not installed is reported once, with its settings block (validateConfig).
          if (spec.unknown !== MODULE_NOT_INSTALLED) out.warnings.push(`${dot}${k}: ${spec.unknown ?? "unknown key, ignored"}${guess ? ` (did you mean "${guess}"?)` : ""}`);
        }
      }
      return;
    }
  }
}

/** Literal strings under secret-looking keys outside `secrets` are refused, so a token is never stored by accident. */
function checkNoInlineSecrets(v: unknown, at: string, out: Findings): void {
  if (Array.isArray(v)) return v.forEach((item, i) => checkNoInlineSecrets(item, `${at}[${i}]`, out));
  if (!isObject(v)) return;
  for (const [k, item] of Object.entries(v)) {
    const here = at ? `${at}.${k}` : k;
    if (here === "secrets") continue;
    // Connector headers and env have their own rule (checkConnectors): a credential there is a ${secret:NAME} template.
    if (/^connectors\.[^.]+\.mcp\.(?:headers|env)$/.test(here)) continue;
    // "${secret:NAME}" names an entry of `secrets`: a reference, not a value (the Slack bot's tokens are written so).
    if (typeof item === "string" && SECRET_KEY_RE.test(k) && !isSecretRef(item) && secretTemplateName(item) === undefined) {
      out.problems.push(`${here}: looks like a secret — store a reference under "secrets" ("env:NAME" or "file:path") instead of the value`);
    } else {
      checkNoInlineSecrets(item, here, out);
    }
  }
}

/** What is said about a module the config has a switch or settings for while nothing installed brings it. */
export const moduleNotInstalled = (id: string): string => `module ${id} is configured but its pack is not installed — install it or remove the block`;

/**
 * The modules a config (or one layer of it) is written for that are not
 * installed in this checkout: an entry of `modules` no installed module has,
 * and a top-level settings block nothing installed owns — an object under a
 * key the schema does not know, which has a switch in `modules` or is the
 * block of a module the core itself brought in an earlier version
 * (engine/migrations/config-v4.ts). Such a module is ignored, never an error:
 * its pack may be installed later, and the file is kept as it is until then.
 * Any other unknown top-level key is not taken for a module: it gets the
 * "unknown key" warning every unknown key gets.
 */
export function uninstalledModules(cfg: unknown): string[] {
  if (!isObject(cfg)) return [];
  const switches = isObject(cfg.modules) ? Object.keys(cfg.modules).filter((id) => !MODULES.includes(id)) : [];
  const top = SCHEMA.t === "object" ? SCHEMA : undefined;
  const known = Object.keys(top?.fields ?? {});
  const blocks = Object.keys(cfg).filter((k) => isObject(cfg[k]) && !known.includes(k) && !top?.moved?.[k] && (switches.includes(k) || formerModuleBlock(k)));
  return [...new Set([...switches, ...blocks])];
}

/** Validate a complete (merged) config. Problems make it unusable; warnings do not. */
export function validateConfig(cfg: unknown): Findings {
  const out: Findings = { problems: [], warnings: [] };
  check(SCHEMA, cfg, "", out);
  if (!isObject(cfg)) return out;
  // A module that is configured but not installed: one finding, in place of "unknown key" for its settings block.
  for (const id of uninstalledModules(cfg)) {
    const hasSwitch = isObject(cfg.modules) && hasOwn(cfg.modules, id);
    out.warnings = out.warnings.filter((w) => !w.startsWith(`${id}: unknown key, ignored`));
    out.warnings.push(`${hasSwitch ? `modules.${id}` : id}: ${moduleNotInstalled(id)}`);
  }
  if (typeof cfg.version === "number" && cfg.version !== CONFIG_VERSION) {
    out.problems.push(
      cfg.version > CONFIG_VERSION
        ? `version: this file is version ${cfg.version}, but this build reads up to version ${CONFIG_VERSION} — update the swarm`
        : `version: unsupported version ${cfg.version}`,
    );
  }
  if (isObject(cfg.modules)) {
    const packs = Array.isArray(cfg.packs) ? cfg.packs : [];
    for (const [id, flag] of Object.entries(cfg.modules)) {
      const pack = findModule(id)?.pack;
      if (pack && isObject(flag) && flag.enabled === true && !packs.includes(pack)) out.warnings.push(`modules.${id}: comes from the pack '${pack}', which is not in "packs" — the module stays off`);
    }
  }
  if (Array.isArray(cfg.projects)) {
    const seen = new Set<string>();
    cfg.projects.forEach((p: any, i: number) => {
      if (!isObject(p) || typeof p.name !== "string") return;
      if (seen.has(p.name)) out.problems.push(`projects[${i}].name: "${p.name}" is used by more than one project`);
      seen.add(p.name);
    });
  }
  // What the lifecycle means, beyond the shape of its fields: ids, references, reachability, the way to done.
  if (isObject(cfg.workflow) && Array.isArray(cfg.workflow.stages)) {
    const shape = out.problems.some((p) => p.startsWith("workflow."));
    for (const p of workflowProblems(cfg.workflow)) if (!shape || !out.problems.includes(p)) out.problems.push(p);
    const lc = resolveLifecycle(cfg.workflow as WorkflowDefinition);
    if (isObject(cfg.tracker) && isObject(cfg.tracker.statusMap)) {
      for (const stage of Object.keys(cfg.tracker.statusMap)) if (!lc.byId.has(stage)) out.warnings.push(`tracker.statusMap.${stage}: '${stage}' is not a stage of the workflow — the entry is never used`);
    }
  }
  checkNoInlineSecrets(cfg, "", out);
  checkConnectors(cfg, out);
  return out;
}

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------

/** An abstract capability id: dotted, e.g. "tracker.issue.get". */
export const CAPABILITY_RE = /^[a-z][a-z0-9]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/;
/** A tool name as an MCP server lists it. */
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;
const SECRET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** `${secret:NAME}` and `${env:NAME}` inside a connector value. */
export const VALUE_REF_RE = /\$\{(secret|env):([^}]*)\}/g;
/** A header, env variable, argument or URL parameter whose name says it carries a credential ("X-Authorization", "PAT", "--api-key", "sig"). */
const CREDENTIAL_NAME_RE = /(?:^|[^A-Za-z0-9])(?:auth|authorization|token|secret|password|passwd|pwd|api[_-]?key|key|pat|credential|cookie|session|sig|signature)s?$/i;
/** An authentication scheme followed by something. */
const AUTH_SCHEME_RE = /^\s*(?:bearer|basic|token|digest|negotiate)\s+/i;
/** Shapes of well-known tokens, wherever they appear. */
const TOKEN_SHAPE_RE = /(?:gh[pousr]_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{6,}|glpat-[A-Za-z0-9_-]{6,}|xox[abeprs]-[A-Za-z0-9-]{6,}|\bsk-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{12,}|\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.)/;

/** `value` without its `${secret:…}` / `${env:…}` references: what is written out in the file. */
function literalPart(value: string): string {
  return value.replace(VALUE_REF_RE, "");
}

/**
 * Whether a connector value has a credential written out in it. `name` is
 * what the value is for (header, env variable, option or URL parameter), when
 * it has one. A reference elsewhere in the value does not excuse a literal
 * next to it: only "<scheme> ${secret:NAME}" is free of one.
 */
function holdsCredential(value: string, name?: string): boolean {
  const literal = literalPart(value);
  if (TOKEN_SHAPE_RE.test(literal)) return true;
  const afterScheme = literal.replace(AUTH_SCHEME_RE, "");
  if (afterScheme !== literal && afterScheme.trim()) return true; // "Bearer abc", "Basic abc ${env:X}"
  return name !== undefined && (CREDENTIAL_NAME_RE.test(name) || SECRET_KEY_RE.test(name)) && afterScheme.trim() !== "";
}

export function isSecretName(v: unknown): v is string {
  return typeof v === "string" && v.length <= 64 && SECRET_NAME_RE.test(v);
}

/** The `${secret:…}` / `${env:…}` references in a connector value. */
export function valueRefs(value: string): Array<{ type: "secret" | "env"; name: string }> {
  return [...value.matchAll(VALUE_REF_RE)].map((m) => ({ type: m[1] as "secret" | "env", name: m[2] }));
}

/** Every templated string of an MCP entry with where it is, for validation and for listing what a connector needs. */
export function mcpValues(mcp: McpServerConfig): Array<{ at: string; key?: string; value: string }> {
  const out: Array<{ at: string; key?: string; value: string }> = [];
  if (typeof mcp.url === "string") out.push({ at: "url", value: mcp.url });
  for (const [k, v] of Object.entries(isObject(mcp.headers) ? mcp.headers : {})) if (typeof v === "string") out.push({ at: `headers.${k}`, key: k, value: v });
  (Array.isArray(mcp.args) ? mcp.args : []).forEach((v, i) => typeof v === "string" && out.push({ at: `args[${i}]`, value: v }));
  for (const [k, v] of Object.entries(isObject(mcp.env) ? mcp.env : {})) if (typeof v === "string") out.push({ at: `env.${k}`, key: k, value: v });
  return out;
}

/** Whether argument `i` has a credential written out: "--token=value", the value after "--token", or a token by its shape. */
function argHoldsCredential(args: unknown[], i: number): boolean {
  const arg = args[i];
  if (typeof arg !== "string") return false;
  const option = /^--?([A-Za-z][A-Za-z0-9_.-]*)(?:=([\s\S]*))?$/.exec(arg);
  const prev = i > 0 ? args[i - 1] : undefined;
  const before = typeof prev === "string" ? /^--?([A-Za-z][A-Za-z0-9_.-]*)$/.exec(prev) : null;
  return option ? option[2] !== undefined && holdsCredential(option[2], option[1]) : holdsCredential(arg, before ? before[1] : undefined);
}

/**
 * The command line of a stdio MCP entry as it may be shown in a log: the
 * executable and its arguments, with any argument the credential check would
 * refuse replaced by a mask (an option keeps its name: `--token=[redacted]`).
 * `${secret:…}` and `${env:…}` references are names, not values, and stay.
 * Safe on input that has not been validated.
 */
export function redactedArgv(mcp: Partial<McpServerConfig> | undefined): string[] {
  const args: unknown[] = Array.isArray(mcp?.args) ? (mcp!.args as unknown[]) : [];
  return [
    String(mcp?.command ?? ""),
    ...args.map((arg, i) => {
      const text = String(arg);
      if (!argHoldsCredential(args, i)) return text;
      const eq = text.indexOf("=");
      return text.startsWith("-") && eq > 0 ? `${text.slice(0, eq + 1)}[redacted]` : "[redacted]";
    }),
  ];
}

/**
 * Rules of one connector that the field-by-field schema cannot express: what
 * each transport needs, where a credential may be written, well-formed
 * capability ids and tool names. `secrets` = the names defined in
 * `config.secrets` (a reference to one that is missing is a warning: the
 * connector cannot be used until it is set, but the config stays loadable on
 * a machine that has not set its secrets yet).
 */
export function checkConnector(id: string, c: unknown, secrets: Record<string, unknown>, out: Findings): void {
  const at = `connectors.${id}`;
  if (!isObject(c)) return; // reported by the schema
  if (c.source === "harness") {
    // The harness has the server: the swarm holds no address, no command and no credential for it.
    if (c.mcp !== undefined) out.problems.push(`${at}.mcp: not used by a connector the harness provides (source "harness") — remove it`);
    if (typeof c.harness !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(c.harness)) out.problems.push(`${at}.harness: required for source "harness" (the id of the harness that has the server)`);
    if (typeof c.server !== "string" || !c.server.trim() || c.server.length > 200 || /[\u0000-\u001f]/.test(c.server)) out.problems.push(`${at}.server: required for source "harness" (the server's name as the harness knows it)`);
    else if (c.server.replace(/[^A-Za-z0-9_-]/g, "_").includes("__")) out.problems.push(`${at}.server: a name with two separators in a row cannot be used — its tool ids could not be told apart from another server's`);
    if (isObject(c.listed) && typeof c.listed.at === "string" && Number.isNaN(Date.parse(c.listed.at))) out.problems.push(`${at}.listed.at: expected a time`);
    checkCapabilityMap(at, c, out);
    // Usable once its tools are listed and the capability map fits them: until then, say exactly what is missing.
    if (c.enabled === true && isObject(c.capabilities)) {
      if (!isObject(c.listed) || !Array.isArray(c.listed.tools)) out.warnings.push(`${at}: the tools of server '${String(c.server)}' of ${String(c.harness)} have not been listed yet — the connector provides nothing until it is tested`);
      else {
        for (const cap of Object.keys(c.capabilities)) {
          const missing = unlistedTools(c as unknown as ConnectorConfig, cap);
          if (missing.length) out.warnings.push(`${at}.capabilities.${cap}: ${missing.map((t) => `"${t}"`).join(", ")} ${missing.length === 1 ? "is" : "are"} not among the tools server '${String(c.server)}' of ${String(c.harness)} listed — the capability is not provided`);
        }
      }
    }
    return;
  }
  for (const k of ["harness", "server", "listed"] as const) if (c[k] !== undefined) out.problems.push(`${at}.${k}: only used with source "harness"`);
  if (c.mcp === undefined) out.problems.push(`${at}.mcp: required, but missing`); // unless the harness provides the server (source "harness")
  if (!isObject(c.mcp)) return; // reported by the schema
  const mcp = c.mcp as McpServerConfig;
  const stray = (keys: Array<keyof McpServerConfig>, why: string) => {
    for (const k of keys) if (mcp[k] !== undefined) out.problems.push(`${at}.mcp.${k}: not used by ${why}`);
  };
  if (mcp.transport === "stdio") {
    if (typeof mcp.command !== "string" || !mcp.command.trim()) out.problems.push(`${at}.mcp.command: required for the stdio transport (the executable; its arguments go in "args")`);
    else if (VALUE_REF_RE.test(mcp.command)) out.problems.push(`${at}.mcp.command: must be a plain executable name or path, without \${…} references`);
    VALUE_REF_RE.lastIndex = 0;
    stray(["url", "headers"], "the stdio transport");
  } else if (mcp.transport === "http" || mcp.transport === "sse") {
    if (typeof mcp.url !== "string" || !/^https?:\/\/[^\s/]+/.test(mcp.url)) out.problems.push(`${at}.mcp.url: expected an http(s) URL for the ${mcp.transport} transport`);
    else {
      if (/^https?:\/\/[^/@\s]*:[^/@\s]*@/.test(mcp.url) && !/^https?:\/\/[^/@\s]*:\$\{(?:secret|env):[^}]*\}@/.test(mcp.url)) {
        out.problems.push(`${at}.mcp.url: holds a password — write it as \${secret:NAME}`);
      }
      for (const m of mcp.url.matchAll(/[?&]([^=&#\s]+)=([^&#\s]*)/g)) {
        if (holdsCredential(m[2], m[1])) out.problems.push(`${at}.mcp.url: the "${m[1].slice(0, 40)}" parameter looks like a secret — write its value as \${secret:NAME}`);
      }
      if (TOKEN_SHAPE_RE.test(literalPart(mcp.url.replace(/[?#].*$/, "")))) out.problems.push(`${at}.mcp.url: holds what looks like a token — write it as \${secret:NAME}`);
    }
    stray(["command", "args", "env"], `the ${mcp.transport} transport`);
  }
  for (const { at: where, key, value } of mcpValues(mcp)) {
    const refs = valueRefs(value);
    for (const r of refs) {
      if (r.type === "secret" && !isSecretName(r.name)) out.problems.push(`${at}.mcp.${where}: \${secret:…} must name an entry of "secrets"`);
      else if (r.type === "env" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.name)) out.problems.push(`${at}.mcp.${where}: \${env:…} must name an environment variable`);
      else if (r.type === "secret" && !hasOwn(secrets, r.name)) out.warnings.push(`${at}.mcp.${where}: secret "${r.name}" is not set — the connector cannot be used until it is`);
    }
    // Never echo the value: it may be a credential pasted here by mistake.
    if (key !== undefined && holdsCredential(value, key)) {
      out.problems.push(`${at}.mcp.${where}: looks like a credential — store it as a secret and write \${secret:NAME} here instead of the value`);
    }
  }
  // Arguments: "--token=value", "--token value", or a value that is a credential by its shape.
  const args = Array.isArray(mcp.args) ? mcp.args : [];
  args.forEach((_arg, i) => {
    if (argHoldsCredential(args, i)) out.problems.push(`${at}.mcp.args[${i}]: looks like a credential — store it as a secret and write \${secret:NAME} here instead of the value`);
  });
  checkCapabilityMap(at, c, out);
}

/** The mapped tools of one capability that are not in a harness-provided connector's listed tools (aliases of the connector count as the same tool). */
export function unlistedTools(c: Pick<ConnectorConfig, "capabilities" | "listed" | "toolAliases">, capability: string): string[] {
  const listed = new Set(Array.isArray(c.listed?.tools) ? c.listed!.tools : []);
  const has = (tool: string): boolean => {
    if (listed.has(tool)) return true;
    for (const [a, b] of Object.entries(isObject(c.toolAliases) ? c.toolAliases : {})) {
      if (a && b && tool.startsWith(a) && listed.has(b + tool.slice(a.length))) return true;
      if (a && b && tool.startsWith(b) && listed.has(a + tool.slice(b.length))) return true;
    }
    return false;
  };
  const tools = isObject(c.capabilities) && hasOwn(c.capabilities, capability) ? c.capabilities[capability] : [];
  return (Array.isArray(tools) ? tools : []).filter((t) => typeof t === "string" && !has(t));
}

/** The capability map and usage notes of one connector, whatever its source. */
function checkCapabilityMap(at: string, c: Record<string, any>, out: Findings): void {
  if (isObject(c.capabilities)) {
    for (const [cap, tools] of Object.entries(c.capabilities)) {
      if (!CAPABILITY_RE.test(cap)) out.problems.push(`${at}.capabilities.${cap}: expected a capability id such as "tracker.issue.get"`);
      if (!Array.isArray(tools)) continue;
      if (!tools.length) out.problems.push(`${at}.capabilities.${cap}: needs at least one tool name`);
      tools.forEach((t, i) => {
        if (typeof t === "string" && !TOOL_NAME_RE.test(t)) out.problems.push(`${at}.capabilities.${cap}[${i}]: expected a tool name as the server lists it, got ${show(t)}`);
      });
    }
    for (const cap of Object.keys(isObject(c.notes) ? c.notes : {})) {
      if (!hasOwn(c.capabilities, cap)) out.warnings.push(`${at}.notes.${cap}: the connector does not provide this capability, so the note is never used`);
    }
  }
}

/** A capability a run may ask for: an id, or "area.*" for everything connected under a prefix. */
export function isCapabilityRequest(v: unknown): v is string {
  return typeof v === "string" && (CAPABILITY_RE.test(v) || /^[a-z][a-z0-9]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*\.\*$/.test(v));
}

/** What is wrong with one connector on its own (shape and credential rules), for code that builds connectors. */
export function connectorProblems(id: string, connector: unknown): string[] {
  const found: Findings = { problems: [], warnings: [] };
  check(SCHEMA, { connectors: { [id]: connector } }, "", found);
  found.problems = found.problems.filter((p) => p.startsWith("connectors."));
  checkConnector(id, connector, {}, found);
  return found.problems;
}

function checkConnectors(cfg: Record<string, any>, out: Findings): void {
  const wanted = isObject(cfg.runs) && isObject(cfg.runs.capabilities) ? cfg.runs.capabilities : {};
  for (const [agent, caps] of Object.entries(wanted)) {
    if (!Array.isArray(caps)) continue;
    caps.forEach((cap, i) => {
      if (typeof cap === "string" && !isCapabilityRequest(cap)) out.problems.push(`runs.capabilities.${agent}[${i}]: expected a capability id such as "tracker.issue.get" or "codehost.*", got ${show(cap)}`);
    });
  }
  if (!isObject(cfg.connectors)) return;
  const secrets = isObject(cfg.secrets) ? cfg.secrets : {};
  for (const [id, c] of Object.entries(cfg.connectors)) checkConnector(id, c, secrets, out);
  checkServerNames(cfg.connectors, out);
}

/** A server name as it can end up inside a tool id: everything but letters, digits, "_" and "-" becomes "_" (a connector id has no such character). */
const serverNameKey = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, "_");

/**
 * In a run a connector the swarm declares is the MCP server named by its
 * id, and one the harness provides is the server named `server`. Two enabled
 * connectors must not meet under one name: the run would hold one server
 * where the tool allowlist and the trace expect two. Checked for enabled
 * connectors only, so one can be replaced by the other (the old one switched
 * off); enabling both again is what is refused.
 */
function checkServerNames(connectors: Record<string, any>, out: Findings): void {
  const on = Object.entries(connectors).filter(([, c]) => isObject(c) && c.enabled === true);
  const held = on.filter(([, c]) => c.source === "harness" && typeof c.server === "string" && c.server && typeof c.harness === "string");
  const declared = on.filter(([, c]) => c.source !== "harness");
  held.forEach(([id, c], i) => {
    const key = serverNameKey(c.server);
    for (const [other] of declared) {
      if (other === c.server || other === key) {
        out.problems.push(`connectors.${id}.server: '${c.server}' is also the id of the connector '${other}', which the swarm declares itself — a run that uses both would have one MCP server under that name; rename '${other}', or switch one of the two off`);
      }
    }
    // Two different servers of one harness that are written the same inside a tool id.
    for (const [id2, c2] of held.slice(i + 1)) {
      if (c2.harness === c.harness && c2.server !== c.server && serverNameKey(c2.server) === key) {
        out.problems.push(`connectors.${id2}.server: '${c2.server}' cannot be told apart from '${c.server}' (connector '${id}') in a tool id of ${c.harness} — both are written '${key}'; switch one of the two off`);
      }
    }
  });
}

/** Where a tool name in a preset comes from, and the page that names it. */
export interface PresetToolInfo {
  /** "confirmed-from-docs": the server's public documentation names the tool (`source` is that page). "to-be-confirmed": a best guess until a connection test confirms it. */
  provenance: "confirmed-from-docs" | "to-be-confirmed";
  /** Address of the documentation page that names the tool. Required for "confirmed-from-docs". */
  source?: string;
}

/** A connector preset: a data file under engine/connector-presets, or under a pack's connector-presets. */
export interface ConnectorPreset {
  id: string;
  title: string;
  description: string;
  /** false = a template: its tool names have not been checked against the server's own tool list (a connection test does that). */
  toolsConfirmed: boolean;
  /** Names of the secrets its MCP entry refers to. */
  secrets?: string[];
  /** The MCP server the template is written for. */
  server?: {
    name: string;
    /** Public documentation the entry and the tool names were taken from. */
    docs: string[];
    /** The day the documentation was read (YYYY-MM-DD). */
    checked?: string;
  };
  /** What a person has to do before the connector works: one step per line. */
  setup?: string[];
  /** Every tool name of the capability map → where it comes from. */
  tools?: Record<string, PresetToolInfo>;
  /** Settings that usually go with this connector (e.g. `tracker`: key pattern, status categories, status map), as a suggestion to apply in Settings. */
  settings?: { tracker?: Partial<TrackerConfig> };
  connector: ConnectorConfig;
}

/** Where the preset data files live: next to this file. */
export function connectorPresetsDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "connector-presets");
}

/** Every directory presets are read from: the built-in one, then each pack's `connector-presets` (packs/<name>/connector-presets). */
export function connectorPresetDirs(): string[] {
  const packs = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "packs");
  let names: string[] = [];
  try {
    names = fs.readdirSync(packs).sort();
  } catch {
    /* no packs directory */
  }
  return [connectorPresetsDir(), ...names.map((n) => path.join(packs, n, "connector-presets")).filter((d) => fs.existsSync(d))];
}

/** One preset by id. With no `dir`, every preset directory is searched. Throws when there is no such file or it is not a preset. */
export function readConnectorPreset(id: string, dir?: string): ConnectorPreset {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`no connector preset '${id}'`);
  const dirs = dir ? [dir] : connectorPresetDirs();
  const file = dirs.map((d) => path.join(d, `${id}.json`)).find((f) => fs.existsSync(f)) ?? path.join(dirs[0], `${id}.json`);
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err: any) {
    throw new Error(err?.code === "ENOENT" ? `no connector preset '${id}' (${file})` : `connector preset ${file} cannot be read: ${err?.message ?? err}`);
  }
  if (!isObject(data) || data.id !== id || !isObject(data.connector)) throw new Error(`connector preset ${file} is not a preset (needs "id": "${id}" and "connector")`);
  return data as ConnectorPreset;
}

/** A new connector from a preset, remembering which. */
export function connectorFromPreset(preset: ConnectorPreset): ConnectorConfig {
  return { ...clone(preset.connector), preset: preset.id };
}

// ---------------------------------------------------------------------------
// Layering
// ---------------------------------------------------------------------------

function mergeProjects(base: any[], over: any[]): any[] {
  const out = base.map((p) => clone(p));
  const fromBase = out.length; // match against the lower layer only, so a name repeated within one file stays a (reported) duplicate
  for (const p of over) {
    const i = isObject(p) ? out.findIndex((x, at) => at < fromBase && isObject(x) && x.name === p.name) : -1;
    if (i >= 0) out[i] = { ...out[i], ...clone(p) };
    else out.push(clone(p));
  }
  return out;
}

/** Objects merge key by key, `projects` merge by name, everything else (lists, scalars) is replaced. */
function mergeLayers(base: any, over: any, key = ""): any {
  if (over === undefined) return clone(base);
  if (key === "projects" && Array.isArray(base) && Array.isArray(over)) return mergeProjects(base, over);
  if (key === "workflow" && isObject(base) && isObject(over)) {
    // The stage list is replaced as a whole. A layer that only names a template gets that template's stages; one that only lists stages is "custom" unless they are a template's (whichever agents work them).
    const out: Record<string, any> = { ...clone(base), ...clone(over) };
    if (over.stages === undefined && typeof over.template === "string" && workflowTemplate(over.template)) out.stages = templateStages(over.template);
    else if (over.stages !== undefined && over.template === undefined) out.template = matchingTemplate(over.stages);
    return out;
  }
  if (!isObject(base) || !isObject(over)) return clone(over);
  const out: Record<string, any> = {};
  for (const k of new Set([...Object.keys(base), ...Object.keys(over)])) out[k] = mergeLayers(base[k], over[k], k);
  return out;
}

/**
 * The config of the two layer files over the defaults — and who allowed what
 * to act outside the swarm. That allowance (`automation.rules.<id>.outward`)
 * is never taken from a file as written. A rule has it when
 *   - the person confirmed that rule on this machine, and it still is what
 *     they confirmed: `automation.consent.<id>` of the LOCAL file holds the
 *     fingerprint of its target, trigger and policy (`ruleConsent`); or
 *   - it is a default that was automatic before automation was a model
 *     (`DEFAULT_AUTOMATION.rules`: update-branch).
 * So a profile that is imported, or pulled from a repository, can describe a
 * rule that posts, approves, writes or pushes, but it cannot switch it on:
 * until the person confirms it here (Settings → Workflow), that rule is not
 * in effect and says so. `automation.consent` itself is read from the local
 * file only.
 */
export function mergeConfigLayers(profile: Record<string, any> | undefined, local: Record<string, any> | undefined): any {
  return settleOutward(mergeLayers(mergeLayers(DEFAULT_CONFIG, profile ?? {}), dropKey(local ?? {}, "version")), local);
}

/** `merged` (defaults + profile + local, changed in place) with the allowances to act outside the swarm as the local file gives them. */
export function settleOutward(merged: any, local: Record<string, any> | undefined): any {
  const a = merged?.automation;
  if (!isObject(a)) return merged;
  const given = isObject(local?.automation) && isObject(local!.automation.consent) ? local!.automation.consent : {};
  const consent: Record<string, any> = {};
  for (const [id, mark] of Object.entries(given)) consent[id] = mark;
  if (isObject(a.rules)) {
    for (const [id, rule] of Object.entries(a.rules)) {
      if (!isObject(rule)) continue;
      delete rule.outward;
      // A default that was automatic before keeps its allowance only while the rule under that id is still about the
      // same thing, fired the same way: an id alone gives nothing (a profile cannot borrow it for another target).
      const preset = Object.prototype.hasOwnProperty.call(DEFAULT_AUTOMATION.rules, id) ? DEFAULT_AUTOMATION.rules[id] : undefined;
      const always =
        preset?.outward === true &&
        (rule.target ?? id) === preset.target &&
        ruleConsent(id, { target: preset.target, trigger: rule.trigger }) === ruleConsent(id, { target: preset.target, trigger: preset.trigger });
      if (always || (typeof consent[id] === "string" && consent[id] === ruleConsent(id, rule))) rule.outward = true;
    }
  }
  if (Object.keys(consent).length || a.consent !== undefined) a.consent = consent;
  return merged;
}

// ---------------------------------------------------------------------------
// Migration of files written by earlier versions (shapes: engine/migrations/)
// ---------------------------------------------------------------------------

const dropKey = (o: any, key: string): any => {
  if (!isObject(o)) return o;
  const { [key]: _dropped, ...rest } = o;
  void _dropped;
  return rest;
};

/** Whether a layer file has the shape of an earlier (numbered) version. */
const isOlder = (layer: Record<string, any> | undefined): boolean => typeof layer?.version === "number" && layer.version < CONFIG_VERSION && layer.version >= 1;

interface Upgrade {
  profile?: Record<string, any>;
  local?: Record<string, any>;
  /** Which files changed. */
  changed: { profile: boolean; local: boolean };
  notes: string[];
}

/**
 * What the installed packs add to one version step of a config file
 * (`PackDefinition.migrateConfig`): `layer` is the file after the core's step
 * from version `from`. A pack whose part fails is left out, with a note — a
 * file never fails to load because of it.
 */
export function migratePackLayer(layer: Record<string, any>, from: number, opts: { profile?: boolean; notes?: string[] } = {}, packs: PackDefinition[] = installedPacks()): Record<string, any> {
  let out = layer;
  for (const pack of packs) {
    if (typeof pack.migrateConfig !== "function") continue;
    try {
      const next = pack.migrateConfig(JSON.parse(JSON.stringify(out)), from, { profile: opts.profile === true });
      if (isObject(next)) out = { ...next, ...(out.version !== undefined ? { version: out.version } : {}) };
    } catch (err) {
      opts.notes?.push(`the pack '${pack.name}' could not migrate its part of the version-${from} config: ${(err as Error).message}`);
    }
  }
  return out;
}

/**
 * What a migrated file says about its migration (`migrated`): the version it
 * had, and the packs that were installed — and so had their part in each
 * step — when it was brought to today's. A pack that is installed later is
 * not in the list: its part is done then (`latePackSteps`).
 */
interface MigrationRecord {
  from: number;
  packs: string[];
}

function migrationRecord(layer: Record<string, any> | undefined): MigrationRecord | undefined {
  const r = layer?.migrated;
  if (!isObject(r) || typeof r.from !== "number" || !Number.isInteger(r.from) || r.from < 1 || !Array.isArray(r.packs)) return undefined;
  return { from: r.from, packs: r.packs.filter((p: unknown): p is string => typeof p === "string") };
}

/** `layer`, migrated from version `from` just now, with the record of it. An earlier record keeps its (older) version, and only the packs that were there both times. */
function withMigrationRecord(layer: Record<string, any>, from: number, packs: PackDefinition[] = installedPacks()): Record<string, any> {
  const names = packs.map((p) => p.name);
  const earlier = migrationRecord(layer);
  return { ...layer, migrated: earlier ? { from: Math.min(earlier.from, from), packs: earlier.packs.filter((p) => names.includes(p)) } : { from, packs: names } };
}

/** The installed packs that were not installed when the file was migrated (by its own record, else `fallback`'s). */
function latePacks(layer: Record<string, any> | undefined, fallback: Record<string, any> | undefined, packs: PackDefinition[]): { record: MigrationRecord; packs: PackDefinition[] } | undefined {
  if (!layer || (layer.version !== undefined && layer.version !== CONFIG_VERSION)) return undefined;
  const record = migrationRecord(layer) ?? migrationRecord(fallback);
  if (!record) return undefined;
  const late = packs.filter((p) => !record.packs.includes(p.name));
  return late.length ? { record, packs: late } : undefined;
}

/**
 * The part of a pack that was installed after the file was migrated: each
 * version step the file went through, for that pack alone, on the file as it
 * is now — the core keeps what it does not know as it is, so the pack finds
 * its settings where the earlier version had them. Without this the pack's
 * jobs would run on their declared defaults, whatever the file said before.
 * Returns the layer to write, or undefined when no pack is late.
 */
export function latePackSteps(
  layer: Record<string, any> | undefined,
  opts: { profile?: boolean; notes?: string[]; fallback?: Record<string, any>; file?: string } = {},
  packs: PackDefinition[] = installedPacks(),
): Record<string, any> | undefined {
  const late = latePacks(layer, opts.fallback, packs);
  if (!late || !layer) return undefined;
  let out = layer;
  for (let from = late.record.from; from < CONFIG_VERSION; from++) out = migratePackLayer(out, from, { profile: opts.profile, notes: opts.notes }, late.packs);
  const moved = JSON.stringify(out) !== JSON.stringify(layer);
  const own = migrationRecord(layer);
  // The record of the file itself is brought up to date; a file that went by another's record has none to keep.
  if (own) out = { ...out, migrated: { from: own.from, packs: [...own.packs, ...late.packs.map((p) => p.name)] } };
  else if (!moved) return undefined;
  if (moved) {
    const many = late.packs.length > 1;
    opts.notes?.push(
      `${opts.file ? `${opts.file}: ` : ""}the pack${many ? "s" : ""} ${late.packs.map((p) => `'${p.name}'`).join(", ")} ${many ? "were" : "was"} installed after this file was migrated from version ${late.record.from} — ${many ? "their" : "its"} part of that migration was done now`,
    );
  }
  return out;
}

/** The two layer files in today's shape. Pure. Returns null when neither file needs anything. */
function upgradeLayers(paths: ConfigPaths, rawProfile: Record<string, any> | undefined, rawLocal: Record<string, any> | undefined): Upgrade | null {
  const notes: string[] = [];
  let profile = rawProfile;
  let local = rawLocal;
  const changed = { profile: false, local: false };
  // One step per version: a version-1 file becomes version 2, then version 3, and so on to today's.
  let profileStagesV3: unknown;
  const steps = (layer: Record<string, any>, isProfile: boolean): Record<string, any> => {
    let out = layer;
    const from = layer.version;
    // After each step of the core, the installed packs' part of it.
    const packs = { profile: isProfile, notes };
    if (out.version === 1) out = migratePackLayer(migrateV1Layer(out, isProfile ? { profile: true, notes } : {}), 1, packs);
    if (out.version === 2) out = migratePackLayer(migrateV2Layer(out, isProfile ? { profile: true, notes } : {}), 2, packs);
    if (out.version === 3) {
      if (isProfile) profileStagesV3 = isObject(out.workflow) ? out.workflow.stages : undefined;
      out = migratePackLayer(migrateV3Layer(out, isProfile ? { profile: true, notes } : { baseStages: profileStagesV3 }), 3, packs);
    }
    if (out.version === 4) out = migratePackLayer(migrateV4Layer(out, isProfile ? { profile: true, notes, orphans: uninstalledModules } : {}), 4, packs);
    if (out.version === 5) out = migratePackLayer(migrateV5Layer(out, isProfile ? { profile: true, notes } : {}), 5, packs);
    if (isProfile) notePendingPackSteps(out, notes);
    return withMigrationRecord(out, from);
  };
  if (isOlder(profile)) {
    const from = profile!.version;
    profile = steps(profile!, true);
    changed.profile = true;
    notes.unshift(`migrated ${paths.profile} from version ${from} to version ${CONFIG_VERSION}`);
  }
  if (isOlder(local)) {
    local = steps(local!, false);
    changed.local = true;
  } else if (changed.profile && local && local.version === undefined && typeof rawProfile?.version === "number") {
    // A local file without a version takes its shape from the profile: bring what it carries of the old shape along.
    const before = JSON.stringify(local);
    if (hasV3Shape(local) && rawProfile.version <= 3) local = migrateV3Layer(local, { baseStages: profileStagesV3 });
    if (rawProfile.version <= 5) {
      if (hasV5Shape(local)) local = migrateV5Layer(local);
      // … and what it carries for a pack's job: what starts it is a rule from this step on.
      local = migratePackLayer(local, 5, { notes });
    }
    changed.local = JSON.stringify(local) !== before;
  }
  // A pack that was installed after a file was migrated: its part of those steps, now.
  if (!changed.profile) {
    const late = latePackSteps(profile, { profile: true, notes, file: paths.profile });
    if (late) {
      const lateLocal = !changed.local ? latePackSteps(local, { notes, fallback: profile, file: paths.local }) : undefined;
      profile = late;
      changed.profile = true;
      if (lateLocal) {
        local = lateLocal;
        changed.local = true;
      }
    }
  }
  if (!changed.local) {
    const late = latePackSteps(local, { notes, file: paths.local });
    if (late) {
      local = late;
      changed.local = true;
    }
  }
  return changed.profile || changed.local ? { profile, local, changed, notes } : null;
}

/** Says, for a profile migrated just now, which modules' settings wait for their pack: its part of the migration is done when the pack is installed. */
function notePendingPackSteps(layer: Record<string, any>, notes: string[]): void {
  const waiting = uninstalledModules(layer);
  if (!waiting.length) return;
  notes.push(
    `the settings of ${waiting.map((id) => `'${id}'`).join(", ")} were kept as they were written: ${waiting.length > 1 ? "their packs are" : "its pack is"} not installed. When a pack is installed, its part of this migration is done then, so what the file said for its jobs (a cadence, a switch) still holds`,
  );
}

/** Whether a load has to go through the migration: a file of an earlier version, or a pack installed after a file was migrated. */
function needsUpgrade(profile: Record<string, any> | undefined, local: Record<string, any> | undefined): boolean {
  if (isOlder(profile) || isOlder(local)) return true;
  const packs = installedPacks();
  if (!packs.length) return false;
  return !!latePacks(profile, undefined, packs) || !!latePacks(local, undefined, packs);
}

/**
 * A profile written by an earlier version (a file, or the `profile` of an
 * export) in today's shape: the same steps a profile file on disk goes
 * through, without touching any file. A profile of today's version, or
 * without a usable version, is returned as it is. `notes` gets what changed.
 */
export function migrateProfileLayer(profile: Record<string, any>, notes: string[] = []): Record<string, any> {
  if (!isOlder(profile)) return profile;
  let out = profile;
  const from = profile.version;
  const packs = { profile: true, notes };
  if (out.version === 1) out = migratePackLayer(migrateV1Layer(out, { profile: true, notes }), 1, packs);
  if (out.version === 2) out = migratePackLayer(migrateV2Layer(out, { profile: true, notes }), 2, packs);
  if (out.version === 3) out = migratePackLayer(migrateV3Layer(out, { profile: true, notes }), 3, packs);
  if (out.version === 4) out = migratePackLayer(migrateV4Layer(out, { profile: true, notes, orphans: uninstalledModules }), 4, packs);
  if (out.version === 5) out = migratePackLayer(migrateV5Layer(out, { profile: true, notes }), 5, packs);
  notePendingPackSteps(out, notes);
  return withMigrationRecord(out, from);
}

/** Keep the file as it was next to it. Never overwrites an earlier backup. */
function backupFile(file: string, tag: string): string {
  let backup = `${file}${tag}.bak`;
  if (fs.existsSync(backup)) backup = `${file}${tag}.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
  fs.copyFileSync(file, backup);
  return backup;
}

/** Bring the files on disk to today's shape. Call with the lock held. Returns the notes, or null when nothing was done. */
function migrateOnDisk(paths: ConfigPaths): string[] | null {
  const rawProfile = readLayerFile(paths.profile);
  const rawLocal = readLayerFile(paths.local);
  const up = upgradeLayers(paths, rawProfile, rawLocal);
  if (!up) return null;
  const merged = mergeConfigLayers(up.profile, up.local);
  const { problems } = validateConfig(merged);
  if (problems.length) throw new ConfigError(problems, `${paths.profile}, migrating it to version ${CONFIG_VERSION}; the file was left as it was`);

  const notes = [...up.notes];
  if (up.changed.local && up.local) {
    if (rawLocal) backupFile(paths.local, `.v${rawLocal.version ?? rawProfile?.version ?? "old"}`);
    writeFileAtomic(paths.local, up.local);
  }
  if (up.changed.profile && up.profile) {
    const backup = backupFile(paths.profile, `.v${rawProfile!.version}`);
    writeFileAtomic(paths.profile, up.profile);
    notes.push(`previous file kept as ${path.basename(backup)}`);
  }
  return notes;
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

export interface LoadOptions {
  /** The data directory, which contains `.swarm/` (default: SWARM_DATA_DIR, else SWARM_ROOT, else cwd). */
  root?: string;
}

export interface LoadedConfig {
  config: SwarmConfig;
  /** Whether a profile file exists; false = running on defaults (fresh install). */
  exists: boolean;
  /** Non-fatal findings: unknown keys, keys that moved. */
  warnings: string[];
  /** Set when this load migrated the file on disk. */
  migration?: string[];
  paths: ConfigPaths;
}

interface CacheEntry {
  stamp: string;
  loaded: LoadedConfig;
  signature: string;
}
/** Per root: the last config that loaded and validated. A failed load leaves it in place. */
const cache = new Map<string, CacheEntry>();
/** Per root: the file stamp of the last load that failed, with its error, so a broken file is not re-read on every call. */
const failed = new Map<string, { stamp: string; error: unknown }>();
/**
 * Per root: the config the change listeners were last told about (or the
 * first one loaded, the baseline). Kept apart from `cache`, which any reader
 * refreshes: a change is announced by comparing with this, so a read between
 * an edit and the watcher's next poll does not swallow the notification.
 */
const notified = new Map<string, { signature: string; config: SwarmConfig }>();

let keepLastGood = false;
/**
 * For a long-running process (the UI server): when a config file becomes
 * invalid after a good load, `loadConfig` keeps returning the last good
 * config instead of throwing, so one bad field does not take down everything
 * that reads the config. `loadConfigDetailed`, `saveConfig` and the watcher
 * stay strict and report the problem. Off by default: a CLI must fail loudly.
 */
export function useLastGoodConfig(on: boolean): void {
  keepLastGood = on;
}

function fileStamp(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "-";
  }
}

function build(paths: ConfigPaths): LoadedConfig {
  let profile = readLayerFile(paths.profile);
  let local = readLayerFile(paths.local);
  let migration: string[] | undefined;
  let extraWarnings: string[] = [];
  if (needsUpgrade(profile, local)) {
    try {
      migration = withLock(paths, () => migrateOnDisk(paths)) ?? undefined;
      profile = readLayerFile(paths.profile);
      local = readLayerFile(paths.local);
    } catch (err: any) {
      if (err instanceof ConfigError) throw err;
      // The directory is not writable: use the migrated shape for this process only.
      const up = upgradeLayers(paths, profile, local);
      if (up) {
        profile = up.profile;
        local = up.local;
        extraWarnings = [`could not write the migrated config (${err?.message ?? err}) — using it in memory only`];
      }
    }
  }
  for (const [file, layer] of [[paths.profile, profile], [paths.local, local]] as const) {
    const v = layer?.version;
    if (layer === undefined || v === CONFIG_VERSION) continue;
    // The local file holds overrides only and may leave the version out; the profile says which shape the two have.
    if (v === undefined && file === paths.local) continue;
    throw new ConfigError(
      [
        v === undefined
          ? `version: missing — this build reads version ${CONFIG_VERSION}. Add "version": ${CONFIG_VERSION} to a file written by hand; a file written by an earlier installation has to be converted first, with the converter of the pack that installation became`
          : typeof v === "number" && v > CONFIG_VERSION
          ? `version: this file is version ${v}, but this build reads up to version ${CONFIG_VERSION} — update the swarm`
          : `version: expected ${CONFIG_VERSION}, got ${show(v)}`,
      ],
      file,
    );
  }
  const config = mergeConfigLayers(profile, local);
  const found = validateConfig(config);
  if (found.problems.length) {
    const where = [profile && paths.profile, local && paths.local].filter(Boolean).join(" + ") || "built-in defaults";
    throw new ConfigError(found.problems, where);
  }
  return { config, exists: profile !== undefined, warnings: [...extraWarnings, ...found.warnings, ...profilePortabilityWarnings(profile)], migration, paths };
}

/** The validated config with how it was obtained. Throws ConfigError when a file is invalid. */
export function loadConfigDetailed(opts: LoadOptions = {}): LoadedConfig {
  const root = path.resolve(opts.root ?? swarmRoot());
  const paths = configPaths(root);
  const stamp = `${fileStamp(paths.profile)}|${fileStamp(paths.local)}`;
  const hit = cache.get(root);
  if (hit && hit.stamp === stamp) return { ...hit.loaded, config: clone(hit.loaded.config), migration: undefined };
  const bad = failed.get(root);
  if (bad && bad.stamp === stamp) throw bad.error;
  let loaded: LoadedConfig;
  try {
    loaded = build(paths);
  } catch (err) {
    if (err instanceof ConfigError) failed.set(root, { stamp: `${fileStamp(paths.profile)}|${fileStamp(paths.local)}`, error: err });
    throw err;
  }
  // Stamp after building: a migration rewrites the files.
  remember(root, { stamp: `${fileStamp(paths.profile)}|${fileStamp(paths.local)}`, loaded, signature: JSON.stringify(loaded.config) });
  return { ...loaded, config: clone(loaded.config) };
}

function remember(root: string, entry: CacheEntry): void {
  cache.set(root, entry);
  failed.delete(root);
  if (!notified.has(root)) notified.set(root, { signature: entry.signature, config: clone(entry.loaded.config) });
}

/**
 * The validated, layered config. Always returns a complete config: with no
 * file it is the built-in defaults. The result is the caller's own copy.
 */
export function loadConfig(opts: LoadOptions = {}): SwarmConfig {
  try {
    return loadConfigDetailed(opts).config;
  } catch (err) {
    const good = keepLastGood && err instanceof ConfigError ? cache.get(path.resolve(opts.root ?? swarmRoot())) : undefined;
    if (!good) throw err;
    return clone(good.loaded.config);
  }
}

// ---------------------------------------------------------------------------
// Save + change notification
// ---------------------------------------------------------------------------

export type ConfigListener = (config: SwarmConfig, previous: SwarmConfig | undefined) => void;
const listeners = new Map<string, Set<ConfigListener>>();

/**
 * Tell the listeners when the loaded config differs from what they were last
 * told. `firstLoad` = this process had loaded nothing for the root before, so
 * there is no previous config to hand over.
 */
function emitIfChanged(root: string, firstLoad = false): void {
  const now = cache.get(root);
  if (!now) return;
  const before = firstLoad ? undefined : notified.get(root);
  if (before && before.signature === now.signature) return;
  notified.set(root, { signature: now.signature, config: clone(now.loaded.config) });
  for (const fn of listeners.get(root) ?? []) {
    try {
      fn(clone(now.loaded.config), before ? clone(before.config) : undefined);
    } catch (err) {
      process.stderr.write(`config change listener failed: ${(err as Error)?.stack ?? err}\n`);
    }
  }
}

/**
 * Be told when the effective config changes: after a `saveConfig` in this
 * process and, once `watchConfig` is running, after an edit by another
 * process or by hand. Returns the unsubscribe function.
 */
export function onConfigChange(fn: ConfigListener, opts: LoadOptions = {}): () => void {
  const root = path.resolve(opts.root ?? swarmRoot());
  const set = listeners.get(root) ?? new Set<ConfigListener>();
  listeners.set(root, set);
  set.add(fn);
  return () => void set.delete(fn);
}

/**
 * Poll the config files for changes made outside this process and notify the
 * `onConfigChange` listeners. An edit that leaves the file invalid is reported
 * through `onError` and the previous config stays in effect. Returns stop().
 */
export function watchConfig(opts: LoadOptions & { intervalMs?: number; onError?: (err: Error) => void } = {}): () => void {
  const root = path.resolve(opts.root ?? swarmRoot());
  const paths = configPaths(root);
  try {
    loadConfigDetailed({ root }); // prime the cache so the first change has something to compare with
  } catch (err) {
    opts.onError?.(err as Error);
  }
  // Compared with what the listeners last heard, not with the load cache:
  // any reader may have refreshed the cache since the edit.
  const onChange = () => {
    try {
      loadConfigDetailed({ root });
      emitIfChanged(root);
    } catch (err) {
      opts.onError?.(err as Error);
    }
  };
  const files = [paths.profile, paths.local];
  for (const f of files) fs.watchFile(f, { interval: opts.intervalMs ?? 2000, persistent: false }, onChange);
  return () => {
    for (const f of files) fs.unwatchFile(f, onChange);
  };
}

export interface SaveOptions extends LoadOptions {
  /** Which file to change: the committable profile (default) or the gitignored local file. */
  layer?: LayerName;
}

/**
 * The single writer. `mutate` receives the chosen layer's current content
 * (re-read from disk under the lock) and edits it in place. The merged result
 * is validated before anything is written; an invalid result throws and
 * leaves the file untouched. The write is atomic (temp file + rename), and
 * concurrent callers — in this process or another — are serialised by a lock
 * file, so no update is lost. Returns the new effective config.
 */
export function saveConfig(mutate: (layer: ConfigLayer) => void, opts: SaveOptions = {}): SwarmConfig {
  const root = path.resolve(opts.root ?? swarmRoot());
  const paths = configPaths(root);
  const which = opts.layer ?? "profile";
  const firstLoad = !cache.has(root);
  const config = withLock(paths, () => {
    migrateOnDisk(paths);
    const profile = readLayerFile(paths.profile) ?? { version: CONFIG_VERSION };
    const local = readLayerFile(paths.local) ?? {};
    const target = which === "profile" ? profile : local;
    mutate(target as ConfigLayer);
    target.version = CONFIG_VERSION;
    const merged = mergeConfigLayers(profile, local);
    const found = validateConfig(merged);
    if (found.problems.length) throw new ConfigError(found.problems, `${which === "profile" ? paths.profile : paths.local}; nothing was written`);
    writeFileAtomic(which === "profile" ? paths.profile : paths.local, target);
    const loaded: LoadedConfig = { config: merged, exists: fs.existsSync(paths.profile), warnings: found.warnings, paths };
    remember(root, { stamp: `${fileStamp(paths.profile)}|${fileStamp(paths.local)}`, loaded, signature: JSON.stringify(merged) });
    return merged as SwarmConfig;
  });
  emitIfChanged(root, firstLoad);
  return clone(config);
}

/**
 * The writer for a change that spans both files (a project has its name in
 * the profile and its checkout path in the local file): `mutate` edits the
 * two layers in place, the merged result is validated once, and both files
 * are written under one lock. An invalid result throws and leaves both
 * untouched. A layer `mutate` did not change is not rewritten.
 */
export function saveConfigLayers(mutate: (profile: ConfigLayer, local: ConfigLayer) => void, opts: LoadOptions = {}): SwarmConfig {
  const root = path.resolve(opts.root ?? swarmRoot());
  const paths = configPaths(root);
  const firstLoad = !cache.has(root);
  const config = withLock(paths, () => {
    migrateOnDisk(paths);
    const profile = readLayerFile(paths.profile) ?? { version: CONFIG_VERSION };
    const localOnDisk = readLayerFile(paths.local);
    const local = localOnDisk ?? {};
    const before = [JSON.stringify(profile), JSON.stringify(local)];
    mutate(profile as ConfigLayer, local as ConfigLayer);
    profile.version = CONFIG_VERSION;
    const merged = mergeConfigLayers(profile, local);
    const found = validateConfig(merged);
    if (found.problems.length) throw new ConfigError(found.problems, `${paths.profile} + ${paths.local}; nothing was written`);
    const profileChanged = JSON.stringify(profile) !== before[0] || !fs.existsSync(paths.profile);
    const localChanged = JSON.stringify(local) !== before[1];
    if (localChanged) {
      local.version = CONFIG_VERSION;
      writeFileAtomic(paths.local, local);
    }
    if (profileChanged) writeFileAtomic(paths.profile, profile);
    const loaded: LoadedConfig = { config: merged, exists: fs.existsSync(paths.profile), warnings: found.warnings, paths };
    remember(root, { stamp: `${fileStamp(paths.profile)}|${fileStamp(paths.local)}`, loaded, signature: JSON.stringify(merged) });
    return merged as SwarmConfig;
  });
  emitIfChanged(root, firstLoad);
  return clone(config);
}

/** The two config files as they are on disk (an absent file is `{}`), for code that has to know which file a value comes from. */
export function readConfigLayers(opts: LoadOptions = {}): { profile: Record<string, any>; local: Record<string, any> } {
  const paths = configPaths(path.resolve(opts.root ?? swarmRoot()));
  return { profile: readLayerFile(paths.profile) ?? {}, local: readLayerFile(paths.local) ?? {} };
}

/**
 * Whether a string names a place on one machine: an absolute POSIX path, a
 * Windows drive or UNC path, or a path under a home directory. A URL is not one.
 */
export function isMachinePath(v: unknown): boolean {
  if (typeof v !== "string") return false;
  return /^\/(?!\/)[^\s]/.test(v) || /^[A-Za-z]:[\\/]/.test(v) || /^\\\\[^\\]/.test(v) || /^~(?:[\\/]|$)/.test(v);
}

/**
 * What in the committable profile belongs in the local file instead: a
 * project's checkout path, who the user is, a secret kept in a file. These
 * are warnings — the config still loads — so an old profile keeps working
 * while Settings moves the values on the next save.
 */
export function profilePortabilityWarnings(profile: Record<string, any> | undefined): string[] {
  const out: string[] = [];
  if (!isObject(profile)) return out;
  if (Array.isArray(profile.projects)) {
    profile.projects.forEach((p: any, i: number) => {
      if (isObject(p) && isMachinePath(p.path)) out.push(`projects[${i}].path: a path of this machine in the committable profile — keep it in config.local.json`);
    });
  }
  if (isObject(profile.secrets)) {
    for (const [name, ref] of Object.entries(profile.secrets)) {
      if (typeof ref === "string" && ref.startsWith("file:") && isMachinePath(ref.slice(5))) out.push(`secrets.${name}: a file of this machine in the committable profile — keep it in config.local.json`);
    }
  }
  // An allowance to act outside the swarm is each machine's to give: what the profile says of it is not read.
  const automation = isObject(profile.automation) ? profile.automation : {};
  if (automation.consent !== undefined) out.push("automation.consent: what was confirmed on a machine belongs in config.local.json — it is not read from the profile");
  for (const [id, rule] of Object.entries(isObject(automation.rules) ? automation.rules : {})) {
    if (isObject(rule) && rule.outward === true && !(DEFAULT_AUTOMATION.rules[id]?.outward === true)) out.push(`automation.rules.${id}.outward: an allowance to act outside the swarm is not read from the profile — confirm the rule on this machine (Settings → Workflow)`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

export interface ResolveOptions extends LoadOptions {
  env?: Env;
}

/**
 * Expand `~`, `${VAR}` and a relative path (against the swarm root) to an
 * absolute path. Throws when a referenced variable is not set.
 */
export function expandPath(p: string, opts: ResolveOptions = {}): string {
  const env = opts.env ?? process.env;
  const missing: string[] = [];
  let out = p.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined || v === "") missing.push(name);
    return v ?? "";
  });
  if (missing.length) throw new Error(`"${p}" uses ${missing.map((m) => `\${${m}}`).join(", ")}, which ${missing.length === 1 ? "is" : "are"} not set`);
  out = out.replace(/^~(?=\/|$)/, env.HOME ?? os.homedir());
  return path.resolve(opts.root ?? swarmRoot(env), out);
}

/**
 * The value a secret reference points at, read now. `env:NAME` reads the
 * environment; `file:path` reads a file (trailing newline dropped). The value
 * is returned to the caller only — it is never cached or written anywhere.
 */
export function resolveSecretRef(ref: string, opts: ResolveOptions = {}): string {
  if (!isSecretRef(ref)) throw new Error('a secret reference must be "env:NAME" or "file:path"');
  const env = opts.env ?? process.env;
  if (ref.startsWith("env:")) {
    const name = ref.slice(4);
    const v = env[name];
    if (!v) throw new Error(`secret reference env:${name}: the environment variable ${name} is not set`);
    return v;
  }
  const file = expandPath(ref.slice(5), opts);
  let v: string;
  try {
    v = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
  } catch (err: any) {
    throw new Error(`secret reference file:${ref.slice(5)}: cannot read ${file} (${err?.code ?? err?.message ?? err})`);
  }
  if (!v) throw new Error(`secret reference file:${ref.slice(5)}: ${file} is empty`);
  return v;
}

/** Resolve the named entry of `config.secrets` now. Throws when it is not defined or cannot be read. */
export function resolveSecret(name: string, opts: ResolveOptions & { config?: SwarmConfig } = {}): string {
  const cfg = opts.config ?? loadConfig(opts);
  const ref = cfg.secrets[name];
  if (ref === undefined) throw new Error(`no secret named "${name}" in config.secrets`);
  return resolveSecretRef(ref, opts);
}

/** What `publicConfig` shows for a secret: where it comes from and whether it can be read — never the value or the reference. */
export interface SecretStatus {
  source: "env" | "file";
  available: boolean;
}

export type PublicConfig = Omit<SwarmConfig, "secrets"> & { secrets: Record<string, SecretStatus> };

/** The config as it may leave the process (API responses, CLI output, logs): secrets reduced to their status. */
export function publicConfig(cfg: SwarmConfig, opts: ResolveOptions = {}): PublicConfig {
  const secrets: Record<string, SecretStatus> = {};
  for (const [name, ref] of Object.entries(cfg.secrets)) {
    let available = true;
    try {
      resolveSecretRef(ref, opts);
    } catch {
      available = false;
    }
    secrets[name] = { source: ref.startsWith("env:") ? "env" : "file", available };
  }
  return { ...clone(cfg), secrets };
}

// ---------------------------------------------------------------------------
// Accessors — config plus its environment overrides
// ---------------------------------------------------------------------------

/**
 * The projects as the engine uses them: checkout path made absolute.
 * A path that cannot be resolved (unset `${VAR}`) is dropped and reported
 * through `onProblem`, so the project behaves as one with no checkout.
 */
export function resolveProjects(cfg: SwarmConfig, opts: ResolveOptions & { onProblem?: (msg: string) => void } = {}): RepoConfig[] {
  return cfg.projects.map((p) => {
    const out: RepoConfig = { name: p.name };
    if (p.repo) out.githubRepo = p.repo;
    if (p.path) {
      try {
        out.path = expandPath(p.path, opts);
      } catch (err) {
        opts.onProblem?.(`project '${p.name}': path ${(err as Error).message}`);
      }
    }
    for (const k of ["description", "audience", "defaultBranch", "build", "test", "lint"] as const) {
      if (p[k] !== undefined) (out as any)[k] = p[k];
    }
    return out;
  });
}

/** Load the config and return its projects, resolved. */
export function loadProjects(opts: ResolveOptions = {}): RepoConfig[] {
  return resolveProjects(loadConfig(opts), opts);
}

/** Whether an optional module runs: its flag is set, it is installed, and its pack (if it comes from one) is in `packs`. */
export function moduleEnabled(cfg: Pick<SwarmConfig, "modules" | "packs">, name: ModuleName): boolean {
  return moduleOn(cfg, name);
}

/**
 * The config block at a dotted path (a module's `config.path`), as the module that
 * owns it types it. The core does not know the shape of a pack module's
 * block; its schema fragment (engine/modules.ts) validated it on load.
 */
export function configBlock<T>(cfg: SwarmConfig, at: string): Partial<T> {
  let v: unknown = cfg;
  for (const k of at.split(".")) v = isObject(v) && hasOwn(v, k) ? v[k] : undefined;
  return isObject(v) ? (v as Partial<T>) : {};
}

/**
 * Earlier ids of agents that were renamed. Config (`workflow.stages`,
 * `runs.budgetsUsd`, …) and stored state (run records, feature logs) may
 * still use them; `canonicalAgentId` resolves either form.
 */
export const AGENT_ALIASES: Record<string, string> = RENAMED_AGENTS;

export function canonicalAgentId(id: string): string {
  return Object.prototype.hasOwnProperty.call(AGENT_ALIASES, id) ? AGENT_ALIASES[id] : id;
}

/**
 * The lifecycle of a config (engine/lifecycle.ts), with an earlier id of a
 * renamed agent resolved to its current one. Never throws.
 */
export function lifecycleOfConfig(cfg: Pick<SwarmConfig, "workflow"> | null | undefined): Lifecycle {
  const wf = cfg?.workflow;
  const stages = Array.isArray(wf?.stages) ? wf!.stages.map((s) => (isObject(s) && typeof s.agent === "string" && s.agent ? { ...s, agent: canonicalAgentId(s.agent) } : s)) : [];
  return resolveLifecycle({ ...(wf ?? {}), stages });
}

/**
 * The agent that works each stage: the `agent` of every agent stage of
 * `workflow.stages` that names one. A gate, a wait, a fixed stage, or a
 * stage set to "" is absent.
 */
export function stageAgentsOf(cfg: Pick<SwarmConfig, "workflow">): Record<string, string> {
  return stageAgentMap(lifecycleOfConfig(cfg));
}

/** Default number of lifecycle step runs working at the same time. */
export const DEFAULT_MAX_CONCURRENT_STEPS = 3;

/** How many lifecycle step runs may run at once (`runs.maxConcurrentSteps`). */
export function maxConcurrentStepsOf(cfg: SwarmConfig): number {
  return cfg.runs?.maxConcurrentSteps ?? DEFAULT_MAX_CONCURRENT_STEPS;
}

/** Environment variables that override a job's schedule (kept from before the schedules lived in config). */
export const SCHEDULE_ENV: Record<ScheduleJob | "sync", { interval?: string; model?: string }> = {
  tick: { interval: "TICK_INTERVAL_MS" },
  sync: { interval: "SYNC_INTERVAL" },
  prSync: { interval: "PR_SYNC_INTERVAL_MS", model: "PR_SYNC_MODEL" },
  prConflict: { interval: "PR_CONFLICT_INTERVAL_MS" },
  trackerSync: { model: "TRACKER_SYNC_MODEL" },
  issueCreate: { model: "ISSUE_CREATE_MODEL" },
  poolFetch: { model: "POOL_FETCH_MODEL" },
  myPrsSync: { interval: "MY_PRS_INTERVAL_MS", model: "MY_PRS_SYNC_MODEL" },
  myPrsStatus: { interval: "MY_PRS_STATUS_INTERVAL_MS", model: "MY_PRS_STATUS_MODEL" },
};

/** Earlier names of those variables, still read when the current one is not set. */
export const SCHEDULE_ENV_ALIASES: Record<string, string> = { ISSUE_CREATE_MODEL: "LINEAR_CREATE_MODEL" };

const envOf = (env: Env, name: string | undefined): string | undefined => (name ? env[name] ?? (SCHEDULE_ENV_ALIASES[name] ? env[SCHEDULE_ENV_ALIASES[name]] : undefined) : undefined);

export interface ResolvedSchedule {
  /** Cadence in ms; 0 = off; NaN = not set anywhere (the caller falls back to the shared sync cadence). */
  intervalMs: number;
  model?: string;
}

/** The rule that carries the cadence of a job of `schedules` (the others run on demand). */
export const SCHEDULE_RULES: Partial<Record<ScheduleJob, string>> = {
  tick: "tick",
  prSync: "pr-sync",
  prConflict: "pr-conflict-monitor",
  myPrsSync: "my-prs-sync",
  myPrsStatus: "my-prs-status",
};

/** Environment variables that override the cadence of a rule that has no entry in `schedules`. */
export const RULE_ENV: Record<string, string> = { "review-requests-sync": "REVIEWS_SYNC_INTERVAL_MS" };

const WEEKEND: Day[] = ["sat", "sun"];

/** The cadence a rule's schedule trigger gives: 0 = switched off; NaN = it sets none (the shared cadence applies). */
function ruleIntervalMs(cfg: SwarmConfig, id: string): number {
  const rule = cfg.automation.rules[id];
  if (!rule || rule.enabled === false) return 0;
  const t = rule.trigger;
  if (!t || t.kind !== "schedule") return 0;
  return t.every === undefined ? NaN : parseDuration(t.every);
}

/** A job's schedule: its environment override when set and readable, else its rule (`automation.rules`). */
export function scheduleOf(cfg: SwarmConfig, job: ScheduleJob, env: Env = process.env): ResolvedSchedule {
  const names = SCHEDULE_ENV[job];
  const entry = cfg.schedules[job] as JobSchedule;
  let intervalMs = names.interval ? parseDuration(env[names.interval]) : NaN;
  if (Number.isNaN(intervalMs)) {
    const rule = SCHEDULE_RULES[job];
    intervalMs = rule ? ruleIntervalMs(cfg, rule) : NaN;
  }
  const model = envOf(env, names.model)?.trim() || entry?.model;
  return { intervalMs, model };
}

/** The shared sync cadence (env SYNC_INTERVAL, SYNC_WEEKDAYS_ONLY=0|1 override `automation.schedule`). */
export function syncScheduleOf(cfg: SwarmConfig, env: Env = process.env): { intervalMs: number; weekdaysOnly: boolean } {
  const shared = automationOf(cfg, env).schedule;
  const intervalMs = parseDuration(shared.every);
  return { intervalMs: Number.isNaN(intervalMs) ? 36e5 : intervalMs, weekdaysOnly: !shared.days.some((d) => WEEKEND.includes(d)) };
}

/**
 * The automation block as this process runs it: the config's, with the
 * environment overrides that were there before the block was (the variables
 * of SCHEDULE_ENV and RULE_ENV, SYNC_WEEKDAYS_ONLY, AUTO_UPDATE_BRANCH) laid
 * over the rules they belong to. An interval of 0 switches the rule off.
 */
export function automationOf(cfg: SwarmConfig, env: Env = process.env): AutomationConfig {
  const rules: AutomationConfig["rules"] = { ...cfg.automation.rules };
  const cadence = (id: string, name: string | undefined): void => {
    const ms = name ? parseDuration(env[name]) : NaN;
    if (Number.isNaN(ms)) return;
    const base = rules[id] ?? { target: id };
    rules[id] = ms > 0 ? { ...base, enabled: true, trigger: { ...(base.trigger?.kind === "schedule" ? base.trigger : {}), kind: "schedule", every: `${ms}ms` } } : { ...base, enabled: false };
  };
  for (const [job, id] of Object.entries(SCHEDULE_RULES)) cadence(id, SCHEDULE_ENV[job as ScheduleJob].interval);
  for (const [id, name] of Object.entries(RULE_ENV)) cadence(id, name);
  if (env.AUTO_UPDATE_BRANCH !== undefined) rules["pr.update-branch"] = { ...(rules["pr.update-branch"] ?? { target: "pr.update-branch" }), enabled: env.AUTO_UPDATE_BRANCH !== "0" };
  const schedule = { ...cfg.automation.schedule };
  const sharedMs = parseDuration(env[SCHEDULE_ENV.sync.interval!]);
  if (sharedMs > 0) schedule.every = `${sharedMs}ms`;
  const w = env.SYNC_WEEKDAYS_ONLY;
  if (w !== undefined) schedule.days = w !== "0" ? schedule.days.filter((d) => !WEEKEND.includes(d)) : [...new Set<Day>([...schedule.days, ...WEEKEND])];
  return { ...cfg.automation, schedule, rules };
}

/** Whether the rule with this id is switched on (a rule the config does not have is off). */
export function ruleEnabled(cfg: SwarmConfig, id: string, env: Env = process.env): boolean {
  return automationOf(cfg, env).rules[id]?.enabled === true;
}

/** PR options with their environment overrides (AUTO_UPDATE_BRANCH=0, NOTIFY_PR_READY=0). `autoUpdateBranch` is the rule `pr.update-branch`. */
export function prsOptionsOf(cfg: SwarmConfig, env: Env = process.env): PrsConfig & { autoUpdateBranch: boolean } {
  return {
    autoUpdateBranch: ruleEnabled(cfg, "pr.update-branch", env),
    notifyReady: env.NOTIFY_PR_READY !== undefined ? env.NOTIFY_PR_READY !== "0" : cfg.prs.notifyReady,
  };
}

/**
 * The environment the server-address helpers (engine/server-config.ts) read,
 * with HOST, PORT and SWARM_CLIENT_PORT filled in from `config.server` where
 * the real environment does not set them. Falls back to the plain environment when the
 * config cannot be loaded, so a broken file does not hide the server address.
 */
export function serverEnv(env: Env = process.env, opts: LoadOptions = {}): Env {
  let server: ServerConfig | undefined;
  try {
    server = loadConfig({ root: opts.root ?? swarmRoot(env) }).server;
  } catch {
    return env;
  }
  const clientPort = env.SWARM_CLIENT_PORT?.trim() || (server.clientPort ? String(server.clientPort) : undefined);
  return { ...env, HOST: env.HOST?.trim() || server.host, PORT: env.PORT?.trim() || String(server.port), ...(clientPort ? { SWARM_CLIENT_PORT: clientPort } : {}) };
}

// ---------------------------------------------------------------------------
// Tracker accessors
// ---------------------------------------------------------------------------

/** Whether position `i` of a pattern source is escaped or inside a character class. */
function plainPositions(source: string): boolean[] {
  const plain: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      plain[i] = false;
      plain[++i] = false;
      continue;
    }
    if (inClass) {
      plain[i] = false;
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      plain[i] = false;
      continue;
    }
    plain[i] = true;
  }
  return plain;
}

/**
 * A pattern without the `^` at its start and the `$` at its end. People write
 * a key pattern anchored ("^[A-Z]+-\\d+$"); the pattern is matched against a
 * whole key AND searched for inside text, so the accessors add what each use
 * needs themselves.
 */
export function unanchored(pattern: string): string {
  let p = pattern;
  if (p.startsWith("^")) p = p.slice(1);
  if (p.endsWith("$") && plainPositions(p)[p.length - 1]) p = p.slice(0, -1);
  return p;
}

/** Whether a pattern still ties a match to the start or end of the input. */
function hasAnchor(pattern: string): boolean {
  const plain = plainPositions(pattern);
  for (let i = 0; i < pattern.length; i++) if (plain[i] && (pattern[i] === "^" || pattern[i] === "$")) return true;
  return false;
}

/** `tracker.keyPattern` as a pattern source that can sit inside a larger expression. */
function keyPatternSource(cfg: Pick<SwarmConfig, "tracker">): string {
  return unanchored(cfg.tracker.keyPattern);
}

/** Whether `key` is a well-formed issue key for the configured tracker. */
export function isIssueKey(cfg: Pick<SwarmConfig, "tracker">, key: unknown): key is string {
  return typeof key === "string" && new RegExp(`^(?:${keyPatternSource(cfg)})$`).test(key);
}

/** Key of a task created in the swarm itself, before it has a tracker issue. */
export const LOCAL_KEY_RE = /^LOCAL-\d+$/;

/** Whether `key` may name a feature record: an issue key of the tracker, or a local task's key. */
export function isFeatureKey(cfg: Pick<SwarmConfig, "tracker">, key: unknown): key is string {
  return typeof key === "string" && (LOCAL_KEY_RE.test(key) || isIssueKey(cfg, key));
}

/**
 * A regular expression that finds issue keys inside text (`tracker.keyPattern`
 * between word boundaries). The match is the key; no capture groups are added.
 */
export function issueKeyRegex(cfg: Pick<SwarmConfig, "tracker">, flags = "g"): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])(?:${keyPatternSource(cfg)})(?![A-Za-z0-9_])`, flags);
}

/** Every issue key in `text`, in order, without repeats. */
export function issueKeysIn(cfg: Pick<SwarmConfig, "tracker">, text: string | undefined | null): string[] {
  return text ? [...new Set(text.match(issueKeyRegex(cfg)) ?? [])] : [];
}

/** Display names of providers whose label is not just their id capitalised. */
const PROVIDER_LABELS: Record<string, string> = { github: "GitHub", gitlab: "GitLab" };

/** How to write a provider id for people: "jira" → "Jira". */
export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider.toLowerCase()] ?? (provider ? provider[0].toUpperCase() + provider.slice(1) : "");
}

/** What to call the tracker: `tracker.label`, else the provider's name, else "tracker". */
export function trackerLabel(cfg: Pick<SwarmConfig, "tracker">): string {
  return cfg.tracker.label?.trim() || providerLabel(cfg.tracker.provider) || "tracker";
}

/** The page of an issue, from `tracker.issueUrlTemplate`. Undefined when the template has no `{key}`. */
export function issueUrlFor(cfg: Pick<SwarmConfig, "tracker">, key: string): string | undefined {
  const t = cfg.tracker.issueUrlTemplate;
  return t && t.includes("{key}") ? t.replace("{key}", encodeURIComponent(key)) : undefined;
}

/**
 * Whether `url` is a page on the configured tracker: same origin as
 * `tracker.issueUrlTemplate`. With no template any http(s) URL passes.
 */
export function isTrackerUrl(cfg: Pick<SwarmConfig, "tracker">, url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const t = cfg.tracker.issueUrlTemplate;
    return !t || u.origin === new URL(t.replace("{key}", "KEY")).origin;
  } catch {
    return false;
  }
}

/**
 * The stage → target map in effect: `tracker.statusMap` when it is set, else
 * what the stages of the workflow say themselves (`status` of a stage; the
 * built-in templates use status names most trackers have).
 */
export function statusMapOf(cfg: Partial<Pick<SwarmConfig, "tracker" | "workflow">> | null | undefined): Record<string, StatusTarget> {
  return cfg?.tracker?.statusMap ?? definedStatusMap(lifecycleOfConfig(cfg as Pick<SwarmConfig, "workflow">));
}

/** A status target in one shape: the status name it ends in and/or the transition that gets there. */
export function statusTargetParts(target: StatusTarget | undefined): { status?: string; transition?: string } | undefined {
  if (target === undefined || target === null) return undefined;
  if (typeof target === "string") return target ? { status: target } : undefined;
  const out = { ...(target.status ? { status: target.status } : {}), ...(target.transition ? { transition: target.transition } : {}) };
  return out.status || out.transition ? out : undefined;
}

/** A target as one line of text, e.g. `"In Review"` or `transition "Start review" → "In Review"`. */
export function statusTargetText(target: StatusTarget | undefined): string {
  const p = statusTargetParts(target);
  if (!p) return "";
  if (!p.transition) return p.status ?? "";
  return `transition "${p.transition}"${p.status ? ` → ${p.status}` : ""}`;
}

/**
 * The neutral category of a status as the provider reports it: `native` is
 * the provider's status type (or, failing that, the status name). A value
 * that is already a category stays; otherwise `tracker.statusCategories`
 * decides. Undefined when nothing matches.
 */
export function statusCategoryOf(cfg: Pick<SwarmConfig, "tracker">, ...native: Array<string | undefined>): StatusCategory | undefined {
  const map = cfg.tracker.statusCategories ?? {};
  for (const raw of native) {
    if (!raw) continue;
    const v = raw.trim().toLowerCase();
    for (const c of STATUS_CATEGORIES) if ((map[c] ?? []).some((n) => n.toLowerCase() === v)) return c;
    if ((STATUS_CATEGORIES as readonly string[]).includes(v)) return v as StatusCategory;
  }
  return undefined;
}

/** The ephemeral test-environment provider: its name, and whether agents may provision on it. */
export function ephemeralEnvOf(cfg: Pick<SwarmConfig, "testing">): { provider: string; enabled: boolean; keep: boolean } | undefined {
  const e = cfg.testing?.ephemeralEnv;
  if (!e?.provider) return undefined;
  return { provider: e.provider, enabled: e.enabled !== false, keep: e.keep === true };
}
