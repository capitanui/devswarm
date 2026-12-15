/**
 * Fixture traces for the run page's tests: the fixture logs of both
 * harnesses, through the harness adapters and the server's trace builder —
 * the events the server would send — so the client's code is tested on what
 * the server really produces, not on a copy written by hand.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { claudeCodeAdapter, codexAdapter, type HarnessAdapter } from "../../ui/server/harness/index.ts";
import { TraceBuilder, makeRedactor, payloadMaker, type TraceEvent as ServerEvent } from "../../ui/server/trace.ts";
import type { TraceEvent } from "../../ui/client/src/run/traceTypes.ts";

const FIXTURES = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "fixtures");
export const START = "2026-03-01T09:00:00.000Z";
export const PRICES: Record<string, { input: number; output: number; cachedInput?: number; cacheWrite?: number }> = {
  "claude-opus-4-5": { input: 10, cachedInput: 1, output: 50, cacheWrite: 12.5 },
  "claude-sonnet-4-5": { input: 3, cachedInput: 0.3, output: 15, cacheWrite: 3.75 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

export { claudeCodeAdapter, codexAdapter };

export interface BuildOptions {
  /** Stop after this many log lines and leave the run open: a live run seen part-way. */
  lines?: number;
  prompt?: string;
}

/**
 * The trace events of a fixture log, numbered from 1, every line one second
 * after the one before. `status` null = the run is still going (no run.ended).
 * The server's events are returned as the client's type: the assignment is
 * the check that the two descriptions of the trace agree.
 */
export function traceOf(adapter: HarnessAdapter, file: string, status: string | null, opts: BuildOptions = {}): TraceEvent[] {
  const logFile = path.join(FIXTURES, file);
  const b = new TraceBuilder({
    run: { id: "r1", harness: adapter.id, startedAt: START, agent: "feature-analyst", agentName: "FeatureAnalyst", kind: "step", label: "Lifecycle Step", target: { type: "feature", key: "DEMO-12" }, stage: "analyzing", budgetUsd: 5 },
    launch: { prompt: opts.prompt ?? "Analyse DEMO-12 and write the analysis.", tools: ["Bash", "Read"], connectors: ["tracker"] },
    usageScope: adapter.usageScope ?? "message",
    reportsCost: adapter.capabilities.reportsCost,
    parseToolId: (n) => adapter.parseToolId(n),
    priceFor: (m) => (m && Object.hasOwn(PRICES, m) ? PRICES[m] : undefined),
    payload: payloadMaker(makeRedactor((s) => s), () => "1"),
    text: (s) => s,
  });
  let lines = fs.readFileSync(logFile, "utf8").split("\n");
  if (opts.lines !== undefined) lines = lines.slice(0, opts.lines);
  lines.forEach((l, i) => b.pushLine(i + 1, adapter.parseLine(l), { ts: new Date(Date.parse(START) + (i + 1) * 1000).toISOString(), source: "observed" }));
  if (status !== null) {
    const usage = adapter.readUsage(logFile);
    const end = new Date(Date.parse(START) + 60_000).toISOString();
    b.finish({ status, endedAt: end, ...(usage ? { usage } : {}) }, { ts: end, source: "observed" });
  }
  const numbered: ServerEvent[] = b.flush().map((e, i) => ({ ...e, seq: i + 1 }) as ServerEvent);
  const asClient: TraceEvent[] = numbered;
  return asClient;
}
