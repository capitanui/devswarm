/**
 * Connectors the harness provides (`source: "harness"`): a connector that
 * names an MCP server the harness already has instead of declaring one.
 *
 *   1. discovery parsing — Claude Code's configuration files (user, project
 *      and local scope) and its `mcp list` output, Codex's config.toml, from
 *      fixtures; nothing that could be a credential is in what comes out;
 *   2. the config shape and its checks;
 *   3. validity before and after the tools are listed: what a connector
 *      provides, the capability gate, the launch gate, the onboarding check
 *      and the config's warnings each name exactly what is missing;
 *   4. the direct listing: the swarm's own MCP client with the entry the
 *      harness has (a stdio command after confirmation, an http address with
 *      static headers) — no harness is started;
 *   5. a server whose sign-in the harness holds: the test says so and starts
 *      nothing; listing through the harness needs the explicit request,
 *      starts the (stand-in) harness once and stops it as soon as it has
 *      reported its tools; the list is stored with its time;
 *   6. the launch arguments of both adapters;
 *   7. the gate on the wrong harness, and the fallback that is skipped;
 *   8. the trace shows such a tool under its connector;
 *   9. no credential of the harness's configuration is stored in the swarm
 *      config, returned by the API or logged — nor kept in a run's trace;
 *  10. two connectors under one server name are refused; the audit log
 *      records what such a connector is bound to; a test of a draft is kept
 *      for Save; a local task and a launch pinned to a harness are judged.
 *
 * No real CLI is started: `claude` on PATH is tests/fixtures/fake-harness.mjs.
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { capabilityGate, parseAgentDefinition } from "../engine/agents.ts";
import { DEFAULT_CONFIG, loadConfig, validateConfig, type ConnectorConfig, type SwarmConfig } from "../engine/config.ts";
import { connectedCapabilities, connectorOfServer, connectorReadiness, connectorsForHarness, harnessConnectorFromPreset, listConnectorPresets, resolveCapabilities } from "../engine/connectors.ts";
import { claudeToolId } from "../engine/render.ts";
import { onboardingStatus } from "../engine/settings.ts";
import { createConnector, discoverHarnessServers, listConnectors, listThroughHarness, setListedTools, testConnector, testDraftConnector, updateConnector, type ConnectorDeps, type Reply } from "../ui/server/connectors.ts";
import { claudeCodeAdapter } from "../ui/server/harness/claude-code.ts";
import { codexAdapter } from "../ui/server/harness/codex.ts";
import { bodyDetail } from "../ui/server/audit.ts";
import { connectorTool, harnessEntrySecrets } from "../ui/server/harness/index.ts";
import { TraceStore } from "../ui/server/trace-store.ts";
import {
  claudeDiscovery,
  codexDiscovery,
  codexMcpEntriesOf,
  entrySecretValues,
  parseClaudeMcpList,
  parseCodexMcpServers,
  readClaudeMcpEntries,
  redactCommand,
  redactUrl,
} from "../ui/server/harness/mcp-discovery.ts";
import { chooseHarness, launchRefusal, pinnedHarnessRefusal } from "../ui/server/runs.ts";
import { startHttpStub } from "./fixtures/stub-mcp-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures");
const HM = path.join(FIXTURES, "harness-mcp");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-connectors-test-"));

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
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const write = (file: string, content: string, mode?: number): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
};
/** Every file under a directory, as one text. */
function allText(dir: string): string {
  let out = "";
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out += e.isDirectory() ? allText(p) : `\n--- ${p}\n${fs.readFileSync(p, "utf8")}`;
  }
  return out;
}

/** Every credential the fixtures hold. None may appear in anything discovery returns. */
const FIXTURE_SECRETS = [
  "fixture-query-key-0123456789abcdef",
  "fixture-header-token-0123456789abcdef",
  "fixture-url-password",
  "fixture-arg-token-0123456789abcdef",
  "fixture-env-key-0123456789abcdef",
  "fixture-docs-key-0123456789abcdef",
  "fixture-codex-header-0123456789abcdef",
  "fixture-codex-arg-0123456789abcdef",
  "fixture-codex-env-0123456789abcdef",
  "fixture-tracker-token-0123456789abcdef",
];
const leak = (value: unknown, secrets = FIXTURE_SECRETS): string | undefined => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return secrets.find((s) => text.includes(s));
};

const harnessConnector = (over: Partial<ConnectorConfig> = {}): ConnectorConfig =>
  ({ kind: "tracker", provider: "stub", enabled: true, source: "harness", harness: "claude-code", server: "team tracker", capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.update": ["save_issue"] }, ...over }) as ConnectorConfig;
const withConnectors = (connectors: Record<string, unknown>): SwarmConfig => ({ ...clone(DEFAULT_CONFIG), connectors }) as SwarmConfig;
const agentSource = (id: string, extra: string): string => `---\nid: ${id}\ndescription: Test agent ${id}.\n${extra}\n---\n\nYou are ${id}.\n`;

async function main(): Promise<void> {
  // --- 1. discovery parsing ----------------------------------------------------
  {
    const home = path.join(tmp, "fixture-home");
    const checkout = "/work/checkout";
    write(path.join(home, ".claude.json"), fs.readFileSync(path.join(HM, "claude-user.json"), "utf8"));
    // The project file is read from the checkout: a temporary one whose path the user file's `projects` names.
    const repo = path.join(tmp, "fixture-checkout");
    write(path.join(repo, ".mcp.json"), fs.readFileSync(path.join(HM, "project-mcp.json"), "utf8"));
    const user = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    user.projects[repo] = user.projects[checkout];
    write(path.join(home, ".claude.json"), JSON.stringify(user));
    const env = { HOME: home, DOCS_KEY: "fixture-docs-key-0123456789abcdef" } as NodeJS.ProcessEnv;

    const files = readClaudeMcpEntries({ env, repoDir: repo });
    same(files.sources, ["~/.claude.json", path.join("<checkout>", ".mcp.json")], "Claude Code: the user file and the checkout's project file are read");
    const by = Object.fromEntries(files.entries.map((e) => [e.name, e]));
    same(Object.keys(by).sort(), ["code-host", "local-tool", "project-docs", "shadowed", "signed-in", "socket", "team tracker"], "… every server of the three scopes, and none of another project");
    same([by["team tracker"].scope, by["project-docs"].scope, by["local-tool"].scope], ["user", "project", "local"], "… each with its scope");
    same((by.shadowed.raw as any).url, "https://local-scope.example.test/mcp", "… the narrowest scope wins for a name that is in several");
    same([by["team tracker"].reach, by["code-host"].reach, by["signed-in"].reach, by["local-tool"].reach, by.socket.reach], ["direct", "unknown", "harness", "direct", "harness"], "how each can be listed: static headers or a command directly; no headers unknown; an OAuth client or a transport the swarm cannot speak through the harness");
    same(by["project-docs"].mcp, { transport: "http", url: "https://docs.example.test/mcp", headers: { "X-Api-Key": "fixture-docs-key-0123456789abcdef" } }, "${VAR} and ${VAR:-default} of a project file are filled in from the environment for the swarm's own client");
    same(by["local-tool"].mcp?.transport, "stdio", "an entry without a type and with a command is stdio");
    same(by.socket.mcp, null, "a transport the swarm's client cannot speak has no entry for it");

    const listed = parseClaudeMcpList(fs.readFileSync(path.join(HM, "claude-mcp-list.txt"), "utf8"));
    same(listed.map((l) => [l.name, l.state]), [
      ["claude.ai Docs", "connected"],
      ["claude.ai Tracker", "needs-auth"],
      ["claude.ai Broken", "failed"],
      ["plugin:tools:browser", "not-checked"],
      ["project-docs", "pending-approval"],
      ["team tracker", "connected"],
      ["code-host", "needs-auth"],
      ["signed-in", "connected"],
      ["local-tool", "connected"],
    ], "`claude mcp list`: every line with its state — a name with colons, a command with dashes, the heading skipped");
    same(listed.find((l) => l.name === "plugin:tools:browser")?.target, "npx -y browser-mcp@latest --headless=true --isolated=true", "… a command line is kept whole up to the state");
    same(listed.find((l) => l.name === "code-host")?.transport, "http", "… and the transport it prints");

    const plain = claudeDiscovery("claude-code", files);
    same([plain.ok, plain.verified, plain.probed, plain.servers.length], [true, true, undefined, 7], "discovery from the files alone: the seven servers, no state");
    ok(plain.servers.every((s) => s.attachable && s.state === undefined), "… each can be given to a run");
    const probed = claudeDiscovery("claude-code", files, listed);
    const p = Object.fromEntries(probed.servers.map((s) => [s.name, s]));
    same([probed.probed, probed.sources.at(-1)], [true, "claude mcp list"], "with the listing: its states are added");
    same([p["team tracker"].state, p["code-host"].state, p["project-docs"].state], ["connected", "needs-auth", "pending-approval"], "… to the servers of the files");
    same([p["claude.ai Docs"].scope, p["claude.ai Docs"].attachable, p["plugin:tools:browser"].scope, p["plugin:tools:browser"].attachable], ["account", false, "plugin", false], "… and a server that is in no file is listed with why a run cannot be given it");
    same(p["team tracker"].target, "https://tracker.example.test/mcp?api_key=[redacted]&workspace=[redacted]", "an address is shown without its parameter values");
    same(p["signed-in"].target, "https://[redacted]@sse.example.test/events", "… and without its user part");
    same(p["local-tool"].target, "npx -y local-tool-mcp --token [redacted] --verbose", "a command line is shown without the value of a credential option");
    same(leak(plain), undefined, "nothing discovery returns from the files holds a credential");
    same(leak(probed), undefined, "… nor with the listing (whose own output prints addresses whole)");
    ok(FIXTURE_SECRETS.slice(0, 5).every((s) => files.entries.flatMap(entrySecretValues).some((v) => v.includes(s))), "the values to scrub from a connection made with an entry cover every credential in it");

    same(redactUrl("https://x.example.test/a/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/mcp"), "https://x.example.test/a/[redacted]/mcp", "a token-shaped part of a path is masked");
    same(redactUrl("https://docs.example.test/v1/pages/mcp"), "https://docs.example.test/v1/pages/mcp", "an ordinary address is left alone");
    same(redactCommand("npx", ["-y", "some-mcp@latest", "--api-key=abc123abc123"]), "npx -y some-mcp@latest --api-key=[redacted]", "an option that carries a credential keeps its name");

    // Codex.
    const toml = fs.readFileSync(path.join(HM, "codex-config.toml"), "utf8");
    const tables = parseCodexMcpServers(toml);
    same(Object.keys(tables), ["tracker", "code host", "local-tool", "signin"], "Codex: the [mcp_servers.*] tables, a quoted name included, nothing else of the file");
    same(tables["local-tool"], { command: "npx", args: ["-y", "local-tool-mcp", "--token=fixture-codex-arg-0123456789abcdef"], env_vars: ["TOOL_HOME"], enabled: false, env: { TOOL_API_KEY: "fixture-codex-env-0123456789abcdef" } }, "… a list over several lines, a sub-table, a boolean");
    same(tables.tracker.bearer_token_env_var, "TRACKER_TOKEN", "… a comment after a value is not part of it");
    const codexEntries = codexMcpEntriesOf(toml, { TRACKER_TOKEN: "fixture-tracker-token-0123456789abcdef" } as NodeJS.ProcessEnv);
    const ce = Object.fromEntries(codexEntries.map((e) => [e.name, e]));
    same([ce.tracker.reach, ce["code host"].reach, ce["local-tool"].reach, ce.signin.reach], ["direct", "direct", "direct", "unknown"], "how each can be listed");
    same(ce.tracker.mcp?.headers, { Authorization: "Bearer fixture-tracker-token-0123456789abcdef" }, "a bearer token named by variable is read from the environment for the swarm's own client");
    const cd = codexDiscovery("codex", codexEntries, "~/.codex/config.toml");
    same([cd.ok, cd.verified, cd.servers.map((s) => s.name), cd.servers.find((s) => s.name === "local-tool")?.state], [true, false, ["tracker", "code host", "local-tool", "signin"], "disabled"], "Codex discovery is marked as not verified against a CLI");
    same(leak(cd), undefined, "… and holds no credential either");
    same((await codexAdapter.discoverMcpServers!({ swarmDir: path.join(tmp, "none", ".swarm"), repoDir: tmp }, { env: { HOME: path.join(tmp, "no-such-home") } as NodeJS.ProcessEnv })).ok, false, "a harness whose configuration is not there cannot report: the server name is typed in");
  }

  // --- 2. config shape -----------------------------------------------------------
  {
    const problems = (c: unknown) => validateConfig(withConnectors({ c })).problems;
    same(problems(harnessConnector({ listed: { at: "2026-01-01T00:00:00.000Z", via: "direct", tools: ["get_issue", "save_issue"] } })), [], "a harness-provided connector: source, harness, server — no MCP entry, no secret");
    ok(problems({ ...harnessConnector(), mcp: { transport: "http", url: "https://x.example.test" } }).some((p) => /^connectors\.c\.mcp: not used by a connector the harness provides/.test(p)), "… an MCP entry on one is refused");
    ok(problems(harnessConnector({ server: undefined })).some((p) => /^connectors\.c\.server: required/.test(p)), "… the server name is required");
    ok(problems(harnessConnector({ harness: undefined })).some((p) => /^connectors\.c\.harness: required/.test(p)), "… and so is the harness");
    ok(problems(harnessConnector({ server: "a  b" })).some((p) => /two separators in a row/.test(p)), "… a server name whose tool ids could not be told apart is refused");
    ok(problems({ kind: "tracker", provider: "x", enabled: true, mcp: { transport: "http", url: "https://x.example.test" }, capabilities: {}, server: "x" }).some((p) => /^connectors\.c\.server: only used with source "harness"/.test(p)), "the harness fields are refused on a connector the swarm declares");

    // Two connectors under one server name: a run would hold one MCP server where the allowlist and the trace expect two.
    const declared = { kind: "codehost", provider: "x", enabled: true, mcp: { transport: "http", url: "https://x.example.test/mcp" }, capabilities: { "codehost.pr.read": ["get_pr"] } };
    const clash = (connectors: Record<string, unknown>) => validateConfig(withConnectors(connectors)).problems;
    same(clash({ "stdio-tools": declared, tools: harnessConnector({ server: "stdio-tools" }) }), ["connectors.tools.server: 'stdio-tools' is also the id of the connector 'stdio-tools', which the swarm declares itself — a run that uses both would have one MCP server under that name; rename 'stdio-tools', or switch one of the two off"], "a harness's server with the name of a connector the swarm declares is refused");
    ok(clash({ a_b: declared, tools: harnessConnector({ server: "a.b" }) }).some((p) => /^connectors\.tools\.server: 'a\.b' is also the id of the connector 'a_b'/.test(p)), "… also when the names only meet as the harness writes them in a tool id");
    ok(clash({ "stdio-tools": declared, tools: harnessConnector({ harness: "codex", server: "stdio-tools" }) }).length === 1, "… on whichever harness: a declared connector is given to every one");
    same(clash({ "stdio-tools": { ...declared, enabled: false }, tools: harnessConnector({ server: "stdio-tools" }) }), [], "… not while one of the two is switched off (one replaces the other)");
    same(clash({ "stdio-tools": harnessConnector({ server: "stdio-tools" }) }), [], "a harness-provided connector may have its server's name as its id");
    same(clash({ one: harnessConnector({ server: "gateway" }), two: harnessConnector({ kind: "codehost", server: "gateway", capabilities: { "codehost.pr.read": ["get_pr"] } }) }), [], "two connectors may name one server of the harness (a gateway that is tracker and code host)");
    ok(clash({ one: harnessConnector({ server: "a.b" }), two: harnessConnector({ server: "a_b" }) }).some((p) => /^connectors\.two\.server: 'a_b' cannot be told apart from 'a\.b' \(connector 'one'\) in a tool id of claude-code/.test(p)), "two different servers of one harness that are written the same in a tool id are refused");
    same(clash({ one: harnessConnector({ server: "a.b" }), two: harnessConnector({ harness: "codex", server: "a_b" }) }), [], "… not on different harnesses");
    const shared = withConnectors({ one: harnessConnector({ server: "gateway" }), two: harnessConnector({ kind: "codehost", server: "gateway", capabilities: { "codehost.pr.read": ["get_pr"] } }) }).connectors;
    same([connectorOfServer(shared, "gateway", undefined, "get_pr"), connectorOfServer(shared, "gateway", undefined, "get_issue"), connectorOfServer(shared, "gateway")], ["two", "one", "one"], "a tool of a shared server belongs to the connector that maps it");

    const preset = listConnectorPresets().find((x) => x.id === "linear")!;
    const fromPreset = harnessConnectorFromPreset(preset, "claude-code", "tracker");
    same(fromPreset.enabled, true, "a preset applied with this source is enabled: it has no address or secret to fill in first");
    same([fromPreset.source, fromPreset.harness, fromPreset.server, fromPreset.preset, fromPreset.mcp], ["harness", "claude-code", "tracker", "linear", undefined], "a preset applied with this source: no MCP entry");
    same([fromPreset.capabilities, fromPreset.notes, fromPreset.kind], [preset.connector.capabilities, preset.connector.notes, preset.connector.kind], "… its capability map, notes and kind are kept");
    same(validateConfig(withConnectors({ tracker: fromPreset })).problems, [], "… and it is a valid connector with no secret set");
  }

  // --- 3. validity before and after listing ----------------------------------------
  {
    const before = withConnectors({ tr: harnessConnector() });
    same(connectedCapabilities(before.connectors), {}, "before its tools are listed a harness-provided connector provides nothing");
    same(connectorReadiness("tr", before.connectors.tr).problems, ["connector 'tr' uses server 'team tracker' of claude-code, whose tools have not been listed yet — test it under Connectors in Settings"], "… and says what is missing");
    ok(validateConfig(before).warnings.some((w) => /^connectors\.tr: the tools of server 'team tracker' of claude-code have not been listed yet/.test(w)), "… the config check warns about it (the config stays loadable)");
    same(validateConfig(before).problems, [], "… as a warning, not a problem");

    const { def } = parseAgentDefinition(agentSource("needs", "tier: fast\ncapabilities:\n  required: tracker.issue.get\nonMissing: block"), "");
    const blocked = capabilityGate(def, before);
    same(blocked.action, "block", "the capability gate blocks an agent that needs it");
    ok(blocked.action === "block" && /connect tracker\.issue\.get in Settings/.test(blocked.reason) && /connector 'tr' uses server 'team tracker' of claude-code, whose tools have not been listed yet/.test(blocked.reason), "… naming the connector whose tools are not listed");

    const found = { id: "claude-code", registered: true, available: true };
    const step = (cfg: SwarmConfig, id: string) => onboardingStatus(cfg, { harness: found }).steps.find((s) => s.id === id)!;
    same([step(before, "tracker").done, /whose tools have not been listed yet/.test(step(before, "tracker").detail)], [false, true], "the setup check does not count it yet, and says why");
    same([step(before, "test").done, /provided by the harness, tools not listed or not matching the capability map: tr/.test(step(before, "test").detail)], [false, true], "… nor is the test step done");

    const partial = withConnectors({ tr: harnessConnector({ listed: { at: "2026-01-01T00:00:00.000Z", via: "direct", tools: ["get_issue", "list_issues"] } }) });
    same(connectedCapabilities(partial.connectors), { "tracker.issue.get": ["tr"] }, "after listing: a capability whose mapped tools are all listed is provided");
    same(connectorReadiness("tr", partial.connectors.tr).missingTools, { "tracker.issue.update": ["save_issue"] }, "… one that maps a tool the server does not have is not, by name");
    ok(validateConfig(partial).warnings.some((w) => /^connectors\.tr\.capabilities\.tracker\.issue\.update: "save_issue" is not among the tools server 'team tracker' of claude-code listed/.test(w)), "… and the config check names the tool");
    same(capabilityGate(def, partial).action, "run", "the gate lets an agent run whose required capability is provided");
    const needsUpdate = parseAgentDefinition(agentSource("upd", "tier: fast\ncapabilities:\n  required: tracker.issue.update\nonMissing: block"), "").def;
    const g = capabilityGate(needsUpdate, partial);
    ok(g.action === "block" && /tracker\.issue\.update is mapped to "save_issue", which server 'team tracker' of claude-code does not have/.test(g.reason), "… and blocks one whose capability maps a missing tool, naming the tool");
    same(step(partial, "tracker").done, true, "the setup check accepts it once a tracker capability is provided");

    const aliased = withConnectors({ tr: harnessConnector({ toolAliases: { "Tracker-": "tracker_" }, capabilities: { "tracker.issue.get": ["Tracker-get_issue"] }, listed: { at: "2026-01-01T00:00:00.000Z", via: "harness", tools: ["tracker_get_issue"] } }) });
    same(connectorReadiness("tr", aliased.connectors.tr).ready, true, "a tool the server lists under its other prefix (toolAliases) counts");

    const full = withConnectors({ tr: harnessConnector({ listed: { at: "2026-01-01T00:00:00.000Z", via: "direct", tools: ["get_issue", "save_issue"] } }) });
    same([connectorReadiness("tr", full.connectors.tr).ready, validateConfig(full).warnings], [true, []], "everything listed: ready, no warning");
    same(step(full, "test").done, true, "… and the test step is done");
    const r = resolveCapabilities(full.connectors, ["tracker.issue.get"], claudeToolId);
    same([r.tools, r.servers, r.bindings[0].server], [["mcp__team_tracker__get_issue"], ["tr"], "team tracker"], "its tools are named by the harness's own server name, as Claude Code writes it in a tool id");
    same(Object.keys(connectorsForHarness(full.connectors, "codex")), [], "on another harness the connector does not exist");
  }

  // --- the rest needs a home, a checkout, stub servers and a stand-in `claude` -----
  const home = path.join(tmp, "home");
  const checkout = path.join(tmp, "checkout");
  const root = path.join(tmp, "root");
  const swarmDir = path.join(root, ".swarm");
  const bin = path.join(tmp, "bin");
  const harnessOut = path.join(tmp, "harness-out");
  for (const d of [home, checkout, swarmDir, bin, harnessOut]) fs.mkdirSync(d, { recursive: true });
  for (const cli of ["claude", "codex"]) write(path.join(bin, cli), `#!/bin/sh\nexec "${process.execPath}" "${path.join(FIXTURES, "fake-harness.mjs")}" ${cli} "$@"\n`, 0o755);

  const TOKEN = "live-header-token-AbCdEf0123456789";
  const SIGNIN = "live-held-signin-ZyXwVu9876543210";
  const WRONG = "live-wrong-token-QqWwEeRrTtYy1122";
  const STDIO_KEY = "live-stdio-env-key-MmNnBbVvCc3344";
  const LIVE = [TOKEN, SIGNIN, WRONG, STDIO_KEY];
  const direct = await startHttpStub({ auth: `Bearer ${TOKEN}` });
  const held = await startHttpStub({ auth: `Bearer ${SIGNIN}` });
  const echo = await startHttpStub({ auth: "Bearer the-right-one", echoAuth: true });
  const stdioRecord = path.join(tmp, "stdio-record.json");
  try {
    write(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "team tracker": { type: "http", url: direct.url, headers: { Authorization: `Bearer ${TOKEN}` } },
          "code-host": { type: "http", url: held.url },
          echoing: { type: "http", url: echo.url, headers: { Authorization: `Bearer ${WRONG}` } },
        },
        projects: { [checkout]: { mcpServers: { "local-tool": { command: process.execPath, args: [path.join(FIXTURES, "stub-mcp-server.mjs"), "ok"], env: { STUB_RECORD: stdioRecord, STUB_API_KEY: STDIO_KEY } } } } },
      }),
    );
    const logs: string[] = [];
    const replies: Reply[] = [];
    const env = { HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, FAKE_HARNESS_OUT: harnessOut, FAKE_HARNESS_SIGNIN: `Bearer ${SIGNIN}`, FAKE_HARNESS_LIST_WAIT_MS: "4000" } as NodeJS.ProcessEnv;
    const d: ConnectorDeps = { root, repoDir: checkout, env, log: (m) => void logs.push(m), now: () => new Date("2026-03-04T05:06:07.000Z") };
    const keep = async (r: Reply | Promise<Reply>): Promise<Reply> => {
      const reply = await r;
      replies.push(reply);
      return reply;
    };

    // --- discovery through the API ---------------------------------------------
    {
      const r = await keep(discoverHarnessServers(d, {}));
      const b = r.body as any;
      same([r.status, b.ok, b.harness.id, b.harness.discover, typeof b.harness.listThroughHarness.costNote], [200, true, "claude-code", true, "string"], "GET harness-servers: the default harness, what it can do");
      same(b.servers.map((s: any) => [s.name, s.transport, s.scope, s.reach]), [["team tracker", "http", "user", "direct"], ["code-host", "http", "user", "unknown"], ["echoing", "http", "user", "direct"], ["local-tool", "stdio", "local", "direct"]], "… its servers with transport, scope and how each can be listed");
      same(b.probed, undefined, "… without running the harness's listing subcommand unless asked");
      same((await keep(discoverHarnessServers(d, { harness: "nope" }))).status, 400, "an unknown harness is refused");
      const stub = { ...claudeCodeAdapter, id: "mute", displayName: "Mute", discoverMcpServers: undefined, harnessMcpEntry: undefined, toolLister: undefined };
      const mute = await keep(discoverHarnessServers({ ...d, harness: (id) => (id === "mute" ? stub : undefined) }, { harness: "mute" }));
      same([(mute.body as any).ok, /type the server's name/.test(String((mute.body as any).error))], [false, true], "a harness that cannot report gets the manual path");
    }

    // --- create ---------------------------------------------------------------
    {
      const made = await keep(createConnector(d, { id: "tr", connector: harnessConnector({ mcp: { transport: "http", url: "https://ignored.example.test", headers: { Authorization: "Bearer nope" } } as any }) }));
      same(made.status, 201, "a harness-provided connector is created");
      const stored = loadConfig({ root }).connectors.tr;
      same([stored.source, stored.harness, stored.server, stored.mcp, stored.listed], ["harness", "claude-code", "team tracker", undefined, undefined], "… with no MCP entry (one sent along is dropped) and nothing listed");
      same((made.body as any).connector.readiness.ready, false, "… and is not ready yet");
      same((await keep(createConnector(d, { id: "bad", connector: harnessConnector({ harness: "nope" }) }))).status, 400, "a harness this build does not have is refused");
      const viaPreset = await keep(createConnector(d, { id: "gh", preset: "github", connector: { source: "harness", harness: "claude-code", server: "code-host", enabled: true } }));
      const gh = loadConfig({ root }).connectors.gh;
      same([viaPreset.status, gh.source, gh.server, gh.preset, gh.mcp, Object.keys(gh.capabilities).length > 3], [201, "harness", "code-host", "github", undefined, true], "a preset applied with this source keeps its capability map and drops its MCP entry");
      same((await keep(createConnector(d, { id: "sneak", connector: { ...harnessConnector(), listed: { at: "2026-01-01T00:00:00.000Z", via: "manual", tools: ["get_issue", "save_issue"] } } }))).status, 201, "a tool list sent with a create …");
      same(loadConfig({ root }).connectors.sneak.listed, undefined, "… is not taken: only a listing writes it");
      await keep(createConnector(d, { id: "sneak2", connector: { ...harnessConnector({ server: "echoing" }), toolsConfirmed: true } }));
      same(loadConfig({ root }).connectors.sneak2.toolsConfirmed, false, "… nor is `toolsConfirmed`: it follows from the listed tools");
      await keep(createConnector(d, { id: "preset-on", preset: "github", connector: { source: "harness", harness: "claude-code", server: "echoing" } }));
      same(loadConfig({ root }).connectors["preset-on"].enabled, true, "a preset applied with this source is saved enabled (the preset itself is saved switched off)");
      for (const id of ["sneak2", "preset-on"]) await updateConnector(d, id, { connector: { ...loadConfig({ root }).connectors[id], enabled: false } });

      // What the audit log records of such a connector: what it is bound to, and nothing of the preset's entry.
      same(bodyDetail("/api/connectors", { id: "mytracker", preset: "jira", connector: { source: "harness", harness: "claude-code", server: "team tracker", enabled: true } }), { target: { id: "mytracker", preset: "jira", source: "harness", harness: "claude-code", server: "team tracker" }, commands: [] }, "audit: a harness-provided connector made from a preset is logged with its harness and server — not the preset's command, environment or transport");
      const cfgNow = loadConfig({ root });
      same(bodyDetail("/api/connectors/:id/test", {}, { id: "tr" }, cfgNow, cfgNow), { target: { source: "harness", harness: "claude-code", server: "team tracker" }, commands: [] }, "… a route that names a stored one by id is logged the same way");
      same(bodyDetail("/api/connectors", { id: "j", preset: "jira" }).target.transport, "stdio", "… a preset used as it is still logs its own entry");
    }

    // --- 4. the direct listing ---------------------------------------------------
    {
      const before = direct.requests.length;
      const t = await keep(testConnector(d, "tr", {}));
      const b = t.body as any;
      same([t.status, b.ok, b.via, b.tools.map((x: any) => x.name)], [200, true, "direct", ["get_issue", "list_issues", "save_issue", "extra_tool"]], "Test of an http server with static headers: the swarm's own client lists the tools");
      ok(direct.requests.length > before && direct.requests.every((r) => r.headers.authorization === `Bearer ${TOKEN}`), "… with the credential the harness has for it");
      same(fs.existsSync(path.join(harnessOut, "list-tools.json")), false, "… and the harness was not started");
      same([b.capabilityCheck.unknownTools, b.capabilityCheck.unmappedTools], [[], ["list_issues", "extra_tool"]], "… the capability map is reconciled with them");
      const stored = loadConfig({ root }).connectors.tr;
      same(stored.listed, { at: "2026-03-04T05:06:07.000Z", via: "direct", tools: ["get_issue", "list_issues", "save_issue", "extra_tool"] }, "the list is stored with the time it was read");
      same([b.readiness.ready, b.listed.at, stored.toolsConfirmed], [true, "2026-03-04T05:06:07.000Z", true], "… and the connector is ready");
      same(connectedCapabilities(loadConfig({ root }).connectors)["tracker.issue.get"], ["tr"], "… its capabilities are connected");
      const shown = (listConnectors(d).body as any).connectors.find((c: any) => c.id === "tr");
      same([shown.readiness.ready, shown.listed.tools.length, shown.needs], [true, 4, { secrets: [], env: [] }], "GET /api/connectors shows the cached list and that it needs no secret");

      // A renamed tool: the reconcile suggests the fix, and the capability is not provided until it is applied.
      const renamed = clone(loadConfig({ root }).connectors.tr);
      renamed.capabilities["tracker.issue.update"] = ["save_issues"];
      same((await keep(updateConnector(d, "tr", { connector: renamed }))).status, 200, "an edit of the capability map …");
      same(loadConfig({ root }).connectors.tr.listed?.tools.length, 4, "… keeps the listed tools (same harness, same server)");
      const again = (await keep(testConnector(d, "tr", {}))).body as any;
      same(again.capabilityCheck.reconcile.find((x: any) => x.tool === "save_issues")?.suggestion, "save_issue", "a renamed tool comes back with the suggested fix");
      same([again.readiness.ready, again.readiness.missingTools], [false, { "tracker.issue.update": ["save_issues"] }], "… and the answer names what is missing");
      renamed.capabilities["tracker.issue.update"] = ["save_issue"];
      await updateConnector(d, "tr", { connector: renamed });
      const moved = clone(loadConfig({ root }).connectors.tr);
      moved.server = "echoing";
      await updateConnector(d, "tr", { connector: moved });
      same(loadConfig({ root }).connectors.tr.listed, undefined, "naming another server drops the list: it was that server's");
      same(loadConfig({ root }).connectors.tr.toolsConfirmed, false, "… and the map is no longer confirmed, whatever the request said (it sent `toolsConfirmed: true` back)");
      moved.server = "team tracker";
      await updateConnector(d, "tr", { connector: moved });
      await keep(testConnector(d, "tr", {}));

      // stdio: the command the harness configured is started only after the command line is confirmed.
      await keep(createConnector(d, { id: "lt", connector: harnessConnector({ kind: "generic", server: "local-tool", capabilities: { "docs.search": ["list_issues"] } }) }));
      const ask = await keep(testConnector(d, "lt", {}));
      // (The shown command line is masked like any other: a long random part of a temporary path may be too.)
      const shownArgv: string[] = (ask.body as any).argv;
      same([ask.status, (ask.body as any).needsConfirmation, shownArgv.length, shownArgv[0], /stub-mcp-server\.mjs$/.test(shownArgv[1]), shownArgv[2], (ask.body as any).env], [409, true, 3, process.execPath, true, "ok", ["STUB_RECORD", "STUB_API_KEY"]], "a stdio server of the harness: the command line is shown first (names of its variables, not their values)");
      same(fs.existsSync(stdioRecord), false, "… and nothing was started");
      const ran = await keep(testConnector(d, "lt", { confirmArgv: (ask.body as any).argv }));
      same([(ran.body as any).ok, (ran.body as any).via, (ran.body as any).readiness.ready], [true, "direct", true], "confirmed: started, listed, ready");
      same(JSON.parse(fs.readFileSync(stdioRecord, "utf8")).env.STUB_API_KEY, STDIO_KEY, "… with the environment the harness configured for it");

      // A server that echoes the credential it was sent: the error is scrubbed.
      await keep(createConnector(d, { id: "ec", connector: harnessConnector({ server: "echoing" }) }));
      const failed = (await keep(testConnector(d, "ec", {}))).body as any;
      same([failed.ok, failed.error.includes(WRONG), /\[redacted\]/.test(failed.error)], [false, false, true], "an error that quotes the credential of the harness's entry comes back scrubbed");
      same(loadConfig({ root }).connectors.ec.listed, undefined, "a failed listing stores nothing");

      // A test in the editor (a draft) is kept for Save: the connector is stored with the tools that test listed.
      const draft = harnessConnector({ kind: "generic", server: "team tracker", capabilities: { "docs.search": ["list_issues"] } });
      const drafted = (await keep(testDraftConnector(d, { id: "kept", connector: draft }))).body as any;
      same([drafted.ok, drafted.via, drafted.keptForSave, loadConfig({ root }).connectors.kept], [true, "direct", true, undefined], "a draft is tested directly and nothing is stored");
      const saved = await keep(createConnector(d, { id: "kept", connector: draft }));
      const kept = loadConfig({ root }).connectors.kept;
      same([saved.status, kept.listed, kept.toolsConfirmed, (saved.body as any).connector.readiness.ready], [201, { at: "2026-03-04T05:06:07.000Z", via: "direct", tools: ["get_issue", "list_issues", "save_issue", "extra_tool"] }, true, true], "saving it takes the tools the draft's test listed: ready without a second test");
      await keep(createConnector(d, { id: "kept2", connector: draft }));
      same(loadConfig({ root }).connectors.kept2.listed, undefined, "… once: the next connector for that server is tested itself");
      await keep(testDraftConnector(d, { id: "kept3", connector: draft }));
      await keep(createConnector({ ...d, now: () => new Date("2026-03-04T06:06:07.000Z") }, { id: "kept3", connector: draft }));
      same(loadConfig({ root }).connectors.kept3.listed, undefined, "… and not after a while: an old test is not the server's tools now");
      for (const id of ["kept", "kept2", "kept3"]) await updateConnector(d, id, { connector: { ...loadConfig({ root }).connectors[id], enabled: false } });

      const gone = (await keep(testDraftConnector(d, { id: "draft", connector: harnessConnector({ server: "not-there" }) }))).body as any;
      same([gone.ok, /has no MCP server named 'not-there'/.test(gone.error)], [false, true], "a server the harness does not have is said so (a draft is tested the same way)");
    }

    // --- 5. a sign-in the harness holds -------------------------------------------
    {
      const t = (await keep(testConnector(d, "gh", {}))).body as any;
      same([t.ok, t.needsHarness, typeof t.throughHarness?.costNote, /its sign-in is held by Claude Code/.test(t.error)], [false, true, "string", true], "Test of a server that refuses the swarm's own connection: it says the harness holds the sign-in, with what listing through it costs");
      same([fs.existsSync(path.join(harnessOut, "list-tools.json")), loadConfig({ root }).connectors.gh.listed], [false, undefined], "… and starts nothing: the harness is never invoked implicitly");
      const quoted = /\((.*)\): its sign-in is held by/s.exec(t.error)?.[1] ?? "";
      ok(quoted.length > 0 && (quoted.endsWith("…") || /[.)\w]$/.test(quoted)) && !/\(this tes$/.test(quoted), `… the server's refusal is quoted whole, or shortened at a word with a mark (${quoted})`);

      const unasked = await keep(listThroughHarness(d, "gh", {}));
      same([unasked.status, (unasked.body as any).needsConfirmation, typeof (unasked.body as any).costNote], [409, true, "string"], "list-through-harness without the explicit confirmation: 409 with the cost note");
      same(fs.existsSync(path.join(harnessOut, "list-tools.json")), false, "… and still nothing started");
      same((await keep(listThroughHarness(d, "tr", { confirm: "yes" }))).status, 409, "… anything but `confirm: true` is not a confirmation");

      const started = Date.now();
      const l = await keep(listThroughHarness(d, "gh", { confirm: true }));
      const b = l.body as any;
      same([l.status, b.ok, b.via, b.tools.map((x: any) => x.name)], [200, true, "harness", ["get_issue", "list_issues", "save_issue", "extra_tool"]], "confirmed: the tools come from the one harness invocation");
      ok(Date.now() - started < 3500, "… which is stopped as soon as it has reported them");
      await new Promise((r) => setTimeout(r, 300));
      same(fs.existsSync(path.join(harnessOut, "list-tools-model-call.json")), false, "… before it would have called a model");
      const how = JSON.parse(fs.readFileSync(path.join(harnessOut, "list-tools.json"), "utf8"));
      same([how.servers, how.cwd === fs.realpathSync(checkout) || how.cwd === checkout], [["code-host"], true], "the harness was given only that server, in the checkout");
      const argv: string[] = how.argv;
      ok(argv.includes("--strict-mcp-config") && argv[argv.indexOf("--tools") + 1] === "" && argv.includes("--max-budget-usd") && argv[argv.indexOf("--permission-mode") + 1] === "dontAsk", "… with the strict list, no built-in tool, a cost cap and nothing allowed");
      const cfgFile = argv[argv.indexOf("--mcp-config") + 1];
      same([cfgFile.startsWith(path.join(swarmDir, "run", "mcp")), fs.existsSync(cfgFile)], [true, false], "… its per-run MCP file was private and is deleted afterwards");
      same(loadConfig({ root }).connectors.gh.listed, { at: "2026-03-04T05:06:07.000Z", via: "harness", tools: ["get_issue", "list_issues", "save_issue", "extra_tool"] }, "the list is cached with its time and how it was read");
      ok(held.requests.some((r) => r.headers.authorization === `Bearer ${SIGNIN}`), "(the stand-in harness reached the server with the sign-in it holds)");

      // The adapter's own reading of the harness output.
      const lister = claudeCodeAdapter.toolLister!;
      const init = (extra: object) => `${JSON.stringify({ type: "system", subtype: "init", tools: ["Bash", "mcp__team_tracker__get_issue", "mcp__other__x"], ...extra })}\n`;
      same(lister.parse(init({ mcp_servers: [{ name: "team tracker", status: "connected" }] }), "team tracker"), { done: true, tools: [{ name: "get_issue" }] }, "the listing is read from the session's first event: the tools under the server's name as the harness writes it");
      same(lister.parse(init({ mcp_servers: [{ name: "other", status: "needs-auth" }] }), "other").done, true, "… another server's tools are not this one's");
      ok(/not signed in/.test(lister.parse(`${JSON.stringify({ type: "system", subtype: "init", tools: ["Bash"], mcp_servers: [{ name: "x", status: "needs-auth" }] })}\n`, "x").error ?? ""), "… a server the harness is not signed in to is said so");
      same(lister.parse('{"type":"system","subtype":"ini', "x"), { done: false, tools: [] }, "… a partial line is not judged yet");
      let threw = "";
      try {
        lister.command({ swarmDir, repoDir: checkout }, { server: "not-there", env });
      } catch (err) {
        threw = (err as Error).message;
      }
      ok(/has no MCP server named 'not-there'/.test(threw), "the listing command of a server the harness does not have is refused");

      // By hand, for a harness that can do neither.
      const manual = await keep(setListedTools(d, "ec", { tools: ["get_issue", "save_issue"] }));
      same([(manual.body as any).ok, (manual.body as any).via, loadConfig({ root }).connectors.ec.listed?.via, (manual.body as any).readiness.ready], [true, "manual", "manual", true], "a tool list typed in by hand is stored as such");
      same((await keep(setListedTools(d, "ec", { tools: ["bad name with spaces"] }))).status, 400, "… names that are no tool names are refused");
    }

    // --- 6. launch arguments -------------------------------------------------------
    write(path.join(checkout, "agents", "needs-tracker.md"), agentSource("needs-tracker", "tier: fast\njob: test\nabilities: shell\ncapabilities:\n  required: tracker.issue.get\nonMissing: block"));
    const ctx = { swarmDir, repoDir: checkout };
    {
      // Claude Code: a swarm-declared connector next to the harness-provided one.
      const cfg = JSON.parse(fs.readFileSync(path.join(swarmDir, "config.json"), "utf8"));
      cfg.connectors.plain = { kind: "codehost", provider: "x", enabled: true, mcp: { transport: "http", url: "https://plain.example.test/mcp" }, capabilities: { "codehost.pr.read": ["get_pr"] } };
      cfg.connectors.gh.enabled = false;
      cfg.runs = { capabilities: { "job-x": ["tracker.issue.get", "codehost.pr.read"] } };
      write(path.join(swarmDir, "config.json"), JSON.stringify(cfg));

      const policy = claudeCodeAdapter.launchPolicy(ctx, { agent: "needs-tracker" });
      same([policy.mcp?.servers, policy.mcp?.harnessServers, policy.mcp?.unconnected], [["tr"], { tr: "team tracker" }, []], "Claude Code: the run's servers are the connector, with the harness's name of its server");
      ok(policy.args.includes("--strict-mcp-config"), "… the strict list is kept");
      const planned = JSON.parse(policy.args[policy.args.indexOf("--mcp-config") + 1]);
      same(planned, { mcpServers: { "team tracker": { type: "harness-provided", note: "configured in Claude Code itself; its entry is read at launch" } } }, "… the recorded policy names the server and holds nothing of its entry");
      same(leak(policy, LIVE), undefined, "… no credential");
      const rendered = claudeCodeAdapter.renderAgent(ctx, "needs-tracker")!;
      ok(rendered.tools.includes("mcp__team_tracker__get_issue") && !rendered.tools.some((t) => /mcp__team_tracker__(?!get_issue)/.test(t)), "the agent's allowlist names only the mapped tool, by the harness's server name");
      same(rendered.missingRequired, [], "… and nothing required is missing");

      const cmd = claudeCodeAdapter.buildCommand(ctx, { prompt: "do it", sessionId: "11111111-2222-4333-8444-555555555555", policy, baseEnv: env });
      const file = cmd.args[cmd.args.indexOf("--mcp-config") + 1];
      same([cmd.args.includes("--strict-mcp-config"), cmd.cleanup, (fs.statSync(file).mode & 0o777).toString(8)], [true, [file], "600"], "the command: still strict, with a private per-run file that is deleted after the run");
      same(JSON.parse(fs.readFileSync(file, "utf8")), { mcpServers: { "team tracker": { type: "http", url: direct.url, headers: { Authorization: `Bearer ${TOKEN}` } } } }, "… which gives the run the harness's own entry under the harness's own name, and no other server");
      same(leak(cmd.args, LIVE), undefined, "… nothing of it on the command line");
      fs.rmSync(file);

      const job = claudeCodeAdapter.launchPolicy(ctx, { agent: "job-x" });
      same([job.mcp?.servers, job.mcp?.tools], [["tr", "plain"], ["mcp__team_tracker__get_issue", "mcp__plain__get_pr"]], "a job without a definition: both connectors, each tool by its server's name");
      const jobPlanned = JSON.parse(job.args[job.args.indexOf("--mcp-config") + 1]);
      same([Object.keys(jobPlanned.mcpServers), jobPlanned.mcpServers.plain], [["team tracker", "plain"], { type: "http", url: "https://plain.example.test/mcp" }], "… the declared connector as before, beside the placeholder");
      ok(job.toolAllowlist?.includes("mcp__team_tracker__get_issue") && !job.toolAllowlist.includes("mcp__team_tracker__save_issue"), "… and the allowlist names only what the capabilities resolve to");

      // The harness lost the server after the policy was made.
      const lost = clone(loadConfig({ root }).connectors.tr);
      const cfg2 = JSON.parse(fs.readFileSync(path.join(swarmDir, "config.json"), "utf8"));
      cfg2.connectors.tr.server = "vanished";
      cfg2.connectors.tr.listed = lost.listed;
      write(path.join(swarmDir, "config.json"), JSON.stringify(cfg2));
      const p2 = claudeCodeAdapter.launchPolicy(ctx, { agent: "needs-tracker" });
      let why = "";
      try {
        claudeCodeAdapter.buildCommand(ctx, { prompt: "x", sessionId: "11111111-2222-4333-8444-555555555555", policy: p2, baseEnv: env });
      } catch (err) {
        why = (err as Error).message;
      }
      ok(/connector 'tr': Claude Code has no MCP server named 'vanished'/.test(why), "a server the harness no longer has fails the launch with its name");
      cfg2.connectors.tr.server = "team tracker";
      write(path.join(swarmDir, "config.json"), JSON.stringify(cfg2));
    }
    {
      // Codex: the same connector provided by Codex.
      const codexHome = path.join(tmp, "codex-home");
      write(path.join(codexHome, "config.toml"), '[mcp_servers.tracker]\nurl = "https://tracker.example.test/mcp"\n\n[mcp_servers.other]\ncommand = "other-mcp"\n\n[mcp_servers."third one"]\nurl = "https://third.example.test/mcp"\n');
      const cfg = JSON.parse(fs.readFileSync(path.join(swarmDir, "config.json"), "utf8"));
      cfg.connectors.cx = { ...harnessConnector({ harness: "codex", server: "tracker" }), listed: { at: "2026-01-01T00:00:00.000Z", via: "manual", tools: ["get_issue", "save_issue"] } };
      // Only Codex's server provides the tracker now.
      cfg.connectors.tr.enabled = false;
      cfg.connectors.ec.enabled = false;
      write(path.join(swarmDir, "config.json"), JSON.stringify(cfg));
      // The run's environment says where Codex's configuration is — not this process's, which points at another one here.
      const decoyHome = path.join(tmp, "codex-decoy");
      write(path.join(decoyHome, "config.toml"), '[mcp_servers.tracker]\nurl = "https://tracker.example.test/mcp"\n\n[mcp_servers.decoy]\ncommand = "decoy-mcp"\n');
      const runEnv = { ...env, CODEX_HOME: codexHome };
      const prev = process.env.CODEX_HOME;
      process.env.CODEX_HOME = decoyHome;
      try {
        const policy = codexAdapter.launchPolicy(ctx, { agent: "job-x", env: runEnv });
        const args = policy.args;
        const settings = args.filter((_a, i) => args[i - 1] === "-c");
        same([policy.mcp?.servers, policy.mcp?.harnessServers], [["plain", "cx"], { cx: "tracker" }], "Codex: the connector with the name of its entry in the user's configuration");
        same(args.includes("--ignore-user-config"), false, "… the user's configuration is not ignored, so that entry stays in effect");
        ok(settings.includes('mcp_servers.tracker.enabled_tools=["get_issue"]'), "… its tools are limited to the mapped ones");
        ok(!settings.some((s) => /^mcp_servers\.tracker\.(url|command)/.test(s)), "… and the entry itself is not declared again");
        same(settings.filter((s) => /\.enabled=false$/.test(s)), ["mcp_servers.other.enabled=false", 'mcp_servers."third one".enabled=false'], "… every other server of the user's configuration is switched off for the run — the configuration of the run's environment, not of this process's");
        ok(settings.includes('mcp_servers.plain.url="https://plain.example.test/mcp"'), "… a declared connector is given as before");
        ok(/from the user's own Codex configuration/.test(policy.isolation?.note ?? ""), "… and the isolation note says the user's configuration is read");
        const cmd = codexAdapter.buildCommand(ctx, { prompt: "do it", policy, baseEnv: runEnv });
        const built = cmd.args.filter((_a, i) => cmd.args[i - 1] === "-c");
        ok(built.includes('mcp_servers.tracker.enabled_tools=["get_issue"]') && built.includes("mcp_servers.other.enabled=false") && !cmd.args.includes("--ignore-user-config"), "the command keeps those settings");
        // A policy made without the run's environment (this process's configuration): the command is still built from the configuration it will really read.
        const blind = codexAdapter.launchPolicy(ctx, { agent: "job-x" });
        same(blind.args.filter((a) => /\.enabled=false$/.test(a)), ["mcp_servers.decoy.enabled=false"], "(a policy made without the run's environment reads this process's)");
        const rebuilt = codexAdapter.buildCommand(ctx, { prompt: "do it", policy: blind, baseEnv: runEnv });
        same(rebuilt.args.filter((a) => /\.enabled=false$/.test(a)), ["mcp_servers.other.enabled=false", 'mcp_servers."third one".enabled=false'], "… the command switches off the servers of the configuration it is started with, whatever the policy saw");
        // A declared connector with the name of a server in the user's configuration would be merged into it.
        const clashHome = path.join(tmp, "codex-clash");
        write(path.join(clashHome, "config.toml"), '[mcp_servers.tracker]\nurl = "https://tracker.example.test/mcp"\n\n[mcp_servers.plain]\ncommand = "their-own-plain"\n');
        let clashed = "";
        try {
          codexAdapter.buildCommand(ctx, { prompt: "x", policy: codexAdapter.launchPolicy(ctx, { agent: "job-x", env: { ...env, CODEX_HOME: clashHome } }), baseEnv: { ...env, CODEX_HOME: clashHome } });
        } catch (err) {
          clashed = (err as Error).message;
        }
        ok(/connector 'plain' has the name of an MCP server in the user's own Codex configuration, which this run reads \(it uses 'cx'\)/.test(clashed), "… such a run is refused with the connector to rename");
        // Two connectors that name one server of Codex: its tools are those of both, in one setting.
        const two = JSON.parse(fs.readFileSync(path.join(swarmDir, "config.json"), "utf8"));
        two.connectors.cx2 = { ...harnessConnector({ kind: "codehost", harness: "codex", server: "tracker", capabilities: { "codehost.pr.search": ["search_prs"] } }), listed: { at: "2026-01-01T00:00:00.000Z", via: "manual", tools: ["search_prs"] } };
        two.runs.capabilities["job-y"] = ["tracker.issue.get", "codehost.pr.search"];
        write(path.join(swarmDir, "config.json"), JSON.stringify(two));
        const both = codexAdapter.launchPolicy(ctx, { agent: "job-y", env: runEnv });
        same(both.args.filter((a) => /^mcp_servers\.tracker\.enabled_tools=/.test(a)), ['mcp_servers.tracker.enabled_tools=["get_issue", "search_prs"]'], "two connectors on one server of the harness: one tool list with the tools of both");
        same([connectorTool(codexAdapter, loadConfig({ root }).connectors, "tracker/search_prs")?.server, connectorTool(codexAdapter, loadConfig({ root }).connectors, "tracker/get_issue")?.server], ["cx2", "cx"], "… and each tool is shown under the connector that maps it");
        delete two.connectors.cx2;
        write(path.join(swarmDir, "config.json"), JSON.stringify(two));
        const other = codexAdapter.launchPolicy(ctx, { agent: "job-without-capabilities" });
        same([other.args.includes("--ignore-user-config"), other.mcp?.harnessServers, other.args.some((a) => /enabled=false/.test(a))], [true, undefined, false], "a run that needs no such server is unchanged: the user's configuration is ignored");
        let why = "";
        try {
          codexAdapter.buildCommand(ctx, { prompt: "x", policy, baseEnv: { ...env, CODEX_HOME: path.join(tmp, "empty-codex") } });
        } catch (err) {
          why = (err as Error).message;
        }
        ok(/connector 'cx': Codex has no MCP server named 'tracker'/.test(why), "… and a server Codex no longer has fails the launch");

        // --- 7. the gate on the wrong harness ----------------------------------------
        // tracker.issue.get now comes from Codex's server only.
        same(launchRefusal(swarmDir, checkout, "needs-tracker"), null, "the capability gate passes: a connector provides the capability");
        const onClaude = chooseHarness(swarmDir, checkout, env, "needs-tracker");
        same([onClaude.harness, onClaude.skipped.map((s) => s.harness)], [undefined, ["claude-code"]], "a run on a harness other than the one that provides the connector is not started");
        ok(/blocked: needs-tracker cannot run on any configured harness \(claude-code: tracker\.issue\.get is provided by the connector 'cx', which only the harness codex has\)/.test(onClaude.refusal ?? ""), "… refused with the connector and the harness that has it");
        const withFallback = JSON.parse(fs.readFileSync(path.join(swarmDir, "config.json"), "utf8"));
        withFallback.harness = { default: "claude-code", fallbacks: ["codex"] };
        write(path.join(swarmDir, "config.json"), JSON.stringify(withFallback));
        const chosen = chooseHarness(swarmDir, checkout, env, "needs-tracker");
        same([chosen.harness, chosen.fallbacks, chosen.refusal], ["codex", [], undefined], "with the providing harness in the chain, the other is skipped and that one runs it");
        withFallback.harness = { default: "codex", fallbacks: ["claude-code"] };
        write(path.join(swarmDir, "config.json"), JSON.stringify(withFallback));
        same(chooseHarness(swarmDir, checkout, env, "needs-tracker").fallbacks, [], "… and a fallback to a harness without the connector is skipped");
        // A launch that names its harness (a resume) is judged for that one harness.
        ok(/^blocked: needs-tracker cannot run on the harness claude-code — tracker\.issue\.get is provided by the connector 'cx', which only the harness codex has$/.test(pinnedHarnessRefusal(swarmDir, checkout, "needs-tracker", "claude-code") ?? ""), "a launch pinned to a harness without the connector is refused with the same reason");
        same(pinnedHarnessRefusal(swarmDir, checkout, "needs-tracker", "codex"), null, "… and one pinned to the harness that has it is not");
        // A local task (a feature without a tracker issue) does not need the tracker — on any harness.
        write(path.join(swarmDir, "features", "LOCAL-1.json"), JSON.stringify({ key: "LOCAL-1", source: "local" }));
        write(path.join(swarmDir, "features", "ISSUE-1.json"), JSON.stringify({ key: "ISSUE-1", issueUrl: "https://tracker.example.test/ISSUE-1" }));
        const claudeOnly = JSON.parse(fs.readFileSync(path.join(swarmDir, "config.json"), "utf8"));
        claudeOnly.harness = { default: "claude-code", fallbacks: [] };
        write(path.join(swarmDir, "config.json"), JSON.stringify(claudeOnly));
        same(chooseHarness(swarmDir, checkout, env, "needs-tracker", [], { type: "feature", key: "LOCAL-1" }).harness, "claude-code", "a local task is not refused on a harness for a tracker capability it does not need");
        same(chooseHarness(swarmDir, checkout, env, "needs-tracker", [], { type: "feature", key: "ISSUE-1" }).harness, undefined, "… a feature with a tracker issue still is");
        same([pinnedHarnessRefusal(swarmDir, checkout, "needs-tracker", "claude-code", { type: "feature", key: "LOCAL-1" }), launchRefusal(swarmDir, checkout, "needs-tracker", { type: "feature", key: "LOCAL-1" })], [null, null], "… the same for a pinned launch, as the capability gate judges it");
        claudeOnly.harness = { default: "codex", fallbacks: ["claude-code"] };
        write(path.join(swarmDir, "config.json"), JSON.stringify(claudeOnly));
        same(claudeCodeAdapter.launchPolicy(ctx, { agent: "job-x" }).mcp?.servers, ["plain"], "Claude Code is never given a connector that Codex provides");
        same(claudeCodeAdapter.renderAgent(ctx, "needs-tracker")?.missingRequired, ["tracker.issue.get"], "… and its render of the agent says the capability is not connected there");
      } finally {
        if (prev === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prev;
      }
    }

    // --- 8. the trace --------------------------------------------------------------
    {
      const connectors = loadConfig({ root }).connectors;
      connectors.tr.enabled = true;
      same(connectorTool(claudeCodeAdapter, connectors, "mcp__team_tracker__get_issue"), { server: "tr", tool: "get_issue" }, "a tool of the harness's server is shown under the connector that names it");
      same(connectorTool(claudeCodeAdapter, connectors, "mcp__plain__get_pr"), { server: "plain", tool: "get_pr" }, "… a declared connector's as before");
      same(connectorTool(claudeCodeAdapter, connectors, "mcp__stranger__x"), { server: "stranger", tool: "x" }, "… a server that is no connector keeps its own name");
      same(connectorTool(claudeCodeAdapter, connectors, "Bash"), null, "… a built-in tool is none");
      same(connectorTool(codexAdapter, connectors, "tracker/get_issue"), { server: "cx", tool: "get_issue" }, "Codex: the same, by its own tool ids");
    }

    // --- 9. no credential stored, returned or logged ---------------------------------
    {
      same(leak(replies.map((r) => r.body), LIVE), undefined, "no answer of the API holds a credential of the harness's configuration");
      same(leak(allText(swarmDir), LIVE), undefined, "nothing under .swarm holds one (config, local config, run files)");
      same(leak(logs, LIVE), undefined, "no log line holds one");
      // A run is given the harness's own entry of such a server: what it writes is scrubbed of that entry's credentials.
      const all = loadConfig({ root });
      const entrySecrets = harnessEntrySecrets(all.connectors, { swarmDir, repoDir: checkout }, env);
      ok([TOKEN, WRONG, STDIO_KEY].every((v) => entrySecrets.some((x) => x.includes(v))), "the credentials of the harness's entries of the connectors' servers are known to the scrubber");
      const store = new TraceStore({ swarmDir, getRun: () => undefined, allRuns: () => [], harnessOf: () => claudeCodeAdapter, config: () => all, harnessSecrets: (cfg) => harnessEntrySecrets(cfg.connectors, { swarmDir, repoDir: checkout }, env) });
      const scrubbed = store.logRedactor().text(`the server said: bad token ${TOKEN}; env STUB_API_KEY was ${STDIO_KEY}`);
      same(leak(scrubbed, LIVE), undefined, "the redactor a run's trace and log are stored with takes them out");
      same(leak(new TraceStore({ swarmDir, getRun: () => undefined, allRuns: () => [], harnessOf: () => claudeCodeAdapter, config: () => all }).logRedactor().value({ out: `x ${STDIO_KEY}` }), LIVE) === undefined, false, "(without them it would not: the value is no secret of the swarm's own)");
      ok(logs.some((l) => /connector 'gh': listing tools through claude-code \(one harness invocation\)/.test(l)), "(the invocation through the harness is logged as such)");
      const stored = fs.readFileSync(path.join(swarmDir, "config.json"), "utf8");
      ok(!stored.includes(direct.url) && !stored.includes(held.url), "the swarm config does not even hold the servers' addresses");
    }
  } finally {
    await Promise.all([direct.close(), held.close(), echo.close()]);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`harness-connectors: ok — ${checks} checks`);
}

main().catch((err) => {
  console.error(err);
  console.error(`(sandbox kept at ${tmp})`);
  process.exit(1);
});
