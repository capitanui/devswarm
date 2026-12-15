/**
 * OpenAI Codex CLI adapter — headless `codex exec --json` runs.
 *
 * ---------------------------------------------------------------------------
 * SPIKE (2026-12-13). No run was started and the CLI was not installed on the
 * machine the spike was done on, so NOTHING below is "verified-from-help":
 * every statement comes from the public documentation or from the event
 * schema in the public source repository, read on that date. A flag marked
 * `unknown` is `false` in `capabilities`. Re-check with `codex exec --help`
 * on a machine that has the CLI before relying on a flag in production.
 *
 * Sources (developers.openai.com/codex/… answered with a permanent redirect
 * to learn.chatgpt.com/docs/…; the pages were read at the redirect target):
 *   [NI]  https://developers.openai.com/codex/noninteractive    → https://learn.chatgpt.com/docs/non-interactive-mode
 *   [REF] https://developers.openai.com/codex/cli/reference     → https://learn.chatgpt.com/docs/developer-commands?surface=cli
 *   [MCP] https://developers.openai.com/codex/mcp               → https://learn.chatgpt.com/docs/extend/mcp?surface=cli
 *   [CFG] https://developers.openai.com/codex/config-reference  → https://learn.chatgpt.com/docs/config-file/config-reference
 *   [ADV] https://learn.chatgpt.com/docs/config-file/config-advanced   (-c overrides, CODEX_HOME, project config)
 *   [SRC] the CLI's public source repository (openai/codex, main branch), the JSON event schema:
 *         https://raw.githubusercontent.com/openai/codex/main/codex-rs/exec/src/exec_events.rs
 *         https://raw.githubusercontent.com/openai/codex/main/sdk/typescript/src/events.ts
 *         https://raw.githubusercontent.com/openai/codex/main/sdk/typescript/src/items.ts
 *         and where each flag is accepted:
 *         https://raw.githubusercontent.com/openai/codex/main/codex-rs/exec/src/cli.rs
 *         https://raw.githubusercontent.com/openai/codex/main/codex-rs/utils/cli/src/shared_options.rs
 *         https://raw.githubusercontent.com/openai/codex/main/codex-rs/utils/cli/src/config_override.rs
 *
 * | What                         | Finding                                                                                   | Status                 |
 * |------------------------------|-------------------------------------------------------------------------------------------|------------------------|
 * | Non-interactive command      | `codex exec [flags] PROMPT`; PROMPT `-` reads the prompt from stdin                       | verified-from-docs [NI][REF] |
 * | JSON event output            | `--json`: one JSON object per line on stdout. Events `thread.started{thread_id}`,         | verified-from-docs [NI] + [SRC] |
 * |                              | `turn.started`, `turn.completed{usage}`, `turn.failed{error{message}}`,                   |                        |
 * |                              | `item.started|updated|completed{item}`, `error{message}`. Items (id + type, flat):        |                        |
 * |                              | agent_message{text}, reasoning{text}, command_execution{command,aggregated_output,        |                        |
 * |                              | exit_code,status}, file_change{changes[{path,kind}],status}, mcp_tool_call{server,tool,   |                        |
 * |                              | arguments,result{content},error{message},status}, collab_tool_call, web_search{query},    |                        |
 * |                              | todo_list{items}, error{message}, tool_call{tool}, function_call_output{name},            |                        |
 * |                              | hook_prompt (no fields), sub_agent_activity{kind}                                         |                        |
 * | How tool_call and            | not stated: whether the two are a pair, and which tools are reported this way instead of  | unknown: tool_call is read as a |
 * | function_call_output relate  | as command_execution / mcp_tool_call                                                      | call, the other is not counted |
 * | Model                        | `--model/-m <name>`                                                                       | verified-from-docs [REF] |
 * | Reasoning effort             | config `model_reasoning_effort` (low, medium, high, …), per run with `-c`                 | verified-from-docs [CFG][ADV] |
 * | Sandbox                      | `--sandbox read-only|workspace-write|danger-full-access`; exec defaults to read-only;     | verified-from-docs [NI][REF][CFG] |
 * |                              | `sandbox_workspace_write.writable_roots` / `.network_access`                              |                        |
 * | Approval policy              | config `approval_policy = on-request|never` (the `--ask-for-approval` flag is listed for  | verified-from-docs [CFG][REF] |
 * |                              | the base command only, so it is set with `-c`)                                            |                        |
 * | MCP servers                  | config `[mcp_servers.<id>]`: stdio `command,args,env,env_vars,cwd`; HTTP `url,            | verified-from-docs [MCP][CFG] |
 * |                              | bearer_token_env_var,http_headers,env_http_headers`; `enabled`, `required`                |                        |
 * | Per-run MCP set              | `-c mcp_servers.<id>.<key>=<toml>` adds servers for one run [ADV]; `--ignore-user-config`  | each part verified-from-docs; |
 * |                              | skips `$CODEX_HOME/config.toml`, where the user's own servers are [REF]. Together: the    | that the run has ONLY the given |
 * |                              | run has the given servers and not the user's. A trusted project's `.codex/config.toml`    | servers is unknown → strictMcp |
 * |                              | can still add servers [NI] (whether a project still counts as trusted when the user's     | is false               |
 * |                              | config, where trust is recorded, is ignored is not stated).                               |                        |
 * | Environment of the commands  | `shell_environment_policy.*`: `inherit`, `exclude` (patterns; called legacy next to the   | verified-from-docs [CFG]; that |
 * | the model runs               | newer `filters`), `ignore_default_excludes` (default true: variables containing KEY,      | it does not also strip an MCP |
 * |                              | SECRET or TOKEN are KEPT). So a command sees the CLI's whole environment unless told      | server's `env_vars` is unknown |
 * |                              | otherwise.                                                                                |                        |
 * | Per-tool allowlist (MCP)     | `mcp_servers.<id>.enabled_tools = [...]` (allow list per server)                          | verified-from-docs [MCP] |
 * | Per-tool allowlist (built-in)| none found: shell and file tools are bounded by the sandbox, not by a list                | unknown → false        |
 * | Session resume               | `codex exec resume <SESSION_ID> [PROMPT]`; the id is `thread_id` of `thread.started`.     | verified-from-docs [NI][REF] |
 * |                              | A resumed run continues the same session (no fork).                                       |                        |
 * | Flags of a resume            | [REF] lists only `--all`, `--image`, `--last` for `exec resume`. In the source [SRC],     | read from source [SRC], not |
 * |                              | `--json`, `--model`, `--skip-git-repo-check` and `--ignore-user-config` are declared      | from the reference, and not |
 * |                              | `global = true` (valid on either side of `resume`); `--sandbox` is an option of `exec`    | run: a version that differs |
 * |                              | itself whose value a subcommand inherits (`inherit_exec_root_options`); `-c` is accepted  | fails at start, visibly (see |
 * |                              | by every command level. So this adapter gives all of them BEFORE `resume`.                | classifyEnd)           |
 * | Caller-chosen session id     | none found                                                                                | unknown → false        |
 * | Where sessions are stored    | not in the pages read                                                                     | unknown (see canResume) |
 * | Working directory            | `--cd/-C <path>`; exec requires a Git repository unless `--skip-git-repo-check`           | verified-from-docs [REF] |
 * | Instructions / system prompt | `AGENTS.md` of the project is read by itself; config `developer_instructions` adds        | verified-from-docs [CFG][ADV] |
 * |                              | developer text; `model_instructions_file` replaces the built-in instructions. There is no |                        |
 * |                              | flag naming an agent definition for `exec`. This adapter puts the agent's instructions    |                        |
 * |                              | at the top of the prompt it writes to stdin.                                              |                        |
 * | Hooks                        | config `[hooks]` / hooks.json with `PreToolUse` and others (`features.hooks`) exist       | not used and not tried by this |
 * |                              | [CFG]; whether one can carry the push guard was not established                           | adapter: unknown → false |
 * | Sub-agents                   | `features.multi_agent` (spawn_agent …) exists and is on by default [CFG]; how a spawned   | unknown for this adapter → false |
 * |                              | agent's usage and events appear in `exec --json`, and how to give it a swarm agent's      |                        |
 * |                              | definition, were not established. The adapter switches the feature off.                   |                        |
 * | Usage / tokens               | `turn.completed.usage{input_tokens,cached_input_tokens,cache_write_input_tokens,          | verified-from-docs [NI] + [SRC] |
 * |                              | output_tokens,reasoning_output_tokens}`                                                   |                        |
 * | Cost                         | not reported                                                                              | verified-from-docs (absent) → false |
 * | Cost cap per run             | none found                                                                                | unknown → false        |
 * | Fallback model               | none found                                                                                | unknown → false        |
 * | User settings isolation      | `--ignore-user-config` (auth still comes from CODEX_HOME)                                 | verified-from-docs [REF] |
 * | Whether `usage` of a resumed | not stated (per turn or cumulative for the session)                                       | unknown: read as per turn |
 * | run is cumulative            |                                                                                           |                        |
 * | Whether cached tokens are    | not stated; the documented sample (input 24763, cached 24448) reads as "cached is part    | unknown: read as part of input |
 * | part of `input_tokens`       | of input"                                                                                 |                        |
 * | How the model sees MCP tool  | not in the pages read                                                                     | unknown: prompts say "tool X of server Y" |
 * | names                        |                                                                                           |                        |
 * ---------------------------------------------------------------------------
 *
 * What the adapter does with it:
 *
 *   - Command: `codex exec --json --skip-git-repo-check [--ignore-user-config]
 *     [--model M] --sandbox S -c approval_policy="never" … -` with the prompt
 *     on stdin. A resume is `codex exec <flags> resume <session id> -`.
 *   - Agent: there are no agent files. The canonical definition is rendered
 *     to one text (engine/agents.ts `renderInlinePrompt`) and written before
 *     the task on stdin. Connector tools are named `<connector>/<tool>`.
 *   - MCP: one `-c mcp_servers.<connector>.<key>=<toml>` per setting. Header
 *     values and a stdio server's environment — where credentials are — are
 *     never put on the command line, whatever the server's own environment
 *     holds: each value goes into a variable of the CLI process named
 *     `SWARM_MCP_…` (unique per server and header/variable) and the entry
 *     names that variable. For a header that is `env_http_headers`. A stdio
 *     server is started through ./mcp-env.mjs, which is given the pairs
 *     `NAME=SWARM_MCP_…`, sets each NAME from its variable and then runs the
 *     server's own command; the entry forwards the variables with `env_vars`.
 *     So a name the server's environment already has (PATH, a token of the
 *     user's) is neither overwritten for the CLI nor a reason to write a
 *     value inline. A secret inside a URL or an argument has no such
 *     indirection and stays on the command line; keep credentials in headers
 *     or env. Each server's tools are limited with `enabled_tools` to the
 *     ones the run's capabilities resolve to.
 *   - A connector Codex itself provides (config `source: "harness"`): its
 *     entry in the user's config.toml stays in effect, so such a run is not
 *     given `--ignore-user-config`; the server gets `enabled_tools` like any
 *     other and every other server of that file gets
 *     `mcp_servers.<name>.enabled=false` — the servers of the configuration
 *     the run's own environment points at (`CODEX_HOME`), worked out again
 *     when the command is built. The user's other settings apply to that
 *     run. A declared connector whose id is the name of a server in that
 *     configuration would be merged into it by `-c`: such a run is refused.
 *     From the documentation ([MCP]: `enabled`), not confirmed against a CLI.
 *   - Those variables are in the CLI's environment, which the commands the
 *     model runs would inherit (see the table). The run is therefore given
 *     `shell_environment_policy.exclude=["SWARM_MCP_*"]`. From the
 *     documentation only: not confirmed against a CLI. With the sandbox off
 *     a command can still read another process's environment.
 *   - Guard: the permission policy becomes a sandbox mode (by the agent's
 *     abilities, or config `harnesses.codex.sandbox`) plus
 *     `approval_policy="never"`: nobody is there to approve, so what the
 *     sandbox does not allow fails instead of waiting. The push guard is
 *     environment and applies as to any harness.
 *   - Cost, budget, time: tokens come from `turn.completed`; cost is computed
 *     from config `harnesses.codex.prices`. The CLI has no cost cap, so the
 *     registry's watchdog stops a run whose computed cost passes its budget
 *     and one that runs longer than its wall-clock limit (../watchdog.ts).
 *     Usage arrives when a turn completes — an exec run is usually one turn —
 *     so inside a turn the watchdog works on an ESTIMATE (`estimateUsage`):
 *     about four characters per token over what the log shows of the open
 *     turn, with the context read again after every tool call. It leaves out
 *     what the log does not show (the CLI's own instructions, tool schemas,
 *     reasoning that is not printed), so it is a floor, and a run stopped on
 *     it says "estimated". The exact figures replace it when the turn ends.
 *   - Log: the registry writes one line of its own first
 *     (`{"type":"swarm.run",…}`: model and the price table at launch), so the
 *     log alone is enough to compute the run's cost later.
 */
import { effectiveAbilities, findAgent, loadPacks, renderInlinePrompt, type Ability, type AgentDefinition } from "../../../engine/agents.ts";
import { DEFAULT_APP_NAME, DEFAULT_CONFIG, MODEL_TIERS, loadConfig, resolveProjects, type HarnessSandbox, type ModelTier, type SwarmConfig } from "../../../engine/config.ts";
import {
  connectorServerName,
  connectorsForHarness,
  isHarnessProvided,
  neutralToolId,
  resolveCapabilities,
  resolveMcpServer,
  unresolvedMcpServer,
  usageNotes,
  usageNotesBlock,
  type ResolvedCapabilities,
  type ResolvedMcpServer,
} from "../../../engine/connectors.ts";
import { agentCapabilities } from "../job-capabilities.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BUDGET_BY_TIER, EFFORT, byAgent, resolveBudget, runTimeoutMs } from "./budgets.ts";
import { codexConfigFile, codexDiscovery, codexMcpEntriesOf, homeRelative, type HarnessMcpDiscovery, type HarnessMcpEntry } from "./mcp-discovery.ts";
import { NO_TOKENS, addTokens, costOf, priceFor, type TokenCounts } from "./cost.ts";
import type {
  CapabilityEvidence,
  CommandSpec,
  GuardPlan,
  HarnessAdapter,
  HarnessCapabilities,
  HarnessCommand,
  HarnessContext,
  HarnessModels,
  LaunchPolicy,
  McpPlan,
  ModelPrice,
  PolicyExplanation,
  RenderedAgentFile,
  RunEnd,
  RunEvent,
  RunEventType,
  RunUsage,
  ToolIsolation,
} from "./types.ts";
import { TRANSIENT_RE, findOnPath, terminateProcessGroup } from "./util.ts";

export const CODEX = "codex";

/** Reasoning effort per tier, used when no model is configured for the tier: the tiers then differ by effort on the CLI's default model. */
const TIER_EFFORT: Record<ModelTier, string> = { fast: "low", standard: "medium", reasoning: "high" };

/** What the run's own first log line is tagged with (written by the registry, see `HarnessCommand.logPreamble`). */
const PREAMBLE_TYPE = "swarm.run";

const HARNESS_NOTE =
  "In this harness a tool id `<connector>/<tool>` is the tool `<tool>` of the MCP server `<connector>`; the harness may show it under a longer name that contains both.";

const capabilities: HarnessCapabilities = {
  subagents: false,
  agentTeams: false,
  resume: true,
  forkOnResume: false,
  callerSessionId: false,
  budgetCap: false,
  fallbackModel: false,
  effort: true,
  agentDefinitions: false,
  strictMcp: false,
  settingsIsolation: true,
  hooks: false,
  reportsCost: false,
  toolAllowlist: false,
  mcpToolAllowlist: true,
};

const evidence: Record<keyof HarnessCapabilities, CapabilityEvidence> = {
  subagents: "unknown",
  agentTeams: "unknown",
  resume: "verified-from-docs",
  forkOnResume: "unknown",
  callerSessionId: "unknown",
  budgetCap: "unknown",
  fallbackModel: "unknown",
  effort: "verified-from-docs",
  agentDefinitions: "unknown",
  strictMcp: "unknown",
  settingsIsolation: "verified-from-docs",
  hooks: "unknown",
  reportsCost: "unknown",
  toolAllowlist: "unknown",
  mcpToolAllowlist: "verified-from-docs",
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function readConfig(swarmDir: string): SwarmConfig | null {
  try {
    return loadConfig({ root: path.dirname(swarmDir) });
  } catch {
    return null;
  }
}

function ownSettings(cfg: Pick<SwarmConfig, "harnesses"> | null) {
  return cfg?.harnesses && Object.hasOwn(cfg.harnesses, CODEX) ? cfg.harnesses[CODEX] : undefined;
}

function models(cfg: Pick<SwarmConfig, "harnesses"> | null): HarnessModels {
  const own = ownSettings(cfg);
  const tier = (t: ModelTier) => own?.tiers?.[t] || undefined;
  return {
    tiers: { fast: tier("fast"), standard: tier("standard"), reasoning: tier("reasoning") },
    // A tier with a model of its own leaves the effort to that model's default.
    effort: {
      fast: tier("fast") ? undefined : TIER_EFFORT.fast,
      standard: tier("standard") ? undefined : TIER_EFFORT.standard,
      reasoning: tier("reasoning") ? undefined : TIER_EFFORT.reasoning,
    },
    prices: own?.prices ?? {},
  };
}

/**
 * The tier a model name of another harness stands for, or undefined for a
 * name that is taken as it is. Schedules and old launch sites name Claude
 * aliases ("haiku", "sonnet", "opus"); on this harness they mean the tier.
 */
function tierOfForeignModel(model: string): ModelTier | undefined {
  if ((MODEL_TIERS as readonly string[]).includes(model)) return model as ModelTier;
  if (/haiku/i.test(model)) return "fast";
  if (/sonnet/i.test(model)) return "standard";
  if (/opus|claude/i.test(model)) return "reasoning";
  return undefined;
}

// ---------------------------------------------------------------------------
// Agent → inline instructions
// ---------------------------------------------------------------------------

const toolId = neutralToolId;

function parseToolId(id: string): { server: string; tool: string } | null {
  const at = id.indexOf("/");
  return at > 0 && at < id.length - 1 ? { server: id.slice(0, at), tool: id.slice(at + 1) } : null;
}

interface CodexAgent {
  def: AgentDefinition;
  rendered: RenderedAgentFile;
  resolved: ResolvedCapabilities;
  abilities: Ability[];
}

/** The canonical definition of `agent` rendered as one text, or null when it has no canonical source. */
function readAgent(ctx: HarnessContext, agent: string | undefined, cfg: SwarmConfig | null): CodexAgent | null {
  if (!agent || !/^[a-z0-9-]+$/.test(agent)) return null;
  const config = cfg ?? DEFAULT_CONFIG;
  const def = findAgent(ctx.repoDir, config, agent);
  if (!def) return null;
  const packs = loadPacks(ctx.repoDir, config.packs ?? []).packs;
  // A connector another harness provides does not exist here.
  const own = { ...config, connectors: connectorsForHarness(config.connectors, CODEX) };
  const { prompt, rendered } = renderInlinePrompt(def, { root: ctx.repoDir, config: own, configRoot: path.dirname(ctx.swarmDir), toolId, packs }, { harnessNote: HARNESS_NOTE });
  const tier: ModelTier = (MODEL_TIERS as readonly string[]).includes(def.tier) ? def.tier : "standard";
  const model = models(config).tiers[tier];
  return {
    def,
    resolved: rendered.resolved,
    abilities: effectiveAbilities(def, packs),
    rendered: {
      id: def.id,
      content: prompt,
      tools: rendered.resolved.tools,
      ...(model ? { model } : {}),
      version: def.version,
      missingRequired: rendered.missingRequired,
      missingOptional: rendered.missingOptional,
      problems: [...(def.problems ?? []), ...rendered.problems],
      ...(def.problems?.length ? { invalid: true } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// MCP servers → per-run config overrides
// ---------------------------------------------------------------------------

/** A TOML basic string. */
function tomlString(v: string): string {
  let out = '"';
  for (const ch of v) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}
const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));
const tomlArray = (v: string[]): string => `[${v.map(tomlString).join(", ")}]`;
const tomlTable = (o: Record<string, string>): string => `{ ${Object.entries(o).map(([k, v]) => `${tomlKey(k)} = ${tomlString(v)}`).join(", ")} }`;

/** Prefix of every environment variable that carries a connector value to the CLI. One pattern keeps them all out of the commands the model runs. */
export const MCP_ENV_PREFIX = "SWARM_MCP_";

/** Starts a stdio server with its environment set from such variables (see the header). Plain Node, next to this file. */
export const MCP_ENV_LAUNCHER = fileURLToPath(new URL("./mcp-env.mjs", import.meta.url));

/** The `-c` setting that keeps those variables out of the commands the model runs. */
const SHELL_EXCLUDE = `shell_environment_policy.exclude=${tomlArray([`${MCP_ENV_PREFIX}*`])}`;

/**
 * Names for the variables of one run. A name is made from the server and the
 * header (or variable) it carries, with every other character as `_` — which
 * alone would give `a-b`/`c` and `a`/`b-c` the same name, and one server the
 * other's credential. So a name that is taken gets a number: every value has
 * a variable of its own. The same servers in the same order give the same
 * names, which is what lets the policy show them before any value is read.
 */
function envNamer(): (...parts: string[]) => string {
  const used = new Set<string>();
  return (...parts) => {
    const base = `${MCP_ENV_PREFIX}${parts.join("_")}`.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
    used.add(name);
    return name;
  };
}

export interface CodexMcpEntries {
  /** `key = value` lines: each is a `-c` argument, and together they are valid config.toml. */
  lines: string[];
  /** Environment variables the CLI process must be given: the values the entries refer to by name. */
  env: Record<string, string>;
}

/**
 * The servers as Codex config entries. With `viaEnv` no header value and no
 * value of a stdio server's environment appears in the entries, ever: each is
 * put in `env` under a name of its own and the entry names that variable
 * (a stdio server through the launcher, see the header). Without it the
 * values are written as given (`renderMcpConfig`).
 */
export function codexMcpEntries(servers: ResolvedMcpServer[], opts: { viaEnv?: boolean; enabledTools?: Record<string, string[]> } = {}): CodexMcpEntries {
  const lines: string[] = [];
  const env: Record<string, string> = {};
  const nameFor = envNamer();
  for (const s of servers) {
    const k = (key: string) => `mcp_servers.${tomlKey(s.name)}.${key}`;
    const m = s.mcp;
    if (m.transport === "stdio") {
      const vars = Object.entries(m.env ?? {});
      if (vars.length && opts.viaEnv) {
        const pairs: string[] = [];
        const forwarded: string[] = [];
        for (const [name, value] of vars) {
          if (!name || name.includes("=")) throw new Error(`connector '${s.name}': '${name}' is not a name an environment variable can have`);
          const alias = nameFor(s.name, "ENV", name);
          env[alias] = value;
          pairs.push(`${name}=${alias}`);
          forwarded.push(alias);
        }
        lines.push(`${k("command")} = ${tomlString(process.execPath)}`);
        lines.push(`${k("args")} = ${tomlArray([MCP_ENV_LAUNCHER, ...pairs, "--", m.command ?? "", ...(m.args ?? [])])}`);
        lines.push(`${k("env_vars")} = ${tomlArray(forwarded)}`);
      } else {
        lines.push(`${k("command")} = ${tomlString(m.command ?? "")}`);
        if (m.args?.length) lines.push(`${k("args")} = ${tomlArray(m.args)}`);
        if (vars.length) lines.push(`${k("env")} = ${tomlTable(Object.fromEntries(vars))}`);
      }
    } else {
      // `http` (streamable HTTP) and `sse` are both given as an address; the CLI documents streamable HTTP.
      lines.push(`${k("url")} = ${tomlString(m.url ?? "")}`);
      const headers = Object.entries(m.headers ?? {});
      if (headers.length && opts.viaEnv) {
        const names: Record<string, string> = {};
        for (const [header, value] of headers) {
          const name = nameFor(s.name, header);
          env[name] = value;
          names[header] = name;
        }
        lines.push(`${k("env_http_headers")} = ${tomlTable(names)}`);
      } else if (headers.length) {
        lines.push(`${k("http_headers")} = ${tomlTable(Object.fromEntries(headers))}`);
      }
    }
    const tools = opts.enabledTools && Object.hasOwn(opts.enabledTools, s.name) ? opts.enabledTools[s.name] : undefined;
    if (tools) lines.push(`${k("enabled_tools")} = ${tomlArray(tools)}`);
  }
  return { lines, env };
}

/** The servers as config.toml text, values written as given. */
function renderMcpConfig(servers: ResolvedMcpServer[]): string {
  return codexMcpEntries(servers).lines.join("\n") + (servers.length ? "\n" : "");
}

const configArgs = (lines: string[]): string[] => lines.flatMap((l) => ["-c", l.replace(/^([^=]*?) = /, "$1=")]);
const isMcpArg = (args: string[], i: number): boolean => args[i - 1] === "-c" && args[i].startsWith("mcp_servers.");
/** The server a `mcp_servers.<name>.…` setting is about. */
const mcpArgServer = (arg: string): string | undefined => {
  const m = /^mcp_servers\.("(?:[^"\\]|\\.)*"|[^.=]+)\./.exec(arg);
  if (!m) return undefined;
  try {
    return m[1].startsWith('"') ? (JSON.parse(m[1]) as string) : m[1];
  } catch {
    return m[1];
  }
};

// ---------------------------------------------------------------------------
// MCP servers Codex itself has (connectors with source "harness")
// ---------------------------------------------------------------------------

/** The servers of the user's own Codex configuration; none when the file is missing or unreadable. */
function ownMcpEntries(env: NodeJS.ProcessEnv): HarnessMcpEntry[] {
  try {
    return codexMcpEntriesOf(fs.readFileSync(codexConfigFile(env), "utf8"), env);
  } catch {
    return [];
  }
}

function harnessMcpEntry(_ctx: HarnessContext, server: string, env: NodeJS.ProcessEnv): HarnessMcpEntry | null {
  return ownMcpEntries(env).find((e) => e.name === server) ?? null;
}

/** The `[mcp_servers.*]` tables of `$CODEX_HOME/config.toml`. From the documentation; not checked against a CLI. */
function discoverMcpServers(_ctx: HarnessContext, o: { env: NodeJS.ProcessEnv; probe?: boolean }): Promise<HarnessMcpDiscovery> {
  const file = codexConfigFile(o.env);
  if (!fs.existsSync(file)) {
    return Promise.resolve({ harness: CODEX, ok: false, servers: [], sources: [], verified: false, error: `no Codex configuration at ${homeRelative(file, o.env)} — type the server's name instead` });
  }
  return Promise.resolve(codexDiscovery(CODEX, ownMcpEntries(o.env), homeRelative(file, o.env)));
}

/**
 * `enabled=false` for every server of the user's own Codex configuration
 * that the run is not meant to have: all but the ones its harness-provided
 * connectors name. A server there with the name of a connector the swarm
 * declares is left out — the setting would switch that connector off too;
 * `buildCommand` refuses such a run.
 */
function othersOff(env: NodeJS.ProcessEnv, held: Record<string, string>, servers: string[]): string[] {
  const names = new Set(Object.values(held));
  return ownMcpEntries(env)
    .filter((other) => !names.has(other.name) && !servers.includes(other.name))
    .flatMap((other) => ["-c", `mcp_servers.${tomlKey(other.name)}.enabled=false`]);
}

/** Per connector, the tools the run's capabilities resolve to there. */
function toolsByServer(resolved: ResolvedCapabilities): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const b of resolved.bindings) for (const t of b.tools) if (!(out[b.connector] ??= []).includes(t)) out[b.connector].push(t);
  return out;
}

// ---------------------------------------------------------------------------
// Guard: permission policy → sandbox and approval settings
// ---------------------------------------------------------------------------

/** Abilities that change something on the machine: a run with one of them needs a writable workspace. */
const WRITING: Ability[] = ["shell", "edit", "write", "worktree"];

/** Directories besides the checkout a run writes to: the data directory, the project checkouts and where their worktrees go. */
function writableRoots(ctx: HarnessContext, cfg: SwarmConfig | null): string[] {
  const dataRoot = path.dirname(ctx.swarmDir);
  const roots = new Set<string>();
  if (path.resolve(dataRoot) !== path.resolve(ctx.repoDir)) roots.add(path.resolve(dataRoot));
  if (cfg) {
    const swarmName = cfg.app.name !== DEFAULT_APP_NAME ? cfg.app.name : path.basename(path.resolve(ctx.repoDir));
    let projects: ReturnType<typeof resolveProjects> = [];
    try {
      projects = resolveProjects(cfg, { root: dataRoot });
    } catch {
      /* a path that cannot be expanded is reported elsewhere */
    }
    for (const p of projects) {
      if (!p.path) continue;
      roots.add(path.resolve(p.path));
      // Where the implementer's worktrees go (agents/feature-implementer.md).
      roots.add(path.join(path.dirname(path.resolve(p.path)), `${swarmName}-worktrees`));
    }
  }
  roots.delete(path.resolve(ctx.repoDir));
  return [...roots];
}

function guardFor(ctx: HarnessContext, cfg: SwarmConfig | null, abilities: Ability[] | null): GuardPlan {
  const own = ownSettings(cfg);
  const byAbilities: HarnessSandbox = abilities && !abilities.some((a) => WRITING.includes(a)) ? "read-only" : "workspace-write";
  const sandbox = own?.sandbox ?? byAbilities;
  const args = ["--sandbox", sandbox, "-c", 'approval_policy="never"'];
  const summary = [
    own?.sandbox
      ? `sandbox ${sandbox} (config harnesses.${CODEX}.sandbox)`
      : abilities
        ? `sandbox ${sandbox}: the agent ${sandbox === "read-only" ? "only reads" : `may ${abilities.filter((a) => WRITING.includes(a)).join(", ")}`}`
        : `sandbox ${sandbox}: a run without an agent definition`,
    'approval policy "never": nothing waits for a person; what the sandbox does not allow fails',
  ];
  if (sandbox === "workspace-write") {
    const network = own?.networkAccess !== false;
    const roots = writableRoots(ctx, cfg);
    args.push("-c", `sandbox_workspace_write.network_access=${network}`);
    if (roots.length) args.push("-c", `sandbox_workspace_write.writable_roots=${tomlArray(roots)}`);
    summary.push(`writable: the checkout${roots.length ? `, ${roots.join(", ")}` : ""}`);
    summary.push(network ? "sandboxed commands may use the network (git fetch and push; the push guard applies)" : `no network for sandboxed commands (config harnesses.${CODEX}.networkAccess)`);
  } else if (sandbox === "danger-full-access") {
    summary.push("the sandbox is OFF: commands run with the server's own access");
  }
  return { args, summary };
}

function renderGuard(ctx: HarnessContext, o: { agent: string }): GuardPlan {
  const cfg = readConfig(ctx.swarmDir);
  return guardFor(ctx, cfg, readAgent(ctx, o.agent, cfg)?.abilities ?? null);
}

// ---------------------------------------------------------------------------
// Launch policy
// ---------------------------------------------------------------------------

interface Resolved {
  policy: LaunchPolicy;
  agent: CodexAgent | null;
  tier: ModelTier | undefined;
  budget: { value: number; source: string };
  effort: { value: string; source: string } | undefined;
  price: ModelPrice | undefined;
  enabledTools: Record<string, string[]>;
}

function resolve(ctx: HarnessContext, o: { agent: string; model?: string; capabilities?: string[]; budgetUsd?: number; env?: NodeJS.ProcessEnv }): Resolved {
  const full = readConfig(ctx.swarmDir);
  const cfg = full?.runs ?? {};
  const agent = readAgent(ctx, o.agent, full);
  const m = models(full);
  const foreignTier = o.model ? tierOfForeignModel(o.model) : undefined;
  const tier: ModelTier | undefined = foreignTier ?? (agent ? ((MODEL_TIERS as readonly string[]).includes(agent.def.tier) ? agent.def.tier : "standard") : undefined);
  const model = o.model && !foreignTier ? o.model : tier ? m.tiers[tier] : undefined;
  const args: string[] = ["--json", "--skip-git-repo-check"];
  const policy: LaunchPolicy = { args };

  // The user's own config.toml holds their MCP servers and hooks: left out, the run has only what it is given here.
  if (cfg.projectSettingsOnly !== false || cfg.strictMcp !== false) args.push("--ignore-user-config");
  if (model) {
    args.push("--model", model);
    policy.model = model;
  }
  if (agent && cfg.agentMode !== false) {
    policy.agentDef = agent.def.id;
    policy.agentVersion = agent.def.version;
  }

  const ownEffort = byAgent(cfg.effort, o.agent);
  const jobEffort = byAgent(EFFORT, o.agent);
  const tierEffort = tier && !model ? m.effort?.[tier] : undefined;
  const effort = ownEffort
    ? { value: ownEffort, source: "config runs.effort" }
    : jobEffort
      ? { value: jobEffort, source: "built-in leaf-job effort" }
      : tierEffort
        ? { value: tierEffort, source: `tier ${tier} (no model is set for it in harnesses.${CODEX}.tiers)` }
        : undefined;
  if (effort) {
    args.push("-c", `model_reasoning_effort=${tomlString(effort.value)}`);
    policy.effort = effort.value;
  }

  const guard = guardFor(ctx, full, agent?.abilities ?? null);
  args.push(...guard.args);
  policy.guard = guard;
  // Outside services are reached through connectors; and the tokens of agents the CLI would spawn itself are not accounted for.
  args.push("-c", 'web_search="disabled"', "-c", "features.multi_agent=false");

  const budget = o.budgetUsd !== undefined ? { value: o.budgetUsd, source: "the workflow stage's budgetUsd" } : resolveBudget(cfg, o.agent, { value: BUDGET_BY_TIER[tier ?? "reasoning"], source: `built-in ${tier ?? "reasoning"}-tier default` });
  const price = priceFor(m.prices, model);
  if (budget.value > 0) {
    policy.budgetUsd = budget.value;
    policy.engineBudget = true;
  }
  const timeoutMs = runTimeoutMs(cfg, o.agent, false);
  if (timeoutMs) policy.timeoutMs = timeoutMs;

  // MCP: the connectors that provide the agent's capabilities (or the job's list), each limited to the tools needed.
  const connectors = connectorsForHarness(full?.connectors ?? {}, CODEX);
  const wanted = agent ? null : (o.capabilities ?? agentCapabilities(full, o.agent));
  const resolved = agent ? agent.resolved : resolveCapabilities(connectors, wanted!, toolId);
  // Servers Codex itself has (source "harness"): connector id → the name of its entry in the user's configuration.
  const held = Object.fromEntries(resolved.servers.filter((id) => isHarnessProvided(connectors[id])).map((id) => [id, connectorServerName(id, connectors[id])]));
  const plan: McpPlan = {
    servers: resolved.servers,
    ...(wanted ? { capabilities: wanted } : {}),
    tools: resolved.tools,
    missing: resolved.missing,
    unconnected: [],
    ...(Object.keys(held).length ? { harnessServers: held } : {}),
  };
  const restrict = agent ? true : cfg.restrictJobTools !== false;
  const enabledTools = restrict ? toolsByServer(resolved) : {};
  if (cfg.strictMcp !== false) {
    policy.mcp = plan;
    if (!agent) {
      const notes = usageNotes(resolved);
      if (notes.length) policy.connectorNotes = notes;
    }
    const servers = plan.servers.filter((id) => !Object.hasOwn(held, id)).map((id) => unresolvedMcpServer(id, connectors[id]));
    const entries = codexMcpEntries(servers, { viaEnv: true, enabledTools });
    args.push(...configArgs(entries.lines));
    // The connector values travel in the CLI's environment: the commands the model runs must not inherit them.
    if (Object.keys(entries.env).length) args.push("-c", SHELL_EXCLUDE);
    if (Object.keys(held).length) {
      // The entry of such a server is the user's own and stays in effect, so the user's configuration is read after
      // all; every other server it has is switched off for this run, and the server's tools are limited as any other's.
      const ignore = args.indexOf("--ignore-user-config");
      if (ignore >= 0) args.splice(ignore, 1);
      // Several connectors may name one server: its tools are those of all of them.
      const byServer = new Map<string, string[] | null>();
      for (const [id, server] of Object.entries(held)) {
        const tools = Object.hasOwn(enabledTools, id) ? enabledTools[id] : null;
        const sofar = byServer.get(server);
        byServer.set(server, tools === null || sofar === null ? null : [...new Set([...(sofar ?? []), ...tools])]);
      }
      for (const [server, tools] of byServer) if (tools) args.push("-c", `mcp_servers.${tomlKey(server)}.enabled_tools=${tomlArray(tools)}`);
      // The user's configuration as the run will see it (the run's environment says where it is); made again from the
      // environment the command is really started with (`buildCommand`).
      args.push(...othersOff(o.env ?? process.env, held, plan.servers));
    }
  }
  policy.isolation = isolationOf(cfg.strictMcp !== false, restrict, plan.servers.length > 0);
  if (Object.keys(held).length && cfg.strictMcp !== false) {
    policy.isolation = {
      ...policy.isolation,
      note: `${policy.isolation.note} This run uses ${Object.values(held).map((s) => `'${s}'`).join(", ")} from the user's own Codex configuration, so that configuration is read (not ignored); every other MCP server in it is switched off for the run (enabled=false). From the documentation, not confirmed against a CLI.`,
    };
  }
  return { policy, agent, tier, budget, effort, price, enabledTools };
}

function isolationOf(strict: boolean, perTool: boolean, hasServers: boolean): ToolIsolation {
  if (!strict) return { level: "none", note: "runs.strictMcp is off: the run sees every MCP server of the user's own Codex configuration. Built-in tools are bounded by the sandbox." };
  if (perTool)
    return {
      level: "connector-tools",
      note: `${hasServers ? "Each connector is limited to the tools this agent's capabilities resolve to (enabled_tools)" : "No connector is attached"}. Codex has no allowlist for its built-in tools (shell, file edits): those are bounded by the sandbox mode instead — weaker than a per-tool allowlist.`,
    };
  return { level: "server-set", note: "runs.restrictJobTools is off: the run gets only the connectors it needs, but may call every tool of each. Built-in tools are bounded by the sandbox." };
}

function launchPolicy(ctx: HarnessContext, o: { agent: string; model?: string; capabilities?: string[]; budgetUsd?: number; env?: NodeJS.ProcessEnv }): LaunchPolicy {
  return resolve(ctx, o).policy;
}

function explainPolicy(ctx: HarnessContext, agent: string, model?: string): PolicyExplanation {
  const r = resolve(ctx, { agent, model });
  const p = r.policy;
  const warnings: string[] = [];
  if (p.budgetUsd && !r.price)
    warnings.push(`no price for ${p.model ? `model '${p.model}'` : "the CLI's default model"} in harnesses.${CODEX}.prices (or its "default" entry): cost reads as 0 and the $${p.budgetUsd} budget cannot be enforced — only the wall-clock limit bounds the run`);
  warnings.push("Codex reports tokens when a turn completes; inside a turn the budget is checked against an estimate made from the size of what the log shows (a floor: it cannot see everything the model reads), and the wall-clock limit bounds the run whatever it reports");
  if (p.mcp?.servers.length) {
    warnings.push("a credential inside a connector's URL or arguments is passed on the command line on this harness; headers and env never are");
    if (p.mcp.harnessServers) warnings.push(`the run uses ${Object.values(p.mcp.harnessServers).map((s) => `'${s}'`).join(", ")} from the user's own Codex configuration, which is therefore read for this run (its other settings apply too); its other MCP servers are switched off with enabled=false — from the documentation, not confirmed against a CLI`);
    else warnings.push("the run is given its connectors and the user's own Codex configuration is ignored, but it was not established that nothing else (a project's .codex/config.toml) can add an MCP server");
  }
  if (p.args.includes(SHELL_EXCLUDE))
    warnings.push(`connector credentials are in the Codex process's environment (${MCP_ENV_PREFIX}*); the commands it runs are told to leave them out (shell_environment_policy.exclude) — set from the documentation, not confirmed against a CLI${p.guard?.args.includes("danger-full-access") ? "; with the sandbox off a command can read them from the process anyway" : ""}`);
  return {
    family: r.tier ?? "default",
    model: p.model ?? "the CLI's default model",
    budget: r.budget,
    effort: r.effort ?? { value: "default", source: "model default" },
    fallbackModel: null,
    mcpServers: p.mcp ? p.mcp.servers : ["(the user's own Codex MCP servers)"],
    ...(p.mcp?.capabilities ? { capabilities: p.mcp.capabilities } : {}),
    ...(p.mcp?.missing.length ? { missingCapabilities: p.mcp.missing } : {}),
    ...(p.mcp?.tools?.length && p.isolation?.level === "connector-tools" ? { toolAllowlist: p.mcp.tools } : {}),
    agentMode: !!p.agentDef,
    args: ["exec", ...p.args, "-"],
    version: r.agent?.def.version ?? null,
    ...(p.isolation ? { isolation: p.isolation } : {}),
    guard: p.guard?.summary ?? [],
    budgetEnforcedBy: "engine",
    ...(p.timeoutMs ? { timeoutMinutes: p.timeoutMs / 60_000 } : {}),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function buildCommand(ctx: HarnessContext, spec: CommandSpec): HarnessCommand {
  const cfg = readConfig(ctx.swarmDir);
  const policy = spec.policy;
  let args = policy.args;
  // Nothing under the prefix is inherited: only this run's own values are there.
  let env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(spec.baseEnv).filter(([k]) => !k.startsWith(MCP_ENV_PREFIX)));
  if (policy.mcp?.servers.length) {
    const connectors = cfg?.connectors ?? {};
    for (const id of policy.mcp.servers) {
      if (!Object.hasOwn(connectors, id) || !connectors[id].enabled) throw new Error(`connector '${id}' is no longer configured`);
    }
    const root = path.dirname(ctx.swarmDir);
    // A server Codex itself has is not rendered here: its entry in the user's configuration stays in effect.
    const held = policy.mcp.servers.filter((id) => isHarnessProvided(connectors[id]));
    for (const id of held) {
      const c = connectors[id];
      if (c.harness !== CODEX) throw new Error(`connector '${id}' is provided by the harness '${c.harness}', not by Codex`);
      if (!harnessMcpEntry(ctx, c.server!, spec.baseEnv)) throw new Error(`connector '${id}': Codex has no MCP server named '${c.server}' in its configuration any more`);
    }
    const own = policy.mcp.servers.filter((id) => !held.includes(id));
    if (held.length) {
      // The user's configuration is read for this run, and a `-c mcp_servers.<id>.…` setting is merged into a table of
      // that name there: a declared connector must not meet one of the user's own servers.
      const theirs = new Set(ownMcpEntries(spec.baseEnv).map((e) => e.name));
      const clash = own.find((id) => theirs.has(id));
      if (clash) throw new Error(`connector '${clash}' has the name of an MCP server in the user's own Codex configuration, which this run reads (it uses ${held.map((id) => `'${id}'`).join(", ")}) — the two would be merged into one server; rename the connector`);
      // Which of the user's servers are switched off is decided by the configuration this command will really read.
      const off = (i: number): boolean => isMcpArg(args, i) && /\.enabled=false$/.test(args[i]);
      const names = Object.fromEntries(held.map((id) => [id, connectors[id].server!]));
      args = [...args.filter((_a, i) => !off(i) && !(args[i] === "-c" && off(i + 1))), ...othersOff(spec.baseEnv, names, policy.mcp.servers)];
    }
    const servers = own.map((id) => resolveMcpServer(id, connectors[id], cfg!, { root }));
    // The tool lists are the ones the policy was made with: read them back from its (secret-free) entries.
    const enabledTools: Record<string, string[]> = {};
    args.forEach((a, i) => {
      const m = isMcpArg(args, i) ? /^mcp_servers\.([^.]+)\.enabled_tools=(\[.*\])$/.exec(a) : null;
      if (m) enabledTools[m[1]] = JSON.parse(m[2]) as string[];
    });
    const entries = codexMcpEntries(servers, { viaEnv: true, enabledTools });
    // Only the settings of the servers rendered here are replaced; those about the user's own servers stay as the policy made them.
    const mine = (i: number): boolean => isMcpArg(args, i) && own.includes(mcpArgServer(args[i]) ?? "");
    args = [...args.filter((_a, i) => !mine(i) && !(args[i] === "-c" && mine(i + 1))), ...configArgs(entries.lines)];
    // The policy is made without values; should it lack the exclusion (made by an earlier build), it is added here.
    if (Object.keys(entries.env).length && !args.includes(SHELL_EXCLUDE)) args.push("-c", SHELL_EXCLUDE);
    env = { ...env, ...entries.env };
  }
  const task = spec.prompt + usageNotesBlock(policy.connectorNotes ?? []);
  // A resumed session already has the agent's instructions.
  const agent = !spec.resumeSessionId && policy.agentDef ? readAgent(ctx, policy.agentDef, cfg) : null;
  const m = models(cfg);
  const stdin = agent && !agent.rendered.invalid ? `${agent.rendered.content.replace(/\n+$/, "")}\n\n---\n\n# Your task now\n\n${task}\n` : `${task}\n`;
  return {
    command: "codex",
    args: ["exec", ...args, ...(spec.resumeSessionId ? ["resume", spec.resumeSessionId] : []), "-"],
    env,
    stdin,
    logPreamble: JSON.stringify({ type: PREAMBLE_TYPE, harness: CODEX, model: policy.model ?? null, price: priceFor(m.prices, policy.model) ?? null, promptChars: stdin.length }),
  };
}

// ---------------------------------------------------------------------------
// Log: `codex exec --json` events → normalised events
// ---------------------------------------------------------------------------

/** Text of an MCP tool result: its text content blocks, else its structured content. */
function mcpResultText(result: any): string {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const text = blocks.map((b: any) => (typeof b?.text === "string" ? b.text : "")).filter(Boolean).join(" ");
  if (text) return text;
  return result?.structured_content != null ? JSON.stringify(result.structured_content) : "";
}

function tokensOf(usage: any): TokenCounts {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const cached = n(usage?.cached_input_tokens);
  return {
    // Cached tokens are read as part of `input_tokens` (see the spike notes).
    inputTokens: Math.max(0, n(usage?.input_tokens) - cached),
    outputTokens: n(usage?.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: n(usage?.cache_write_input_tokens),
  };
}

/**
 * One event of the stream. A tool item is reported when it completes, as its
 * call followed by its result: `item.started` is not relied on, so a log
 * reads the same whether or not the CLI announced the item first.
 */
function normalise(ev: any): RunEvent[] {
  const base = { parentId: null as string | null };
  switch (ev.type) {
    case "thread.started":
      return [{ ...base, type: "session.started", sessionId: typeof ev.thread_id === "string" ? ev.thread_id : undefined }];
    case "turn.completed": {
      const t = tokensOf(ev.usage);
      return [
        { ...base, type: "usage", ...t },
        { ...base, type: "run.ended", isError: false },
      ];
    }
    case "turn.failed":
      return [{ ...base, type: "run.ended", isError: true, result: String(ev.error?.message ?? "turn failed"), subtype: "turn.failed" }];
    case "error":
      return [{ ...base, type: "run.ended", isError: true, result: String(ev.message ?? "error"), subtype: "error" }];
    case "item.completed":
      break;
    case PREAMBLE_TYPE:
      // The run's own first line (written by the registry): the model it was launched with and the price its cost is computed at.
      return [{ ...base, type: "run.meta", ...(typeof ev.model === "string" ? { model: ev.model } : {}), ...(ev.price && typeof ev.price === "object" ? { price: ev.price } : {}) }];
    default:
      return [];
  }
  const item = ev.item;
  if (!item || typeof item !== "object") return [];
  const id = String(item.id ?? "");
  const call = (name: string, input: unknown, text: string, isError: boolean, subagent?: { prompt?: string }): RunEvent[] => [
    { ...base, type: "turn", role: "assistant" },
    { ...base, type: "tool.call", id, name, input, ...(subagent ? { subagent } : {}) },
    { ...base, type: "turn", role: "user" },
    { ...base, type: "tool.result", toolCallId: id, text, isError, background: false },
  ];
  switch (item.type) {
    case "agent_message":
      return typeof item.text === "string" ? [{ ...base, type: "turn", role: "assistant" }, { ...base, type: "message", text: item.text }] : [];
    case "command_execution":
      return call(
        "shell",
        { command: item.command },
        String(item.aggregated_output ?? ""),
        item.status === "failed" || item.status === "declined" || (typeof item.exit_code === "number" && item.exit_code !== 0),
      );
    case "file_change":
      return call(
        "apply_patch",
        { changes: item.changes },
        Array.isArray(item.changes) ? item.changes.map((c: any) => `${c?.kind ?? "change"} ${c?.path ?? ""}`).join("\n") : "",
        item.status === "failed",
      );
    case "mcp_tool_call":
      return call(
        toolId(String(item.server ?? ""), String(item.tool ?? "")),
        item.arguments,
        item.error?.message ? String(item.error.message) : mcpResultText(item.result),
        item.status === "failed" || !!item.error,
      );
    case "web_search":
      return call("web_search", { query: item.query }, "", false);
    case "collab_tool_call":
      return call(String(item.tool ?? "collab"), { prompt: item.prompt, receivers: item.receiver_thread_ids }, String(item.status ?? ""), item.status === "failed", item.tool === "spawn_agent" ? { prompt: item.prompt } : undefined);
    case "tool_call":
      // Carries only the tool's name. Whether a `function_call_output` item is its result is not documented, so the
      // call is closed here with an empty result (it shows in the activity view and counts as one tool use) …
      return call(String(item.tool ?? "tool"), {}, "", false);
    case "function_call_output":
      return []; // … and this one, which has only a name as well, is not counted a second time.
    case "sub_agent_activity":
      // The adapter switches the CLI's own agents off; should one act anyway, it is visible.
      return [{ ...base, type: "message", text: `[sub-agent] ${String(item.kind ?? "activity")}` }];
    case "error":
      return typeof item.message === "string" ? [{ ...base, type: "message", text: `[${item.severity ?? "error"}] ${item.message}` }] : [];
    case "reasoning":
      return typeof item.text === "string" && item.text ? [{ ...base, type: "thinking", text: item.text }] : [];
    default:
      return []; // todo_list, hook_prompt (no content) and item kinds this adapter does not know
  }
}

function parseJson(line: string): any {
  const t = line.trim();
  if (!t || t[0] !== "{") return undefined;
  try {
    const ev = JSON.parse(t);
    return ev && typeof ev === "object" ? ev : undefined;
  } catch {
    return undefined;
  }
}

function parseLine(line: string): RunEvent[] {
  const ev = parseJson(line);
  return ev ? normalise(ev) : [];
}

const NEEDLE: Partial<Record<RunEventType, string[]>> = {
  "tool.call": ['"item.completed"'],
  "tool.result": ['"item.completed"'],
  usage: ['"turn.completed"'],
  "run.ended": ['"turn.completed"', '"turn.failed"', '"type":"error"'],
  "session.started": ['"thread.started"', `"${PREAMBLE_TYPE}"`],
};

/** A whole log. Unlike `parseLine` it knows what came before: the session event carries the model, the final event the last message. */
function parseLog(raw: string, opts?: { only?: RunEventType[] }): RunEvent[] {
  const only = opts?.only;
  const needles = only?.map((t) => NEEDLE[t]);
  const prefilter = needles && needles.every(Boolean) ? (needles as string[][]).flat() : null;
  const out: RunEvent[] = [];
  let model: string | undefined;
  let lastMessage: string | undefined;
  for (const line of raw.split("\n")) {
    if (prefilter && !prefilter.some((n) => line.includes(n))) continue;
    const ev = parseJson(line);
    if (!ev) continue;
    if (ev.type === PREAMBLE_TYPE) {
      model = typeof ev.model === "string" ? ev.model : undefined;
      continue;
    }
    for (const e of normalise(ev)) {
      if (e.type === "message") lastMessage = e.text;
      if (e.type === "session.started" && model) e.model = model;
      if (e.type === "usage" && model) e.model = model;
      if (e.type === "run.ended" && !e.isError && e.result === undefined && lastMessage !== undefined) e.result = lastMessage;
      if (!only || only.includes(e.type)) out.push(e);
    }
  }
  return out;
}

/** Item kinds after which the model is called again with the result: each means one more read of the whole context. */
const TOOL_ITEMS = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search", "tool_call", "collab_tool_call"]);
/** Characters per token used for the in-turn estimate. */
const CHARS_PER_TOKEN = 4;

/** Characters an item adds to the conversation: what the model wrote, and what came back. */
function itemChars(item: any): { written: number; returned: number } {
  const len = (v: unknown): number => (typeof v === "string" ? v.length : v == null ? 0 : JSON.stringify(v).length);
  switch (item?.type) {
    case "agent_message":
    case "reasoning":
      return { written: len(item.text), returned: 0 };
    case "command_execution":
      return { written: len(item.command), returned: len(item.aggregated_output) };
    case "file_change":
      return { written: len(item.changes), returned: 0 };
    case "mcp_tool_call":
      return { written: len(item.tool) + len(item.arguments), returned: len(item.result) + len(item.error) };
    case "web_search":
      return { written: len(item.query), returned: len(item.results) };
    case "collab_tool_call":
      return { written: len(item.prompt), returned: 0 };
    default:
      return { written: 0, returned: 0 };
  }
}

interface LogSummary {
  preamble?: { model: string | null; price: ModelPrice | null; promptChars: number };
  /** The turn that has started and not ended, as far as the log shows it: tokens estimated from text sizes. */
  open?: TokenCounts;
  sessionId?: string;
  tokens: TokenCounts;
  turns: number;
  /** The last of turn.completed / turn.failed / error. */
  last?: { ok: boolean; message?: string };
  lastMessage?: string;
  /** What the CLI wrote besides events (stderr): its first line that reads as an error, else its last line. */
  noise?: string;
}

function summarise(logFile: string): LogSummary | null {
  let raw: string;
  try {
    raw = fs.readFileSync(logFile, "utf8");
  } catch {
    return null;
  }
  const s: LogSummary = { tokens: NO_TOKENS, turns: 0 };
  // Characters of the conversation so far (the prompt and every item): what each further model call reads again.
  let context = 0;
  const tok = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);
  for (const line of raw.split("\n")) {
    const ev = parseJson(line);
    if (!ev) {
      const text = line.trim();
      if (text && !(s.noise && /^(error|fatal)\b/i.test(s.noise))) s.noise = text;
      continue;
    }
    if (ev.type === PREAMBLE_TYPE) {
      s.preamble = { model: typeof ev.model === "string" ? ev.model : null, price: ev.price && typeof ev.price === "object" ? ev.price : null, promptChars: typeof ev.promptChars === "number" && ev.promptChars > 0 ? ev.promptChars : 0 };
      context = s.preamble.promptChars;
    } else if (ev.type === "thread.started" && typeof ev.thread_id === "string") s.sessionId = ev.thread_id;
    else if (ev.type === "turn.started") {
      // The first call of the turn reads the conversation so far.
      s.open = { ...NO_TOKENS, inputTokens: tok(context) };
    } else if (ev.type === "turn.completed") {
      s.tokens = addTokens(s.tokens, tokensOf(ev.usage));
      s.turns++;
      s.last = { ok: true };
      s.open = undefined;
    } else if (ev.type === "turn.failed") {
      s.last = { ok: false, message: String(ev.error?.message ?? "turn failed") };
      s.open = undefined;
    } else if (ev.type === "error") s.last = { ok: false, message: String(ev.message ?? "error") };
    else if (ev.type === "item.completed") {
      if (ev.item?.type === "agent_message" && typeof ev.item.text === "string") s.lastMessage = ev.item.text;
      const c = itemChars(ev.item);
      context += c.written + c.returned;
      if (s.open) {
        s.open.outputTokens += tok(c.written);
        // After a tool's result the model is called again and reads everything so far — from the cache, at best.
        if (TOOL_ITEMS.has(ev.item?.type)) s.open.cacheReadTokens += tok(context);
      }
    }
  }
  return s;
}

/**
 * How a finished run ended: `done` when its last turn completed; a failed
 * turn or a stream error is `interrupted` when it reads as transient (rate
 * limit, outage, network) and `failed` otherwise. Without any of the three
 * the run was cut off (`interrupted`) — unless the CLI said why on stderr
 * (a bad argument, no login), which a retry would not fix.
 */
function classifyEnd(logFile: string): RunEnd {
  const s = summarise(logFile);
  if (!s) return { status: "interrupted", reason: "no log (never started?)" };
  if (s.last?.ok) return { status: "done" };
  if (s.last) {
    const reason = (s.last.message ?? "error").slice(0, 300);
    return { status: TRANSIENT_RE.test(reason) ? "interrupted" : "failed", reason };
  }
  if (s.noise && !s.sessionId) {
    const reason = s.noise.slice(0, 300);
    return { status: TRANSIENT_RE.test(reason) ? "interrupted" : "failed", reason };
  }
  return { status: "interrupted", reason: "no final result (killed, crashed or cut off)" };
}

function usageOf(s: LogSummary, t: TokenCounts, estimated: boolean): RunUsage {
  const costUsd = costOf(t, s.preamble?.price ?? undefined);
  const model = s.preamble?.model ?? "default";
  return {
    ...t,
    totalTokens: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens,
    costUsd,
    turns: s.turns,
    byModel: { [model]: { ...t, costUsd } },
    ...(estimated ? { estimated: true } : {}),
  };
}

/** Tokens of every completed turn in the log, with the cost at the price recorded when the run was launched. */
function readUsage(logFile: string): RunUsage | undefined {
  const s = summarise(logFile);
  if (!s || !s.turns) return undefined;
  return usageOf(s, s.tokens, false);
}

/**
 * What a run that is still going has used: the completed turns as reported,
 * plus an estimate of the turn in progress (see the header: a floor, from the
 * size of what the log shows). The same as `readUsage` between turns.
 */
function estimateUsage(logFile: string): RunUsage | undefined {
  const s = summarise(logFile);
  if (!s) return undefined;
  const o = s.open;
  // An open turn the log shows nothing of yet adds nothing: the figures are then all reported ones.
  if (!o || o.inputTokens + o.outputTokens + o.cacheReadTokens === 0) return s.turns ? usageOf(s, s.tokens, false) : undefined;
  return usageOf(s, addTokens(s.tokens, o), true);
}

function finalResult(logFile: string): string | undefined {
  const s = summarise(logFile);
  return s?.last?.ok ? s.lastMessage || undefined : undefined;
}

function sessionIdOf(logFile: string): string | undefined {
  return summarise(logFile)?.sessionId;
}

/**
 * Whether the CLI still has the session. Where sessions are kept is not in
 * the documentation read for the spike, so this only says yes when a file
 * named after the session is found under `$CODEX_HOME/sessions` (at most
 * four levels down); otherwise recovery starts a fresh, briefed run.
 */
function canResume(_ctx: HarnessContext, sessionId: string): boolean {
  if (!/^[A-Za-z0-9-]{8,}$/.test(sessionId)) return false;
  const home = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  const walk = (dir: string, depth: number): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    if (entries.some((e) => e.isFile() && e.name.includes(sessionId))) return true;
    return depth > 0 && entries.some((e) => e.isDirectory() && walk(path.join(dir, e.name), depth - 1));
  };
  return walk(path.join(home, "sessions"), 4);
}

export const codexAdapter: HarnessAdapter = {
  id: CODEX,
  displayName: "Codex CLI",
  capabilities,
  evidence,
  // `turn.completed` carries the tokens of the whole turn; nothing is reported per model call.
  usageScope: "turn",
  detect(env = process.env) {
    const file = findOnPath("codex", env);
    return { available: !!file, path: file };
  },
  models,
  renderGuard,
  // The CLI assigns the session id; it is read from the log (`thread.started`).
  newSessionId: () => undefined,
  sessionIdOf,
  hasAgentDefinition: (ctx, agent) => readAgent(ctx, agent, readConfig(ctx.swarmDir)) !== null,
  renderAgent: (ctx, agent) => readAgent(ctx, agent, readConfig(ctx.swarmDir))?.rendered ?? null,
  launchPolicy,
  explainPolicy,
  buildCommand,
  toolId,
  parseToolId,
  renderMcpConfig,
  discoverMcpServers,
  harnessMcpEntry,
  parseLine,
  parseLog,
  classifyEnd,
  readUsage,
  estimateUsage,
  finalResult,
  canResume,
  cancel: terminateProcessGroup,
};
