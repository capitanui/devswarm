/**
 * Canonical agent and command definitions, knowledge packs, and the renderer
 * that turns them into what a harness runs.
 *
 * Source of truth (in the swarm checkout):
 *
 *   agents/<id>.md              one agent: frontmatter + prompt body
 *   commands/<name>.md          one command: frontmatter + body
 *   packs/<pack>/pack.json      a knowledge pack (enabled in config `packs`)
 *   packs/<pack>/agents/        … its own agents
 *   packs/<pack>/commands/      … its own commands
 *   packs/<pack>/fragments/<agent id>/<section>.md
 *                               … text it adds to (or puts in place of a
 *                               section of) another agent's prompt
 *
 * A definition is harness-neutral. It names a model *tier*, local *abilities*
 * (shell, edit, …) and *capabilities* (engine/connectors.ts) instead of a
 * model, built-in tools and MCP tool names, and its body uses
 * `{{placeholders}}` for everything that depends on where the swarm runs.
 *
 * `renderAgent` resolves all of that against the config: values are filled
 * in, pack fragments are placed, capabilities are bound to the tools of the
 * enabled connectors, and a "Tools in this environment" section lists the
 * exact tool ids with the connectors' usage notes. The result is turned into
 * a harness file by a harness renderer (`renderClaudeAgentFile` for Claude
 * Code) or into one prompt by `renderInlinePrompt` for a harness without
 * agent files. Rendered files are build artefacts: `renderAll` writes them,
 * and nothing reads them back as a source.
 *
 * Everything here is deterministic and makes no network call.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  CAPABILITY_RE,
  DEFAULT_APP_NAME,
  MODEL_TIERS,
  STATUS_CATEGORIES,
  ephemeralEnvOf,
  lifecycleOfConfig,
  resolveProjects,
  statusMapOf,
  statusTargetText,
  trackerLabel,
  type ModelTier,
  type RepoConfig,
  type SwarmConfig,
} from "./config.js";
import { codeHostOf, slugify } from "./codehost.js";
import { parseAgentTriggers, type AgentTriggers } from "./automation.js";
import { AGENT_ALIASES, canonicalAgentId } from "./config.js";
import { heldBack, moduleFragmentDirs } from "./modules.js";
import {
  STAGE_ID_RE,
  hasStage,
  isIntakeStage,
  isSignoff,
  pullRequestStages,
  questionReturn,
  stageOf,
  stagesOfAgent,
  waitingStages,
  workStageOf,
  type Lifecycle,
  type StageDefinition,
} from "./lifecycle.js";
import { CAPABILITIES, connectedCapabilities, harnessConnectorProblems, neutralToolId, resolveCapabilities, type ResolvedCapabilities, type ToolIdFn } from "./connectors.js";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** What an agent may do on the machine it runs on, besides calling connector tools. */
export const ABILITIES = {
  shell: "Run shell commands.",
  read: "Read files.",
  search: "Search files by name and content.",
  edit: "Change existing files.",
  write: "Create files.",
  worktree: "Work in an isolated checkout of a repository.",
  subagents: "Hand part of the work to another agent inside the same run.",
} as const;
export type Ability = keyof typeof ABILITIES;

/** What the engine does with a stage whose agent lacks a required capability. */
export const MISSING_POLICIES = ["skip-stage", "degrade", "block"] as const;
export type MissingPolicy = (typeof MISSING_POLICIES)[number];

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export { AGENT_ALIASES, canonicalAgentId };

/** The id itself and every earlier id that resolves to it. */
export function agentIdForms(id: string): string[] {
  const canonical = canonicalAgentId(id);
  return [canonical, ...Object.keys(AGENT_ALIASES).filter((a) => AGENT_ALIASES[a] === canonical)];
}

/** Content hash of a definition's source: the agent's prompt version (12 hex of the sha256). */
export function sourceVersion(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

export type FrontmatterValue = string | Record<string, string>;

export interface Frontmatter {
  fields: Record<string, FrontmatterValue>;
  body: string;
  problems: string[];
}

/**
 * The frontmatter this format allows, and nothing more: `key: value` lines
 * between two `---` lines, one level of nesting (`key:` followed by lines
 * indented with two spaces), `#` comments. A list is written on one line,
 * comma-separated, with or without brackets.
 */
export function parseFrontmatter(raw: string): Frontmatter {
  const problems: string[] = [];
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(raw);
  if (!m) return { fields: {}, body: raw, problems: ["the file must start with a frontmatter block between two --- lines"] };
  const fields: Record<string, FrontmatterValue> = {};
  let open: string | null = null;
  for (const [i, line] of m[1].split("\n").entries()) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const nested = /^ {2}([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (nested && open !== null) {
      (fields[open] as Record<string, string>)[nested[1]] = nested[2].trim();
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!kv) {
      problems.push(`frontmatter line ${i + 2}: expected "key: value"`);
      continue;
    }
    if (Object.hasOwn(fields, kv[1])) problems.push(`frontmatter: "${kv[1]}" is set twice`);
    const value = kv[2].trim();
    if (value === "") {
      fields[kv[1]] = {};
      open = kv[1];
    } else {
      fields[kv[1]] = value;
      open = null;
    }
  }
  return { fields, body: m[2], problems };
}

/** A one-line list: `a, b` or `[a, b]`. */
export function parseList(v: FrontmatterValue | undefined): string[] {
  if (typeof v !== "string") return [];
  return v
    .replace(/^\[(.*)\]$/, "$1")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Agent definitions
// ---------------------------------------------------------------------------

export interface AgentDefinition {
  id: string;
  description: string;
  tier: ModelTier;
  /**
   * Stage ids the source names in its frontmatter (`stage:`). A hint only, and
   * optional: which agent works which stage is the workflow's business (config
   * `workflow.stages`), not the agent file's.
   */
  stages: string[];
  /** What starts it when it is not a lifecycle stage, e.g. "prs.sync". An agent without one works stages: it is rendered when the workflow gives it one. */
  job?: string;
  abilities: Ability[];
  capabilities: {
    /** Needed to do the work at all. An entry `a|b` is satisfied by either. */
    required: string[];
    /** Used when connected; the agent says what it skipped when not. */
    optional: string[];
  };
  onMissing: MissingPolicy;
  /** Harness to run it with instead of the default. */
  harness?: string;
  /** Harnesses to try, in order, when that one is not available. */
  fallbacks: string[];
  /** How it is started: the trigger kinds it supports, its default, and the decisions that follow it (frontmatter `triggers:`; engine/automation.ts). Absent = not declared: a person or its stage starts it. */
  triggers?: AgentTriggers;
  /** Prompt body, placeholders unresolved. */
  body: string;
  /** The whole source file. */
  raw: string;
  /** Hash of `raw`. */
  version: string;
  /** Absolute path of the source file. */
  file: string;
  /** Pack it comes from; undefined for a core agent. */
  pack?: string;
  /** What is wrong with the source (see `parseAgentDefinition`). A definition with problems is never rendered to a file or launched. */
  problems?: string[];
}

const AGENT_FIELDS = ["id", "description", "tier", "stage", "job", "abilities", "capabilities", "onMissing", "harness", "fallbacks", "triggers"];

/** Alternatives of one capability entry (`a|b` → [a, b]). */
export function capabilityAlternatives(entry: string): string[] {
  return entry.split("|").map((s) => s.trim()).filter(Boolean);
}

/** Every capability id an agent names, alternatives flattened, without duplicates. */
export function allCapabilities(caps: AgentDefinition["capabilities"]): string[] {
  return [...new Set([...caps.required, ...caps.optional].flatMap(capabilityAlternatives))];
}

/** Parse and check one agent source. `problems` is empty for a valid definition. */
export function parseAgentDefinition(raw: string, file = "", pack?: string): { def: AgentDefinition; problems: string[] } {
  const fm = parseFrontmatter(raw);
  const problems = [...fm.problems];
  const f = fm.fields;
  const text = (k: string): string => (typeof f[k] === "string" ? (f[k] as string) : "");
  for (const k of Object.keys(f)) if (!AGENT_FIELDS.includes(k)) problems.push(`frontmatter: unknown field "${k}" (known: ${AGENT_FIELDS.join(", ")})`);

  const id = text("id");
  if (!ID_RE.test(id)) problems.push('frontmatter: "id" must be lowercase letters, digits and "-"');
  else if (file && path.basename(file, ".md") !== id) problems.push(`frontmatter: id "${id}" must match the file name`);
  const description = text("description");
  if (!description) problems.push('frontmatter: "description" is required');
  const tier = text("tier") as ModelTier;
  if (!MODEL_TIERS.includes(tier)) problems.push(`frontmatter: "tier" must be one of ${MODEL_TIERS.join(", ")}${text("tier") ? ` (got "${text("tier")}")` : ""} — a tier, not a model name`);
  const stages = parseList(f.stage);
  for (const s of stages) if (!STAGE_ID_RE.test(s)) problems.push(`frontmatter: "${s}" is not a stage id — and "stage" is only a hint: the workflow (config workflow.stages) says which agent works which stage`);
  const abilities = parseList(f.abilities);
  for (const a of abilities) if (!Object.hasOwn(ABILITIES, a)) problems.push(`frontmatter: unknown ability "${a}" (known: ${Object.keys(ABILITIES).join(", ")})`);
  const capsField = f.capabilities;
  if (typeof capsField === "string") problems.push('frontmatter: "capabilities" takes "required:" and "optional:" lines indented under it');
  const capsObj = typeof capsField === "object" ? capsField : {};
  for (const k of Object.keys(capsObj)) if (k !== "required" && k !== "optional") problems.push(`frontmatter: capabilities.${k} is not known (use required and optional)`);
  const capabilities = { required: parseList(capsObj.required), optional: parseList(capsObj.optional) };
  for (const entry of [...capabilities.required, ...capabilities.optional])
    for (const c of capabilityAlternatives(entry)) if (!CAPABILITY_RE.test(c)) problems.push(`frontmatter: "${c}" is not a capability id (area.object.action)`);
  for (const entry of capabilities.optional) if (entry.includes("|")) problems.push(`frontmatter: optional capability "${entry}" — alternatives (a|b) only make sense under required`);
  const onMissing = (text("onMissing") || "block") as MissingPolicy;
  if (!MISSING_POLICIES.includes(onMissing)) problems.push(`frontmatter: "onMissing" must be one of ${MISSING_POLICIES.join(", ")}`);
  const harness = text("harness") || undefined;
  const fallbacks = parseList(f.fallbacks);
  for (const h of [...(harness ? [harness] : []), ...fallbacks]) if (!ID_RE.test(h)) problems.push(`frontmatter: "${h}" is not a harness id`);
  const triggers = parseAgentTriggers(f.triggers);
  problems.push(...triggers.problems);
  if (!fm.body.trim()) problems.push("the prompt body is empty");

  return {
    def: {
      id,
      description,
      tier,
      stages,
      ...(text("job") ? { job: text("job") } : {}),
      abilities: abilities as Ability[],
      capabilities,
      onMissing,
      ...(harness ? { harness } : {}),
      fallbacks,
      ...(triggers.triggers ? { triggers: triggers.triggers } : {}),
      body: fm.body,
      raw,
      version: sourceVersion(raw),
      file,
      ...(pack ? { pack } : {}),
      ...(problems.length ? { problems } : {}),
    },
    problems,
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface CommandDefinition {
  name: string;
  description: string;
  /** Hint shown for the command's arguments, when it takes any. */
  argumentHint?: string;
  body: string;
  raw: string;
  file: string;
  pack?: string;
}

const COMMAND_FIELDS = ["description", "argument-hint"];

export function parseCommandDefinition(raw: string, file: string, pack?: string): { def: CommandDefinition; problems: string[] } {
  const fm = parseFrontmatter(raw);
  const problems = [...fm.problems];
  const name = path.basename(file, ".md");
  if (!ID_RE.test(name)) problems.push('the file name must be lowercase letters, digits and "-"');
  for (const k of Object.keys(fm.fields)) if (!COMMAND_FIELDS.includes(k)) problems.push(`frontmatter: unknown field "${k}" (known: ${COMMAND_FIELDS.join(", ")})`);
  const description = typeof fm.fields.description === "string" ? fm.fields.description : "";
  if (!description) problems.push('frontmatter: "description" is required');
  const hint = typeof fm.fields["argument-hint"] === "string" ? (fm.fields["argument-hint"] as string) : undefined;
  return { def: { name, description, ...(hint ? { argumentHint: hint } : {}), body: fm.body, raw, file, ...(pack ? { pack } : {}) }, problems };
}

// ---------------------------------------------------------------------------
// Packs
// ---------------------------------------------------------------------------

export interface PackManifest {
  description?: string;
  /** Capabilities and local abilities the pack adds to agents it does not own, by agent id. */
  agents?: Record<string, { capabilities?: { required?: string[]; optional?: string[] }; abilities?: string[] }>;
}

export interface Pack {
  name: string;
  dir: string;
  manifest: PackManifest;
}

export function agentsDir(root: string): string {
  return path.join(root, "agents");
}
export function commandsDir(root: string): string {
  return path.join(root, "commands");
}
export function packsDir(root: string): string {
  return path.join(root, "packs");
}

/** Names of the packs that exist in the checkout, enabled or not. */
export function availablePacks(root: string): string[] {
  try {
    return fs
      .readdirSync(packsDir(root), { withFileTypes: true })
      .filter((d) => d.isDirectory() && ID_RE.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** The packs the config enables, in config order. A pack that does not exist is a problem, not an error. */
export function loadPacks(root: string, names: string[]): { packs: Pack[]; problems: string[] } {
  const packs: Pack[] = [];
  const problems: string[] = [];
  for (const name of [...new Set(names)]) {
    const dir = path.join(packsDir(root), name);
    if (!ID_RE.test(name) || !fs.existsSync(dir)) {
      problems.push(`pack '${name}' is enabled in the config but ${path.join("packs", name)} does not exist`);
      continue;
    }
    let manifest: PackManifest = {};
    const file = path.join(dir, "pack.json");
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) manifest = parsed as PackManifest;
        else problems.push(`pack '${name}': pack.json must be an object`);
      } catch (err) {
        problems.push(`pack '${name}': pack.json is not valid JSON (${(err as Error).message})`);
      }
    }
    packs.push({ name, dir, manifest });
  }
  return { packs, problems };
}

const mdFiles = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }
};

/** Fragments the enabled packs have for one agent: section name → the texts, in pack order. */
export function packFragments(packs: Pack[], agentId: string): Record<string, Array<{ pack: string; text: string }>> {
  const out: Record<string, Array<{ pack: string; text: string }>> = {};
  if (!ID_RE.test(agentId)) return out;
  for (const p of packs) {
    const dir = path.join(p.dir, "fragments", agentId);
    for (const f of mdFiles(dir)) {
      const section = path.basename(f, ".md");
      const text = fs.readFileSync(path.join(dir, f), "utf8").replace(/\n+$/, "");
      (out[section] ??= []).push({ pack: p.name, text });
    }
  }
  return out;
}

/**
 * Fragments the optional modules that are on have for one agent (engine/modules.ts `fragments`):
 * section name → the texts, in module order. They are placed like a pack's, before the packs' own.
 */
export function moduleFragments(root: string, cfg: SourceConfig, agentId: string): Record<string, Array<{ pack: string; text: string }>> {
  const out: Record<string, Array<{ pack: string; text: string }>> = {};
  if (!ID_RE.test(agentId)) return out;
  for (const m of moduleFragmentDirs(root, cfg)) {
    const dir = path.join(m.dir, agentId);
    for (const f of mdFiles(dir)) {
      const section = path.basename(f, ".md");
      const text = fs.readFileSync(path.join(dir, f), "utf8").replace(/\n+$/, "");
      (out[section] ??= []).push({ pack: `module:${m.module}`, text });
    }
  }
  return out;
}

/** The fragments placed in one agent's prompt: those of the modules that are on, then those of the enabled packs. */
export function agentFragments(root: string, cfg: SourceConfig, packs: Pack[], agentId: string): Record<string, Array<{ pack: string; text: string }>> {
  const out = moduleFragments(root, cfg, agentId);
  for (const [section, texts] of Object.entries(packFragments(packs, agentId))) (out[section] ??= []).push(...texts);
  return out;
}

/** A definition's capabilities plus what the enabled packs add for it. */
export function effectiveCapabilities(def: AgentDefinition, packs: Pack[]): AgentDefinition["capabilities"] {
  const required = [...def.capabilities.required];
  const optional = [...def.capabilities.optional];
  const add = (list: string[], more: unknown) => {
    if (!Array.isArray(more)) return;
    for (const c of more) if (typeof c === "string" && !list.includes(c)) list.push(c);
  };
  for (const p of packs) {
    const extra = p.manifest.agents && Object.hasOwn(p.manifest.agents, def.id) ? p.manifest.agents[def.id]?.capabilities : undefined;
    add(required, extra?.required);
    add(optional, extra?.optional);
  }
  return { required, optional: optional.filter((c) => !required.includes(c)) };
}

/** A definition's abilities plus what the enabled packs add for it (a pack fragment may need one, e.g. subagents). */
export function effectiveAbilities(def: AgentDefinition, packs: Pack[]): Ability[] {
  const out = [...def.abilities];
  for (const p of packs) {
    const extra = p.manifest.agents && Object.hasOwn(p.manifest.agents, def.id) ? p.manifest.agents[def.id]?.abilities : undefined;
    if (!Array.isArray(extra)) continue;
    for (const a of extra) if (typeof a === "string" && Object.hasOwn(ABILITIES, a) && !out.includes(a as Ability)) out.push(a as Ability);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading the sources
// ---------------------------------------------------------------------------

export interface SourceSet {
  agents: AgentDefinition[];
  commands: CommandDefinition[];
  packs: Pack[];
  /** What is wrong with the sources, each prefixed with the file it is about. */
  problems: string[];
}

/** What decides which sources are in use: the enabled packs and, when given, the module switches. */
export type SourceConfig = Pick<SwarmConfig, "packs"> & Partial<Pick<SwarmConfig, "modules">>;

/**
 * Every agent and command the config enables: the core ones, then each enabled
 * pack's. An agent or command that belongs to an optional module
 * (engine/modules.ts) is left out while that module is off. An id defined
 * twice is a problem; the first wins.
 */
export function loadSources(root: string, cfg: SourceConfig): SourceSet {
  const off = heldBack(cfg);
  const { packs, problems } = loadPacks(root, cfg.packs ?? []);
  const agents: AgentDefinition[] = [];
  const commands: CommandDefinition[] = [];
  const rel = (file: string) => path.relative(root, file);
  const readAgents = (dir: string, pack?: string) => {
    for (const f of mdFiles(dir)) {
      const file = path.join(dir, f);
      const { def, problems: found } = parseAgentDefinition(fs.readFileSync(file, "utf8"), file, pack);
      problems.push(...found.map((p) => `${rel(file)}: ${p}`));
      if (agents.some((a) => a.id === def.id)) problems.push(`${rel(file)}: agent '${def.id}' is already defined by ${rel(agents.find((a) => a.id === def.id)!.file)}`);
      else if (ID_RE.test(def.id)) agents.push(def);
    }
  };
  const readCommands = (dir: string, pack?: string) => {
    for (const f of mdFiles(dir)) {
      const file = path.join(dir, f);
      const { def, problems: found } = parseCommandDefinition(fs.readFileSync(file, "utf8"), file, pack);
      problems.push(...found.map((p) => `${rel(file)}: ${p}`));
      if (commands.some((c) => c.name === def.name)) problems.push(`${rel(file)}: command '${def.name}' is already defined by ${rel(commands.find((c) => c.name === def.name)!.file)}`);
      else if (ID_RE.test(def.name)) commands.push(def);
    }
  };
  readAgents(agentsDir(root));
  readCommands(commandsDir(root));
  for (const p of packs) {
    readAgents(path.join(p.dir, "agents"), p.name);
    readCommands(path.join(p.dir, "commands"), p.name);
  }
  return { agents: agents.filter((a) => !off.agents.has(a.id)), commands: commands.filter((c) => !off.commands.has(c.name)), packs, problems };
}

/** An agent that works stages of the lifecycle (it has no `job`): it runs only when the workflow gives it a stage. */
export const isStageAgent = (def: Pick<AgentDefinition, "job">): boolean => !def.job;

/** Whether the workflow of a config gives an agent a stage. */
export function hasStageInWorkflow(cfg: Pick<SwarmConfig, "workflow">, agent: string): boolean {
  return stagesOfAgent(lifecycleOfConfig(cfg), canonicalAgentId(agent)).length > 0;
}

/**
 * One agent by id (or an earlier id of it), from the core or an enabled pack;
 * null when there is none. Never throws. A source that does not parse cleanly
 * is returned with `problems` set: callers that start runs must check them
 * (`capabilityGate` does).
 */
export function findAgent(root: string, cfg: SourceConfig, id: string): AgentDefinition | null {
  const canonical = canonicalAgentId(id);
  if (!ID_RE.test(canonical)) return null;
  // An agent of a module that is off has no definition in use.
  if (heldBack(cfg).agents.has(canonical)) return null;
  const dirs: Array<[string, string | undefined]> = [[agentsDir(root), undefined]];
  for (const name of cfg.packs ?? []) if (ID_RE.test(name)) dirs.push([path.join(packsDir(root), name, "agents"), name]);
  for (const [dir, pack] of dirs) {
    const file = path.join(dir, `${canonical}.md`);
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const { def } = parseAgentDefinition(raw, file, pack);
    // A file whose id is unreadable or names another agent is still that file's agent: it is reported as invalid, never run as "no definition".
    return def.id === canonical ? def : { ...def, id: canonical };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** Every plain `{{name}}` a prompt may use, with what it stands for. */
export const PLACEHOLDERS: Record<string, string> = {
  swarmRoot: "Absolute path of the swarm checkout (where the engine CLI runs).",
  swarmName: "Name of the swarm: config app.name when it was set, else the name of its checkout directory.",
  appName: "Product name (config app.name).",
  reposRoot: "Directory the project checkouts live in.",
  org: "Default organisation on the code host (config codeHost.org).",
  codeHost: "Name of the code host (from config codeHost.provider).",
  codeHostUrl: "Web address of the code host (config codeHost.host).",
  codeHostLogin: "The user's login on the code host (config identity.codeHostLogin).",
  tracker: "Name of the issue tracker (config tracker.label, else from tracker.provider).",
  trackerUser: "The user on the tracker (config identity.trackerUser).",
  issueUrlTemplate: "Address of an issue page with {key} where the key goes (config tracker.issueUrlTemplate).",
  issueUrlBase: "Deprecated: the part of tracker.issueUrlTemplate before {key}.",
  issueKeyPattern: "Regular expression an issue key matches (config tracker.keyPattern).",
  issueKeyExample: "A made-up issue key, for examples.",
  statusMap: "The stage → tracker status (or transition) map, one line per stage (config tracker.statusMap).",
  statusCategories: "The neutral status categories and the provider's own names for them (config tracker.statusCategories).",
  ephemeralEnv: "Name of the ephemeral test-environment provider (config testing.ephemeralEnv.provider), or a note that none is set.",
  team: "The user's team on the tracker (config tracker.team).",
  teamSlug: "That team as a code-host team slug.",
  defaultBranch: "Default branch of the projects that do not say otherwise.",
  projects: "The project registry as a list: name, repository, default branch, build and test commands.",
  // The lifecycle (config workflow.stages). A prompt never names a stage of it: it uses these.
  workflowStages: "The lifecycle as a list, in order: each stage with its id, what works it or who decides it, and where it leads.",
  entryStage: "Id of the stage a new work item starts in (the first stage of the workflow).",
  waitingStages: "The ids of the stages where an item waits on the person (gates, question stages, sign-offs, `blocked`), as a list in one line.",
  questionStage: "Id of the stage an item is moved to when an agent has blocking questions for the person (`blocked` when the workflow has no question stage).",
  prStages: "The stages that hold an item while its pull requests are open, one per line, each with the stage it hands on to once they are merged.",
  prStageIds: "The ids of those stages, as a list in one line.",
  stage: "Agents only: id of the stage the agent works (the workflow gives it to the agent).",
  stageLabel: "Agents only: what that stage is called.",
  nextStage: "Agents only: id of the stage the agent hands a finished item on to.",
  backStage: "Agents only: id of the stage the agent sends a failure or a bug report back to (`blocked` when the workflow names none).",
  workflowRole: "Agents only: the agent's place in the workflow, as a list — its stage, what it hands on to and what happens there, where it sends work back to, where questions go.",
};

/** The placeholders that only an agent's prompt can use: they are about the stage the workflow gives that agent. */
export const AGENT_PLACEHOLDERS: readonly string[] = ["stage", "stageLabel", "nextStage", "backStage", "workflowRole"];

/** Placeholders with an argument: `{{kind:argument}}`. */
export const PLACEHOLDER_KINDS: Record<string, string> = {
  tool: "{{tool:<capability>}} — the tool ids that provide a capability here ({{tool:<capability>#2}} = the second one).",
  toolPrefix: "{{toolPrefix:<capability>}} — what every tool id of the connector providing a capability starts with.",
  connector: "{{connector:<capability>}} — id of the connector that provides a capability here.",
  search: "{{search:<name>}} — a pull-request search query in the code host's own syntax: authoredOpen, authoredClosedSince, reviewRequestedUser, reviewRequestedTeam, reviewedBy, inOrg, inRepo (engine/codehost.ts).",
  cli: "{{cli:<name>}} — the code host's command-line client, a fallback for a code-host step no connector provides: name, prCreate (engine/codehost.ts). CI has no such placeholder: name the ci.* capabilities.",
  status: "{{status:<stage>}} — where the tracker issue goes when a feature enters a stage: a status name, or a transition (config tracker.statusMap, else the stage's own status). <stage> is `stage`, `next` or `back` (the agent's own stage, what it hands on to, where it sends back to), `done` or `canceled`.",
};


export interface RenderContext {
  /** The swarm checkout: holds agents/, commands/ and packs/. */
  root: string;
  config: SwarmConfig;
  /** Where the config's relative paths resolve from (default: `root`). */
  configRoot?: string;
  /** How the target harness names a connector's tool (default: `<connector>/<tool>`). */
  toolId?: ToolIdFn;
  /** Values that replace the computed ones, by placeholder name. */
  values?: Record<string, string>;
  /** Enabled packs, when the caller has loaded them already. */
  packs?: Pack[];
}

const notSet = (what: string): string => `<${what} not configured>`;

function commonParent(paths: string[]): string | undefined {
  const dirs = [...new Set(paths.map((p) => path.dirname(p)))];
  return dirs.length === 1 ? dirs[0] : undefined;
}

function projectsList(projects: RepoConfig[], fallbackBranch: string): string {
  if (!projects.length) return "(no projects are registered — add them under Projects in Settings)";
  return projects
    .map((p) => {
      const parts = [
        p.githubRepo ? `repository ${p.githubRepo}` : "no repository set",
        `default branch ${p.defaultBranch ?? `${fallbackBranch} (not set; detect it from the checkout)`}`,
        p.build ? `build: \`${p.build}\`` : "",
        p.test ? `test: \`${p.test}\`` : "",
        p.lint ? `lint: \`${p.lint}\`` : "",
      ].filter(Boolean);
      return `- \`${p.name}\` — ${parts.join("; ")}${p.description ? `. ${p.description}` : ""}`;
    })
    .join("\n");
}

/** The value of every plain placeholder for a config. */
export function renderValues(ctx: RenderContext): Record<string, string> {
  const cfg = ctx.config;
  let projects: RepoConfig[] = [];
  try {
    projects = resolveProjects(cfg, { root: ctx.configRoot ?? ctx.root });
  } catch {
    projects = cfg.projects.map((p) => ({ name: p.name }));
  }
  const branches = projects.map((p) => p.defaultBranch).filter((b): b is string => !!b);
  const count = (b: string) => branches.filter((x) => x === b).length;
  const defaultBranch = branches.length ? [...new Set(branches)].sort((a, b) => count(b) - count(a))[0] : "main";
  const swarmRoot = ctx.values?.swarmRoot ?? path.resolve(ctx.root);
  const team = cfg.tracker.team;
  const host = codeHostOf(cfg.codeHost);
  const template = cfg.tracker.issueUrlTemplate;
  const map = statusMapOf(cfg);
  const cats = cfg.tracker.statusCategories ?? {};
  const env = ephemeralEnvOf(cfg);
  const values: Record<string, string> = {
    swarmRoot,
    swarmName: cfg.app.name !== DEFAULT_APP_NAME ? cfg.app.name : path.basename(swarmRoot),
    appName: cfg.app.name,
    reposRoot: commonParent(projects.map((p) => p.path).filter((p): p is string => !!p)) ?? path.dirname(swarmRoot),
    org: cfg.codeHost.org || notSet("code-host organisation"),
    codeHost: host.label,
    codeHostUrl: host.origin,
    codeHostLogin: cfg.identity.codeHostLogin || host.selfLogin,
    tracker: trackerLabel(cfg),
    trackerUser: cfg.identity.trackerUser || "me",
    issueUrlTemplate: template || notSet("issue URL template"),
    issueUrlBase: template.includes("{key}") ? template.slice(0, template.indexOf("{key}")) : template,
    issueKeyPattern: cfg.tracker.keyPattern,
    issueKeyExample: "PROJ-123",
    statusMap: Object.keys(map).length
      ? Object.entries(map)
          .map(([stage, target]) => `- \`${stage}\` → ${statusTargetText(target)}`)
          .join("\n")
      : "(no stage is mapped to a tracker status)",
    statusCategories: STATUS_CATEGORIES.map((c) => `- \`${c}\`${cats[c]?.length ? ` — on this tracker: ${cats[c]!.map((n) => `\`${n}\``).join(", ")}` : ""}`).join("\n"),
    ephemeralEnv: env ? (env.enabled ? env.provider : `${env.provider} (provisioning is switched off: testing.ephemeralEnv.enabled = false)`) : notSet("ephemeral test-environment provider"),
    team: team || notSet("team"),
    teamSlug: team ? slugify(team) : notSet("team"),
    defaultBranch,
    projects: projectsList(projects, defaultBranch),
    ...workflowValues(lifecycleOfConfig(cfg)),
  };
  return { ...values, ...(ctx.values ?? {}) };
}

// ---------------------------------------------------------------------------
// The lifecycle in a prompt
// ---------------------------------------------------------------------------

const tick = (id: string): string => `\`${id}\``;

/** What happens to an item in a stage, as the rest of a sentence. */
function stageSummary(lc: Lifecycle, s: StageDefinition): string {
  const to = (id: string | undefined): string => (id && hasStage(lc, id) ? tick(id) : tick("blocked"));
  switch (s.kind) {
    case "agent":
      return `${s.agent ? `worked by ${s.agent}` : "no agent works it"}; hands on to ${to(s.next)}${s.back ? `; sends work back to ${to(s.back)}` : ""}${s.until === "pr-merged" ? "; holds the item while its pull requests are open" : ""}${s.onMissing === "skip" ? "; skipped when it cannot run" : ""}`;
    case "gate":
      return `a gate: a person approves (→ ${to(s.next)}) or rejects (→ ${to(s.back)})`;
    case "question":
      return `waits for the person's answers, then goes ${s.back ? `back to ${to(s.back)}` : "back to the stage that asked"}`;
    case "wait":
      return isSignoff(s) ? `waits for a person's sign-off: signed off → ${to(s.next)}${s.back ? `, rejected → ${to(s.back)}` : ""}` : `waits until every pull request of the item is merged, then goes to ${to(s.next)}`;
    case "terminal":
      return s.id === "done" ? "the end of the lifecycle" : "a fixed stage";
  }
}

/** The values of the workflow placeholders that are the same for every prompt. */
export function workflowValues(lc: Lifecycle): Record<string, string> {
  const prs = pullRequestStages(lc);
  return {
    workflowStages: lc.stages.length
      ? [...lc.stages.map((s) => `- ${tick(s.id)} (${s.label}) — ${stageSummary(lc, s)}`), `- Fixed, in every workflow: ${lc.system.map((s) => tick(s.id)).join(", ")}`].join("\n")
      : "(the workflow has no stages — set it up in Settings → Workflow)",
    entryStage: lc.entry,
    waitingStages: waitingStages(lc).map(tick).join(", "),
    questionStage: lc.question ?? "blocked",
    prStages: prs.length
      ? prs.map((s) => `- ${tick(s.id)} (${s.label}) → ${tick(s.next && hasStage(lc, s.next) ? s.next : "blocked")} once every pull request is merged${s.kind === "wait" ? " (the engine moves it on by itself)" : ""}`).join("\n")
      : "(no stage of this workflow holds an item for its pull requests)",
    prStageIds: prs.length ? prs.map((s) => tick(s.id)).join(", ") : "(none)",
  };
}

/** The values of the placeholders about the stage the workflow gives an agent. For an agent it gives none, they say so. */
export function agentWorkflowValues(lc: Lifecycle, agent: string): Record<string, string> {
  const own = stagesOfAgent(lc, agent);
  const work = workStageOf(lc, agent);
  if (!work) {
    return {
      stage: "(none)",
      stageLabel: "(none)",
      nextStage: "blocked",
      backStage: "blocked",
      workflowRole: `- No stage of this workflow is given to ${agent}: nothing here starts you for a stage, and you never move an item from one stage to another.`,
    };
  }
  const next = work.next && hasStage(lc, work.next) ? work.next : "blocked";
  const back = work.back && hasStage(lc, work.back) ? work.back : "blocked";
  const lines: string[] = [];
  const describe = (s: StageDefinition, first: boolean): void => {
    const n = s.next && hasStage(lc, s.next) ? s.next : "blocked";
    const target = stageOf(lc, n)!;
    lines.push(first ? `- You work the stage ${tick(s.id)} (${s.label}).` : `- You also work the stage ${tick(s.id)} (${s.label}).`);
    for (const intake of own.filter((o) => isIntakeStage(lc, o.id) && o.next === s.id)) {
      lines.push(`- An item in ${tick(intake.id)} (${intake.label}) is yours too: that stage only queues work for ${tick(s.id)}. Move it to ${tick(s.id)} before anything else.`);
    }
    lines.push(`- A finished item you hand on to ${tick(n)} (${target.label}): ${stageSummary(lc, target)}.${target.kind === "gate" || isSignoff(target) ? " The engine opens that decision when the item gets there; never move the item past it yourself." : ""}`);
    lines.push(
      s.back && hasStage(lc, s.back)
        ? `- A failure or a bug report you send back to ${tick(s.back)} (${stageOf(lc, s.back)!.label})${s.retries ? `; after ${s.retries} time${s.retries === 1 ? "" : "s"} the engine blocks the item for the person instead` : ""}.`
        : `- This stage has no stage to send work back to: what you cannot hand on goes to ${tick("blocked")}, with a note that says what is needed.`,
    );
  };
  const working = own.filter((s) => !isIntakeStage(lc, s.id));
  (working.length ? working : [work]).forEach((s, i) => describe(s, i === 0));
  lines.push(
    lc.question
      ? `- Blocking questions for the person go to ${tick(lc.question)}; once they are answered the item comes back to ${tick(questionReturn(lc, lc.question, [{ from: work.id, to: lc.question }]))}.`
      : `- This workflow has no question stage: with a question only the person can answer, move the item to ${tick("blocked")} and put the question in the note.`,
  );
  lines.push(`- ${tick("blocked")} (needs the person) and ${tick("failed")} are always open to you. The engine refuses every other move.`);
  return { stage: work.id, stageLabel: work.label, nextStage: next, backStage: back, workflowRole: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const SECTION_RE = /\{\{#section ([a-z0-9][a-z0-9-]*)\}\}\n?([\s\S]*?)\n?\{\{\/section\}\}/g;
const PLACEHOLDER_RE = /\{\{([^{}\n]*)\}\}/g;

/** Names of the sections a body declares. */
export function sectionsOf(body: string): string[] {
  return [...body.matchAll(SECTION_RE)].map((m) => m[1]);
}

/** Every `{{…}}` of a text that is not a section marker. */
export function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1].trim()).filter((p) => !p.startsWith("#section ") && p !== "/section"))];
}

interface Substitution {
  values: Record<string, string>;
  config: SwarmConfig;
  resolved?: ResolvedCapabilities;
  /** Capabilities the definition declares; a tool placeholder may only name one of these. */
  declared?: string[];
  toolId: ToolIdFn;
  problems: string[];
  /** Set for an agent's prompt: the agent, for the placeholders about its own stage. */
  agent?: string;
}

function substitute(text: string, s: Substitution): string {
  return text.replace(PLACEHOLDER_RE, (whole, inner: string) => {
    const token = inner.trim();
    if (Object.hasOwn(s.values, token)) return s.values[token];
    const arg = /^([A-Za-z]+):(.+)$/.exec(token);
    if (!arg) {
      s.problems.push(`unknown placeholder ${whole}`);
      return whole;
    }
    const [, kind, rest] = arg;
    if (kind === "status") {
      const lc = lifecycleOfConfig(s.config);
      // `stage`, `next` and `back` stand for the agent's own stage and where it leads; anything else has to be a stage of the workflow.
      const own = s.agent ? agentWorkflowValues(lc, s.agent) : undefined;
      const alias: Record<string, string | undefined> = { stage: own?.stage, next: own?.nextStage, back: own?.backStage };
      if (Object.hasOwn(alias, rest) && !own) {
        s.problems.push(`${whole}: "${rest}" only means something in an agent's prompt`);
        return whole;
      }
      const stage = Object.hasOwn(alias, rest) ? alias[rest]! : rest;
      if (!Object.hasOwn(alias, rest) && !hasStage(lc, stage)) {
        s.problems.push(`${whole}: "${rest}" is not a stage of the workflow (use stage, next or back for the agent's own)`);
        return whole;
      }
      const map = statusMapOf(s.config);
      // A stage without an entry is not a gap in the setup: the engine leaves the tracker alone there.
      return Object.hasOwn(map, stage) && statusTargetText(map[stage]) ? statusTargetText(map[stage]) : "none — this stage is not mapped, so the issue stays in the status it has";
    }
    if (kind === "search" || kind === "cli") {
      const host = codeHostOf(s.config.codeHost);
      const text = kind === "search" ? host.searchHint(rest, s.config.identity.codeHostLogin) : host.cliHint(rest);
      if (text === undefined) {
        s.problems.push(`${whole}: "${rest}" is not a ${kind === "search" ? "search" : "command-line"} hint of the code host (engine/codehost.ts)`);
        return whole;
      }
      return text;
    }
    if (kind === "tool" || kind === "toolPrefix" || kind === "connector") {
      const [cap, index] = rest.split("#");
      if (!CAPABILITY_RE.test(cap)) {
        s.problems.push(`${whole}: "${cap}" is not a capability id`);
        return whole;
      }
      if (s.declared && !s.declared.includes(cap)) {
        s.problems.push(`${whole}: the definition does not list the capability ${cap}`);
        return whole;
      }
      const binding = s.resolved?.bindings.find((b) => b.capability === cap);
      if (!binding) return `\`${cap}\` (not connected)`;
      if (kind === "connector") return binding.connector;
      if (kind === "toolPrefix") return s.toolId(binding.server ?? binding.connector, "");
      if (index !== undefined) {
        const n = Number(index);
        if (!Number.isInteger(n) || n < 1) {
          s.problems.push(`${whole}: "#${index}" must be a tool number starting at 1`);
          return whole;
        }
        // A connector that provides the capability with fewer tools: use its first.
        return s.toolId(binding.server ?? binding.connector, binding.tools[n - 1] ?? binding.tools[0]);
      }
      return binding.tools.map((t) => s.toolId(binding.server ?? binding.connector, t)).join(",");
    }
    s.problems.push(`unknown placeholder ${whole}`);
    return whole;
  });
}

/** Put pack fragments in place: a declared section is replaced by them (or keeps its default text); the rest are appended. */
function placeSections(body: string, fragments: Record<string, Array<{ pack: string; text: string }>>): string {
  const used = new Set<string>();
  let out = body.replace(SECTION_RE, (_whole, name: string, fallback: string) => {
    used.add(name);
    return Object.hasOwn(fragments, name) ? fragments[name].map((f) => f.text).join("\n\n") : fallback;
  });
  const extra = Object.keys(fragments)
    .filter((name) => !used.has(name))
    .sort();
  for (const name of extra) out = `${out.replace(/\n+$/, "")}\n\n${fragments[name].map((f) => f.text).join("\n\n")}\n`;
  return out;
}

export interface RenderedAgent {
  id: string;
  description: string;
  tier: ModelTier;
  abilities: Ability[];
  /** The capabilities asked for (the definition's plus the packs'). */
  capabilities: AgentDefinition["capabilities"];
  /** How they resolve against the enabled connectors. `tools` are in the naming of `toolId`. */
  resolved: ResolvedCapabilities;
  /** Required entries no enabled connector provides. */
  missingRequired: string[];
  /** Optional capabilities no enabled connector provides. */
  missingOptional: string[];
  /** Prompt body: sections placed, values filled in. Without the tools section. */
  body: string;
  /** "Tools in this environment"; empty when the agent names no capability. */
  toolsSection: string;
  /** Source version (hash of the canonical file). */
  version: string;
  /** Unresolvable placeholders and the like. Empty for a clean render. */
  problems: string[];
}

export const TOOLS_HEADING = "## Tools in this environment";

/** The generated section: each capability with the exact tool ids that provide it here and the connector's usage note. */
export function toolsSection(caps: AgentDefinition["capabilities"], resolved: ResolvedCapabilities, toolId: ToolIdFn, harnessNote = ""): string {
  const wanted = allCapabilities(caps);
  if (!wanted.length) return "";
  const lines = [
    TOOLS_HEADING,
    "",
    "This prompt names capabilities (`area.object.action`). Generated from the connector settings: the tools that provide each one here. Call a tool by its exact id.",
    "",
  ];
  for (const b of resolved.bindings) {
    const info = Object.hasOwn(CAPABILITIES, b.capability) ? CAPABILITIES[b.capability].description : "";
    lines.push(`- \`${b.capability}\`${info ? ` — ${info}` : ""} ${b.tools.map((t) => `\`${toolId(b.server ?? b.connector, t)}\``).join(", ")}`);
    if (b.note) lines.push(`  How to use it here: ${b.note}`);
  }
  const connected = new Set(resolved.bindings.map((b) => b.capability));
  const off = wanted.filter((c) => !c.endsWith(".*") && !connected.has(c));
  if (off.length) {
    if (resolved.bindings.length) lines.push("");
    lines.push(`Not connected here: ${off.map((c) => `\`${c}\``).join(", ")}. A step that needs one of these cannot be done in this environment: skip it and say so in your result — never work around it.`);
  }
  if (harnessNote && resolved.bindings.length) lines.push("", harnessNote);
  return lines.join("\n");
}

/** Required entries (with their alternatives) that nothing connected satisfies. */
export function missingRequired(required: string[], connected: Record<string, string[]>): string[] {
  const has = (c: string) => (c.endsWith(".*") ? Object.keys(connected).some((k) => k.startsWith(c.slice(0, -1))) : Object.hasOwn(connected, c));
  return required.filter((entry) => !capabilityAlternatives(entry).some(has));
}

/** Resolve one definition against a config. Deterministic: same sources and config, same result. */
export function renderAgent(def: AgentDefinition, ctx: RenderContext, opts: { harnessNote?: string } = {}): RenderedAgent {
  const packs = ctx.packs ?? loadPacks(ctx.root, ctx.config.packs ?? []).packs;
  const toolId = ctx.toolId ?? neutralToolId;
  const capabilities = effectiveCapabilities(def, packs);
  const wanted = allCapabilities(capabilities);
  const resolved = resolveCapabilities(ctx.config.connectors, wanted, toolId);
  const connected = connectedCapabilities(ctx.config.connectors);
  const problems: string[] = [];
  // The placeholders about the agent's own stage come from the workflow; a value the caller gives still wins.
  const values = { ...renderValues(ctx), ...agentWorkflowValues(lifecycleOfConfig(ctx.config), def.id), ...(ctx.values ?? {}) };
  const s: Substitution = { values, config: ctx.config, resolved, declared: wanted, toolId, problems, agent: def.id };
  const body = substitute(placeSections(def.body, agentFragments(ctx.root, ctx.config, packs, def.id)), s);
  return {
    id: def.id,
    description: substitute(def.description, s),
    tier: def.tier,
    abilities: effectiveAbilities(def, packs),
    capabilities,
    resolved,
    missingRequired: missingRequired(capabilities.required, connected),
    missingOptional: capabilities.optional.filter((c) => resolved.missing.includes(c)),
    body,
    toolsSection: toolsSection(capabilities, resolved, toolId, opts.harnessNote),
    version: def.version,
    problems,
  };
}

/** A rendered prompt as one text: body, then the tools section. */
export function promptText(r: RenderedAgent): string {
  const body = r.body.replace(/^\n+/, "").replace(/\n+$/, "");
  return r.toolsSection ? `${body}\n\n${r.toolsSection}\n` : `${body}\n`;
}

/**
 * The generic renderer, for a harness that has no agent files: the whole
 * definition as one system prompt. Tools are named `<connector>/<tool>`
 * unless the context gives the harness's own naming.
 */
export function renderInlinePrompt(def: AgentDefinition, ctx: RenderContext, opts: { harnessNote?: string } = {}): { prompt: string; rendered: RenderedAgent } {
  const rendered = renderAgent(def, ctx, opts);
  const abilities = rendered.abilities.length ? `You may: ${rendered.abilities.map((a) => ABILITIES[a].replace(/\.$/, "").toLowerCase()).join("; ")}.\n\n` : "";
  return { prompt: `# ${rendered.id}\n\n${rendered.description}\n\n${abilities}${promptText(rendered)}`, rendered };
}

export interface RenderedCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  problems: string[];
}

export function renderCommand(def: CommandDefinition, ctx: RenderContext): RenderedCommand {
  const problems: string[] = [];
  const values = renderValues(ctx);
  // A command is not an agent: the placeholders about "the agent's own stage" have nothing to stand for.
  for (const ph of placeholdersOf(`${def.description}\n${def.body}`)) if (AGENT_PLACEHOLDERS.includes(ph)) problems.push(`{{${ph}}} only means something in an agent's prompt`);
  const s: Substitution = { values, config: ctx.config, toolId: ctx.toolId ?? neutralToolId, problems };
  return {
    name: def.name,
    description: substitute(def.description, s),
    ...(def.argumentHint ? { argumentHint: def.argumentHint } : {}),
    body: substitute(def.body, s),
    problems,
  };
}

// ---------------------------------------------------------------------------
// Missing-capability policy
// ---------------------------------------------------------------------------

export type CapabilityGate =
  | { action: "run" }
  /** Required capabilities are missing and the agent's policy is `block` (or `skip-stage` on a stage that cannot be skipped). */
  | { action: "block"; missing: string[]; reason: string }
  | { action: "skip"; missing: string[]; reason: string };

/** How a missing capability reads to the user: what to connect. */
export function connectHint(missing: string[]): string {
  const names = missing.map((entry) => capabilityAlternatives(entry).join(" or "));
  return `connect ${names.join(", ")} in Settings (Connectors)`;
}

export interface GateOptions {
  /**
   * Capabilities that do not apply to the work at hand, e.g. the tracker's
   * for a task that has no tracker issue. A required entry is dropped when
   * every alternative of it is exempt.
   */
  exempt?: (capability: string) => boolean;
}

/** The tracker capabilities: they do not apply to a feature that is not in the tracker (a local task, a legacy record). */
export const trackerCapability = (capability: string): boolean => capability.startsWith("tracker.");

/**
 * Whether an agent may be started with the connectors of this config.
 * `degrade` always runs: the agent's rendered prompt says what is not
 * connected. A definition whose source has problems never runs. An agent
 * without a canonical definition is not judged.
 */
export function capabilityGate(def: AgentDefinition | null, cfg: Pick<SwarmConfig, "connectors">, packs: Pack[] = [], opts: GateOptions = {}): CapabilityGate {
  if (!def) return { action: "run" };
  if (def.problems?.length) {
    const where = def.file ? path.join(def.pack ? path.join("packs", def.pack) : "", "agents", path.basename(def.file)) : `the definition of ${def.id}`;
    return { action: "block", missing: [], reason: `blocked: ${def.id} cannot run — ${where} is not a valid definition (${def.problems[0]})` };
  }
  const required = effectiveCapabilities(def, packs).required.filter((entry) => !(opts.exempt && capabilityAlternatives(entry).every(opts.exempt)));
  const missing = missingRequired(required, connectedCapabilities(cfg.connectors));
  if (!missing.length || def.onMissing === "degrade") return { action: "run" };
  // A connector the harness provides maps the capability but does not provide it yet: say exactly what is missing.
  const held = harnessConnectorProblems(cfg.connectors, missing.flatMap(capabilityAlternatives));
  const why = held.length ? ` — ${held.join("; ")}` : "";
  if (def.onMissing === "skip-stage") return { action: "skip", missing, reason: `skipped: ${def.id} needs ${missing.join(", ")}, which no connector provides${why}` };
  return { action: "block", missing, reason: `blocked: ${def.id} cannot run — ${connectHint(missing)}${why}` };
}
