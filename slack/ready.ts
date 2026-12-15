/**
 * Whether the bot's process can be started: the answer the start script
 * acts on (engine/module-processes.ts). Ready = both tokens and the user are
 * set — in the environment, in Settings → Slack, or in a legacy slack/.env.
 * `missing` says what to set, never a value.
 */
import type { ReadinessContext } from "../engine/module-processes.js";
import type { ProcessReadiness } from "../engine/modules.js";
import { resolveSlackSettings } from "./settings.js";

export function processReadiness(ctx: ReadinessContext): ProcessReadiness {
  const s = resolveSlackSettings({ root: ctx.root, env: ctx.env, config: ctx.config });
  return { ready: s.complete, missing: s.missing };
}
