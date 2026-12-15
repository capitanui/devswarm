/**
 * The Slack bot, configured from the control panel — against a local fake of
 * Slack (tests/fake-slack.ts: the Web API over HTTP, Socket Mode over
 * WebSocket). Nothing here reaches a network.
 *
 *   1. the config block: tokens are `${secret:NAME}` references, never values;
 *   2. where a setting comes from: the environment wins, then the settings,
 *      then a legacy slack/.env;
 *   3. the Test button's route: the bot, the workspace and the user — or
 *      Slack's exact error with what it means (invalid_auth, missing_scope,
 *      not_allowed_token_type, users_not_found, connections:write missing);
 *   4. saving: the tokens go to the secret store, the block to the config;
 *      importing a legacy file; removing; the list the start script follows;
 *   5. the bot's heartbeat and the status the page shows;
 *   6. the bot itself, as a process: it waits for its settings, starts from
 *      the secrets the control panel stored, takes an event, signs in again
 *      when a token changes, says why when Slack refuses it, stops when the
 *      module is switched off; the environment wins; a legacy file works;
 *   7. the tokens appear in no API answer, no log of the server or the bot,
 *      not in the audit log, not in a trace, and in no file but the secret
 *      store.
 *
 * The server of the test listens on a free loopback port the system picks.
 * Run: npm test (or npx tsx tests/slack.test.ts).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { configPaths, loadConfig, validateConfig, DEFAULT_CONFIG, type SwarmConfig } from "../engine/config.ts";
import { moduleProcessLines, moduleProcessStates, moduleProcessesFile, writeModuleProcesses } from "../engine/module-processes.ts";
import { moduleIsStandalone } from "../engine/modules.ts";
import { restartNeeded } from "../engine/settings.ts";
import { explainSlackError } from "../slack/probe.ts";
import { LEGACY_FILE_ENV, SLACK_API_BASE, TEST_API_BASE_ENV, redact, resolveSlackSettings, slackApiBase } from "../slack/settings.ts";
import { registerAudit, readAudit } from "../ui/server/audit.ts";
import { registerConnectors } from "../ui/server/connectors.ts";
import { HEARTBEAT_STALE_MS, SlackStatus, registerSlack, statusView } from "../ui/server/slack.ts";
import { TraceStore } from "../ui/server/trace-store.ts";
import { dataDir } from "./data-dir.ts";
import { startFakeSlack } from "./fake-slack.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slack-test-"));
const root = path.join(tmp, "data");
fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// The tokens of the test. Made up; the fake Slack is the only thing that knows them.
const BOT = "xoxb-1111-2222-testBotTokenAAAA";
const APP = "xapp-1-A0000TEST-3333-testAppTokenBBBB";
const BOT_ENV = "xoxb-4444-5555-testBotTokenFromEnvCCCC";
const BOT_NEW = "xoxb-6666-7777-testBotTokenRegeneratedDDDD";
const BOT_REVOKED = "xoxb-8888-9999-testBotTokenRevokedEEEE";
const BOT_NO_USERS = "xoxb-1212-3434-testBotTokenNoUsersReadFFFF";
const APP_NO_SCOPE = "xapp-1-A0000TEST-5656-testAppTokenNoScopeGGGG";
const ALL_TOKENS = [BOT, APP, BOT_ENV, BOT_NEW, BOT_REVOKED, BOT_NO_USERS, APP_NO_SCOPE];
const ME = "U0000TEST";
const ME_EMAIL = "me@example.test";

/** Everything that left a process, to be searched for a token at the end. */
const emitted: Array<{ where: string; text: string }> = [];
function noTokenIn(where: string, text: string): void {
  for (const t of ALL_TOKENS) if (text.includes(t)) throw new Error(`a token appears in ${where}`);
}

async function main(): Promise<void> {
  // -------------------------------------------------------------------------
  // 1. The config block
  // -------------------------------------------------------------------------
  {
    ok(!("slack" in DEFAULT_CONFIG), "a fresh install has no slack block");
    const withBlock = (slack: unknown, secrets: Record<string, string> = {}): string[] => validateConfig({ ...structuredClone(DEFAULT_CONFIG), slack, secrets }).problems;
    same(withBlock({ user: { id: ME }, botToken: "${secret:slack-bot}", appToken: "${secret:slack-app}" }, { "slack-bot": "file:.swarm/secrets/slack-bot", "slack-app": "file:.swarm/secrets/slack-app" }), [], "the block holds the user and two references to the secret store");
    same(withBlock({ user: { email: ME_EMAIL } }), [], "… the user may be an email");
    const literal = withBlock({ botToken: BOT });
    ok(literal.length > 0 && literal.every((p) => p.startsWith("slack.botToken:")) && literal.some((p) => /never the secret itself/.test(p)), "a token written into the block is refused");
    noTokenIn("the validation problems", literal.join("\n"));
    ok(withBlock({ appToken: "env:SLACK_APP_TOKEN" }).some((p) => /^slack\.appToken: must be "\$\{secret:NAME\}"/.test(p)), "… only ${secret:NAME} is accepted there");
    ok(withBlock({ user: { id: "nobody" } }).some((p) => /^slack\.user\.id: expected a member id/.test(p)), "a member id has to look like one");

    same(slackApiBase({}), SLACK_API_BASE, "the Slack API is https://slack.com/api");
    same(SLACK_API_BASE, "https://slack.com/api", "… exactly");
    same(slackApiBase({ [TEST_API_BASE_ENV]: "http://127.0.0.1:4010/api/" }), "http://127.0.0.1:4010/api", "a test may point it at a local fake");
    for (const bad of ["https://slack.example.test/api", "http://10.0.0.5:80/api", "http://127.0.0.1.example.test:80/api"]) {
      assert.throws(() => slackApiBase({ [TEST_API_BASE_ENV]: bad }), /only takes a loopback address/, "the override takes a loopback address only");
      checks++;
    }
    same(redact(`a ${BOT} b ${APP} c`), "a xox?-[redacted] b xapp-[redacted] c", "anything token-shaped is taken out of a text");

    same(moduleIsStandalone("slack"), true, "the Slack module is only a process of its own");
    const on: SwarmConfig = { ...structuredClone(DEFAULT_CONFIG), modules: { ...DEFAULT_CONFIG.modules, slack: { enabled: true }, reviewRequests: { enabled: true } } };
    same(restartNeeded(on, { modules: {}, host: on.server.host, port: on.server.port }), ["modules.reviewRequests"], "… so switching it on needs no restart of the server (another module does)");
  }

  // -------------------------------------------------------------------------
  // What a Slack error means
  // -------------------------------------------------------------------------
  {
    const says = (code: string, step: "botToken" | "appToken" | "user", re: RegExp, needed?: string) => ok(re.test(explainSlackError(code, step, needed) ?? ""), `${code} at ${step} is explained`);
    says("invalid_auth", "botToken", /does not recognise this bot token.*Bot User OAuth Token/);
    says("invalid_auth", "appToken", /does not recognise this app-level token.*App-Level Tokens/);
    says("not_allowed_token_type", "appToken", /needs an app-level token \(xapp-…\).*swapped/);
    says("not_allowed_token_type", "botToken", /needs a bot token \(xoxb-…\).*swapped/);
    says("missing_scope", "appToken", /lacks the connections:write scope.*Generate a new token/);
    says("missing_scope", "user", /lacks a scope this call needs \(users:read\.email\).*reinstall/, "users:read.email");
    says("missing_scope", "user", /users:read, and users:read\.email/);
    says("users_not_found", "user", /No member of this workspace has that email/);
    says("user_not_found", "user", /No member of this workspace has that member id/);
    says("token_revoked", "botToken", /no longer valid/);
    same(explainSlackError("something_new", "botToken"), undefined, "a code nobody explained is shown as it is, without a guess");
  }

  // -------------------------------------------------------------------------
  // The fake Slack, and a server with the Slack routes
  // -------------------------------------------------------------------------
  const fake = await startFakeSlack({
    botTokens: [BOT, BOT_ENV, BOT_NO_USERS],
    appTokens: [APP],
    appTokensWithoutScope: [APP_NO_SCOPE],
    botTokensWithoutUsersRead: [BOT_NO_USERS],
    users: { [ME]: { email: ME_EMAIL, name: "Test Person" } },
  });
  const legacyFile = path.join(tmp, "legacy", ".env");
  /** The environment the server reads the Slack settings in (not this process's own). */
  const serverEnv: Record<string, string | undefined> = { [TEST_API_BASE_ENV]: fake.apiBase, [LEGACY_FILE_ENV]: legacyFile };
  let clockOffset = 0;
  const status = new SlackStatus();
  const serverLog: string[] = [];
  const requireServer = createRequire(path.join(REPO, "ui", "server", "package.json"));
  const Fastify = requireServer("fastify") as (opts: unknown) => any;
  const app = Fastify({ logger: { level: "info", stream: { write: (line: string) => void serverLog.push(line) } } });
  registerAudit(app, { root });
  const publish = async () => writeModuleProcesses(root, await moduleProcessStates({ root, appDir: REPO, env: serverEnv, config: loadConfig({ root }) }));
  let supervised = false;
  const slackDeps = {
    root,
    appDir: REPO,
    env: serverEnv,
    status,
    get supervised() {
      return supervised;
    },
    onChanged: publish,
    legacyFile,
    now: () => Date.now() + clockOffset,
    log: (msg: string) => app.log.info(`[slack] ${msg}`),
  };
  await registerSlack(app, slackDeps);
  await registerConnectors(app, { root, env: serverEnv, log: (msg: string) => app.log.info(`[connectors] ${msg}`) });
  // What the bot asks the server for besides its own routes: an empty swarm.
  app.get("/api/features", async () => []);
  app.get("/api/modules", async () => ({ modules: [] }));
  app.get("/api/runs", async () => ({ running: [], recent: [] }));
  app.get("/api/runs/usage", async () => ({ total: { runs: 0, costUsd: 0 } }));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  const call = async (method: string, url: string, body?: unknown): Promise<{ status: number; body: any; text: string }> => {
    const res = await fetch(`${base}${url}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    emitted.push({ where: `the answer of ${method} ${url}`, text });
    return { status: res.status, body: text ? JSON.parse(text) : {}, text };
  };
  const view = async () => (await call("GET", "/api/slack")).body;
  const list = () => fs.readFileSync(moduleProcessesFile(root), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  const bots: ChildProcess[] = [];

  try {
    // -----------------------------------------------------------------------
    // 2 + 3. Nothing set yet; the Test button with what is typed
    // -----------------------------------------------------------------------
    {
      const v = await view();
      same([v.module.enabled, v.botToken, v.appToken.source, v.user.source, v.complete], [false, { stored: false, source: "none", env: "SLACK_BOT_TOKEN", setByEnvironment: false }, "none", "none", false], "nothing is set on a fresh install, and the module is off");
      same(v.missing, ["the bot token (xoxb-…)", "the app-level token (xapp-…)", "the Slack user who may use the bot (member id or email)"], "… and the page says what is missing");
      const manifest = JSON.parse(v.manifest);
      same([manifest.settings.socket_mode_enabled, manifest.features.slash_commands[0].command, v.manifest, v.testApiBase], [true, "/swarm", fs.readFileSync(path.join(REPO, "slack", "manifest.json"), "utf8").trim(), TEST_API_BASE_ENV], "the app manifest is served as JSON text, for the Copy button (and the page says the API address is a test's)");
      same([v.status.state, v.status.running, v.legacyFile.exists, v.legacyFile.importable], ["off", false, false, false], "no bot, no legacy file");

      const t = await call("POST", "/api/slack/test", { botToken: BOT, appToken: APP, user: ME });
      same([t.status, t.body.ok, t.body.bot, t.body.workspace.name, t.body.user, t.body.used], [200, true, { name: "swarm-bot", id: "U0000BOT0" }, "Test Workspace", { id: ME, name: "Test Person" }, { botToken: "typed", appToken: "typed", user: "typed" }], "Test signs in with tokens that are typed and not saved: the bot, the workspace, the user");
      same(t.body.checks.map((c: any) => [c.step, c.ok]), [["botToken", true], ["appToken", true], ["user", true]], "… three steps, all passed");
      same(fake.calls.map((c) => [c.method, c.token]), [["auth.test", BOT], ["apps.connections.open", APP], ["users.info", BOT]], "… three calls to Slack: auth.test, apps.connections.open, and the user");
      same([fake.connections(), (await view()).botToken.stored, fs.existsSync(path.join(root, ".swarm", "secrets"))], [0, false, false], "… no socket is opened, and nothing is stored");

      const byEmail = await call("POST", "/api/slack/test", { botToken: BOT, appToken: APP, user: ME_EMAIL });
      same([byEmail.body.ok, byEmail.body.user, /found by me@example\.test/.test(byEmail.body.checks[2].detail)], [true, { id: ME, name: "Test Person" }, true], "the user can be given by email: the member is looked up");

      const check = async (body: unknown, step: number) => (await call("POST", "/api/slack/test", body)).body.checks[step];
      const wrong = await call("POST", "/api/slack/test", { botToken: BOT_REVOKED, appToken: APP, user: ME });
      same([wrong.body.ok, wrong.body.checks[0].error, /does not recognise this bot token/.test(wrong.body.checks[0].explanation), wrong.body.checks[1].ok, wrong.body.checks[2].skipped], [false, "invalid_auth", true, true, true], "invalid_auth: Slack's code, what it means — and the user is not looked up with a token that does not work");
      const noScope = await check({ botToken: BOT, appToken: APP_NO_SCOPE, user: ME }, 1);
      same([noScope.ok, noScope.error, /connections:write/.test(noScope.explanation)], [false, "missing_scope", true], "an app-level token without connections:write: missing_scope, and which scope to add");
      const swapped = await call("POST", "/api/slack/test", { botToken: APP, appToken: BOT, user: ME });
      same(swapped.body.checks.slice(0, 2).map((c: any) => [c.error, /swapped/.test(c.explanation)]), [["not_allowed_token_type", true], ["not_allowed_token_type", true]], "swapped tokens: not_allowed_token_type on both, said without sending either to Slack");
      const usersRead = await check({ botToken: BOT_NO_USERS, appToken: APP, user: ME }, 2);
      same([usersRead.error, /\(users:read\)/.test(usersRead.explanation)], ["missing_scope", true], "a bot without users:read: missing_scope, with the scope Slack named");
      const stranger = await check({ botToken: BOT, appToken: APP, user: "nobody@example.test" }, 2);
      same([stranger.error, /No member of this workspace has that email/.test(stranger.explanation)], ["users_not_found", true], "an email nobody has: users_not_found");
      const unknown = await check({ botToken: BOT, appToken: APP, user: "U9999NONE" }, 2);
      same([unknown.error, /No member of this workspace has that member id/.test(unknown.explanation)], ["user_not_found", true], "a member id nobody has: user_not_found");
      const nothing = await call("POST", "/api/slack/test", {});
      same(nothing.body.checks.map((c: any) => c.detail), ["no bot token is set", "no app-level token is set", "no user is set: give a member id (U…) or the email of the Slack account"], "with nothing stored and nothing typed, Test says so");
    }

    // -----------------------------------------------------------------------
    // 6a. The bot is started before it has any settings: it waits
    // -----------------------------------------------------------------------
    const startBot = (extra: Record<string, string> = {}): { child: ChildProcess; output: () => string } => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...dataDir(root), SWARM_API: base, [TEST_API_BASE_ENV]: fake.apiBase, [LEGACY_FILE_ENV]: legacyFile, SWARM_SLACK_WATCH_MS: "200", SWARM_SLACK_HEARTBEAT_MS: "200", ...extra };
      for (const k of Object.keys(env)) if (/^SLACK_/.test(k) && !(k in extra)) delete env[k];
      // Started as node itself (not through a wrapper), so its pid is the bot's and it is stopped by that pid alone.
      const child = spawn(process.execPath, ["--import", "tsx", "slack/index.ts"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      child.stderr!.on("data", (d) => (out += d));
      bots.push(child);
      botOutputs.push(() => out);
      return { child, output: () => out };
    };
    const stopBot = async (child: ChildProcess): Promise<void> => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); // this one pid
      await until(() => child.exitCode !== null || child.signalCode !== null, "the bot to stop");
    };

    same((await call("PUT", "/api/slack", { enabled: true })).body.module.enabled, true, "the module is switched on from the Slack page");
    same(list(), ["slack|slack/index.ts|waiting|missing: the bot token (xoxb-…); the app-level token (xapp-…); the Slack user who may use the bot (member id or email) — Settings → Slack, or see slack/README.md"], "the start script is told the bot is wanted but not ready, and why");
    ok(/not started until its settings are complete/.test((await view()).process.note), "… and so is the page");
    const first = startBot();
    await until(async () => (await view()).status.state === "waiting", "the bot to report that it waits");
    {
      const s = (await view()).status;
      same([s.running, s.connected, s.pid, s.missing.length, /waiting for its settings/.test(s.summary)], [true, false, first.child.pid, 3, true], "a bot without settings runs and waits; its heartbeat says what is missing");
      same(fake.connections(), 0, "… without calling Slack");
    }

    // -----------------------------------------------------------------------
    // 4. Saving: tokens to the secret store, the block to the config
    // -----------------------------------------------------------------------
    {
      const callsBefore = fake.calls.length;
      const refused = await call("PUT", "/api/slack", { botToken: APP, appToken: "not-a-token", user: "nobody" });
      same([refused.status, refused.body.errors.map((e: any) => e.path)], [400, ["slack.botToken", "slack.appToken", "slack.user"]], "tokens of the wrong kind and a user that is neither an id nor an email are refused, field by field");
      ok(/looks like the app-level token/.test(refused.body.errors[0].message) && !refused.text.includes("not-a-token"), "… saying what is wrong without repeating what was sent");
      same((await view()).botToken.stored, false, "… and nothing is saved");

      const saved = await call("PUT", "/api/slack", { botToken: `  ${BOT}\n`, appToken: APP, user: ME_EMAIL });
      same([saved.status, saved.body.saved, saved.body.complete, saved.body.botToken, saved.body.appToken.source, saved.body.user.stored, saved.body.user.source], [200, ["bot token", "app-level token", "user"], true, { stored: true, source: "settings", env: "SLACK_BOT_TOKEN", setByEnvironment: false }, "settings", { email: ME_EMAIL }, "settings"], "Save stores both tokens and the user");
      const secretFile = (name: string) => path.join(root, ".swarm", "secrets", name);
      same([fs.readFileSync(secretFile("slack-bot"), "utf8"), fs.readFileSync(secretFile("slack-app"), "utf8"), fs.statSync(secretFile("slack-bot")).mode & 0o777], [`${BOT}\n`, `${APP}\n`, 0o600], "the tokens are in the secret store, readable by the user only");
      const local = JSON.parse(fs.readFileSync(configPaths(root).local, "utf8"));
      same([local.slack, local.secrets], [{ botToken: "${secret:slack-bot}", appToken: "${secret:slack-app}", user: { email: ME_EMAIL } }, { "slack-bot": "file:.swarm/secrets/slack-bot", "slack-app": "file:.swarm/secrets/slack-app" }], "the config holds the user and two references — in the file of this machine");
      same(JSON.parse(fs.readFileSync(configPaths(root).profile, "utf8")).modules.slack, { enabled: true }, "… and the module's switch in the profile");
      const secrets = await call("GET", "/api/secrets");
      same(secrets.body.secrets, { "slack-bot": { source: "file", available: true, usedBy: [] }, "slack-app": { source: "file", available: true, usedBy: [] } }, "they are secrets like a connector's: listed by name and status only");
      same(list(), ["slack|slack/index.ts|ready|"], "the start script is told the bot can be started now");

      // 6b. The bot that was waiting connects by itself, with the tokens from the secret store.
      await until(async () => (await view()).status.connected === true, "the waiting bot to connect");
      const s = (await view()).status;
      same([s.state, s.bot, s.workspace, s.userId, s.summary, typeof s.helloAt, s.pid], ["connected", "swarm-bot", "Test Workspace", ME, "connected as @swarm-bot in Test Workspace", "string", first.child.pid], "the bot started from the settings the control panel stored: signed in, socket hello received");
      const made = fake.calls.slice(callsBefore).filter((c) => ["auth.test", "users.lookupByEmail", "apps.connections.open"].includes(c.method)).map((c) => [c.method, c.token]);
      same(made.slice(0, 3), [["auth.test", BOT], ["users.lookupByEmail", BOT], ["apps.connections.open", APP]], "… with the stored tokens, resolving the stored email to the member id");
      same([fake.connections(), first.child.exitCode], [1, null], "… over one Socket Mode connection, in the process that was already running");
      ok(/running\. It reads its settings every few seconds/.test((await view()).process.note), "the page says a change needs no restart");

      const stored = await call("POST", "/api/slack/test", {});
      same([stored.body.ok, stored.body.used], [true, { botToken: "settings", appToken: "settings", user: "settings" }], "Test without typing anything uses what is stored");
    }

    // -----------------------------------------------------------------------
    // 5 + 6c. An event, the heartbeat, the status
    // -----------------------------------------------------------------------
    {
      fake.send({ envelope_id: "env-1", type: "slash_commands", accepts_response_payload: true, payload: { command: "/swarm", text: "help", user_id: ME } });
      await until(() => fake.acks.some((a) => a.envelope_id === "env-1"), "the bot to acknowledge a command");
      ok(typeof (fake.acks.find((a) => a.envelope_id === "env-1")!.payload as any)?.text === "string", "a command of the configured user is answered");
      fake.send({ envelope_id: "env-2", type: "slash_commands", accepts_response_payload: true, payload: { command: "/swarm", text: "help", user_id: "U0000ELSE" } });
      await until(() => fake.acks.some((a) => a.envelope_id === "env-2"), "the bot to acknowledge another user's command");
      ok(/not authorized/.test((fake.acks.find((a) => a.envelope_id === "env-2")!.payload as any).text), "… anyone else's is refused");
      await until(async () => typeof (await view()).status.lastEventAt === "string", "the heartbeat to carry the last event");

      // The module list shows the same status in one line.
      same(statusView(status.get(), true, Date.now()).summary, "connected as @swarm-bot in Test Workspace", "the status in one line, for the module list");
      // A report that stops coming means the process is gone.
      clockOffset = HEARTBEAT_STALE_MS + 60_000;
      const gone = (await view()).status;
      same([gone.running, gone.connected, gone.state, gone.summary], [false, false, "not-running", "not running (no report from the bot for a while)"], "without a heartbeat for a while the bot counts as not running");
      clockOffset = 0;
      same(statusView(null, false, Date.now()).state, "off", "… and with the module off it is simply off");

      const junk = await call("POST", "/api/slack/heartbeat", { state: "dancing" });
      same(junk.status, 400, "a heartbeat that is not one is refused");
    }

    // -----------------------------------------------------------------------
    // 6d. A token changed in Settings: the running bot signs in again
    // -----------------------------------------------------------------------
    {
      fake.options.botTokens.push(BOT_NEW);
      const at = fake.calls.length;
      same((await call("PUT", "/api/slack", { botToken: BOT_NEW })).body.saved, ["bot token"], "only the bot token is replaced");
      await until(() => fake.calls.slice(at).some((c) => c.method === "auth.test" && c.token === BOT_NEW), "the bot to sign in with the new token");
      await until(async () => (await view()).status.connected === true && fake.connections() === 1, "the bot to be connected again");
      same(first.child.exitCode, null, "… without a restart: it is the same process");

      // A token Slack refuses: the bot stays up and says why.
      same((await call("PUT", "/api/slack", { botToken: BOT_REVOKED })).status, 200, "a token Slack does not know can be saved (only Slack can tell)");
      await until(async () => (await view()).status.state === "error", "the bot to report the refused token");
      const bad = (await view()).status;
      same([bad.running, bad.connected, /Bot token rejected by Slack: invalid_auth — Slack does not recognise this bot token/.test(bad.lastError), first.child.exitCode], [true, false, true, null], "a refused token: the bot keeps running, not signed in, with Slack's error and what it means as its last error");
      await until(() => fake.connections() === 0, "the old socket to be closed");
      same((await call("PUT", "/api/slack", { botToken: BOT })).status, 200, "the right token is put back");
      await until(async () => (await view()).status.connected === true, "the bot to connect again");
    }

    // -----------------------------------------------------------------------
    // 2. The environment wins (the server's view, and the bot's)
    // -----------------------------------------------------------------------
    {
      serverEnv.SLACK_BOT_TOKEN = BOT_ENV;
      serverEnv.SLACK_USER_ID = ME;
      const v = await view();
      same([v.botToken, v.appToken.setByEnvironment, v.user.setByEnvironment, v.user.effective, v.user.stored], [{ stored: true, source: "environment", env: "SLACK_BOT_TOKEN", setByEnvironment: true }, false, true, { id: ME }, { email: ME_EMAIL }], "a setting in the environment wins over the stored one, and the page says so");
      const at = fake.calls.length;
      const t = await call("POST", "/api/slack/test", {});
      same([t.body.ok, t.body.used, fake.calls[at].token], [true, { botToken: "environment", appToken: "settings", user: "environment" }, BOT_ENV], "… Test uses the environment's token");
      delete serverEnv.SLACK_BOT_TOKEN;
      delete serverEnv.SLACK_USER_ID;
      const s = resolveSlackSettings({ root, env: { SLACK_APP_TOKEN: "xapp-from-env", [LEGACY_FILE_ENV]: legacyFile } });
      same([s.sources, s.appToken, s.botToken], [{ botToken: "settings", appToken: "environment", user: "settings" }, "xapp-from-env", BOT], "each setting is decided on its own");
    }

    // -----------------------------------------------------------------------
    // 6e. Switching the module off stops the bot
    // -----------------------------------------------------------------------
    {
      const off = await call("PUT", "/api/slack", { enabled: false });
      same([off.body.module.enabled, list()], [false, []], "switched off, the bot is no longer in the start script's list");
      await until(() => first.child.exitCode !== null, "the bot to stop by itself");
      same(first.child.exitCode, 0, "… and the running bot stops by itself");
      await until(() => fake.connections() === 0, "its socket to close");
      const s = (await view()).status;
      same([s.running, s.state, s.summary], [false, "off", "off"], "its last report says it stopped; the page shows it as off");
      ok(/the Slack module was switched off — stopping/.test(first.output()), "… and its log says why");
      same((await call("PUT", "/api/slack", { enabled: true })).body.module.enabled, true, "switched on again");
      same(list(), ["slack|slack/index.ts|ready|"], "… it is wanted, and ready");
      supervised = true;
      ok(/The start script starts the bot within a few seconds/.test((await view()).process.note), "under the start script the page says the bot starts by itself");
      supervised = false;
      ok(/npm run slack/.test((await view()).process.note), "… without it, how to start it by hand");
    }

    // -----------------------------------------------------------------------
    // 6f. The bot with a token in its environment uses that one
    // -----------------------------------------------------------------------
    {
      const at = fake.calls.length;
      const second = startBot({ SLACK_BOT_TOKEN: BOT_ENV });
      await until(async () => (await view()).status.connected === true, "the second bot to connect");
      same(fake.calls.slice(at).find((c) => c.method === "auth.test")?.token, BOT_ENV, "a bot token in the bot's environment wins over the stored one");
      await stopBot(second.child);
      await until(async () => (await view()).status.running === false, "the stopped bot to be reported");
      ok(/not running \(it stopped\)/.test((await view()).status.summary), "a bot that was stopped says so in its last heartbeat");
    }

    // -----------------------------------------------------------------------
    // 4. Removing; a legacy slack/.env as a fallback; importing it
    // -----------------------------------------------------------------------
    {
      const cleared = await call("DELETE", "/api/slack");
      same([cleared.status, cleared.body.botToken.stored, cleared.body.complete, cleared.body.module.enabled, fs.existsSync(path.join(root, ".swarm", "secrets", "slack-bot")), loadConfig({ root }).slack, Object.keys(loadConfig({ root }).secrets)], [200, false, false, true, false, undefined, []], "Remove deletes the stored tokens and the block; the module's switch stays");
      same(list().map((l) => l.split("|")[2]), ["waiting"], "… and the bot is not ready any more");

      fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
      const legacyText = `# as written by hand\nSLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN="${APP}"\nSLACK_USER_ID=${ME}\nSLACK_USER_EMAIL=\nSWARM_API=${base}\n`;
      fs.writeFileSync(legacyFile, legacyText);
      await publish();
      const v = await view();
      same([v.complete, v.botToken, v.appToken.source, v.user.source, v.user.effective, v.legacyFile], [true, { stored: false, source: "file", env: "SLACK_BOT_TOKEN", setByEnvironment: false }, "file", "file", { id: ME }, { file: legacyFile, exists: true, has: { botToken: true, appToken: true, user: true }, importable: true, imported: false, otherKeys: ["SWARM_API"] }], "an installation with a slack/.env keeps working: the file is read as a fallback, and the page offers to import it");
      same(list(), ["slack|slack/index.ts|ready|"], "… the start script starts the bot from it");

      // 6g. The bot runs from the legacy file alone.
      const at = fake.calls.length;
      const third = startBot();
      await until(async () => (await view()).status.connected === true, "the bot to connect from the legacy file");
      same(fake.calls.slice(at).find((c) => c.method === "auth.test")?.token, BOT, "the bot signs in with the legacy file's token");

      const imported = await call("POST", "/api/slack/import");
      same([imported.status, imported.body.imported, imported.body.botToken, imported.body.user.stored, imported.body.user.source], [200, ["bot token", "app-level token", "user"], { stored: true, source: "settings", env: "SLACK_BOT_TOKEN", setByEnvironment: false }, { id: ME }, "settings"], "Import stores the file's tokens in the secret store and its user in the block");
      ok(/The file was not changed\. It also sets SWARM_API — not Slack settings/.test(imported.body.note), "… it says the file was left alone, and what else it holds");
      same([fs.readFileSync(legacyFile, "utf8"), fs.readFileSync(path.join(root, ".swarm", "secrets", "slack-app"), "utf8")], [legacyText, `${APP}\n`], "… the file is as it was; the tokens are in the secret store");
      same([imported.body.legacyFile.importable, imported.body.legacyFile.imported, (await view()).legacyFile.importable, (await view()).legacyFile.imported], [false, true, false, true], "… and the import is no longer offered: everything the file sets for Slack is stored");
      ok(!JSON.stringify(imported.body.legacyFile).includes(BOT) && !JSON.stringify(imported.body.legacyFile).includes(APP), "… said without a value of the file");
      // A file that differs from what is stored again (a token replaced by hand in it) is offered again.
      fs.writeFileSync(legacyFile, legacyText.replace(BOT, `${BOT}-other`));
      same([(await view()).legacyFile.importable, (await view()).legacyFile.imported], [true, false], "a file that sets something else than what is stored is offered for import again");
      fs.writeFileSync(legacyFile, legacyText);
      await sleep(600); // a few rounds of the bot reading its settings
      same([third.child.exitCode, fake.connections(), (await view()).status.connected], [null, 1, true], "the same values from another place: the running bot stays connected");

      fs.writeFileSync(legacyFile, `SLACK_BOT_TOKEN=${BOT}\nSLACK_APP_TOKEN=${APP}\nSLACK_USER_ID=${ME}\n`);
      ok(/everything in it is now in the swarm's settings, so it can be removed/.test((await call("POST", "/api/slack/import")).body.note), "a file with nothing but Slack settings can be removed after the import, and the answer says so");
      fs.rmSync(legacyFile);
      same([(await view()).complete, (await view()).legacyFile.exists], [true, false], "with the file removed the settings are still complete");
      await sleep(600);
      same([third.child.exitCode, (await view()).status.connected], [null, true], "… and the bot is still connected");
      same((await call("POST", "/api/slack/import")).status, 404, "there is nothing to import without a file");
      await stopBot(third.child);

      fs.writeFileSync(legacyFile, "SLACK_BOT_TOKEN=xoxb-REPLACE-ME\nSLACK_APP_TOKEN=xapp-REPLACE-ME\nSLACK_USER_ID=\n");
      same([(await view()).legacyFile.importable, (await call("POST", "/api/slack/import")).status], [false, 400], "a copy of .env.example that was never filled in holds nothing to import");
      fs.rmSync(legacyFile);
    }

    // -----------------------------------------------------------------------
    // With the module off the bot does not start (and asks for nothing)
    // -----------------------------------------------------------------------
    {
      await call("PUT", "/api/slack", { enabled: false });
      const idle = startBot();
      await until(() => idle.child.exitCode !== null, "the bot to refuse to start");
      same([idle.child.exitCode, /The Slack bot is switched off\. Switch it on in the control panel \(Settings → Modules, or Settings → Slack\)/.test(idle.output())], [1, true], "started by hand with the module off, the bot stops at once and says where to switch it on");
      same(moduleProcessLines(await moduleProcessStates({ root, appDir: REPO, env: serverEnv, config: loadConfig({ root }) })), "", "… and the start script has nothing to start");
    }

    // -----------------------------------------------------------------------
    // 7. The tokens are nowhere but the secret store
    // -----------------------------------------------------------------------
    {
      const audit = readAudit(root, 1000);
      const actions = audit.map((e) => e.action);
      for (const a of ["PUT /api/slack", "DELETE /api/slack", "POST /api/slack/test", "POST /api/slack/import"]) ok(actions.includes(a), `the audit log has ${a}`);
      ok(!actions.some((a) => /heartbeat/.test(a)), "the bot's heartbeat is not a settings change: it is not in the audit log");
      const save = audit.find((e) => e.action === "PUT /api/slack" && e.changed.includes("slack"));
      same([save?.changed, save?.target, save?.ok], [["secrets.slack-bot", "secrets.slack-app", "slack"], { fields: "botToken,appToken,user" }, true], "a save is logged with the config paths it changed and the names of the settings it carried");
      const replaced = audit.filter((e) => e.action === "PUT /api/slack" && e.target?.fields === "botToken");
      same([replaced.length, replaced.every((e) => e.changed.length === 0)], [3, true], "a token replaced by another changes no config path (the config holds a reference): the entry still says the bot token was set");
      same(audit.find((e) => e.action === "PUT /api/slack" && e.status === 400)?.ok, false, "a refused save is logged too");
      emitted.push({ where: "the audit log", text: fs.readFileSync(path.join(root, ".swarm", "audit.log"), "utf8") });

      // A trace takes the stored tokens out of whatever an agent run printed.
      await call("PUT", "/api/slack", { botToken: BOT, appToken: APP });
      const traces = new TraceStore({ swarmDir: path.join(root, ".swarm"), getRun: () => undefined, allRuns: () => [], harnessOf: () => ({}) as never, config: () => loadConfig({ root }) });
      const traced = traces.logRedactor().text(`the agent printed ${BOT} and ${APP}`);
      same(traced, "the agent printed [redacted] and [redacted]", "a trace has the stored tokens taken out");

      emitted.push({ where: "the server's log", text: serverLog.join("") });
      ok(serverLog.some((l) => /\[slack\] Slack settings saved \(bot token/.test(l)) && serverLog.some((l) => /\[slack\] bot connected/.test(l)), "the server's log says what happened");
      for (const e of emitted) noTokenIn(e.where, e.text);
      ok(emitted.length > 60, `every answer, the server's log and the audit log were searched (${emitted.length} texts)`);

      // Every file of the data directory, except the secret store itself.
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (p !== path.join(root, ".swarm", "secrets")) walk(p);
          } else files.push(p);
        }
      };
      walk(root);
      for (const f of files) noTokenIn(`the file ${path.relative(root, f)}`, fs.readFileSync(f, "utf8"));
      ok(files.some((f) => f.endsWith("config.local.json")) && files.some((f) => f.endsWith("audit.log")) && files.some((f) => f.endsWith("module-processes")), `… and so was every file of the data directory outside the secret store (${files.length} files)`);
      same(fs.readdirSync(path.join(root, ".swarm", "secrets")).sort(), ["slack-app", "slack-bot"], "the secret store holds the two tokens, and nothing else was written there");
    }
    // The bots' own output: what they logged while signing in, failing and reconnecting.
    for (const b of botOutputs) noTokenIn("a bot's output", b());
    ok(botOutputs.length === 4 && botOutputs.some((o) => /signed in as @swarm-bot in Test Workspace/.test(o())), "the bots' logs were searched too");
  } finally {
    for (const b of bots) if (b.exitCode === null && b.signalCode === null) b.kill("SIGTERM"); // each by its own pid
    await app.close();
    await fake.close();
  }
}

/** The output of every bot the test started. */
const botOutputs: Array<() => string> = [];

main()
  .then(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`slack: ok — ${checks} checks`);
  })
  .catch((err) => {
    console.error(err);
    console.error(`(sandbox kept at ${tmp})`);
    process.exit(1);
  });
