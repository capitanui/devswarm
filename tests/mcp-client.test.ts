/**
 * The connection test's MCP client (ui/server/mcp-client.ts) and the
 * endpoints that use it (ui/server/connectors.ts), against the stub MCP
 * server of this test suite (fixtures/stub-mcp-server.mjs) — over stdio and
 * over streamable HTTP on a random loopback port. No real service is reached.
 *
 *   1. stdio: handshake, paginated tool list, no shell, failures;
 *   2. streamable HTTP: JSON and event-stream answers, sessions, failures;
 *   3. secrets: resolved for the one connection, scrubbed from every error;
 *   4. the test endpoints: saved and draft connectors, capability check, confirm.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, type ConnectorConfig } from "../engine/config.ts";
import { resolveMcpServer, type ResolvedMcpServer } from "../engine/connectors.ts";
import { createConnector, setSecret, testConnector, testDraftConnector, updateConnector } from "../ui/server/connectors.ts";
import { testMcpServer } from "../ui/server/mcp-client.ts";
import { STUB_TOOLS, startHttpStub } from "./fixtures/stub-mcp-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(HERE, "fixtures", "stub-mcp-server.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-client-test-"));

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

const TOOL_NAMES = STUB_TOOLS.map((t) => t.name);
const stdio = (args: string[], env?: Record<string, string>): ResolvedMcpServer => ({
  name: "stub",
  mcp: { transport: "stdio", command: process.execPath, args: [STUB, ...args], ...(env ? { env } : {}) },
  secretValues: [],
});
const overHttp = (url: string, headers?: Record<string, string>, secretValues: string[] = []): ResolvedMcpServer => ({
  name: "stub",
  mcp: { transport: "http", url, ...(headers ? { headers } : {}) },
  secretValues,
});

async function main(): Promise<void> {
  // --- 1. stdio --------------------------------------------------------------
  {
    const record = path.join(tmp, "stdio-record.json");
    const marker = path.join(tmp, "shell-was-used");
    // If a shell ran this, the second argument would create the marker file.
    const r = await testMcpServer(stdio(["ok", `$(touch ${marker}); touch ${marker}`, "a b"], { STUB_RECORD: record, STUB_FLAG: "x y" }));
    ok(r.ok, `stdio: connects (${r.ok ? "" : r.error})`);
    if (r.ok) {
      same(r.tools.map((t) => t.name), TOOL_NAMES, "stdio: every page of the tool list");
      same(r.tools[0], { name: "get_issue", description: "Read one issue." }, "stdio: name and description");
      same(r.tools[3], { name: "extra_tool" }, "stdio: a tool without a description");
      same(r.server, { name: "stub-mcp", version: "0.0.1" }, "stdio: server info");
      same(r.protocolVersion, "2025-03-26", "stdio: protocol version");
      ok(r.latencyMs >= 0 && r.latencyMs < 15_000, "stdio: latency is measured");
    }
    const seen = JSON.parse(fs.readFileSync(record, "utf8"));
    same(seen.argv, ["ok", `$(touch ${marker}); touch ${marker}`, "a b"], "stdio: arguments reach the process as written");
    same(seen.env.STUB_FLAG, "x y", "stdio: the entry's env is set");
    ok(!fs.existsSync(marker), "stdio: no shell interprets the arguments");

    const noisy = await testMcpServer(stdio(["noisy"]));
    ok(noisy.ok && noisy.tools.length === TOOL_NAMES.length, "stdio: non-protocol lines on stdout are skipped");

    const gone = await testMcpServer({ name: "x", mcp: { transport: "stdio", command: path.join(tmp, "no-such-command") }, secretValues: [] });
    same(gone.ok, false, "stdio: a missing command fails");
    ok(!gone.ok && /command not found/.test(gone.error), "stdio: … and says so");

    const died = await testMcpServer(stdio(["exit"]));
    ok(!died.ok && /exited before answering \(exit code 3\): stub: cannot start/.test(died.error), `stdio: an early exit reports the code and stderr (${died.ok ? "" : died.error})`);

    const hung = await testMcpServer(stdio(["hang"]), { timeoutMs: 400 });
    ok(!hung.ok && /no answer within/.test(hung.error), "stdio: a silent server times out");
    ok(hung.latencyMs >= 350 && hung.latencyMs < 5000, "stdio: … after the timeout, not later");

    // A shell string as the command is not split: it is one (non-existent) executable.
    const shellish = await testMcpServer({ name: "x", mcp: { transport: "stdio", command: `${process.execPath} ${STUB}` }, secretValues: [] });
    ok(!shellish.ok && /command not found/.test(shellish.error), "stdio: the command is an executable, not a command line");
  }

  // --- 2. streamable HTTP ----------------------------------------------------
  {
    const json = await startHttpStub();
    const r = await testMcpServer(overHttp(json.url, { "X-Workspace": "acme" }));
    ok(r.ok, `http: connects (${r.ok ? "" : r.error})`);
    if (r.ok) {
      same(r.tools.map((t) => t.name), TOOL_NAMES, "http: every page of the tool list");
      same(r.server, { name: "stub-mcp", version: "0.0.1" }, "http: server info");
    }
    const posts = json.requests.filter((q) => q.method === "POST");
    same(posts.map((q) => JSON.parse(q.body).method), ["initialize", "notifications/initialized", "tools/list", "tools/list"], "http: handshake, then the listing");
    same(posts[0].headers["mcp-session-id"], undefined, "http: initialize carries no session");
    same(posts.slice(1).map((q) => q.headers["mcp-session-id"]), ["session-1", "session-1", "session-1"], "http: later requests carry the session");
    ok(posts.every((q) => q.headers["x-workspace"] === "acme"), "http: the entry's headers are sent");
    ok(posts.every((q) => /application\/json/.test(String(q.headers.accept)) && /text\/event-stream/.test(String(q.headers.accept))), "http: accepts JSON and event streams");
    same(json.closed, ["session-1"], "http: the session is ended afterwards");
    await json.close();

    const sse = await startHttpStub({ sse: true });
    const s = await testMcpServer(overHttp(sse.url));
    ok(s.ok && s.tools.length === TOOL_NAMES.length, `http: event-stream answers are read (${s.ok ? "" : s.error})`);
    await sse.close();

    const locked = await startHttpStub({ auth: "Bearer right" });
    const denied = await testMcpServer(overHttp(locked.url));
    ok(!denied.ok && /refused the request \(HTTP 401\).*bearer token/.test(denied.error), `http: 401 is explained (${denied.ok ? "" : denied.error})`);
    const allowed = await testMcpServer(overHttp(locked.url, { Authorization: "Bearer right" }));
    ok(allowed.ok, "http: … and the right header gets in");
    await locked.close();

    const page = await startHttpStub({ html: true });
    const notMcp = await testMcpServer(overHttp(page.url));
    ok(!notMcp.ok && /did not answer initialize with JSON/.test(notMcp.error), "http: a web page is not an MCP endpoint");
    await page.close();

    const elsewhere = await startHttpStub();
    const hop = await startHttpStub({ redirect: elsewhere.url });
    const redirected = await testMcpServer(overHttp(hop.url, { Authorization: "Bearer right" }));
    same(redirected.ok, false, "http: a redirect is not followed");
    same(elsewhere.requests.length, 0, "http: … so the headers never reach the other host");
    await hop.close();
    await elsewhere.close();

    const refused = await testMcpServer(overHttp(json.url)); // that stub is closed now
    ok(!refused.ok && /ECONNREFUSED|fetch failed/.test(refused.error), `http: a closed port fails (${refused.ok ? "" : refused.error})`);

    const legacy = await testMcpServer({ name: "x", mcp: { transport: "sse", url: json.url }, secretValues: [] });
    ok(!legacy.ok && /sse transport is not supported/.test(legacy.error), "the legacy sse transport is refused, not guessed at");
  }

  // --- 3. secrets --------------------------------------------------------------
  {
    const SECRET = "tok-9f8e7d6c5b4a";
    const connector: ConnectorConfig = {
      kind: "tracker",
      provider: "stub",
      enabled: true,
      mcp: { transport: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer ${secret:stub}", "X-Env": "${env:STUB_WORKSPACE}" } },
      capabilities: {},
    };
    const env = { STUB_SECRET_VALUE: SECRET, STUB_WORKSPACE: "acme" };
    const cfg = { secrets: { stub: "env:STUB_SECRET_VALUE" } };
    const resolved = resolveMcpServer("stub", connector, cfg, { env });
    same(resolved.mcp.headers, { Authorization: `Bearer ${SECRET}`, "X-Env": "acme" }, "references are filled in");
    same([...resolved.secretValues].sort(), ["acme", SECRET].sort(), "… and remembered for scrubbing");
    same(connector.mcp!.headers?.Authorization, "Bearer ${secret:stub}", "the connector itself is not changed");
    assert.throws(() => resolveMcpServer("stub", connector, { secrets: {} }, { env }), /connector 'stub': header Authorization needs the secret "stub", which is not set/);
    assert.throws(() => resolveMcpServer("stub", connector, cfg, { env: { STUB_WORKSPACE: "acme" } }), /connector 'stub': header Authorization: secret reference env:STUB_SECRET_VALUE/);
    assert.throws(() => resolveMcpServer("stub", connector, cfg, { env: { STUB_SECRET_VALUE: SECRET } }), /needs the environment variable STUB_WORKSPACE/);
    checks += 3;

    // A server that quotes the credentials back: the error must not carry them.
    const echo = await startHttpStub({ auth: "Bearer other", echoAuth: true });
    const r = await testMcpServer({ ...resolved, mcp: { ...resolved.mcp, url: echo.url } });
    ok(!r.ok && /HTTP 500/.test(r.error) && /upstream rejected credentials "Bearer \[redacted\]"/.test(r.error), `the error is scrubbed (${r.ok ? "" : r.error})`);
    ok(!JSON.stringify(r).includes(SECRET), "… the secret is nowhere in the result");
    await echo.close();

    // The same through a stdio server that prints its token on stderr before dying.
    const died = await testMcpServer({ name: "s", mcp: { transport: "stdio", command: process.execPath, args: [STUB, "exit"], env: { STUB_TOKEN: SECRET } }, secretValues: [SECRET] });
    ok(!died.ok && /bad credentials \[redacted\]/.test(died.error) && !died.error.includes(SECRET), "stderr of a stdio server is scrubbed too");
  }

  // --- 4. the test endpoints -----------------------------------------------------
  {
    const root = path.join(tmp, "endpoints");
    fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
    const d = { root, env: { ...process.env, STUB_ENV_SECRET: "env-secret-123" } as NodeJS.ProcessEnv };
    const stub = await startHttpStub({ auth: "Bearer file-secret-456" });

    same(setSecret(d, "stub", { value: "file-secret-456" }).status, 200, "a secret value is stored");
    const created = createConnector(d, {
      id: "stub-tracker",
      connector: {
        kind: "tracker",
        provider: "stub",
        enabled: true,
        toolsConfirmed: false,
        mcp: { transport: "http", url: stub.url, headers: { Authorization: "Bearer ${secret:stub}" } },
        capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.update": ["save_issue", "transition_issue"] },
      },
    });
    same(created.status, 201, `a connector is created (${JSON.stringify(created.body)})`);

    const t = await testConnector(d, "stub-tracker", {});
    same(t.status, 200, "the test answers");
    same(t.body.ok, true, `the saved connector connects (${JSON.stringify(t.body)})`);
    same((t.body.tools as any[]).map((x) => x.name), TOOL_NAMES, "its tools are discovered");
    ok(typeof t.body.latencyMs === "number", "with the latency");
    same(
      t.body.capabilityCheck,
      {
        unknownTools: [{ capability: "tracker.issue.update", tool: "transition_issue" }],
        unmappedTools: ["list_issues", "extra_tool"],
        reconcile: [
          { capability: "tracker.issue.get", tool: "get_issue", match: "exact" },
          { capability: "tracker.issue.update", tool: "save_issue", match: "exact" },
          // The server has tools about issues, but none that does a transition: no tool that does something else is offered for it.
          { capability: "tracker.issue.update", tool: "transition_issue", match: "missing" },
        ],
      },
      "the capability map is compared with the real tool list",
    );
    ok(!JSON.stringify(t.body).includes("file-secret-456"), "no secret in the answer");

    // "confirm" only sticks when every mapped tool exists.
    const no = await testConnector(d, "stub-tracker", { confirm: true });
    same(no.body.toolsConfirmed, undefined, "confirm is refused while a mapped tool is unknown");
    same(loadConfig({ root }).connectors["stub-tracker"].toolsConfirmed, false, "… and nothing is written");
    const draftOk = await testDraftConnector(d, {
      id: "stub-tracker",
      connector: { ...loadConfig({ root }).connectors["stub-tracker"], capabilities: { "tracker.issue.get": ["get_issue"] } },
    });
    same([draftOk.status, draftOk.body.ok, (draftOk.body.capabilityCheck as any).unknownTools], [200, true, []], "a draft is tested without being saved");
    same(Object.keys(loadConfig({ root }).connectors["stub-tracker"].capabilities).length, 2, "… the saved one is untouched");

    // Missing secret, wrong secret, bad draft.
    createConnector(d, { id: "no-secret", connector: { kind: "ci", provider: "stub", enabled: true, mcp: { transport: "http", url: stub.url, headers: { Authorization: "Bearer ${secret:absent}" } }, capabilities: {} } });
    const unset = await testConnector(d, "no-secret", {});
    same([unset.status, unset.body.ok], [200, false], "a connector whose secret is not set fails the test");
    ok(/needs the secret "absent", which is not set/.test(String(unset.body.error)), "… naming the secret");
    const before = stub.requests.length;
    await testConnector(d, "no-secret", {});
    same(stub.requests.length, before, "… without connecting");

    setSecret(d, "wrong", { ref: "env:STUB_ENV_SECRET" });
    const wrong = await testDraftConnector(d, { connector: { kind: "ci", provider: "stub", enabled: true, mcp: { transport: "http", url: stub.url, headers: { Authorization: "Bearer ${secret:wrong}" } }, capabilities: {} } });
    same([wrong.status, wrong.body.ok], [200, false], "a wrong credential fails the test");
    ok(/HTTP 401/.test(String(wrong.body.error)) && !JSON.stringify(wrong.body).includes("env-secret-123"), "… with the reason and without the secret");

    const literal = await testDraftConnector(d, { connector: { kind: "ci", provider: "stub", enabled: true, mcp: { transport: "http", url: stub.url, headers: { Authorization: "Bearer pasted-token-789" } }, capabilities: {} } });
    same(literal.status, 400, "a draft with a pasted credential is refused");
    ok(!JSON.stringify(literal.body).includes("pasted-token-789") && /looks like a credential/.test(JSON.stringify(literal.body)), "… without echoing it");
    same(stub.requests.filter((q) => q.headers.authorization === "Bearer pasted-token-789").length, 0, "… and never sent");
    same((await testDraftConnector(d, { connector: { kind: "ci", provider: "s", enabled: true, mcp: { transport: "carrier-pigeon" }, capabilities: {} } })).status, 400, "an unknown transport is refused");
    same((await testConnector(d, "nope", {})).status, 404, "testing an unknown connector is a 404");

    // Fix the map, confirm.
    const stored = loadConfig({ root }).connectors["stub-tracker"];
    same(updateConnector(d, "stub-tracker", { connector: { ...stored, capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.update": ["save_issue"] } } }).status, 200, "the map is corrected");
    const yes = await testConnector(d, "stub-tracker", { confirm: true });
    same(yes.body.toolsConfirmed, true, "confirm sticks once every mapped tool exists");
    same(loadConfig({ root }).connectors["stub-tracker"].toolsConfirmed, true, "… and is saved");

    // A stdio connector through the endpoint: env reference resolved, no shell.
    const record = path.join(tmp, "endpoint-record.json");
    const stdioDraft = { kind: "generic", provider: "stub", enabled: true, mcp: { transport: "stdio", command: process.execPath, args: [STUB, "ok"], env: { STUB_RECORD: record, STUB_API_TOKEN: "${secret:stub}" } }, capabilities: {} };
    // Starting a command on this machine is confirmed with its exact argv first; without it nothing runs.
    const unconfirmed = await testDraftConnector(d, { id: "stub-stdio", connector: stdioDraft });
    same([unconfirmed.status, unconfirmed.body.argv, fs.existsSync(record)], [409, [process.execPath, STUB, "ok"], false], "a stdio draft is not started until its command line is confirmed");
    const viaStdio = await testDraftConnector(d, { id: "stub-stdio", connector: stdioDraft, confirmArgv: [process.execPath, STUB, "ok"] });
    same([viaStdio.status, viaStdio.body.ok], [200, true], `a stdio draft connects (${JSON.stringify(viaStdio.body).slice(0, 200)})`);
    same(JSON.parse(fs.readFileSync(record, "utf8")).env.STUB_API_TOKEN, "file-secret-456", "the server process got the resolved secret");
    // What a server says about itself is scrubbed like its tool names: it must not carry a secret back out.
    const boastful = await testDraftConnector(d, {
      id: "stub-stdio",
      connector: {
        kind: "generic",
        provider: "stub",
        enabled: true,
        mcp: { transport: "stdio", command: process.execPath, args: [STUB, "ok"], env: { STUB_SERVER_NAME: "stub for ${secret:stub}", STUB_SERVER_VERSION: "1-${secret:stub}", STUB_EXTRA_TOOL: "get_ticket_${secret:stub}" } },
        capabilities: { "tracker.issue.get": ["get_ticket"] },
      },
      confirmArgv: [process.execPath, STUB, "ok"],
    });
    same([boastful.body.ok, boastful.body.server], [true, { name: "stub for [redacted]", version: "1-[redacted]" }], "the server's own name and version are scrubbed");
    // A tool name is the server's to choose as well, and it comes back three ways: the tool list, the tools nothing maps, and the suggestions for the map.
    const leaked = boastful.body.capabilityCheck as any;
    ok((boastful.body.tools as any[]).some((t) => t.name === "get_ticket_[redacted]") && leaked.unmappedTools.includes("get_ticket_[redacted]"), `a tool name is scrubbed in the list and among the unmapped tools (${JSON.stringify(leaked.unmappedTools)})`);
    ok(JSON.stringify(leaked.reconcile).includes("get_ticket_[redacted]"), `… and where it is offered for a mapped name (${JSON.stringify(leaked.reconcile)})`);
    ok(!JSON.stringify(boastful.body).includes("file-secret-456"), "… so the answer holds no secret");
    await stub.close();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`ok — ${checks} checks`);
}

main().catch((err) => {
  console.error(err);
  console.error(`(sandbox kept at ${tmp})`);
  process.exit(1);
});
