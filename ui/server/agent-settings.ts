/**
 * Agent Settings — every agent's configuration in one place, with versioned
 * edits and cost/cache figures per prompt version.
 *
 *   GET  /api/agent-settings                      → { agents: AgentSummary[], global: GlobalInsights, since }
 *   GET  /api/agent-settings/:name                → AgentDetail (prompt, tools, launch policy, versions, tool use, insights)
 *   GET  /api/agent-settings/:name/versions/:v    → { version, content, source }
 *   PUT  /api/agent-settings/:name                ← { content, note? }   save a new version of the agent's canonical source
 *   POST /api/agent-settings/:name/restore        ← { version, note? }   make an earlier version current (saved as a new version)
 *   PATCH /api/agent-settings/:name/launch        ← { effort?, budgetUsd? } (null clears) → config runs.* (via engine/config.ts saveConfig)
 *
 * The definitions are the canonical, harness-neutral sources (agents/<id>.md
 * and the agents of the enabled packs — engine/agents.ts): frontmatter with a
 * model tier, abilities and capabilities, and a body with {{placeholders}}.
 * What a harness actually runs is rendered from them; the detail carries that
 * render per registered harness (`rendered`) and as one inline prompt
 * (`inline`). A save is validated as a canonical definition (tier, abilities,
 * capabilities, placeholders — not model or tool names) and the harness files
 * are rendered again.
 *
 * Versioning: a version is the sha256 (12 hex) of the canonical file. Every save or
 * restore snapshots the outgoing and incoming content under
 * .swarm/agent-versions/<name>/<version>.md with an index (savedAt, note).
 * Runs record `agentVersion` at launch (runs.ts), so stats group by version.
 * Git history of the file is listed too (read-only).
 *
 * Insights are deterministic rules over the definition, the launch policy and
 * the last 30 days of runs (cache reuse, cache writes per run, prompt size,
 * tools never used in recent logs, model/effort fit, budget stops, verbose
 * output, hard-coded literals that could become parameters).
 */
import {
  ABILITIES,
  allCapabilities,
  loadSources,
  parseAgentDefinition,
  renderInlinePrompt,
  type AgentDefinition,
  type Pack,
} from "../../engine/agents.ts";
import { agentIdForms } from "../../engine/agents.ts";
import { canonicalAgentId, lifecycleOfConfig } from "../../engine/config.ts";
import { stagesOfAgent } from "../../engine/lifecycle.ts";
import { DEFAULT_CONFIG, MODEL_TIERS, loadConfig, saveConfig, type ConnectorConfig, type SwarmConfig } from "../../engine/config.ts";
import { CAPABILITIES, connectedCapabilities, connectorServerName } from "../../engine/connectors.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { FastifyInstance } from "fastify";

import { connectorTool, getHarness, harnessOf, hasHarness, listHarnesses, type RenderedAgentFile } from "./harness/index.ts";
import { agentVersionOf, chooseHarness, explainPolicy as explainPolicyOn, harnessForAgent, type RunRecord } from "./runs.ts";

export interface AgentSettingsDeps {
  repoDir: string;
  swarmDir: string;
  /** All recorded runs (any order). */
  runs: () => RunRecord[];
  log: (msg: string) => void;
  /** Render the harness files again (after a definition was saved). */
  rerender?: () => void;
  /** Environment the runs are started with: harness CLIs are looked up on its PATH (default: the server's). */
  env?: NodeJS.ProcessEnv;
}

const NAME_RE = /^[a-z0-9-]{1,64}$/;
const DAYS = 30;

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

interface ParsedDef {
  name: string;
  /** Absolute path of the canonical source. */
  file: string;
  raw: string;
  frontmatter: Record<string, string>;
  body: string;
  description: string;
  /** The model the tier maps to on the default harness. */
  model?: string;
  /** The tools it is limited to on the default harness, in that harness's naming. */
  tools: string[];
  version: string;
  mtime: string;
  def: AgentDefinition;
  /** The definition rendered for the default harness; null when that harness cannot render it. */
  rendered: RenderedAgentFile | null;
}

/** The launch policy of an agent on the harness that would run it now. */
function explainPolicy(d: AgentSettingsDeps, agent: string) {
  return explainPolicyOn(d.swarmDir, d.repoDir, agent, undefined, harnessForAgent(d.swarmDir, d.repoDir, d.env ?? process.env, agent));
}

/**
 * Which harness runs the agent and why: the configured order, the one chosen,
 * what it falls back to, and what was passed over (not installed, lacks
 * something the agent needs).
 */
function harnessChoice(d: AgentSettingsDeps, def: ParsedDef) {
  const sel = chooseHarness(d.swarmDir, d.repoDir, d.env ?? process.env, def.name);
  const id = sel.harness ?? sel.notInstalled ?? getHarness().id;
  const adapter = getHarness(id);
  const perAgent = configOf(d).harness.agents;
  const own = perAgent && Object.hasOwn(perAgent, def.name) ? perAgent[def.name] : undefined;
  return {
    id,
    displayName: adapter.displayName,
    /** false = its CLI is not installed: a launch would fail. */
    available: !!sel.harness,
    chain: sel.chain,
    fallbacks: sel.fallbacks,
    skipped: sel.skipped,
    ...(sel.refusal ? { refusal: sel.refusal } : {}),
    /** Where the first choice comes from. */
    source: own?.harness ? "config harness.agents" : def.def.harness ? "the agent definition" : "config harness.default",
    capabilities: adapter.capabilities,
  };
}

/** The swarm config, or the defaults when it cannot be read. */
function configOf(d: AgentSettingsDeps): SwarmConfig {
  try {
    return loadConfig({ root: path.dirname(d.swarmDir) });
  } catch {
    return DEFAULT_CONFIG;
  }
}

/** The frontmatter as flat text fields, for display ("capabilities.required: …"). */
function flatFrontmatter(def: AgentDefinition): Record<string, string> {
  const out: Record<string, string> = { id: def.id, description: def.description, tier: def.tier };
  if (def.stages.length) out.stage = def.stages.join(", ");
  if (def.job) out.job = def.job;
  out.abilities = def.abilities.join(", ");
  if (def.capabilities.required.length) out["capabilities.required"] = def.capabilities.required.join(", ");
  if (def.capabilities.optional.length) out["capabilities.optional"] = def.capabilities.optional.join(", ");
  out.onMissing = def.onMissing;
  if (def.harness) out.harness = def.harness;
  if (def.fallbacks.length) out.fallbacks = def.fallbacks.join(", ");
  return out;
}

function renderFor(d: AgentSettingsDeps, harness: string | undefined, id: string): RenderedAgentFile | null {
  try {
    return getHarness(harness).renderAgent({ swarmDir: d.swarmDir, repoDir: d.repoDir }, id);
  } catch {
    return null;
  }
}

function toParsed(d: AgentSettingsDeps, def: AgentDefinition): ParsedDef {
  const rendered = renderFor(d, undefined, def.id);
  let mtime = "";
  try {
    mtime = fs.statSync(def.file).mtime.toISOString();
  } catch {
    /* removed meanwhile */
  }
  return {
    name: def.id,
    file: def.file,
    raw: def.raw,
    frontmatter: flatFrontmatter(def),
    body: def.body,
    description: def.description,
    model: rendered?.model,
    tools: rendered?.tools ?? [],
    version: def.version,
    mtime,
    def,
    rendered,
  };
}

/** Every agent with a canonical source: the core ones and those of the enabled packs. */
function readDefs(d: AgentSettingsDeps): ParsedDef[] {
  return loadSources(d.repoDir, configOf(d))
    .agents.slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((def) => toParsed(d, def));
}

function readDef(d: AgentSettingsDeps, name: string): ParsedDef | null {
  if (!NAME_RE.test(name)) return null;
  const id = canonicalAgentId(name); // an agent's earlier id still opens it
  const def = loadSources(d.repoDir, configOf(d)).agents.find((a) => a.id === id);
  return def ? toParsed(d, def) : null;
}

/** Rough token count (≈ 4 chars/token for English prose + code). */
const approxTokens = (s: string) => Math.round(s.length / 4);

export interface ToolGroup {
  group: string;
  tools: string[];
}

/** The part of a tool id after the MCP server prefix (the id itself for a built-in tool). */
function shortTool(id: string): string {
  return getHarness().parseToolId(id)?.tool ?? id;
}

/** The other ids a tool goes by on its server, per the connector's `toolAliases` (prefix ↔ prefix). */
export function toolAliasesOf(toolId: string, connectors: Record<string, ConnectorConfig>): string[] {
  const harness = getHarness();
  const parsed = connectorTool(harness, connectors, toolId);
  const aliases = parsed && Object.hasOwn(connectors, parsed.server) ? connectors[parsed.server].toolAliases : undefined;
  if (!parsed || !aliases) return [];
  const out: string[] = [];
  const server = connectorServerName(parsed.server, connectors[parsed.server]);
  for (const [a, b] of Object.entries(aliases)) {
    if (!a || !b) continue;
    if (parsed.tool.startsWith(a)) out.push(harness.toolId(server, b + parsed.tool.slice(a.length)));
    if (parsed.tool.startsWith(b)) out.push(harness.toolId(server, a + parsed.tool.slice(b.length)));
  }
  return out;
}

/** The connectors of the swarm config; none when it cannot be read. */
function connectorsOf(d: AgentSettingsDeps): Record<string, ConnectorConfig> {
  try {
    return loadConfig({ root: path.dirname(d.swarmDir) }).connectors;
  } catch {
    return {};
  }
}

/**
 * Tools grouped by where they come from: built-in, then per connector. A
 * connector whose capability map spans several areas (a gateway) is split by
 * the area a tool serves ("gateway · tracker", "gateway · codehost"); a tool
 * it does not map is listed under "<connector> · other". A tool of an MCP
 * server that is not a connector is grouped as not connected.
 */
export function groupTools(tools: string[], connectors: Record<string, ConnectorConfig> = {}): ToolGroup[] {
  const groups = new Map<string, string[]>();
  const add = (g: string, t: string) => groups.set(g, [...(groups.get(g) ?? []), t]);
  const areaOf = (c: ConnectorConfig, tool: string) => Object.keys(c.capabilities).find((cap) => c.capabilities[cap].includes(tool))?.split(".")[0];
  for (const t of tools) {
    const parsed = connectorTool(getHarness(), connectors, t);
    if (!parsed) {
      add("Built-in", t);
      continue;
    }
    const c = Object.hasOwn(connectors, parsed.server) ? connectors[parsed.server] : undefined;
    if (!c) {
      add(`${parsed.server} (not a connector)`, parsed.tool);
      continue;
    }
    const areas = new Set(Object.keys(c.capabilities).map((cap) => cap.split(".")[0]));
    add(areas.size > 1 ? `${parsed.server} · ${areaOf(c, parsed.tool) ?? "other"}` : parsed.server, parsed.tool);
  }
  return [...groups.entries()].map(([group, ts]) => ({ group, tools: ts }));
}

// ---------------------------------------------------------------------------
// Stats from the run registry
// ---------------------------------------------------------------------------

export interface Stats {
  runs: number;
  measured: number;
  failed: number;
  budgetStops: number;
  costUsd: number;
  avgCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Share of input tokens served from cache. */
  cacheHitRatio: number;
  avgCacheWritePerRun: number;
  avgOutputPerRun: number;
  avgDurationMs: number;
  lastRunAt?: string;
  models: string[];
}

function statsOf(rs: RunRecord[]): Stats {
  const m = rs.filter((r) => r.usage);
  const t = (f: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd" | "durationMs") =>
    m.reduce((a, r) => a + (((r.usage as any)?.[f] as number) ?? 0), 0);
  const inp = t("inputTokens");
  const cr = t("cacheReadTokens");
  const cw = t("cacheWriteTokens");
  const cost = t("costUsd");
  return {
    runs: rs.length,
    measured: m.length,
    failed: rs.filter((r) => r.status === "failed").length,
    budgetStops: rs.filter((r) => /budget/i.test(r.endReason ?? "")).length,
    costUsd: cost,
    avgCostUsd: m.length ? cost / m.length : 0,
    inputTokens: inp,
    outputTokens: t("outputTokens"),
    cacheReadTokens: cr,
    cacheWriteTokens: cw,
    cacheHitRatio: cr + cw + inp ? cr / (cr + cw + inp) : 0,
    avgCacheWritePerRun: m.length ? cw / m.length : 0,
    avgOutputPerRun: m.length ? t("outputTokens") / m.length : 0,
    avgDurationMs: m.length ? t("durationMs") / m.length : 0,
    lastRunAt: rs.map((r) => r.startedAt).sort().at(-1),
    models: [...new Set(m.flatMap((r) => Object.keys((r.usage as any)?.byModel ?? {})))],
  };
}

function recentRuns(d: AgentSettingsDeps, agent?: string): RunRecord[] {
  const since = new Date(Date.now() - DAYS * 86_400_000).toISOString();
  return d.runs().filter((r) => r.status !== "running" && r.startedAt >= since && (!agent || r.agent === agent));
}

// ---------------------------------------------------------------------------
// Tool use from run logs (the harness adapter's normalised events)
// ---------------------------------------------------------------------------

/** Count tool-call names in the last `limit` logs of an agent. */
function toolUse(rs: RunRecord[], limit = 15): { runsScanned: number; counts: Record<string, number> } {
  const counts: Record<string, number> = {};
  let scanned = 0;
  for (const r of [...rs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit)) {
    let text: string;
    try {
      const st = fs.statSync(r.logFile);
      if (st.size > 40 * 1024 * 1024) continue;
      text = fs.readFileSync(r.logFile, "utf8");
    } catch {
      continue;
    }
    scanned++;
    for (const e of harnessOf(r).parseLog(text, { only: ["tool.call"] })) {
      if (e.type === "tool.call" && e.name) counts[e.name] = (counts[e.name] ?? 0) + 1;
    }
  }
  return { runsScanned: scanned, counts };
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

interface VersionEntry {
  version: string;
  savedAt: string;
  note?: string;
  source: "saved" | "baseline" | "restored";
}

/** Where an agent's saved versions are kept: under its canonical id, whatever id it is asked for by. */
function versionsDir(d: AgentSettingsDeps, name: string): string {
  return path.join(d.swarmDir, "agent-versions", canonicalAgentId(name));
}

/** That directory plus the ones of the agent's earlier ids (versions saved before a rename), oldest ids first. */
function versionDirs(d: AgentSettingsDeps, name: string): string[] {
  const [canonical, ...earlier] = agentIdForms(name);
  return [...earlier, canonical].map((id) => path.join(d.swarmDir, "agent-versions", id));
}

/** The saved versions of an agent, those saved under an earlier id included. */
function readIndex(d: AgentSettingsDeps, name: string): VersionEntry[] {
  const out: VersionEntry[] = [];
  for (const dir of versionDirs(d, name)) {
    try {
      const idx = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
      if (Array.isArray(idx)) out.push(...idx);
    } catch {
      /* nothing saved under this id */
    }
  }
  return out;
}

/** The versions saved under the canonical id only: what `snapshot` rewrites. */
function readOwnIndex(d: AgentSettingsDeps, name: string): VersionEntry[] {
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(versionsDir(d, name), "index.json"), "utf8"));
    return Array.isArray(idx) ? idx : [];
  } catch {
    return [];
  }
}

function snapshot(d: AgentSettingsDeps, name: string, content: string, entry: Omit<VersionEntry, "version">): string {
  const version = agentVersionOf(content);
  const dir = versionsDir(d, name);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${version}.md`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, content);
  const idx = readOwnIndex(d, name).filter((e) => !(e.version === version && e.source === "baseline"));
  idx.push({ version, ...entry });
  fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(idx, null, 2));
  return version;
}

function gitLog(d: AgentSettingsDeps, rel: string, n = 10): Array<{ commit: string; date: string; subject: string }> {
  try {
    return execFileSync("git", ["-C", d.repoDir, "log", `-n${n}`, "--format=%h%x09%cI%x09%s", "--", rel], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [commit, date, subject] = l.split("\t");
        return { commit, date, subject };
      });
  } catch {
    return [];
  }
}

function versionContent(d: AgentSettingsDeps, name: string, v: string): { content: string; source: string } | null {
  if (!/^[0-9a-f]{7,40}$/.test(v)) return null;
  for (const dir of versionDirs(d, name).reverse()) {
    const f = path.join(dir, `${v}.md`);
    if (fs.existsSync(f)) return { content: fs.readFileSync(f, "utf8"), source: "saved" };
  }
  try {
    const def = readDef(d, name);
    if (!def) return null;
    const content = execFileSync("git", ["-C", d.repoDir, "show", `${v}:${path.relative(d.repoDir, def.file).split(path.sep).join("/")}`], { encoding: "utf8" });
    return { content, source: "git" };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Insights (deterministic)
// ---------------------------------------------------------------------------

export interface Insight {
  code: string;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  /** Rough monthly saving when the rule can estimate it. */
  savingUsd?: number;
}

const ALWAYS_OK_TOOLS = new Set(["Bash", "Read", "ToolSearch", "Write", "Edit", "Grep", "Glob", "SendMessage", "Task"]);
const MECHANICAL = /(sync|poster|status|tracker|check|monitor)/;
const LITERALS: Array<{ code: string; re: RegExp; label: string; param: string }> = [
  { code: "swarm_root", re: /\/Users\/[^/\s`"]+\/[^\s`"]*|\/home\/[^/\s`"]+\/[^\s`"]*/g, label: "absolute path", param: "{{swarmRoot}} or {{reposRoot}}" },
  { code: "tool_id", re: /mcp__[A-Za-z0-9-]+__[A-Za-z0-9_-]*/g, label: "harness tool id (in prompt text)", param: "the capability id, e.g. `tracker.issue.get`" },
];

function literalHits(body: string) {
  return LITERALS.map((l) => ({ ...l, count: (body.match(l.re) ?? []).length })).filter((l) => l.count > 0);
}

export function insightsFor(def: ParsedDef, st: Stats, policy: ReturnType<typeof explainPolicyOn>, use: { runsScanned: number; counts: Record<string, number> } | null, connectors: Record<string, ConnectorConfig> = {}): Insight[] {
  const out: Insight[] = [];
  const promptTok = approxTokens(def.raw);
  const monthly = (st.costUsd * 30) / DAYS;

  if (st.measured >= 5 && st.cacheHitRatio < 0.8)
    out.push({
      code: "cache_reuse",
      severity: st.cacheHitRatio < 0.6 ? "high" : "medium",
      title: `Only ${Math.round(st.cacheHitRatio * 100)}% of input comes from the prompt cache`,
      detail:
        "Each run starts by writing its prefix (system prompt, tool schemas, agent prompt) to the cache. Runs further apart than the cache lifetime (about 5 minutes) pay that write again. Run them back to back where you can, keep the start of the launch prompt identical between runs, and put anything that varies (PR id, dates) at the end.",
    });
  if (st.measured >= 3 && st.avgCacheWritePerRun > 120_000)
    out.push({
      code: "cache_writes",
      severity: st.avgCacheWritePerRun > 300_000 ? "high" : "medium",
      title: `~${Math.round(st.avgCacheWritePerRun / 1000)}k tokens written to cache per run`,
      detail:
        "Cache writes cost 1.25× normal input. Most of it is the transcript growing as tool results arrive, so large tool outputs (full diffs, big JSON, log dumps) are the main driver. Use the compact CLI tools, limit fields and page sizes, and don't read whole files.",
      savingUsd: Math.round(monthly * 0.2),
    });
  if (promptTok > 3500)
    out.push({
      code: "prompt_size",
      severity: promptTok > 5000 ? "medium" : "low",
      title: `Prompt is ~${promptTok.toLocaleString()} tokens`,
      detail:
        "The prompt is cached, so the steady cost is low, but every cold start writes it again and a long prompt dilutes the important rules. Move reference material (examples, vocabularies) into CLI help or files the agent reads on demand.",
    });
  if (use && use.runsScanned >= 3) {
    // A server may expose the same tools under two prefixes (connectors.<id>.toolAliases): one used = both fine.
    const unused = def.tools.filter((t) => !ALWAYS_OK_TOOLS.has(t) && !use.counts[t] && !toolAliasesOf(t, connectors).some((a) => use.counts[a]));
    if (unused.length)
      out.push({
        code: "unused_tools",
        severity: unused.length >= 5 ? "medium" : "low",
        title: `${unused.length} tool${unused.length === 1 ? "" : "s"} unused in the last ${use.runsScanned} runs`,
        detail: `Every tool schema is part of each request's prefix, and with ToolSearch they load on demand anyway. Candidates to remove: ${unused
          .map(shortTool)
          .slice(0, 12)
          .join(", ")}${unused.length > 12 ? ", …" : ""}.`,
      });
  }
  if (use && use.runsScanned >= 3) {
    const heavy = Object.entries(use.counts)
      .map(([t, n]) => [t, n / use.runsScanned] as const)
      .filter(([t, per]) => per >= 15 && !["Bash", "Read"].includes(t))
      .sort((a, b) => b[1] - a[1]);
    if (heavy.length)
      out.push({
        code: "chatty_tool",
        severity: heavy[0][1] >= 25 ? "high" : "medium",
        title: `~${Math.round(heavy[0][1])} ${shortTool(heavy[0][0])} calls per run`,
        detail:
          "Every call's result stays in the transcript, so later turns re-send it: cache writes and output grow with each one. Fetch only what changed since the last run (compare updatedAt with the previous snapshot), ask for fewer fields, and batch where the tool allows it.",
        savingUsd: Math.round(monthly * 0.4),
      });
  }
  if (policy.unconnectedServers?.length)
    out.push({
      code: "unconnected_tools",
      severity: "medium",
      title: `Tools of ${policy.unconnectedServers.length === 1 ? "a server that is" : "servers that are"} not connected: ${policy.unconnectedServers.join(", ")}`,
      detail: "The tool list names an MCP server that is not an enabled connector, so runs start without those tools. Add or enable the connector in the config (connectors), or remove the tools.",
    });
  if (def.rendered?.missingRequired.length)
    out.push({
      code: "missing_capabilities",
      severity: "high",
      title: `Required ${def.rendered.missingRequired.length === 1 ? "capability" : "capabilities"} not connected: ${def.rendered.missingRequired.join(", ")}`,
      detail: `No enabled connector provides ${def.rendered.missingRequired.length === 1 ? "it" : "them"}, so the engine does not dispatch this agent (policy: ${def.def.onMissing}). Connect a service that does under Connectors.`,
    });
  if (def.rendered?.problems.length)
    out.push({ code: "render_problems", severity: "high", title: "The definition does not render cleanly", detail: def.rendered.problems.join(" · ") });
  const fam = policy.family;
  if (fam === "opus" && MECHANICAL.test(def.name) && st.runs >= 5)
    out.push({
      code: "model_fit",
      severity: "high",
      title: "A mechanical job on the reasoning tier",
      detail: "It follows fixed steps (fetch, transform, write through the CLI). Try tier standard, or fast with effort low.",
      savingUsd: Math.round(monthly * 0.7),
    });
  if (fam === "haiku" && st.runs >= 5 && st.failed / st.runs > 0.2)
    out.push({
      code: "model_too_small",
      severity: "medium",
      title: `${Math.round((st.failed / st.runs) * 100)}% of runs failed on the fast tier`,
      detail: "Retries and failed runs cost more than a bigger model. Try tier standard, or simplify the steps.",
    });
  if (!def.tools.includes("Task") && MECHANICAL.test(def.name) && policy.effort.value === "default")
    out.push({
      code: "no_effort",
      severity: "low",
      title: "Leaf job with default effort",
      detail: "Set effort low in config runs.effort. Mechanical jobs don't benefit from long thinking.",
    });
  if (st.measured >= 3 && st.avgOutputPerRun > 20_000)
    out.push({
      code: "verbose_output",
      severity: st.avgOutputPerRun > 40_000 ? "high" : "medium",
      title: `~${Math.round(st.avgOutputPerRun / 1000)}k output tokens per run`,
      detail:
        "Output is the most expensive token type. The usual causes are echoing large JSON back (writing a payload instead of building it with a script), long reasoning between steps, and long final reports. Ask for a one-line final report, build JSON with jq/python from tool output, and avoid restating data.",
      savingUsd: Math.round(monthly * 0.3),
    });
  if (st.budgetStops > 0)
    out.push({
      code: "budget_stops",
      severity: "high",
      title: `${st.budgetStops} run${st.budgetStops === 1 ? "" : "s"} stopped at the cost cap ($${policy.budget.value})`,
      detail: "A run stopped at the cap is wasted spend. Find what made it long (tool output, loops), or raise the cap if the work really is that big.",
    });
  if (st.runs === 0)
    out.push({ code: "idle", severity: "low", title: `No runs in the last ${DAYS} days`, detail: "Unused, or only dispatched inside another run (e.g. by the orchestrator)." });
  const lit = literalHits(def.body).filter((l) => l.count >= 2);
  if (lit.length)
    out.push({
      code: "parametrize",
      severity: "low",
      title: "Hard-coded values that could be parameters",
      detail: lit.map((l) => `${l.label} ×${l.count} → ${l.param}`).join(" · "),
    });
  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

// ---------------------------------------------------------------------------
// Rendered previews
// ---------------------------------------------------------------------------

/** What each registered harness would run for this definition with the current config. */
function renderedPreviews(d: AgentSettingsDeps, def: ParsedDef): Record<string, RenderedAgentFile | null> {
  return Object.fromEntries(listHarnesses().map((h) => [h.id, renderFor(d, h.id, def.name)]));
}

/** The generic render: the whole definition as one system prompt, tools named `<connector>/<tool>`. */
function inlinePreview(d: AgentSettingsDeps, def: ParsedDef): { prompt: string; problems: string[] } {
  const { prompt, rendered } = renderInlinePrompt(def.def, { root: d.repoDir, config: configOf(d), configRoot: path.dirname(d.swarmDir) });
  return { prompt, problems: rendered.problems };
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

function summarize(d: AgentSettingsDeps) {
  const defs = readDefs(d);
  const connectors = connectorsOf(d);
  const runs = recentRuns(d);
  const byAgent = new Map<string, RunRecord[]>();
  for (const r of runs) {
    const a = r.agent ?? "unknown";
    byAgent.set(a, [...(byAgent.get(a) ?? []), r]);
  }
  const agents = defs.map((def) => {
    const st = statsOf(byAgent.get(def.name) ?? []);
    const policy = explainPolicy(d, def.name);
    const insights = insightsFor(def, st, policy, null);
    return {
      name: def.name,
      description: def.description,
      model: def.model ?? null,
      tier: def.def.tier as string | null,
      pack: def.def.pack ?? null,
      family: policy.family,
      effort: policy.effort.value,
      budgetUsd: policy.budget.value,
      tools: def.tools.length,
      toolGroups: groupTools(def.tools, connectors).map((g) => ({ group: g.group, count: g.tools.length })),
      promptTokens: approxTokens(def.raw),
      version: def.version,
      mtime: def.mtime,
      hasDefinition: true,
      stats: st,
      insightCount: insights.length,
      topInsight: (insights[0]?.title ?? null) as string | null,
      topSeverity: (insights[0]?.severity ?? null) as Insight["severity"] | null,
    };
  });
  // Jobs that run without a definition (the launch prompt is the whole prompt: a module's pass, a coordinator job of earlier records).
  for (const [name, rs] of byAgent) {
    if (defs.some((x) => x.name === name)) continue;
    const st = statsOf(rs);
    agents.push({
      name,
      description: "Runs without an agent definition (the launch prompt is the whole prompt).",
      model: rs.find((r) => r.model)?.model ?? null,
      tier: null,
      pack: null,
      family: "opus",
      effort: rs.find((r) => r.effort)?.effort ?? "default",
      budgetUsd: rs.find((r) => r.budgetUsd)?.budgetUsd ?? 0,
      tools: 0,
      toolGroups: [],
      promptTokens: 0,
      version: "",
      mtime: "",
      hasDefinition: false,
      stats: st,
      insightCount: 0,
      topInsight: null,
      topSeverity: null,
    });
  }
  const all = statsOf(runs);
  // Literals repeated across agents → parameter candidates.
  const params = LITERALS.map((l) => {
    const hits = defs.map((def) => ({ agent: def.name, count: (def.body.match(l.re) ?? []).length })).filter((h) => h.count > 0);
    return { param: l.param, label: l.label, agents: hits.length, occurrences: hits.reduce((a, h) => a + h.count, 0) };
  }).filter((p) => p.agents > 0);
  return {
    since: new Date(Date.now() - DAYS * 86_400_000).toISOString(),
    agents: agents.sort((a, b) => b.stats.costUsd - a.stats.costUsd || a.name.localeCompare(b.name)),
    global: {
      stats: all,
      promptTokens: defs.reduce((a, x) => a + approxTokens(x.raw), 0),
      params,
    },
  };
}

function detail(d: AgentSettingsDeps, def: ParsedDef) {
  const rs = recentRuns(d, def.name);
  const st = statsOf(rs);
  const policy = explainPolicy(d, def.name);
  const use = toolUse(rs);
  // Make sure the current content is restorable even if it was edited outside the UI.
  const idx = readIndex(d, def.name);
  if (!idx.some((e) => e.version === def.version)) snapshot(d, def.name, def.raw, { savedAt: def.mtime, source: "baseline", note: "first seen in Agent Settings" });
  const byVersion = new Map<string, RunRecord[]>();
  for (const r of rs) byVersion.set(r.agentVersion ?? "untracked", [...(byVersion.get(r.agentVersion ?? "untracked") ?? []), r]);
  const versions = readIndex(d, def.name)
    .slice()
    .reverse()
    .map((e) => ({ ...e, current: e.version === def.version, stats: statsOf(byVersion.get(e.version) ?? []) }));
  const untracked = byVersion.get("untracked");
  return {
    name: def.name,
    description: def.description,
    file: path.relative(d.repoDir, def.file),
    pack: def.def.pack ?? null,
    tier: def.def.tier,
    // The stages the workflow gives it (config `workflow.stages`), not the hint in its file.
    stages: stagesOfAgent(lifecycleOfConfig(configOf(d)), def.def.id).map((st) => st.id),
    job: def.def.job ?? null,
    abilities: def.def.abilities,
    capabilities: def.def.capabilities,
    onMissing: def.def.onMissing,
    harness: def.def.harness ?? null,
    fallbacks: def.def.fallbacks,
    rendered: renderedPreviews(d, def),
    inline: inlinePreview(d, def),
    vocabulary: { tiers: MODEL_TIERS, abilities: Object.keys(ABILITIES), capabilities: Object.keys(CAPABILITIES) },
    raw: def.raw,
    body: def.body,
    frontmatter: def.frontmatter,
    model: def.model ?? null,
    tools: def.tools,
    toolGroups: groupTools(def.tools, connectorsOf(d)),
    toolUse: use,
    promptTokens: approxTokens(def.raw),
    bodyTokens: approxTokens(def.body),
    version: def.version,
    mtime: def.mtime,
    policy,
    /** The harness the policy above is for, and the agent's fallbacks. */
    harnessChoice: harnessChoice(d, def),
    stats: st,
    versions,
    untrackedStats: untracked ? statsOf(untracked) : null,
    git: gitLog(d, path.relative(d.repoDir, def.file)),
    insights: insightsFor(def, st, policy, use, connectorsOf(d)),
    literals: literalHits(def.body).map(({ code, label, param, count }) => ({ code, label, param, count })),
  };
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

/**
 * Why `content` cannot be saved as the canonical definition of `def`, or null
 * when it can. A definition names a tier, abilities and capabilities — never
 * a model or a tool — and every placeholder of it must resolve.
 */
export function validateContent(d: AgentSettingsDeps, def: { name: string; file: string; pack?: string }, content: string): string | null {
  if (typeof content !== "string" || content.length < 20) return "content must be the full agent file";
  if (content.length > 200_000) return "content is too large";
  const { def: parsed, problems } = parseAgentDefinition(content, def.file, def.pack);
  if (parsed.id && parsed.id !== def.name) return `frontmatter id must stay '${def.name}'`;
  if (problems.length) return problems[0];
  const cfg = configOf(d);
  const sources = loadSources(d.repoDir, cfg);
  const connected = connectedCapabilities(cfg.connectors);
  const packs: Pack[] = sources.packs;
  for (const c of allCapabilities(parsed.capabilities)) {
    if (c.endsWith(".*")) continue;
    const known = Object.hasOwn(CAPABILITIES, c) || Object.hasOwn(connected, c) || packs.some((p) => c.startsWith(`${p.name}.`));
    if (!known) return `unknown capability '${c}': it is neither in the vocabulary nor provided by a connector`;
  }
  for (const h of [...(parsed.harness ? [parsed.harness] : []), ...parsed.fallbacks]) if (!hasHarness(h)) return `unknown harness '${h}' (registered: ${listHarnesses().map((x) => x.id).join(", ")})`;
  const { rendered } = renderInlinePrompt(parsed, { root: d.repoDir, config: cfg, configRoot: path.dirname(d.swarmDir), packs });
  if (rendered.problems.length) return rendered.problems[0];
  return null;
}

/**
 * Launch overrides are kept under the agent's canonical id. An override set
 * under an earlier id (before a rename, or by hand) is the same setting: it
 * is removed whenever the setting is written or cleared, so the value shown
 * is always the one that was last chosen.
 */
function writeConfigRuns(d: AgentSettingsDeps, name: string, patch: { effort?: string | null; budgetUsd?: number | null }): void {
  const [id, ...earlier] = agentIdForms(name);
  const put = <T,>(map: Record<string, T | undefined>, value: T | null): void => {
    for (const old of earlier) delete map[old];
    if (value === null) delete map[id];
    else map[id] = value;
  };
  saveConfig(
    (cfg) => {
      const runs = (cfg.runs ??= {});
      if (patch.effort !== undefined) put((runs.effort ??= {}), patch.effort);
      if (patch.budgetUsd !== undefined) put((runs.budgetsUsd ??= {}), patch.budgetUsd);
      if (runs.effort && !Object.keys(runs.effort).length) delete runs.effort;
      if (runs.budgetsUsd && !Object.keys(runs.budgetsUsd).length) delete runs.budgetsUsd;
      if (!Object.keys(runs).length) delete cfg.runs;
    },
    { root: path.dirname(d.swarmDir) },
  );
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerAgentSettings(app: FastifyInstance, d: AgentSettingsDeps): Promise<void> {
  app.get("/api/agent-settings", async () => summarize(d));

  app.get<{ Params: { name: string } }>("/api/agent-settings/:name", async (req, reply) => {
    const def = readDef(d, req.params.name);
    if (!def) {
      reply.code(404);
      return { ok: false, error: `no agent definition '${req.params.name}'` };
    }
    return detail(d, def);
  });

  app.get<{ Params: { name: string; v: string } }>("/api/agent-settings/:name/versions/:v", async (req, reply) => {
    if (!NAME_RE.test(req.params.name)) {
      reply.code(400);
      return { ok: false, error: "bad agent name" };
    }
    const c = versionContent(d, req.params.name, req.params.v);
    if (!c) {
      reply.code(404);
      return { ok: false, error: "version not found" };
    }
    return { version: req.params.v, ...c };
  });

  app.put<{ Params: { name: string }; Body: { content?: unknown; note?: unknown } }>("/api/agent-settings/:name", async (req, reply) => {
    const def = readDef(d, req.params.name);
    if (!def) {
      reply.code(404);
      return { ok: false, error: `no agent definition '${req.params.name}'` };
    }
    const content = String(req.body?.content ?? "");
    const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 300) : undefined;
    const why = validateContent(d, { name: def.name, file: def.file, pack: def.def.pack }, content);
    if (why) {
      reply.code(400);
      return { ok: false, error: why };
    }
    if (agentVersionOf(content) === def.version) return { ok: true, version: def.version, unchanged: true };
    if (!readIndex(d, def.name).some((e) => e.version === def.version))
      snapshot(d, def.name, def.raw, { savedAt: def.mtime, source: "baseline" });
    const version = snapshot(d, def.name, content, { savedAt: new Date().toISOString(), source: "saved", note });
    fs.writeFileSync(def.file, content);
    d.rerender?.();
    d.log(`agent ${def.name} saved as ${version}${note ? ` (${note})` : ""}`);
    return { ok: true, version, previous: def.version };
  });

  app.post<{ Params: { name: string }; Body: { version?: unknown; note?: unknown } }>("/api/agent-settings/:name/restore", async (req, reply) => {
    const def = readDef(d, req.params.name);
    const v = String(req.body?.version ?? "");
    const c = def ? versionContent(d, def.name, v) : null;
    if (!def || !c) {
      reply.code(404);
      return { ok: false, error: "agent or version not found" };
    }
    const why = validateContent(d, { name: def.name, file: def.file, pack: def.def.pack }, c.content);
    if (why) {
      reply.code(409);
      return { ok: false, error: `that version can't be restored: ${why}` };
    }
    if (agentVersionOf(c.content) === def.version) return { ok: true, version: def.version, unchanged: true };
    if (!readIndex(d, def.name).some((e) => e.version === def.version))
      snapshot(d, def.name, def.raw, { savedAt: def.mtime, source: "baseline" });
    const version = snapshot(d, def.name, c.content, {
      savedAt: new Date().toISOString(),
      source: "restored",
      note: typeof req.body?.note === "string" ? req.body.note.slice(0, 300) : `restored ${v.slice(0, 12)}`,
    });
    fs.writeFileSync(def.file, c.content);
    d.rerender?.();
    d.log(`agent ${def.name} restored to ${version}`);
    return { ok: true, version, previous: def.version };
  });

  app.patch<{ Params: { name: string }; Body: { effort?: unknown; budgetUsd?: unknown } }>("/api/agent-settings/:name/launch", async (req, reply) => {
    const name = req.params.name;
    if (!NAME_RE.test(name)) {
      reply.code(400);
      return { ok: false, error: "bad agent name" };
    }
    const b = req.body ?? {};
    const patch: { effort?: string | null; budgetUsd?: number | null } = {};
    if (b.effort !== undefined) {
      if (b.effort !== null && !["low", "medium", "high", "xhigh", "max"].includes(String(b.effort))) {
        reply.code(400);
        return { ok: false, error: "effort must be low|medium|high|xhigh|max or null" };
      }
      patch.effort = b.effort === null ? null : String(b.effort);
    }
    if (b.budgetUsd !== undefined) {
      const n = Number(b.budgetUsd);
      if (b.budgetUsd !== null && (!Number.isFinite(n) || n < 0 || n > 200)) {
        reply.code(400);
        return { ok: false, error: "budgetUsd must be 0–200 (0 = no cap) or null" };
      }
      patch.budgetUsd = b.budgetUsd === null ? null : n;
    }
    if (patch.effort === undefined && patch.budgetUsd === undefined) {
      reply.code(400);
      return { ok: false, error: "nothing to change" };
    }
    writeConfigRuns(d, name, patch);
    d.log(`agent ${name} launch settings changed: ${JSON.stringify(patch)}`);
    return { ok: true, policy: explainPolicy(d, name) };
  });
}
