/**
 * Run log → readable activity feed, for the run/feature log views and the
 * recovery brief. Reads the harness adapter's normalised events, so it is the
 * same for every harness.
 *
 * A feed that leaves the server (the log views) is given a `redact`: the
 * same redactor the run's trace is stored with, applied to every text and
 * tool input before it is summarised or cut, so the log view shows no
 * secret the trace hides.
 */
import fs from "node:fs";

import { getHarness, type HarnessAdapter, type RunEvent } from "./harness/index.ts";

/** A readable activity event derived from an agent run's log. */
export interface ActivityEvent {
  kind: "system" | "text" | "tool" | "result" | "final" | "error";
  text: string;
}

/** Short, human-readable summary of a tool call's input. */
function summariseToolInput(name: string, input: any): string {
  if (!input || typeof input !== "object") return name;
  if (typeof input.command === "string") return `${name}: ${input.command}`;
  if (typeof input.query === "string") return `${name}: ${input.query}`;
  if (typeof input.path === "string") return `${name}: ${input.path}`;
  if (typeof input.id === "string") return `${name}: ${input.id}`;
  if (typeof input.team === "string") return `${name}: ${input.team}`;
  if (typeof input.prompt === "string") return `${name}: ${String(input.prompt).slice(0, 80)}`;
  const keys = Object.keys(input);
  return keys.length ? `${name} (${keys.slice(0, 4).join(", ")})` : name;
}

/**
 * Parse any headless-agent log file into a readable activity feed.
 * With `parent` (a subagent dispatch's tool-call id), only that dispatched
 * subagent's events: its brief, its own messages/tool calls, and how it ended.
 */
export function parseRunLogFile(file: string, parent?: string, harness: HarnessAdapter = getHarness(), redact?: LogRedactor): ActivityEvent[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const events: ActivityEvent[] = [];
  for (const line of raw.split("\n")) {
    for (const parsed of harness.parseLine(line)) {
      const e = redact ? redacted(parsed, redact) : parsed;
      if (parent && e.parentId !== parent) {
        const sub = subagentEvent(e, parent);
        if (sub) events.push(sub);
        continue;
      }
      if (e.type === "session.started") {
        events.push({ kind: "system", text: `session started (model ${typeof e.model === "string" ? e.model : "?"})` });
      } else if (e.type === "message") {
        if (e.text.trim()) events.push({ kind: "text", text: e.text.trim() });
      } else if (e.type === "tool.call") {
        events.push({ kind: "tool", text: summariseToolInput(e.name, e.input) });
      } else if (e.type === "tool.result") {
        const trimmed = e.text.trim().slice(0, 200);
        if (trimmed) events.push({ kind: "result", text: trimmed });
      } else if (e.type === "run.ended") {
        events.push({ kind: e.isError ? "error" : "final", text: e.result ?? e.subtype ?? "done" });
      }
    }
  }
  return events;
}

/** What takes the secrets out of a feed: of a text, and of a value (a tool input) with its keys. */
export interface LogRedactor {
  text(s: string): string;
  value(v: unknown): unknown;
}

/** The event with its texts and its tool input redacted — whole, before anything is cut from them. */
function redacted(e: RunEvent, r: LogRedactor): RunEvent {
  const text = (s: unknown): string => (typeof s === "string" ? r.text(s) : "");
  const opt = (s: unknown): string | undefined => (typeof s === "string" ? r.text(s) : undefined);
  switch (e.type) {
    case "message":
    case "tool.result":
      return { ...e, text: text(e.text) };
    case "tool.call":
      return {
        ...e,
        name: text(e.name),
        input: r.value(e.input),
        ...(e.subagent ? { subagent: { ...e.subagent, description: opt(e.subagent.description), prompt: opt(e.subagent.prompt) } } : {}),
      } as RunEvent;
    case "subagent.ended":
      return { ...e, ...(e.summary !== undefined ? { summary: text(e.summary) } : {}) };
    case "run.ended":
      return { ...e, ...(e.result !== undefined ? { result: text(e.result) } : {}) };
    default:
      return e;
  }
}

/**
 * For a subagent trace, an event of the parent run: the dispatch brief or how
 * the subagent ended; null = not part of this subagent (skip).
 */
function subagentEvent(e: RunEvent, parent: string): ActivityEvent | null {
  if (e.type === "tool.call" && !e.parentId) {
    if (e.id !== parent) return null;
    const input = (e.input ?? {}) as { subagent_type?: string; description?: string; prompt?: unknown };
    const who = e.subagent?.agent ?? input.subagent_type ?? e.name;
    const description = e.subagent ? e.subagent.description : input.description;
    const prompt = e.subagent ? e.subagent.prompt : input.prompt;
    return { kind: "system", text: `dispatched ${who}${description ? ` — ${description}` : ""}\n${String(prompt ?? "").slice(0, 4000)}` };
  }
  if (e.type === "tool.result" && !e.parentId) {
    if (e.toolCallId !== parent) return null;
    if (e.background) return { kind: "system", text: "running in the background" };
    return { kind: e.isError ? "error" : "final", text: e.text.trim() || "done" };
  }
  if (e.type === "subagent.ended" && e.toolCallId === parent) {
    const ok = e.status === "completed";
    const u = e.usage ? ` (${e.usage.toolUses ?? "?"} tool calls, ${Math.round((e.usage.durationMs ?? 0) / 1000)}s)` : "";
    return { kind: ok ? "final" : "error", text: `${e.status ?? "ended"}${u}: ${e.summary ?? ""}`.trim() };
  }
  return null;
}
