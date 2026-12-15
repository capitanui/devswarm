/**
 * Launch settings every harness adapter shares: the per-agent cost caps and
 * efforts, and the wall-clock limit of a run. What a harness does with them
 * (a flag of its own, or the engine's watchdog) is the adapter's business.
 */
import { agentIdForms } from "../../../engine/agents.ts";
import type { ModelTier, RunsConfig } from "../../../engine/config.ts";
import { moduleRunMetadata } from "../../../engine/modules.ts";

export type ModelFamily = "opus" | "sonnet" | "haiku";

const MODULE_RUNS = moduleRunMetadata();

/** Per-run cost cap in USD: ~3× the highest cost seen per agent in runs.json (2026-11-10). */
export const BUDGET_USD: Record<string, number> = {
  // Coordinator runs of before the server-side dispatch (kept for the policy view of old records).
  "swarm-orchestrator": 20,
  // The steps the server now runs one by one.
  "tracker-discovery": 4,
  "lifecycle-step": 25,
  "feature-implementer": 25,
  "testing-agent": 15,
  "release-tester": 15,
  "code-reviewer": 10,
  "directive-runner": 10,
  "feature-analyst": 8,
  "inquiry-answerer": 6,
  "pr-conflict-monitor": 5,
  "pr-manager": 5,
  "metrics-analyst": 5,
  // The agents of the installed optional modules (engine/modules.ts).
  ...MODULE_RUNS.budgetsUsd,
};
/** Cap for agents not listed above, by the model the run uses. */
export const BUDGET_BY_MODEL: Record<ModelFamily, number> = { haiku: 1, sonnet: 4, opus: 10 };
/**
 * Effort for leaf jobs only. Runs that dispatch subagents keep the default, so
 * the specialists they start aren't run at reduced effort.
 */
export const EFFORT: Record<string, string> = {
  "tracker-sync": "low",
  "pr-sync": "low",
  ...MODULE_RUNS.effort,
};

/** First value set for an agent under its id or an earlier id of it. */
export function byAgent<T>(map: Record<string, T> | undefined, agent: string): T | undefined {
  if (!map) return undefined;
  for (const id of agentIdForms(agent)) if (Object.hasOwn(map, id)) return map[id];
  return Object.hasOwn(map, agent) ? map[agent] : undefined;
}

/** The cap for agents not listed, by the tier the run uses (the same amounts as `BUDGET_BY_MODEL`). */
export const BUDGET_BY_TIER: Record<ModelTier, number> = { fast: BUDGET_BY_MODEL.haiku, standard: BUDGET_BY_MODEL.sonnet, reasoning: BUDGET_BY_MODEL.opus };

/** The cost cap of a run of `agent` and where it comes from. `fallback` is the cap for an agent with no entry anywhere. */
export function resolveBudget(cfg: RunsConfig, agent: string, fallback: { value: number; source: string }): { value: number; source: string } {
  const own = byAgent(cfg.budgetsUsd, agent);
  if (own !== undefined) return { value: own, source: "config runs.budgetsUsd" };
  const builtin = byAgent(BUDGET_USD, agent);
  if (builtin !== undefined) return { value: builtin, source: "built-in per-agent cap" };
  if (cfg.defaultBudgetUsd !== undefined) return { value: cfg.defaultBudgetUsd, source: "config runs.defaultBudgetUsd" };
  return fallback;
}

/** Wall-clock limit for a harness that has no cost cap of its own and no limit configured. */
export const DEFAULT_TIMEOUT_MINUTES_WITHOUT_CAP = 120;

/**
 * The wall-clock limit of a run of `agent` in ms, or undefined for none:
 * config `runs.timeoutMinutes.<agent>`, else `runs.defaultTimeoutMinutes`,
 * else none on a harness that caps cost itself and 120 minutes on one that
 * does not. 0 anywhere means "no limit".
 */
export function runTimeoutMs(cfg: RunsConfig, agent: string, harnessCapsCost: boolean): number | undefined {
  const minutes = byAgent(cfg.timeoutMinutes, agent) ?? cfg.defaultTimeoutMinutes ?? (harnessCapsCost ? 0 : DEFAULT_TIMEOUT_MINUTES_WITHOUT_CAP);
  return minutes > 0 ? Math.round(minutes * 60_000) : undefined;
}
