/**
 * Where the Slack bot's settings come from, in one place — read by the bot
 * (index.ts), by the start script's readiness check (ready.ts) and by the
 * control panel's Slack routes (ui/server/slack.ts).
 *
 * Each of the four settings is taken from the first place that has it:
 *
 *   1. the environment:  SLACK_BOT_TOKEN, SLACK_APP_TOKEN, SLACK_USER_ID,
 *                        SLACK_USER_EMAIL — they win over everything else;
 *   2. the swarm config: the `slack` block (Settings → Slack). The two tokens
 *                        are `${secret:NAME}` references to the swarm's secret
 *                        store, resolved here at the moment they are used;
 *   3. the legacy file:  `slack/.env` in the checkout (how the bot was set up
 *                        before it had settings). Still read, so an
 *                        installation that has one keeps working.
 *
 * Token values are returned to the caller only. Nothing here logs, and what
 * is reported about a setting — where it comes from, what is missing — never
 * holds a value.
 *
 * Node built-ins and engine/config.ts only.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, resolveSecretRef, secretTemplateName, type Env, type SwarmConfig } from "../engine/config.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The environment variables that win over the stored settings. */
export const SLACK_ENV = { botToken: "SLACK_BOT_TOKEN", appToken: "SLACK_APP_TOKEN", userId: "SLACK_USER_ID", userEmail: "SLACK_USER_EMAIL" } as const;
/** The names the control panel stores the two tokens under in the swarm's secret store. */
export const SLACK_SECRETS = { botToken: "slack-bot", appToken: "slack-app" } as const;
/** Where the legacy file is, when it is not `slack/.env` of the checkout. */
export const LEGACY_FILE_ENV = "SWARM_SLACK_ENV_FILE";
/**
 * TEST ONLY. The address the Slack Web API is called at instead of
 * https://slack.com/api, so tests can run against a local fake. Only a
 * loopback address is accepted: the tokens are sent to whatever this names.
 */
export const TEST_API_BASE_ENV = "SWARM_SLACK_API_BASE";
export const SLACK_API_BASE = "https://slack.com/api";

export const MEMBER_ID_RE = /^[UW][A-Z0-9]{6,}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

/** Where a setting's value comes from. */
export type SettingSource = "environment" | "settings" | "file" | "none";

export interface SlackSettings {
  botToken?: string;
  appToken?: string;
  userId?: string;
  userEmail?: string;
  sources: { botToken: SettingSource; appToken: SettingSource; user: SettingSource };
  /** What is missing or malformed, in words. Never a value. */
  missing: string[];
  /** Both tokens and the user are there and well-formed. */
  complete: boolean;
}

export interface SlackSettingsOptions {
  /** The data directory (contains `.swarm/`). */
  root: string;
  env?: Env;
  config?: SwarmConfig;
  /** The legacy file; default: SWARM_SLACK_ENV_FILE, else `slack/.env` of the checkout. */
  legacyFile?: string;
}

/** Parse KEY=VALUE lines; supports quotes and `#` comments. */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v;
  }
  return out;
}

export function legacyFilePath(env: Env = process.env, legacyFile?: string): string {
  return legacyFile ?? (env[LEGACY_FILE_ENV]?.trim() || path.join(HERE, ".env"));
}

/** The variables of the legacy file; empty when there is none. */
export function readLegacyFile(env: Env = process.env, legacyFile?: string): { file: string; exists: boolean; vars: Record<string, string> } {
  const file = legacyFilePath(env, legacyFile);
  try {
    return { file, exists: true, vars: parseDotEnv(fs.readFileSync(file, "utf8")) };
  } catch {
    return { file, exists: false, vars: {} };
  }
}

/** A real value, not the placeholder of `.env.example`. */
const filled = (v: string | undefined): string | undefined => (v && !/REPLACE-ME/.test(v) ? v : undefined);

/** The Slack bot's settings as they are in effect now. Never throws: what cannot be read is reported as missing. */
export function resolveSlackSettings(opts: SlackSettingsOptions): SlackSettings {
  const env = opts.env ?? process.env;
  const legacy = readLegacyFile(env, opts.legacyFile).vars;
  const notes: string[] = [];
  let cfg: SwarmConfig | undefined = opts.config;
  if (!cfg) {
    try {
      cfg = loadConfig({ root: opts.root });
    } catch {
      notes.push("the swarm config cannot be read");
    }
  }
  const block = cfg?.slack ?? {};

  /** A token from the config: the secret its `${secret:NAME}` names, read now. */
  const stored = (template: string | undefined, earlierName: string, what: string): string | undefined => {
    // Before the bot had a block of its own, its tokens could be the secrets "slackBotToken" / "slackAppToken".
    const name = secretTemplateName(template) ?? (cfg && Object.hasOwn(cfg.secrets, earlierName) ? earlierName : undefined);
    if (!name || !cfg) return undefined;
    const ref = Object.hasOwn(cfg.secrets, name) ? cfg.secrets[name] : undefined;
    if (ref === undefined) {
      notes.push(`${what}: the secret "${name}" is not set`);
      return undefined;
    }
    try {
      return resolveSecretRef(ref, { root: opts.root, env });
    } catch {
      notes.push(`${what}: the secret "${name}" cannot be read`);
      return undefined;
    }
  };

  const pick = (fromEnv: string | undefined, fromSettings: string | undefined, fromFile: string | undefined): { value?: string; source: SettingSource } =>
    fromEnv ? { value: fromEnv, source: "environment" } : fromSettings ? { value: fromSettings, source: "settings" } : fromFile ? { value: fromFile, source: "file" } : { source: "none" };

  const bot = pick(filled(env[SLACK_ENV.botToken]), stored(block.botToken, "slackBotToken", "the bot token"), filled(legacy[SLACK_ENV.botToken]));
  const app = pick(filled(env[SLACK_ENV.appToken]), stored(block.appToken, "slackAppToken", "the app-level token"), filled(legacy[SLACK_ENV.appToken]));

  // The user is one setting with two spellings: whichever place has either of them decides both.
  const users: Array<{ id?: string; email?: string; source: SettingSource }> = [
    { id: env[SLACK_ENV.userId]?.trim(), email: env[SLACK_ENV.userEmail]?.trim(), source: "environment" },
    { id: block.user?.id, email: block.user?.email, source: "settings" },
    { id: legacy[SLACK_ENV.userId]?.trim(), email: legacy[SLACK_ENV.userEmail]?.trim(), source: "file" },
  ];
  const user = users.find((u) => u.id || u.email) ?? { source: "none" as SettingSource };

  const missing: string[] = [];
  if (!bot.value) missing.push("the bot token (xoxb-…)");
  else if (!bot.value.startsWith("xoxb-")) missing.push(`the bot token does not start with xoxb-${bot.value.startsWith("xapp-") ? " (it looks like the app-level token)" : ""}`);
  if (!app.value) missing.push("the app-level token (xapp-…)");
  else if (!app.value.startsWith("xapp-")) missing.push(`the app-level token does not start with xapp-${app.value.startsWith("xoxb-") ? " (it looks like the bot token)" : ""}`);
  if (!user.id && !user.email) missing.push("the Slack user who may use the bot (member id or email)");
  else if (user.id && !MEMBER_ID_RE.test(user.id)) missing.push("the member id must look like U012ABCDEF");
  else if (!user.id && user.email && !EMAIL_RE.test(user.email)) missing.push("the user's email is not an email address");
  // A secret that is named but cannot be read is only worth saying when nothing else filled the gap.
  if (missing.length) missing.push(...notes);

  return {
    ...(bot.value ? { botToken: bot.value } : {}),
    ...(app.value ? { appToken: app.value } : {}),
    ...(user.id ? { userId: user.id } : {}),
    ...(!user.id && user.email ? { userEmail: user.email } : {}),
    sources: { botToken: bot.source, appToken: app.source, user: user.source },
    missing,
    complete: missing.length === 0,
  };
}

/** Two readings of the settings are the same connection. Compared in memory only. */
export function sameSettings(a: SlackSettings, b: SlackSettings): boolean {
  return a.botToken === b.botToken && a.appToken === b.appToken && a.userId === b.userId && a.userEmail === b.userEmail && a.complete === b.complete;
}

/** Where the Slack Web API is called. https://slack.com/api, unless a test points it at a local fake (TEST_API_BASE_ENV). */
export function slackApiBase(env: Env = process.env): string {
  const v = env[TEST_API_BASE_ENV]?.trim();
  if (!v) return SLACK_API_BASE;
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/[^\s]*)?$/.test(v)) throw new Error(`${TEST_API_BASE_ENV} is for tests and only takes a loopback address (http://127.0.0.1:<port>)`);
  return v.replace(/\/+$/, "");
}

/** Strip anything token-shaped from a string before it is logged or sent anywhere. */
export function redact(s: string): string {
  return s.replace(/xox[abposr]-[A-Za-z0-9-]+/g, "xox?-[redacted]").replace(/xapp-[A-Za-z0-9-]+/g, "xapp-[redacted]");
}
