/**
 * Claude Code adapter — everything about headless `claude -p` runs:
 * the command line and its flags, the environment, the per-run MCP config,
 * the stream-json log (events, end state, usage), the session transcript
 * probe for `--resume`, and stopping a run.
 *
 * Agent definitions are rendered, not written by hand: the canonical source
 * (agents/<id>.md, or an enabled pack's) is turned into
 * .claude/agents/<id>.md by the engine's Claude renderer
 * (../../../engine/render.ts) — tools from the definition's abilities and the
 * capabilities the connectors provide, model from the tier map in config
 * `harnesses`. The file is a build artefact; it is written again whenever it
 * is out of date, at the latest when a run of that agent is launched. A
 * hand-written .claude/agents/<id>.md with no canonical source still works.
 *
 * Launch policy: a run that names an agent with a definition is started with
 * `--agent <agent>`, so the rendered `tools:` allowlist and `model:` apply. (Before, the prompt only said
 * "act as X", so every run got every tool from every MCP server: ~515 tools,
 * ~74k tokens of context per turn.) Every run also gets a cost cap, a fallback
 * model for overload, only the MCP servers it can use, and project settings
 * only (no user hooks/plugins). Override any of it in .swarm/config.json →
 * "runs" (see RunsConfig).
 *
 * MCP servers come from the connectors (config `connectors`) and nowhere else:
 * a run with an agent definition gets the connectors its tool allowlist names
 * (`mcp__<connector id>__<tool>`); a run without one gets the connectors that
 * provide its capability list (../job-capabilities.ts). Claude Code's own
 * user and project MCP configuration is not read — except for a connector
 * the harness provides (config `source: "harness"`): the run keeps
 * `--strict-mcp-config` and its `--mcp-config` file is given the entry
 * Claude Code itself has for that one server, under the same name, read at
 * launch (`withResolvedMcp`). So every other server of the user's stays out,
 * and whatever sign-in the CLI keeps for that name and entry applies. From
 * `claude --help` ("--strict-mcp-config: Only use MCP servers from
 * --mcp-config"); that an OAuth sign-in held by the CLI is used for an entry
 * given this way was not confirmed (no model run where this was written).
 * A server that is in no configuration file (an account connector, a
 * plugin's) has no entry to give and cannot be attached.
 *
 * A run without a definition also gets the connectors' usage notes for its
 * capabilities ("how to do it here") appended to its prompt.
 *
 * Tools: an agent definition's `tools:` is the allowlist of a run started
 * with `--agent`. A run without one has no such list, so it is started in the
 * `dontAsk` permission mode with `--allowedTools`: the built-in tools of
 * JOB_TOOLS (config `runs.jobTools`) plus the connector tools its
 * capabilities resolve to. Every other tool — the rest of a gateway's tools
 * included — is refused. `runs.restrictJobTools: false` switches that off.
 */
import { canonicalAgentId, findAgent } from "../../../engine/agents.ts";
import { DEFAULT_CONFIG, loadConfig, type SwarmConfig } from "../../../engine/config.ts";
import { CLAUDE_TIER_MODELS, claudeServerKey, claudeToolId, generatedFrom, renderClaudeAgentFile, tierModel } from "../../../engine/render.ts";
import {
  connectorOfServer,
  connectorServerName,
  connectorsForHarness,
  hasValueRefs,
  isHarnessProvided,
  resolveCapabilities,
  resolveMcpServer,
  unresolvedMcpServer,
  usageNotes,
  usageNotesBlock,
  type ResolvedMcpServer,
} from "../../../engine/connectors.ts";
import { agentCapabilities } from "../job-capabilities.ts";
import { claudeDiscovery, parseClaudeMcpList, readClaudeMcpEntries, type HarnessMcpDiscovery, type HarnessMcpEntry } from "./mcp-discovery.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  CommandSpec,
  GuardPlan,
  HarnessAdapter,
  HarnessCapabilities,
  HarnessCommand,
  HarnessContext,
  HarnessModels,
  HarnessToolLister,
  HarnessToolListing,
  LaunchPolicy,
  McpPlan,
  PolicyExplanation,
  RenderedAgentFile,
  RunEnd,
  RunEvent,
  RunEventType,
  RunUsage,
} from "./types.ts";
import { BUDGET_BY_MODEL, BUDGET_USD, EFFORT, byAgent, runTimeoutMs, type ModelFamily } from "./budgets.ts";
import { TRANSIENT_RE, agentVersionOf, findOnPath, terminateProcessGroup } from "./util.ts";

export const CLAUDE_CODE = "claude-code";

const FALLBACK: Record<ModelFamily, string> = { opus: "sonnet", sonnet: "haiku", haiku: "sonnet" };
/**
 * Built-in tools of a run that has no agent definition (override:
 * `runs.jobTools`). No web tools: outside services are reached through
 * connectors.
 */
export const JOB_TOOLS = ["Bash", "BashOutput", "KillShell", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "TodoWrite", "Task", "Agent", "Skill", "ToolSearch"];
/** Tools that dispatch a subagent. */
const DISPATCH_TOOLS = new Set(["Agent", "Task"]);

interface AgentDef {
  /** Canonical agent id (an earlier id of a renamed agent resolves to it). */
  id: string;
  model?: string;
  tools: string[];
  /** Prompt version: content hash of the canonical source (of the file itself for a hand-written one). */
  version: string;
  /** The rendered file, for a definition that has a canonical source. */
  rendered?: RenderedAgentFile;
}

function modelFamily(model: string | undefined): ModelFamily {
  if (model && /haiku/i.test(model)) return "haiku";
  if (model && /sonnet/i.test(model)) return "sonnet";
  return "opus"; // unset / inherit = the account default (Opus)
}

/**
 * The definition a run of `agent` is started with, or null when there is
 * none. From the canonical source when there is one (rendered now, with the
 * given config); otherwise from a hand-written .claude/agents/<id>.md. A
 * generated file whose source is gone (a pack switched off) is no definition.
 */
function readAgentDef(repoDir: string, agent: string | undefined, cfg: SwarmConfig | null, swarmDir?: string): AgentDef | null {
  if (!agent || !/^[a-z0-9-]+$/.test(agent)) return null;
  const id = canonicalAgentId(agent);
  const config = cfg ?? DEFAULT_CONFIG;
  const source = findAgent(repoDir, config, id);
  if (source) {
    const file = renderClaudeAgentFile(source, { root: repoDir, config, ...(swarmDir ? { configRoot: path.dirname(swarmDir) } : {}) });
    const r = file.rendered!;
    const rendered: RenderedAgentFile = {
      id,
      file: file.file,
      content: file.content,
      tools: file.tools ?? [],
      ...(file.model ? { model: file.model } : {}),
      version: source.version,
      missingRequired: r.missingRequired,
      missingOptional: r.missingOptional,
      problems: file.problems,
      ...(source.problems?.length ? { invalid: true } : {}),
    };
    return { id, model: file.model, tools: file.tools ?? [], version: source.version, rendered };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(repoDir, ".claude", "agents", `${id}.md`), "utf8");
  } catch {
    return null;
  }
  if (generatedFrom(raw) !== null) return null;
  const fm = /^---\n([\s\S]*?)\n---/.exec(raw)?.[1] ?? "";
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(fm)?.[1].trim();
  const model = field("model");
  return {
    id,
    model: model && model !== "inherit" ? model : undefined,
    tools: (field("tools") ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    version: agentVersionOf(raw),
  };
}

/** Write an agent's rendered file when it is missing or out of date. Never overwrites a hand-written file, never writes an invalid definition. */
function ensureAgentFile(repoDir: string, rendered: RenderedAgentFile | undefined): void {
  if (!rendered?.file || rendered.invalid) return;
  const target = path.join(repoDir, rendered.file);
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(target, "utf8");
  } catch {
    /* not rendered yet */
  }
  if (existing === rendered.content || (existing !== null && generatedFrom(existing) === null)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, rendered.content);
  fs.renameSync(tmp, target);
}

/**
 * The swarm config, or null when there is none to use. In the server an
 * invalid file keeps the last good config (`useLastGoodConfig`), so a typo
 * elsewhere in the file does not drop the budget caps or the connectors; with
 * no good config at all there are no overrides and no connectors, so a launch
 * never fails on it.
 */
function readConfig(swarmDir: string): SwarmConfig | null {
  try {
    return loadConfig({ root: path.dirname(swarmDir) });
  } catch {
    return null;
  }
}

/** `mcp__<server>__<tool>`: Claude Code's name for a tool of an MCP server (the server's name as it writes it, see `claudeServerKey`). */
const toolId = claudeToolId;

function parseToolId(id: string): { server: string; tool: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(id);
  return m ? { server: m[1], tool: m[2] } : null;
}

/** One server as Claude Code's `mcpServers` entry. */
function claudeServerEntry(s: ResolvedMcpServer): Record<string, unknown> {
  const m = s.mcp;
  if (m.transport === "stdio") {
    return { command: m.command, ...(m.args ? { args: m.args } : {}), ...(m.env && Object.keys(m.env).length ? { env: m.env } : {}) };
  }
  return { type: m.transport, url: m.url, ...(m.headers && Object.keys(m.headers).length ? { headers: m.headers } : {}) };
}

/** The `--mcp-config` JSON for a set of servers. */
function renderMcpConfig(servers: ResolvedMcpServer[]): string {
  return JSON.stringify({ mcpServers: Object.fromEntries(servers.map((s) => [s.name, claudeServerEntry(s)])) });
}

/**
 * The MCP servers a run gets. With an agent definition: the enabled
 * connectors its tools come from. Without one: the connectors that provide
 * the run's capability list. Nothing else is ever attached.
 */
function mcpPlan(cfg: SwarmConfig | null, def: AgentDef | null, agent: string, capabilities?: string[]): McpPlan & { notes: string[] } {
  // A connector another harness provides does not exist here.
  const connectors = connectorsForHarness(cfg?.connectors ?? {}, CLAUDE_CODE);
  const held = (servers: string[]) => {
    const names = Object.fromEntries(servers.filter((id) => isHarnessProvided(connectors[id])).map((id) => [id, connectorServerName(id, connectors[id])]));
    return Object.keys(names).length ? { harnessServers: names } : {};
  };
  if (def) {
    // The tool ids name servers as the harness does; a harness-provided connector is found by its server's name.
    // Several connectors may name one server of the harness: each tool is looked up with its name.
    const named = new Map<string, Set<string>>();
    for (const t of def.tools) {
      const parsed = parseToolId(t);
      if (!parsed) continue;
      const ids = named.get(parsed.server) ?? new Set<string>();
      const id = connectorOfServer(connectors, parsed.server, claudeServerKey, parsed.tool);
      if (id !== undefined) ids.add(id);
      named.set(parsed.server, ids);
    }
    const wanted = new Set([...named.values()].flatMap((ids) => [...ids]));
    const servers = Object.keys(connectors).filter((id) => wanted.has(id) && connectors[id].enabled);
    const unconnected = [...named].filter(([, ids]) => ![...ids].some((id) => servers.includes(id))).map(([server]) => server);
    // A definition carries its own instructions for its tools; no connector notes are added to it.
    return { servers, missing: [], unconnected, notes: [], ...held(servers) };
  }
  const wanted = capabilities ?? agentCapabilities(cfg, agent);
  const r = resolveCapabilities(connectors, wanted, toolId);
  return { servers: r.servers, capabilities: wanted, tools: r.tools, missing: r.missing, unconnected: [], notes: usageNotes(r), ...held(r.servers) };
}

/**
 * What the policy shows for a server the harness provides: no address, no
 * command, nothing of the harness's entry. `buildCommand` puts the entry
 * itself in its place, in the run's private file.
 */
const HARNESS_PLACEHOLDER = { type: "harness-provided", note: "configured in Claude Code itself; its entry is read at launch" };

/** The plan's `--mcp-config` as it may be recorded: `${secret:…}` references stay references, a harness-provided server is a placeholder. */
function plannedMcpConfig(cfg: SwarmConfig | null, plan: McpPlan): string {
  const connectors = cfg?.connectors ?? {};
  return JSON.stringify({
    mcpServers: Object.fromEntries(
      plan.servers.map((id) => (isHarnessProvided(connectors[id]) ? [connectorServerName(id, connectors[id]), HARNESS_PLACEHOLDER] : [id, claudeServerEntry(unresolvedMcpServer(id, connectors[id]))])),
    ),
  });
}

/** CLI flags for one run (besides -p, output format, session and permission flags). */
function launchPolicy(ctx: HarnessContext, o: { agent: string; model?: string; capabilities?: string[]; budgetUsd?: number; env?: NodeJS.ProcessEnv }): LaunchPolicy {
  const full = readConfig(ctx.swarmDir);
  const cfg = full?.runs ?? {};
  const agent = o.agent;
  const fileDef = readAgentDef(ctx.repoDir, agent, full, ctx.swarmDir);
  const def = cfg.agentMode === false ? null : fileDef;
  const family = modelFamily(o.model ?? def?.model);
  const args: string[] = [];
  const policy: LaunchPolicy = { args };

  if (def) {
    args.push("--agent", def.id);
    policy.agentDef = def.id;
    policy.agentVersion = def.version;
  }
  if (o.model) args.push("--model", o.model);

  const budget = o.budgetUsd ?? byAgent(cfg.budgetsUsd, agent) ?? byAgent(BUDGET_USD, agent) ?? cfg.defaultBudgetUsd ?? BUDGET_BY_MODEL[family];
  if (budget > 0) {
    args.push("--max-budget-usd", String(budget));
    policy.budgetUsd = budget;
  }
  const effort = byAgent(cfg.effort, agent) ?? byAgent(EFFORT, agent);
  if (effort) {
    args.push("--effort", effort);
    policy.effort = effort;
  }
  if (cfg.fallback !== false) {
    policy.fallbackModel = FALLBACK[family];
    args.push("--fallback-model", policy.fallbackModel);
  }
  // Per-machine prompt sections (cwd, git status…) move out of the system prompt,
  // so runs share one cached prefix.
  args.push("--exclude-dynamic-system-prompt-sections");
  if (cfg.projectSettingsOnly !== false) args.push("--setting-sources", "project");
  if (cfg.strictMcp !== false) {
    // The servers follow the agent's own tool list even when it is not started with --agent.
    const { notes, ...plan } = mcpPlan(full, fileDef, agent, o.capabilities);
    policy.mcp = plan;
    if (notes.length) policy.connectorNotes = notes;
    args.push("--strict-mcp-config", "--mcp-config", plannedMcpConfig(full, policy.mcp));
  }
  if (!def && cfg.restrictJobTools !== false) {
    // Not started with --agent, so nothing else limits its tools. With a
    // definition that is merely not used (agentMode off) the list is that
    // definition's; an empty one there means "every tool", as it does for --agent.
    const plan = fileDef ? null : (policy.mcp ?? mcpPlan(full, null, agent, o.capabilities));
    const allow = fileDef ? fileDef.tools : [...(cfg.jobTools ?? JOB_TOOLS), ...(plan?.tools ?? [])];
    if (!fileDef || allow.length) {
      policy.toolAllowlist = [...new Set(allow)];
      // One argument: the option takes a list and would swallow what follows it.
      args.push("--allowedTools", policy.toolAllowlist.join(","));
    }
  }
  // Claude Code caps cost itself, so there is a wall-clock limit only when one is configured.
  const timeoutMs = runTimeoutMs(cfg, agent, true);
  if (timeoutMs) policy.timeoutMs = timeoutMs;
  return policy;
}

/**
 * The permission policy as Claude Code's permission mode. With a tool
 * allowlist, what is not on it is refused (`dontAsk`); without one the run
 * is started from an agent definition whose `tools:` is the allowlist, and
 * nothing asks (`bypassPermissions`) — nobody is there to answer.
 */
function renderGuard(_ctx: HarnessContext, o: { agent: string; toolAllowlist?: string[] }): GuardPlan {
  return o.toolAllowlist
    ? { args: ["--permission-mode", "dontAsk"], summary: ["permission mode dontAsk: a tool that is not on the run's allowlist is refused"] }
    : { args: ["--permission-mode", "bypassPermissions"], summary: ["permission mode bypassPermissions: the agent definition's tools: list is the allowlist; nothing asks for approval"] };
}

/** Tier → model from config `harnesses.claude-code.tiers`. Claude Code reports cost itself, so its price table is only informative. */
function models(cfg: Pick<SwarmConfig, "harnesses"> | null): HarnessModels {
  const c = cfg ?? DEFAULT_CONFIG;
  const own = c.harnesses && Object.hasOwn(c.harnesses, CLAUDE_CODE) ? c.harnesses[CLAUDE_CODE] : undefined;
  return {
    tiers: {
      fast: tierModel(c, CLAUDE_CODE, "fast", CLAUDE_TIER_MODELS),
      standard: tierModel(c, CLAUDE_CODE, "standard", CLAUDE_TIER_MODELS),
      reasoning: tierModel(c, CLAUDE_CODE, "reasoning", CLAUDE_TIER_MODELS),
    },
    prices: own?.prices ?? {},
  };
}

function explainPolicy(ctx: HarnessContext, agent: string, model?: string): PolicyExplanation {
  const full = readConfig(ctx.swarmDir);
  const cfg = full?.runs ?? {};
  const def = cfg.agentMode === false ? null : readAgentDef(ctx.repoDir, agent, full, ctx.swarmDir);
  const family = modelFamily(model ?? def?.model);
  const ownBudget = byAgent(cfg.budgetsUsd, agent);
  const builtinBudget = byAgent(BUDGET_USD, agent);
  const budget =
    ownBudget !== undefined
      ? { value: ownBudget, source: "config runs.budgetsUsd" }
      : builtinBudget !== undefined
        ? { value: builtinBudget, source: "built-in per-agent cap" }
        : cfg.defaultBudgetUsd !== undefined
          ? { value: cfg.defaultBudgetUsd, source: "config runs.defaultBudgetUsd" }
          : { value: BUDGET_BY_MODEL[family], source: `built-in ${family} default` };
  const effortV = byAgent(cfg.effort, agent) ?? byAgent(EFFORT, agent);
  const effort = effortV
    ? { value: effortV, source: byAgent(cfg.effort, agent) ? "config runs.effort" : "built-in leaf-job effort" }
    : { value: "default", source: "model default" };
  const policy = launchPolicy(ctx, { agent, model });
  const names = policy.mcp?.harnessServers ?? {};
  const mcp = policy.mcp ? policy.mcp.servers.map((id) => (Object.hasOwn(names, id) ? `${id} (server '${names[id]}' of Claude Code)` : id)) : ["(all user MCP servers)"];
  // The --mcp-config JSON is long; show the server names instead.
  const i = policy.args.indexOf("--mcp-config");
  const args = i >= 0 ? [...policy.args.slice(0, i + 1), `<${mcp.join(", ")}>`, ...policy.args.slice(i + 2)] : policy.args;
  return {
    family,
    model: model ?? def?.model ?? "inherit (account default)",
    budget,
    effort,
    fallbackModel: policy.fallbackModel ?? null,
    mcpServers: mcp,
    ...(policy.mcp?.capabilities ? { capabilities: policy.mcp.capabilities } : {}),
    ...(policy.mcp?.missing.length ? { missingCapabilities: policy.mcp.missing } : {}),
    ...(policy.toolAllowlist ? { toolAllowlist: policy.toolAllowlist } : {}),
    ...(policy.mcp?.unconnected.length ? { unconnectedServers: policy.mcp.unconnected } : {}),
    agentMode: cfg.agentMode !== false,
    args,
    version: def?.version ?? null,
    ...(policy.timeoutMs ? { timeoutMinutes: policy.timeoutMs / 60_000 } : {}),
  };
}

/**
 * Where the per-run MCP config files are written (0600, in a 0700 directory,
 * deleted when the run ends). Not under `.swarm/tmp`, which agents use as
 * their scratch space and may list or clear.
 */
export function mcpSecretsDir(swarmDir: string): string {
  return path.join(swarmDir, "run", "mcp");
}

/**
 * Whether a server's entry must stay off the command line: it refers to a
 * secret, or it has headers, an environment, arguments or a URL with a query
 * or user part — the places a credential is written, where one that the
 * config check did not recognise would otherwise show in the process list.
 */
function keepOffCommandLine(mcp: SwarmConfig["connectors"][string]["mcp"]): boolean {
  if (!mcp) return true; // a server the harness provides: its entry may hold anything
  const some = (o: object | undefined) => !!o && Object.keys(o).length > 0;
  return hasValueRefs(mcp) || some(mcp.headers) || some(mcp.env) || some(mcp.args) || (typeof mcp.url === "string" && /[?@]/.test(mcp.url));
}

/**
 * The run's flags with connector secrets filled in. When every server of the
 * run is a bare address or command the flags are returned as they are.
 * Otherwise (see keepOffCommandLine) the resolved MCP config is written to a
 * private file and `--mcp-config` is pointed at it, so the values appear
 * neither on the command line (visible in the process list) nor in anything
 * the registry records.
 */
function withResolvedMcp(ctx: HarnessContext, policy: LaunchPolicy, env: NodeJS.ProcessEnv): { args: string[]; cleanup?: string[] } {
  const at = policy.args.indexOf("--mcp-config");
  if (!policy.mcp?.servers.length || at < 0) return { args: policy.args };
  const cfg = readConfig(ctx.swarmDir);
  const connectors = cfg?.connectors ?? {};
  for (const id of policy.mcp.servers) {
    if (!Object.hasOwn(connectors, id) || !connectors[id].enabled) throw new Error(`connector '${id}' is no longer configured`);
    if (isHarnessProvided(connectors[id]) && connectors[id].harness !== CLAUDE_CODE) throw new Error(`connector '${id}' is provided by the harness '${connectors[id].harness}', not by Claude Code`);
  }
  if (!policy.mcp.servers.some((id) => keepOffCommandLine(connectors[id].mcp))) return { args: policy.args };
  const root = path.dirname(ctx.swarmDir);
  const entries: Record<string, unknown> = {};
  /**
   * Who stands behind each server name of the run's file. Several connectors may share one server of the harness (it
   * is one entry); anything else under one name is refused — the config check does that first, this catches a file
   * edited by hand.
   */
  const owner = new Map<string, { id: string; held: boolean; name: string }>();
  const claim = (name: string, id: string, held: boolean) => {
    const key = claudeServerKey(name);
    const other = owner.get(key);
    if (other && !(held && other.held && other.name === name)) {
      throw new Error(`connectors '${other.id}' and '${id}' would both be the MCP server '${key}' of this run — rename the connector the swarm declares, or switch one of the two off`);
    }
    owner.set(key, { id, held, name });
  };
  for (const id of policy.mcp.servers) {
    const c = connectors[id];
    if (isHarnessProvided(c)) {
      // The server stays the harness's own: the run is given the entry Claude Code has for it, under the same name,
      // so the strict list still holds for everything else and the sign-in the harness keeps for that name applies.
      const entry = harnessMcpEntry(ctx, c.server!, env);
      if (!entry) throw new Error(`connector '${id}': Claude Code has no MCP server named '${c.server}' in its configuration (user, project or local scope) any more`);
      claim(entry.name, id, true);
      entries[entry.name] = entry.raw;
    } else {
      claim(id, id, false);
      entries[id] = claudeServerEntry(resolveMcpServer(id, c, cfg!, { root }));
    }
  }
  const file = writePrivateMcpConfig(ctx.swarmDir, entries);
  return { args: [...policy.args.slice(0, at + 1), file, ...policy.args.slice(at + 2)], cleanup: [file] };
}

/** Write an `mcpServers` map to a private per-run file (0600, in a 0700 directory) and return its path. */
function writePrivateMcpConfig(swarmDir: string, mcpServers: Record<string, unknown>): string {
  const dir = mcpSecretsDir(swarmDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `${randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600, flag: "wx" });
  return file;
}

function buildCommand(ctx: HarnessContext, spec: CommandSpec): HarnessCommand {
  // `--agent` reads the rendered file: make sure it is the current render of the source.
  if (spec.policy.agentDef) ensureAgentFile(ctx.repoDir, readAgentDef(ctx.repoDir, spec.policy.agentDef, readConfig(ctx.swarmDir), ctx.swarmDir)?.rendered);
  const { args: policyArgs, cleanup } = withResolvedMcp(ctx, spec.policy, spec.baseEnv);
  return {
    ...(cleanup ? { cleanup } : {}),
    command: "claude",
    args: [
      "-p", spec.prompt + usageNotesBlock(spec.policy.connectorNotes ?? []),
      // With an allowlist, what is not on it is refused instead of everything being allowed.
      ...renderGuard(ctx, { agent: spec.policy.agentDef ?? "", toolAllowlist: spec.policy.toolAllowlist }).args,
      "--output-format", "stream-json",
      "--verbose",
      ...(spec.resumeSessionId ? ["--resume", spec.resumeSessionId, "--fork-session"] : []),
      "--session-id", spec.sessionId as string,
      ...policyArgs,
    ],
    // No agent-teams flag: specialists are separate runs started by the server
    // (../dispatch.ts) and hand off through the engine state, not by messaging.
    env: { ...spec.baseEnv },
  };
}

// ---------------------------------------------------------------------------
// stream-json log
// ---------------------------------------------------------------------------

/** Text of a tool_result's content (a string, or blocks whose text parts are joined). */
function resultText(content: unknown): string {
  return Array.isArray(content) ? content.map((x: any) => x?.text ?? "").join(" ") : String(content ?? "");
}

/** Usage of a final `result` event. */
function usageOf(ev: any): RunUsage {
  const u = ev.usage ?? {};
  const byModel: RunUsage["byModel"] = {};
  for (const [model, m] of Object.entries<any>(ev.modelUsage ?? {})) {
    byModel[model] = {
      inputTokens: m.inputTokens ?? 0,
      outputTokens: m.outputTokens ?? 0,
      cacheReadTokens: m.cacheReadInputTokens ?? 0,
      cacheWriteTokens: m.cacheCreationInputTokens ?? 0,
      costUsd: m.costUSD ?? 0,
    };
  }
  // modelUsage covers every model the session used (incl. subagents); prefer its sums.
  const models = Object.values(byModel);
  const sum = (k: keyof RunUsage["byModel"][string]) => models.reduce((a, m) => a + m[k], 0);
  const usage = models.length
    ? {
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens"),
        cacheReadTokens: sum("cacheReadTokens"),
        cacheWriteTokens: sum("cacheWriteTokens"),
      }
    : {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      };
  return {
    ...usage,
    totalTokens: usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    costUsd: typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : sum("costUsd"),
    turns: ev.num_turns,
    durationMs: ev.duration_ms,
    byModel,
  };
}

/** Tokens of one assistant message, when the line carries them. */
function messageUsage(u: any): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | undefined {
  if (!u || typeof u !== "object") return undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    inputTokens: n(u.input_tokens),
    outputTokens: n(u.output_tokens),
    cacheReadTokens: n(u.cache_read_input_tokens),
    cacheWriteTokens: n(u.cache_creation_input_tokens),
  };
}

const short = (v: unknown, max = 300): string => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v)).slice(0, max);

/** One parsed stream-json event → normalised events. */
function normalise(ev: any): RunEvent[] {
  const base = {
    parentId: (ev.parent_tool_use_id ?? null) as string | null,
    ts: typeof ev.timestamp === "string" ? (ev.timestamp as string) : undefined,
  };
  if (ev.type === "system") {
    if (ev.subtype === "init") return [{ ...base, type: "session.started", model: ev.model, sessionId: ev.session_id }];
    if (ev.subtype === "task_started" && ev.subagent_type && ev.tool_use_id) {
      return [{
        ...base,
        type: "subagent.started",
        toolCallId: ev.tool_use_id,
        taskId: ev.task_id,
        agent: ev.subagent_type,
        description: ev.description,
        prompt: ev.prompt,
      }];
    }
    if (ev.subtype === "task_notification") {
      return [{
        ...base,
        type: "subagent.ended",
        toolCallId: ev.tool_use_id,
        status: ev.status,
        summary: ev.summary,
        usage: ev.usage
          ? { totalTokens: ev.usage.total_tokens, toolUses: ev.usage.tool_uses, durationMs: ev.usage.duration_ms }
          : undefined,
      }];
    }
    // Beside the conversation: hooks, retries after an API error, a compacted context.
    if (typeof ev.subtype === "string" && /^hook/.test(ev.subtype)) {
      return [{ ...base, type: "annotation", kind: "hook", text: [ev.hook_event ?? ev.hook_name ?? ev.subtype, short(ev.stderr || ev.stdout || ev.output)].filter(Boolean).join(": ") }];
    }
    if (ev.subtype === "api_retry") {
      return [{ ...base, type: "annotation", kind: "retry", text: `API retry${typeof ev.attempt === "number" ? ` ${ev.attempt}` : ""}${ev.error ? `: ${short(ev.error)}` : ""}` }];
    }
    if (ev.subtype === "compact_boundary") return [{ ...base, type: "annotation", kind: "compaction", text: "context compacted" }];
    return [];
  }
  if (ev.type === "rate_limit_event") {
    const info = ev.rate_limit_info ?? {};
    return [{ ...base, type: "annotation", kind: "rate-limit", text: `rate limit ${short(info.status ?? "reported")}${info.rateLimitType ? ` (${short(info.rateLimitType)})` : ""}` }];
  }
  if (ev.type === "stream_event") {
    const d = ev.event?.delta;
    return ev.event?.type === "content_block_delta" && d?.type === "text_delta" && typeof d.text === "string" ? [{ ...base, type: "message.delta", text: d.text }] : [];
  }
  if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
    const usage = messageUsage(ev.message.usage);
    const out: RunEvent[] = [{
      ...base,
      type: "turn",
      role: "assistant",
      model: ev.message.model,
      ...(typeof ev.message.id === "string" ? { messageId: ev.message.id } : {}),
      ...(typeof ev.message.stop_reason === "string" ? { stopReason: ev.message.stop_reason } : {}),
      ...(usage ? { usage } : {}),
    }];
    for (const b of ev.message.content) {
      if (b?.type === "text" && typeof b.text === "string") {
        out.push({ ...base, type: "message", text: b.text });
      } else if (b?.type === "thinking" && typeof b.thinking === "string") {
        out.push({ ...base, type: "thinking", text: b.thinking });
      } else if (b?.type === "tool_use") {
        out.push({
          ...base,
          type: "tool.call",
          id: b.id,
          name: b.name,
          input: b.input,
          subagent: DISPATCH_TOOLS.has(b.name)
            ? { agent: b.input?.subagent_type, description: b.input?.description, prompt: b.input?.prompt }
            : undefined,
        });
      }
    }
    return out;
  }
  if (ev.type === "user" && Array.isArray(ev.message?.content)) {
    const meta = ev.tool_use_result;
    const out: RunEvent[] = [{ ...base, type: "turn", role: "user" }];
    for (const b of ev.message.content) {
      if (b?.type !== "tool_result") continue;
      out.push({
        ...base,
        type: "tool.result",
        toolCallId: b.tool_use_id,
        text: resultText(b.content),
        isError: !!b.is_error,
        background: !!(meta?.isAsync || meta?.status === "async_launched"),
        resolvedModel: meta?.resolvedModel || undefined,
      });
    }
    return out;
  }
  if (ev.type === "result") {
    const denials: RunEvent[] = (Array.isArray(ev.permission_denials) ? ev.permission_denials : []).map((d: any) => ({
      ...base,
      type: "annotation" as const,
      kind: "permission-denial" as const,
      text: `refused: ${short(d?.tool_name ?? "tool")}`,
      ...(typeof d?.tool_use_id === "string" ? { toolCallId: d.tool_use_id } : {}),
    }));
    return [
      ...denials,
      {
        ...base,
        type: "run.ended",
        isError: !!ev.is_error,
        result: typeof ev.result === "string" ? ev.result : undefined,
        subtype: ev.subtype,
        errors: Array.isArray(ev.errors) ? ev.errors : undefined,
        usage: usageOf(ev),
        ...(typeof ev.duration_api_ms === "number" ? { durationApiMs: ev.duration_api_ms } : {}),
      },
    ];
  }
  return [];
}

function parseLine(line: string): RunEvent[] {
  const t = line.trim();
  if (!t) return [];
  let ev: any;
  try {
    ev = JSON.parse(t);
  } catch {
    return []; // non-JSON (stderr noise)
  }
  return ev && typeof ev === "object" ? normalise(ev) : [];
}

/** A substring every line that can yield the event type contains — lets parseLog skip the rest unparsed. */
const NEEDLE: Partial<Record<RunEventType, string>> = {
  "tool.call": '"type":"tool_use"',
  "tool.result": '"type":"tool_result"',
  "run.ended": '"type":"result"',
};

function parseLog(raw: string, opts?: { only?: RunEventType[] }): RunEvent[] {
  const only = opts?.only;
  const needles = only?.map((t) => NEEDLE[t]);
  const prefilter = needles && needles.every(Boolean) ? (needles as string[]) : null;
  const out: RunEvent[] = [];
  for (const line of raw.split("\n")) {
    if (prefilter && !prefilter.some((n) => line.includes(n))) continue;
    for (const e of parseLine(line)) {
      if (!only || only.includes(e.type)) out.push(e);
    }
  }
  return out;
}

/** The raw text of the LAST `result` line of a log, or a reason there is none. */
function lastResultLine(logFile: string): { line: string } | { missing: "log" | "result" } {
  let raw: string;
  try {
    raw = fs.readFileSync(logFile, "utf8");
  } catch {
    return { missing: "log" };
  }
  const at = raw.lastIndexOf('"type":"result"');
  if (at < 0) return { missing: "result" };
  const start = raw.lastIndexOf("\n", at) + 1;
  const end = raw.indexOf("\n", at);
  return { line: raw.slice(start, end < 0 ? undefined : end) };
}

/**
 * How a finished run ended, from its stream-json log: `done` (final result,
 * success), `failed` (final result with a task error) or `interrupted` (no
 * final result, or a transient error).
 */
function classifyEnd(logFile: string): RunEnd {
  let raw = "";
  try {
    raw = fs.readFileSync(logFile, "utf8");
  } catch {
    return { status: "interrupted", reason: "no log (never started?)" };
  }
  const at = raw.lastIndexOf('"type":"result"');
  if (at < 0) {
    const tail = raw.slice(-4000);
    const hint = /ENOSPC|no space left/i.test(tail) ? " — disk full" : "";
    return { status: "interrupted", reason: `no final result (killed, crashed or cut off)${hint}` };
  }
  const start = raw.lastIndexOf("\n", at) + 1;
  const end = raw.indexOf("\n", at);
  let ev: any;
  try {
    ev = JSON.parse(raw.slice(start, end < 0 ? undefined : end));
  } catch {
    return { status: "interrupted", reason: "unreadable final result" };
  }
  if (!ev.is_error) return { status: "done" };
  // A budget cap is a deliberate stop, not a transient error: don't auto-resume into the same cap.
  if (ev.subtype === "error_max_budget_usd") {
    const detail = Array.isArray(ev.errors) && ev.errors[0] ? String(ev.errors[0]) : "budget cap reached";
    return { status: "failed", reason: `${detail} — raise runs.budgetsUsd in .swarm/config.json if this run needs more` };
  }
  const reason = String(
    typeof ev.result === "string" && ev.result
      ? ev.result
      : Array.isArray(ev.errors) && ev.errors[0]
        ? ev.errors[0]
        : ev.subtype ?? "error",
  ).slice(0, 300);
  return { status: TRANSIENT_RE.test(reason) ? "interrupted" : "failed", reason };
}

/** Read the LAST `result` event of a stream-json log and normalize its usage. */
function readUsage(logFile: string): RunUsage | undefined {
  const last = lastResultLine(logFile);
  if (!("line" in last)) return undefined;
  let ev: any;
  try {
    ev = JSON.parse(last.line);
  } catch {
    return undefined;
  }
  return usageOf(ev);
}

/** The final `result` text of a run log (cheap: only the last result line is parsed). */
function finalResult(logFile: string): string | undefined {
  const last = lastResultLine(logFile);
  if (!("line" in last)) return undefined;
  try {
    const ev = JSON.parse(last.line);
    return typeof ev.result === "string" && ev.result ? ev.result : undefined;
  } catch {
    return undefined;
  }
}

/** Whether Claude Code still has the session transcript `--resume` needs. */
function canResume(ctx: HarnessContext, sessionId: string): boolean {
  const base = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  const slug = ctx.repoDir.replace(/[^A-Za-z0-9]/g, "-");
  return fs.existsSync(path.join(base, "projects", slug, `${sessionId}.jsonl`));
}

// ---------------------------------------------------------------------------
// MCP servers Claude Code itself has (connectors with source "harness")
// ---------------------------------------------------------------------------

/** One server of Claude Code's own configuration, as it wrote it (see ./mcp-discovery.ts). */
function harnessMcpEntry(ctx: HarnessContext, server: string, env: NodeJS.ProcessEnv): HarnessMcpEntry | null {
  return readClaudeMcpEntries({ env, repoDir: ctx.repoDir }).entries.find((e) => e.name === server) ?? null;
}

const LIST_TIMEOUT_MS = 60_000;

/**
 * The servers in Claude Code's configuration files (user, project and local
 * scope). With `probe`, `claude mcp list` is run as well: it adds each
 * server's connection state and the servers that are in no file, at the
 * price of connecting to every one of them.
 */
function discoverMcpServers(ctx: HarnessContext, o: { env: NodeJS.ProcessEnv; probe?: boolean }): Promise<HarnessMcpDiscovery> {
  const files = readClaudeMcpEntries({ env: o.env, repoDir: ctx.repoDir });
  const cli = o.probe ? findOnPath("claude", o.env) : undefined;
  if (!o.probe) return Promise.resolve(claudeDiscovery(CLAUDE_CODE, files));
  if (!cli) return Promise.resolve({ ...claudeDiscovery(CLAUDE_CODE, files), note: "the claude CLI is not on PATH: only its configuration files were read" });
  return new Promise((resolve) => {
    execFile(cli, ["mcp", "list"], { env: o.env, cwd: ctx.repoDir, timeout: LIST_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const listed = parseClaudeMcpList(String(stdout ?? ""));
      if (err && !listed.length) resolve({ ...claudeDiscovery(CLAUDE_CODE, files), note: `claude mcp list gave no answer (${err.killed ? `nothing within ${LIST_TIMEOUT_MS / 1000}s` : "it failed"}): only the configuration files were read` });
      else resolve(claudeDiscovery(CLAUDE_CODE, files, listed));
    });
  });
}

/** What the listing invocation is asked: nothing that needs a tool. */
const LIST_PROMPT = "Reply with the single word: ok";

/**
 * Listing a server's tools through Claude Code: one `claude -p` given only
 * that server (the same strict list and the same entry a run gets), with no
 * built-in tools, on the fast tier and with a small cost cap. The first line
 * of its stream-json output (`system`/`init`) names every tool of the
 * session and the state of each MCP server; the invocation is stopped as
 * soon as that line is read.
 *
 * Written from the output format the adapter already reads; not confirmed
 * against a server whose sign-in the CLI holds (no model run was allowed
 * where this was written).
 */
const toolLister: HarnessToolLister = {
  costNote:
    "Starts Claude Code once with only this server and no other tool, on the fast tier with a cost cap of $0.05, and stops it as soon as it has reported its tools. At most one short model call; usually it is stopped before one is made.",
  verified: false,
  command(ctx, o) {
    const entry = harnessMcpEntry(ctx, o.server, o.env);
    if (!entry) throw new Error(`Claude Code has no MCP server named '${o.server}' in its configuration (user, project or local scope)`);
    const file = writePrivateMcpConfig(ctx.swarmDir, { [entry.name]: entry.raw });
    const fast = models(readConfig(ctx.swarmDir)).tiers.fast;
    return {
      command: "claude",
      args: [
        "-p", LIST_PROMPT,
        "--output-format", "stream-json",
        "--verbose",
        "--tools", "",
        "--permission-mode", "dontAsk",
        "--setting-sources", "project",
        "--max-budget-usd", "0.05",
        ...(fast ? ["--model", fast] : []),
        "--strict-mcp-config", "--mcp-config", file,
      ],
      env: { ...o.env },
      cleanup: [file],
    };
  },
  parse(output, server): HarnessToolListing {
    const key = claudeServerKey(server);
    const prefix = `mcp__${key}__`;
    let ended = false;
    let init: any;
    for (const line of output.split("\n")) {
      if (!line.includes('"type"')) continue;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev?.type === "system" && ev.subtype === "init") init = ev;
      else if (ev?.type === "result") ended = true;
    }
    if (!init) return { done: ended, tools: [], ...(ended ? { error: "Claude Code ended without reporting its tools" } : {}) };
    const tools = (Array.isArray(init.tools) ? init.tools : [])
      .filter((t: unknown): t is string => typeof t === "string" && t.startsWith(prefix) && t.length > prefix.length)
      .map((t: string) => ({ name: t.slice(prefix.length) }));
    const status = (Array.isArray(init.mcp_servers) ? init.mcp_servers : []).find((s: any) => s?.name === server || claudeServerKey(String(s?.name ?? "")) === key)?.status;
    if (tools.length) return { done: true, tools };
    const why =
      status === "needs-auth"
        ? `Claude Code is not signed in to '${server}' — sign in there (claude mcp login), then list again`
        : status === "failed"
          ? `Claude Code could not connect to '${server}'`
          : status === "pending"
            ? `'${server}' was still connecting when Claude Code reported its tools`
            : status === "connected"
              ? `'${server}' is connected in Claude Code but has no tools`
              : `Claude Code did not report a server named '${server}'`;
    return { done: true, tools: [], error: why };
  },
};

const capabilities: HarnessCapabilities = {
  subagents: true,
  agentTeams: true,
  resume: true,
  forkOnResume: true,
  callerSessionId: true,
  budgetCap: true,
  fallbackModel: true,
  effort: true,
  agentDefinitions: true,
  strictMcp: true,
  settingsIsolation: true,
  hooks: true,
  reportsCost: true,
  toolAllowlist: true,
  mcpToolAllowlist: true,
};

export const claudeCodeAdapter: HarnessAdapter = {
  id: CLAUDE_CODE,
  displayName: "Claude Code",
  capabilities,
  detect(env = process.env) {
    const file = findOnPath("claude", env);
    return { available: !!file, path: file };
  },
  models,
  renderGuard,
  newSessionId: () => randomUUID(),
  hasAgentDefinition: (ctx, agent) => readAgentDef(ctx.repoDir, agent, readConfig(ctx.swarmDir), ctx.swarmDir) !== null,
  renderAgent: (ctx, agent) => readAgentDef(ctx.repoDir, agent, readConfig(ctx.swarmDir), ctx.swarmDir)?.rendered ?? null,
  launchPolicy,
  explainPolicy,
  buildCommand,
  toolId,
  parseToolId,
  serverKey: claudeServerKey,
  renderMcpConfig,
  discoverMcpServers,
  harnessMcpEntry,
  toolLister,
  parseLine,
  parseLog,
  classifyEnd,
  readUsage,
  finalResult,
  canResume,
  cancel: terminateProcessGroup,
};
