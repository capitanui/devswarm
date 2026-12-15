/** Cost Explorer — row shape of GET /api/runs/usage/series and the explorer's own filter model. */

export type CostKind = "step" | "ask" | "directive" | "tracker-sync" | "job";

export interface CostModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface CostTarget {
  /** As a run's target (runTypes.ts): a module's own kind of item is any other string. */
  type: "feature" | "pr" | "pool" | "global" | (string & {});
  key?: string;
}

/** One finished run that reported usage. Server returns them oldest first. */
export interface CostRow {
  id: string;
  startedAt: string;
  endedAt?: string;
  /** kebab-case agent id, e.g. "my-prs-sync" */
  agent?: string;
  /** PascalCase display name, e.g. "MyPrsSync" */
  agentName: string;
  /** Title Case action */
  label: string;
  kind: CostKind | string;
  status: string;
  target?: CostTarget;
  models: string[];
  costUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns?: number;
  durationMs?: number;
  byModel: Record<string, CostModelUsage>;
  /** Parsed startedAt (ms), added client-side. */
  t: number;
}

export interface CostSeriesPayload {
  since: string | null;
  runs: Omit<CostRow, "t">[];
}

export type Period = "24h" | "7d" | "30d" | "all";
export type Metric = "usd" | "tokens";

export interface CostFilters {
  period: Period;
  agents: string[];
  models: string[];
  kinds: string[];
  q: string;
  metric: Metric;
}

export const DEFAULT_FILTERS: CostFilters = {
  period: "7d",
  agents: [],
  models: [],
  kinds: [],
  q: "",
  metric: "usd",
};

/** A plotted series: one of the top agents, "Other", or the total. */
export interface SeriesDef {
  key: string;
  label: string;
  /** CSS color expression (a var()). */
  color: string;
  shape: Shape;
  /** 0..2 for the colored agents, -1 for Other/Total. */
  slot: number;
  isTotal?: boolean;
  isOther?: boolean;
}

export type Shape = "circle" | "square" | "diamond" | "triangle" | "line";
