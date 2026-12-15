/**
 * Canonical agent definitions and the renderer:
 *
 *   1. the definition format: frontmatter parser, validation (a tier, not a
 *      model; abilities and capabilities, not tool names);
 *   2. rendering: placeholders, pack fragments, capability binding, the
 *      "Tools in this environment" section, the Claude file and the generic
 *      inline prompt; deterministic;
 *   3. `renderAll`: files are build artefacts — written, left alone when
 *      current, removed when their source is gone, never over a hand-written file;
 *   4. the missing-capability policy in `next`: block, skip the stage with the
 *      reason on record, or degrade;
 *   5. the Claude adapter runs agents from the canonical source (version =
 *      hash of the source; the rendered file is refreshed at launch);
 *   6. Agent Settings validates tiers and capabilities and previews the render;
 *   7. config: the tier map (`harnesses`) and `packs`.
 *
 * Nothing here starts a harness or opens a connection. Run: npm test.
 */
import assert from "node:assert/strict";
import { dataDir } from "./data-dir.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  capabilityGate,
  findAgent,
  loadPacks,
  loadSources,
  parseAgentDefinition,
  parseFrontmatter,
  renderAgent,
  renderInlinePrompt,
  sourceVersion,
  TOOLS_HEADING,
  type CapabilityGate,
} from "../engine/agents.ts";
import { DEFAULT_CONFIG, loadConfig, validateConfig, type ConnectorConfig, type SwarmConfig } from "../engine/config.ts";
import { generatedFrom, renderAll, renderClaudeAgentFile } from "../engine/render.ts";
import { computeNext } from "../engine/workflow.ts";
import { resolveLifecycle, templateStages } from "../engine/lifecycle.ts";
import type { Feature } from "../engine/state.ts";
import { validateContent } from "../ui/server/agent-settings.ts";
import { claudeCodeAdapter } from "../ui/server/harness/claude-code.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agents-test-"));

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (err: any) {
    console.error(`FAIL ${what}\n${err.message}`);
    throw err;
  }
}
function ok(cond: unknown, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL ${what}`);
    throw new Error(what);
  }
}

const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const connector = (capabilities: Record<string, string[]>, notes?: Record<string, string>): ConnectorConfig => ({
  kind: "generic",
  provider: "stub",
  enabled: true,
  mcp: { transport: "stdio", command: "true" },
  capabilities,
  ...(notes ? { notes } : {}),
});
const config = (over: Partial<SwarmConfig> = {}): SwarmConfig => ({ ...structuredClone(DEFAULT_CONFIG), ...over });

const SOURCE = `---
id: sample
description: Reads issues for {{team}} and reports.
tier: fast
stage: review
abilities: shell, read, search
capabilities:
  required: tracker.issue.get
  optional: codehost.pr.read, logs.query
onMissing: skip-stage
---

You work in \`{{swarmRoot}}\` for {{org}}; default branch {{defaultBranch}}; status {{status:in_review}}.
Read the issue (\`tracker.issue.get\`, here {{tool:tracker.issue.get}}).

## Rollout
{{#section rollout}}
Use the rollout mechanism described in the project profile; if none, plan merge-dark plus staged deploy and say so.
{{/section}}

Done.
`;

async function main(): Promise<void> {
  // --- 1. the format ---------------------------------------------------------------
  {
    const fm = parseFrontmatter(SOURCE);
    same(fm.problems, [], "the sample parses");
    same(fm.fields.capabilities, { required: "tracker.issue.get", optional: "codehost.pr.read, logs.query" }, "one level of nesting");
    same(parseFrontmatter("no frontmatter").problems.length, 1, "a file without frontmatter is a problem");

    const { def, problems } = parseAgentDefinition(SOURCE, "/x/agents/sample.md");
    same(problems, [], "the sample is a valid definition");
    same(
      [def.id, def.tier, def.stages, def.abilities, def.capabilities, def.onMissing, def.fallbacks],
      ["sample", "fast", ["review"], ["shell", "read", "search"], { required: ["tracker.issue.get"], optional: ["codehost.pr.read", "logs.query"] }, "skip-stage", []],
      "its fields",
    );
    same(def.version, sourceVersion(SOURCE), "the version is the hash of the source");
    ok(/^[0-9a-f]{12}$/.test(def.version), "… 12 hex");

    const bad = (edit: (s: string) => string) => parseAgentDefinition(edit(SOURCE), "/x/agents/sample.md").problems.join("\n");
    ok(/a tier, not a model name/.test(bad((s) => s.replace("tier: fast", "tier: opus"))), "a model name is not a tier");
    ok(/unknown ability "Bash"/.test(bad((s) => s.replace("abilities: shell", "abilities: Bash"))), "a tool name is not an ability");
    ok(/not a capability id/.test(bad((s) => s.replace("required: tracker.issue.get", "required: mcp__x__get_issue"))), "a tool id is not a capability");
    ok(/unknown field "tools"/.test(bad((s) => s.replace("tier: fast", "tier: fast\ntools: Bash"))), "harness fields are refused");
    ok(/unknown field "model"/.test(bad((s) => s.replace("tier: fast", "tier: fast\nmodel: opus"))), "…model included");
    ok(/must match the file name/.test(bad((s) => s.replace("id: sample", "id: other"))), "the id is the file name");
    same(bad((s) => s.replace("stage: review", "stage: shipping")), "", "a stage id is free-form: the workflow (config) says which stages there are");
    ok(/is not a stage id/.test(bad((s) => s.replace("stage: review", "stage: Shipping-Now"))), "… but it has to be a stage id");
    ok(/onMissing/.test(bad((s) => s.replace("onMissing: skip-stage", "onMissing: ignore"))), "the policy is one of three");
    same(parseAgentDefinition(SOURCE.replace("onMissing: skip-stage\n", ""), "/x/agents/sample.md").def.onMissing, "block", "the default policy is block");
    const alt = parseAgentDefinition(SOURCE.replace("required: tracker.issue.get", "required: logs.query|metrics.query"), "/x/agents/sample.md");
    same([alt.problems, alt.def.capabilities.required], [[], ["logs.query|metrics.query"]], "a required entry may name alternatives");
  }

  // --- 2. rendering ------------------------------------------------------------------
  const root = path.join(tmp, "checkout");
  write(path.join(root, "agents", "sample.md"), SOURCE);
  write(path.join(root, "commands", "hello.md"), "---\ndescription: Say hello to {{org}}.\nargument-hint: <name>\n---\n\nRun in `{{swarmRoot}}`.\n");
  write(path.join(root, "packs", "acme", "pack.json"), JSON.stringify({ agents: { sample: { capabilities: { optional: ["acme.flags.read"] } } } }));
  write(path.join(root, "packs", "acme", "fragments", "sample", "rollout.md"), "Ship behind an Acme feature flag; list it with `acme.flags.read`.\n");
  write(path.join(root, "packs", "acme", "fragments", "sample", "extra.md"), "## Acme notes\nBuilds need the VPN.\n");
  write(path.join(root, "packs", "acme", "agents", "acme-auditor.md"), "---\nid: acme-auditor\ndescription: Audits flags.\ntier: standard\njob: acme.audit\nabilities: shell\ncapabilities:\n  required: acme.flags.read\n---\n\nAudit the flags.\n");
  write(path.join(root, "packs", "acme", "commands", "acme-audit.md"), "---\ndescription: Audit.\n---\n\nAudit.\n");
  const gateway = connector(
    { "tracker.issue.get": ["get_issue"], "codehost.pr.read": ["pr_get", "pr_files"], "acme.flags.read": ["flags"] },
    { "tracker.issue.get": "pass `id` and `fields: [\"status\"]`" },
  );
  const blank = config();
  // The workflow gives the sample agent a stage: that — not its file — is what makes it a stage agent of an installation.
  blank.workflow.stages.find((st) => st.id === "review")!.agent = "sample";
  const acme = config({
    packs: ["acme"],
    connectors: { gw: gateway },
    codeHost: { provider: "github", org: "acme", host: "github.com" },
    projects: [{ name: "app", defaultBranch: "trunk" }],
    harnesses: { "claude-code": { tiers: { fast: "small-model" } } },
  });
  acme.tracker.team = "Core";
  acme.tracker.statusMap = { in_review: "In Review" };
  acme.workflow.stages.find((st) => st.id === "review")!.agent = "sample";
  {
    const def = findAgent(root, blank, "sample")!;
    const r = renderAgent(def, { root, config: blank });
    same(r.problems, [], "a blank profile renders");
    ok(r.body.includes(`in \`${root}\` for <code-host organisation not configured>; default branch main; status In Review.`), "unset values say so; an unset status map is the built-in one");
    ok(r.body.includes("here `tracker.issue.get` (not connected)"), "a tool placeholder of an unconnected capability says so");
    ok(r.body.includes("if none, plan merge-dark plus staged deploy and say so.") && !r.body.includes("{{"), "a section keeps its neutral default without a pack");
    same([r.missingRequired, r.missingOptional], [["tracker.issue.get"], ["codehost.pr.read", "logs.query"]], "what is not connected");
    ok(r.toolsSection.startsWith(TOOLS_HEADING) && /Not connected here: `tracker.issue.get`, `codehost.pr.read`, `logs.query`/.test(r.toolsSection), "the tools section lists what is not connected");

    const a = renderAgent(def, { root, config: acme, toolId: (s, t) => `mcp__${s}__${t}` });
    same(a.problems, [], "the pack profile renders");
    same(a.description, "Reads issues for Core and reports.", "the description is rendered too");
    ok(a.body.includes("for acme; default branch trunk; status In Review."), "values come from the config");
    ok(a.body.includes("here mcp__gw__get_issue)"), "a tool placeholder becomes the harness's tool id");
    ok(a.body.includes("## Rollout\nShip behind an Acme feature flag; list it with `acme.flags.read`.\n\nDone.") && !a.body.includes("merge-dark"), "a pack fragment takes the place of the section's default");
    ok(a.body.trimEnd().endsWith("## Acme notes\nBuilds need the VPN."), "a fragment without a section is appended");
    same(a.capabilities, { required: ["tracker.issue.get"], optional: ["codehost.pr.read", "logs.query", "acme.flags.read"] }, "the pack adds a capability to the agent");
    ok(a.toolsSection.includes("- `tracker.issue.get` — Read one issue by key or id: title, description, status, assignee, links. `mcp__gw__get_issue`\n  How to use it here: pass `id` and `fields: [\"status\"]`"), "exact tool ids and the connector's usage note");
    ok(a.toolsSection.includes("- `codehost.pr.read`") && a.toolsSection.includes("`mcp__gw__pr_get`, `mcp__gw__pr_files`") && a.toolsSection.includes("- `acme.flags.read` `mcp__gw__flags`"), "every connected capability with all its tools");
    ok(/Not connected here: `logs.query`\./.test(a.toolsSection), "… and the one that is not");

    const withBad = parseAgentDefinition(SOURCE.replace("Done.", "Done {{nope}} {{tool:ci.runs.read}} {{status:nowhere}}."), path.join(root, "agents", "sample.md")).def;
    same(renderAgent(withBad, { root, config: acme }).problems.length, 3, "an unknown placeholder, an undeclared capability and an unknown stage are problems");

    // The Claude file.
    const file = renderClaudeAgentFile(def, { root, config: acme });
    same(file.file, path.join(".claude", "agents", "sample.md"), "where Claude Code reads it");
    same(file.tools, ["Bash", "Read", "Grep", "Glob", "ToolSearch", "mcp__gw__get_issue", "mcp__gw__pr_get", "mcp__gw__pr_files", "mcp__gw__flags"], "the exact tool list: abilities, the tool loader, the connector tools");
    same(file.model, "small-model", "the model comes from the tier map in config.harnesses");
    const lines = file.content.split("\n");
    same(lines.slice(0, 5), ["---", "name: sample", "description: Reads issues for Core and reports.", `tools: ${file.tools!.join(", ")}`, "model: small-model"], "Claude frontmatter");
    same(generatedFrom(file.content), "agents/sample.md", "the file says what it was generated from");
    ok(file.content.includes(def.version), "… and which version of it");
    ok(file.content.includes(`${TOOLS_HEADING}\n`) && file.content.includes("ToolSearch"), "the tools section, with the harness's own note");
    same(renderClaudeAgentFile(def, { root, config: blank }).model, "haiku", "the built-in tier map");
    same(renderClaudeAgentFile(def, { root, config: blank }).tools, ["Bash", "Read", "Grep", "Glob"], "no connector, no connector tools (and no tool loader)");
    same(renderClaudeAgentFile(def, { root, config: acme }).content, file.content, "rendering is deterministic");

    // The generic inline prompt.
    const inline = renderInlinePrompt(def, { root, config: acme });
    ok(inline.prompt.startsWith("# sample\n\nReads issues for Core and reports.\n\nYou may: run shell commands; read files; search files by name and content.\n\n"), "the inline prompt carries id, description and abilities");
    ok(inline.prompt.includes("`gw/get_issue`") && !inline.prompt.includes("mcp__") && !inline.prompt.includes("ToolSearch"), "… with harness-neutral tool ids and no harness note");
  }

  // --- 3. renderAll ------------------------------------------------------------------
  {
    const out = path.join(tmp, "out");
    const first = renderAll({ root, config: acme, outDir: out });
    same(first.problems, [], "no problems");
    same(first.written.sort(), [".claude/agents/acme-auditor.md", ".claude/agents/sample.md", ".claude/commands/acme-audit.md", ".claude/commands/hello.md"], "core and pack agents and commands are written");
    const hello = fs.readFileSync(path.join(out, ".claude/commands/hello.md"), "utf8");
    ok(hello.startsWith("---\ndescription: Say hello to acme.\nargument-hint: <name>\n# Generated from commands/hello.md.") && hello.endsWith(`\n---\n\nRun in \`${root}\`.\n`), "a rendered command");
    const unused = renderAll({ root, config: config(), dryRun: true });
    same([unused.notInWorkflow, unused.files.some((f) => f.id === "sample")], [["sample"], false], "an agent that works stages is not rendered while the workflow gives it none");
    const second = renderAll({ root, config: acme, outDir: out });
    same([second.written, second.removed, second.unchanged.length], [[], [], 4], "a second render changes nothing");

    write(path.join(out, ".claude/agents/handmade.md"), "---\nname: handmade\ntools: Bash\n---\n\nBy hand.\n");
    const off = renderAll({ root, config: blank, outDir: out });
    same(off.removed.sort(), [".claude/agents/acme-auditor.md", ".claude/commands/acme-audit.md"], "switching a pack off removes its rendered files");
    same(off.written.sort(), [".claude/agents/sample.md", ".claude/commands/hello.md"], "… and the others are rendered again for the new config");
    ok(fs.existsSync(path.join(out, ".claude/agents/handmade.md")), "a hand-written file is left alone");

    write(path.join(out, ".claude/agents/sample.md"), "---\nname: sample\ntools: Bash\n---\n\nMine.\n");
    const blocked = renderAll({ root, config: blank, outDir: out });
    same(blocked.skipped, [".claude/agents/sample.md"], "a hand-written file in the way is not overwritten");
    ok(blocked.problems.some((p) => /was not generated/.test(p)), "… and reported");

    same(renderAll({ root, config: config({ packs: ["nope"] }), outDir: out, dryRun: true }).problems.filter((p) => /pack 'nope'/.test(p)).length, 1, "an enabled pack that does not exist is a problem");
    const dup = path.join(tmp, "dup");
    fs.cpSync(root, dup, { recursive: true });
    write(path.join(dup, "packs", "acme", "agents", "sample.md"), SOURCE);
    ok(loadSources(dup, acme).problems.some((p) => /already defined/.test(p)), "a pack cannot redefine a core agent");
    same(renderAll({ root, config: config({ harness: { default: "other" } }), outDir: out, dryRun: true }).files, [], "a harness without a file renderer gets no files");
  }

  // --- 4. the missing-capability policy ------------------------------------------------
  {
    const def = findAgent(root, blank, "sample")!;
    const { packs } = loadPacks(root, ["acme"]);
    same(capabilityGate(def, acme, packs), { action: "run" }, "everything required is connected");
    const skip = capabilityGate(def, blank);
    same([skip.action, (skip as any).missing], ["skip", ["tracker.issue.get"]], "skip-stage");
    const block = capabilityGate({ ...def, onMissing: "block" }, blank);
    same(block.action === "block" && block.reason, "blocked: sample cannot run — connect tracker.issue.get in Settings (Connectors)", "block says what to connect");
    same(capabilityGate({ ...def, onMissing: "degrade" }, blank), { action: "run" }, "degrade runs anyway");
    same(capabilityGate(null, blank), { action: "run" }, "an agent without a canonical definition is not judged");
    const either = { ...def, onMissing: "block" as const, capabilities: { required: ["logs.query|metrics.query"], optional: [] } };
    same(capabilityGate(either, config({ connectors: { m: connector({ "metrics.query": ["q"] }) } })).action, "run", "one alternative is enough");
    same(capabilityGate(either, blank).action === "block" && (capabilityGate(either, blank) as any).reason.includes("logs.query or metrics.query"), true, "alternatives read as a choice");
    same(capabilityGate(either, config({ connectors: { m: { ...connector({ "metrics.query": ["q"] }), enabled: false } } })).action, "block", "a disabled connector provides nothing");

    const feature = (key: string, stage: string) => ({ key, stage, title: key }) as unknown as Feature;
    const features = [feature("A-1", "analyzing"), feature("A-2", "review"), feature("A-3", "implementing"), feature("A-4", "testing"), feature("A-5", "analyzing_metrics"), feature("A-6", "discovered")];
    const agents = { analyzing: "analyst", review: "reviewer", implementing: "coder", testing: "tester" };
    const gate = (agent: string): CapabilityGate =>
      agent === "analyst"
        ? { action: "block", missing: ["tracker.issue.get"], reason: "blocked: analyst cannot run — connect tracker.issue.get in Settings (Connectors)" }
        : agent === "reviewer" || agent === "tester"
          ? { action: "skip", missing: ["codehost.pr.read"], reason: `skipped: ${agent} needs codehost.pr.read, which no connector provides` }
          : { action: "run" };
    // The full lifecycle with these agents and no other: a stage the map does not name has none.
    const lifecycle = resolveLifecycle({ stages: templateStages("full").map((st) => (st.kind === "agent" ? { ...st, agent: (agents as Record<string, string>)[st.id] ?? "" } : st)) });
    const { rows, cleared } = computeNext({ features, lifecycle, triggered: ["A-1", "A-3"], leaseLive: () => false, gate });
    same(
      rows.map((r) => [r.key, r.nextAgent, r.skipTo ?? null, r.missing ?? null]),
      [["A-1", null, null, ["tracker.issue.get"]], ["A-2", null, "verifying", ["codehost.pr.read"]], ["A-3", "coder", null, null], ["A-4", null, null, ["codehost.pr.read"]], ["A-5", null, "done", null], ["A-6", null, null, null]],
      "blocked, skipped, dispatched; a stage that cannot be skipped blocks; a check stage left without an agent is skipped, any other waits",
    );
    ok(/^skipped: no agent is configured for stage analyzing_metrics/.test(rows[4].reason) && /^no agent is configured/.test(rows[5].reason), "… each with its reason");
    ok(/connect tracker.issue.get in Settings/.test(rows[0].reason), "the blocked row says what to connect");
    ok(/cannot be skipped; connect codehost.pr.read in Settings/.test(rows[3].reason), "… so does a skip that falls back to blocking");
    same(cleared, ["A-3"], "the trigger of a blocked feature is kept for when the capability is connected");

    // The engine CLI, with the shipped agents and no connector at all.
    const swarm = path.join(tmp, "blank-swarm");
    write(path.join(swarm, ".swarm", "config.json"), JSON.stringify({ version: 6, workflow: { template: "full" } }));
    const engine = (args: string[], input = "") => {
      const r = spawnSync("npx", ["tsx", "engine/cli.ts", ...args], { cwd: REPO, env: { ...process.env, ...dataDir(swarm) }, input, encoding: "utf8" });
      assert.equal(r.status, 0, `engine ${args.join(" ")}: ${r.stderr}`);
      return JSON.parse(r.stdout);
    };
    engine(["reconcile"], JSON.stringify(["BB-1", "BB-2", "BB-3"].map((key) => ({ key, title: key, source: "assigned" }))));
    engine(["set-stage", "BB-2", "analyzing_metrics", "--by", "test", "--force"]);
    engine(["set-stage", "BB-3", "implementing", "--by", "test", "--force"]);
    const next = engine(["next"]) as Array<{ key: string; stage: string; nextAgent: string | null; reason: string; missing?: string[] }>;
    const row = (key: string) => next.find((r) => r.key === key)!;
    same([row("BB-1").nextAgent, row("BB-1").missing], [null, ["tracker.issue.get"]], "next: the analyst is not dispatched without a tracker");
    ok(/connect tracker.issue.get in Settings/.test(row("BB-1").reason), "… and the row says what to connect");
    same([row("BB-2").stage, row("BB-2").nextAgent], ["done", null], "next: the metrics stage is skipped when nothing can be queried");
    same(row("BB-3").nextAgent, "feature-implementer", "next: an agent that requires nothing is dispatched");
    const skipped = engine(["feature", "BB-2"]);
    const last = skipped.history.at(-1);
    same([last.from, last.to, last.by], ["analyzing_metrics", "done", "engine"], "the skip is a recorded transition");
    ok(/skipped: metrics-analyst needs logs.query\|metrics.query/.test(last.note) && skipped.logs.some((l: any) => /skipped: metrics-analyst/.test(l.msg)), "… with the reason in history and log");
    same(engine(["next"]).find((r: any) => r.key === "BB-2").stage, "done", "a second `next` leaves it there");

    // `render --check` on the shipped sources.
    const check = spawnSync("npx", ["tsx", "engine/cli.ts", "render", "--check"], { cwd: REPO, env: { ...process.env, ...dataDir(swarm) }, encoding: "utf8" });
    const report = JSON.parse(check.stdout);
    same([report.harness, report.written], ["claude-code", []], "render --check writes nothing");
    // (With every optional module off: the lifecycle's agents and commands; those of a module are held back.)
    ok(report.agents >= 12 && report.commands >= 7, `… and counts the shipped agents and commands in use (${report.agents}, ${report.commands})`);
  }

  // --- 5. the Claude adapter ---------------------------------------------------------
  {
    const repoDir = path.join(tmp, "adapter-checkout");
    fs.cpSync(root, repoDir, { recursive: true });
    const swarmDir = path.join(tmp, "adapter-swarm", ".swarm");
    write(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, packs: ["acme"], connectors: { gw: gateway } }));
    const ctx = { swarmDir, repoDir };
    const source = fs.readFileSync(path.join(repoDir, "agents", "sample.md"), "utf8");

    ok(claudeCodeAdapter.hasAgentDefinition(ctx, "sample") && claudeCodeAdapter.hasAgentDefinition(ctx, "acme-auditor"), "core and pack agents have a definition");
    same(claudeCodeAdapter.hasAgentDefinition(ctx, "nobody"), false, "an unknown id has none");
    const rendered = claudeCodeAdapter.renderAgent(ctx, "sample")!;
    same([rendered.id, rendered.file, rendered.version, rendered.model], ["sample", path.join(".claude", "agents", "sample.md"), sourceVersion(source), "haiku"], "renderAgent: file, version of the canonical source, model of the tier");
    same(rendered.missingOptional, ["logs.query"], "… and what is not connected");
    same(claudeCodeAdapter.renderAgent(ctx, "nobody"), null, "nothing to render for an unknown agent");
    ok(!fs.existsSync(path.join(repoDir, ".claude")), "renderAgent writes nothing");

    const policy = claudeCodeAdapter.launchPolicy(ctx, { agent: "sample" });
    same([policy.agentDef, policy.agentVersion], ["sample", sourceVersion(source)], "a run records the version of the canonical source");
    same(policy.mcp?.servers, ["gw"], "its MCP servers are the connectors its capabilities resolve to");
    const cmd = claudeCodeAdapter.buildCommand(ctx, { prompt: "go", sessionId: "s", policy, baseEnv: {} });
    same(cmd.args.slice(cmd.args.indexOf("--agent"), cmd.args.indexOf("--agent") + 2), ["--agent", "sample"], "started with --agent");
    same(fs.readFileSync(path.join(repoDir, rendered.file!), "utf8"), rendered.content, "launching writes the rendered file");

    // The source changes: the next launch runs the new version from a refreshed file.
    fs.writeFileSync(path.join(repoDir, "agents", "sample.md"), source.replace("Done.", "Done, again."));
    const policy2 = claudeCodeAdapter.launchPolicy(ctx, { agent: "sample" });
    ok(policy2.agentVersion !== policy.agentVersion, "an edited source is a new version");
    claudeCodeAdapter.buildCommand(ctx, { prompt: "go", sessionId: "s", policy: policy2, baseEnv: {} });
    ok(fs.readFileSync(path.join(repoDir, rendered.file!), "utf8").includes("Done, again."), "… and the file is rendered again at launch");

    // A pack switched off: its agent is no definition any more, even though a rendered file is still there.
    renderAll({ root: repoDir, config: loadConfig({ root: path.dirname(swarmDir) }) });
    ok(fs.existsSync(path.join(repoDir, ".claude/agents/acme-auditor.md")), "the pack agent was rendered");
    fs.writeFileSync(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, connectors: { gw: gateway } }));
    same(claudeCodeAdapter.hasAgentDefinition(ctx, "acme-auditor"), false, "a stale rendered file is not a definition");
    // A hand-written harness file with no canonical source still works.
    write(path.join(repoDir, ".claude/agents/handmade.md"), "---\nname: handmade\nmodel: haiku\ntools: Bash\n---\n\nBy hand.\n");
    same([claudeCodeAdapter.hasAgentDefinition(ctx, "handmade"), claudeCodeAdapter.renderAgent(ctx, "handmade")], [true, null], "a hand-written file is a definition without a render");
  }

  // --- 6. Agent Settings validation ---------------------------------------------------
  {
    const swarmDir = path.join(tmp, "settings-swarm", ".swarm");
    write(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, packs: ["acme"], connectors: { gw: gateway } }));
    const d = { repoDir: root, swarmDir, runs: () => [], log: () => {} };
    const target = { name: "sample", file: path.join(root, "agents", "sample.md") };
    same(validateContent(d, target, SOURCE), null, "the source is valid");
    ok(/a tier, not a model name/.test(validateContent(d, target, SOURCE.replace("tier: fast", "tier: sonnet")) ?? ""), "a model name is refused");
    ok(/unknown field "tools"/.test(validateContent(d, target, SOURCE.replace("tier: fast", "tier: fast\ntools: Bash, mcp__gw__get_issue")) ?? ""), "a tool list is refused");
    ok(/unknown capability 'tracker.issue.frobnicate'/.test(validateContent(d, target, SOURCE.replace("optional: codehost.pr.read", "optional: tracker.issue.frobnicate")) ?? ""), "a capability outside the vocabulary is refused");
    same(validateContent(d, target, SOURCE.replace("optional: codehost.pr.read", "optional: acme.flags.read")), null, "a pack's or a connector's own capability is accepted");
    ok(/id must stay 'sample'/.test(validateContent(d, target, SOURCE.replace("id: sample", "id: other")) ?? ""), "the id cannot change");
    ok(/unknown placeholder/.test(validateContent(d, target, SOURCE.replace("Done.", "{{nope}}")) ?? ""), "an unresolvable placeholder is refused");
    ok(/unknown harness 'vim'/.test(validateContent(d, target, SOURCE.replace("tier: fast", "tier: fast\nharness: vim")) ?? ""), "an unregistered harness is refused");
  }

  // --- 7. config ---------------------------------------------------------------------
  {
    same(DEFAULT_CONFIG.harnesses["claude-code"].tiers, { fast: "haiku", standard: "sonnet", reasoning: "opus" }, "the default tier map");
    same(DEFAULT_CONFIG.packs, [], "a fresh install has no pack");
    same(validateConfig(config({ packs: ["acme"], harnesses: { codex: { tiers: { fast: "x" } } } })).problems, [], "packs and harnesses validate");
    ok(validateConfig({ ...config(), packs: ["../x"] }).problems.some((p) => /packs\[0\]/.test(p)), "a pack name is not a path");
    ok(validateConfig({ ...config(), harnesses: { "claude-code": { tiers: { huge: "x" } } } }).warnings.some((w) => /harnesses\.claude-code\.tiers\.huge/.test(w)), "an unknown tier is flagged");
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`ok — ${checks} checks`);
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  console.error(`(sandbox kept at ${tmp})`);
  process.exit(1);
});
