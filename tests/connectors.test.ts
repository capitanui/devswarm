/**
 * Connector registry:
 *
 *   1. validation of the `connectors` block;
 *   2. presets (data files); a fresh install has no connector; a profile
 *      without a version is refused;
 *   3. the capability resolver: tools, the smallest server set, what is missing;
 *   4. MCP config rendering by the Claude adapter — for a gateway it is the
 *      text the hard-coded gateway used to produce;
 *   5. secrets: resolved for the launched process only — not in the launch
 *      policy, the policy explanation, the run record, or any API answer;
 *   6. the connector and secret endpoints' handlers;
 *   7. Agent Settings groups tools by connector.
 *
 * The connectors of the test are a neutral fixture: a gateway preset
 * (tests/fixtures/connector-presets/gateway.json, never connected to) and the core's
 * browser preset, so the whole file runs in a checkout without any pack. A
 * pack that brings a preset of its own checks it in its own tests.
 *
 * A stub `claude` is the only executable on PATH: no real harness is started.
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  configPaths,
  connectorFromPreset,
  loadConfig,
  loadConfigDetailed,
  publicConfig,
  readConnectorPreset,
  saveConfig,
  validateConfig,
  type ConnectorConfig,
  type SwarmConfig,
} from "../engine/config.ts";
import { CAPABILITIES, connectedCapabilities, listConnectorPresets, redact, referencedSecrets, resolveCapabilities, unresolvedMcpServer, usageNotes } from "../engine/connectors.ts";
import { suggestMaps } from "../engine/tool-match.ts";
import { renderAll } from "../engine/render.ts";
import { groupTools, toolAliasesOf } from "../ui/server/agent-settings.ts";
import { createConnector, deleteConnector, deleteSecret, listConnectors, listPresets, listSecrets, setSecret, updateConnector } from "../ui/server/connectors.ts";
import { claudeCodeAdapter, mcpSecretsDir } from "../ui/server/harness/claude-code.ts";
import { registerHarness } from "../ui/server/harness/index.ts";
import { AGENT_CAPABILITIES, agentCapabilities } from "../ui/server/job-capabilities.ts";
import { RunRegistry, explainPolicy, launchPolicy, type RunRecord } from "../ui/server/runs.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const FIXTURES = path.join(HERE, "fixtures");
/** The fixture gateway: its connector id, and what Claude Code is given for it. */
const GW = "gateway";
const GW_URL = "https://gateway.example.test/mcp";
const BROWSER_MCP = { command: "npx", args: ["-y", "browser-mcp", "--headless"] };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "connectors-test-"));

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

// A capability map proposed from a preset for a server's tool list (a gateway names its tools `<service>_<tool>`).
{
  const presets: Array<{ id: string; title: string; capabilities: Record<string, string[]> }> = [
    { id: "trk", title: "Trk", capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.list": ["list_issues"], "tracker.comment.create": ["save_comment"], "tracker.team.list": ["list_teams"] } },
    { id: "other", title: "Other", capabilities: { "tracker.issue.get": ["fetch_ticket"], "tracker.issue.list": ["find_tickets"] } },
  ];
  const gateway = ["trk_get_issue", "trk_list_issues", "trk_save_comment", "old_get_issue", "host_get_file", "xget_issue"];
  const [s, ...rest] = suggestMaps(presets, gateway);
  same([s.preset, s.prefix, s.matched, s.total, s.missing, rest.length], ["trk", "trk_", 3, 4, ["tracker.team.list"], 0], "the preset whose tools the server has under one prefix is suggested, with what it lacks; a preset that fits nothing is not");
  same(s.capabilities, { "tracker.issue.get": ["trk_get_issue"], "tracker.issue.list": ["trk_list_issues"], "tracker.comment.create": ["trk_save_comment"] }, "… in the server's own tool names");
  same(suggestMaps(presets, ["get_issue", "list_issues", "save_comment", "list_teams"])[0]?.prefix, "", "the same names need no prefix");
  same(suggestMaps(presets, ["trk_get_issue", "host_get_file"]).length, 0, "a preset that covers less than half of its capabilities is not suggested");
  same(suggestMaps(presets, ["xget_issue", "xlist_issues", "xsave_comment"]).length, 0, "a prefix counts only when it ends in a separator: nothing is guessed");
}
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

let roots = 0;
function newRoot(profile?: unknown, extra: Record<string, unknown> = {}): string {
  const root = path.join(tmp, `root-${++roots}`);
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  if (profile !== undefined) fs.writeFileSync(path.join(root, ".swarm", "config.json"), JSON.stringify(profile));
  for (const [name, data] of Object.entries(extra)) fs.writeFileSync(path.join(root, name), JSON.stringify(data));
  return root;
}

const withConnectors = (connectors: Record<string, unknown>, secrets: Record<string, string> = {}) => ({ ...clone(DEFAULT_CONFIG), connectors, secrets });
const problemsOf = (connectors: Record<string, unknown>, secrets: Record<string, string> = {}) => validateConfig(withConnectors(connectors, secrets)).problems;

const http = (over: Partial<ConnectorConfig> = {}, mcp: Record<string, unknown> = {}): ConnectorConfig =>
  ({ kind: "tracker", provider: "x", enabled: true, mcp: { transport: "http", url: "https://mcp.example.test/mcp", ...mcp }, capabilities: {}, ...over }) as ConnectorConfig;
const stdioC = (over: Partial<ConnectorConfig> = {}, mcp: Record<string, unknown> = {}): ConnectorConfig =>
  ({ kind: "ci", provider: "x", enabled: true, mcp: { transport: "stdio", command: "some-mcp", args: ["--flag"], ...mcp }, capabilities: {}, ...over }) as ConnectorConfig;

async function main(): Promise<void> {
  // --- 1. validation -----------------------------------------------------------
  {
    same(validateConfig(DEFAULT_CONFIG), { problems: [], warnings: [] }, "the defaults are valid");
    same(DEFAULT_CONFIG.connectors, {}, "a fresh install has no connectors");
    same(loadConfig({ root: newRoot() }).connectors, {}, "… also when loaded from an empty directory");

    const good = {
      tracker: http({ capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.update": ["save_issue", "transition-issue"] }, notes: { "tracker.issue.update": "Use save_issue." } }, { headers: { Authorization: "Bearer ${secret:tr}", "X-Workspace": "acme" } }),
      ci_1: stdioC({ capabilities: { "ci.runs.read": ["list_builds"] }, toolsConfirmed: false, preset: "jenkins", description: "builds" }, { env: { JENKINS_URL: "https://ci.example.test", JENKINS_API_TOKEN: "${secret:ci}", LOG_LEVEL: "debug" } }),
      legacy: http({ kind: "observability" }, { transport: "sse", url: "http://logs.example.test/sse?api_key=${env:LOGS_KEY}" }),
    };
    same(validateConfig(withConnectors(good, { tr: "env:TR", ci: "file:/x" })), { problems: [], warnings: [] }, "valid connectors: http, stdio, sse");
    same(
      validateConfig(withConnectors(good)).warnings,
      ['connectors.tracker.mcp.headers.Authorization: secret "tr" is not set — the connector cannot be used until it is', 'connectors.ci_1.mcp.env.JENKINS_API_TOKEN: secret "ci" is not set — the connector cannot be used until it is'],
      "a reference to a secret that is not set is a warning, not a problem",
    );

    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["id with __", { "a__b": http() }, /^connectors\.a__b: expected a connector id/],
      ["id with a space", { "a b": http() }, /^connectors\.a b: expected a connector id/],
      ["unknown kind", { c: http({ kind: "database" as any }) }, /^connectors\.c\.kind: expected one of "tracker", "codehost", "ci", "observability", "cloud", "docs", "testenv", "generic"/],
      ["unknown transport", { c: http({}, { transport: "websocket" }) }, /^connectors\.c\.mcp\.transport: expected one of "http", "sse", "stdio"/],
      ["missing provider", { c: { ...http(), provider: undefined } }, /^connectors\.c\.provider: required, but missing$/],
      ["missing enabled", { c: { ...http(), enabled: undefined } }, /^connectors\.c\.enabled: required, but missing$/],
      ["missing capabilities", { c: { ...http(), capabilities: undefined } }, /^connectors\.c\.capabilities: required, but missing$/],
      ["missing mcp", { c: { ...http(), mcp: undefined } }, /^connectors\.c\.mcp: required, but missing$/],
      ["http without url", { c: http({}, { url: undefined }) }, /^connectors\.c\.mcp\.url: expected an http\(s\) URL for the http transport$/],
      ["http with a file url", { c: http({}, { url: "file:///etc/passwd" }) }, /^connectors\.c\.mcp\.url: expected an http\(s\) URL/],
      ["http with a command", { c: http({}, { command: "x" }) }, /^connectors\.c\.mcp\.command: not used by the http transport$/],
      ["stdio without command", { c: stdioC({}, { command: undefined }) }, /^connectors\.c\.mcp\.command: required for the stdio transport/],
      ["stdio with a url", { c: stdioC({}, { url: "https://x.test" }) }, /^connectors\.c\.mcp\.url: not used by the stdio transport$/],
      ["stdio command with a reference", { c: stdioC({}, { command: "${env:HOME}/bin/x" }) }, /^connectors\.c\.mcp\.command: must be a plain executable/],
      ["args not a list", { c: stdioC({}, { args: "--a --b" }) }, /^connectors\.c\.mcp\.args: expected a list/],
      ["header not a string", { c: http({}, { headers: { "X-N": 1 } }) }, /^connectors\.c\.mcp\.headers\.X-N: expected a string/],
      ["capability id", { c: http({ capabilities: { "Get Issue": ["get_issue"] } }) }, /^connectors\.c\.capabilities\.Get Issue: expected a capability id such as "tracker\.issue\.get"$/],
      ["capability without a dot", { c: http({ capabilities: { tracker: ["get_issue"] } }) }, /^connectors\.c\.capabilities\.tracker: expected a capability id/],
      ["capability with no tools", { c: http({ capabilities: { "tracker.issue.get": [] } }) }, /^connectors\.c\.capabilities\.tracker\.issue\.get: needs at least one tool name$/],
      ["tools not a list", { c: http({ capabilities: { "tracker.issue.get": "get_issue" as any } }) }, /^connectors\.c\.capabilities\.tracker\.issue\.get: expected a list/],
      ["tool name with a space", { c: http({ capabilities: { "tracker.issue.get": ["get issue"] } }) }, /^connectors\.c\.capabilities\.tracker\.issue\.get\[0\]: expected a tool name/],
      ["tool name in harness form", { c: http({ capabilities: { "tracker.issue.get": ["mcp__c__get_issue, Bash"] } }) }, /expected a tool name/],
      ["bad secret reference", { c: http({}, { headers: { Authorization: "Bearer ${secret:}" } }) }, /^connectors\.c\.mcp\.headers\.Authorization: \$\{secret:…\} must name an entry of "secrets"$/],
      ["bad env reference", { c: http({}, { headers: { "X-A": "${env:1X}" } }) }, /\$\{env:…\} must name an environment variable$/],
    ];
    for (const [name, connectors, re] of cases) {
      const problems = problemsOf(connectors);
      ok(problems.some((p) => re.test(p)), `validation: ${name} (got ${JSON.stringify(problems)})`);
    }

    // A credential written into a connector is refused, and never echoed.
    const PASTED = "ghp_pasted0123456789";
    const leaks: Array<[string, ConnectorConfig, RegExp]> = [
      ["Authorization header", http({}, { headers: { Authorization: `Bearer ${PASTED}` } }), /^connectors\.c\.mcp\.headers\.Authorization: looks like a credential/],
      ["cookie header", http({}, { headers: { cookie: `session=${PASTED}` } }), /^connectors\.c\.mcp\.headers\.cookie: looks like a credential/],
      ["api key header", http({}, { headers: { "X-Api-Key": PASTED } }), /^connectors\.c\.mcp\.headers\.X-Api-Key: looks like a credential/],
      ["token env", stdioC({}, { env: { GITHUB_TOKEN: PASTED } }), /^connectors\.c\.mcp\.env\.GITHUB_TOKEN: looks like a credential/],
      ["password in the url", http({}, { url: `https://user:${PASTED}@mcp.example.test/mcp` }), /^connectors\.c\.mcp\.url: holds a password/],
      ["secret-looking url parameter", http({}, { url: `https://mcp.example.test/mcp?api_key=${PASTED}` }), /^connectors\.c\.mcp\.url: the "api_key" parameter looks like a secret/],
      // Names the first check did not know, values next to a reference, arguments, the URL path.
      ["prefixed authorization header", http({}, { headers: { "X-Authorization": "Bearer abc-not-a-known-shape" } }), /^connectors\.c\.mcp\.headers\.X-Authorization: looks like a credential/],
      ["short auth header", http({}, { headers: { "X-Auth": "abc-not-a-known-shape" } }), /^connectors\.c\.mcp\.headers\.X-Auth: looks like a credential/],
      ["a scheme and a value under any header", http({}, { headers: { "X-Upstream": "Bearer abc-not-a-known-shape" } }), /^connectors\.c\.mcp\.headers\.X-Upstream: looks like a credential/],
      ["a literal next to a reference", http({}, { headers: { Authorization: "Basic abc-not-a-known-shape ${env:HOME}" } }), /^connectors\.c\.mcp\.headers\.Authorization: looks like a credential/],
      ["AUTH env", stdioC({}, { env: { AUTH: "Bearer abc-not-a-known-shape" } }), /^connectors\.c\.mcp\.env\.AUTH: looks like a credential/],
      ["PAT env", stdioC({}, { env: { PAT: PASTED } }), /^connectors\.c\.mcp\.env\.PAT: looks like a credential/],
      ["a token by its shape under a plain name", stdioC({}, { env: { SETTING: PASTED } }), /^connectors\.c\.mcp\.env\.SETTING: looks like a credential/],
      ["--api-key=value argument", stdioC({}, { args: ["--api-key=abc-not-a-known-shape"] }), /^connectors\.c\.mcp\.args\[0\]: looks like a credential/],
      ["--password value arguments", stdioC({}, { args: ["--verbose", "--password", "abc-not-a-known-shape"] }), /^connectors\.c\.mcp\.args\[2\]: looks like a credential/],
      ["--token=value argument", stdioC({}, { args: ["serve", `--token=${PASTED}`] }), /^connectors\.c\.mcp\.args\[1\]: looks like a credential/],
      ["a token as a bare argument", stdioC({}, { args: [PASTED] }), /^connectors\.c\.mcp\.args\[0\]: looks like a credential/],
      ["key and signature url parameters", http({}, { url: "https://mcp.example.test/mcp?key=abc-not-a-known-shape&sig=zzz-not-a-known-shape" }), /^connectors\.c\.mcp\.url: the "sig" parameter looks like a secret/],
      ["a token in the url path", http({}, { url: `https://mcp.example.test/mcp/${PASTED}/x` }), /^connectors\.c\.mcp\.url: holds what looks like a token/],
    ];
    for (const [name, connector, re] of leaks) {
      const found = validateConfig(withConnectors({ c: connector }));
      ok(found.problems.some((p) => re.test(p)), `a pasted credential is refused: ${name} (got ${JSON.stringify(found.problems)})`);
      ok(!JSON.stringify(found).includes(PASTED) && !JSON.stringify(found).includes("not-a-known-shape"), `… and not echoed: ${name}`);
    }
    same(
      problemsOf({
        c: stdioC({}, { args: ["--token=${secret:t}", "--password", "${env:PW}", "--port", "8080", "--headless=true", "-y", "pkg@1.2.0"], env: { AUTH_MODE: "oauth", KEYBOARD: "us", PATH_PREFIX: "/x", SESSION_NAME: "main" } }),
        d: http({}, { headers: { Authorization: "Bearer ${secret:t}", "X-Auth": "${env:X_AUTH}", Accept: "application/json" }, url: "https://mcp.example.test/mcp?team=acme&sig=${secret:sig}" }),
      }),
      [],
      "references in those places, and plain settings with similar names, are accepted",
    );

    same(problemsOf({ c: http({}, { url: "https://user:${secret:pw}@mcp.example.test/mcp?api_key=${secret:k}&team=acme" }) }), [], "the same places accept references");
    same(problemsOf({ c: stdioC({}, { env: { AWS_PROFILE: "dev", GITHUB_TOKEN: "${env:GITHUB_TOKEN}" } }) }), [], "plain settings stay plain; a credential may come from the environment");

    const note = validateConfig(withConnectors({ c: http({ capabilities: { "tracker.issue.get": ["get_issue"] }, notes: { "tracker.issue.list": "…" } }) }));
    same(note.problems, [], "a note for a capability that is not mapped is not a problem");
    ok(note.warnings.some((w) => /^connectors\.c\.notes\.tracker\.issue\.list: the connector does not provide this capability/.test(w)), "… but is reported");
    ok(validateConfig(withConnectors({ c: { ...http(), colour: "red" } })).warnings.some((w) => /^connectors\.c\.colour: unknown key/.test(w)), "an unknown connector field is reported");
    ok(validateConfig({ ...clone(DEFAULT_CONFIG), runs: { capabilities: { "my-job": ["tracker.issue.get"] } } }).problems.length === 0, "runs.capabilities is part of the schema");
    ok(validateConfig({ ...clone(DEFAULT_CONFIG), runs: { capabilities: { "my-job": "tracker.issue.get" } } }).problems.length === 1, "… as lists");
    same(validateConfig({ ...clone(DEFAULT_CONFIG), runs: { capabilities: { "my-job": ["codehost.*", "acme.warehouse.read"] } } }).problems, [], "… of capability ids and area wildcards");
    same(
      validateConfig({ ...clone(DEFAULT_CONFIG), runs: { capabilities: { "pool-fetch": ["toString", "constructor", "tracker.issue.get", "*"] } } }).problems,
      [
        'runs.capabilities.pool-fetch[0]: expected a capability id such as "tracker.issue.get" or "codehost.*", got "toString"',
        'runs.capabilities.pool-fetch[1]: expected a capability id such as "tracker.issue.get" or "codehost.*", got "constructor"',
        'runs.capabilities.pool-fetch[3]: expected a capability id such as "tracker.issue.get" or "codehost.*", got "*"',
      ],
      "… and nothing else",
    );
    same(validateConfig({ ...clone(DEFAULT_CONFIG), runs: { restrictJobTools: false, jobTools: ["Read", "Bash"] } }), { problems: [], warnings: [] }, "runs.restrictJobTools and runs.jobTools are part of the schema");
    const { connectors: _none, ...without } = clone(DEFAULT_CONFIG) as any;
    ok(validateConfig(without).problems.includes("connectors: required, but missing"), "the merged config always has a connectors block");
  }

  // --- 2. presets and migration --------------------------------------------------
  const gatewayPreset = readConnectorPreset(GW, path.join(FIXTURES, "connector-presets"));
  /** A config with the fixture connectors: the gateway, and the browser of the core preset started the way a project would. */
  const fixtureConnectors = (): Record<string, ConnectorConfig> => ({
    [GW]: connectorFromPreset(gatewayPreset),
    browser: { ...connectorFromPreset(readConnectorPreset("browser")), enabled: true, mcp: { transport: "stdio", ...BROWSER_MCP } },
  });
  /** Preset ids the installed packs bring (data files under packs/<name>/connector-presets). */
  const packsDir = path.join(REPO, "packs");
  const packNames = fs.existsSync(packsDir) ? fs.readdirSync(packsDir).filter((n) => fs.statSync(path.join(packsDir, n)).isDirectory()) : [];
  const packPresetIds = packNames.flatMap((n) => {
    const dir = path.join(packsDir, n, "connector-presets");
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")) : [];
  });
  {
    const CORE_PRESETS = ["aws", "aws-cloudwatch", "browser", "elasticsearch", "generic-mcp", "github", "github-actions", "gitlab", "grafana", "jenkins", "jira", "linear", "opensearch", "splunk"];
    const presets = listConnectorPresets();
    same(presets.map((p) => p.id), [...CORE_PRESETS, ...packPresetIds].sort(), "the presets are the data files of engine/connector-presets, and of the installed packs");
    same(fs.readdirSync(path.join(REPO, "engine", "connector-presets")).map((f) => f.replace(/\.json$/, "")).sort(), CORE_PRESETS, "… the core's own are these");
    same((listPresets().body.presets as any[]).length, presets.length, "the presets endpoint lists them");
    for (const p of [...presets, gatewayPreset]) {
      const secrets = Object.fromEntries(referencedSecrets(p.connector.mcp).secrets.map((s) => [s, "env:X"]));
      same(validateConfig(withConnectors({ [p.id]: connectorFromPreset(p) }, secrets)), { problems: [], warnings: [] }, `preset ${p.id} is a valid connector`);
      same(referencedSecrets(p.connector.mcp).secrets, p.secrets ?? [], `preset ${p.id} lists the secrets it refers to`);
      for (const cap of Object.keys(p.connector.capabilities)) {
        ok(cap in CAPABILITIES || (packPresetIds.includes(p.id) && packNames.some((n) => cap.startsWith(`${n}.`))), `preset ${p.id}: ${cap} is in the core vocabulary (or, in a pack's preset, the pack's own)`);
      }
    }
    // A template is written for one documented MCP server, but claims nothing about the server a person connects: off, and unconfirmed until a test (tests/presets.test.ts checks the rest).
    for (const p of presets.filter((x) => x.id !== "browser" && !packPresetIds.includes(x.id))) {
      same([p.toolsConfirmed, p.connector.toolsConfirmed, p.connector.enabled], [false, false, false], `template ${p.id} is unconfirmed and off`);
      ok(/Test/.test(p.description), `template ${p.id} says a test confirms it`);
      ok(p.id === "generic-mcp" ? p.connector.kind === "generic" : p.connector.kind !== "generic", `template ${p.id} has a kind`);
    }
    same([gatewayPreset.toolsConfirmed, gatewayPreset.connector.enabled, gatewayPreset.connector.mcp], [true, true, { transport: "http", url: GW_URL }], "the fixture gateway is a confirmed, enabled http connector");
    ok(Object.keys(gatewayPreset.connector.capabilities).every((c) => c in CAPABILITIES), "… that maps core capabilities only");
    assert.throws(() => readConnectorPreset("no-such-preset"), /no connector preset 'no-such-preset'/);
    assert.throws(() => readConnectorPreset("../etc/passwd"), /no connector preset/);
    checks += 2;
    same(loadConfig({ root: newRoot({ version: 6 }) }).connectors, {}, "a profile without connectors has none");
    same(loadConfig({ root: newRoot({ version: 6, connectors: fixtureConnectors() }) }).connectors, fixtureConnectors(), "a profile's connectors are loaded as written");

    // A profile without a version is not one the core can read: it says so, and leaves the file as it was.
    const unversioned = { pollInterval: "15m", repos: [] };
    const root = newRoot(unversioned);
    assert.throws(() => loadConfig({ root }), /version: missing — this build reads version 6/);
    checks++;
    same(readJson(configPaths(root).profile), unversioned, "… and the file is left as it was");
  }

  // --- 3. resolver ---------------------------------------------------------------
  const claudeId = claudeCodeAdapter.toolId;
  {
    const gateway: ConnectorConfig = { ...connectorFromPreset(gatewayPreset) };
    const linear = http({ capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.list": ["list_issues"] }, notes: { "tracker.issue.get": "Pass the issue key as `id`." } });
    const github = http({ kind: "codehost", capabilities: { "codehost.pr.read": ["pull_request_read"], "ci.runs.read": ["actions_list"] }, toolsConfirmed: false });
    const splunk = http({ kind: "observability", capabilities: { "logs.query": ["run_search"] } });

    const one = resolveCapabilities({ "gateway": gateway }, ["tracker.issue.get", "tracker.issue.create", "tracker.issue.update", "codehost.pr.read", "tracker.issue.get"], claudeId);
    same(one.tools, ["mcp__gateway__linear_get_issue", "mcp__gateway__linear_save_issue", "mcp__gateway__github_pull_request_read"], "tools in the harness's naming, each once, in the order asked for");
    same(one.servers, ["gateway"], "one gateway is one server");
    same([one.missing, one.unconfirmed], [[], []], "nothing missing");
    same(one.bindings.map((b) => [b.capability, b.connector, b.tools]), [
      ["tracker.issue.get", "gateway", ["linear_get_issue"]],
      ["tracker.issue.create", "gateway", ["linear_save_issue"]],
      ["tracker.issue.update", "gateway", ["linear_save_issue"]],
      ["codehost.pr.read", "gateway", ["github_pull_request_read"]],
    ], "each capability is bound to its connector and tools");
    ok(usageNotes(one).some((n) => /^tracker\.issue\.update \(gateway\): Linear through the gateway/.test(n)), "usage notes come along for prompts");
    same(resolveCapabilities({ gw: gateway }, ["tracker.issue.get"]).tools, ["gw/linear_get_issue"], "without a harness the tool ids are neutral");

    const none = resolveCapabilities({}, ["tracker.issue.get", "logs.query", "codehost.*"], claudeId);
    same(none, { tools: [], servers: [], bindings: [], missing: ["tracker.issue.get", "logs.query", "codehost.*"], unconfirmed: [] }, "with no connectors everything is missing");

    const split = { linear, github, splunk };
    const r = resolveCapabilities(split, ["tracker.issue.get", "codehost.pr.read", "metrics.query", "logs.query", "ci.logs.read"], claudeId);
    same(r.servers, ["linear", "github", "splunk"], "single-purpose connectors: one server each, in config order");
    same(r.missing, ["metrics.query", "ci.logs.read"], "what no connector provides is missing");
    same(r.tools, ["mcp__linear__get_issue", "mcp__github__pull_request_read", "mcp__splunk__run_search"], "tools of the connected capabilities only");
    same(r.unconfirmed, ["github"], "a connector whose map is not confirmed is flagged");
    same(usageNotes(r), ["tracker.issue.get (linear): Pass the issue key as `id`."], "notes of the chosen connector");

    // Fewest servers: prefer the connector that is needed anyway, then the one covering most.
    const both = { linear, github, "gateway": gateway, splunk };
    same(resolveCapabilities(both, ["tracker.issue.get", "codehost.pr.read", "ci.runs.read"], claudeId).servers, ["gateway"], "one connector that covers everything beats three");
    same(resolveCapabilities(both, ["tracker.issue.get", "testenv.instance.read"], claudeId).servers, ["gateway"], "a connector needed for one capability serves the others it has");
    same(resolveCapabilities({ linear, github, splunk, "gateway": gateway }, ["tracker.issue.get"], claudeId).servers, ["linear"], "on a tie the first in config order");
    same(resolveCapabilities(both, ["logs.query"], claudeId).servers, ["gateway"], "… deterministic for a capability two connectors have");
    same(resolveCapabilities({ ...both, "gateway": { ...gateway, enabled: false } }, ["tracker.issue.get", "testenv.instance.read"], claudeId), {
      tools: ["mcp__linear__get_issue"],
      servers: ["linear"],
      bindings: [{ capability: "tracker.issue.get", connector: "linear", tools: ["get_issue"], note: "Pass the issue key as `id`." }],
      missing: ["testenv.instance.read"],
      unconfirmed: [],
    }, "a disabled connector provides nothing");

    const wild = resolveCapabilities(split, ["ci.*", "tracker.*", "cloud.*"], claudeId);
    same(wild.bindings.map((b) => b.capability), ["ci.runs.read", "tracker.issue.get", "tracker.issue.list"], '"area.*" expands to what is connected under it');
    same(wild.missing, ["cloud.*"], "… and is missing when nothing is");
    same(connectedCapabilities(split), { "tracker.issue.get": ["linear"], "tracker.issue.list": ["linear"], "codehost.pr.read": ["github"], "ci.runs.read": ["github"], "logs.query": ["splunk"] }, "connected capabilities by connector");

    for (const [id, info] of Object.entries(CAPABILITIES)) {
      ok(/^[a-z][a-z0-9]*(\.[A-Za-z][A-Za-z0-9_-]*)+$/.test(id) && info.description.length > 10, `vocabulary entry ${id} is well formed and documented`);
    }
    for (const caps of Object.values(AGENT_CAPABILITIES)) for (const c of caps) ok(c in CAPABILITIES, `built-in job capability ${c} is in the vocabulary`);
  }

  // --- 4 + 5. rendering and secrets, through the Claude adapter ----------------------
  const stubBin = path.join(tmp, "bin");
  const stubOut = path.join(tmp, "stub-out");
  fs.mkdirSync(stubBin, { recursive: true });
  fs.mkdirSync(stubOut, { recursive: true });
  // The stub `claude`: records its arguments and, when --mcp-config names a file, that file's content and mode.
  fs.writeFileSync(
    path.join(stubBin, "stub.cjs"),
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const argv = process.argv.slice(2);",
      'const at = argv.indexOf("--mcp-config");',
      "let mcpFile = null;",
      "try { const st = fs.statSync(argv[at + 1]); mcpFile = { path: argv[at + 1], mode: st.mode & 0o777, content: fs.readFileSync(argv[at + 1], 'utf8') }; } catch {}",
      'fs.writeFileSync(path.join(process.env.STUB_OUT, process.env.SWARM_RUN_ID + ".json"), JSON.stringify({ argv, mcpFile }));',
      'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }) + "\\n");',
    ].join("\n"),
  );
  fs.writeFileSync(path.join(stubBin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(stubBin, "stub.cjs")}" "$@"\n`, { mode: 0o755 });
  const childEnv: NodeJS.ProcessEnv = { PATH: stubBin, HOME: path.join(tmp, "home"), STUB_OUT: stubOut };

  {
    // A version 3 profile that never was a pre-schema file (no backup) is a fresh install: no connectors.
    same(loadConfig({ root: newRoot({ version: 6 }) }).connectors, {}, "a profile without a pre-schema backup gets no connectors");
    // A backup that is itself versioned, or unreadable, says nothing.
    const other = newRoot({ version: 6 });
    fs.writeFileSync(path.join(other, ".swarm", "config.json.bak"), JSON.stringify({ version: 6 }));
    fs.writeFileSync(path.join(other, ".swarm", "config.json.2026.bak"), "{ not json");
    same(loadConfig({ root: other }).connectors, {}, "only a pre-schema backup marks an earlier migration");
    // Deleting every connector sticks: an empty block is a decision, not a gap.
    const root = newRoot({ version: 6, connectors: fixtureConnectors() });
    same(deleteConnector({ root }, GW).status, 200, "the gateway can be deleted");
    same(deleteConnector({ root }, "browser").status, 200, "… and the browser");
    same(readJson(configPaths(root).profile).connectors, {}, "the profile keeps an empty connectors block");
    same(loadConfig({ root }).connectors, {}, "… which is not filled in again");
  }

  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repoDir, ".claude", "agents"), { recursive: true });
  const agentFile = (name: string, tools: string) => fs.writeFileSync(path.join(repoDir, ".claude", "agents", `${name}.md`), `---\nname: ${name}\nmodel: haiku\ntools: ${tools}\n---\n\nYou are ${name}.\n`);
  agentFile("tracker-sync", "Bash, mcp__gateway__linear_get_issue, mcp__gateway__linear_save_issue");
  agentFile("tester", "Bash, mcp__browser__click, mcp__gateway__testenv_list_instances");
  agentFile("reader", "Read, Grep");
  agentFile("issue-reader", "Bash, mcp__tracker__get_issue, mcp__ghost__do_thing");
  // Claude Code's own configuration must not matter any more.
  fs.writeFileSync(path.join(repoDir, ".mcp.json"), JSON.stringify({ mcpServers: { "gateway": { type: "http", url: "https://wrong.example.test/mcp" }, ghost: { command: "ghost" } } }));

  const mcpArg = (args: string[]) => args[args.indexOf("--mcp-config") + 1];
  const launchAndWait = (registry: RunRegistry, o: { name: string; agent?: string; capabilities?: string[] }) =>
    new Promise<{ run: RunRecord; seen: any }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`run '${o.name}' did not exit`)), 20_000);
      const started = registry.launch({
        ...o,
        kind: "job",
        label: "Test",
        prompt: "do it",
        onExit: (run) => {
          clearTimeout(timer);
          let seen: any = null;
          try {
            seen = readJson(path.join(stubOut, `${run.id}.json`));
          } catch {
            /* the stub never ran */
          }
          resolve({ run, seen });
        },
      });
      if (!started) {
        clearTimeout(timer);
        reject(new Error(`run '${o.name}' was not launched`));
      }
    });

  {
    // An install with a gateway and a browser: the text Claude Code is given for them.
    const root = newRoot({ version: 6, connectors: fixtureConnectors() });
    const swarmDir = path.join(root, ".swarm");
    const GATEWAY_JSON = `{"mcpServers":{"${GW}":{"type":"http","url":"${GW_URL}"}}}`;
    const p = launchPolicy(swarmDir, repoDir, { name: "tracker-sync:DEMO-1", agent: "tracker-sync" });
    same(mcpArg(p.args), GATEWAY_JSON, "a gateway: one bare http entry");
    same(p.args.slice(-3), ["--strict-mcp-config", "--mcp-config", GATEWAY_JSON], "… as the last flags, with --strict-mcp-config");
    same(p.mcp, { servers: ["gateway"], missing: [], unconnected: [] }, "the plan names the connector");
    same(
      claudeCodeAdapter.renderMcpConfig([unresolvedMcpServer("gateway", loadConfig({ root }).connectors["gateway"])]),
      GATEWAY_JSON,
      "renderMcpConfig of the connector",
    );
    same(
      mcpArg(launchPolicy(swarmDir, repoDir, { name: "t", agent: "tester" }).args),
      `{"mcpServers":{"${GW}":{"type":"http","url":"${GW_URL}"},"browser":{"command":"npx","args":["-y","browser-mcp","--headless"]}}}`,
      "gateway and browser, as Claude Code wrote them",
    );
    same(mcpArg(launchPolicy(swarmDir, repoDir, { name: "r", agent: "reader" }).args), '{"mcpServers":{}}', "an agent with no MCP tools gets no server");
    // Rendering of every entry shape.
    same(
      JSON.parse(
        claudeCodeAdapter.renderMcpConfig([
          { name: "a", mcp: { transport: "http", url: "https://a.test/mcp", headers: { Authorization: "Bearer v" } }, secretValues: [] },
          { name: "b", mcp: { transport: "sse", url: "https://b.test/sse", headers: {} }, secretValues: [] },
          { name: "c", mcp: { transport: "stdio", command: "srv", args: ["--x", "y z"], env: { K: "v" } }, secretValues: [] },
          { name: "d", mcp: { transport: "stdio", command: "srv" }, secretValues: [] },
        ]),
      ),
      {
        mcpServers: {
          a: { type: "http", url: "https://a.test/mcp", headers: { Authorization: "Bearer v" } },
          b: { type: "sse", url: "https://b.test/sse" },
          c: { command: "srv", args: ["--x", "y z"], env: { K: "v" } },
          d: { command: "srv" },
        },
      },
      "renderMcpConfig: http, sse, stdio",
    );
    same([claudeId("srv", "tool_a"), claudeCodeAdapter.parseToolId("mcp__srv-1__tool_a__b"), claudeCodeAdapter.parseToolId("Bash")], ["mcp__srv__tool_a", { server: "srv-1", tool: "tool_a__b" }, null], "tool ids in Claude's naming");

    // Jobs without an agent definition: an explicit capability list.
    const ask = launchPolicy(swarmDir, repoDir, { name: "ask:DEMO-1", agent: "inquiry-answerer" });
    same(ask.mcp?.servers, ["gateway"], "a job without a definition gets the servers of its capability list");
    same(ask.mcp?.capabilities, AGENT_CAPABILITIES["inquiry-answerer"], "… which is the built-in list");
    same(
      ask.mcp?.tools,
      ["linear_get_issue", "github_pull_request_read", "github_get_file_contents", "github_search_code", "docs_search_docs", "docs_semantic_search", "docs_get_page"].map((t) => `mcp__gateway__${t}`),
      "… resolved to concrete tools",
    );
    same(mcpArg(ask.args), GATEWAY_JSON, "… not the browser");
    // … and the list is enforced: only these tools, and the mode in which anything else is refused.
    const BUILT_IN = ["Bash", "BashOutput", "KillShell", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "TodoWrite", "Task", "Agent", "Skill", "ToolSearch"];
    same(ask.toolAllowlist, [...BUILT_IN, ...ask.mcp!.tools!], "the run's allowlist: built-in tools and the tools of its capabilities");
    same(ask.args.slice(-2), ["--allowedTools", ask.toolAllowlist!.join(",")], "… passed as one --allowedTools argument");
    const allGateway = Object.values(gatewayPreset.connector.capabilities).flat();
    ok(allGateway.includes("linear_save_issue") && allGateway.includes("github_create_pull_request"), "(the gateway maps write tools)");
    const given = new Set(ask.mcp!.tools);
    same(ask.toolAllowlist!.filter((t) => t.startsWith("mcp__")).every((t) => given.has(t)), true, "no connector tool beyond the job's capabilities");
    for (const t of ["linear_save_issue", "github_create_pull_request", "github_merge_pull_request", "some_tool_the_map_does_not_know"]) {
      ok(!ask.toolAllowlist!.includes(`mcp__gateway__${t}`), `a read-only job cannot call ${t}`);
    }
    const askCmd = claudeCodeAdapter.buildCommand({ swarmDir, repoDir }, { prompt: "answer", sessionId: "S", policy: ask, baseEnv: {} });
    same([askCmd.args[0], askCmd.args[1].split("\n")[0], ...askCmd.args.slice(2, 4)], ["-p", "answer", "--permission-mode", "dontAsk"], "the command line: what is not on the list is refused, not allowed");
    ok(!askCmd.args.includes("bypassPermissions"), "… so the run is not started with every permission");
    same(askCmd.args.slice(-2), ["--allowedTools", ask.toolAllowlist!.join(",")], "… and the list reaches the command line");
    const withDef = launchPolicy(swarmDir, repoDir, { name: "tracker-sync:DEMO-1", agent: "tracker-sync" });
    same([withDef.toolAllowlist, withDef.args.includes("--allowedTools")], [undefined, false], "a run started from a definition keeps that definition's list");
    same(
      claudeCodeAdapter.buildCommand({ swarmDir, repoDir }, { prompt: "sync", sessionId: "S", policy: withDef, baseEnv: {} }).args.slice(0, 4),
      ["-p", "sync", "--permission-mode", "bypassPermissions"],
      "… and its permission mode",
    );
    same(explainPolicy(swarmDir, repoDir, "inquiry-answerer").toolAllowlist, ask.toolAllowlist, "explainPolicy shows the allowlist");
    const unknown = launchPolicy(swarmDir, repoDir, { name: "whatever", agent: "made-up-job" });
    same([unknown.mcp?.servers, unknown.mcp?.capabilities, mcpArg(unknown.args)], [[], [], '{"mcpServers":{}}'], "a job with no list gets no server (not all of them)");
    same(unknown.toolAllowlist, ["Bash", "BashOutput", "KillShell", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "TodoWrite", "Task", "Agent", "Skill", "ToolSearch"], "… and no connector tool");
    const explicit = launchPolicy(swarmDir, repoDir, { name: "whatever", agent: "made-up-job", capabilities: ["browser.use", "cloud.resources.read"] });
    same([explicit.mcp?.servers, explicit.mcp?.missing], [["browser"], ["cloud.resources.read"]], "a launch can name its capabilities");
    same(agentCapabilities({ runs: { capabilities: { "pool-fetch": ["tracker.*"] } } }, "pool-fetch"), ["tracker.*"], "runs.capabilities overrides the built-in list");
    same(agentCapabilities({ runs: {} }, "pool-fetch"), ["tracker.issue.get"], "… which applies otherwise");
    const ex = explainPolicy(swarmDir, repoDir, "made-up-job");
    same([ex.mcpServers, ex.capabilities, ex.missingCapabilities], [[], [], undefined], "explainPolicy shows the (empty) list");

    // No secret anywhere: the config goes inline, no file is written.
    const registry = new RunRegistry(swarmDir, repoDir, childEnv);
    const { run, seen } = await launchAndWait(registry, { name: "tracker-sync:DEMO-1", agent: "tracker-sync" });
    same(run.status, "done", "the run ends");
    same(mcpArg(seen.argv), GATEWAY_JSON, "the process gets the config inline");
    same(seen.mcpFile, null, "… not a file");
    ok(!fs.existsSync(mcpSecretsDir(swarmDir)), "no secrets file is written when there is no secret");

    // A job launched for real: the stub sees the allowlist and the mode.
    const job = await launchAndWait(registry, { name: "ask:DEMO-1", agent: "inquiry-answerer" });
    same(job.seen.argv[job.seen.argv.indexOf("--permission-mode") + 1], "dontAsk", "a launched job runs in the refusing mode");
    same(job.seen.argv.slice(-2), ["--allowedTools", ask.toolAllowlist!.join(",")], "… with its allowlist");

    // A server with arguments, an environment or headers never goes on the command line, reference or not.
    const browserRun = await launchAndWait(registry, { name: "tester", agent: "tester" });
    same(mcpArg(launchPolicy(swarmDir, repoDir, { name: "tester", agent: "tester" }).args).startsWith(`{"mcpServers":{"${GW}"`), true, "(the policy shows the config)");
    same(browserRun.seen.mcpFile.mode, 0o600, "a server with arguments is handed over in a private file");
    same(Object.keys(JSON.parse(browserRun.seen.mcpFile.content).mcpServers), ["gateway", "browser"], "… which holds every server of the run");
    ok(!JSON.stringify(browserRun.seen.argv).includes("browser-mcp"), "… and its arguments are not on the harness command line");
    same(fs.readdirSync(mcpSecretsDir(swarmDir)), [], "… and the file is gone when the run ends");
    same(fs.statSync(mcpSecretsDir(swarmDir)).mode & 0o777, 0o700, "the directory of those files is private");
    ok(!path.relative(swarmDir, mcpSecretsDir(swarmDir)).split(path.sep).includes("tmp"), "… and is not the agents' scratch directory (.swarm/tmp)");

    // Switches.
    saveConfig((l) => void ((l as any).runs = { jobTools: ["Read", "Grep"], capabilities: { "inquiry-answerer": ["tracker.issue.update", "tracker.issue.get"] } }), { root });
    const custom = launchPolicy(swarmDir, repoDir, { name: "ask:DEMO-1", agent: "inquiry-answerer" });
    same(custom.toolAllowlist, ["Read", "Grep", "mcp__gateway__linear_save_issue", "mcp__gateway__linear_get_issue"], "runs.jobTools and runs.capabilities set the list");
    // Usage notes of the connector reach the prompt of a job that was given the capability.
    ok(custom.connectorNotes?.length === 2 && custom.connectorNotes[0].startsWith("tracker.issue.update (gateway): Linear through the gateway: linear_save_issue") && custom.connectorNotes[1].startsWith("tracker.issue.get (gateway): linear_get_issue"), "the connector's notes for the capabilities of the job are part of the policy");
    const noted = claudeCodeAdapter.buildCommand({ swarmDir, repoDir }, { prompt: "answer", sessionId: "S", policy: custom, baseEnv: {} });
    same(noted.args[1], `answer\n\nHow to use the connected services here (from the connector settings):\n- ${custom.connectorNotes![0]}\n- ${custom.connectorNotes![1]}`, "… and are appended to its prompt");
    saveConfig((l) => void ((l as any).runs = { capabilities: { "inquiry-answerer": ["codehost.code.read"] } }), { root });
    const plain = launchPolicy(swarmDir, repoDir, { name: "ask:DEMO-1", agent: "inquiry-answerer" });
    same(plain.connectorNotes, undefined, "a job whose capabilities have no note gets its prompt as it is");
    same(claudeCodeAdapter.buildCommand({ swarmDir, repoDir }, { prompt: "answer", sessionId: "S", policy: plain, baseEnv: {} }).args[1], "answer", "…");
    same(withDef.connectorNotes, undefined, "a run with a definition gets no notes: the definition has its own instructions");
    saveConfig((l) => void ((l as any).runs = { restrictJobTools: false }), { root });
    const open = launchPolicy(swarmDir, repoDir, { name: "ask:DEMO-1", agent: "inquiry-answerer" });
    same([open.toolAllowlist, open.args.includes("--allowedTools")], [undefined, false], "runs.restrictJobTools: false switches the allowlist off");
    same(claudeCodeAdapter.buildCommand({ swarmDir, repoDir }, { prompt: "p", sessionId: "S", policy: open, baseEnv: {} }).args[3], "bypassPermissions", "… and the mode back");
    // A definition that exists but is not used (agentMode off): its own tool list is the allowlist.
    saveConfig((l) => void ((l as any).runs = { agentMode: false }), { root });
    const unused = launchPolicy(swarmDir, repoDir, { name: "tracker-sync:DEMO-1", agent: "tracker-sync" });
    same(unused.toolAllowlist, ["Bash", "mcp__gateway__linear_get_issue", "mcp__gateway__linear_save_issue"], "agentMode off: the definition's tools still limit the run");
    saveConfig((l) => void delete (l as any).runs, { root });

    // A harness that cannot work out the launch settings: the run is recorded as failed, the caller is not taken down.
    registerHarness({ ...claudeCodeAdapter, id: "broken", launchPolicy: () => { throw new Error("no policy today"); } });
    const broken = await new Promise<RunRecord>((resolve) => void registry.launch({ name: "broken-run", kind: "job", label: "Test", prompt: "x", harness: "broken", onExit: resolve }));
    same([broken.status, broken.endReason, broken.pid], ["failed", "could not start: no policy today", undefined], "a launch whose policy cannot be computed is a failed run, not an exception");

    // A capability named like an Object method resolves to nothing instead of throwing, wherever it comes from.
    const odd = launchPolicy(swarmDir, repoDir, { name: "whatever", agent: "made-up-job", capabilities: ["constructor", "toString", "__proto__", "hasOwnProperty.*"] });
    same([odd.mcp?.servers, odd.mcp?.missing], [[], ["constructor", "toString", "__proto__", "hasOwnProperty.*"]], "odd capability names are simply not connected");
    same(agentCapabilities({ runs: {} }, "constructor"), [], "an agent named like an Object method has no capabilities");
    same(launchPolicy(swarmDir, repoDir, { name: "x", agent: "constructor" }).mcp?.servers, [], "… and launches with no server");
  }

  {
    // Connectors with secrets.
    const SECRET = "s3cr3t-value-0123456789";
    const ENV_SECRET = "env-s3cr3t-abcdef";
    process.env.CONNECTORS_TEST_WORKSPACE_KEY = ENV_SECRET;
    const root = newRoot({ version: 6 });
    const swarmDir = path.join(root, ".swarm");
    const d = { root };
    same(setSecret(d, "tracker-token", { value: SECRET }).body, { ok: true, name: "tracker-token", source: "file", available: true }, "a secret is set; the answer is its status");
    same(
      createConnector(d, {
        id: "tracker",
        connector: {
          kind: "tracker",
          provider: "stub",
          enabled: true,
          mcp: { transport: "http", url: "https://tracker.example.test/mcp", headers: { Authorization: "Bearer ${secret:tracker-token}", "X-Key": "${env:CONNECTORS_TEST_WORKSPACE_KEY}", "X-Team": "acme" } },
          capabilities: { "tracker.issue.get": ["get_issue"] },
        },
      }).status,
      201,
      "a connector that refers to it is created",
    );

    const UNRESOLVED = '{"mcpServers":{"tracker":{"type":"http","url":"https://tracker.example.test/mcp","headers":{"Authorization":"Bearer ${secret:tracker-token}","X-Key":"${env:CONNECTORS_TEST_WORKSPACE_KEY}","X-Team":"acme"}}}}';
    const p = launchPolicy(swarmDir, repoDir, { name: "x", agent: "issue-reader" });
    same(mcpArg(p.args), UNRESOLVED, "the launch policy holds the references, not the values");
    same(p.mcp, { servers: ["tracker"], missing: [], unconnected: ["ghost"] }, "a server the tools name that is no connector is reported, not attached");
    const ex = explainPolicy(swarmDir, repoDir, "issue-reader");
    same([ex.mcpServers, ex.unconnectedServers], [["tracker"], ["ghost"]], "explainPolicy names the servers");
    for (const [what, value] of [["launch policy", p], ["policy explanation", ex]] as const) {
      ok(!JSON.stringify(value).includes(SECRET) && !JSON.stringify(value).includes(ENV_SECRET), `no secret in the ${what}`);
    }

    // buildCommand resolves: a private file, named on the command line.
    const cmd = claudeCodeAdapter.buildCommand({ swarmDir, repoDir }, { prompt: "p", sessionId: "S", policy: p, baseEnv: {} });
    const file = mcpArg(cmd.args);
    same(cmd.cleanup, [file], "the file is handed over for deletion");
    same(path.dirname(file), mcpSecretsDir(swarmDir), "it lives under .swarm/run/mcp");
    same(fs.statSync(file).mode & 0o777, 0o600, "readable by the owner only");
    same(readJson(file), { mcpServers: { tracker: { type: "http", url: "https://tracker.example.test/mcp", headers: { Authorization: `Bearer ${SECRET}`, "X-Key": ENV_SECRET, "X-Team": "acme" } } } }, "it holds the resolved config");
    ok(!JSON.stringify(cmd.args).includes(SECRET) && !JSON.stringify(cmd.args).includes(ENV_SECRET), "the command line carries no secret");
    same(mcpArg(p.args), UNRESOLVED, "the policy object is not changed by it");
    fs.rmSync(file);

    // A real launch through the registry.
    const registry = new RunRegistry(swarmDir, repoDir, childEnv);
    const { run, seen } = await launchAndWait(registry, { name: "issue-reader", agent: "issue-reader" });
    same(run.status, "done", "the run ends");
    same(seen.mcpFile.mode, 0o600, "the process was given a private file");
    same(JSON.parse(seen.mcpFile.content).mcpServers.tracker.headers.Authorization, `Bearer ${SECRET}`, "… with the secret, resolved at launch");
    ok(!JSON.stringify(seen.argv).includes(SECRET), "… and none on its command line");
    ok(!fs.existsSync(seen.mcpFile.path), "the file is deleted when the run ends");
    same(fs.readdirSync(mcpSecretsDir(swarmDir)), [], "nothing is left behind");
    await new Promise((r) => setTimeout(r, 300)); // runs.json is written after a short delay
    const persisted = fs.readFileSync(path.join(swarmDir, "runs.json"), "utf8");
    ok(persisted.includes(run.id), "the run is recorded");
    for (const [what, text] of [["run record", JSON.stringify(run)], ["runs.json", persisted], ["run log", fs.readFileSync(run.logFile, "utf8")]] as const) {
      ok(!text.includes(SECRET) && !text.includes(ENV_SECRET) && !text.includes("run/mcp"), `no secret in the ${what}`);
    }
    for (const f of fs.readdirSync(swarmDir).filter((x) => x.endsWith(".json"))) {
      ok(!fs.readFileSync(path.join(swarmDir, f), "utf8").includes(SECRET), `the secret is not in .swarm/${f}`);
    }

    // What the API returns.
    const listed = listConnectors(d);
    const tracker = (listed.body.connectors as any[]).find((c) => c.id === "tracker");
    same(tracker.mcp.headers.Authorization, "Bearer ${secret:tracker-token}", "GET connectors returns the reference");
    same(tracker.needs, { secrets: [{ name: "tracker-token", set: true, available: true }], env: [{ name: "CONNECTORS_TEST_WORKSPACE_KEY", set: true }] }, "… and whether what it needs is there");
    same(listSecrets(d).body, { secrets: { "tracker-token": { source: "file", available: true, usedBy: ["tracker"] } } }, "GET secrets returns status only");
    const pub = publicConfig(loadConfig({ root }), { root });
    for (const [what, value] of [["GET connectors", listed], ["GET secrets", listSecrets(d)], ["the public config", pub]] as const) {
      ok(!JSON.stringify(value).includes(SECRET) && !JSON.stringify(value).includes(ENV_SECRET), `no secret value in ${what}`);
      ok(!JSON.stringify(value).includes("file:.swarm/secrets"), `no secret reference in ${what}`);
    }
    same(fs.statSync(path.join(swarmDir, "secrets", "tracker-token")).mode & 0o777, 0o600, "the stored value is private");
    same(fs.statSync(path.join(swarmDir, "secrets")).mode & 0o777, 0o700, "… in a private directory");
    same(readJson(configPaths(root).local).secrets, { "tracker-token": "file:.swarm/secrets/tracker-token" }, "the local file keeps a reference");
    ok(!fs.readFileSync(configPaths(root).profile, "utf8").includes("secrets/"), "the profile knows nothing of it");
    same(redact(`a ${SECRET} b ${SECRET}x ${ENV_SECRET}`, [ENV_SECRET, SECRET, ""]), "a [redacted] b [redacted]x [redacted]", "redact replaces every occurrence");

    // A secret that cannot be read: the run is recorded as failed, the harness is not started.
    delete process.env.CONNECTORS_TEST_WORKSPACE_KEY;
    const before = fs.readdirSync(stubOut).length;
    const failed = await launchAndWait(registry, { name: "issue-reader-2", agent: "issue-reader" });
    same(failed.run.status, "failed", "a run whose connector secret is missing fails");
    same(failed.run.endReason, "could not start: connector 'tracker': header X-Key needs the environment variable CONNECTORS_TEST_WORKSPACE_KEY, which is not set", "… with the reason");
    same([failed.seen, fs.readdirSync(stubOut).length], [null, before], "… and the harness is never started");
    same(fs.readdirSync(mcpSecretsDir(swarmDir)), [], "… and no file is left");
    same((listConnectors(d).body.connectors as any[])[0].needs.env, [{ name: "CONNECTORS_TEST_WORKSPACE_KEY", set: false }], "GET connectors shows what is missing");

    // A left-over secrets file of a run that is gone is swept on start.
    const stale = path.join(mcpSecretsDir(swarmDir), "stale.json");
    fs.writeFileSync(stale, "{}");
    fs.utimesSync(stale, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    new RunRegistry(swarmDir, repoDir, childEnv);
    ok(!fs.existsSync(stale), "stale per-run files are removed when the registry starts");

    // --- 6. handlers -----------------------------------------------------------
    same(setSecret(d, "bad name!", { value: "x" }).status, 400, "a secret name is checked");
    same(setSecret(d, "s", {}).status, 400, "value or ref is needed");
    same(setSecret(d, "s", { value: "a", ref: "env:A" }).status, 400, "… not both");
    const pasted = setSecret(d, "s", { ref: "ghp_pasted_into_the_wrong_field" });
    same(pasted.status, 400, "a ref that is not a reference is refused");
    ok(!JSON.stringify(pasted).includes("ghp_pasted"), "… without echoing it");
    same(setSecret(d, "from-env", { ref: "env:CONNECTORS_TEST_ABSENT" }).body, { ok: true, name: "from-env", source: "env", available: false }, "a reference can point at the environment");
    same(setSecret(d, "tracker-token", { value: "rotated-value-42\n" }).status, 200, "a secret can be replaced");
    same(fs.readFileSync(path.join(swarmDir, "secrets", "tracker-token"), "utf8"), "rotated-value-42\n", "… in place");
    same(deleteSecret(d, "nope").status, 404, "deleting an unknown secret is a 404");
    same(deleteSecret(d, "tracker-token").body, { ok: true, usedBy: ["tracker"] }, "deleting a secret says who used it");
    ok(!fs.existsSync(path.join(swarmDir, "secrets", "tracker-token")), "… and removes the stored value");
    same(Object.keys(listSecrets(d).body.secrets as object), ["from-env"], "… and its reference");
    same((listConnectors(d).body.connectors as any[])[0].needs.secrets, [{ name: "tracker-token", set: false, available: false }], "the connector now shows it as not set");

    same(createConnector(d, { id: "tracker", connector: http() }).status, 409, "an id is used once");
    same(createConnector(d, { id: "a__b", connector: http() }).status, 400, "an id is checked");
    same(createConnector(d, { id: "x", preset: "no-such" }).status, 400, "an unknown preset is refused");
    const invalid = createConnector(d, { id: "leaky", connector: http({}, { headers: { Authorization: "Bearer pasted-0123" } }) });
    same(invalid.status, 400, "an invalid connector is refused");
    ok((invalid.body.problems as string[]).some((p) => /^connectors\.leaky\.mcp\.headers\.Authorization: looks like a credential/.test(p)) && !JSON.stringify(invalid).includes("pasted-0123"), "… with the problems, without the value");
    same(Object.keys(loadConfig({ root }).connectors), ["tracker"], "… and nothing is saved");

    const fromPreset = createConnector(d, { id: "jira", preset: "linear" });
    same(fromPreset.status, 201, "a connector is created from a preset");
    same([(fromPreset.body.connector as any).preset, (fromPreset.body.connector as any).enabled, (fromPreset.body.connector as any).toolsConfirmed], ["linear", false, false], "… as an unconfirmed template, off");
    const tuned = createConnector(d, { id: "gh", preset: "github", connector: { mcp: { url: "https://github-mcp.example.test/mcp" } } });
    same([(tuned.body.connector as any).mcp.url, (tuned.body.connector as any).mcp.headers, (tuned.body.connector as any).kind], ["https://github-mcp.example.test/mcp", { Authorization: "Bearer ${secret:github}", "X-MCP-Toolsets": "context,repos,issues,pull_requests,actions" }, "codehost"], "fields sent with a preset override it");

    const stored = loadConfig({ root }).connectors.tracker;
    const upd = updateConnector(d, "tracker", { connector: { ...stored, enabled: false, capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.list": ["list_issues"] }, junk: 1 } });
    same(upd.status, 200, "a connector is replaced");
    same(readJson(configPaths(root).profile).connectors.tracker, { ...stored, enabled: false, capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.list": ["list_issues"] } }, "… in the profile, known fields only");
    same(updateConnector(d, "nope", { connector: stored }).status, 404, "updating an unknown connector is a 404");
    same(updateConnector(d, "tracker", { connector: { ...stored, kind: "nonsense" } }).status, 400, "an invalid update is refused");
    same(loadConfig({ root }).connectors.tracker.kind, "tracker", "… and changes nothing");
    same((listConnectors(d).body.connected as any)["tracker.issue.get"], undefined, "a disabled connector is not connected");
    same(mcpArg(launchPolicy(swarmDir, repoDir, { name: "x", agent: "issue-reader" }).args), '{"mcpServers":{}}', "… and is not given to runs");

    // A connector overridden in the local file is replaced as a whole.
    fs.writeFileSync(configPaths(root).local, JSON.stringify({ ...readJson(configPaths(root).local), connectors: { jira: { enabled: true } } }));
    same(loadConfig({ root }).connectors.jira.enabled, true, "the local file can override a connector");
    same(updateConnector(d, "jira", { connector: { ...loadConfig({ root }).connectors.jira, enabled: false } }).status, 200, "an update through the API …");
    same([loadConfig({ root }).connectors.jira.enabled, readJson(configPaths(root).local).connectors.jira], [false, undefined], "… wins, and drops the local override");

    same(deleteConnector(d, "jira").status, 200, "a connector is deleted");
    same(deleteConnector(d, "jira").status, 404, "… once");
    same(Object.keys(loadConfig({ root }).connectors), ["tracker", "gh"], "the others stay");
    same((listConnectors(d).body.kinds as string[]).length, 8, "the kinds are listed");
    ok("tracker.issue.get" in (listConnectors(d).body.capabilities as object), "the vocabulary is listed");
  }

  // --- 7. Agent Settings ---------------------------------------------------------
  {
    const connectors: Record<string, ConnectorConfig> = {
      "gateway": connectorFromPreset(gatewayPreset),
      browser: connectorFromPreset(readConnectorPreset("browser")),
    };
    same(
      groupTools(
        ["Bash", "mcp__gateway__linear_get_issue", "mcp__gateway__github_search_code", "mcp__gateway__linear_save_issue", "mcp__gateway__not_mapped", "mcp__browser__click", "mcp__other__thing", "Read"],
        connectors,
      ),
      [
        { group: "Built-in", tools: ["Bash", "Read"] },
        { group: "gateway · tracker", tools: ["linear_get_issue", "linear_save_issue"] },
        { group: "gateway · codehost", tools: ["github_search_code"] },
        { group: "gateway · other", tools: ["not_mapped"] },
        { group: "browser", tools: ["click"] },
        { group: "other (not a connector)", tools: ["thing"] },
      ],
      "tools are grouped by connector (a gateway by capability area)",
    );
    same(groupTools(["mcp__gateway__linear_get_issue"]), [{ group: "gateway (not a connector)", tools: ["linear_get_issue"] }], "with no connectors nothing is special-cased");
    same(
      groupTools(["mcp__toString__x", "mcp__constructor__y", "mcp____proto____z"], connectors),
      [{ group: "toString (not a connector)", tools: ["x"] }, { group: "constructor (not a connector)", tools: ["y"] }, { group: "__proto (not a connector)", tools: ["__z"] }],
      "a server named like an Object method is just not a connector",
    );
    ok(!/mcp__[a-z]/.test(fs.readFileSync(path.join(REPO, "ui/server/harness/claude-code.ts"), "utf8").replace(/mcp__\$\{/g, "")), "the Claude adapter names no MCP server of its own");
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  // Tools a server exposes under two prefixes: used under one name = used under the other (connectors.<id>.toolAliases).
{
  const connectors: any = { gw: { kind: "generic", provider: "x", enabled: true, mcp: { transport: "http", url: "https://mcp.example/mcp" }, capabilities: {}, toolAliases: { "db_": "db2_" } } };
  assert.deepStrictEqual(toolAliasesOf("mcp__gw__db_list", connectors), ["mcp__gw__db2_list"], "a tool's other name, from the connector's aliases");
  assert.deepStrictEqual(toolAliasesOf("mcp__gw__db2_list", connectors), ["mcp__gw__db_list"], "…in both directions");
  assert.deepStrictEqual([toolAliasesOf("mcp__gw__other_list", connectors), toolAliasesOf("mcp__else__db_list", connectors), toolAliasesOf("Bash", connectors)], [[], [], []], "no alias for other tools, other servers or built-in tools");
}

console.log(`connectors: ok — ${checks} checks`);
  // RunRegistry keeps an unref'd timer; nothing else is pending.
}

main().catch((err) => {
  console.error(err);
  console.error(`(sandbox kept at ${tmp})`);
  process.exit(1);
});
