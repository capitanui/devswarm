/**
 * Earlier ids of agents that were renamed. Config (`workflow.stages`,
 * `runs.budgetsUsd`, …) and stored state (run records, feature logs) may
 * still use them. Kept here, with the other knowledge of old shapes.
 */
export const RENAMED_AGENTS: Record<string, string> = {
  "task-linear-creator": "task-tracker-creator",
};
