/**
 * Settings → Slack, without a browser:
 *
 *   1. the section is listed in the Settings navigation only while the
 *      Slack module is on (or while it is the page shown);
 *   2. the form drawn from a server answer: the setup steps with the app
 *      manifest and its Copy button, two write-only token fields that say
 *      whether a value is stored and where the one in effect comes from
 *      ("set by the environment"), the user field, Save and Test, the offer
 *      to import a legacy file, and the live status line;
 *   3. what the Test button found: the bot, the workspace and the user, or
 *      Slack's error code with what it means;
 *   4. the same form is the wizard's optional step.
 *
 * Nothing is drawn: this checks structure and wording, not appearance.
 * Run: npm test (or npx tsx --tsconfig tests/ui/tsconfig.json tests/ui/slack.test.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SETTINGS_NAV, SettingsNav } from "../../ui/client/src/settings/Settings.tsx";
import { EMPTY_DRAFT, SlackPanel, SlackStatusLine, SlackTestReport, ago, draftDirty, type SlackPanelProps } from "../../ui/client/src/settings/Slack.tsx";
import type { SlackTestResult, SlackView } from "../../ui/client/src/settings/api.ts";
import { listedSections } from "../../ui/client/src/settings/settingsModel.ts";
import { createElement, renderToStaticMarkup } from "../../ui/client/src/shell/testing.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;
const noop = () => undefined;

// ---------------------------------------------------------------------------
// 1. The navigation
// ---------------------------------------------------------------------------
{
  const ids = (modulesOn?: string[], current?: string) => listedSections(SETTINGS_NAV, modulesOn, current).map((s) => s.id);
  ok(!ids().includes("slack") && !ids([]).includes("slack") && !ids(["reviewRequests"]).includes("slack"), "with the Slack module off its section is not listed");
  ok(ids(["slack"]).includes("slack"), "… switched on, it is");
  ok(ids([], "slack").includes("slack"), "… and it stays listed while it is the page shown (it holds the switch)");
  same(ids(["slack"]).length, SETTINGS_NAV.length, "every other section is always listed");
  const nav = (modulesOn: string[]) => renderToStaticMarkup(createElement(SettingsNav, { current: "server", query: "", onQuery: noop, incomplete: new Set<string>(), unsaved: [], restart: new Set<string>(), modulesOn }));
  same([count(nav([]), /href="\/settings\/slack"/g), count(nav(["slack"]), /href="\/settings\/slack"/g)], [0, 1], "the navigation draws it as a link only while the module is on");
}

// ---------------------------------------------------------------------------
// 2. The form
// ---------------------------------------------------------------------------
const MANIFEST = fs.readFileSync(path.join(REPO, "slack", "manifest.json"), "utf8").trim();
const NOW = Date.parse("2030-01-02T10:00:00Z");
const fresh: SlackView = {
  module: { enabled: false },
  botToken: { stored: false, source: "none", env: "SLACK_BOT_TOKEN", setByEnvironment: false },
  appToken: { stored: false, source: "none", env: "SLACK_APP_TOKEN", setByEnvironment: false },
  user: { stored: {}, effective: {}, source: "none", env: ["SLACK_USER_ID", "SLACK_USER_EMAIL"], setByEnvironment: false },
  complete: false,
  missing: ["the bot token (xoxb-…)", "the app-level token (xapp-…)", "the Slack user who may use the bot (member id or email)"],
  legacyFile: { file: "/checkout/slack/.env", exists: false, has: { botToken: false, appToken: false, user: false }, importable: false, imported: false, otherKeys: [] },
  manifest: MANIFEST,
  status: { running: false, connected: false, state: "off", summary: "off", missing: [] },
  process: { supervised: true, note: "The module is off, so the bot does not run. Switch it on here; no restart is needed." },
};
const panel = (over: Partial<SlackPanelProps> = {}): string =>
  renderToStaticMarkup(createElement(SlackPanel, { view: fresh, draft: EMPTY_DRAFT, onEdit: noop, now: NOW, onSave: noop, onDiscard: noop, onTest: noop, onToggle: noop, onImport: noop, onClear: noop, onCopy: noop, ...over }));
{
  const html = panel();
  const t = text(html);
  ok(/1 · Create the Slack app/.test(t) && /From an app manifest/.test(t) && /connections:write/.test(t) && /Bot User OAuth Token/.test(t), "the setup is spelled out step by step");
  ok(html.includes("&quot;socket_mode_enabled&quot;: true") && /<textarea[^>]*readonly=""[^>]*aria-label="App manifest \(JSON\)"/.test(html), "the app manifest is shown, as JSON, in a read-only field");
  ok(/<button type="button" class="btn">Copy Manifest<\/button>/.test(html), "… with a Copy button");
  ok(/Copied<\/button>/.test(panel({ copied: true })), "… which says when it copied");
  same(count(html, /<input class="input st-input st-mono" type="password" autoComplete="new-password"[^>]*value=""/g), 2, "the two tokens are password fields that start empty");
  same(count(t, /Not set\./g), 2, "… each says that nothing is set");
  ok(/placeholder="U012ABCDEF or you@example.com"/.test(html) && /member id .* or the email of your Slack account/.test(t), "the user field takes a member id or an email");
  ok(/<button type="button" class="btn btn-primary" disabled="">Save<\/button>/.test(html) && />Test<\/button>/.test(html), "Save (nothing to save yet) and Test");
  ok(/<input type="checkbox"\/>/.test(html) && /Slack bot on/.test(t) && /no restart/.test(t), "the module's switch is on the page, and needs no restart");
  ok(/Still missing: the bot token/.test(t), "what is still missing is said");
  ok(!/Import slack\/\.env/.test(t) && !/Remove Stored Settings/.test(t), "no legacy file, nothing stored: neither is offered");
  ok(/class="vchip vchip-warn">off<\/span>/.test(html) && /process not running/.test(t), "the status line: off, no process");

  same([draftDirty(fresh, EMPTY_DRAFT), draftDirty(fresh, { ...EMPTY_DRAFT, botToken: "x" }), draftDirty(fresh, { ...EMPTY_DRAFT, user: "" }), draftDirty(fresh, { ...EMPTY_DRAFT, user: "U012ABCDEF" })], [false, true, false, true], "the form is unsaved once a token is typed or the user differs from the stored one");
  const typing = panel({ draft: { botToken: "typed", appToken: "", user: "U012ABCDEF" } });
  ok(/<button type="button" class="btn btn-primary">Save<\/button>/.test(typing) && /Test \(Unsaved Values\)/.test(typing) && /Unsaved changes/.test(typing), "typed values can be saved — or tested first, unsaved");
}
{
  // Stored, running and connected; one token comes from the environment; a legacy file is still there.
  const live: SlackView = {
    ...fresh,
    module: { enabled: true },
    botToken: { stored: true, source: "environment", env: "SLACK_BOT_TOKEN", setByEnvironment: true },
    appToken: { stored: true, source: "settings", env: "SLACK_APP_TOKEN", setByEnvironment: false },
    user: { stored: { email: "me@example.test" }, effective: { email: "me@example.test" }, source: "settings", env: ["SLACK_USER_ID", "SLACK_USER_EMAIL"], setByEnvironment: false },
    complete: true,
    missing: [],
    legacyFile: { file: "/checkout/slack/.env", exists: true, has: { botToken: true, appToken: true, user: false }, importable: true, imported: false, otherKeys: [] },
    status: { running: true, connected: true, state: "connected", summary: "connected as @swarm-bot in Test Workspace", pid: 4242, startedAt: "2030-01-02T09:00:00Z", helloAt: "2030-01-02T09:58:00Z", lastEventAt: "2030-01-02T09:59:50Z", bot: "swarm-bot", workspace: "Test Workspace", userId: "U0000TEST", missing: [] },
    process: { supervised: true, note: "The bot is running. It reads its settings every few seconds: a change here makes it sign in again by itself — no restart." },
  };
  const html = panel({ view: live });
  const t = text(html);
  ok(/Set by the environment \(SLACK_BOT_TOKEN\), which wins over what is stored here/.test(t) && /class="vchip vchip-ok">set by the environment<\/span>/.test(html), "a token the environment sets says so: “set by the environment”");
  ok(/A value is stored\. It is never shown; type a new one to replace it\./.test(t) && /placeholder="•••••••• \(stored — type to replace\)"/.test(html), "a stored token shows only that it is stored");
  ok(/value="me@example.test"/.test(html), "the stored user is shown (it is not a secret)");
  ok(/<input type="checkbox" checked=""\/>/.test(html), "the switch is on");
  ok(/class="vchip vchip-ok">connected<\/span>/.test(html) && /connected as @swarm-bot in Test Workspace/.test(t), "the status line: connected, as which bot, where");
  ok(/process running \(pid 4242\), started 1 h ago · socket connected \(hello 2 min ago\) · last event just now/.test(t), "… the process, the socket's hello and the last event, with how long ago");
  ok(/A legacy settings file exists\./.test(t) && /sets the bot token, the app-level token\./.test(t) && /<button type="button" class="btn">Import slack\/\.env<\/button>/.test(html) && /can be removed afterwards/.test(t), "a legacy slack/.env is offered for import, and the page says it can be removed afterwards");
  ok(/Remove Stored Settings/.test(t), "what is stored can be removed");
  // After the import the offer is gone: the page only says the file is not needed any more.
  const after = text(panel({ view: { ...live, legacyFile: { ...live.legacyFile, importable: false, imported: true } } }));
  ok(!/A legacy settings file exists/.test(after) && !/Import slack\/\.env/.test(after) && /The legacy settings file \/checkout\/slack\/\.env is no longer needed for Slack: everything it sets for the bot is stored here with the same values\. It can be removed\./.test(after), "once imported, the import is no longer offered; the page says the file can be removed");
  const afterWithMore = text(panel({ view: { ...live, legacyFile: { ...live.legacyFile, importable: false, imported: true, otherKeys: ["SWARM_API"] } } }));
  ok(/It also sets SWARM_API — not Slack settings, still read from the file/.test(afterWithMore) && !/It can be removed\./.test(afterWithMore), "… or what else it still holds");
  ok(!/Still missing/.test(t), "nothing is missing");

  const errored = text(renderToStaticMarkup(createElement(SlackStatusLine, { now: NOW, status: { running: true, connected: false, state: "error", summary: "running, but not signed in: Bot token rejected by Slack: invalid_auth", lastError: "Bot token rejected by Slack: invalid_auth", missing: [] } })));
  ok(/not signed in/.test(errored) && /Last error: Bot token rejected by Slack: invalid_auth/.test(errored), "the status line shows the last error");
  same([ago("2030-01-02T09:59:40Z", NOW), ago("2030-01-02T09:30:00Z", NOW), ago("2030-01-01T10:00:00Z", NOW), ago("2029-12-25T10:00:00Z", NOW), ago(undefined, NOW)], ["just now", "30 min ago", "24 h ago", "8 d ago", ""], "how long ago, in words");

  const refused = text(panel({ view: live, message: "the Slack settings are not valid — nothing was saved", errors: [{ path: "slack.botToken", message: "a bot token starts with xoxb-" }] }));
  ok(/nothing was saved/.test(refused) && /a bot token starts with xoxb-/.test(refused), "a refused save puts each message at its field");

  // The wizard's step is the same form, without the closing notes.
  const embedded = text(panel({ view: live, embedded: true }));
  ok(/1 · Create the Slack app/.test(embedded) && /2 · Tokens and user/.test(embedded) && !/3 · Use it/.test(embedded), "the wizard's step is the same form");
}

// ---------------------------------------------------------------------------
// 3. What the Test button found
// ---------------------------------------------------------------------------
{
  const passed: SlackTestResult = {
    ok: true,
    checks: [
      { step: "botToken", name: "Bot token: sign in (auth.test)", ok: true, detail: "signed in as @swarm-bot in Test Workspace" },
      { step: "appToken", name: "App-level token: open Socket Mode (apps.connections.open)", ok: true, detail: "Slack handed out a Socket Mode address (connections:write is there)" },
      { step: "user", name: "The user who may use the bot", ok: true, detail: "Test Person (U0000TEST)" },
    ],
    bot: { name: "swarm-bot" },
    workspace: { name: "Test Workspace" },
    user: { id: "U0000TEST", name: "Test Person" },
    used: { botToken: "typed", appToken: "settings", user: "environment" },
  };
  const good = text(renderToStaticMarkup(createElement(SlackTestReport, { result: passed })));
  ok(/It works: bot @swarm-bot in Test Workspace; the bot will answer Test Person \(U0000TEST\) only\./.test(good), "a passed test names the bot, the workspace and the user");
  ok(/\(typed, not saved yet\)/.test(good) && /\(stored\)/.test(good) && /\(set by the environment\)/.test(good), "… and which value each step used");

  const failed: SlackTestResult = {
    ok: false,
    checks: [
      { step: "botToken", name: "Bot token: sign in (auth.test)", ok: false, detail: "Slack answered auth.test: invalid_auth", error: "invalid_auth", explanation: "Slack does not recognise this bot token: it was mistyped or cut short." },
      { step: "appToken", name: "App-level token: open Socket Mode (apps.connections.open)", ok: false, detail: "Slack answered apps.connections.open: missing_scope", error: "missing_scope", explanation: "The app-level token lacks the connections:write scope." },
      { step: "user", name: "The user who may use the bot", ok: false, detail: "not looked up: the bot token has to work first", skipped: true },
    ],
    used: { botToken: "settings", appToken: "settings", user: "settings" },
  };
  const html = renderToStaticMarkup(createElement(SlackTestReport, { result: failed }));
  const bad = text(html);
  ok(/The test failed\./.test(bad) && /<code>invalid_auth<\/code>/.test(html) && /<code>missing_scope<\/code>/.test(html), "a failed test shows Slack's own error codes");
  ok(/Slack does not recognise this bot token/.test(bad) && /lacks the connections:write scope/.test(bad), "… with what each means");
  ok(/class="vchip vchip-warn">skipped<\/span>/.test(html), "… and which step was not tried");
}

console.log(`ui slack settings: ok — ${checks} checks`);
