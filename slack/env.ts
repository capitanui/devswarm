/**
 * The bot's settings and where it finds the swarm's server.
 *
 * The two Slack tokens and the user come from the environment, from the
 * swarm config's `slack` block (Settings → Slack; the tokens are kept in the
 * swarm's secret store) or from a legacy `slack/.env` — see ./settings.ts.
 * Tokens are validated by prefix and NEVER printed — use `redact()` whenever
 * something token-shaped could reach a log.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { serverEnv, type Env } from "../engine/config.js";
import { clientToken, serverUrl } from "../engine/server-config.js";
import { legacyFilePath, readLegacyFile, resolveSlackSettings, slackApiBase, type SlackSettings } from "./settings.js";

export { parseDotEnv, redact } from "./settings.js";

export interface SlackEnv {
  botToken: string; // xoxb-…
  appToken: string; // xapp-…
  userId?: string; // U…
  userEmail?: string;
  apiBase: string; // the swarm's UI server
  /** Bearer token for the UI server, read on each call (SWARM_API_TOKEN, else the server's token file). */
  apiToken: () => string | undefined;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The legacy settings file (still read when it exists). */
export const ENV_FILE = legacyFilePath();
/** The data directory (it holds `.swarm/`) — same rule as the server: SWARM_DATA_DIR, else its earlier name SWARM_ROOT, else the repo checkout. */
export const SWARM_ROOT = process.env.SWARM_DATA_DIR?.trim() || process.env.SWARM_ROOT || path.resolve(HERE, "..");

/** Where the swarm's server is and the token it wants: HOST/PORT (or SWARM_API) from the environment or the legacy file, else config `server`. */
export function swarmServer(env: Env = process.env, file?: string): { apiBase: string; apiToken: () => string | undefined } {
  const legacy = readLegacyFile(env, file).vars;
  const get = (k: string) => env[k] || legacy[k] || undefined;
  return {
    apiBase: serverUrl(serverEnv({ HOST: get("HOST"), PORT: get("PORT"), SWARM_API: get("SWARM_API") }, { root: SWARM_ROOT })),
    apiToken: () => clientToken(SWARM_ROOT, { SWARM_API_TOKEN: get("SWARM_API_TOKEN") }),
  };
}

/** The bot's Slack settings as they are in effect now (never throws; see `missing`). */
export function readSettings(file?: string): SlackSettings {
  return resolveSlackSettings({ root: SWARM_ROOT, env: process.env, legacyFile: file });
}

/** Where the Slack Web API is called (https://slack.com/api; a test may point it at a local fake). */
export const apiBaseOfSlack = (): string => slackApiBase(process.env);

/** The settings, complete — or an error that lists what is missing. */
export function loadEnv(file?: string): SlackEnv {
  const s = readSettings(file);
  if (!s.complete) {
    throw new Error(`The Slack bot's settings are incomplete:\n  - ${s.missing.join("\n  - ")}\nSet them in the control panel (Settings → Slack), or see slack/README.md.`);
  }
  return { botToken: s.botToken!, appToken: s.appToken!, userId: s.userId, userEmail: s.userEmail, ...swarmServer(process.env, file) };
}
