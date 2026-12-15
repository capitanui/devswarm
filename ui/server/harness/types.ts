/**
 * Harness adapter contract.
 *
 * A harness is the agent CLI a run is executed with (Claude Code today). The
 * RunRegistry (../runs.ts) owns single-flight, persistence, adoption and
 * recovery; everything that depends on the CLI itself — the command line, the
 * environment, the log format, how a run ended, what it cost, whether its
 * session can be resumed, how to stop it — goes through a HarnessAdapter.
 *
 * Log consumers (activity feed, flows, tool-use counts) read the adapter's
 * normalised RunEvents instead of the CLI's own event schema.
 */
import type { ResolvedMcpServer } from "../../../engine/connectors.ts";

export type { ResolvedMcpServer } from "../../../engine/connectors.ts";
import type { HarnessMcpDiscovery, HarnessMcpEntry } from "./mcp-discovery.ts";

export type { HarnessMcpDiscovery, HarnessMcpEntry, HarnessMcpServer, HarnessServerReach, HarnessServerState } from "./mcp-discovery.ts";

/** What one "list the tools through the harness" invocation found for a server. */
export interface HarnessToolListing {
  /** The output read so far is enough: the invocation can be stopped. */
  done: boolean;
  /** The server's tools, by the names the server gives them. */
  tools: Array<{ name: string; description?: string }>;
  /** Why there are none (the server is not connected in the harness, needs a sign-in, …). */
  error?: string;
}

/**
 * Listing a server's tools through the harness: one minimal invocation of
 * its CLI that is given only that server and whose output names the tools.
 * It is the only way to see the tools of a server whose sign-in the harness
 * holds. It may cost a (short) model call, so it is never started
 * implicitly: only by the user's explicit action in Settings.
 */
export interface HarnessToolLister {
  /** What it costs, for the UI to show before it is started. */
  costNote: string;
  /** false = written from documentation, not confirmed against the CLI. */
  verified: boolean;
  /** The process to start. Throws when the harness no longer has the server. */
  command(ctx: HarnessContext, o: { server: string; env: NodeJS.ProcessEnv }): HarnessCommand;
  /** What the output so far says. Called as output arrives and once more when the process has ended. */
  parse(output: string, server: string): HarnessToolListing;
}

/** Token/cost usage of a finished run (includes subagents it dispatched). */
export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** All tokens processed: input + output + cache read + cache write. */
  totalTokens: number;
  costUsd: number;
  turns?: number;
  durationMs?: number;
  /** Per model (a run that dispatches subagents may use several). */
  byModel: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }>;
  /** Part of it is the engine's estimate, not what the harness reported (a run stopped inside a turn; see `estimateUsage`). */
  estimated?: boolean;
}

/** What a harness can do. The engine degrades or blocks on a missing capability instead of assuming Claude Code. */
export interface HarnessCapabilities {
  /** Can dispatch subagents inside a run (their events carry `parentId`). */
  subagents: boolean;
  /** Agents can message each other (teams). */
  agentTeams: boolean;
  /** An interrupted session can be continued. */
  resume: boolean;
  /** A resume can fork into a new session, leaving the interrupted transcript intact. */
  forkOnResume: boolean;
  /** The caller chooses the session id at launch. */
  callerSessionId: boolean;
  /** Per-run cost cap enforced by the harness. */
  budgetCap: boolean;
  /** Fallback model when the main one is overloaded. */
  fallbackModel: boolean;
  /** Reasoning effort per run. */
  effort: boolean;
  /** Agent definitions with a per-tool allowlist and model. */
  agentDefinitions: boolean;
  /** A run can be limited to an explicit set of MCP servers. */
  strictMcp: boolean;
  /** A run can ignore user-level settings (hooks, plugins). */
  settingsIsolation: boolean;
  /** Pre-tool-use hooks (the push guard). */
  hooks: boolean;
  /** The harness reports cost itself (no pricing table needed). */
  reportsCost: boolean;
  /**
   * A run can be limited to an explicit list of tools, the harness's built-in
   * ones included. Without it the engine restricts a run by other means (see
   * `ToolIsolation`).
   */
  toolAllowlist: boolean;
  /** The tools of each MCP server a run is given can be limited to an explicit list. */
  mcpToolAllowlist: boolean;
}

/** How a capability flag of a harness was established. `unknown` is always a `false` flag. */
export type CapabilityEvidence = "verified-from-help" | "verified-from-docs" | "verified-in-use" | "unknown";

/**
 * How a run's tools are restricted, strongest first:
 *   - `per-tool`: an explicit allowlist of every tool, built-in ones included;
 *   - `connector-tools`: each connector's tools are limited to the ones the
 *     run needs, but the harness's built-in tools cannot be listed — they are
 *     bounded by the sandbox instead;
 *   - `server-set`: the run only gets the connectors (MCP servers) it needs
 *     and may call every tool of each. Weaker: a server that provides more
 *     than the run needs (a gateway) exposes all of it.
 *   - `none`: no restriction is applied.
 */
export type ToolIsolationLevel = "per-tool" | "connector-tools" | "server-set" | "none";

export interface ToolIsolation {
  level: ToolIsolationLevel;
  /** One sentence for the Settings view: what is and is not enforced. */
  note: string;
}

/** The swarm's permission policy for one run as the harness's own settings (sandbox, approvals, permission mode). */
export interface GuardPlan {
  /** Harness flags the policy translates to. */
  args: string[];
  /** What each setting does, for the Settings view. */
  summary: string[];
}

/** Price of one model in USD per million tokens (config `harnesses.<id>.prices`). */
export interface ModelPrice {
  input: number;
  /** Cached input tokens; default: the `input` price. */
  cachedInput?: number;
  output: number;
  /** Tokens written to the cache, when the harness reports them apart; default 0 (already counted as input). */
  cacheWrite?: number;
}

/** The model each tier runs on for a harness. */
export interface HarnessModels {
  /** Tier → model name given to the CLI; undefined = the CLI's own default model. */
  tiers: Record<"fast" | "standard" | "reasoning", string | undefined>;
  /** Tier → reasoning effort, for a harness that separates the tiers by effort when no model is configured. */
  effort?: Record<"fast" | "standard" | "reasoning", string | undefined>;
  /** Price table used to compute cost when the harness does not report it. */
  prices: Record<string, ModelPrice>;
}

interface EventBase {
  /** Tool-call id of the subagent dispatch this event belongs to; null for the run's own events. */
  parentId: string | null;
  /** ISO timestamp, when the harness records one. */
  ts?: string;
}

/**
 * One normalised event of a run log. A log line yields zero or more events, in
 * the order the harness emitted them.
 */
export type RunEvent =
  | (EventBase & { type: "session.started"; model?: string; sessionId?: string })
  /**
   * One model or tool-result turn; precedes the events of its content. For an
   * assistant turn a harness that logs one message as several lines repeats
   * `messageId` on each; `usage` and `stopReason` are what the harness
   * reported for that message so far (the last line of a message wins).
   */
  | (EventBase & {
      type: "turn";
      role: "assistant" | "user";
      model?: string;
      messageId?: string;
      stopReason?: string;
      usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    })
  | (EventBase & { type: "message"; text: string })
  /** Streamed text of the message being written, for a harness that reports it. */
  | (EventBase & { type: "message.delta"; text: string })
  /** A reasoning block of the model. */
  | (EventBase & { type: "thinking"; text: string })
  /** What the run was launched with, when its log records it (model, price used for computed cost). */
  | (EventBase & { type: "run.meta"; model?: string; price?: ModelPrice })
  /** Something the harness noted beside the conversation: a hook, a rate limit, a retry, a refused tool. */
  | (EventBase & { type: "annotation"; kind: "hook" | "rate-limit" | "retry" | "permission-denial" | "compaction" | "note"; text: string; toolCallId?: string })
  | (EventBase & {
      type: "tool.call";
      id: string;
      name: string;
      input: unknown;
      /** Set when the call dispatches a subagent. */
      subagent?: { agent?: string; description?: string; prompt?: string };
    })
  | (EventBase & {
      type: "tool.result";
      toolCallId: string;
      text: string;
      isError: boolean;
      /** The call keeps running in the background; this is not its final result. */
      background: boolean;
      /** Model a dispatched subagent resolved to, when reported. */
      resolvedModel?: string;
    })
  | (EventBase & { type: "subagent.started"; toolCallId: string; taskId?: string; agent: string; description?: string; prompt?: string })
  | (EventBase & {
      type: "subagent.ended";
      toolCallId?: string;
      /** Harness status word, e.g. "completed", "failed", "stopped". */
      status?: string;
      summary?: string;
      usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
    })
  /** Tokens the harness reported for part of a run (a turn); the engine-side budget watchdog adds these up. */
  | (EventBase & { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; model?: string })
  | (EventBase & {
      type: "run.ended";
      isError: boolean;
      /** Final answer or error text. */
      result?: string;
      subtype?: string;
      errors?: unknown[];
      usage?: RunUsage;
      /** Time spent in model calls, when the harness reports it. */
      durationApiMs?: number;
    });

export type RunEventType = RunEvent["type"];

/** A limit the engine stopped a run at (./watchdog.ts). */
export type LimitKind = "budget" | "timeout";

/** How a finished run ended: `done`, `failed` (task error) or `interrupted` (no final result, or a transient error). */
export interface RunEnd {
  status: "done" | "failed" | "interrupted";
  reason?: string;
}

/** Where a run executes. */
export interface HarnessContext {
  /** State dir (.swarm) holding config.json. */
  swarmDir: string;
  /** Repo checkout the run uses as cwd; agent definitions and project MCP config live here. */
  repoDir: string;
}

/** The MCP servers of one run and why: all of it comes from the connectors (config `connectors`). */
export interface McpPlan {
  /** Ids of the connectors whose MCP server the run is given. */
  servers: string[];
  /** For a run without an agent definition: the capabilities it was given … */
  capabilities?: string[];
  /** … and the tools that provide them, in the harness's naming. */
  tools?: string[];
  /** Capabilities asked for that no enabled connector provides. */
  missing: string[];
  /** Servers the agent's tool allowlist names that are not an enabled connector. */
  unconnected: string[];
  /** Of `servers`, the ones the harness itself provides: connector id → the server's name in the harness. */
  harnessServers?: Record<string, string>;
}

/** Launch settings resolved for one run. `args` are the harness flags they translate to. */
export interface LaunchPolicy {
  /**
   * Never holds a secret: an MCP entry that refers to one appears with its
   * `${secret:…}` reference; `buildCommand` fills the values in for the
   * process it starts.
   */
  args: string[];
  /** Set when the run is limited to an explicit set of MCP servers. */
  mcp?: McpPlan;
  /**
   * Set when the run is not started from an agent definition and is limited
   * to these tools (built-in ones and connector tools, in the harness's
   * naming): anything else is refused by the harness.
   */
  toolAllowlist?: string[];
  /** "How to do it here" lines of the run's connectors, appended to its prompt. */
  connectorNotes?: string[];
  /** The agent definition the run was started with, if any. */
  agentDef?: string;
  agentVersion?: string;
  budgetUsd?: number;
  effort?: string;
  fallbackModel?: string;
  /** The model the run uses, when the adapter resolves one (the price table is looked up by it). */
  model?: string;
  /** How the run's tools are restricted, when it is weaker than a per-tool allowlist. */
  isolation?: ToolIsolation;
  /** The permission policy as harness settings, for a harness whose adapter renders one. */
  guard?: GuardPlan;
  /**
   * Set when the harness has no cost cap of its own: the registry stops the
   * run when the cost computed from its reported tokens exceeds `budgetUsd`.
   */
  engineBudget?: boolean;
  /** Wall-clock limit of the run; the registry stops it after this long. */
  timeoutMs?: number;
}

/** Where each launch setting of an agent comes from — for the Agent Settings view. */
export interface PolicyExplanation {
  family: string;
  model: string;
  budget: { value: number; source: string };
  effort: { value: string; source: string };
  fallbackModel: string | null;
  mcpServers: string[];
  /** Capabilities of a run without an agent definition. */
  capabilities?: string[];
  /** Capabilities it asks for that no enabled connector provides. */
  missingCapabilities?: string[];
  /** The only tools a run without an agent definition may call. */
  toolAllowlist?: string[];
  /** Servers its tool allowlist names that are not an enabled connector. */
  unconnectedServers?: string[];
  agentMode: boolean;
  args: string[];
  version: string | null;
  /** How the run's tools are restricted on this harness, when weaker than a per-tool allowlist. */
  isolation?: ToolIsolation;
  /** Sandbox / approval settings the permission policy maps to. */
  guard?: string[];
  /** Who enforces the cost cap: the harness itself, or the engine's watchdog (computed cost). */
  budgetEnforcedBy?: "harness" | "engine";
  /** Wall-clock limit in minutes, when one applies. */
  timeoutMinutes?: number;
  /** What the engine cannot enforce or compute for this agent on this harness. */
  warnings?: string[];
}

export interface CommandSpec {
  prompt: string;
  /** Session id for this run (from `newSessionId()`), when the harness takes one. */
  sessionId?: string;
  /** Continue this session instead of starting a new one. */
  resumeSessionId?: string;
  policy: LaunchPolicy;
  /** Environment the server gives its child processes. */
  baseEnv: NodeJS.ProcessEnv;
}

export interface HarnessCommand {
  command: string;
  /** May hold resolved secrets (or name a file that does): pass it to the process, never log or store it. */
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Files written for this run only; the caller deletes them when the run ends. */
  cleanup?: string[];
  /** Text written to the process's standard input (the prompt, for a CLI that reads it there). Never logged or stored. */
  stdin?: string;
  /** One line the registry writes to the run's log before the process starts (what the adapter needs later to read the log by itself). Holds no secret. */
  logPreamble?: string;
}

/** An agent definition rendered for a harness from its canonical source (engine/agents.ts). */
export interface RenderedAgentFile {
  /** Canonical agent id. */
  id: string;
  /** Where the harness reads it from, relative to the checkout; undefined for a harness that takes the prompt inline. */
  file?: string;
  /** The file's content, or the inline system prompt. */
  content: string;
  /** The tools the agent is limited to, in the harness's naming. */
  tools: string[];
  /** The model its tier maps to on this harness (config `harnesses.<id>.tiers`). */
  model?: string;
  /** Prompt version: content hash of the canonical source. */
  version: string;
  /** Required capabilities no enabled connector provides. */
  missingRequired: string[];
  /** Optional capabilities no enabled connector provides. */
  missingOptional: string[];
  /** What is wrong with the source or the render (unresolved placeholders and the like); empty for a clean render. */
  problems: string[];
  /** The source itself is not a valid definition: the agent is not launched and no file is written for it. */
  invalid?: boolean;
}

export interface HarnessAdapter {
  /** Stable id stored on run records (`RunRecord.harness`). */
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: HarnessCapabilities;

  /** Whether the CLI is installed (looked up on PATH, never executed). */
  detect(env?: NodeJS.ProcessEnv): { available: boolean; path?: string };
  /** Arguments that make the CLI print its version and exit (default `--version`). Used by Settings; it starts no run. */
  readonly versionArgs?: readonly string[];

  /** How each capability flag was established (help output, documentation, use). A flag without an entry is `verified-in-use`. */
  readonly evidence?: Partial<Record<keyof HarnessCapabilities, CapabilityEvidence>>;

  /** The model (and effort) each tier runs on and the price table, from config `harnesses.<id>`. */
  models(cfg: Pick<import("../../../engine/config.ts").SwarmConfig, "harnesses"> | null): HarnessModels;
  /**
   * The swarm's permission policy for a run of `agent` as this harness's own
   * settings. The push guard is not part of it: that is an environment every
   * run gets, whatever the harness (../runs.ts `pushGuardEnv`).
   */
  renderGuard(ctx: HarnessContext, o: { agent: string; toolAllowlist?: string[] }): GuardPlan;

  /** A session id to launch with, or undefined when the harness assigns its own. */
  newSessionId(): string | undefined;
  /** The session id the harness assigned, read from the run's log (for a harness that does not take one at launch). */
  sessionIdOf?(logFile: string): string | undefined;
  /**
   * Whether `agent` has a definition this harness can run it with (its tool
   * allowlist and prompt). A lifecycle stage is only dispatched to an agent
   * that has one: without it the run would have no allowlist.
   */
  hasAgentDefinition(ctx: HarnessContext, agent: string): boolean;
  /**
   * The agent's canonical definition rendered for this harness with the
   * current config (tools, model, prompt, the "Tools in this environment"
   * section), or null when the agent has no canonical source. Pure: nothing
   * is written.
   */
  renderAgent(ctx: HarnessContext, agent: string): RenderedAgentFile | null;
  /** Launch settings for a run of `agent` (already resolved to a canonical agent id). */
  /** `budgetUsd`: the cost cap the workflow gives the stage this run works (`workflow.stages[].budgetUsd`); it goes before the per-agent caps. */
  launchPolicy(ctx: HarnessContext, o: { agent: string; model?: string; capabilities?: string[]; budgetUsd?: number; /** The environment the run will be started with (default: this process's): where the harness's own configuration is looked up. */ env?: NodeJS.ProcessEnv }): LaunchPolicy;
  explainPolicy(ctx: HarnessContext, agent: string, model?: string): PolicyExplanation;
  /**
   * The exact process to spawn for a run. This is where connector secrets are
   * resolved; throws when one cannot be read.
   */
  buildCommand(ctx: HarnessContext, spec: CommandSpec): HarnessCommand;

  /** The id this harness knows a connector's tool by. */
  toolId(server: string, tool: string): string;
  /** The server name and tool name of a tool id, or null for a built-in tool. The server is a connector id, or — for a connector the harness provides — the harness's own name of the server as `serverKey` writes it. */
  parseToolId(id: string): { server: string; tool: string } | null;
  /** How this harness writes a server's name inside a tool id, when it changes it (default: as it is). */
  serverKey?(server: string): string;
  /** The harness's MCP configuration for these servers, as text. Values are written as given: resolved or not is the caller's choice. */
  renderMcpConfig(servers: ResolvedMcpServer[]): string;

  /**
   * The MCP servers this harness itself has configured, for a connector that
   * uses one of them (config `connectors.<id>.source: "harness"`). Model-free:
   * the harness's configuration files, and with `probe` its own listing
   * subcommand (which connects to every server to report its state). The
   * result holds no credential. A harness without it gets the "type the
   * server name" path in Settings.
   */
  discoverMcpServers?(ctx: HarnessContext, o: { env: NodeJS.ProcessEnv; probe?: boolean }): Promise<HarnessMcpDiscovery>;
  /**
   * One of those servers as the harness configured it, credentials included,
   * or null when its configuration has no such server. For the direct tool
   * listing and the launch only: never stored, returned or logged.
   */
  harnessMcpEntry?(ctx: HarnessContext, server: string, env: NodeJS.ProcessEnv): HarnessMcpEntry | null;
  /** Listing a server's tools through the harness itself, for a harness that can. */
  readonly toolLister?: HarnessToolLister;

  /**
   * How the harness reports tokens: `turn` = once per turn of the
   * conversation (a `usage` event closes everything since the last one);
   * default = per model message, on the assistant `turn` events.
   */
  readonly usageScope?: "message" | "turn";

  /** Normalised events of one log line (empty for noise and unknown lines). */
  parseLine(line: string): RunEvent[];
  /** Normalised events of a whole log; `only` keeps just those types (and lets the adapter skip lines cheaply). */
  parseLog(raw: string, opts?: { only?: RunEventType[] }): RunEvent[];
  classifyEnd(logFile: string): RunEnd;
  readUsage(logFile: string): RunUsage | undefined;
  /**
   * For a harness that reports usage only at the end of a turn: what a run
   * that is still going has used so far, the open turn estimated from its
   * log (`estimated` is set when any of it is). The budget watchdog reads
   * this when the adapter has it; a finished run is always read with
   * `readUsage`.
   */
  estimateUsage?(logFile: string): RunUsage | undefined;
  /** Final answer text of a finished run, if it reported one. */
  finalResult(logFile: string): string | undefined;

  /** Whether the harness still has what it needs to resume this session. */
  canResume(ctx: HarnessContext, sessionId: string): boolean;
  /** Ask a running run to stop. */
  cancel(pid: number): { ok: boolean; error?: string };
}
