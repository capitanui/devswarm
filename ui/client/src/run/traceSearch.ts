/**
 * Search and filters over a run's trace: by tool, by connector, errors
 * only, and text — in titles, tool names, inputs, results, the model's text
 * and reasoning. A step that matches is shown with the steps above it, so
 * the tree keeps its shape. Pure.
 */
import { BUILT_IN, ROOT_ID, payloadText, type Step, type TraceState, type TraceTree } from "./traceModel";

export interface TraceFilter {
  text: string;
  /** Tool names (full names); empty = any. */
  tools: string[];
  /** Connectors (`built-in` for the harness's own tools); empty = any. */
  connectors: string[];
  errorsOnly: boolean;
}

export const NO_FILTER: TraceFilter = { text: "", tools: [], connectors: [], errorsOnly: false };

export function filterActive(f: TraceFilter): boolean {
  return f.text.trim() !== "" || f.tools.length > 0 || f.connectors.length > 0 || f.errorsOnly;
}

export interface Facet {
  name: string;
  calls: number;
  errors: number;
}

/** The tools and connectors a run used, most used first. */
export function facets(tree: TraceTree): { tools: Facet[]; connectors: Facet[] } {
  const tools = new Map<string, Facet>();
  const connectors = new Map<string, Facet>();
  const bump = (m: Map<string, Facet>, name: string, failed: boolean) => {
    const f = m.get(name) ?? { name, calls: 0, errors: 0 };
    f.calls++;
    if (failed) f.errors++;
    m.set(name, f);
  };
  for (const id of tree.order) {
    const s = tree.steps.get(id)!;
    if (s.kind !== "tool" && s.kind !== "subagent") continue;
    const failed = s.status === "error" || s.status === "denied";
    bump(tools, s.name ?? "unknown", failed);
    bump(connectors, s.connector ?? BUILT_IN, failed);
  }
  const sorted = (m: Map<string, Facet>) => [...m.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return { tools: sorted(tools), connectors: sorted(connectors) };
}

/** Everything of a step that can be searched, in lower case. */
export function stepText(state: TraceState, s: Step): string {
  const parts: string[] = [s.title, s.detail ?? "", s.name ?? "", s.connector ?? "", s.model ?? ""];
  if (s.kind === "run") {
    parts.push(payloadText(state.started?.prompt), payloadText(state.ended?.result), state.ended?.reason ?? "");
  } else if (s.kind === "llm") {
    const t = state.turns.get(s.id);
    if (t) {
      for (const b of t.blocks) parts.push(payloadText(b.text));
      parts.push(t.delta, t.stopReason ?? "");
    }
  } else if (s.kind === "tool" || s.kind === "subagent") {
    const c = state.calls.get(s.id);
    parts.push(payloadText(c?.call?.input), payloadText(c?.result?.output), payloadText(c?.background?.output));
    const sub = state.subs.get(s.id);
    if (sub) parts.push(payloadText(sub.started?.prompt), sub.started?.description ?? "", sub.ended?.summary ?? "");
  } else if (s.kind === "human") {
    const h = state.humans.get(s.id.slice("human:".length));
    parts.push(h?.request?.prompt ?? "", (Array.isArray(h?.request?.options) ? h.request.options : []).join(" "), h?.response?.answer ?? "", h?.response?.actor ?? "");
  } else {
    const a = state.annotations.find((x) => `note:${x.seq}` === s.id);
    parts.push(a?.text ?? "", a?.kind ?? "");
  }
  return parts.map((p) => (typeof p === "string" ? p : "")).join("\n").toLowerCase();
}

/** Remembers the searchable text of each step until the step changes. */
export class SearchIndex {
  private cache = new Map<string, { key: string; text: string }>();
  textOf(state: TraceState, s: Step): string {
    const t = state.turns.get(s.id);
    const c = state.calls.get(s.id);
    const key = `${state.epoch}:${t ? `${t.lastSeq}:${t.delta.length}` : ""}:${c ? `${c.call?.seq ?? 0}:${c.result?.seq ?? 0}:${c.background?.seq ?? 0}` : ""}:${s.kind === "run" ? state.lastSeq : ""}:${s.status}`;
    const hit = this.cache.get(s.id);
    if (hit && hit.key === key) return hit.text;
    const text = stepText(state, s);
    this.cache.set(s.id, { key, text });
    return text;
  }
}

export interface Matches {
  /** A filter is set. */
  active: boolean;
  /** The steps that match, in tree order. */
  ids: string[];
  matched: Set<string>;
  /** The matching steps and the steps above them. */
  visible: Set<string>;
}

const failed = (s: Step): boolean => s.status === "error" || s.status === "denied" || s.status === "cut";

export function matchSteps(tree: TraceTree, state: TraceState, filter: TraceFilter, index: SearchIndex = new SearchIndex()): Matches {
  const active = filterActive(filter);
  const matched = new Set<string>();
  const visible = new Set<string>();
  const ids: string[] = [];
  if (!active) return { active, ids, matched, visible };
  const words = filter.text.toLowerCase().split(/\s+/).filter(Boolean);
  const tools = new Set(filter.tools);
  const connectors = new Set(filter.connectors);
  for (const id of tree.order) {
    if (id === ROOT_ID) continue;
    const s = tree.steps.get(id)!;
    const isCall = s.kind === "tool" || s.kind === "subagent";
    if (tools.size && !(isCall && tools.has(s.name ?? "unknown"))) continue;
    if (connectors.size && !(isCall && connectors.has(s.connector ?? BUILT_IN))) continue;
    if (filter.errorsOnly && !failed(s)) continue;
    if (words.length) {
      const text = index.textOf(state, s);
      if (!words.every((w) => text.includes(w))) continue;
    }
    matched.add(id);
    ids.push(id);
  }
  for (const id of ids) {
    let cur: string | null = id;
    while (cur && !visible.has(cur)) {
      visible.add(cur);
      cur = tree.steps.get(cur)?.parentId ?? null;
    }
  }
  return { active, ids, matched, visible };
}

/** The match after (or before) the selected step, wrapping round. */
export function stepMatch(m: Matches, tree: TraceTree, current: string | null, delta: 1 | -1): string | null {
  if (!m.ids.length) return null;
  const at = current ? m.ids.indexOf(current) : -1;
  if (at >= 0) return m.ids[(at + delta + m.ids.length) % m.ids.length];
  // Not on a match: the nearest one after (or before) the selection in tree order.
  const pos = current ? tree.order.indexOf(current) : -1;
  const places = m.ids.map((id) => tree.order.indexOf(id));
  if (delta === 1) return m.ids[places.findIndex((p) => p > pos)] ?? m.ids[0];
  for (let i = places.length - 1; i >= 0; i--) if (places[i] < pos) return m.ids[i];
  return m.ids[m.ids.length - 1];
}

export interface Piece {
  text: string;
  hit: boolean;
}

/**
 * A text in lower case, with — for each position in it — where in the text
 * that character came from. Lower-casing can lengthen a text (`İ` becomes
 * `i̇`, two code units), so a position found in the lower-cased text is not
 * a position in the text itself.
 */
function lowered(text: string): { lower: string; from: (i: number) => number; to: (i: number) => number } {
  const lower = text.toLowerCase();
  // The usual case: every character keeps its length, so positions are the same.
  if (lower.length === text.length) return { lower, from: (i) => i, to: (i) => i };
  let out = "";
  /** For each code unit of `out`: where the character it came from starts, and where it ends. */
  const starts: number[] = [];
  const ends: number[] = [];
  let at = 0;
  for (const ch of text) {
    const l = ch.toLowerCase();
    for (let k = 0; k < l.length; k++) {
      starts.push(at);
      ends.push(at + ch.length);
    }
    out += l;
    at += ch.length;
  }
  return { lower: out, from: (i) => starts[i] ?? text.length, to: (i) => (i <= 0 ? 0 : (ends[i - 1] ?? text.length)) };
}

/** A text cut where the search words occur, so they can be marked. The pieces, put together, are the text. */
export function highlight(given: string, query: string): Piece[] {
  // A field of a trace that should be text and is not (a number, nothing) is still shown.
  const text = typeof given === "string" ? given : given === undefined || given === null ? "" : String(given);
  const words = [...new Set((query ?? "").toLowerCase().split(/\s+/).filter(Boolean))];
  if (!words.length || !text) return [{ text, hit: false }];
  const { lower, from, to } = lowered(text);
  const marks: [number, number][] = [];
  // Found in the lower-cased text, marked in the text: a match that begins or ends inside a character takes the whole character.
  for (const w of words) for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + w.length)) marks.push([from(i), to(i + w.length)]);
  if (!marks.length) return [{ text, hit: false }];
  marks.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out: Piece[] = [];
  let at = 0;
  for (const [start0, end] of marks) {
    if (end <= at) continue;
    const start = Math.max(start0, at);
    if (start > at) out.push({ text: text.slice(at, start), hit: false });
    out.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}
