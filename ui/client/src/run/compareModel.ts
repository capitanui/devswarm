/**
 * Two runs side by side: how long each took, what each used and cost, and
 * which tools each called. Pure: two traces in, rows out.
 *
 * A figure that is unknown or covers only part of a run is said to be so,
 * and no difference is worked out from it.
 */
import { fmtCost, fmtMs, fmtTokens } from "./format";
import { summarise, type RunRecordLike, type RunSummary } from "./summary";
import { buildTree, type TraceState } from "./traceModel";
import { facets } from "./traceSearch";

export interface RunFigures {
  runId: string;
  summary: RunSummary;
  tools: { name: string; calls: number; errors: number }[];
}

export function figuresOf(state: TraceState, record?: RunRecordLike, now?: number): RunFigures {
  const tree = buildTree(state);
  return { runId: state.runId, summary: summarise(state, tree, record, now), tools: facets(tree).tools };
}

export interface CompareRow {
  id: string;
  label: string;
  a: string;
  b: string;
  /** B against A: "+12%", "−3 (−25%)", or "" when it cannot be said. */
  delta: string;
  /** Which way B went against A. */
  trend: "up" | "down" | "same" | "none";
}

export interface ToolRow {
  name: string;
  a: number;
  b: number;
  aErrors: number;
  bErrors: number;
  /** Share of each run's calls, 0–100, for the bars. */
  aShare: number;
  bShare: number;
}

export interface Comparison {
  sameAgent: boolean;
  rows: CompareRow[];
  tools: ToolRow[];
  /** What keeps the two from being compared like for like. */
  notes: string[];
}

function delta(a: number | undefined, b: number | undefined, fmt: (n: number) => string): Pick<CompareRow, "delta" | "trend"> {
  if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return { delta: "", trend: "none" };
  const d = b - a;
  if (d === 0) return { delta: "same", trend: "same" };
  const pct = a !== 0 ? ` (${d > 0 ? "+" : "−"}${Math.abs(Math.round((d / a) * 100))}%)` : "";
  return { delta: `${d > 0 ? "+" : "−"}${fmt(Math.abs(d))}${pct}`, trend: d > 0 ? "up" : "down" };
}

const known = (s: RunSummary): number | undefined => (s.cost === "known" ? s.costUsd : undefined);
const usd = (n: number): string => (n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);

export function compareRuns(a: RunFigures, b: RunFigures): Comparison {
  const A = a.summary;
  const B = b.summary;
  const row = (id: string, label: string, av: string, bv: string, d: Pick<CompareRow, "delta" | "trend">): CompareRow => ({ id, label, a: av, b: bv, ...d });
  const tok = (s: RunSummary, k: "input" | "output" | "cacheRead" | "cacheWrite") => s.tokens?.[k];
  const rows: CompareRow[] = [
    row("status", "Status", A.status, B.status, { delta: "", trend: "none" }),
    row("harness", "Harness", A.harness ?? "not named", B.harness ?? "not named", { delta: "", trend: "none" }),
    row("model", "Model", A.model ?? "not named", B.model ?? "not named", { delta: "", trend: "none" }),
    row("duration", "Duration", fmtMs(A.durationMs), fmtMs(B.durationMs), A.live || B.live ? { delta: "", trend: "none" } : delta(A.durationMs, B.durationMs, (n) => fmtMs(n))),
    row("tokens", "Tokens", A.tokenTotal !== undefined ? fmtTokens(A.tokenTotal) : "not reported", B.tokenTotal !== undefined ? fmtTokens(B.tokenTotal) : "not reported", delta(A.tokenTotal, B.tokenTotal, fmtTokens)),
    ...(["input", "output", "cacheRead", "cacheWrite"] as const).map((k) => {
      const label = k === "input" ? "Input tokens" : k === "output" ? "Output tokens" : k === "cacheRead" ? "Cache read" : "Cache write";
      return row(k, label, fmtTokens(tok(A, k)), fmtTokens(tok(B, k)), delta(tok(A, k), tok(B, k), fmtTokens));
    }),
    row("cost", "Cost", fmtCost(A.costUsd, A.cost === "none" ? "unknown" : A.cost), fmtCost(B.costUsd, B.cost === "none" ? "unknown" : B.cost), delta(known(A), known(B), usd)),
    row("turns", "Turns", String(A.turns), String(B.turns), delta(A.turns, B.turns, String)),
    row("toolCalls", "Tool calls", String(A.toolCalls), String(B.toolCalls), delta(A.toolCalls, B.toolCalls, String)),
    row("toolErrors", "Failed tool calls", String(A.toolErrors), String(B.toolErrors), delta(A.toolErrors, B.toolErrors, String)),
  ];
  const names = [...new Set([...a.tools, ...b.tools].map((t) => t.name))];
  const of = (f: RunFigures, name: string) => f.tools.find((t) => t.name === name) ?? { name, calls: 0, errors: 0 };
  const total = (f: RunFigures) => f.tools.reduce((n, t) => n + t.calls, 0) || 1;
  const tools: ToolRow[] = names
    .map((name) => {
      const x = of(a, name);
      const y = of(b, name);
      return { name, a: x.calls, b: y.calls, aErrors: x.errors, bErrors: y.errors, aShare: Math.round((x.calls / total(a)) * 100), bShare: Math.round((y.calls / total(b)) * 100) };
    })
    .sort((x, y) => y.a + y.b - (x.a + x.b) || x.name.localeCompare(y.name));
  const notes: string[] = [];
  const sameAgent = A.agent === B.agent;
  if (!sameAgent) notes.push(`These are runs of different agents (${A.agent} and ${B.agent}).`);
  if (A.live || B.live) notes.push("A run is still going: its figures are those so far.");
  if (A.cost !== "known" || B.cost !== "known") notes.push("A cost is unknown or covers only part of a run, so no cost difference is given.");
  if ((A.harness ?? "") !== (B.harness ?? "")) notes.push("The runs used different harnesses, which count turns and report cost differently.");
  return { sameAgent, rows, tools, notes };
}

/** The other runs of the same agent, newest first: what a run can be compared with. */
export function comparable<T extends { id: string; agent?: string; agentName?: string; name?: string; status?: string; startedAt?: string }>(run: T | undefined, all: T[]): T[] {
  if (!run) return [];
  const who = (r: T) => r.agent ?? r.agentName ?? (r.name ?? "").split(":")[0];
  const seen = new Set<string>([run.id]);
  return all
    .filter((r) => {
      if (seen.has(r.id) || who(r) !== who(run)) return false;
      seen.add(r.id);
      return true;
    })
    .sort((x, y) => (y.startedAt ?? "").localeCompare(x.startedAt ?? ""));
}

export const traceExportUrl = (runId: string, blobs = false): string => `/api/runs/${encodeURIComponent(runId)}/trace/export${blobs ? "?blobs=1" : ""}`;
