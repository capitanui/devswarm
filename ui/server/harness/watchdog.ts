/**
 * Engine-side limits of a run, for what a harness does not enforce itself:
 *
 *   - a cost cap: the run's cost is computed from the tokens the harness has
 *     reported so far and a price table (./cost.ts); past the budget the run
 *     is stopped. For a harness that reports usage only when a turn
 *     completes, the adapter estimates the open turn from the log
 *     (`estimateUsage`), and the reason then says "estimated";
 *   - a wall-clock limit, which bounds a run whatever it reports.
 *
 * Both end a run as `failed` with the reason and mark its record
 * (`limitStop`): a deliberate stop, not an interruption. Nothing takes such
 * a run over — no fallback harness, and the recovery sweeper fails its
 * feature instead of resuming into the same limit (../recovery.ts).
 *
 * Pure: the registry (../runs.ts) calls `checkLimits` for every running run
 * on its timer and does the stopping.
 */
import type { LimitKind, RunUsage } from "./types.ts";

export interface LimitedRun {
  startedAt: string;
  /** Cost cap in USD. */
  budgetUsd?: number;
  /** The engine enforces the cap (the harness has none). */
  engineBudget?: boolean;
  /** Wall-clock limit in ms. */
  timeoutMs?: number;
}

export interface LimitBreach {
  kind: LimitKind;
  reason: string;
}

const usd = (n: number): string => "$" + n.toFixed(n < 1 ? 4 : 2);

/** The limit a running run has passed, or null. `usage` is what its log reports so far (only read when a budget applies). */
export function checkLimits(run: LimitedRun, now: number, usage: () => RunUsage | undefined): LimitBreach | null {
  if (run.timeoutMs && run.timeoutMs > 0) {
    const started = Date.parse(run.startedAt);
    if (!Number.isNaN(started) && now - started > run.timeoutMs) {
      const minutes = Math.round(run.timeoutMs / 6000) / 10;
      return { kind: "timeout", reason: `stopped after ${minutes} min (wall-clock limit) — raise runs.timeoutMinutes in the config if this run needs longer` };
    }
  }
  if (run.engineBudget && run.budgetUsd && run.budgetUsd > 0) {
    const u = usage();
    const cost = u?.costUsd ?? 0;
    if (cost > run.budgetUsd) {
      return { kind: "budget", reason: `budget cap reached: ${u?.estimated ? "estimated" : "computed"} cost ${usd(cost)} exceeds ${usd(run.budgetUsd)} — raise runs.budgetsUsd in the config if this run needs more` };
    }
  }
  return null;
}
