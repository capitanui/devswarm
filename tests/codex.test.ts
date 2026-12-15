/**
 * Codex CLI adapter.
 *
 * No Codex run is ever started: the adapter is exercised as a pure function
 * of config and launch spec, and — for the one end-to-end part — through the
 * RunRegistry with a stub `codex` executable first on PATH that records how
 * it was started and plays back a log.
 *
 * The log fixtures under tests/fixtures/codex-documented/ are
 * DOCUMENTATION-DERIVED: written by hand from the documented
 * `codex exec --json` event schema (see the spike notes at the top of
 * ui/server/harness/codex.ts). They were not captured from a real run, and
 * every one says so in its first line. They pin how the adapter reads the
 * documented schema; they do not prove what the CLI emits.
 *
 *   1. capability flags: `unknown` is always `false`;
 *   2. command construction for representative launch specs;
 *   3. the guard: permission policy → sandbox and approval settings;
 *   4. MCP config rendering, and where secrets go;
 *   5. event parsing, end state, usage and cost from the fixtures;
 *   6. one launch through the registry with the stub CLI;
 *   7. the Claude Code adapter is unchanged by all of it.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { dataDir, useDataDir } from "./data-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "codex-documented");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
useDataDir(path.join(tmp, "unused-data-dir"));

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
const ok = (cond: unknown, what: string): void => same(!!cond, true, what);
const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

const agentSource = (id: string, extra: string, body = `You are ${id}. Read the issue with \`tracker.issue.get\`.`): string =>
  `---\nid: ${id}\ndescription: Test agent ${id}.\n${extra}\n---\n\n${body}\n`;

const SECRET = "s3cr3t-token-0123456789";
const ENV_SECRET = "stdio-s3cr3t-abcdef";

/** Values of the `-c key=value` arguments, by key. */
function overrides(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  args.forEach((a, i) => {
    if (args[i - 1] !== "-c") return;
    const at = a.indexOf("=");
    out[a.slice(0, at)] = a.slice(at + 1);
  });
  return out;
}
const flag = (args: string[], name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

async function main(): Promise<void> {
  const { codexAdapter, codexMcpEntries, CODEX, MCP_ENV_LAUNCHER } = await import("../ui/server/harness/codex.ts");
  const { spawnSync } = await import("node:child_process");
  const harness = await import("../ui/server/harness/index.ts");
  const { claudeCodeAdapter } = harness;
  const { RunRegistry } = await import("../ui/server/runs.ts");
  const { costOf, priceFor } = await import("../ui/server/harness/cost.ts");

  // A checkout with three agents, and a data directory with a config.
  const checkout = path.join(tmp, "checkout");
  write(path.join(checkout, "agents", "implementer.md"), agentSource("implementer", "tier: reasoning\nstage: implementing\nabilities: shell, read, search, edit, write, worktree\ncapabilities:\n  required: tracker.issue.get\n  optional: codehost.pr.read\nonMissing: block"));
  write(path.join(checkout, "agents", "reader.md"), agentSource("reader", "tier: fast\njob: test\nabilities: read, search\ncapabilities:\n  optional: tracker.issue.get\nonMissing: degrade"));
  write(path.join(checkout, "agents", "tracker-sync.md"), agentSource("tracker-sync", "tier: fast\njob: test\nabilities: shell\ncapabilities:\n  required: tracker.issue.get\nonMissing: block"));
  const root = path.join(tmp, "data");
  const swarmDir = path.join(root, ".swarm");
  const ctx = { swarmDir, repoDir: checkout };
  const projectPath = path.join(tmp, "projects", "shop");
  const baseConfig = {
    version: 6,
    app: { name: "acme-swarm" },
    projects: [{ name: "shop", repo: "acme/shop", path: projectPath }],
    harness: { default: "codex" },
    connectors: {
      tracker: {
        kind: "tracker",
        provider: "stub",
        enabled: true,
        mcp: { transport: "http", url: "https://tracker.example.test/mcp", headers: { Authorization: "Bearer ${secret:tracker-token}", "X-Team": "acme" } },
        capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.update": ["save_issue", "delete_issue"] },
        notes: { "tracker.issue.get": "pass the key as `id`" },
      },
      code: {
        kind: "codehost",
        provider: "stub",
        enabled: true,
        mcp: { transport: "stdio", command: "code-mcp", args: ["--read-only", "serve"], env: { CODE_TOKEN: "${env:CODEX_TEST_CODE_TOKEN}", PATH: "/opt/code/bin" } },
        capabilities: { "codehost.pr.read": ["get_pr"], "codehost.pr.create": ["create_pr"] },
      },
      unused: { kind: "generic", provider: "stub", enabled: true, mcp: { transport: "http", url: "https://unused.example.test/mcp" }, capabilities: { "docs.search": ["search"] } },
    },
    secrets: { "tracker-token": "env:CODEX_TEST_TRACKER_TOKEN" },
  };
  const setConfig = (extra: Record<string, unknown> = {}) => write(path.join(swarmDir, "config.json"), JSON.stringify({ ...baseConfig, ...extra }));
  setConfig();
  process.env.CODEX_TEST_TRACKER_TOKEN = SECRET;
  process.env.CODEX_TEST_CODE_TOKEN = ENV_SECRET;

  // --- 1. registry and capability flags ---------------------------------------
  {
    same(harness.listHarnesses().map((h) => h.id), ["claude-code", "codex"], "Claude Code and Codex are registered");
    same(harness.getHarness("codex"), codexAdapter, "the adapter is found by id");
    same(harness.DEFAULT_HARNESS, "claude-code", "the built-in default is still Claude Code");
    same(harness.harnessOf({ harness: "codex" }), codexAdapter, "a record of a Codex run is read by the Codex adapter");
    same(harness.harnessOf({}), claudeCodeAdapter, "… and one without a harness by Claude Code, as before");
    const bin = path.join(tmp, "detect-bin");
    write(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(bin, "codex"), 0o755);
    same(codexAdapter.detect({ PATH: bin }), { available: true, path: path.join(bin, "codex") }, "detect finds the CLI on PATH without running it");
    same(codexAdapter.detect({ PATH: path.join(tmp, "nowhere") }), { available: false, path: undefined }, "… and says so when it is not there");

    const caps = codexAdapter.capabilities as unknown as Record<string, boolean>;
    const evidence = codexAdapter.evidence as Record<string, string>;
    same(Object.keys(evidence).sort(), Object.keys(caps).sort(), "every capability flag says how it was established");
    for (const [k, how] of Object.entries(evidence)) {
      if (how === "unknown") same(caps[k], false, `${k}: unknown means the flag is false`);
      ok(how !== "verified-from-help", `${k}: nothing claims to be verified from --help (the CLI was not installed for the spike)`);
    }
    same(
      [caps.subagents, caps.budgetCap, caps.reportsCost, caps.callerSessionId, caps.forkOnResume, caps.toolAllowlist, caps.agentDefinitions, caps.fallbackModel],
      [false, false, false, false, false, false, false, false],
      "what the spike did not establish is off",
    );
    same([caps.resume, caps.effort, caps.mcpToolAllowlist, caps.settingsIsolation], [true, true, true, true], "what the documentation states is on");
    same([caps.strictMcp, evidence.strictMcp, caps.hooks, evidence.hooks], [false, "unknown", false, "unknown"], "an exclusive server set was not established end to end, and hooks are not used: both are off");
    same(codexAdapter.newSessionId(), undefined, "the CLI assigns the session id");
    const src = fs.readFileSync(path.join(path.dirname(HERE), "ui", "server", "harness", "codex.ts"), "utf8");
    ok(/SPIKE/.test(src) && /verified-from-docs/.test(src) && /unknown → false/.test(src) && /https:\/\/developers\.openai\.com\/codex\//.test(src), "the adapter's header records the spike with sources");
  }

  // --- 2. command construction ---------------------------------------------------
  {
    // An agent with a definition, reasoning tier, no model configured for the tier.
    const policy = codexAdapter.launchPolicy(ctx, { agent: "implementer" });
    const o = overrides(policy.args);
    same(policy.args.slice(0, 3), ["--json", "--skip-git-repo-check", "--ignore-user-config"], "JSON events, and the user's own config is left out");
    same(flag(policy.args, "--model"), undefined, "no model configured for the tier: the CLI's default model");
    same([o.model_reasoning_effort, policy.effort], ['"high"', "high"], "… and the tier becomes the reasoning effort");
    same([flag(policy.args, "--sandbox"), o.approval_policy], ["workspace-write", '"never"'], "an agent that writes gets a writable workspace; nothing waits for approval");
    same(o["sandbox_workspace_write.network_access"], "true", "sandboxed commands may use the network (git)");
    same(o["sandbox_workspace_write.writable_roots"], JSON.stringify([root, projectPath, path.join(path.dirname(projectPath), "acme-swarm-worktrees")]).replace(/,/g, ", "), "the data directory, the projects and their worktrees are writable");
    same([o.web_search, o["features.multi_agent"]], ['"disabled"', "false"], "no web search and no agents spawned by the CLI itself");
    same([policy.agentDef, typeof policy.agentVersion, policy.budgetUsd, policy.engineBudget, policy.timeoutMs], ["implementer", "string", 10, true, 120 * 60_000], "definition, budget (enforced by the engine) and the default wall-clock limit");
    same(policy.mcp?.servers, ["tracker", "code"], "only the connectors that provide its capabilities");
    same(policy.mcp?.tools, ["tracker/get_issue", "code/get_pr"], "tools are named <connector>/<tool>");
    same(policy.isolation?.level, "connector-tools", "the isolation level is stated");
    ok(/sandbox/.test(policy.isolation!.note) && /weaker/.test(policy.isolation!.note), "… with what is weaker than on a harness with a per-tool allowlist");
    ok(!JSON.stringify(policy).includes(SECRET) && !JSON.stringify(policy).includes(ENV_SECRET), "the policy holds no secret");

    const cmd = codexAdapter.buildCommand(ctx, { prompt: "Implement DEMO-1.", policy, baseEnv: { PATH: "/usr/bin", HOME: "/home/x" } });
    same(cmd.command, "codex", "the command");
    same([cmd.args[0], cmd.args.at(-1)], ["exec", "-"], "`codex exec … -`: the prompt comes on stdin");
    ok(!cmd.args.includes("resume"), "a new session is not a resume");
    ok(!cmd.args.includes("--agent") && !cmd.args.includes("-p") && !cmd.args.some((a) => a.includes("mcp__")), "nothing of another harness on the command line");
    ok(cmd.stdin!.startsWith("# implementer\n\nTest agent implementer.\n\nYou may: run shell commands; read files;"), "stdin starts with the agent's instructions, rendered inline");
    ok(cmd.stdin!.includes("`tracker/get_issue`") && cmd.stdin!.includes("How to use it here: pass the key as `id`"), "… with the exact tools of this environment and the connector's note");
    ok(cmd.stdin!.includes("is the tool `<tool>` of the MCP server `<connector>`"), "… and how this harness names them");
    ok(cmd.stdin!.endsWith("\n\n---\n\n# Your task now\n\nImplement DEMO-1.\n"), "… followed by the task");
    ok(!/ToolSearch|Task tool|\.claude\//.test(cmd.stdin!), "the instructions rely on nothing Claude-only");
    ok(!cmd.args.join("\n").includes("Implement DEMO-1."), "the prompt is not on the command line");
    same(JSON.parse(cmd.logPreamble!), { type: "swarm.run", harness: "codex", model: null, price: null, promptChars: cmd.stdin!.length }, "the log's first line records the model and price of the run, and the size of its prompt");

    // A model per tier and a price table.
    setConfig({ harnesses: { codex: { tiers: { reasoning: "big-model", fast: "small-model" }, prices: { "big-model": { input: 3, cachedInput: 0.3, output: 15 }, default: { input: 1, output: 2 } } } } });
    const priced = codexAdapter.launchPolicy(ctx, { agent: "implementer" });
    same([flag(priced.args, "--model"), priced.model, overrides(priced.args).model_reasoning_effort], ["big-model", "big-model", undefined], "a configured tier model is passed; the effort is left to it");
    same(JSON.parse(codexAdapter.buildCommand(ctx, { prompt: "x", policy: priced, baseEnv: {} }).logPreamble!).price, { input: 3, cachedInput: 0.3, output: 15 }, "… and its price goes into the log");
    same(codexAdapter.models({ harnesses: { codex: { tiers: { reasoning: "big-model" } } } }).tiers, { fast: undefined, standard: undefined, reasoning: "big-model" }, "models(): the tier map of config harnesses.codex");
    same(codexAdapter.models(null).effort, { fast: "low", standard: "medium", reasoning: "high" }, "… and effort per tier where no model is set");

    // A model alias of another harness means its tier here.
    const alias = codexAdapter.launchPolicy(ctx, { agent: "tracker-sync", model: "haiku" });
    same([flag(alias.args, "--model"), alias.model], ["small-model", "small-model"], 'a launch that names "haiku" gets the fast tier\'s model');
    same(overrides(alias.args).model_reasoning_effort, '"low"', "a leaf job keeps its low effort");
    const named = codexAdapter.launchPolicy(ctx, { agent: "tracker-sync", model: "some-model-x" });
    same(flag(named.args, "--model"), "some-model-x", "any other model name is passed as it is");
    setConfig();

    // A job without a definition: the capabilities of the launch, usage notes on the prompt.
    const job = codexAdapter.launchPolicy(ctx, { agent: "made-up-job", capabilities: ["tracker.issue.get", "cloud.resources.read"] });
    same([job.agentDef, job.mcp?.servers, job.mcp?.missing, job.mcp?.capabilities], [undefined, ["tracker"], ["cloud.resources.read"], ["tracker.issue.get", "cloud.resources.read"]], "a job gets the connectors of its capability list");
    same(job.connectorNotes, ["tracker.issue.get (tracker): pass the key as `id`"], "… and their usage notes");
    same(codexAdapter.buildCommand(ctx, { prompt: "Look it up.", policy: job, baseEnv: {} }).stdin, "Look it up.\n\nHow to use the connected services here (from the connector settings):\n- tracker.issue.get (tracker): pass the key as `id`\n", "its stdin is the prompt with the notes, and no agent instructions");
    same(codexAdapter.launchPolicy(ctx, { agent: "made-up-job" }).mcp?.servers, [], "a job with no capability list gets no server");

    // A resume continues the session: no instructions again, `resume <id>` before the prompt marker.
    const resumed = codexAdapter.buildCommand(ctx, { prompt: "Continue.", resumeSessionId: "0199a213-81c0-7800-8aa1-bbab2a035a53", policy, baseEnv: {} });
    same(resumed.args.slice(-3), ["resume", "0199a213-81c0-7800-8aa1-bbab2a035a53", "-"], "a resume names the session");
    same(resumed.args.slice(0, resumed.args.indexOf("resume")), codexAdapter.buildCommand(ctx, { prompt: "Continue.", policy, baseEnv: {} }).args.slice(0, -1), "… with the flags of a new run, all before `resume` (see the spike notes: read from the CLI's source, not run)");
    same(resumed.stdin, "Continue.\n", "… and sends only the prompt");

    // Switches.
    setConfig({ runs: { projectSettingsOnly: false, strictMcp: false, budgetsUsd: { implementer: 0 }, timeoutMinutes: { implementer: 0 }, effort: { implementer: "xhigh" } } });
    const open = codexAdapter.launchPolicy(ctx, { agent: "implementer" });
    ok(!open.args.includes("--ignore-user-config"), "with both isolation switches off the user's config is loaded");
    same([open.mcp, open.isolation?.level, Object.keys(overrides(open.args)).some((k) => k.startsWith("mcp_servers."))], [undefined, "none", false], "… and no server set is given");
    same([open.budgetUsd, open.engineBudget, open.timeoutMs, open.effort], [undefined, undefined, undefined, "xhigh"], "budget 0 and timeout 0 switch the limits off; runs.effort wins");
    setConfig({ runs: { restrictJobTools: false } });
    same(codexAdapter.launchPolicy(ctx, { agent: "made-up-job", capabilities: ["tracker.issue.get"] }).isolation?.level, "server-set", "without the tool restriction a job is limited by its server set only");
    setConfig();

    // The explanation for the Settings view.
    const ex = codexAdapter.explainPolicy(ctx, "implementer");
    same([ex.family, ex.model, ex.budget, ex.effort.value, ex.budgetEnforcedBy, ex.timeoutMinutes, ex.agentMode], ["reasoning", "the CLI's default model", { value: 10, source: "built-in reasoning-tier default" }, "high", "engine", 120, true], "explainPolicy: model, budget, effort, who enforces the cap, the time limit");
    same([ex.args[0], ex.args.at(-1), ex.mcpServers, ex.toolAllowlist], ["exec", "-", ["tracker", "code"], ["tracker/get_issue", "code/get_pr"]], "… the command line and the connector tools");
    ok(ex.warnings!.some((w) => /no price for the CLI's default model/.test(w)) && ex.warnings!.some((w) => /when a turn completes/.test(w)), "… and what the engine cannot enforce: no price, usage only per turn");
    ok(ex.warnings!.some((w) => /estimate/.test(w) && /floor/.test(w)), "… that the budget inside a turn works on an estimate");
    ok(ex.warnings!.some((w) => /SWARM_MCP_\*/.test(w) && /shell_environment_policy\.exclude/.test(w) && /not confirmed against a CLI/.test(w)), "… where the connector credentials are, and that keeping them from the model's commands rests on the documentation");
    ok(ex.warnings!.some((w) => /not established that nothing else/.test(w)), "… and that the server set is not known to be exclusive");
    ok(ex.warnings!.some((w) => /headers and env never are/.test(w)), "… and that only a URL or an argument can put a credential on the command line");
    ok(ex.isolation?.level === "connector-tools" && ex.guard!.some((g) => /sandbox workspace-write/.test(g)), "… with the isolation note and the guard");
    ok(!JSON.stringify(ex).includes(SECRET), "the explanation holds no secret");
  }

  // --- 3. the guard -----------------------------------------------------------------
  {
    const reader = codexAdapter.renderGuard(ctx, { agent: "reader" });
    same(reader.args, ["--sandbox", "read-only", "-c", 'approval_policy="never"'], "an agent that only reads runs in the read-only sandbox");
    ok(/only reads/.test(reader.summary[0]) && /nothing waits/.test(reader.summary[1]), "… and the summary says why");
    const impl = codexAdapter.renderGuard(ctx, { agent: "implementer" });
    same(impl.args.slice(0, 2), ["--sandbox", "workspace-write"], "one with shell, edit or write gets workspace-write");
    ok(impl.summary.some((s) => /push guard/.test(s)), "… and the summary points at the push guard for the network");
    same(codexAdapter.renderGuard(ctx, { agent: "made-up-job" }).args.slice(0, 2), ["--sandbox", "workspace-write"], "a job without a definition gets workspace-write");
    ok(![...reader.args, ...impl.args].some((a) => /dangerously|yolo/.test(a)), "the sandbox is never bypassed by default");
    setConfig({ harnesses: { codex: { sandbox: "read-only", networkAccess: false } } });
    same(codexAdapter.renderGuard(ctx, { agent: "implementer" }).args.slice(0, 2), ["--sandbox", "read-only"], "config harnesses.codex.sandbox overrides the mapping");
    setConfig({ harnesses: { codex: { networkAccess: false } } });
    same(overrides(codexAdapter.renderGuard(ctx, { agent: "implementer" }).args)["sandbox_workspace_write.network_access"], "false", "… and networkAccess the network");
    setConfig({ harnesses: { codex: { sandbox: "danger-full-access" } } });
    const off = codexAdapter.renderGuard(ctx, { agent: "implementer" });
    ok(off.args[1] === "danger-full-access" && off.summary.some((s) => /sandbox is OFF/.test(s)), "switching the sandbox off is possible only explicitly, and it is said plainly");
    setConfig();
  }

  // --- 4. MCP config ------------------------------------------------------------------
  {
    const http = { name: "tracker", mcp: { transport: "http" as const, url: "https://t.example.test/mcp", headers: { Authorization: "Bearer abc", "X-Team": 'a "b"' } }, secretValues: [] };
    const stdio = { name: "code", mcp: { transport: "stdio" as const, command: "code-mcp", args: ["--flag", "a b"], env: { CODE_TOKEN: "tok", PATH: "/opt/bin" } }, secretValues: [] };
    same(
      codexAdapter.renderMcpConfig([http, stdio]),
      [
        'mcp_servers.tracker.url = "https://t.example.test/mcp"',
        'mcp_servers.tracker.http_headers = { Authorization = "Bearer abc", X-Team = "a \\"b\\"" }',
        'mcp_servers.code.command = "code-mcp"',
        'mcp_servers.code.args = ["--flag", "a b"]',
        'mcp_servers.code.env = { CODE_TOKEN = "tok", PATH = "/opt/bin" }',
        "",
      ].join("\n"),
      "renderMcpConfig: config.toml entries, values written as given",
    );
    same(codexAdapter.renderMcpConfig([]), "", "no server, no text");
    const viaEnv = codexMcpEntries([http, stdio], { viaEnv: true, enabledTools: { tracker: ["get_issue"], code: [] } });
    same(
      viaEnv.lines,
      [
        'mcp_servers.tracker.url = "https://t.example.test/mcp"',
        'mcp_servers.tracker.env_http_headers = { Authorization = "SWARM_MCP_TRACKER_AUTHORIZATION", X-Team = "SWARM_MCP_TRACKER_X_TEAM" }',
        'mcp_servers.tracker.enabled_tools = ["get_issue"]',
        `mcp_servers.code.command = ${JSON.stringify(process.execPath)}`,
        `mcp_servers.code.args = [${[MCP_ENV_LAUNCHER, "CODE_TOKEN=SWARM_MCP_CODE_ENV_CODE_TOKEN", "PATH=SWARM_MCP_CODE_ENV_PATH", "--", "code-mcp", "--flag", "a b"].map((a) => JSON.stringify(a)).join(", ")}]`,
        'mcp_servers.code.env_vars = ["SWARM_MCP_CODE_ENV_CODE_TOKEN", "SWARM_MCP_CODE_ENV_PATH"]',
        "mcp_servers.code.enabled_tools = []",
      ],
      "for a launch: header values and a stdio environment are named, not written; a stdio server starts through the launcher; each server lists its tools",
    );
    same(viaEnv.env, { SWARM_MCP_TRACKER_AUTHORIZATION: "Bearer abc", SWARM_MCP_TRACKER_X_TEAM: 'a "b"', SWARM_MCP_CODE_ENV_CODE_TOKEN: "tok", SWARM_MCP_CODE_ENV_PATH: "/opt/bin" }, "… and the values go into the environment of the CLI, each under a name of its own");
    ok(!viaEnv.lines.join("\n").includes('"tok"') && !viaEnv.lines.some((l) => /\.env = |http_headers = \{ Authorization = "Bearer/.test(l)), "no value is ever written into an entry of a launch");
    const twice = codexMcpEntries([stdio, { ...stdio, name: "code2", mcp: { ...stdio.mcp, env: { CODE_TOKEN: "other" } } }], { viaEnv: true });
    same([twice.env.SWARM_MCP_CODE_ENV_CODE_TOKEN, twice.env.SWARM_MCP_CODE2_ENV_CODE_TOKEN], ["tok", "other"], "two servers that want one variable with different values each get their own");

    // Names that would be the same once every other character is `_`: each value still has its own variable.
    const collide = codexMcpEntries(
      [
        { name: "a-b", mcp: { transport: "http" as const, url: "https://one.example.test", headers: { c: "secret-one" } }, secretValues: [] },
        { name: "a", mcp: { transport: "http" as const, url: "https://two.example.test", headers: { "b-c": "secret-two" } }, secretValues: [] },
        { name: "a", mcp: { transport: "http" as const, url: "https://three.example.test", headers: { "b_c": "secret-three", "B.C": "secret-four" } }, secretValues: [] },
      ],
      { viaEnv: true },
    );
    same(collide.env, { SWARM_MCP_A_B_C: "secret-one", SWARM_MCP_A_B_C_2: "secret-two", SWARM_MCP_A_B_C_3: "secret-three", SWARM_MCP_A_B_C_4: "secret-four" }, "header variables never collide: a taken name gets a number");
    same(
      collide.lines.filter((l) => l.includes("env_http_headers")),
      ['mcp_servers.a-b.env_http_headers = { c = "SWARM_MCP_A_B_C" }', 'mcp_servers.a.env_http_headers = { b-c = "SWARM_MCP_A_B_C_2" }', 'mcp_servers.a.env_http_headers = { b_c = "SWARM_MCP_A_B_C_3", "B.C" = "SWARM_MCP_A_B_C_4" }'],
      "… and each server is pointed at its own credential, not another's",
    );
    assert.throws(() => codexMcpEntries([{ ...stdio, mcp: { ...stdio.mcp, env: { "A=B": "x" } } }], { viaEnv: true }), /connector 'code': 'A=B' is not a name/, "a name no environment variable can have stops the launch");
    checks++;

    // The launcher, really run (plain Node, no agent CLI): the server gets its own names, not the carriers.
    const show = path.join(tmp, "show-env.cjs");
    write(show, "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), token: process.env.CODE_TOKEN ?? null, path0: (process.env.PATH ?? '').split(':')[0], carrier: process.env.SWARM_MCP_CODE_ENV_CODE_TOKEN ?? null, other: process.env.KEEP ?? null }));");
    const ran = spawnSync(process.execPath, [MCP_ENV_LAUNCHER, "CODE_TOKEN=SWARM_MCP_CODE_ENV_CODE_TOKEN", "--", process.execPath, show, "--flag", "a b"], {
      env: { PATH: process.env.PATH, CODE_TOKEN: "the-servers-own", SWARM_MCP_CODE_ENV_CODE_TOKEN: "tok", KEEP: "kept" },
      encoding: "utf8",
    });
    same([ran.status, JSON.parse(ran.stdout)], [0, { argv: ["--flag", "a b"], token: "tok", path0: (process.env.PATH ?? "").split(":")[0], carrier: null, other: "kept" }], "the launcher sets each name from its carrier, drops the carrier and runs the server's command with its arguments");
    const missing = spawnSync(process.execPath, [MCP_ENV_LAUNCHER, "CODE_TOKEN=SWARM_MCP_NOT_SET", "--", process.execPath, show], { env: { PATH: process.env.PATH }, encoding: "utf8" });
    ok(missing.status === 2 && /SWARM_MCP_NOT_SET \(for CODE_TOKEN\) is not set/.test(missing.stderr) && missing.stdout === "", "… refuses to start it without a carrier, naming the variable and no value");
    const failing = spawnSync(process.execPath, [MCP_ENV_LAUNCHER, "--", process.execPath, "-e", "process.exit(7)"], { env: { PATH: process.env.PATH }, encoding: "utf8" });
    same([failing.status, spawnSync(process.execPath, [MCP_ENV_LAUNCHER, "A=B"], { encoding: "utf8" }).status], [7, 2], "… passes the server's exit code on, and needs a command");
    same([codexAdapter.toolId("gateway", "get_issue"), codexAdapter.parseToolId("gateway/get_issue"), codexAdapter.parseToolId("shell")], ["gateway/get_issue", { server: "gateway", tool: "get_issue" }, null], "tool ids");

    // Through the launch: references in the policy, values only in the command's environment.
    const policy = codexAdapter.launchPolicy(ctx, { agent: "implementer" });
    const po = overrides(policy.args);
    same(po["mcp_servers.tracker.env_http_headers"], '{ Authorization = "SWARM_MCP_TRACKER_AUTHORIZATION", X-Team = "SWARM_MCP_TRACKER_X_TEAM" }', "the policy names the header variables");
    same([po["mcp_servers.tracker.enabled_tools"], po["mcp_servers.code.enabled_tools"]], ['["get_issue"]', '["get_pr"]'], "each connector is limited to the tools the agent's capabilities resolve to");
    ok(!Object.keys(po).some((k) => k.startsWith("mcp_servers.unused.")), "a connector the agent has no use for is not attached");
    same(po["shell_environment_policy.exclude"], '["SWARM_MCP_*"]', "the commands the model runs are told to leave the connector variables out");
    same(overrides(codexAdapter.launchPolicy(ctx, { agent: "made-up-job" }).args)["shell_environment_policy.exclude"], undefined, "… which is only said when there are any");
    // The server's own environment already has the names the stdio connector sets — one of them a token with ANOTHER value.
    const baseEnv = { PATH: "/usr/bin", CODE_TOKEN: "the-users-own-token", SWARM_MCP_STALE: "left-over" };
    const cmd = codexAdapter.buildCommand(ctx, { prompt: "x", policy, baseEnv });
    const co = overrides(cmd.args);
    same(
      [co["mcp_servers.tracker.url"], co["mcp_servers.tracker.env_http_headers"], co["mcp_servers.tracker.enabled_tools"], co["mcp_servers.code.command"], co["mcp_servers.code.args"], co["mcp_servers.code.env_vars"], co["mcp_servers.code.env"], co["mcp_servers.code.enabled_tools"]],
      [
        '"https://tracker.example.test/mcp"',
        po["mcp_servers.tracker.env_http_headers"],
        '["get_issue"]',
        JSON.stringify(process.execPath),
        `[${[MCP_ENV_LAUNCHER, "CODE_TOKEN=SWARM_MCP_CODE_ENV_CODE_TOKEN", "PATH=SWARM_MCP_CODE_ENV_PATH", "--", "code-mcp", "--read-only", "serve"].map((a) => JSON.stringify(a)).join(", ")}]`,
        '["SWARM_MCP_CODE_ENV_CODE_TOKEN", "SWARM_MCP_CODE_ENV_PATH"]',
        undefined,
        '["get_pr"]',
      ],
      "the command carries the same entries; nothing is written inline, also for a name the server's environment has with another value",
    );
    const plain = (args: string[]) => args.filter((a) => a !== "-c" && !a.startsWith("mcp_servers."));
    same(plain(cmd.args), ["exec", ...plain(policy.args), "-"], "apart from the server entries the command line is the policy's");
    same(cmd.args.filter((a) => a.startsWith("mcp_servers.")), policy.args.filter((a) => a.startsWith("mcp_servers.")), "… and the server entries are the policy's too: they hold names only, so there is nothing to fill in");
    same(
      [cmd.env.SWARM_MCP_TRACKER_AUTHORIZATION, cmd.env.SWARM_MCP_TRACKER_X_TEAM, cmd.env.SWARM_MCP_CODE_ENV_CODE_TOKEN, cmd.env.SWARM_MCP_CODE_ENV_PATH, cmd.env.CODE_TOKEN, cmd.env.PATH, cmd.env.SWARM_MCP_STALE],
      [`Bearer ${SECRET}`, "acme", ENV_SECRET, "/opt/code/bin", "the-users-own-token", "/usr/bin", undefined],
      "the secrets are in the environment of the process under their own names; what the process had (PATH, a token of the same name) is untouched, and nothing else under the prefix is passed on",
    );
    ok(!cmd.args.join("\n").includes(SECRET) && !cmd.args.join("\n").includes(ENV_SECRET), "no secret on the command line");
    ok(!cmd.args.join("\n").includes("the-users-own-token"), "… nor the value the name already had");
    same(overrides(cmd.args)["shell_environment_policy.exclude"], '["SWARM_MCP_*"]', "the command excludes the connector variables from the model's commands");
    const bare = codexAdapter.buildCommand(ctx, { prompt: "x", policy: { ...policy, args: policy.args.filter((a, i, all) => !a.startsWith("shell_environment_policy.") && !(a === "-c" && all[i + 1]?.startsWith("shell_environment_policy."))) }, baseEnv });
    same(overrides(bare.args)["shell_environment_policy.exclude"], '["SWARM_MCP_*"]', "… also for a policy that was made without the exclusion");
    ok(!cmd.stdin!.includes(SECRET) && !cmd.logPreamble!.includes(SECRET), "… nor in the prompt or the log");
    same(cmd.cleanup, undefined, "no file is written for the run");
    same(cmd.args.filter((a) => a.startsWith("mcp_servers.tracker.url=")).length, 1, "the unresolved entries are replaced, not doubled");

    delete process.env.CODEX_TEST_TRACKER_TOKEN;
    assert.throws(() => codexAdapter.buildCommand(ctx, { prompt: "x", policy, baseEnv: {} }), /connector 'tracker': header Authorization: .*CODEX_TEST_TRACKER_TOKEN is not set/, "a secret that cannot be read stops the launch");
    checks++;
    process.env.CODEX_TEST_TRACKER_TOKEN = SECRET;
    setConfig({ connectors: {} });
    assert.throws(() => codexAdapter.buildCommand(ctx, { prompt: "x", policy, baseEnv: {} }), /connector 'tracker' is no longer configured/, "a connector removed since the policy was made stops the launch");
    checks++;
    setConfig();
  }

  // --- 5. the log: fixtures built from the documented schema ---------------------------
  {
    const fx = (name: string) => path.join(FIXTURES, name);
    for (const f of fs.readdirSync(FIXTURES)) ok(/NOT captured from a real run/.test(fs.readFileSync(fx(f), "utf8").split("\n")[0]), `${f} is labelled as documentation-derived in its first line`);

    const line = (o: unknown) => codexAdapter.parseLine(JSON.stringify(o));
    same(line({ type: "thread.started", thread_id: "T1" }), [{ parentId: null, type: "session.started", sessionId: "T1" }], "thread.started → session.started");
    same(line({ type: "turn.started" }), [], "turn.started is noise");
    same(line({ type: "item.started", item: { id: "i1", type: "command_execution", command: "ls", status: "in_progress" } }), [], "an item is reported when it completes, not when it starts");
    same(
      line({ type: "item.completed", item: { id: "i1", type: "command_execution", command: "ls", aggregated_output: "a\nb", exit_code: 0, status: "completed" } }),
      [
        { parentId: null, type: "turn", role: "assistant" },
        { parentId: null, type: "tool.call", id: "i1", name: "shell", input: { command: "ls" } },
        { parentId: null, type: "turn", role: "user" },
        { parentId: null, type: "tool.result", toolCallId: "i1", text: "a\nb", isError: false, background: false },
      ],
      "a command: its call, then its result",
    );
    same(line({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "Done." } }), [{ parentId: null, type: "turn", role: "assistant" }, { parentId: null, type: "message", text: "Done." }], "agent_message → message");
    same(
      line({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7, reasoning_output_tokens: 3 } }),
      [
        { parentId: null, type: "usage", inputTokens: 60, outputTokens: 7, cacheReadTokens: 40, cacheWriteTokens: 0 },
        { parentId: null, type: "run.ended", isError: false },
      ],
      "turn.completed → the turn's usage (cached tokens taken out of the input) and the end",
    );
    same(line({ type: "turn.failed", error: { message: "boom" } }), [{ parentId: null, type: "run.ended", isError: true, result: "boom", subtype: "turn.failed" }], "turn.failed → an error end");
    same(line({ type: "error", message: "stream error" }), [{ parentId: null, type: "run.ended", isError: true, result: "stream error", subtype: "error" }], "error → an error end");
    same([codexAdapter.parseLine("not json"), codexAdapter.parseLine(""), codexAdapter.parseLine('{"type":"something.new"}'), codexAdapter.parseLine('{"type":"item.completed","item":{"id":"x","type":"brand_new"}}')], [[], [], [], []], "noise, unknown events and unknown items yield nothing");
    // Item kinds of the public event schema that carry only a name (documentation-derived, like everything here).
    same(
      line({ type: "item.completed", item: { id: "i7", type: "tool_call", tool: "view_image" } }),
      [
        { parentId: null, type: "turn", role: "assistant" },
        { parentId: null, type: "tool.call", id: "i7", name: "view_image", input: {} },
        { parentId: null, type: "turn", role: "user" },
        { parentId: null, type: "tool.result", toolCallId: "i7", text: "", isError: false, background: false },
      ],
      "tool_call → a tool call under its name (it is seen and counted)",
    );
    same(line({ type: "item.completed", item: { id: "i8", type: "function_call_output", name: "view_image" } }), [], "function_call_output is not counted a second time");
    same(line({ type: "item.completed", item: { id: "i9", type: "sub_agent_activity", kind: "completed" } }), [{ parentId: null, type: "message", text: "[sub-agent] completed" }], "sub_agent_activity is visible as a message");
    same(line({ type: "item.completed", item: { id: "i10", type: "hook_prompt" } }), [], "hook_prompt has no content");

    const raw = fs.readFileSync(fx("done.jsonl"), "utf8");
    const events = codexAdapter.parseLog(raw);
    same(events[0], { parentId: null, type: "session.started", sessionId: "0199a213-81c0-7800-8aa1-bbab2a035a53", model: "test-model" }, "parseLog: the session event carries the model of the run's first line");
    const calls = events.filter((e) => e.type === "tool.call") as Array<{ id: string; name: string; input: any }>;
    same(calls.map((c) => [c.id, c.name]), [["item_1", "shell"], ["item_3", "gateway/tracker_get_issue"], ["item_4", "apply_patch"], ["item_5", "gateway/tracker_get_issue"], ["item_6", "shell"], ["item_8", "web_search"]], "every tool item once, under its harness-neutral name");
    same(calls[1].input, { id: "DEMO-1" }, "an MCP call carries its arguments");
    const results = events.filter((e) => e.type === "tool.result") as Array<{ toolCallId: string; text: string; isError: boolean }>;
    same(results.map((r) => [r.toolCallId, r.text, r.isError]), [["item_1", "docs\nsdk\n", false], ["item_3", "DEMO-1: Fix the login page", false], ["item_4", "update src/a.ts\nadd src/b.ts", false], ["item_5", "issue not found", true], ["item_6", "1 failing", true], ["item_8", "", false]], "results: output, MCP text, changed files; a failed call and a non-zero exit are errors");
    same(events.filter((e) => e.type === "message").map((e: any) => e.text), ["[warning] tool output was truncated", "Repo contains docs, sdk."], "messages (a non-fatal error item reads as one)");
    same(events.at(-1), { parentId: null, type: "run.ended", isError: false, result: "Repo contains docs, sdk." }, "parseLog: the end carries the last message as the result");
    same(codexAdapter.parseLog(raw, { only: ["tool.call"] }).length, 6, "parseLog({only}) filters");
    same(codexAdapter.parseLog(raw, { only: ["run.ended"] }).length, 1, "… also for the end");
    same(codexAdapter.parseToolId(calls[1].name), { server: "gateway", tool: "tracker_get_issue" }, "a logged connector tool maps back to its connector");

    same(codexAdapter.classifyEnd(fx("done.jsonl")), { status: "done" }, "a completed turn is done");
    same(codexAdapter.classifyEnd(fx("failed.jsonl")), { status: "failed", reason: "The request was rejected: the output schema is not valid" }, "a failed turn is a task failure");
    same(codexAdapter.classifyEnd(fx("transient.jsonl")), { status: "interrupted", reason: "stream disconnected before completion: 503 Service Unavailable" }, "a transient error is an interruption");
    same(codexAdapter.classifyEnd(fx("cutoff.jsonl")), { status: "interrupted", reason: "no final result (killed, crashed or cut off)" }, "a log without an end is an interruption");
    same(codexAdapter.classifyEnd(fx("startup-error.jsonl")), { status: "failed", reason: "error: unexpected argument '--bogus' found" }, "a CLI that refused to start is a failure, with what it said");
    same(codexAdapter.classifyEnd(fx("missing.jsonl")), { status: "interrupted", reason: "no log (never started?)" }, "no log");
    same([harness.isTransientReason("stream disconnected: 503"), harness.isTransientReason("no final result (killed, crashed or cut off)"), harness.isTransientReason("the output schema is not valid"), harness.isTransientReason(undefined)], [true, false, false, false], "only a transient error counts as one — not a killed run, not a task error");

    // Usage: 24763 input of which 24448 cached; price 2 / 0.5 / 10 USD per million.
    const usage = codexAdapter.readUsage(fx("done.jsonl"))!;
    const cost = (315 * 2 + 24448 * 0.5 + 122 * 10) / 1e6;
    same(
      usage,
      { inputTokens: 315, outputTokens: 122, cacheReadTokens: 24448, cacheWriteTokens: 0, totalTokens: 24885, costUsd: cost, turns: 1, byModel: { "test-model": { inputTokens: 315, outputTokens: 122, cacheReadTokens: 24448, cacheWriteTokens: 0, costUsd: cost } } },
      "usage and the cost computed from the price recorded in the log",
    );
    const two = codexAdapter.readUsage(fx("two-turns.jsonl"))!;
    same([two.inputTokens, two.cacheReadTokens, two.cacheWriteTokens, two.outputTokens, two.turns], [2000, 2000, 500, 300, 2], "the turns of one log add up");
    same(two.costUsd, (2000 * 2 + 2000 * 0.5 + 300 * 10) / 1e6, "… cache writes cost nothing unless the price table prices them");
    same([codexAdapter.readUsage(fx("cutoff.jsonl")), codexAdapter.readUsage(fx("missing.jsonl"))], [undefined, undefined], "no completed turn, no usage");

    // Inside a turn: an estimate from the size of what the log shows (hand-built log, documented schema, NOT captured from a real run).
    same([codexAdapter.estimateUsage!(fx("done.jsonl")), codexAdapter.estimateUsage!(fx("missing.jsonl"))], [usage, undefined], "estimateUsage: a log whose turns all completed reads exactly as readUsage");
    const open = path.join(tmp, "open-turn.jsonl");
    const openLines: unknown[] = [
      { type: "swarm.run", harness: "codex", model: "test-model", price: { input: 2, cachedInput: 0.5, output: 10 }, promptChars: 4000, fixture: "built by hand from the documented schema; NOT captured from a real run" },
      { type: "thread.started", thread_id: "T-open" },
    ];
    write(open, openLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    same(codexAdapter.estimateUsage!(open), undefined, "before a turn starts there is nothing to estimate");
    openLines.push({ type: "turn.started" });
    write(open, openLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const e0 = codexAdapter.estimateUsage!(open)!;
    same([e0.estimated, e0.inputTokens, e0.cacheReadTokens, e0.outputTokens, e0.turns], [true, 1000, 0, 0, 0], "a turn that started: its first call reads the prompt (4 characters per token)");
    openLines.push(
      { type: "item.completed", item: { id: "i1", type: "command_execution", command: "x".repeat(40), aggregated_output: "y".repeat(3960), exit_code: 0, status: "completed" } },
      { type: "item.completed", item: { id: "i2", type: "agent_message", text: "z".repeat(400) } },
      { type: "item.completed", item: { id: "i3", type: "mcp_tool_call", server: "s", tool: "tool", arguments: { a: 1 }, result: { content: [{ type: "text", text: "r".repeat(100) }] }, status: "completed" } },
    );
    write(open, openLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const e1 = codexAdapter.estimateUsage!(open)!;
    const mcpWritten = 4 + JSON.stringify({ a: 1 }).length;
    const mcpReturned = JSON.stringify({ content: [{ type: "text", text: "r".repeat(100) }] }).length;
    same(
      [e1.estimated, e1.inputTokens, e1.outputTokens, e1.cacheReadTokens],
      [true, 1000, 10 + 100 + Math.ceil(mcpWritten / 4), 2000 + Math.ceil((8000 + 400 + mcpWritten + mcpReturned) / 4)],
      "what the model wrote counts as output; after every tool call the whole conversation so far is read again (as cached input)",
    );
    same(e1.costUsd, (e1.inputTokens * 2 + e1.cacheReadTokens * 0.5 + e1.outputTokens * 10) / 1e6, "… priced with the table recorded in the log");
    same(codexAdapter.readUsage(open), undefined, "readUsage still reports nothing for it: the estimate is only for a run that is going");
    openLines.push({ type: "turn.completed", usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 200, reasoning_output_tokens: 0 } });
    write(open, openLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const e2 = codexAdapter.estimateUsage!(open)!;
    same([e2.estimated, e2.inputTokens, e2.cacheReadTokens, e2.outputTokens, e2], [undefined, 2000, 3000, 200, codexAdapter.readUsage(open)!], "when the turn completes the reported figures replace the estimate");
    openLines.push({ type: "turn.started" }, { type: "item.completed", item: { id: "i4", type: "agent_message", text: "w".repeat(40) } });
    write(open, openLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const e3 = codexAdapter.estimateUsage!(open)!;
    same([e3.estimated, e3.turns, e3.outputTokens, e3.inputTokens > 2000], [true, 1, 210, true], "a second turn is estimated on top of the first one's reported usage");
    same(claudeCodeAdapter.estimateUsage, undefined, "Claude Code caps cost itself: it has no estimate");
    same([codexAdapter.finalResult(fx("done.jsonl")), codexAdapter.finalResult(fx("two-turns.jsonl")), codexAdapter.finalResult(fx("failed.jsonl"))], ["Repo contains docs, sdk.", "Second answer.", undefined], "the final answer is the last message of a completed run");
    same([codexAdapter.sessionIdOf!(fx("done.jsonl")), codexAdapter.sessionIdOf!(fx("startup-error.jsonl"))], ["0199a213-81c0-7800-8aa1-bbab2a035a53", undefined], "the session id is read from the log");

    same([priceFor({ a: { input: 1, output: 2 } }, "a"), priceFor({ a: { input: 1, output: 2 } }, "b"), priceFor({ default: { input: 5, output: 6 } }, undefined), priceFor(undefined, "a")], [{ input: 1, output: 2 }, undefined, { input: 5, output: 6 }, undefined], "priceFor: the model's entry, else `default`, else none");
    same([costOf({ inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 }, { input: 1, output: 2 }), costOf({ inputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1e6 }, { input: 1, output: 2, cacheWrite: 4 }), costOf({ inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, undefined)], [4, 5, 0], "costOf: cached input defaults to the input price, cache writes to 0; no price, no cost");

    // Resume probe: only a session file that is really there counts.
    const home = path.join(tmp, "codex-home");
    process.env.CODEX_HOME = home;
    same(codexAdapter.canResume(ctx, "0199a213-81c0-7800-8aa1-bbab2a035a53"), false, "no session store: not resumable (recovery starts a fresh run)");
    write(path.join(home, "sessions", "2026", "12", "13", "rollout-2026-12-13T10-00-00-0199a213-81c0-7800-8aa1-bbab2a035a53.jsonl"), "{}\n");
    same([codexAdapter.canResume(ctx, "0199a213-81c0-7800-8aa1-bbab2a035a53"), codexAdapter.canResume(ctx, "ffffffff-0000-0000-0000-000000000000"), codexAdapter.canResume(ctx, "../x")], [true, false, false], "a session whose file is found is resumable; another, or a bad id, is not");
    delete process.env.CODEX_HOME;
  }

  // --- 6. through the registry, with a stub `codex` --------------------------------------
  {
    const stubBin = path.join(tmp, "bin");
    const stubOut = path.join(tmp, "stub-out");
    fs.mkdirSync(stubOut, { recursive: true });
    write(
      path.join(stubBin, "stub.cjs"),
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "const e = process.env;",
        'let stdin = "";',
        'process.stdin.on("data", (d) => (stdin += d));',
        'process.stdin.on("end", () => {',
        '  fs.writeFileSync(path.join(e.STUB_OUT, e.SWARM_RUN_ID + ".json"), JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd(), env: { auth: e.SWARM_MCP_TRACKER_AUTHORIZATION, code: e.SWARM_MCP_CODE_ENV_CODE_TOKEN, plain: e.CODE_TOKEN ?? null, session: e.SWARM_SESSION_ID ?? null, hooks: e.GIT_CONFIG_VALUE_0 ?? null } }));',
        // Play the fixture back without its first line: the registry writes that one itself.
        '  process.stdout.write(fs.readFileSync(e.STUB_LOG, "utf8").split("\\n").slice(1).join("\\n"));',
        "});",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(stubBin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(stubBin, "stub.cjs")}" "$@"\n`, { mode: 0o755 });
    setConfig({ harnesses: { codex: { prices: { default: { input: 2, cachedInput: 0.5, output: 10 } } } } });
    const env: NodeJS.ProcessEnv = { PATH: [stubBin, "/usr/bin", "/bin"].join(path.delimiter), HOME: path.join(tmp, "home"), ...dataDir(root), STUB_OUT: stubOut, STUB_LOG: path.join(FIXTURES, "done.jsonl") };
    const registry = new RunRegistry(swarmDir, checkout, env);
    const run = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the stub run did not end")), 20_000);
      const r = registry.launch({ name: "step:DEMO-1", kind: "step", label: "Implement", agent: "implementer", prompt: "Implement DEMO-1.", onExit: (x) => (clearTimeout(timer), resolve(x)) });
      if (!r) reject(new Error(`not launched: ${registry.lastRefusal("implementer")}`));
    });
    const seen = JSON.parse(fs.readFileSync(path.join(stubOut, `${run.id}.json`), "utf8"));
    same([run.harness, run.status, run.endReason], ["codex", "done", undefined], "the run is recorded with its harness and ends done");
    same(run.sessionId, "0199a213-81c0-7800-8aa1-bbab2a035a53", "the session id the CLI assigned is on the record");
    same([run.agentDef, run.budgetUsd, run.engineBudget, run.timeoutMs, run.effort], ["implementer", 10, true, 120 * 60_000, "high"], "… with the definition and the limits the engine enforces");
    same([run.usage.inputTokens, run.usage.cacheReadTokens, run.usage.outputTokens, run.usage.costUsd], [315, 24448, 122, (315 * 2 + 24448 * 0.5 + 122 * 10) / 1e6], "usage and computed cost are read from the log");
    same([seen.argv[0], seen.argv.at(-1), seen.cwd], ["exec", "-", fs.realpathSync(checkout)], "the stub was started as `codex exec … -` in the checkout");
    ok(seen.stdin.startsWith("# implementer\n") && seen.stdin.endsWith("# Your task now\n\nImplement DEMO-1.\n"), "… and read instructions and task from stdin");
    same([seen.env.auth, seen.env.code, seen.env.plain, seen.env.session], [`Bearer ${SECRET}`, ENV_SECRET, null, null], "the secrets reached it through the environment, under the connector variables only; there is no session id to give it");
    ok(!seen.argv.join("\n").includes(ENV_SECRET) && seen.argv.includes('shell_environment_policy.exclude=["SWARM_MCP_*"]'), "… with the instruction to keep them out of the model's commands");
    ok(!seen.argv.join("\n").includes(SECRET), "… not through the command line");
    const log = fs.readFileSync(run.logFile, "utf8");
    same(JSON.parse(log.split("\n")[0]), { type: "swarm.run", harness: "codex", model: null, price: { input: 2, cachedInput: 0.5, output: 10 }, promptChars: seen.stdin.length }, "the log starts with the registry's own line");
    ok(!log.includes(SECRET) && !fs.readFileSync(path.join(swarmDir, "runs.json"), "utf8").includes(SECRET), "no secret in the log or the run records");
    setConfig();
  }

  // --- 7. Claude Code is unchanged -----------------------------------------------------------
  {
    setConfig({ harness: { default: "claude-code" } });
    const policy = claudeCodeAdapter.launchPolicy(ctx, { agent: "implementer" });
    same([policy.timeoutMs, policy.engineBudget, policy.isolation, policy.guard, policy.model], [undefined, undefined, undefined, undefined, undefined], "a Claude Code run gets no engine-side limit or isolation note by default");
    same(policy.args.slice(0, 2), ["--agent", "implementer"], "… and is started from its agent definition");
    ok(policy.args.includes("--max-budget-usd") && policy.args.includes("--strict-mcp-config"), "… with its own cost cap and server set");
    const cmd = claudeCodeAdapter.buildCommand(ctx, { prompt: "p", sessionId: "S", policy, baseEnv: {} });
    same([cmd.command, cmd.args.slice(0, 4), cmd.stdin, cmd.logPreamble], ["claude", ["-p", "p", "--permission-mode", "bypassPermissions"], undefined, undefined], "the command line is the one it always was: prompt as an argument, nothing on stdin, no line added to the log");
    same(claudeCodeAdapter.renderGuard(ctx, { agent: "implementer" }).args, ["--permission-mode", "bypassPermissions"], "renderGuard: the permission mode of a run with a definition");
    same(claudeCodeAdapter.renderGuard(ctx, { agent: "x", toolAllowlist: ["Read"] }).args, ["--permission-mode", "dontAsk"], "… and of one with an allowlist");
    same(claudeCodeAdapter.models({ harnesses: { "claude-code": { tiers: { fast: "small" } } } }).tiers, { fast: "small", standard: "sonnet", reasoning: "opus" }, "models(): tier map with the built-in models");
    same([claudeCodeAdapter.capabilities.toolAllowlist, claudeCodeAdapter.capabilities.mcpToolAllowlist, claudeCodeAdapter.capabilities.subagents, claudeCodeAdapter.capabilities.budgetCap], [true, true, true, true], "its capability flags");
    setConfig({ harness: { default: "claude-code" }, runs: { timeoutMinutes: { implementer: 30 } } });
    same(claudeCodeAdapter.launchPolicy(ctx, { agent: "implementer" }).timeoutMs, 30 * 60_000, "a configured wall-clock limit applies to Claude Code too");
    same(claudeCodeAdapter.parseLine('{"type":"thread.started","thread_id":"T"}'), [], "the Claude adapter does not read Codex events");
    same(CODEX, "codex", "the id");
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`codex.test: ${checks} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
