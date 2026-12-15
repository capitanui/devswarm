/**
 * Run traces (UI redesign, build step 1): the normalised event stream of a
 * run, built from the harness adapters' events for both harnesses.
 *
 *   1. the builder, on fixture logs: a finished Claude Code run, one that was
 *      cut off, one with sub-agents, one with per-message usage (computed
 *      cost against the reported total); a finished, a cut-off and a two-turn
 *      Codex run. Tool calls pair with their results, MCP tools name their
 *      connector, totals say when they are partial;
 *   2. the store, in a throwaway data directory: backfill from an existing
 *      log, the cursor, redaction and large payloads, a live run read
 *      incrementally, a restart in the middle of one, events the server adds
 *      itself, retention;
 *   3. the API handlers: a page, a blob, the server-sent stream;
 *   4. what a review found: a trace stays linear in the size of its log, a
 *      reader with a cursor of an earlier build is told to start over, a
 *      trace does not end before its run is recorded as ended, redaction
 *      by how a credential is written, a stream that waits for a slow
 *      reader, pages cut by size, log lines that name no tool.
 *
 * No harness is started and nothing outside the temporary directory is
 * touched. Run: npm test (or npx tsx tests/trace.test.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../engine/config.ts";
import { claudeCodeAdapter, codexAdapter, type HarnessAdapter, type RunUsage } from "../ui/server/harness/index.ts";
import { TraceBuilder, isCredentialKey, latestEvents, makeRedactor, maskCredentials, payloadMaker, type PendingTraceEvent, type TraceEvent } from "../ui/server/trace.ts";
import { TraceStore, type TracedRun } from "../ui/server/trace-store.ts";
import { parseRunLogFile } from "../ui/server/run-log.ts";
import { followTrace, lastStepLine, parseCursor, traceBlob, traceLastStep, tracePage, type LastStepCache } from "../ui/server/trace-routes.ts";
import { dataDir, useDataDir } from "./data-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-trace-")));
const root = path.join(tmp, "data");
const swarmDir = path.join(root, ".swarm");
fs.mkdirSync(path.join(swarmDir, "logs"), { recursive: true });
useDataDir(root);
void dataDir;

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

type Ev<T extends TraceEvent["type"]> = Extract<TraceEvent, { type: T }>;
const of = <T extends TraceEvent["type"]>(events: readonly (TraceEvent | PendingTraceEvent)[], type: T): Ev<T>[] => events.filter((e) => e.type === type) as Ev<T>[];

// ---------------------------------------------------------------------------
// 1. The builder
// ---------------------------------------------------------------------------

const PRICES = {
  "claude-opus-4-5": { input: 10, cachedInput: 1, output: 50, cacheWrite: 12.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};
const START = "2026-03-01T09:00:00.000Z";

interface Built {
  events: PendingTraceEvent[];
  usage: RunUsage | undefined;
}

/** A fixture log through an adapter and the builder, every line one second after the one before. */
function build(adapter: HarnessAdapter, file: string, status: string, opts: { prices?: Record<string, any>; reason?: string } = {}): Built {
  const logFile = path.join(FIXTURES, file);
  const usage = adapter.readUsage(logFile);
  const b = new TraceBuilder({
    run: { id: "r1", harness: adapter.id, startedAt: START, agent: "feature-analyst", agentName: "FeatureAnalyst", kind: "step", label: "Lifecycle Step", target: { type: "feature", key: "DEMO-12" }, stage: "analyzing", budgetUsd: 5 },
    usageScope: adapter.usageScope ?? "message",
    reportsCost: adapter.capabilities.reportsCost,
    parseToolId: (n) => adapter.parseToolId(n),
    priceFor: (m) => (m && opts.prices && Object.hasOwn(opts.prices, m) ? opts.prices[m] : undefined),
    payload: payloadMaker(makeRedactor((s) => s), () => "1"),
    text: (s) => s,
  });
  const lines = fs.readFileSync(logFile, "utf8").split("\n");
  lines.forEach((l, i) => b.pushLine(i + 1, adapter.parseLine(l), { ts: new Date(Date.parse(START) + (i + 1) * 1000).toISOString(), source: "observed" }));
  b.finish({ status, ...(opts.reason ? { reason: opts.reason } : {}), endedAt: new Date(Date.parse(START) + 60_000).toISOString(), ...(usage ? { usage } : {}) }, { ts: new Date(Date.parse(START) + 60_000).toISOString(), source: "observed" });
  return { events: b.flush(), usage };
}

/** Every tool call with whether it has a (final) result. */
function pairing(events: readonly (TraceEvent | PendingTraceEvent)[]): Record<string, boolean> {
  const results = new Set(of(events, "tool.result").filter((r) => !r.background).map((r) => r.id));
  return Object.fromEntries(of(events, "tool.call").map((c) => [c.id, results.has(c.id)]));
}
/** What a reader shows: the last event per id, each turn with all its blocks. */
const merged = (events: readonly (TraceEvent | PendingTraceEvent)[]): TraceEvent[] => latestEvents(events.map((e, i) => ({ ...e, seq: (e as TraceEvent).seq ?? i + 1 }) as TraceEvent));
const finalTurns = (events: readonly (TraceEvent | PendingTraceEvent)[]) => of(merged(events), "llm.turn").filter((t) => !t.partial);

// --- a finished Claude Code run -------------------------------------------------------
{
  const { events, usage } = build(claudeCodeAdapter, "done.log", "done");
  const started = events[0] as Ev<"run.started">;
  same([started.type, started.runId, started.harness, started.model, started.sessionId, started.agent, started.stage, started.budgetUsd, started.target], ["run.started", "r1", "claude-code", "claude-opus-4-5", "11111111-2222-4333-8444-555555555555", "feature-analyst", "analyzing", 5, { type: "feature", key: "DEMO-12" }], "done.log: the stream starts with run.started, with the model and session the log names");
  same(of(events, "run.started").length, 1, "… written once when the whole log is read in one go");
  same(events.at(-1)?.type, "run.ended", "… and ends with run.ended");

  const turns = finalTurns(events);
  same(turns.map((t) => [t.id, t.parentStepId, t.blocks.map((b) => b.kind).join("+")]), [["t1", null, "thinking+text"], ["t2", null, ""], ["t3", null, "text"]], "one llm.turn per model message: two lines of one message are one turn, a tool-result turn ends it");
  same(turns[0].blocks.map((b) => b.text.value), ["Look at the feature first.", "  I'll check the feature record.\n"], "a turn carries its thinking and text blocks");
  ok(turns.every((t) => t.costSource === "unknown" && t.usage === undefined && t.costUsd === undefined), "no per-message usage in this log: turn cost is unknown, not zero");
  ok(turns.every((t) => t.endedAt && t.startedAt <= t.endedAt), "a closed turn has a start and an end");

  const calls = of(events, "tool.call");
  same(calls.map((c) => [c.id, c.name, c.parentStepId, c.connector ?? null, c.tool ?? null]), [
    ["toolu_01", "Bash", "t1", null, null],
    ["toolu_02", "Read", "t2", null, null],
    ["toolu_03", "mcp__tracker__get_issue", "t2", "tracker", "get_issue"],
    ["toolu_04", "ToolSearch", "t2", null, null],
    ["toolu_05", "Grep", "t3", null, null],
    ["toolu_06", "Write", "t3", null, null],
  ], "every tool call hangs under its turn; an MCP tool names its connector");
  same(pairing(events), { toolu_01: true, toolu_02: true, toolu_03: true, toolu_04: true, toolu_05: false, toolu_06: false }, "calls pair with their results by id; the two the run never answered stay open");
  same(calls[0].input, { value: { command: "npx tsx engine/cli.ts feature DEMO-12", description: "Read the feature" }, size: 84 }, "a tool input is stored with its size");
  for (const c of calls) {
    const turnAt = events.findIndex((e) => e.type === "llm.turn" && e.id === c.parentStepId);
    ok(turnAt >= 0 && turnAt < events.indexOf(c), `the turn of ${c.id} is in the stream before the call`);
  }
  const r1 = of(events, "tool.result")[0];
  same([r1.id, r1.isError, r1.durationMs, r1.output.value], ["toolu_01", false, 1000, '{"key":"DEMO-12","stage":"analyzing"}'], "a result carries its output and how long the call took");

  const ended = events.at(-1) as Ev<"run.ended">;
  same(ended.totals, { tokens: { input: 1500, output: 3550, cacheRead: 569000, cacheWrite: 78000 }, costUsd: 1.2345, costSource: "reported", turns: 3, toolCalls: 6, toolErrors: 0, partial: false }, "run.ended: the totals the harness reported, as reported");
  same([ended.status, ended.isError, ended.result?.value, ended.durationMs, ended.durationApiMs, ended.openToolCalls, ended.subagents], ["done", false, "Analysis saved for DEMO-12.", 60_000, 50_000, 2, { count: 0, failed: 0 }], "… with the result, the durations and what was left open");
  same(usage?.costUsd, 1.2345, "(the registry's own reading of the log agrees)");
  ok(events.every((e) => e.type === "run.started" || e.type === "run.ended" || (e.line !== undefined && e.line >= 1)), "every event names the log line it comes from");
}

// --- an interrupted run ------------------------------------------------------------------
{
  const { events } = build(claudeCodeAdapter, "cutoff.log", "interrupted", { reason: "no final result (killed, crashed or cut off) — disk full" });
  const ended = events.at(-1) as Ev<"run.ended">;
  same([ended.status, ended.isError, ended.reason, ended.result], ["interrupted", true, "no final result (killed, crashed or cut off) — disk full", undefined], "cutoff.log: an interrupted run ends as interrupted, with the reason");
  same(ended.totals, { costSource: "unknown", turns: 1, toolCalls: 1, toolErrors: 0, partial: true }, "… its totals are partial: no token or cost figure is made up");
  same([ended.openToolCalls, pairing(events)], [1, { toolu_c1: false }], "… and the call it died in is open");
  same(of(events, "tool.call")[0].input.value, { command: "gradle build" }, "the input of the call that never returned is kept");
  const turn = finalTurns(events)[0];
  same([turn.blocks.map((b) => b.text.value), turn.partial], [["Starting."], undefined], "the turn that was open is closed with what it had");
}

// --- sub-agents ----------------------------------------------------------------------------
{
  const { events } = build(claudeCodeAdapter, "coordinator.log", "done");
  same(latestEvents(events.map((e, i) => ({ ...e, seq: i + 1 }) as TraceEvent)).filter((e) => e.type === "subagent.started").map((e: any) => [e.id, e.agentType, e.description]), [
    ["toolu_A1", "feature-analyst", "Analyze DEMO-12"],
    ["toolu_B2", "pr-manager", "Open PR for DEMO-20"],
    ["toolu_C3", "code-reviewer", "Review DEMO-31"],
  ], "coordinator.log: a dispatch opens a sub-agent container whose id is the dispatching tool call");
  const lastEnd = (id: string) => of(events, "subagent.ended").filter((e) => e.id === id).at(-1);
  same([lastEnd("toolu_A1")?.status, lastEnd("toolu_B2")?.status, lastEnd("toolu_B2")?.tokens, lastEnd("toolu_B2")?.toolUses, lastEnd("toolu_B2")?.durationMs, lastEnd("toolu_B2")?.summary, lastEnd("toolu_C3")?.status], ["completed", "completed", 9876, 3, 20500, "PR opened for DEMO-20", "failed"], "… and it ends with its status, and the tokens and duration the harness reported for it");
  ok(!of(events, "subagent.ended").some((e) => e.id === "toolu_unknown"), "a notification about a task this run did not dispatch is not in the trace");
  const subTurns = finalTurns(events).filter((t) => t.parentStepId !== null);
  same(subTurns.map((t) => [t.parentStepId, t.model]), [["toolu_A1", "claude-sonnet-4-5"], ["toolu_B2", "claude-haiku-4-5"], ["toolu_C3", "claude-opus-4-5"]], "the turns of a sub-agent hang under its container, with the model it ran on");
  const subCalls = of(events, "tool.call").filter((c) => c.subagentId !== null);
  same(subCalls.map((c) => [c.id, c.subagentId, c.connector ?? null]), [["toolu_a1", "toolu_A1", "tracker"], ["toolu_b1", "toolu_B2", null]], "… and so do its tool calls");
  ok(subCalls.every((c) => subTurns.some((t) => t.id === c.parentStepId)), "a sub-agent's call is under a turn of that sub-agent");
  const bg = of(events, "tool.result").find((r) => r.id === "toolu_B2");
  same([bg?.background, pairing(events).toolu_B2], [true, false], "a call that went to the background has no final result yet");
  same([of(events, "tool.result").find((r) => r.id === "toolu_X9")?.orphan, pairing(events).toolu_X9], [undefined, true], "the run's own call next to a dispatch pairs as usual");
  const ended = events.at(-1) as Ev<"run.ended">;
  same([ended.subagents, ended.totals.toolErrors, ended.totals.costSource], [{ count: 3, failed: 1, tokens: 9876 }, 1, "reported"], "run.ended counts the sub-agents and their failures");
}

// --- per-message usage: de-duplication, computed cost, annotations ------------------------------
{
  const { events, usage } = build(claudeCodeAdapter, "trace-usage.log", "done", { prices: PRICES });
  const turns = finalTurns(events);
  same(turns.map((t) => [t.id, t.parentStepId, t.model, t.usage, t.stopReason ?? null]), [
    ["t1", null, "claude-opus-4-5", { input: 100, output: 50, cacheRead: 1000, cacheWrite: 200 }, "tool_use"],
    ["t3", "toolu_S", "claude-haiku-4-5", { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 }, "tool_use"],
    ["t2", null, "claude-opus-4-5", { input: 200, output: 40, cacheRead: 2000, cacheWrite: 0 }, "tool_use"],
    ["t4", null, "claude-opus-4-5", { input: 300, output: 30, cacheRead: 3000, cacheWrite: 0 }, "end_turn"],
  ], "trace-usage.log: a message logged as two lines is one turn with the usage of its last line, not the sum");
  ok(turns.every((t) => t.costSource === "computed"), "with a price for the model, each turn's cost is computed");
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-12;
  ok(near(turns[0].costUsd as number, 0.007) && near(turns[1].costUsd as number, 0.00015), "… from the price table (input, cached input, output, cache write)");
  const sum = turns.reduce((a, t) => a + (t.costUsd as number), 0);
  ok(near(sum, 0.02065) && near(sum, usage!.costUsd), "the computed cost of the turns adds up to the total the harness reported");
  const ended = events.at(-1) as Ev<"run.ended">;
  same([ended.totals.costUsd, ended.totals.costSource, ended.totals.partial, ended.totals.tokens], [0.02065, "reported", false, { input: 650, output: 140, cacheRead: 6000, cacheWrite: 200 }], "the run's own total stays the reported one");
  same(of(events, "annotation").map((a) => [a.kind, a.text, a.stepId ?? null]), [["rate-limit", "rate limit allowed_warning (five_hour)", null], ["permission-denial", "refused: Write", "toolu_9"]], "rate limits and refused tools are annotations");
  same(of(events, "subagent.ended").at(-1), { ...of(events, "subagent.ended").at(-1), id: "toolu_S", status: "completed", model: "claude-haiku-4-5", tokens: 70, toolUses: 1, durationMs: 5800, summary: "Handler summarised" }, "the sub-agent's end joins the tool result (model) and the task notification (tokens)");
  const harnessTimes = events.filter((e) => e.type === "tool.call").map((e) => [e.ts, e.tsSource]);
  ok(harnessTimes.length === 4, "(four calls)");
  // Partial then final: readers keep the last event per id.
  const numbered = events.map((e, i) => ({ ...e, seq: i + 1 }) as TraceEvent);
  ok(of(numbered, "llm.turn").some((t) => t.partial), "a turn that makes a call is written before the call, as partial");
  const latest = latestEvents(numbered);
  same([of(latest, "llm.turn").length, of(latest, "llm.turn").some((t) => t.partial), of(latest, "subagent.ended").length, of(latest, "subagent.started").length], [4, false, 1, 1], "latestEvents: one event per id, the last one");
}

// --- a Claude Code run without prices: unknown, never zero ---------------------------------------
{
  const { events } = build(claudeCodeAdapter, "trace-usage.log", "interrupted");
  ok(finalTurns(events).every((t) => t.usage && t.costSource === "unknown" && t.costUsd === undefined), "without a price table a turn has tokens and an unknown cost");
}

// --- Codex -------------------------------------------------------------------------------------------
{
  const { events, usage } = build(codexAdapter, "codex-documented/done.jsonl", "done");
  const started = events[0] as Ev<"run.started">;
  same([started.harness, started.model, started.sessionId], ["codex", "test-model", "0199a213-81c0-7800-8aa1-bbab2a035a53"], "codex done: run.started names the model of the run's first log line");
  const turns = finalTurns(events);
  same(turns.length, 1, "a harness that reports tokens per turn gives one llm.turn per turn");
  same([turns[0].usage, turns[0].costSource, turns[0].blocks.map((b) => [b.kind, b.text.value])], [
    { input: 315, output: 122, cacheRead: 24448, cacheWrite: 0 },
    "computed",
    [["thinking", "Look at the issue first."], ["text", "[warning] tool output was truncated"], ["text", "Repo contains docs, sdk."]],
  ], "… with the turn's tokens, its reasoning and its messages");
  ok(Math.abs((turns[0].costUsd as number) - usage!.costUsd) < 1e-12 && usage!.costUsd > 0, "… and the cost computed at the price recorded at launch — the same figure the registry computes");
  const calls = of(events, "tool.call");
  same(calls.map((c) => [c.id, c.name, c.connector ?? null, c.tool ?? null]), [
    ["item_1", "shell", null, null],
    ["item_3", "gateway/tracker_get_issue", "gateway", "tracker_get_issue"],
    ["item_4", "apply_patch", null, null],
    ["item_5", "gateway/tracker_get_issue", "gateway", "tracker_get_issue"],
    ["item_6", "shell", null, null],
    ["item_8", "web_search", null, null],
  ], "tool calls, with the connector of the MCP ones");
  ok(calls.every((c) => c.parentStepId === turns[0].id) && Object.values(pairing(events)).every(Boolean), "every call is under the turn and has its result");
  ok(of(events, "tool.result").every((r) => r.durationMs === undefined), "a harness that logs a call only when it ended gives no duration (none is invented)");
  same(of(events, "tool.result").filter((r) => r.isError).map((r) => r.id), ["item_5", "item_6"], "failed calls are errors");
  const ended = events.at(-1) as Ev<"run.ended">;
  same([ended.totals.costSource, ended.totals.partial, ended.totals.tokens, ended.totals.toolErrors, ended.result?.value], ["computed", false, { input: 315, output: 122, cacheRead: 24448, cacheWrite: 0 }, 2, "Repo contains docs, sdk."], "run.ended: computed cost, complete totals, the last message as the result");
}
{
  const { events } = build(codexAdapter, "codex-documented/cutoff.jsonl", "interrupted");
  const ended = events.at(-1) as Ev<"run.ended">;
  same([ended.status, ended.totals, finalTurns(events).map((t) => [t.usage ?? null, t.costSource])], ["interrupted", { costSource: "unknown", turns: 1, toolCalls: 1, toolErrors: 0, partial: true }, [[null, "unknown"]]], "codex cutoff: the open turn has no tokens, and the totals are partial");
}
{
  const { events } = build(codexAdapter, "codex-documented/two-turns.jsonl", "done");
  same(finalTurns(events).map((t) => t.usage), [{ input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }, { input: 1000, output: 200, cacheRead: 2000, cacheWrite: 500 }], "codex two-turns: one llm.turn per turn, each with its own tokens");
  const { events: failed } = build(codexAdapter, "codex-documented/failed.jsonl", "failed");
  same([(failed.at(-1) as Ev<"run.ended">).isError, (failed.at(-1) as Ev<"run.ended">).result?.value], [true, "The request was rejected: the output schema is not valid"], "codex failed: the error is the result");
}

// --- streamed text ---------------------------------------------------------------------------------
{
  const delta = claudeCodeAdapter.parseLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } }, parent_tool_use_id: null }));
  same(delta, [{ parentId: null, ts: undefined, type: "message.delta", text: "Hel" }], "the Claude adapter reads streamed text when the CLI writes it");
  const b = new TraceBuilder({ run: { id: "r", harness: "claude-code", startedAt: START }, usageScope: "message", reportsCost: true, parseToolId: () => null, priceFor: () => undefined, payload: payloadMaker(makeRedactor((s) => s), () => undefined), text: (s) => s });
  b.pushLine(1, delta, { ts: START, source: "observed" });
  const out = b.flush();
  same(out.map((e) => e.type), ["run.started", "llm.delta", "llm.turn"], "… and the builder passes it on as llm.delta, on an open turn");
  same((out[1] as Ev<"llm.delta">).turnId, (out[2] as Ev<"llm.turn">).id, "the delta names its turn");
  same([(out[1] as Ev<"llm.delta">).parentStepId, (out[2] as Ev<"llm.turn">).parentStepId], [null, null], "… and where that turn hangs: the run's own turn");
  // A sub-agent's streamed text comes before the event of its turn: it says under which sub-agent it belongs.
  const inSub = claudeCodeAdapter.parseLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Rea" } }, parent_tool_use_id: "toolu_sub" }));
  b.pushLine(2, inSub, { ts: START, source: "observed" });
  const sub = b.flush();
  const subDelta = of(sub, "llm.delta")[0];
  same([sub[0].type, subDelta.parentStepId, of(sub, "llm.turn").find((t) => t.id === subDelta.turnId)?.parentStepId], ["llm.delta", "toolu_sub", "toolu_sub"], "the streamed text of a sub-agent's turn names the sub-agent, before the turn's own event does");
  b.pushLine(3, claudeCodeAdapter.parseLine(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_lost", content: "late" }] }, parent_tool_use_id: null })), { ts: START, source: "observed" });
  same(of(b.flush(), "tool.result").map((r) => [r.id, r.orphan]), [["toolu_lost", true]], "a result whose call is not in the log is kept, and marked");
}

// --- a streamed turn is one turn --------------------------------------------------------------------
{
  const mk = () => new TraceBuilder({ run: { id: "r", harness: "claude-code", startedAt: START }, usageScope: "message", reportsCost: true, parseToolId: () => null, priceFor: () => ({ input: 1, output: 1 }), payload: payloadMaker(makeRedactor((s) => s), () => undefined), text: (s) => s });
  const line = (o: unknown) => claudeCodeAdapter.parseLine(JSON.stringify(o));
  const delta = (text: string, parent: string | null = null) => line({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } }, parent_tool_use_id: parent });
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const assistant = (id: string, content: unknown[], parent: string | null = null) => line({ type: "assistant", message: { id, role: "assistant", model: "m-1", content, usage }, parent_tool_use_id: parent });
  const result = (toolId: string, parent: string | null = null) => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }] }, parent_tool_use_id: parent });
  const b = mk();
  let n = 0;
  const all: PendingTraceEvent[] = [];
  const feed = (events: ReturnType<typeof line>, flush = false) => {
    b.pushLine(++n, events, { ts: START, source: "observed" });
    if (flush) all.push(...b.flush());
  };
  // Three messages, each streamed before it is logged; the page is read (flushed) in the middle of the streams, as a live run is.
  feed(delta("Look"));
  feed(delta("ing"), true);
  feed(assistant("msg_1", [{ type: "text", text: "Looking" }]));
  feed(assistant("msg_1", [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }]));
  feed(result("toolu_1"), true);
  feed(delta("Read"), true);
  feed(assistant("msg_2", [{ type: "text", text: "Reading" }, { type: "tool_use", id: "toolu_2", name: "Read", input: { path: "a" } }]));
  feed(result("toolu_2"));
  feed(delta("Done."));
  feed(assistant("msg_3", [{ type: "text", text: "Done." }]), true);
  b.finish({ status: "done", endedAt: START }, { ts: START, source: "observed" });
  all.push(...b.flush());
  const turns = finalTurns(all);
  same(turns.map((t) => [t.id, t.model, t.usage?.output, t.costSource, t.blocks.map((x) => x.text.value)]), [["t1", "m-1", 5, "computed", ["Looking"]], ["t2", "m-1", 5, "computed", ["Reading"]], ["t3", "m-1", 5, "computed", ["Done."]]], "a streamed message is one turn: the turn its streamed text opened takes the message, its model, tokens and cost");
  same(of(all, "llm.delta").map((d) => [d.turnId, d.text]), [["t1", "Look"], ["t1", "ing"], ["t2", "Read"], ["t3", "Done."]], "… and the streamed text names the turn the message became");
  same(of(all, "tool.call").map((c) => [c.id, c.parentStepId]), [["toolu_1", "t1"], ["toolu_2", "t2"]], "… whose calls hang under it");
  same((all.at(-1) as Ev<"run.ended">).totals.turns, 3, "… and the run counts three turns, not six");
  same(turns.some((t) => t.blocks.length === 0), false, "no empty turn is left behind by streamed text");

  // A sub-agent's streamed turn, beside the run's own.
  const s = mk();
  let m = 0;
  const sf = (events: ReturnType<typeof line>) => s.pushLine(++m, events, { ts: START, source: "observed" });
  sf(assistant("msg_a", [{ type: "tool_use", id: "toolu_sub", name: "Task", input: { subagent_type: "helper", description: "d", prompt: "p" } }]));
  sf(delta("Sub", "toolu_sub"));
  sf(assistant("msg_s", [{ type: "text", text: "Sub says" }], "toolu_sub"));
  sf(result("toolu_sub"));
  sf(delta("Mine"));
  sf(assistant("msg_b", [{ type: "text", text: "Mine" }]));
  s.finish({ status: "done", endedAt: START }, { ts: START, source: "observed" });
  const subEvents = s.flush();
  same(finalTurns(subEvents).map((t) => [t.parentStepId, t.blocks.map((x) => x.text.value)]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))), [[null, []], [null, ["Mine"]], ["toolu_sub", ["Sub says"]]].sort((x, y) => String(x[0]).localeCompare(String(y[0]))), "a sub-agent's streamed turn takes the sub-agent's message, and the run's own streamed turn the run's");
  same(of(subEvents, "llm.delta").map((d) => [d.parentStepId ?? null, finalTurns(subEvents).find((t) => t.id === d.turnId)?.blocks[0]?.text.value]), [["toolu_sub", "Sub says"], [null, "Mine"]], "… each streamed text on the turn of its own lane");

  // Streamed text with no message after it (the run was cut): the turn stays, open.
  const c = mk();
  c.pushLine(1, delta("Half a sen"), { ts: START, source: "observed" });
  c.finish({ status: "interrupted", endedAt: START }, { ts: START, source: "observed" });
  const cut = c.flush();
  same([of(merged(cut), "llm.turn").length, of(cut, "llm.delta").length], [1, 1], "streamed text the log never finished stays one turn");
}

// ---------------------------------------------------------------------------
// 2. The store
// ---------------------------------------------------------------------------

const SECRET = "fixture-secret-value-0001";
process.env.TRACE_TEST_SECRET = SECRET;
fs.writeFileSync(
  path.join(swarmDir, "config.json"),
  JSON.stringify({
    version: 6,
    app: { name: "acme-swarm" },
    secrets: { "tracker-token": "env:TRACE_TEST_SECRET" },
    harnesses: { "claude-code": { prices: PRICES } },
    runs: { traces: { maxRuns: 3, maxAgeDays: 30 } },
  }),
);

const runs = new Map<string, TracedRun>();
let clock = Date.parse("2026-03-01T09:30:00.000Z");
function newStore(): TraceStore {
  return new TraceStore({
    swarmDir,
    getRun: (id) => runs.get(id),
    allRuns: () => [...runs.values()],
    harnessOf: (r) => (r.harness === "codex" ? codexAdapter : claudeCodeAdapter),
    config: () => loadConfig({ root }),
    now: () => clock,
  });
}
function addRun(id: string, harness: HarnessAdapter, fixture: string | null, status: string, startedAt = START): TracedRun {
  const logFile = path.join(swarmDir, "logs", `run-${id}.log`);
  if (fixture) fs.copyFileSync(path.join(FIXTURES, fixture), logFile);
  const run: TracedRun = { id, harness: harness.id, startedAt, status, logFile, agent: "feature-analyst", agentName: "FeatureAnalyst", kind: "step", label: "Lifecycle Step" };
  if (status !== "running") {
    run.endedAt = new Date(Date.parse(startedAt) + 60_000).toISOString();
    run.usage = harness.readUsage(logFile);
    const end = harness.classifyEnd(logFile);
    if (end.reason) run.endReason = end.reason;
  }
  runs.set(id, run);
  return run;
}
const eventsFile = (id: string) => path.join(swarmDir, "traces", id, "events.jsonl");

let store = newStore();

// --- backfill of a run recorded before traces existed ---------------------------------------
{
  addRun("aaaa0001", claudeCodeAdapter, "done.log", "done");
  ok(!fs.existsSync(eventsFile("aaaa0001")), "(no trace is stored for a run recorded before traces)");
  const page = store.read("aaaa0001")!;
  same([page.runId, page.epoch, page.final, page.live, page.more, page.lastSeq], ["aaaa0001", 1, true, false, false, page.events.length], "backfill: the first read builds the trace from the run's log");
  same(page.events.map((e) => e.seq), page.events.map((_, i) => i + 1), "events are numbered from 1 without gaps");
  same([page.events[0].type, page.events.at(-1)?.type], ["run.started", "run.ended"], "… from run.started to run.ended");
  ok(page.events.filter((e) => e.type === "tool.call" || e.type === "tool.result").every((e) => e.tsSource === "estimated"), "a line without a time of its own is placed by its position in the log, and says so");
  ok(page.events.every((e, i) => i === 0 || e.type === "run.ended" || page.events[i - 1].ts <= e.ts), "times never go backwards");
  ok(page.events.every((e) => e.ts >= START && e.ts <= "2026-03-01T09:01:00.000Z"), "… and stay between the run's start and end");
  same(fs.readFileSync(eventsFile("aaaa0001"), "utf8").trim().split("\n").length, page.events.length, "the trace is stored, one event per line");
  const stat = fs.statSync(eventsFile("aaaa0001")).mtimeMs;
  const again = newStore().read("aaaa0001")!;
  same([again.events, fs.statSync(eventsFile("aaaa0001")).mtimeMs], [page.events, stat], "a second read (even by a new server process) serves the stored trace: the log is not parsed again");

  // The cursor.
  const part = store.read("aaaa0001", 5, 3)!;
  same([part.events.map((e) => e.seq), part.more, part.lastSeq], [[6, 7, 8], true, page.lastSeq], "the cursor: events after a seq, up to a limit");
  same(store.read("aaaa0001", page.lastSeq)!.events, [], "nothing after the last one");
  same(store.read("nope0000"), null, "an unknown run has no trace");
  same(store.read("../etc"), null, "… and neither has something that is not a run id");
}

// --- redaction, computed cost and large payloads -----------------------------------------------
{
  const run = addRun("aaaa0002", claudeCodeAdapter, "trace-usage.log", "done");
  // A result too large to send inline, holding the secret.
  const big = `${"x".repeat(20_000)} ${SECRET} end`;
  const lines = fs.readFileSync(run.logFile, "utf8").trimEnd().split("\n");
  const result = lines.pop() as string;
  lines.push(JSON.stringify({ type: "assistant", message: { id: "msg_big", role: "assistant", model: "claude-opus-4-5", content: [{ type: "tool_use", id: "toolu_big", name: "Read", input: { file_path: "/work/repo/big.txt" } }] }, parent_tool_use_id: null }));
  lines.push(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_big", content: big }] }, parent_tool_use_id: null }));
  lines.push(result);
  fs.writeFileSync(run.logFile, lines.join("\n") + "\n");
  run.usage = claudeCodeAdapter.readUsage(run.logFile);
  store.recordLaunch("aaaa0002", { prompt: `Analyse DEMO-5. The token is ${SECRET}.`, tools: ["Bash", "Read", "mcp__tracker__get_issue"], connectors: ["tracker"] });

  const page = store.read("aaaa0002")!;
  const started = page.events[0] as Ev<"run.started">;
  same([started.prompt?.value, started.tools, started.connectors], ["Analyse DEMO-5. The token is [redacted].", ["Bash", "Read", "mcp__tracker__get_issue"], ["tracker"]], "run.started carries the stored launch prompt (redacted), the tools and the connectors");
  const input = of(page.events, "tool.call").find((c) => c.id === "toolu_1")!.input.value as any;
  same(input, { command: "curl -s -H 'Authorization: Bearer [redacted]' https://tracker.example.test/api", api_key: "[redacted]", max_tokens: 4096 }, "a tool input is stored with its bearer credential and its credential-named value masked — and nothing else");
  same(of(page.events, "tool.result").find((r) => r.id === "toolu_1")!.output.value, "ok token=[redacted] done", "a configured secret's value is taken out of a tool result");
  const raw = fs.readFileSync(eventsFile("aaaa0002"), "utf8");
  ok(!raw.includes(SECRET) && !raw.includes("abcdefghijklmnop123") && !raw.includes("sk-test-1234567890"), "no secret is in the stored trace");
  ok(!fs.readFileSync(path.join(swarmDir, "traces", "aaaa0002", "launch.json"), "utf8").includes(SECRET), "… nor in the stored launch details");

  // The log view (GET /api/runs/:id/log) reads the same log: what it shows is redacted like the trace.
  {
    const logFile = path.join(swarmDir, "logs", "run-logview.log");
    const cutAcross = `${"y".repeat(190)} ${SECRET} tail`;
    fs.writeFileSync(
      logFile,
      [
        ...lines.slice(0, -1),
        JSON.stringify({ type: "assistant", message: { id: "msg_lv", role: "assistant", model: "claude-opus-4-5", content: [{ type: "text", text: `Cloning https://bot:Hunter2Pass99@code.example.test/x.git with ${SECRET}` }, { type: "tool_use", id: "toolu_lv", name: "Bash", input: { command: `curl 'https://api.example.test/v1?api_key=Zx9Qw8Er7Ty6Ui5' -H 'X-Token: ${SECRET}' # AKIAABCDEFGHIJKLMNOP` } }, { type: "tool_use", id: "toolu_lv2", name: "Task", input: { subagent_type: "helper", description: `use ${SECRET}`, prompt: `password=Sup3rS3cretValue! then ${SECRET}` } }] }, parent_tool_use_id: null }),
        JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_lv", content: cutAcross, is_error: true }] }, parent_tool_use_id: null }),
        JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: `failed: password=Sup3rS3cretValue! (${SECRET})` }),
      ].join("\n") + "\n",
    );
    const hidden = [SECRET, SECRET.slice(0, 9), "Hunter2Pass99", "Zx9Qw8Er7Ty6Ui5", "AKIAABCDEFGHIJKLMNOP", "Sup3rS3cretValue!", "abcdefghijklmnop123", "sk-test-1234567890"];
    const raw = JSON.stringify(parseRunLogFile(logFile, undefined, claudeCodeAdapter));
    same(hidden.filter((h) => !raw.includes(h)), ["sk-test-1234567890"], "(the log itself holds the secrets: an unredacted feed shows them)");
    const shown = parseRunLogFile(logFile, undefined, claudeCodeAdapter, store.logRedactor());
    const text = JSON.stringify(shown);
    same(hidden.filter((h) => text.includes(h)), [], "the log view's feed shows no stored secret, URL password, api_key value, cloud key or password — not even the half of one a cut would leave");
    ok(text.includes("[redacted]") && shown.some((e) => e.kind === "tool" && e.text.startsWith("Bash: curl")) && shown.some((e) => e.kind === "error"), "… and is otherwise the same feed: the calls, the results and the error, with the secrets masked");
    same(parseRunLogFile(logFile, undefined, claudeCodeAdapter, store.logRedactor()).length, parseRunLogFile(logFile, undefined, claudeCodeAdapter).length, "… event for event");
    const sub = JSON.stringify(parseRunLogFile(logFile, "toolu_lv2", claudeCodeAdapter, store.logRedactor()));
    same([hidden.filter((h) => sub.includes(h)), sub.includes("dispatched helper")], [[], true], "a sub-agent's feed (its brief, how it ended) is redacted too");
  }

  const bigResult = of(page.events, "tool.result").find((r) => r.id === "toolu_big")!;
  same([bigResult.output.truncated, bigResult.output.size, (bigResult.output.value as string).length, typeof bigResult.output.blobRef], [true, Buffer.byteLength(big.replace(SECRET, "[redacted]")), 2000, "string"], "a payload over the inline limit is cut to a preview, with its full size and a reference");
  const blob = store.blob("aaaa0002", bigResult.output.blobRef as string)!;
  same([blob.size, blob.truncated, blob.value], [bigResult.output.size, false, big.replace(SECRET, "[redacted]")], "the whole payload is fetched by the reference — redacted like the rest");
  same([store.blob("aaaa0002", "999"), store.blob("aaaa0002", "../meta"), store.blob("nope0000", "1")], [null, null, null], "an unknown reference, a path or an unknown run gives nothing");
  ok(fs.readdirSync(path.join(swarmDir, "traces", "aaaa0002", "blobs")).every((f) => !fs.readFileSync(path.join(swarmDir, "traces", "aaaa0002", "blobs", f), "utf8").includes(SECRET)), "no secret is in a stored blob");

  // Times: this log carries the harness's own on most lines.
  const call = of(page.events, "tool.call").find((c) => c.id === "toolu_1")!;
  const res = of(page.events, "tool.result").find((r) => r.id === "toolu_1")!;
  same([call.ts, call.tsSource, res.endedAt, res.durationMs], ["2026-03-01T09:00:03.000Z", "harness", "2026-03-01T09:00:05.500Z", 2500], "a line's own timestamp is used, and a call's duration comes from it");
  const t2 = finalTurns(page.events).find((t) => t.id === "t2")!;
  same([t2.startedAt, t2.endedAt], ["2026-03-01T09:00:05.500Z", "2026-03-01T09:00:08.200Z"], "a turn runs from the result before it to its last line");
  const turns = finalTurns(page.events).filter((t) => t.usage);
  ok(Math.abs(turns.reduce((a, t) => a + (t.costUsd ?? 0), 0) - 0.02065) < 1e-12, "with the price table in config `harnesses`, the turns' computed cost adds up to the reported total");
  const ended = page.events.at(-1) as Ev<"run.ended">;
  same([ended.totals.costUsd, ended.totals.costSource, ended.ttftMs], [0.02065, "reported", 2000], "run.ended: the reported total and the time to the first output");
}

// --- a live run, read as its log grows -------------------------------------------------------------
{
  const run = addRun("aaaa0003", claudeCodeAdapter, null, "running", "2026-03-01T09:29:00.000Z");
  const lines = fs.readFileSync(path.join(FIXTURES, "done.log"), "utf8").trimEnd().split("\n");
  fs.writeFileSync(run.logFile, "");
  same(store.read(run.id)!.events.map((e) => e.type), ["run.started"], "live: a run that has written nothing yet has its run.started");
  // Three whole lines and half of the fourth.
  fs.writeFileSync(run.logFile, lines.slice(0, 3).join("\n") + "\n" + lines[3].slice(0, 40));
  clock += 5000;
  const p1 = store.read(run.id)!;
  same([p1.live, p1.final, p1.epoch], [true, false, 1], "… and is live");
  same(p1.events.map((e) => [e.seq, e.type, (e as any).partial ?? null]), [[1, "run.started", null], [2, "run.started", null], [3, "llm.turn", true], [4, "tool.call", null]], "the lines so far: run.started is written again once the log names the model; an open turn is written as partial, before its call");
  same([(p1.events[0] as Ev<"run.started">).model, (p1.events[1] as Ev<"run.started">).model], [undefined, "claude-opus-4-5"], "(the model)");
  same([p1.events[3].ts, p1.events[3].tsSource], [new Date(clock).toISOString(), "observed"], "a line without its own time is stamped with when the server saw it");
  ok(!of(p1.events, "tool.result").length, "a line that is still being written is not read");
  const seenAt = p1.events[3].ts;

  // The rest of that line and two more.
  fs.appendFileSync(run.logFile, lines[3].slice(40) + "\n" + lines.slice(4, 6).join("\n") + "\n");
  clock += 5000;
  const p2 = store.read(run.id, p1.lastSeq)!;
  same(p2.events.map((e) => e.seq), p2.events.map((_, i) => p1.lastSeq + i + 1), "new events continue the numbering; the ones before are not sent again");
  same(p2.events.map((e) => e.type), ["llm.turn", "tool.result", "llm.turn", "tool.call", "tool.call", "tool.call"], "… the first turn closed by its result, the next one opened");
  same([(p2.events[0] as Ev<"llm.turn">).id, (p2.events[0] as Ev<"llm.turn">).partial, (p2.events[1] as Ev<"tool.result">).durationMs], ["t1", undefined, 5000], "the closing event has the same id as the partial one; the call's duration is what was observed");
  same(store.read(run.id, p2.lastSeq)!.events, [], "an unchanged log gives nothing new");

  // The server restarts in the middle of the run.
  store = newStore();
  clock += 5000;
  const p3 = store.read(run.id)!;
  same([p3.live, p3.final], [true, false], "restart: the trace is built again from the log");
  same(p3.events.find((e) => e.type === "tool.call" && e.id === "toolu_01")?.ts, seenAt, "… keeping the times that were observed before");
  same(p3.epoch, 2, "… and, as the events handed out before no longer stand (partial turns are gone), under a new epoch");

  // The run ends.
  fs.appendFileSync(run.logFile, lines.slice(6).join("\n") + "\n");
  clock += 5000;
  Object.assign(run, { status: "done", endedAt: new Date(clock).toISOString(), usage: claudeCodeAdapter.readUsage(run.logFile) });
  store.runEnded(run.id);
  const p4 = store.read(run.id, p3.lastSeq)!;
  same([p4.final, p4.live, p4.epoch, p4.events.at(-1)?.type], [true, false, 2, "run.ended"], "when the run ends its trace gets run.ended — appended, same epoch");
  same([(p4.events.at(-1) as Ev<"run.ended">).totals.costUsd, (p4.events.at(-1) as Ev<"run.ended">).durationMs], [1.2345, 80_000], "… with the totals and the duration");
  const whole = latestEvents(store.read(run.id)!.events);
  const backfilled = latestEvents(store.read("aaaa0001")!.events);
  const shape = (es: TraceEvent[]) => es.map((e) => [e.type, (e as any).id ?? null, (e as any).parentStepId ?? null]);
  same(shape(whole), shape(backfilled), "followed live or built afterwards, the trace of the same log has the same steps");
}

// --- Codex through the store --------------------------------------------------------------------------
{
  addRun("aaaa0004", codexAdapter, "codex-documented/done.jsonl", "done");
  const page = store.read("aaaa0004")!;
  const ended = page.events.at(-1) as Ev<"run.ended">;
  same([(page.events[0] as Ev<"run.started">).harness, (page.events[0] as Ev<"run.started">).model, ended.totals.costSource, ended.totals.partial], ["codex", "test-model", "computed", false], "a Codex run backfills the same way, with a computed cost");
  ok(Math.abs((ended.totals.costUsd as number) - codexAdapter.readUsage(runs.get("aaaa0004")!.logFile)!.costUsd) < 1e-12, "… equal to what the registry recorded");
  addRun("aaaa0005", codexAdapter, "codex-documented/cutoff.jsonl", "interrupted");
  const cut = store.read("aaaa0005")!.events.at(-1) as Ev<"run.ended">;
  same([cut.status, cut.totals.partial, cut.totals.tokens, cut.totals.costUsd], ["interrupted", true, undefined, undefined], "an interrupted Codex run: partial totals");
}

// --- events the server adds ----------------------------------------------------------------------------
{
  clock += 1000;
  const req = store.append("aaaa0001", { type: "human.request", id: "gate-1", kind: "gate", prompt: "Approve the analysis?", options: ["approve", "reject"] })!;
  const res = store.append("aaaa0001", { type: "human.response", id: "gate-1", kind: "gate", answer: "approve", actor: "me" })!;
  const page = store.read("aaaa0001")!;
  same([req.seq, res.seq, page.lastSeq, req.external, page.events.at(-2)?.type, page.events.at(-1)?.type], [page.lastSeq - 1, page.lastSeq, page.events.length, true, "human.request", "human.response"], "a human request and its response are appended to the stream");
  same(newStore().read("aaaa0001")!.events.slice(-2).map((e) => [e.type, (e as any).id, (e as any).answer ?? null]), [["human.request", "gate-1", null], ["human.response", "gate-1", "approve"]], "… and are stored");
  same(store.append("nope0000", { type: "annotation", kind: "note", text: "x" }), null, "nothing is appended to an unknown run");
}

// --- retention ------------------------------------------------------------------------------------------
{
  fs.mkdirSync(path.join(swarmDir, "traces", "gone0000"), { recursive: true });
  fs.writeFileSync(path.join(swarmDir, "traces", "gone0000", "events.jsonl"), "");
  // Five runs on record; config keeps the traces of the newest three. aaaa0003 is the newest by start time.
  runs.get("aaaa0001")!.startedAt = "2026-02-01T09:00:00.000Z";
  runs.get("aaaa0002")!.startedAt = "2026-02-02T09:00:00.000Z";
  runs.get("aaaa0001")!.status = "running";
  const removed = store.sweep().sort();
  same(removed, ["aaaa0002", "gone0000"], "retention (runs.traces.maxRuns): the trace of a run beyond the newest N and of a run no longer on record are removed — never a running one");
  runs.get("aaaa0001")!.status = "done";
  ok(!fs.existsSync(path.join(swarmDir, "traces", "aaaa0002")) && fs.existsSync(eventsFile("aaaa0001")), "(on disk)");
  // Age.
  runs.get("aaaa0004")!.endedAt = "2026-01-01T00:00:00.000Z";
  same(store.sweep().sort(), ["aaaa0001", "aaaa0004"], "… and the trace of a run that ended longer ago than runs.traces.maxAgeDays");
  const back = store.read("aaaa0002")!;
  same([back.final, back.events.at(-1)?.type, back.epoch], [true, "run.ended", 1], "a removed trace is built again from the log when the run is opened");
}

// ---------------------------------------------------------------------------
// 3. The API handlers
// ---------------------------------------------------------------------------
{
  const a = tracePage(store, "aaaa0005", { after: "2", limit: "2" });
  same([a.status, (a.body as any).events.map((e: TraceEvent) => e.seq), (a.body as any).more], [200, [3, 4], true], "GET trace: a page after the cursor");
  same(tracePage(store, "aaaa0005", { after: "junk", limit: "-4" }).status, 200, "… junk in the query is read as the defaults");
  same([tracePage(store, "nope0000", {}).status, traceBlob(store, "aaaa0005", "1").status], [404, 404], "an unknown run or payload is a 404");

  const sse = (frames: string[]) => frames.map((f) => ({ event: /^event: (.+)$/m.exec(f)?.[1], id: /^id: (.+)$/m.exec(f)?.[1], data: JSON.parse(/^data: (.+)$/m.exec(f)?.[1] ?? "null") }));

  // A finished run: everything, then the end.
  {
    const frames: string[] = [];
    let ended = 0;
    const stop = followTrace(store, "aaaa0005", 1, { write: (f) => void frames.push(f), end: () => ended++ });
    const got = sse(frames);
    const total = store.read("aaaa0005")!.lastSeq;
    same([got.map((g) => g.event), got[0].id, got[0].data.events[0].seq, got[0].data.events.at(-1).type, got[1].data.lastSeq, ended], [["trace", "end"], `1:${total}`, 2, "run.ended", total, 1], "stream: a finished run is sent from the cursor to its end, then the stream closes; a frame's id is its epoch and seq");
    stop?.();
    same(followTrace(store, "nope0000", 0, { write: () => undefined, end: () => undefined }), null, "… an unknown run has no stream");
  }

  // A live run: what is there, then what is added, then the end.
  {
    const run = addRun("aaaa0006", codexAdapter, null, "running", new Date(clock).toISOString());
    const lines = fs.readFileSync(path.join(FIXTURES, "codex-documented/done.jsonl"), "utf8").trimEnd().split("\n");
    fs.writeFileSync(run.logFile, lines.slice(0, 5).join("\n") + "\n");
    const frames: string[] = [];
    let ended = 0;
    const stop = followTrace(store, run.id, 0, { write: (f) => void frames.push(f), end: () => ended++ }, { intervalMs: 20 });
    const first = sse(frames);
    same([first.map((g) => g.event), first[0].data.live, first[0].data.events.map((e: TraceEvent) => e.type)], [["trace"], true, ["run.started", "llm.turn", "tool.call", "tool.result"]], "stream: a live run sends what it has and stays open");
    fs.appendFileSync(run.logFile, lines.slice(5).join("\n") + "\n");
    clock += 3000;
    await new Promise((r) => setTimeout(r, 120));
    const second = sse(frames).slice(1);
    ok(second.length >= 1 && second.every((g) => g.event === "trace") && second.flatMap((g) => g.data.events).some((e: TraceEvent) => e.type === "tool.call" && (e as any).connector === "gateway") && ended === 0, "… then the events its log gains, as they come");
    ok(second.flatMap((g) => g.data.events).every((e: TraceEvent, i: number, all: TraceEvent[]) => i === 0 || e.seq === all[i - 1].seq + 1), "… in seq order, each once");
    Object.assign(run, { status: "done", endedAt: new Date(clock).toISOString(), usage: codexAdapter.readUsage(run.logFile) });
    await new Promise((r) => setTimeout(r, 120));
    const all = sse(frames);
    same([all.at(-1)?.event, all.at(-2)?.data.events.at(-1).type, ended], ["end", "run.ended", 1], "… and run.ended and the end when the run is over");
    stop?.();
  }
}

// ---------------------------------------------------------------------------
// 4. What a review found
// ---------------------------------------------------------------------------

const sseOf = (frames: string[]) => frames.map((f) => ({ event: /^event: (.+)$/m.exec(f)?.[1], id: /^id: (.+)$/m.exec(f)?.[1], data: JSON.parse(/^data: (.+)$/m.exec(f)?.[1] ?? "null") }));
const claudeCall = (id: string, name: string, input: unknown, msg = `msg_${id}`): string => JSON.stringify({ type: "assistant", message: { id: msg, role: "assistant", model: "claude-opus-4-5", content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null });
const claudeResult = (id: string, content: string): string => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] }, parent_tool_use_id: null });
const claudeText = (msg: string, text: string): string => JSON.stringify({ type: "assistant", message: { id: msg, role: "assistant", model: "claude-opus-4-5", content: [{ type: "text", text }] }, parent_tool_use_id: null });

// --- a turn that spans the whole run is written once, in pieces --------------------------------------
{
  const N = 300;
  const run = addRun("bbbb0001", codexAdapter, null, "done");
  const lines = [JSON.stringify({ type: "swarm.run", harness: "codex", model: "test-model", price: { input: 2, cachedInput: 0.5, output: 10 } }), JSON.stringify({ type: "thread.started", thread_id: "th-1" }), JSON.stringify({ type: "turn.started" })];
  for (let i = 0; i < N; i++) {
    lines.push(JSON.stringify({ type: "item.completed", item: { id: `m${i}`, type: "agent_message", text: `step ${i} ${"lorem ipsum ".repeat(40)}` } }));
    lines.push(JSON.stringify({ type: "item.started", item: { id: `c${i}`, type: "command_execution", command: `echo ${i}`, aggregated_output: "", exit_code: null, status: "in_progress" } }));
    lines.push(JSON.stringify({ type: "item.completed", item: { id: `c${i}`, type: "command_execution", command: `echo ${i}`, aggregated_output: `${i}\n`, exit_code: 0, status: "completed" } }));
  }
  lines.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } }));
  fs.writeFileSync(run.logFile, lines.join("\n") + "\n");
  run.usage = codexAdapter.readUsage(run.logFile);
  const logSize = fs.statSync(run.logFile).size;

  const all: TraceEvent[] = [];
  for (let after = 0; ; ) {
    const page = store.read(run.id, after, 400)!;
    all.push(...page.events);
    after = page.events.at(-1)?.seq ?? after;
    if (!page.more) break;
  }
  const size = fs.statSync(eventsFile(run.id)).size;
  ok(size < 3 * logSize, `one turn with ${N} tool calls: the stored trace (${size} bytes) stays within a small multiple of its log (${logSize} bytes) — the turn's blocks are not written again before every call`);
  const turnEvents = of(all, "llm.turn");
  same([turnEvents.length, turnEvents.filter((t) => !t.partial).length, turnEvents.reduce((a, t) => a + t.blocks.length, 0)], [N + 1, 1, N], "… one partial turn event per call, each with only the blocks added since the one before");
  same(turnEvents.slice(0, 3).map((t) => [t.blocks.length, t.blocksFrom ?? 0]), [[1, 0], [1, 1], [1, 2]], "… which say where they start in the turn (blocksFrom)");
  const whole = of(latestEvents(all), "llm.turn");
  same([whole.length, whole[0].blocks.length, whole[0].blocksFrom, whole[0].partial, whole[0].usage?.output, (whole[0].blocks[0].text.value as string).slice(0, 7), (whole[0].blocks[N - 1].text.value as string).slice(0, 9)], [1, N, undefined, undefined, 100, "step 0 ", `step ${N - 1} `], "latestEvents puts the turn together: every block once, in order, with the turn's final figures");
  same(all.map((e) => e.seq), all.map((_, i) => i + 1), "(read in pages, the events are numbered without gaps)");
  ok(of(all, "tool.call").length === N && Object.values(pairing(all)).every(Boolean), "(every call is there, with its result)");

  // Pages are cut by size as well as by count.
  const small = store.read(run.id, 0, 5000, 3000)!;
  ok(small.events.length >= 1 && small.events.length < 20 && small.more, "a page stops at its byte budget (with at least one event), and says there is more");
  const one = store.read(run.id, 2, 5000, 1)!;
  same(one.events.map((e) => e.seq), [3], "… an event larger than the budget is still sent, alone");
  const big = tracePage(store, run.id, {});
  ok(big.status === 200 && JSON.stringify(big.body).length < 6 * 1024 * 1024, "GET trace: one response is bounded in size whatever the run");

  // What the run is doing now, in one line: read from the end of the trace, however long the trace is.
  {
    const reads: Array<[number, number]> = [];
    const counting = { state: (id: string) => store.state(id), read: (id: string, after?: number, limit?: number) => (reads.push([after ?? 0, limit ?? 0]), store.read(id, after, limit)) } as unknown as TraceStore;
    const cache: LastStepCache = new Map();
    const first = traceLastStep(counting, run.id, cache);
    const body = first.body as { line?: string; lastSeq: number; final: boolean };
    ok(first.status === 200 && typeof body.line === "string" && body.line.length > 0 && body.line.length <= 120 && !body.line.includes("\n"), `last step: a run's latest step as one short line (${body.line})`);
    same(body.line, lastStepLine(all), "… the same line the whole trace gives");
    ok(reads.length >= 1 && reads.every(([after, limit]) => limit <= 40 && after >= body.lastSeq - 400) && reads.reduce((n, [, limit]) => n + limit, 0) <= 400, `… found by reading only the end of the trace (${reads.length} read(s) of at most 40 events, of ${body.lastSeq})`);
    ok(JSON.stringify(first.body).length < 1024, "… in an answer of a few hundred bytes");
    reads.length = 0;
    same([(traceLastStep(counting, run.id, cache).body as { line?: string }).line, reads.length], [body.line, 0], "… and a trace that has not grown is not read again");
    same(traceLastStep(store, "nope0000").status, 404, "last step: an unknown run is a 404");
    same([lastStepLine([]), lastStepLine([{ seq: 1, ts: START, tsSource: "observed", type: "human.request", id: "gate:K:g", kind: "gate", prompt: "Approve K" } as unknown as TraceEvent])], [undefined, "Waiting on a person: Approve K"], "no step, no line; a request to a person is a step too");
  }

  // A slow reader: nothing more is read from the store until the connection has drained.
  const frames: string[] = [];
  const drains: (() => void)[] = [];
  let ended = 0;
  const stop = followTrace(store, run.id, 0, { write: (f) => (frames.push(f), false), onDrain: (fn) => drains.push(fn), end: () => ended++ });
  same([frames.length, drains.length, ended], [1, 1, 0], "stream: after a write the connection did not take, the stream waits");
  await new Promise((r) => setTimeout(r, 30));
  same(frames.length, 1, "… also when its timer fires");
  for (let guard = 0; drains.length && guard < 50; guard++) drains.shift()!();
  const got = sseOf(frames);
  same([got.at(-1)?.event, ended, got.filter((g) => g.event === "trace").flatMap((g) => g.data.events).length], ["end", 1, all.length], "… and goes on, frame by frame, as the connection drains — every event once, then the end");
  ok(got.filter((g) => g.event === "trace").length >= 2 && got.filter((g) => g.event === "trace").every((g) => g.data.events.length <= 500), "… in frames of bounded size");
  stop?.();
}

// --- a reader whose cursor is of an earlier build of the trace -------------------------------------------
{
  const run = addRun("bbbb0002", claudeCodeAdapter, null, "running", new Date(clock).toISOString());
  const lines = fs.readFileSync(path.join(FIXTURES, "done.log"), "utf8").trimEnd().split("\n");
  fs.writeFileSync(run.logFile, lines.slice(0, 3).join("\n") + "\n");
  const frames: string[] = [];
  const stop1 = followTrace(store, run.id, 0, { write: (f) => void frames.push(f), end: () => undefined }, { intervalMs: 10_000 });
  stop1?.();
  const first = sseOf(frames);
  const lastId = first.at(-1)!.id as string;
  ok(first.every((g) => g.event === "trace") && /^1:\d+$/.test(lastId), "stream: a live run's frames carry `<epoch>:<seq>` ids");
  same(parseCursor(lastId), { epoch: 1, after: Number(lastId.split(":")[1]) }, "… which a reconnect sends back as its cursor");
  same([parseCursor("17"), parseCursor(undefined, { after: "9", epoch: "2" }), parseCursor(undefined, { after: "x" }), parseCursor("junk")], [{ after: 17 }, { after: 9, epoch: 2 }, { after: 0 }, { after: 0 }], "… a bare seq and the query form are read too");

  // The server restarts and the log has grown: the trace is built again and what was sent no longer stands.
  store = newStore();
  fs.appendFileSync(run.logFile, lines.slice(3, 5).join("\n") + "\n");
  clock += 2000;
  const again: string[] = [];
  const stop2 = followTrace(store, run.id, parseCursor(lastId), { write: (f) => void again.push(f), end: () => undefined }, { intervalMs: 10_000 });
  stop2?.();
  const second = sseOf(again);
  same([second[0].event, second[0].data, second[0].id], ["reset", { epoch: 2 }, "2:0"], "reconnect after a rebuild: the stream says `reset` first");
  same([second[1].event, second[1].data.epoch, second[1].data.events[0].seq, second[1].data.events.some((e: TraceEvent) => e.type === "tool.result")], ["trace", 2, 1, true], "… then sends the trace from its start, the new events included");
  // Same build: only what is new.
  const tail: string[] = [];
  followTrace(store, run.id, { epoch: 2, after: 2 }, { write: (f) => void tail.push(f), end: () => undefined }, { intervalMs: 10_000 })?.();
  same([sseOf(tail)[0].event, sseOf(tail)[0].data.events[0].seq], ["trace", 3], "a cursor of the current build continues after its seq, without a reset");

  // The page.
  const stale = tracePage(store, run.id, { after: "3", epoch: "1" }).body as any;
  same([stale.reset, stale.epoch, stale.events[0].seq], [true, 2, 1], "GET trace with the epoch of an earlier build: `reset`, and the events from the start");
  const current = tracePage(store, run.id, { after: "3", epoch: "2" }).body as any;
  same([current.reset, current.events[0].seq], [undefined, 4], "… with the current one: the page after the cursor");

  // --- the run's process is gone but the run is not recorded as ended yet ---------------------------------
  const before = store.read(run.id)!;
  same([before.live, before.final, of(before.events, "run.ended").length], [true, false, 0], "a run still recorded as running has no run.ended, whatever became of its process");
  const live: string[] = [];
  let liveEnded = 0;
  const stop3 = followTrace(store, run.id, 0, { write: (f) => void live.push(f), end: () => liveEnded++ }, { intervalMs: 10 });
  await new Promise((r) => setTimeout(r, 60));
  ok(liveEnded === 0 && sseOf(live).every((g) => g.event === "trace") && !sseOf(live).flatMap((g) => g.data.events).some((e: TraceEvent) => e.type === "run.ended"), "stream: … and its stream stays open, without a run.ended that says `running`");
  // The registry records how it ended.
  clock += 1000;
  Object.assign(run, { status: "interrupted", endReason: "no final result (killed, crashed or cut off)", endedAt: new Date(clock).toISOString() });
  await new Promise((r) => setTimeout(r, 60));
  const done = sseOf(live);
  const endedEvent = done.flatMap((g) => (g.event === "trace" ? g.data.events : [])).find((e: TraceEvent) => e.type === "run.ended");
  same([done.at(-1)?.event, liveEnded, endedEvent?.status, endedEvent?.isError, done.some((g) => g.event === "reset")], ["end", 1, "interrupted", true, false], "… until the run is recorded as ended: then run.ended carries the recorded status, appended to the same stream");
  stop3?.();

  // A cursor past the end of a finished trace.
  const past: string[] = [];
  followTrace(store, run.id, 9999, { write: (f) => void past.push(f), end: () => undefined });
  same(sseOf(past).map((g) => g.event), ["reset", "trace", "end"], "a cursor past the end of the trace is not answered with a bare `end`: reset, the trace, the end");
}

// --- redaction by how a credential is written -------------------------------------------------------------
{
  same(
    ["accessToken", "clientSecret", "dbPassword", "privateKey", "secretKey", "passphrase", "API_KEY", "x-api-key", "authorization", "set-cookie"].map(isCredentialKey),
    Array(10).fill(true),
    "credential keys are recognised in camelCase and with separators",
  );
  same(["max_tokens", "inputTokens", "tokens", "token_count", "password_file", "auth_type", "keyboard", "primaryKey", "cache_key", "author"].map(isCredentialKey), Array(10).fill(false), "… keys about a credential, counts and look-alikes are not");

  const r = makeRedactor((s) => s);
  same(
    r.value({ accessToken: "abcdef12", clientSecret: "x1", dbPassword: 12345678, privateKey: ["k1", "k2"], secretKey: { part: "zz", n: 7 }, passphrase: "p", auth: "none", max_tokens: 4096, password: true, authToken: "env:TOKEN", command: "echo hi" }),
    { accessToken: "[redacted]", clientSecret: "[redacted]", dbPassword: "[redacted]", privateKey: ["[redacted]", "[redacted]"], secretKey: { part: "[redacted]", n: "[redacted]" }, passphrase: "[redacted]", auth: "none", max_tokens: 4096, password: true, authToken: "env:TOKEN", command: "echo hi" },
    "under a credential key every text and number is masked, short or nested; a reference, a flag and a count are kept",
  );
  const MASKED: [string, string][] = [
    ["curl -H 'Authorization: token abcdefghijklmnopqrstuvwxyz012345' https://x.test", "curl -H 'Authorization: token [redacted]' https://x.test"],
    ['curl -H "Authorization: Bearer abcdefghijklmnop123" x', 'curl -H "Authorization: Bearer [redacted]" x'],
    ["curl -u alice:hunter2 https://x.test", "curl -u alice:[redacted] https://x.test"],
    ["git clone https://alice:pw12345@host.test/repo.git", "git clone https://alice:[redacted]@host.test/repo.git"],
    ["export API_KEY=abc123", "export API_KEY=[redacted]"],
    ["login password=hunter2 ok", "login password=[redacted] ok"],
    ["mysql --password=abc --host db", "mysql --password=[redacted] --host db"],
    ["tool --token abc123 --max-tokens 100", "tool --token [redacted] --max-tokens 100"],
    ['{"access_token":"abc123def","expires_in":3600,"max_tokens":4096}', '{"access_token":"[redacted]","expires_in":3600,"max_tokens":4096}'],
    ['{\\"refreshToken\\": \\"abc123def\\"}', '{\\"refreshToken\\": \\"[redacted]\\"}'],
    ['password = "s3cret!"', 'password = "[redacted]"'],
    ["see https://x.test/a?token=abcd1234&x=1", "see https://x.test/a?token=[redacted]&x=1"],
    ["bot xoxb-1234-5678-abcdefghij and app xapp-1-A0123456789-1234567890123-abcdef0123456789 printed", "bot [redacted] and app [redacted] printed"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\nafter", "-----BEGIN PRIVATE KEY----- [redacted]\nafter"],
  ];
  for (const [from, to] of MASKED) same(maskCredentials(from), to, `masked: ${from.slice(0, 50)}`);
  const KEPT = ["Basic implementation of the feature", "Bearer authentication is required", "Authorization: required", "const token = getToken();", "foo(token=token)", "token: the thing we need", "max_tokens=4096 token_count=5", "docker run -u 1000:1000 img", "tokens: 1234 input_tokens: 55", "The password must be 12 characters long."];
  for (const text of KEPT) same(maskCredentials(text), text, `kept as written: ${text}`);
  const long = `${"word ".repeat(400_000)}password=hunter2`;
  const t0 = Date.now();
  ok(maskCredentials(long).endsWith("password=[redacted]") && Date.now() - t0 < 5000, "a text of megabytes is masked in linear time");

  // Through the store: a tool input and a tool result, in the events and in the blob.
  const run = addRun("bbbb0003", claudeCodeAdapter, null, "running", new Date(clock).toISOString());
  const LATE = "late-secret-value-7781";
  const jsonResult = JSON.stringify({ access_token: "tok-abc-123456", items: ["x".repeat(9000)] });
  fs.writeFileSync(
    run.logFile,
    [
      claudeCall("toolu_r1", "Bash", { command: "curl -u bob:pw99887 https://x.test && export API_KEY=k-123456", env: { clientSecret: "cs-1" }, note: `uses ${LATE}` }),
      claudeResult("toolu_r1", jsonResult),
    ].join("\n") + "\n",
  );
  const page = store.read(run.id)!;
  const call = of(page.events, "tool.call")[0];
  same(call.input.value, { command: "curl -u bob:[redacted] https://x.test && export API_KEY=[redacted]", env: { clientSecret: "[redacted]" }, note: `uses ${LATE}` }, "a tool input: the password after -u, the exported key and the camelCase key are masked");
  const result = of(page.events, "tool.result")[0];
  const blob = store.blob(run.id, result.output.blobRef as string)!;
  ok(result.output.truncated && !JSON.stringify(result).includes("tok-abc-123456") && !JSON.stringify(blob).includes("tok-abc-123456") && JSON.stringify(blob).includes("[redacted]"), "a tool result that is JSON text: the token is masked in the event and in the stored payload");

  // A secret added in Settings while the run is going.
  ok(fs.readFileSync(eventsFile(run.id), "utf8").includes(LATE), "(a value that is not a configured secret, and is not written like one, is stored as it is)");
  process.env.TRACE_TEST_LATE = LATE;
  const cfgFile = path.join(swarmDir, "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.secrets["late-token"] = "env:TRACE_TEST_LATE";
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  store.invalidateSecrets(); // what the server does on a config change
  fs.appendFileSync(run.logFile, claudeText("msg_late", `again ${LATE}`) + "\n");
  const after = store.read(run.id)!;
  ok(!fs.readFileSync(eventsFile(run.id), "utf8").includes(LATE) && JSON.stringify(after.events).includes("again [redacted]"), "a secret added to the config is taken out at once: of what comes next, and of what the running run had stored");
  same(after.epoch, page.epoch + 1, "… the stored events changed, so the trace has a new epoch");
  Object.assign(run, { status: "stopped", endedAt: new Date(clock).toISOString() });
}

// --- log lines that name no tool ---------------------------------------------------------------------------
{
  const b = new TraceBuilder({ run: { id: "r", harness: "claude-code", startedAt: START }, usageScope: "message", reportsCost: true, parseToolId: () => null, priceFor: () => undefined, payload: payloadMaker(makeRedactor((s) => s), () => undefined), text: (s) => s });
  const at = { ts: START, source: "observed" as const };
  b.pushLine(1, claudeCodeAdapter.parseLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use" }, { type: "tool_use" }] } })), at);
  b.pushLine(2, claudeCodeAdapter.parseLine(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result" }] } })), at);
  b.finish({ status: "interrupted" }, at);
  const out = b.flush();
  same(of(out, "tool.call").map((c) => [c.id, c.name]), [["anon-1", "unknown"], ["anon-2", "unknown"]], "a tool line that names neither id nor tool: the call gets an id and a name, so readers can key on them");
  same([of(out, "tool.result").map((r) => [r.id, r.orphan]), (out.at(-1) as Ev<"run.ended">).openToolCalls], [[["anon-1", undefined]], 1], "… and a result without an id answers the oldest such call");
  ok(out.every((e) => !("id" in e) || (typeof e.id === "string" && e.id !== "")), "no event has an empty id");

  // run.started written again in one batch: only the later one is in it.
  const c = new TraceBuilder({ run: { id: "r", harness: "codex", startedAt: START }, usageScope: "turn", reportsCost: false, parseToolId: () => null, priceFor: () => undefined, payload: payloadMaker(makeRedactor((s) => s), () => undefined), text: (s) => s });
  c.pushLine(1, [{ type: "message", parentId: null, text: "hello" }], at);
  c.pushLine(2, [{ type: "run.meta", parentId: null, model: "late-model" }], at);
  const batch = c.flush();
  same([of(batch, "run.started").length, batch[0].type, (batch[0] as Ev<"run.started">).model], [1, "run.started", "late-model"], "run.started written again within one batch is there once, with what the log said last");
}

// --- a stored trace is read from disk, not held in memory -------------------------------------------------
{
  const fresh = newStore();
  const a = fresh.read("bbbb0001", 100, 5)!;
  same([a.events.map((e) => e.seq), a.more, a.epoch], [[101, 102, 103, 104, 105], true, 1], "a new server process serves any part of a stored trace by its index");
  fs.appendFileSync(eventsFile("bbbb0001"), '{"cut":');
  const cut = newStore().read("bbbb0001", 0, 1)!;
  same([cut.events[0].seq, cut.epoch, fs.readFileSync(eventsFile("bbbb0001"), "utf8").includes('{"cut":')], [1, 2, false], "a stored trace whose file was cut short is built again from the log — under a new epoch, as its readers cannot be told what changed");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`trace: ok — ${checks} checks`);
