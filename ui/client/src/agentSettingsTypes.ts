/** UI mirror of ui/server/agent-settings.ts. */
import { BASE } from "./api";

export interface Stats {
  runs: number;
  measured: number;
  failed: number;
  budgetStops: number;
  costUsd: number;
  avgCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRatio: number;
  avgCacheWritePerRun: number;
  avgOutputPerRun: number;
  avgDurationMs: number;
  lastRunAt?: string;
  models: string[];
}

export type Severity = "high" | "medium" | "low";

export interface AgentSummary {
  name: string;
  description: string;
  model: string | null;
  family: string;
  effort: string;
  budgetUsd: number;
  tools: number;
  toolGroups: Array<{ group: string; count: number }>;
  promptTokens: number;
  version: string;
  mtime: string;
  hasDefinition: boolean;
  stats: Stats;
  insightCount: number;
  topInsight: string | null;
  topSeverity: Severity | null;
}

export interface SettingsPayload {
  since: string;
  agents: AgentSummary[];
  global: {
    stats: Stats;
    promptTokens: number;
    params: Array<{ param: string; label: string; agents: number; occurrences: number }>;
  };
}

export interface Insight {
  code: string;
  severity: Severity;
  title: string;
  detail: string;
  savingUsd?: number;
}

export interface Policy {
  family: string;
  model: string;
  budget: { value: number; source: string };
  effort: { value: string; source: string };
  fallbackModel: string | null;
  mcpServers: string[];
  /** Capabilities of a run without an agent definition. */
  capabilities?: string[];
  /** Capabilities it asks for that no enabled connector provides. */
  missingCapabilities?: string[];
  /** Servers its tool list names that are not an enabled connector. */
  unconnectedServers?: string[];
  agentMode: boolean;
  args: string[];
  version: string | null;
  /** How the run's tools are restricted on this harness, when weaker than a per-tool allowlist. */
  isolation?: { level: "per-tool" | "connector-tools" | "server-set" | "none"; note: string };
  /** Sandbox / approval settings the permission policy maps to. */
  guard?: string[];
  /** Who enforces the cost cap. */
  budgetEnforcedBy?: "harness" | "engine";
  timeoutMinutes?: number;
  /** What the engine cannot enforce or compute for this agent on this harness. */
  warnings?: string[];
}

/** Which harness runs the agent, and why. */
export interface HarnessChoice {
  id: string;
  displayName: string;
  /** false = its CLI is not installed: a launch would fail. */
  available: boolean;
  /** The configured order, before anything is skipped. */
  chain: string[];
  /** What a transient failure falls back to, in order. */
  fallbacks: string[];
  skipped: Array<{ harness: string; reason: string }>;
  refusal?: string;
  source: string;
  capabilities: Record<string, boolean>;
}

export interface VersionRow {
  version: string;
  savedAt: string;
  note?: string;
  source: "saved" | "baseline" | "restored";
  current: boolean;
  stats: Stats;
}

export interface AgentDetail {
  name: string;
  description: string;
  file: string;
  raw: string;
  body: string;
  frontmatter: Record<string, string>;
  model: string | null;
  tools: string[];
  toolGroups: Array<{ group: string; tools: string[] }>;
  toolUse: { runsScanned: number; counts: Record<string, number> };
  promptTokens: number;
  bodyTokens: number;
  version: string;
  mtime: string;
  policy: Policy;
  /** The harness the policy is for. Absent from an older server. */
  harnessChoice?: HarnessChoice;
  stats: Stats;
  versions: VersionRow[];
  untrackedStats: Stats | null;
  git: Array<{ commit: string; date: string; subject: string }>;
  insights: Insight[];
  literals: Array<{ code: string; label: string; param: string; count: number }>;
  /** Canonical definition fields (harness-neutral). */
  pack: string | null;
  tier: string;
  stages: string[];
  job: string | null;
  abilities: string[];
  capabilities: { required: string[]; optional: string[] };
  onMissing: string;
  /** What each registered harness runs for this definition with the current config. */
  rendered: Record<string, RenderedAgentFile | null>;
  /** The generic render: one system prompt with harness-neutral tool ids. */
  inline: { prompt: string; problems: string[] };
}

export interface RenderedAgentFile {
  id: string;
  file?: string;
  content: string;
  tools: string[];
  model?: string;
  version: string;
  missingRequired: string[];
  missingOptional: string[];
  problems: string[];
}

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body?.error ? String(body.error) : `${res.status} ${res.statusText}`);
  return body;
}

const API = `${BASE}/api/agent-settings`;

export const fetchSettings = async (): Promise<SettingsPayload> => json(await fetch(API));
export const fetchAgent = async (name: string): Promise<AgentDetail> => json(await fetch(`${API}/${encodeURIComponent(name)}`));
export const fetchVersion = async (name: string, v: string): Promise<{ version: string; content: string; source: string }> =>
  json(await fetch(`${API}/${encodeURIComponent(name)}/versions/${encodeURIComponent(v)}`));
export const saveAgent = async (name: string, content: string, note?: string): Promise<{ ok: boolean; version: string; unchanged?: boolean }> =>
  json(await fetch(`${API}/${encodeURIComponent(name)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ content, note }) }));
export const restoreAgent = async (name: string, version: string): Promise<{ ok: boolean; version: string }> =>
  json(await fetch(`${API}/${encodeURIComponent(name)}/restore`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version }) }));
export const patchLaunch = async (name: string, patch: { effort?: string | null; budgetUsd?: number | null }): Promise<{ ok: boolean }> =>
  json(await fetch(`${API}/${encodeURIComponent(name)}/launch`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }));

export const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(1)}` : `$${n.toFixed(2)}`);
export const ktok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${Math.round(n)}`);
export const pct = (r: number) => `${Math.round(r * 100)}%`;

/** Minimal line diff (LCS) — enough for agent files of a few hundred lines. */
export function lineDiff(a: string, b: string): Array<{ op: " " | "-" | "+"; text: string }> {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = x.length;
  const m = y.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: Array<{ op: " " | "-" | "+"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ op: " ", text: x[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "-", text: x[i++] });
    else out.push({ op: "+", text: y[j++] });
  }
  while (i < n) out.push({ op: "-", text: x[i++] });
  while (j < m) out.push({ op: "+", text: y[j++] });
  return out;
}
