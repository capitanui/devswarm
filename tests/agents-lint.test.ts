/**
 * Lint of the canonical agent and command sources:
 *
 *   1. core sources (agents/, commands/) carry nothing of one company or one
 *      machine: none of the forbidden literals, case-insensitive;
 *   2. core prompts give no harness instructions (tool loading, subagent,
 *      messaging and worktree tools) and name no rendered file;
 *   3. every capability is in the vocabulary (or under its pack's prefix) and
 *      every placeholder resolves;
 *   4. rendering succeeds with a blank profile (no connectors, no pack) and
 *      with the profile the installed pack ships (packs/<pack>/profile.json), for
 *      the Claude files and for the generic inline prompt;
 *   5. renamed agents resolve under their earlier ids.
 *
 * Reads the checkout only; writes nothing. Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AGENT_ALIASES, agentIdForms, findAgent, loadSources, placeholdersOf, PLACEHOLDERS, PLACEHOLDER_KINDS, renderInlinePrompt } from "../engine/agents.ts";
import { DEFAULT_CONFIG, loadConfig, stageAgentsOf, validateConfig, type SwarmConfig } from "../engine/config.ts";
import { CAPABILITIES } from "../engine/connectors.ts";
import { templateStages, workflowProblems } from "../engine/lifecycle.ts";
import { installedModules } from "../engine/modules.ts";
import { FORBIDDEN_LITERALS, coreFragmentFiles, lintSources, renderAll, stageLiterals } from "../engine/render.ts";
import { EXAMPLE_PACK } from "./clone.ts";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

/** A profile with the example pack and its module on, without this machine's local file. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agents-lint-"));
function packProfile(): SwarmConfig {
  fs.mkdirSync(path.join(tmp, ".swarm"), { recursive: true });
  fs.writeFileSync(path.join(tmp, ".swarm", "config.json"), JSON.stringify({ version: 6, packs: [EXAMPLE_PACK], modules: { greeting: { enabled: true } } }));
  return loadConfig({ root: tmp });
}

const blank: SwarmConfig = structuredClone(DEFAULT_CONFIG);
/**
 * Whether the example pack (examples/packs/) is installed in this checkout. It is not in a clone: there only the
 * blank profile is checked. tests/example-pack.test.ts runs this file again in a copy that has it.
 */
const PACK = fs.existsSync(path.join(REPO, "packs", EXAMPLE_PACK, "pack.json"));
const packed = PACK ? packProfile() : blank;
/** The blank profile with one module switched on (the review requests): its agents are rendered only then. */
const blankWithModule: SwarmConfig = { ...structuredClone(DEFAULT_CONFIG), modules: { ...DEFAULT_CONFIG.modules, reviewRequests: { enabled: true } } };

// --- 1. forbidden literals ------------------------------------------------------------
const LITERALS = ["/Users/", "mcp__", "linear.app"];
for (const literal of LITERALS) ok(FORBIDDEN_LITERALS.some((l) => l.re.flags.includes("i") && l.re.test(literal)), `the engine's lint looks for "${literal}", case-insensitive`);
const coreFiles = ["agents", "commands"].flatMap((dir) =>
  fs
    .readdirSync(path.join(REPO, dir))
    .filter((f) => f.endsWith(".md"))
    .map((f) => path.join(dir, f)),
);
ok(coreFiles.length >= 24, "the core sources are there");
for (const rel of coreFiles) {
  const text = fs.readFileSync(path.join(REPO, rel), "utf8").toLowerCase();
  for (const literal of LITERALS) ok(!text.includes(literal.toLowerCase()), `${rel} does not contain "${literal}"`);
}

// --- 2. no harness instructions in core prompts --------------------------------------
const HARNESS_WORDS = [/\bToolSearch\b/, /\bSendMessage\b/, /\bEnterWorktree\b/, /\bExitWorktree\b/, /\bTask tool\b/, /via Task\b/, /\.claude\//, /\{\{tool(Prefix)?:/];
for (const rel of coreFiles) {
  const text = fs.readFileSync(path.join(REPO, rel), "utf8");
  for (const re of HARNESS_WORDS) ok(!re.test(text), `${rel} has no harness-specific instruction (${re.source})`);
}

// --- 3. capabilities and placeholders ------------------------------------------------
// Every source, whatever module it belongs to (no `modules` given = nothing held back).
const sources = loadSources(REPO, { packs: PACK ? [EXAMPLE_PACK] : [] });
const core = sources.agents.filter((a) => !a.pack);
same(sources.problems, [], "every source parses");
same(lintSources(sources, REPO), [], "the lint finds nothing");
for (const a of sources.agents) {
  for (const entry of [...a.capabilities.required, ...a.capabilities.optional])
    for (const c of entry.split("|")) {
      const base = c.endsWith(".*") ? "" : c;
      ok(!base || Object.hasOwn(CAPABILITIES, base) || (a.pack && base.startsWith(`${a.pack}.`)), `${a.id}: capability ${c} is in the vocabulary`);
    }
  for (const p of placeholdersOf(`${a.description}\n${a.body}`)) {
    const kind = p.includes(":") ? p.slice(0, p.indexOf(":")) : "";
    ok(kind ? Object.hasOwn(PLACEHOLDER_KINDS, kind) : Object.hasOwn(PLACEHOLDERS, p), `${a.id}: placeholder {{${p}}} is known`);
  }
}
{
  // What the lint is there to catch, on a copy of one core and one pack source.
  const sample = structuredClone({ ...sources, problems: [] });
  const coreAgent = sample.agents.find((a) => !a.pack)!;
  const packAgent = sample.agents.find((a) => a.pack) ?? sample.agents.filter((a) => !a.pack)[1];
  coreAgent.raw += "\nRead the failing build in Jenkins first.\n";
  packAgent.raw += "\nLoad the tools with `ToolSearch` first, then read `.claude/agents/x.md`.\n";
  const found = lintSources(sample, REPO);
  ok(found.some((p) => p.includes(path.basename(coreAgent.file)) && /a CI product/.test(p)), "the lint catches a product name left in a core source");
  ok(found.filter((p) => p.includes(path.basename(packAgent.file)) && /harness tool|rendered harness file/.test(p)).length === 2, "the lint catches harness wording in a pack source too");
}
{
  // A stage of the lifecycle written into a core source: the lifecycle is configured, so a prompt names its stages through placeholders.
  const sample = structuredClone({ ...sources, problems: [] });
  const coreAgent = sample.agents.find((a) => !a.pack)!;
  const packAgent = sample.agents.find((a) => a.pack);
  coreAgent.raw += "\nThen run `npx tsx engine/cli.ts set-stage <KEY> in_review --by me`, or wait in `awaiting_approval`.\n";
  if (packAgent) packAgent.raw += "\nOur own flow has the stage `in_review`.\n";
  const found = lintSources(sample, REPO).filter((p) => /the lifecycle is configured/.test(p));
  ok(found.length >= 2 && found.every((p) => p.includes(path.basename(coreAgent.file))), "the lint catches a stage name written into a core source (a pack's sources may name the stages of its own installation)");
  ok(found.some((p) => /"in_review"/.test(p)) && found.some((p) => /"awaiting_approval"/.test(p)), "… and names the stage");
  for (const p of ["stage", "stageLabel", "nextStage", "backStage", "workflowRole", "workflowStages", "entryStage", "waitingStages", "questionStage", "prStages", "prStageIds"]) ok(Object.hasOwn(PLACEHOLDERS, p), `{{${p}}} is a placeholder`);
  ok(core.filter((a) => !a.job).every((a) => /\{\{workflowRole\}\}/.test(a.body) && a.stages.length === 0), "every core agent that works a stage gets its place in the workflow from the definition, and names no stage in its frontmatter");
}
{
  // The same for the text a core module adds to an agent's prompt, and for the keys of a status map written out in a command.
  ok(coreFragmentFiles(REPO).length > 0, "the core has prompt fragments (agents/fragments)");
  for (const f of coreFragmentFiles(REPO)) same(stageLiterals(fs.readFileSync(f, "utf8")), [], `${path.relative(REPO, f)} names no stage of a template`);
  const copy = fs.mkdtempSync(path.join(tmp, "fragments-"));
  fs.mkdirSync(path.join(copy, "agents", "fragments", "someModule", "tracker-discovery"), { recursive: true });
  fs.writeFileSync(path.join(copy, "agents", "fragments", "someModule", "tracker-discovery", "handover.md"), "New issues land at `discovered`.\n");
  const found = lintSources({ agents: [], commands: [], packs: [], problems: [] }, copy);
  ok(found.length === 1 && /agents\/fragments\/someModule\/tracker-discovery\/handover\.md:1: the stage name "discovered" in back-ticks/.test(found[0]), "the lint catches a stage name written into a core prompt fragment");
  same(
    stageLiterals('t.statusMap={implementing:"<status>",in_review:"<status>",testing:"<status>",done:"<status>"};').map((h) => h.id),
    ["implementing", "in_review", "testing"],
    "… and the stages written as the keys of a status map (the fixed ones may be named)",
  );
  // Rendered with the module on, on a lifecycle whose first stage is the installation's own: the fragment names that stage, and none of a template.
  const custom: SwarmConfig = { ...structuredClone(DEFAULT_CONFIG), modules: { ...DEFAULT_CONFIG.modules, teamPool: { enabled: true } } };
  custom.workflow = { template: "custom", stages: [{ id: "plan", label: "Plan", kind: "agent", agent: "feature-analyst", next: "done" }] } as SwarmConfig["workflow"];
  const discovery = renderAll({ root: REPO, config: custom, configRoot: tmp, dryRun: true }).files.find((f) => /tracker-discovery\.md$/.test(f.file))!;
  ok(/promoted to `plan`/.test(discovery.content) && !/`discovered`/.test(discovery.content), "a module's fragment is rendered with the stages of the configured workflow");
  same(stageLiterals('{"review": {"state": "approved"}, "statusMap": {"<stage id>": "<status>", "done": "Done"}}'), [], "a key that is not in a status map is not taken for a stage");
}
ok(core.every((a) => !a.abilities.includes("subagents")), "no core agent depends on starting subagents");

// --- 4. both profiles render ----------------------------------------------------------
const moduleAgents = installedModules().find((m) => m.id === "reviewRequests")!.agents!;
ok(moduleAgents.length === 4 && moduleAgents.every((id) => core.some((a) => a.id === id)), "the agents of a core module are core sources");
for (const [name, config, packs] of [
  ["blank", blank, 0],
  ["blank with a module", blankWithModule, 0],
  ...(PACK ? ([["pack", packed, 1]] as const) : []),
] as const) {
  const r = renderAll({ root: REPO, config, configRoot: tmp, dryRun: true });
  same(r.problems, [], `${name} profile: rendering reports no problem`);
  const agents = r.files.filter((f) => f.file.startsWith(".claude/agents/"));
  // An agent that works stages is rendered only while the workflow gives it one.
  const unused = r.notInWorkflow ?? [];
  same(agents.length, loadSources(REPO, config).agents.length - unused.length, `${name} profile: one file per agent the workflow or a job uses`);
  const moduleOn = config.modules.reviewRequests?.enabled === true;
  const packAgents = agents.filter((f) => !core.some((a) => a.id === f.id));
  // The agents of the core modules that are off are held back, whichever module that is.
  const heldBackAgents = installedModules().filter((m) => !m.pack && config.modules[m.id]?.enabled !== true).flatMap((m) => m.agents ?? []);
  same([packAgents.length > 0, agents.length - packAgents.length], [packs > 0, core.length - heldBackAgents.length - unused.filter((id) => core.some((a) => a.id === id)).length], `${name} profile: pack agents ${packs ? "are" : "are not"} rendered; the agents of a module that is off are not`);
  for (const m of installedModules().filter((x) => !x.pack && x.agents?.length)) {
    const on = config.modules[m.id]?.enabled === true;
    same(m.agents!.filter((id) => agents.some((f) => f.id === id)).length, on ? m.agents!.length : 0, `${name} profile: the agents of ${m.id} are rendered only while it is on`);
  }
  same(moduleAgents.filter((id) => agents.some((f) => f.id === id)).length, moduleOn ? moduleAgents.length : 0, `${name} profile: the agents of a module are rendered only while it is on`);
  for (const f of r.files) ok(!/\{\{[^}]*\}\}/.test(f.content), `${name} profile: ${f.file} has no placeholder left`);
  for (const a of loadSources(REPO, config).agents) {
    const inline = renderInlinePrompt(a, { root: REPO, config, configRoot: tmp });
    same(inline.rendered.problems, [], `${name} profile: ${a.id} renders as an inline prompt`);
    ok(!/\{\{[^}]*\}\}/.test(inline.prompt) && !inline.prompt.includes("mcp__"), `${name} profile: ${a.id} inline prompt is harness-neutral`);
  }
}
{
  // The workflow decides which stage agents exist: a template without a stage renders no agent for it.
  const on = (template: string) => renderAll({ root: REPO, config: { ...blank, workflow: { template, stages: templateStages(template) } }, configRoot: tmp, dryRun: true });
  const ids = (r: ReturnType<typeof renderAll>) => r.files.filter((f) => f.file.startsWith(".claude/agents/")).map((f) => f.id);
  same([...(on("full").notInWorkflow ?? [])], [], "the full template uses every stage agent");
  same([...(on("standard").notInWorkflow ?? [])].sort(), ["metrics-analyst", "release-tester"], "the standard template renders no agent for the stages it does not have");
  same([...(on("minimal").notInWorkflow ?? [])].sort(), ["code-reviewer", "metrics-analyst", "release-tester"], "… and the minimal one fewer still");
  ok(ids(on("minimal")).includes("testing-agent") && !ids(on("minimal")).includes("code-reviewer"), "the testing agent stays (it also runs on demand); an agent with no stage is not rendered");
  for (const t of ["minimal", "standard", "full"]) {
    const r = on(t);
    same(r.problems, [], `${t}: rendering reports no problem`);
    const stageIds = new Set(templateStages("full").map((st) => st.id));
    const mine = new Set(templateStages(t).map((st) => st.id));
    // No prompt names a stage the workflow does not have: every stage name in a prompt comes from the definition.
    for (const f of r.files) for (const gone of [...stageIds].filter((id) => !mine.has(id))) ok(!new RegExp("`" + gone + "`").test(f.content), `${t}: ${f.file} does not name the stage '${gone}', which this workflow does not have`);
  }
  const analyst = (t: string) => on(t).files.find((f) => f.file.endsWith("/feature-analyst.md"))!.content;
  ok(/set-stage <KEY> implementing --by feature-analyst/.test(analyst("minimal")) && /set-stage <KEY> awaiting_approval --by feature-analyst/.test(analyst("standard")), "an agent's hand-off is the one its stage has in the workflow");
}
{
  const r = renderAll({ root: REPO, config: blank, configRoot: tmp, dryRun: true });
  const text = r.files.map((f) => f.content).join("\n");
  ok(!/greeter|hello-world/.test(text), "a blank profile renders nothing of a pack");
  ok(r.files.every((f) => (f.tools ?? []).every((t) => !t.startsWith("mcp__"))), "… and no connector tool");
  ok(!r.files.some((f) => f.file.endsWith("/pr-reviewer.md")), "a fresh install renders no agent of a module (every module is off)");
  ok(findAgent(REPO, blank, "pr-reviewer") === null && findAgent(REPO, blankWithModule, "pr-reviewer")?.id === "pr-reviewer", "… and has no definition of one to launch");
}
if (PACK) {
  const r = renderAll({ root: REPO, config: blank, configRoot: tmp, dryRun: true });
  const withPack = renderAll({ root: REPO, config: packed, configRoot: tmp, dryRun: true });
  const greeter = withPack.files.find((f) => f.file.endsWith("/greeter.md"));
  ok(greeter && !r.files.some((f) => f.file.endsWith("/greeter.md")), "the pack's agent is rendered with the pack enabled and its module on, and not otherwise");
  ok(greeter!.content.includes(`npx tsx packs/${EXAMPLE_PACK}/engine/greeting-cli.ts`), "a pack agent calls the pack's own CLI");
  const packOnly = renderAll({ root: REPO, config: { ...packed, modules: { ...packed.modules, greeting: { enabled: false } } }, configRoot: tmp, dryRun: true });
  ok(!packOnly.files.some((f) => f.file.endsWith("/greeter.md")), "… and not with the pack enabled but the module off");
  // The pack's stage agent: there once the workflow gives it a stage, and rendered for the place it was given.
  ok(withPack.notInWorkflow.includes("greeting-reviewer") && !withPack.files.some((f) => f.file.endsWith("/greeting-reviewer.md")), "a pack's stage agent is not rendered while the workflow has no stage for it");
  const stages = templateStages("standard").flatMap((st) => (st.id === "implementing" ? [{ ...st, next: "greeting_review" }, { id: "greeting_review", label: "Greeting review", kind: "agent" as const, agent: "greeting-reviewer", next: "review", back: "implementing", retries: 2 }] : [st]));
  const staged = { ...packed, workflow: { stages } };
  same([validateConfig(staged).problems, workflowProblems(staged.workflow, { agentExists: (id) => findAgent(REPO, staged, id) !== null })], [[], []], "a workflow with a stage of its own, worked by the pack's agent, is valid config — the agent has a definition");
  ok(workflowProblems(staged.workflow, { agentExists: (id) => findAgent(REPO, blank, id) !== null }).some((p) => /there is no agent 'greeting-reviewer'/.test(p)), "… and not without the pack");
  const out = renderAll({ root: REPO, config: staged, configRoot: tmp, dryRun: true });
  const reviewer = out.files.find((f) => f.file.endsWith("/greeting-reviewer.md"));
  same([out.problems, out.notInWorkflow.includes("greeting-reviewer")], [[], false], "with the stage in the workflow the agent is rendered, without a problem");
  ok(reviewer && /set-stage <KEY> review --by greeting-reviewer/.test(reviewer.content) && /set-stage <KEY> implementing --by greeting-reviewer/.test(reviewer.content) && /`greeting_review`/.test(reviewer.content) && !/\{\{/.test(reviewer.content), "… for the place it was given: its stage, where it hands on to and where it sends work back");
  ok(/set-stage <KEY> greeting_review --by feature-implementer/.test(out.files.find((f) => f.file.endsWith("/feature-implementer.md"))!.content), "… and the core agent before it now hands on to that stage");
}

// --- 5. aliases -------------------------------------------------------------------------
same(AGENT_ALIASES, { "task-linear-creator": "task-tracker-creator" }, "the renamed agents");
for (const [old, now] of Object.entries(AGENT_ALIASES)) {
  same(findAgent(REPO, blank, old)?.id, now, `${old} resolves to ${now}`);
  ok(agentIdForms(now).includes(old), `${now} is also looked up as ${old}`);
  ok(!fs.existsSync(path.join(REPO, "agents", `${old}.md`)), `agents/${old}.md is gone`);
}
{
  const old = { workflow: { stages: templateStages("full") } };
  old.workflow.stages.find((st) => st.id === "testing")!.agent = "task-linear-creator";
  same(stageAgentsOf(old).testing, "task-tracker-creator", "a config that names the earlier id still gets the agent");
  same(stageAgentsOf({ workflow: { stages: templateStages("full") } }).testing, "release-tester", "the template names the new id");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`agents-lint: ok — ${checks} checks`);
