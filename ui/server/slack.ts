/**
 * The Slack bot's settings — the HTTP side of slack/settings.ts and
 * slack/probe.ts (config `slack`, module `slack`).
 *
 *   GET    /api/slack             → the settings as they are in effect (where each comes from, what is
 *                                   missing), the app manifest, the legacy file, and the bot's status
 *   PUT    /api/slack             ← { botToken?, appToken?, user?, enabled? }     store; all keys optional
 *   DELETE /api/slack             remove the stored settings (both secrets and the block)
 *   POST   /api/slack/test        ← { botToken?, appToken?, user? }   sign in with the stored settings, or
 *                                   with what was typed and not saved yet; stores nothing
 *   POST   /api/slack/import      a legacy slack/.env → the secret store and the `slack` block
 *   POST   /api/slack/heartbeat   ← the bot's own report of how it is doing (slack/index.ts)
 *
 * Like every /api route these need the server token (index.ts), and every
 * mutation but the heartbeat is written to the audit log (./audit.ts), which
 * records the route and the config paths that changed — never a body.
 *
 * The two tokens are write-only. A token sent here is stored in the swarm's
 * secret store exactly like a connector's secret (`.swarm/secrets/<name>`,
 * 0600; ./connectors.ts `setSecret`) and the config keeps `${secret:NAME}`.
 * No route returns a token or where it is kept: only whether one is stored
 * and where the value in effect comes from (the environment, the settings,
 * the legacy file). What Slack and the bot say is passed through `redact`,
 * so nothing token-shaped leaves in an error text either.
 *
 * The routes are part of the core server, not of a module's server entry:
 * the setup wizard offers the form before the module is switched on, and
 * the bot itself is a separate process (engine/modules.ts `standalone`).
 *
 * Each route wraps a function returning `{ status, body }`, so the behaviour
 * is tested without a server (tests/slack.test.ts).
 */
import fs from "node:fs";
import path from "node:path";

import type { FastifyInstance } from "fastify";

import { ConfigError, loadConfig, moduleEnabled, resolveSecretRef, saveConfigLayers, secretTemplateName, type Env, type SwarmConfig } from "../../engine/config.ts";
import { fieldErrors } from "../../engine/settings.ts";
import { probeSlack, type ProbeResult } from "../../slack/probe.ts";
import {
  EMAIL_RE,
  LEGACY_FILE_ENV,
  MEMBER_ID_RE,
  SLACK_ENV,
  SLACK_SECRETS,
  TEST_API_BASE_ENV,
  readLegacyFile,
  redact,
  resolveSlackSettings,
  slackApiBase,
  type SettingSource,
  type SlackSettings,
} from "../../slack/settings.ts";
import { deleteSecret, setSecret } from "./connectors.ts";

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// The bot's status, as it last reported it
// ---------------------------------------------------------------------------

export const BOT_STATES = ["starting", "waiting", "connecting", "connected", "error", "stopped"] as const;
export type BotState = (typeof BOT_STATES)[number];

/** How long after its last heartbeat the bot still counts as running (it reports every 10 s). */
export const HEARTBEAT_STALE_MS = 35_000;

export interface BotReport {
  pid?: number;
  startedAt?: string;
  state: BotState;
  connected: boolean;
  /** When Slack last said hello on the socket. */
  helloAt?: string;
  /** When the last command, click or event arrived. */
  lastEventAt?: string;
  lastError?: string;
  bot?: string;
  workspace?: string;
  userId?: string;
  missing: string[];
  /** The scopes the bot's token was granted, as Slack reported them (a Slack trigger of the automation rules says which one it lacks). */
  scopes?: string[];
  /** When the server received this report (ms since the epoch). */
  receivedAt: number;
}

/** The last report of the bot's process, kept in memory: a server restart forgets it until the next heartbeat. */
export class SlackStatus {
  private last: BotReport | null = null;
  set(report: BotReport): void {
    this.last = report;
  }
  get(): BotReport | null {
    return this.last;
  }
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A short text the bot sent, with anything token-shaped taken out. */
const text = (v: unknown, max = 400): string | undefined => (typeof v === "string" && v.trim() ? redact(v).slice(0, max) : undefined);
const isoTime = (v: unknown): string | undefined => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);

/** A heartbeat body reduced to the fields a report has. Anything else the bot (or anyone with the token) sends is dropped. */
export function reportOf(body: unknown, now: number): BotReport | null {
  if (!isObject(body) || !(BOT_STATES as readonly string[]).includes(String(body.state))) return null;
  const report: BotReport = { state: body.state as BotState, connected: body.connected === true, missing: Array.isArray(body.missing) ? body.missing.map((m) => text(m, 200)).filter((m): m is string => !!m).slice(0, 10) : [], receivedAt: now };
  if (Number.isInteger(body.pid) && body.pid > 0) report.pid = body.pid;
  for (const k of ["startedAt", "helloAt", "lastEventAt"] as const) {
    const t = isoTime(body[k]);
    if (t) report[k] = t;
  }
  for (const k of ["lastError", "bot", "workspace", "userId"] as const) {
    const t = text(body[k], k === "lastError" ? 600 : 120);
    if (t) report[k] = t;
  }
  if (Array.isArray(body.scopes)) report.scopes = body.scopes.filter((x: unknown): x is string => typeof x === "string" && /^[a-z:._-]{1,60}$/.test(x)).slice(0, 60);
  return report;
}

export interface StatusView {
  /** A report arrived recently and the bot did not say it stopped. */
  running: boolean;
  connected: boolean;
  /** off | not-running | starting | waiting | connecting | connected | error */
  state: string;
  /** One line for a list: what state the bot is in, in words. */
  summary: string;
  pid?: number;
  startedAt?: string;
  helloAt?: string;
  lastEventAt?: string;
  lastError?: string;
  bot?: string;
  workspace?: string;
  userId?: string;
  missing: string[];
  /** When the last report arrived. */
  heartbeatAt?: string;
}

/** What the page and the module list show: the last report, judged against the clock and the module's switch. */
export function statusView(report: BotReport | null, enabled: boolean, now: number): StatusView {
  const fresh = !!report && now - report.receivedAt <= HEARTBEAT_STALE_MS && report.state !== "stopped";
  if (!fresh) {
    const stopped = report?.state === "stopped";
    return {
      running: false,
      connected: false,
      state: enabled ? "not-running" : "off",
      summary: enabled ? (report ? (stopped ? "not running (it stopped)" : "not running (no report from the bot for a while)") : "not running") : "off",
      missing: [],
      // What it said last is still worth showing: why it stopped.
      ...(report?.lastError && !stopped ? { lastError: report.lastError } : {}),
      ...(report ? { heartbeatAt: new Date(report.receivedAt).toISOString() } : {}),
    };
  }
  const r = report!;
  const who = r.bot ? ` as @${r.bot}${r.workspace ? ` in ${r.workspace}` : ""}` : "";
  const summary =
    r.state === "connected"
      ? `connected${who}`
      : r.state === "connecting"
        ? `signed in${who}, connecting to Slack${r.lastError ? ` (${r.lastError})` : ""}`
        : r.state === "waiting"
          ? `running, waiting for its settings${r.missing.length ? ` (${r.missing.join("; ")})` : ""}`
          : r.state === "error"
            ? `running, but not signed in: ${r.lastError ?? "unknown error"}`
            : "starting";
  const { receivedAt, state, connected, missing, ...rest } = r;
  return { running: true, connected: connected && state === "connected", state, summary, ...rest, missing, heartbeatAt: new Date(receivedAt).toISOString() };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface SlackDeps {
  /** The data directory (contains `.swarm/`). */
  root: string;
  /** The checkout (slack/manifest.json, slack/.env). */
  appDir: string;
  env?: Env;
  status: SlackStatus;
  /** The server was started by the start script, which starts and stops the bot's process (SWARM_MODULE_SUPERVISOR). */
  supervised?: boolean;
  /** Called after a change the start script has to hear about (the module switched, settings filled in). */
  onChanged?: () => void | Promise<void>;
  /** The legacy file; default: SWARM_SLACK_ENV_FILE, else slack/.env of the checkout. */
  legacyFile?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
}

const envOf = (d: SlackDeps): Env => d.env ?? process.env;
const nowOf = (d: SlackDeps): number => (d.now ?? Date.now)();
const bad = (error: string, errors: Array<{ path: string; message: string }> = []): Reply => ({ status: 400, body: { ok: false, error, errors } });

/** The app manifest as JSON text, for the Copy button. */
export function manifestText(appDir: string): string {
  try {
    return fs.readFileSync(path.join(appDir, "slack", "manifest.json"), "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * What a legacy file holds — which settings, never their values — and
 * whether Settings already stores the same (compared here, in memory; only
 * the answer leaves).
 */
function legacyView(d: SlackDeps, cfg: SwarmConfig) {
  const env = envOf(d);
  const { file, exists, vars } = readLegacyFile(env, d.legacyFile);
  const value = (k: string): string | undefined => (vars[k] && !/REPLACE-ME/.test(vars[k]) ? vars[k].trim() || undefined : undefined);
  const has = { botToken: value(SLACK_ENV.botToken) !== undefined, appToken: value(SLACK_ENV.appToken) !== undefined, user: value(SLACK_ENV.userId) !== undefined || value(SLACK_ENV.userEmail) !== undefined };
  const block = cfg.slack ?? {};
  const storedToken = (key: "botToken" | "appToken"): string | undefined => {
    const name = secretTemplateName(block[key]);
    if (name === undefined || !Object.hasOwn(cfg.secrets, name)) return undefined;
    try {
      return resolveSecretRef(cfg.secrets[name], { root: d.root, env });
    } catch {
      return undefined;
    }
  };
  const fileId = value(SLACK_ENV.userId);
  /** What the file sets that Settings does not store, or stores with another value. */
  const pending = {
    botToken: has.botToken && value(SLACK_ENV.botToken) !== storedToken("botToken"),
    appToken: has.appToken && value(SLACK_ENV.appToken) !== storedToken("appToken"),
    user: has.user && (fileId !== undefined ? block.user?.id !== fileId : block.user?.email !== value(SLACK_ENV.userEmail)),
  };
  const anything = has.botToken || has.appToken || has.user;
  const importable = exists && (pending.botToken || pending.appToken || pending.user);
  const slackKeys = new Set<string>(Object.values(SLACK_ENV));
  return {
    file,
    exists,
    has,
    /** There is something in it that Settings does not store yet: the page offers to import it. */
    importable,
    /** Every Slack setting in it is stored in Settings with the same value: the file is not needed for them any more. */
    imported: exists && anything && !importable,
    /** What else it sets (the swarm server's address or token for the bot): names only. These are not Slack settings and are not imported. */
    otherKeys: Object.keys(vars).filter((k) => !slackKeys.has(k)),
  };
}

/** What happens to the bot's process now, given the settings and who started the server. */
function processNote(enabled: boolean, s: SlackSettings, status: StatusView, supervised: boolean): string {
  if (!enabled) return "The module is off, so the bot does not run. Switch it on here; no restart is needed.";
  if (status.running) return "The bot is running. It reads its settings every few seconds: a change here makes it sign in again by itself — no restart.";
  if (!s.complete) return `The bot is not started until its settings are complete — missing: ${s.missing.join("; ")}.`;
  if (supervised) return "The start script starts the bot within a few seconds of the settings being complete — no restart of the swarm is needed.";
  return "The bot is not running, and this server was not started by the start script (npm start), so nothing starts the bot for it. Run `npm run slack` in the checkout, or restart the swarm with `npm start`; from then on a change here needs no restart.";
}

function describe(d: SlackDeps, cfg: SwarmConfig) {
  const env = envOf(d);
  const s = resolveSlackSettings({ root: d.root, env, config: cfg, legacyFile: d.legacyFile });
  const enabled = moduleEnabled(cfg, "slack");
  const block = cfg.slack ?? {};
  const token = (key: "botToken" | "appToken") => {
    const name = secretTemplateName(block[key]);
    const source: SettingSource = s.sources[key];
    return {
      /** A value is kept in the swarm's secret store (whether or not it is the one in effect). */
      stored: name !== undefined && Object.hasOwn(cfg.secrets, name),
      /** Where the value in effect comes from: environment | settings | file | none. */
      source,
      /** The environment variable that wins over the stored value, and whether it is set in this server's environment. */
      env: SLACK_ENV[key],
      setByEnvironment: source === "environment",
    };
  };
  const status = statusView(d.status.get(), enabled, nowOf(d));
  let apiBaseOverride = false;
  try {
    apiBaseOverride = slackApiBase(env) !== slackApiBase({});
  } catch {
    apiBaseOverride = true;
  }
  return {
    module: { enabled },
    botToken: token("botToken"),
    appToken: token("appToken"),
    user: {
      /** What Settings stored. */
      stored: { ...(block.user?.id ? { id: block.user.id } : {}), ...(block.user?.email ? { email: block.user.email } : {}) },
      /** What is in effect (a member id and an email are not secrets). */
      effective: { ...(s.userId ? { id: s.userId } : {}), ...(s.userEmail ? { email: s.userEmail } : {}) },
      source: s.sources.user,
      env: [SLACK_ENV.userId, SLACK_ENV.userEmail],
      setByEnvironment: s.sources.user === "environment",
    },
    complete: s.complete,
    missing: s.missing,
    legacyFile: legacyView(d, cfg),
    manifest: manifestText(d.appDir),
    status,
    process: { supervised: d.supervised === true, note: processNote(enabled, s, status, d.supervised === true) },
    /** Set only under test: the Slack API is not the real one. */
    ...(apiBaseOverride ? { testApiBase: TEST_API_BASE_ENV } : {}),
    legacyFileEnv: LEGACY_FILE_ENV,
  };
}

export function slackView(d: SlackDeps): Reply {
  return { status: 200, body: { ...describe(d, loadConfig({ root: d.root })) } };
}

/** What the user field holds: a member id, an email, or neither. */
function userOf(v: unknown): { id?: string; email?: string } | string {
  if (typeof v !== "string") return "'user' must be a member id (U…) or an email address";
  const t = v.trim();
  if (MEMBER_ID_RE.test(t)) return { id: t };
  if (EMAIL_RE.test(t)) return { email: t };
  return "give a member id such as U012ABCDEF (your Slack profile → ⋮ → Copy member ID) or the email of your Slack account";
}

/** A token as typed: one line, of the right kind. The message never repeats what was sent. */
function tokenProblem(v: unknown, key: "botToken" | "appToken"): string | undefined {
  const [prefix, other, name] = key === "botToken" ? ["xoxb-", "xapp-", "bot token"] : ["xapp-", "xoxb-", "app-level token"];
  if (typeof v !== "string" || !v.trim()) return `the ${name} must be a non-empty string`;
  const t = v.trim();
  if (/\s/.test(t)) return `the ${name} must be a single word without spaces`;
  if (t.startsWith(other)) return `this looks like the ${key === "botToken" ? "app-level token" : "bot token"}: the ${name} starts with ${prefix}`;
  if (!t.startsWith(prefix)) return `a ${name} starts with ${prefix}`;
  return undefined;
}

interface Change {
  botToken?: string;
  appToken?: string;
  user?: { id?: string; email?: string } | null;
  enabled?: boolean;
}

/** Store what a change holds: tokens into the secret store, the block and the switch into the config. Throws ConfigError. */
function store(d: SlackDeps, change: Change): Reply | null {
  const before = loadConfig({ root: d.root });
  const names = { botToken: secretTemplateName(before.slack?.botToken) ?? SLACK_SECRETS.botToken, appToken: secretTemplateName(before.slack?.appToken) ?? SLACK_SECRETS.appToken };
  for (const key of ["botToken", "appToken"] as const) {
    const value = change[key];
    if (value === undefined) continue;
    const r = setSecret({ root: d.root, env: envOf(d) }, names[key], { value });
    if (r.status !== 200) return r;
  }
  saveConfigLayers(
    (profile, local) => {
      const p = profile as Record<string, any>;
      const l = local as Record<string, any>;
      // The block is this machine's (who the user is, where its secrets are): it is written to the local file.
      const block: Record<string, any> = { ...(isObject(p.slack) ? p.slack : {}), ...(isObject(l.slack) ? l.slack : {}) };
      delete p.slack;
      for (const key of ["botToken", "appToken"] as const) if (change[key] !== undefined) block[key] = `\${secret:${names[key]}}`;
      if (change.user === null) delete block.user;
      else if (change.user !== undefined) block.user = change.user;
      if (Object.keys(block).length) l.slack = block;
      else delete l.slack;
      if (change.enabled !== undefined) {
        p.modules = { ...(isObject(p.modules) ? p.modules : {}), slack: { enabled: change.enabled } };
        // A switch in the local file would win over the one just set.
        if (isObject(l.modules) && Object.hasOwn(l.modules, "slack")) delete l.modules.slack;
      }
    },
    { root: d.root },
  );
  return null;
}

async function changed(d: SlackDeps): Promise<void> {
  try {
    await d.onChanged?.();
  } catch (err) {
    d.log?.(`the list of module processes could not be rewritten: ${(err as Error).message}`);
  }
}

export async function saveSlack(d: SlackDeps, body: unknown): Promise<Reply> {
  if (!isObject(body)) return bad("send { botToken?, appToken?, user?, enabled? }");
  const errors: Array<{ path: string; message: string }> = [];
  const change: Change = {};
  for (const key of ["botToken", "appToken"] as const) {
    if (body[key] === undefined || body[key] === null || body[key] === "") continue; // an empty field keeps what is stored
    const problem = tokenProblem(body[key], key);
    if (problem) errors.push({ path: `slack.${key}`, message: problem });
    else change[key] = String(body[key]).trim();
  }
  if (body.user === null || body.user === "") change.user = null;
  else if (body.user !== undefined) {
    const u = userOf(body.user);
    if (typeof u === "string") errors.push({ path: "slack.user", message: u });
    else change.user = u;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") errors.push({ path: "modules.slack.enabled", message: "must be true or false" });
    else change.enabled = body.enabled;
  }
  if (errors.length) return bad("the Slack settings are not valid — nothing was saved", errors);
  try {
    const failed = store(d, change);
    if (failed) return failed;
  } catch (err) {
    if (err instanceof ConfigError) return bad("the config would be invalid — nothing was saved", fieldErrors(err.problems));
    throw err;
  }
  const saved = [change.botToken !== undefined ? "bot token" : "", change.appToken !== undefined ? "app-level token" : "", change.user !== undefined ? "user" : "", change.enabled !== undefined ? `module ${change.enabled ? "on" : "off"}` : ""].filter(Boolean);
  d.log?.(`Slack settings saved (${saved.join(", ") || "no change"})`);
  await changed(d);
  return { status: 200, body: { ok: true, saved, ...describe(d, loadConfig({ root: d.root })) } };
}

/** Remove what Settings stored: the two secrets and the block. The environment and a legacy file are not touched. */
export async function clearSlack(d: SlackDeps): Promise<Reply> {
  const cfg = loadConfig({ root: d.root });
  const names = [secretTemplateName(cfg.slack?.botToken), secretTemplateName(cfg.slack?.appToken)].filter((n): n is string => !!n);
  try {
    saveConfigLayers(
      (profile, local) => {
        delete (profile as Record<string, any>).slack;
        delete (local as Record<string, any>).slack;
      },
      { root: d.root },
    );
  } catch (err) {
    if (err instanceof ConfigError) return bad("the config would be invalid — nothing was removed", fieldErrors(err.problems));
    throw err;
  }
  for (const name of new Set(names)) deleteSecret({ root: d.root, env: envOf(d) }, name);
  d.log?.("Slack settings removed");
  await changed(d);
  return { status: 200, body: { ok: true, ...describe(d, loadConfig({ root: d.root })) } };
}

/**
 * Sign in to Slack and resolve the user (slack/probe.ts). A token or a user
 * in the body is used instead of the stored one, so the form can be tested
 * before it is saved; nothing is stored either way.
 */
export async function testSlack(d: SlackDeps, body: unknown): Promise<Reply> {
  const b = isObject(body) ? body : {};
  const env = envOf(d);
  const s = resolveSlackSettings({ root: d.root, env, legacyFile: d.legacyFile });
  const typed = (key: "botToken" | "appToken"): string | undefined => (typeof b[key] === "string" && b[key].trim() ? b[key].trim() : undefined);
  const input = { botToken: typed("botToken") ?? s.botToken, appToken: typed("appToken") ?? s.appToken, userId: s.userId, userEmail: s.userEmail };
  let userTyped = false;
  if (typeof b.user === "string" && b.user.trim()) {
    userTyped = true;
    const t = b.user.trim();
    // Passed on as typed: the probe says what is wrong with it.
    if (EMAIL_RE.test(t)) Object.assign(input, { userId: undefined, userEmail: t });
    else Object.assign(input, { userId: t, userEmail: undefined });
  }
  let apiBase: string;
  try {
    apiBase = slackApiBase(env);
  } catch (err) {
    return { status: 500, body: { ok: false, error: (err as Error).message } };
  }
  const result: ProbeResult = await probeSlack(input, { apiBase, fetchImpl: d.fetchImpl });
  d.log?.(`Slack settings tested: ${result.ok ? "ok" : `failed (${result.checks.filter((c) => !c.ok).map((c) => c.error ?? c.step).join(", ")})`}`);
  return {
    status: 200,
    body: {
      ...result,
      /** Which value each step used: what was typed into the form, or the one in effect (and where that comes from). */
      used: {
        botToken: typed("botToken") ? "typed" : s.sources.botToken,
        appToken: typed("appToken") ? "typed" : s.sources.appToken,
        user: userTyped ? "typed" : s.sources.user,
      },
    },
  };
}

/**
 * Take a legacy slack/.env into the settings: its tokens go into the secret
 * store, its user into the block. The file is left as it is — the answer
 * says it can be removed.
 */
export async function importSlackEnv(d: SlackDeps): Promise<Reply> {
  const { file, exists, vars } = readLegacyFile(envOf(d), d.legacyFile);
  if (!exists) return { status: 404, body: { ok: false, error: `there is no legacy settings file (${file})` } };
  const real = (k: string): string | undefined => (vars[k] && !/REPLACE-ME/.test(vars[k]) ? vars[k].trim() : undefined);
  const change: Change = {};
  const errors: Array<{ path: string; message: string }> = [];
  for (const key of ["botToken", "appToken"] as const) {
    const v = real(SLACK_ENV[key]);
    if (v === undefined) continue;
    const problem = tokenProblem(v, key);
    if (problem) errors.push({ path: `slack.${key}`, message: `${SLACK_ENV[key]} in the file: ${problem}` });
    else change[key] = v;
  }
  const id = real(SLACK_ENV.userId);
  const email = real(SLACK_ENV.userEmail);
  if (id || email) {
    const u = userOf(id ?? email);
    if (typeof u === "string") errors.push({ path: "slack.user", message: `${id ? SLACK_ENV.userId : SLACK_ENV.userEmail} in the file: ${u}` });
    else change.user = u;
  }
  if (errors.length) return bad("the legacy file holds values that cannot be stored — nothing was imported", errors);
  const imported = [change.botToken !== undefined ? "bot token" : "", change.appToken !== undefined ? "app-level token" : "", change.user !== undefined ? "user" : ""].filter(Boolean);
  if (!imported.length) return bad(`the legacy file (${file}) sets no Slack token and no user — there is nothing to import`);
  try {
    const failed = store(d, change);
    if (failed) return failed;
  } catch (err) {
    if (err instanceof ConfigError) return bad("the config would be invalid — nothing was imported", fieldErrors(err.problems));
    throw err;
  }
  const slackKeys = new Set<string>(Object.values(SLACK_ENV));
  const others = Object.keys(vars).filter((k) => !slackKeys.has(k));
  d.log?.(`legacy Slack settings imported (${imported.join(", ")})`);
  await changed(d);
  return {
    status: 200,
    body: {
      ok: true,
      imported,
      file,
      note: others.length
        ? `Imported: ${imported.join(", ")}. The file was not changed. It also sets ${others.join(", ")} — not Slack settings; they are still read from the file. Remove the Slack lines from it, or move those to the environment and delete the file.`
        : `Imported: ${imported.join(", ")}. The file was not changed; everything in it is now in the swarm's settings, so it can be removed (${file}).`,
      ...describe(d, loadConfig({ root: d.root })),
    },
  };
}

export function heartbeat(d: SlackDeps, body: unknown): Reply {
  const report = reportOf(body, nowOf(d));
  if (!report) return bad(`send the bot's status: { state: ${BOT_STATES.join(" | ")}, … }`);
  const prev = d.status.get();
  d.status.set(report);
  if (!prev || prev.state !== report.state || prev.lastError !== report.lastError) d.log?.(`bot ${report.state}${report.lastError ? `: ${report.lastError}` : ""}`);
  return { status: 200, body: { ok: true } };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerSlack(app: FastifyInstance, d: SlackDeps): Promise<void> {
  const send = async (reply: { code: (n: number) => unknown }, r: Reply | Promise<Reply>) => {
    const res = await r;
    reply.code(res.status);
    return res.body;
  };
  /** A config that cannot be loaded is a 500 with its problems, as on /api/config. */
  const guarded = (fn: () => Reply | Promise<Reply>): Promise<Reply> =>
    Promise.resolve()
      .then(fn)
      .catch((err) => {
        if (err instanceof ConfigError) return { status: 500, body: { ok: false, error: err.message, problems: err.problems } };
        throw err;
      });

  app.get("/api/slack", (_req, reply) => send(reply, guarded(() => slackView(d))));
  app.put("/api/slack", (req, reply) => send(reply, guarded(() => saveSlack(d, req.body))));
  app.delete("/api/slack", (_req, reply) => send(reply, guarded(() => clearSlack(d))));
  app.post("/api/slack/test", (req, reply) => send(reply, guarded(() => testSlack(d, req.body))));
  app.post("/api/slack/import", (_req, reply) => send(reply, guarded(() => importSlackEnv(d))));
  app.post("/api/slack/heartbeat", (req, reply) => send(reply, guarded(() => heartbeat(d, req.body))));
}
