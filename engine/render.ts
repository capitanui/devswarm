/**
 * Harness renderers: canonical definitions (./agents.ts) → the files a
 * harness runs agents and commands from.
 *
 * Claude Code reads `.claude/agents/<id>.md` (frontmatter `name`,
 * `description`, `tools`, `model`, then the prompt) and
 * `.claude/commands/<name>.md`. Those files are build artefacts: `renderAll`
 * writes them from the sources and the config, removes the ones whose source
 * is gone, and leaves a file it did not generate alone. A harness without a
 * file renderer gets its prompts from `renderInlinePrompt` at launch.
 *
 * The same sources and config always produce the same bytes.
 */
import fs from "node:fs";
import path from "node:path";

import {
  hasStageInWorkflow,
  isStageAgent,
  loadSources,
  placeholdersOf,
  promptText,
  renderAgent,
  renderCommand,
  type Ability,
  type AgentDefinition,
  type CommandDefinition,
  type RenderContext,
  type RenderedAgent,
  type SourceSet,
} from "./agents.js";
import { CAPABILITIES, connectorsForHarness } from "./connectors.js";
import { ABILITIES, allCapabilities } from "./agents.js";
import type { ModelTier, SwarmConfig } from "./config.js";
import { SYSTEM_STAGES, templateStageIds } from "./lifecycle.js";

export const CLAUDE_CODE_ID = "claude-code";

/** A harness file produced from one definition. */
export interface HarnessFile {
  /** Agent id or command name. */
  id: string;
  /** Path relative to the checkout the harness runs in. */
  file: string;
  content: string;
  /** Tools the agent is limited to, in the harness's naming (agents only). */
  tools?: string[];
  model?: string;
  /** Source version (hash of the canonical file; agents only). */
  version?: string;
  rendered?: RenderedAgent;
  problems: string[];
}

/** What a harness needs to be given agent and command files. */
export interface HarnessRenderer {
  id: string;
  toolId(server: string, tool: string): string;
  agentFile(def: AgentDefinition, ctx: RenderContext): HarnessFile;
  commandFile(def: CommandDefinition, ctx: RenderContext): HarnessFile;
  /** Directories (relative to the checkout) the files go to: generated files there that have no source any more are removed. */
  dirs: string[];
  /** Name of the harness's executable, as looked up on PATH (for setup checks; the engine never runs it). */
  cli?: string;
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

/** Built-in tools of Claude Code behind each ability. */
export const CLAUDE_ABILITY_TOOLS: Record<Ability, string[]> = {
  shell: ["Bash"],
  read: ["Read"],
  search: ["Grep", "Glob"],
  edit: ["Edit"],
  write: ["Write"],
  worktree: ["EnterWorktree", "ExitWorktree"],
  subagents: ["Task"],
};
/** Loads the schema of a connector tool on demand; every agent that has connector tools gets it. */
const CLAUDE_TOOL_LOADER = "ToolSearch";
export const CLAUDE_TIER_MODELS: Record<ModelTier, string> = { fast: "haiku", standard: "sonnet", reasoning: "opus" };
const CLAUDE_HARNESS_NOTE =
  "Tool schemas load on demand in this harness: before the first call of a tool, load it with `ToolSearch` (`select:<tool id>,<tool id>`).";

/**
 * A server name as Claude Code writes it inside a tool id: every character
 * other than a letter, a digit, "_" and "-" becomes "_" (seen in use: the
 * tools of a server named "a.b c" are `mcp__a_b_c__…`). A connector id has
 * no such character, so this only changes the name of a server the harness
 * provides.
 */
export const claudeServerKey = (server: string): string => server.replace(/[^A-Za-z0-9_-]/g, "_");
export const claudeToolId = (server: string, tool: string): string => `mcp__${claudeServerKey(server)}__${tool}`;

/** The config a Claude Code render sees: without the connectors another harness provides. */
const forClaude = <C extends RenderContext>(ctx: C): C => ({ ...ctx, config: { ...ctx.config, connectors: connectorsForHarness(ctx.config.connectors, CLAUDE_CODE_ID) } });

const GENERATED_RE = /^# Generated from (\S+)/m;

/** The source a generated file names, or null for a file the renderer did not write. */
export function generatedFrom(content: string): string | null {
  const fm = /^---\n([\s\S]*?)\n---/.exec(content)?.[1] ?? "";
  return GENERATED_RE.exec(fm)?.[1] ?? null;
}

const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, " ").trim();
const sourceLabel = (root: string, file: string): string => path.relative(root, file).split(path.sep).join("/");
const generatedLine = (source: string, version?: string): string =>
  `# Generated from ${source}${version ? ` (version ${version})` : ""}. Do not edit: change the source, then run \`npx tsx engine/cli.ts render\`.`;

/** The model a tier runs on for a harness: config `harnesses.<id>.tiers`, else the harness's own. Always a model. */
export function tierModel(cfg: Pick<SwarmConfig, "harnesses">, harness: string, tier: ModelTier, builtin: Record<ModelTier, string>): string {
  const tiers = cfg.harnesses && Object.hasOwn(cfg.harnesses, harness) ? cfg.harnesses[harness].tiers : undefined;
  // A tier outside the vocabulary (a hand-edited source) never yields "no model": the standard tier stands in, and the definition is reported as invalid.
  const known: ModelTier = Object.hasOwn(builtin, tier) ? tier : "standard";
  return (tiers && tiers[known]) || builtin[known];
}

export function renderClaudeAgentFile(def: AgentDefinition, ctx: RenderContext): HarnessFile {
  const rendered = renderAgent(def, { ...forClaude(ctx), toolId: claudeToolId }, { harnessNote: CLAUDE_HARNESS_NOTE });
  const model = tierModel(ctx.config, CLAUDE_CODE_ID, def.tier, CLAUDE_TIER_MODELS);
  const tools = [
    ...rendered.abilities.flatMap((a) => CLAUDE_ABILITY_TOOLS[a] ?? []),
    ...(rendered.resolved.tools.length ? [CLAUDE_TOOL_LOADER] : []),
    ...rendered.resolved.tools,
  ].filter((t, i, all) => all.indexOf(t) === i);
  const content = [
    "---",
    `name: ${def.id}`,
    `description: ${oneLine(rendered.description)}`,
    `tools: ${tools.join(", ")}`,
    `model: ${model}`,
    generatedLine(sourceLabel(ctx.root, def.file), def.version),
    "---",
    "",
    promptText(rendered),
  ].join("\n");
  return { id: def.id, file: path.join(".claude", "agents", `${def.id}.md`), content, tools, model, version: def.version, rendered, problems: [...(def.problems ?? []), ...rendered.problems] };
}

export function renderClaudeCommandFile(def: CommandDefinition, ctx: RenderContext): HarnessFile {
  const rendered = renderCommand(def, { ...forClaude(ctx), toolId: claudeToolId });
  const content = [
    "---",
    `description: ${oneLine(rendered.description)}`,
    ...(rendered.argumentHint ? [`argument-hint: ${rendered.argumentHint}`] : []),
    generatedLine(sourceLabel(ctx.root, def.file)),
    "---",
    rendered.body.replace(/\n*$/, "\n"),
  ].join("\n");
  return { id: def.name, file: path.join(".claude", "commands", `${def.name}.md`), content, problems: rendered.problems };
}

export const claudeRenderer: HarnessRenderer = {
  id: CLAUDE_CODE_ID,
  toolId: claudeToolId,
  agentFile: renderClaudeAgentFile,
  commandFile: renderClaudeCommandFile,
  dirs: [path.join(".claude", "agents"), path.join(".claude", "commands")],
  cli: "claude",
};

const renderers = new Map<string, HarnessRenderer>([[CLAUDE_CODE_ID, claudeRenderer]]);

/**
 * The executable of each harness this build can run, by harness id — also of
 * one that has no file renderer because it takes its prompts inline. For
 * setup checks only: the engine looks the name up on PATH and never runs it.
 */
export const HARNESS_CLIS: Record<string, string> = { [CLAUDE_CODE_ID]: "claude", codex: "codex" };

export function registerRenderer(r: HarnessRenderer): void {
  renderers.set(r.id, r);
}

/** The file renderer of a harness; undefined for one that takes its prompts inline. */
export function rendererFor(harness: string): HarnessRenderer | undefined {
  return renderers.get(harness);
}

// ---------------------------------------------------------------------------
// Render everything
// ---------------------------------------------------------------------------

export interface RenderAllOptions {
  /** The swarm checkout: sources are read here and files are written here (unless `outDir`). */
  root: string;
  config: SwarmConfig;
  /** Where the config's relative paths resolve from (default: `root`). */
  configRoot?: string;
  /** Harness to render for (default: config `harness.default`). */
  harness?: string;
  /** Write below this directory instead of `root`. */
  outDir?: string;
  /** Compute and report, write nothing. */
  dryRun?: boolean;
  values?: Record<string, string>;
}

export interface RenderAllResult {
  harness: string;
  files: HarnessFile[];
  /** Relative paths. */
  written: string[];
  unchanged: string[];
  removed: string[];
  /** Hand-written files in the way of a generated one: left as they are. */
  skipped: string[];
  /** Ids of the stage agents that got no file because the workflow gives them no stage. */
  notInWorkflow: string[];
  problems: string[];
}

/** Agent ids that prefer another harness than the one being rendered for are still rendered: a fallback may run them here. */
export function renderAll(opts: RenderAllOptions): RenderAllResult {
  const harness = opts.harness ?? opts.config.harness.default;
  const out: RenderAllResult = { harness, files: [], written: [], unchanged: [], removed: [], skipped: [], notInWorkflow: [], problems: [] };
  const sources = loadSources(opts.root, opts.config);
  out.problems.push(...sources.problems);
  const renderer = rendererFor(harness);
  if (!renderer) {
    out.problems.push(`harness '${harness}' has no file renderer: its agents get their prompt inline at launch`);
    return out;
  }
  const ctx: RenderContext = { root: opts.root, config: opts.config, configRoot: opts.configRoot, values: opts.values, packs: sources.packs };
  const base = opts.outDir ?? opts.root;
  // A definition that does not parse cleanly gets no file (its problems are in `sources.problems`): it is never launched, and a file rendered from an earlier, valid version of it is removed below.
  for (const def of sources.agents) {
    if (def.problems?.length) continue;
    // An agent that works stages is rendered when the workflow gives it one: an agent of a stage the chosen template does not have gets no file (and a file from an earlier workflow is removed below).
    if (isStageAgent(def) && !hasStageInWorkflow(opts.config, def.id)) {
      out.notInWorkflow.push(def.id);
      continue;
    }
    out.files.push(renderer.agentFile(def, ctx));
  }
  for (const def of sources.commands) out.files.push(renderer.commandFile(def, ctx));
  for (const f of out.files) out.problems.push(...f.problems.map((p) => `${f.file}: ${p}`));
  if (opts.dryRun) return out;

  const expected = new Set(out.files.map((f) => f.file));
  for (const f of out.files) {
    const target = path.join(base, f.file);
    let existing: string | null = null;
    try {
      existing = fs.readFileSync(target, "utf8");
    } catch {
      /* not there yet */
    }
    if (existing === f.content) {
      out.unchanged.push(f.file);
      continue;
    }
    if (existing !== null && generatedFrom(existing) === null) {
      out.skipped.push(f.file);
      out.problems.push(`${f.file}: exists and was not generated — move or delete it so the rendered file can take its place`);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, f.content);
    fs.renameSync(tmp, target);
    out.written.push(f.file);
  }
  for (const dir of renderer.dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(base, dir)).filter((n) => n.endsWith(".md"));
    } catch {
      continue;
    }
    for (const n of names) {
      const rel = path.join(dir, n);
      if (expected.has(rel)) continue;
      try {
        if (generatedFrom(fs.readFileSync(path.join(base, rel), "utf8")) !== null) {
          fs.rmSync(path.join(base, rel));
          out.removed.push(rel);
        }
      } catch {
        /* gone meanwhile */
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lint
// ---------------------------------------------------------------------------

/**
 * Literals that must not appear in core sources: they tie a prompt to one
 * company, machine or harness. (tests/neutral-lint.test.ts looks through the
 * whole tree for the names of particular companies.)
 */
export const FORBIDDEN_LITERALS: Array<{ re: RegExp; what: string }> = [
  { re: /\/Users\//i, what: "an absolute path" },
  { re: /mcp__/i, what: "a harness tool id" },
  { re: /linear\.app/i, what: "a tracker product's address" },
  // A prompt names what it needs (ci.runs.read, logs.query, …); which product provides it is the connector's business, said in its usage notes.
  { re: /\b(?:GitHub Actions|Jenkins|CircleCI|TeamCity|Travis|Buildkite)\b/, what: "a CI product" },
  { re: /\b(?:Splunk|Grafana|Loki|Prometheus|Kibana|OpenSearch|Elasticsearch|CloudWatch|Datadog|New Relic|PromQL|LogQL)\b|elasticsearch/, what: "an observability product" },
  { re: /\bgh (?:run|workflow|pr|repo|api)\b/, what: "a command of one code host's command-line client" },
];

/** Wording that ties a prompt to one harness. Not allowed in any source, a pack's included: the renderer adds what a harness needs. */
export const HARNESS_LITERALS: Array<{ re: RegExp; what: string }> = [
  { re: /\bToolSearch\b/, what: "a harness tool" },
  { re: /\b(EnterWorktree|ExitWorktree|SendMessage)\b/, what: "a harness tool" },
  { re: /\.claude\/(agents|commands)\b/, what: "a rendered harness file" },
];

/** The ids a prompt may name: the fixed stages mean the same in every workflow. */
const FIXED_STAGE_IDS: ReadonlySet<string> = new Set(SYSTEM_STAGES);

/**
 * Stage names written into a core source. The lifecycle is configured
 * (`workflow.stages`): a prompt that names `implementing` is wrong on a
 * workflow that has no such stage, or calls it something else. A prompt gets
 * the stage it works and where that leads through placeholders ({{stage}},
 * {{nextStage}}, {{backStage}}, {{questionStage}}, {{workflowRole}}, …).
 * Checked: the ids the built-in templates use, where a stage is named — in
 * back-ticks, after `set-stage <KEY>`, as a `"stage"` value, as a key of a
 * written-out `statusMap`, and in the frontmatter. The core's prompt fragments
 * (agents/fragments) are checked like the agents and commands. The fixed stages (done, blocked, …) may be named.
 */
export function stageLiterals(raw: string): Array<{ line: number; id: string; where: string }> {
  const ids = templateStageIds().filter((id) => !FIXED_STAGE_IDS.has(id));
  const alt = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const found: Array<{ line: number; id: string; where: string }> = [];
  const patterns: Array<[RegExp, string]> = [
    [new RegExp(`\`(${alt})\``, "g"), "in back-ticks"],
    [new RegExp(`set-stage\\s+\\S+\\s+(${alt})\\b`, "g"), "as the target of set-stage"],
    [new RegExp(`"(?:stage|onReject)"\\s*:\\s*"(${alt})"`, "g"), "as a stage value"],
    [new RegExp(`\\{\\{status:(${alt})\\}\\}`, "g"), "in a status placeholder"],
  ];
  const stageKey = new RegExp(`(?:^|,)\\s*["']?(${alt})["']?\\s*:`, "g");
  const lines = raw.split("\n");
  let inFrontmatter = lines[0] === "---";
  lines.forEach((text, i) => {
    if (i > 0 && inFrontmatter && text === "---") return void (inFrontmatter = false);
    if (inFrontmatter && /^stage\s*:/.test(text)) {
      for (const id of text.replace(/^stage\s*:/, "").split(",").map((x) => x.trim()).filter(Boolean)) found.push({ line: i + 1, id, where: 'in the frontmatter ("stage:")' });
      return;
    }
    for (const [re, where] of patterns) for (const m of text.matchAll(re)) found.push({ line: i + 1, id: m[1], where });
    // A stage → status map written out, as in `statusMap={implementing:"…"}` or `"statusMap": {"implementing": …}`: its keys are stage ids.
    for (const map of text.matchAll(/statusMap["']?\s*[:=]\s*\{([^}]*)/g)) for (const m of map[1].matchAll(stageKey)) found.push({ line: i + 1, id: m[1], where: "as a key of a status map" });
  });
  return found;
}

/** Every prompt fragment of the core (agents/fragments/<module>/<agent>/<section>.md), sorted. */
export function coreFragmentFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".md")) out.push(full);
    }
  };
  walk(path.join(root, "agents", "fragments"));
  return out;
}

/**
 * What is wrong with the sources themselves, whatever the config: forbidden
 * literals in core files, capabilities outside the vocabulary (a pack may add
 * its own under `<pack>.`), unknown placeholders.
 */
export function lintSources(sources: SourceSet, root: string): string[] {
  const problems = [...sources.problems];
  const rel = (file: string) => sourceLabel(root, file);
  const literals = (file: string, raw: string) => {
    for (const [i, line] of raw.split("\n").entries())
      for (const l of FORBIDDEN_LITERALS) if (l.re.test(line)) problems.push(`${rel(file)}:${i + 1}: ${l.what} (${l.re.source}) in a core source — use a placeholder or move it to a pack`);
  };
  const harnessWording = (file: string, raw: string) => {
    for (const [i, line] of raw.split("\n").entries())
      for (const l of HARNESS_LITERALS) if (l.re.test(line)) problems.push(`${rel(file)}:${i + 1}: ${l.what} (${l.re.source}) — name the capability or the agent; the renderer adds what the harness needs`);
  };
  const stageNames = (file: string, raw: string) => {
    for (const hit of stageLiterals(raw)) problems.push(`${rel(file)}:${hit.line}: the stage name "${hit.id}" ${hit.where} in a core source — the lifecycle is configured: use {{stage}}, {{nextStage}}, {{backStage}}, {{questionStage}} or {{workflowRole}}`);
  };
  for (const a of sources.agents) if (!a.pack) stageNames(a.file, a.raw);
  for (const c of sources.commands) if (!c.pack) stageNames(c.file, c.raw);
  // The text a core module adds to an agent's prompt (agents/fragments/**) is core prompt text too, whether its module is on or not.
  for (const file of coreFragmentFiles(root)) {
    const raw = fs.readFileSync(file, "utf8");
    stageNames(file, raw);
    harnessWording(file, raw);
    literals(file, raw);
  }
  for (const a of sources.agents) harnessWording(a.file, a.raw);
  for (const c of sources.commands) harnessWording(c.file, c.raw);
  for (const a of sources.agents) {
    // What starts an agent is declared, not implied (engine/automation.ts): the Workflow editor and the automation rules read it.
    if (!a.pack && !a.triggers && !(a.problems ?? []).some((p) => p.includes("triggers")))
      problems.push(`${rel(a.file)}: frontmatter: "triggers" is required — the trigger kinds the agent supports and its default ("supports: stage, manual" and "default: stage" indented under it)`);
    if (!a.pack) literals(a.file, a.raw);
    for (const c of allCapabilities(a.capabilities)) {
      const base = c.endsWith(".*") ? null : c;
      if (base && !Object.hasOwn(CAPABILITIES, base) && !(a.pack && base.startsWith(`${a.pack}.`)))
        problems.push(`${rel(a.file)}: capability "${c}" is not in the vocabulary${a.pack ? ` (a pack's own capabilities start with "${a.pack}.")` : ""}`);
    }
  }
  for (const c of sources.commands) if (!c.pack) literals(c.file, c.raw);
  for (const p of sources.packs) {
    for (const [agent, extra] of Object.entries(p.manifest.agents ?? {})) {
      for (const c of [...(extra.capabilities?.required ?? []), ...(extra.capabilities?.optional ?? [])])
        if (!Object.hasOwn(CAPABILITIES, c) && !c.startsWith(`${p.name}.`)) problems.push(`packs/${p.name}/pack.json: capability "${c}" for ${agent} is neither in the vocabulary nor under "${p.name}."`);
      for (const a of extra.abilities ?? []) if (!Object.hasOwn(ABILITIES, a)) problems.push(`packs/${p.name}/pack.json: unknown ability "${a}" for ${agent}`);
      if (!sources.agents.some((a) => a.id === agent)) problems.push(`packs/${p.name}/pack.json: adds capabilities to '${agent}', which is not an agent`);
    }
  }
  // Placeholder syntax that can never resolve is caught by rendering; here only the stray marker.
  for (const a of sources.agents) for (const ph of placeholdersOf(a.body)) if (ph.startsWith("#") || ph.startsWith("/")) problems.push(`${rel(a.file)}: stray marker {{${ph}}}`);
  return problems;
}
