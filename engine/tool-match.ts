/**
 * Reconciling a capability map with the tools a server really has.
 *
 * A connector preset names tools from the documentation of one MCP server;
 * the server a person connects may be another version, another server for
 * the same product, or a gateway that prefixes every name. After a connection
 * test the discovered tool list is the truth, and this module says, for every
 * tool name in a capability map: it exists (`exact`), it does not but this
 * one is probably what was meant (`closest`, with the suggestion), or nothing
 * on the server resembles it (`missing`, with the nearest few to choose from).
 *
 * A capability map decides which tools an agent may call, so a suggestion
 * must never turn a read into a write: only a discovered tool that does the
 * same kind of thing (see `toolActions`) is ever suggested or listed as an
 * alternative, however alike the names are.
 *
 * Pure and dependency-free: the server uses it for the test result and the
 * client for the connector editor (ui/client/src/settings/toolMatch.ts).
 */

/** Where a tool name in a preset comes from. */
export const TOOL_PROVENANCES = ["confirmed-from-docs", "to-be-confirmed"] as const;
export type ToolProvenance = (typeof TOOL_PROVENANCES)[number];

export type ToolMatch = "exact" | "closest" | "missing";

export interface ToolReconciliation {
  capability: string;
  /** The name in the capability map. */
  tool: string;
  match: ToolMatch;
  /** `closest`: the discovered tool to use instead. */
  suggestion?: string;
  /** `closest`: how alike the two names are, 0–1. */
  score?: number;
  /** `closest` and `missing`: other discovered tools that resemble the name, best first. */
  alternatives?: string[];
}

export interface ReconcileOptions {
  /** Tool-name prefixes the server uses interchangeably (connector `toolAliases`): prefix → its other spelling. */
  aliases?: Record<string, string>;
  /** A suggestion needs at least this likeness (default 0.5). */
  threshold?: number;
}

/** Lowercase words of a tool name: `getJiraIssue`, `jira_get_issue` and `Jira-Get-Issue` give the same three. */
export function toolNameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((t) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t));
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/**
 * How alike two tool names are, 0–1. Names that differ only in spelling
 * convention (`get_issue`, `getIssue`) are 1; a name whose words are all in
 * the other (`get_issue` in `jira_get_issue`) scores high; shared words count
 * more than shared letters.
 */
export function toolNameSimilarity(a: string, b: string): number {
  const ta = toolNameTokens(a);
  const tb = toolNameTokens(b);
  if (!ta.length || !tb.length) return 0;
  const ja = ta.join("");
  const jb = tb.join("");
  if (ja === jb) return 1;
  const sa = new Set(ta);
  const sb = new Set(tb);
  const shared = [...sa].filter((t) => sb.has(t)).length;
  const jaccard = shared / (sa.size + sb.size - shared);
  const containment = shared / Math.min(sa.size, sb.size);
  const letters = 1 - editDistance(ja, jb) / Math.max(ja.length, jb.length);
  return Math.round((0.5 * jaccard + 0.3 * containment + 0.2 * letters) * 1000) / 1000;
}

/**
 * What a tool does, by the verbs in its name. Verbs that mean the same thing
 * share a class (`get`, `list`, `read`, `search` all read), so `get_issue`
 * and `issue_read` do the same and `get_issue` and `delete_issue` do not.
 * Words that are as often a noun (`request`, `comment`, `commit`, `check`,
 * `review`, `link`, `build`, `log`) are left out on purpose.
 */
const ACTION_CLASSES: Record<string, string[]> = {
  read: ["get", "list", "search", "read", "fetch", "find", "query", "describe", "show", "view", "lookup", "count", "download", "export", "browse", "inspect"],
  create: ["create", "add", "new", "post", "insert"],
  update: ["update", "edit", "set", "modify", "patch", "change", "write", "save", "upsert", "rename"],
  delete: ["delete", "remove", "destroy", "drop", "purge", "archive", "trash", "clear", "erase", "wipe", "revoke", "uninstall", "unlink", "retire"],
  merge: ["merge", "accept", "squash"],
  run: ["run", "trigger", "rerun", "retry", "execute", "start", "restart", "dispatch", "rebuild", "replay", "play"],
  stop: ["cancel", "stop", "abort", "kill", "terminate"],
  transition: ["transition", "move"],
  approve: ["approve", "unapprove", "reject", "dismiss"],
  close: ["close", "reopen", "resolve", "unresolve", "lock", "unlock"],
  assign: ["assign", "unassign"],
  send: ["send", "reply", "notify", "publish", "share", "unshare", "invite"],
  deploy: ["deploy", "rollback", "revert", "reset", "restore", "push", "fork", "install", "enable", "disable", "grant", "upload", "import", "sync"],
};
const ACTION_OF = new Map<string, string>(Object.entries(ACTION_CLASSES).flatMap(([cls, verbs]) => verbs.map((v) => [v, cls] as [string, string])));

/**
 * The classes of action in a tool name, in the order its words have them:
 * `get_issue` → read; `create_or_update_file` → create, update; `issues` →
 * none. The first is what the tool does; a later one is often part of the
 * object's name (`get_merge_request` → read, merge).
 */
export function toolActions(name: string): string[] {
  return [...new Set(toolNameTokens(name).map((t) => ACTION_OF.get(t)).filter((c): c is string => !!c))];
}

/**
 * Whether two names do the same kind of thing. `get_merge_request` and
 * `accept_merge_request` share every word but the verb, and the verb is what
 * matters — one reads, the other merges. Two things have to hold:
 *
 *  - the leading verb of both is of the same class (or neither has one);
 *  - no word that only one of them has is a verb of another class, so
 *    `get_issue` is not `get_or_delete_issue` either.
 */
export function sameAction(a: string, b: string): boolean {
  const lead = toolActions(a)[0];
  if (lead !== toolActions(b)[0]) return false;
  const ta = new Set(toolNameTokens(a));
  const tb = new Set(toolNameTokens(b));
  const onlyOne = [...ta].filter((t) => !tb.has(t)).concat([...tb].filter((t) => !ta.has(t)));
  return onlyOne.every((t) => !ACTION_OF.has(t) || ACTION_OF.get(t) === lead);
}

/**
 * Whether `candidate` may be offered in place of `tool` without a person
 * choosing it from the server's list: it has to do the same kind of thing.
 * When neither name carries a verb this module knows, nothing says what the
 * extra words do (`issue` against `nuke_issue`), so only another spelling of
 * the very same words passes.
 */
export function interchangeable(tool: string, candidate: string): boolean {
  if (!sameAction(tool, candidate)) return false;
  if (toolActions(tool).length) return true;
  return toolNameTokens(tool).join(" ") === toolNameTokens(candidate).join(" ");
}

/** A tool name without its spelling convention: letters and digits, lowercase. */
function plainName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The other spellings of a tool name under the connector's prefix aliases. */
function aliasForms(tool: string, aliases: Record<string, string> | undefined): string[] {
  const out: string[] = [];
  for (const [a, b] of Object.entries(aliases ?? {})) {
    if (a && tool.startsWith(a)) out.push(b + tool.slice(a.length));
    if (b && tool.startsWith(b)) out.push(a + tool.slice(b.length));
  }
  return out;
}

/** The discovered tools most like `tool`, best first, with their likeness. */
export function closestTools(tool: string, discovered: string[], limit = 3, floor = 0.2): Array<{ tool: string; score: number }> {
  return discovered
    .map((d) => ({ tool: d, score: toolNameSimilarity(tool, d) }))
    .filter((c) => c.score >= floor)
    // On equal likeness (`getJobs` is as like `get_job` as `get_jobs`: a plural counts as the same word) the nearer spelling wins.
    .map((c) => ({ ...c, distance: editDistance(plainName(tool), plainName(c.tool)) }))
    .sort((x, y) => y.score - x.score || x.distance - y.distance || x.tool.length - y.tool.length || (x.tool < y.tool ? -1 : 1))
    .map(({ tool: t, score }) => ({ tool: t, score }))
    .slice(0, limit);
}

/**
 * Every tool name of a capability map against the discovered tool list, in
 * map order. Deterministic.
 */
export function reconcileTools(capabilities: Record<string, string[]>, discovered: string[], opts: ReconcileOptions = {}): ToolReconciliation[] {
  const have = new Set(discovered);
  const threshold = opts.threshold ?? 0.5;
  const out: ToolReconciliation[] = [];
  // A discovered tool that is another mapped name in the server's spelling belongs to that name:
  // `get_build` answers `getBuild`, and is not offered for `getBuildScm` as well.
  const mapped = new Set(Object.values(capabilities).flat().map(plainName));
  for (const [capability, tools] of Object.entries(capabilities)) {
    for (const tool of tools) {
      if (have.has(tool) || aliasForms(tool, opts.aliases).some((t) => have.has(t))) {
        out.push({ capability, tool, match: "exact" });
        continue;
      }
      // A name this capability already maps is not offered again.
      const own = plainName(tool);
      // …nor is a tool that does something else: a name that differs only in its verb (`get_…` against `delete_…`,
      // `accept_…`, `create_…`) is very like the mapped one and is exactly the wrong replacement. Such a tool is neither
      // the suggestion nor one of the alternatives a click applies; a person can still pick it from the server's list.
      const candidates = closestTools(tool, discovered.filter((d) => !tools.includes(d) && (plainName(d) === own || !mapped.has(plainName(d))) && interchangeable(tool, d)));
      const best = candidates[0];
      if (best && best.score >= threshold) {
        const alternatives = candidates.slice(1).map((c) => c.tool);
        out.push({ capability, tool, match: "closest", suggestion: best.tool, score: best.score, ...(alternatives.length ? { alternatives } : {}) });
      } else {
        out.push({ capability, tool, match: "missing", ...(candidates.length ? { alternatives: candidates.map((c) => c.tool) } : {}) });
      }
    }
  }
  return out;
}

/**
 * A capability map with one tool name replaced (or, with no replacement,
 * removed). A capability left without a tool is dropped. Returns a new map.
 */
export function replaceTool(capabilities: Record<string, string[]>, capability: string, tool: string, replacement?: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [cap, tools] of Object.entries(capabilities)) {
    if (cap !== capability) {
      out[cap] = [...tools];
      continue;
    }
    const next: string[] = [];
    for (const t of tools) {
      const use = t === tool ? replacement : t;
      if (use && !next.includes(use)) next.push(use);
    }
    if (next.length) out[cap] = next;
  }
  return out;
}

/**
 * A capability map with every `closest` suggestion applied. `missing` names
 * are left for a person to decide — and so is a suggestion that does not do
 * what the mapped name does, wherever the reconciliation came from.
 */
export function applySuggestions(capabilities: Record<string, string[]>, reconciliation: ToolReconciliation[]): Record<string, string[]> {
  let out = capabilities;
  for (const r of reconciliation) if (r.match === "closest" && r.suggestion && interchangeable(r.tool, r.suggestion)) out = replaceTool(out, r.capability, r.tool, r.suggestion);
  return out === capabilities ? Object.fromEntries(Object.entries(capabilities).map(([c, t]) => [c, [...t]])) : out;
}

/** How a tool name in a connector's map is known, for display. */
export type ToolStatus =
  /** The server listed it in the last test. */
  | "on-server"
  /** The server was tested and has no such tool. */
  | "not-on-server"
  /** From the preset; the server's documentation names it. */
  | "confirmed-from-docs"
  /** From the preset; a best guess until a test confirms it. */
  | "to-be-confirmed"
  /** Typed by a person, or from a preset that does not say; not tested. */
  | "unverified";

/** `discovered` is the tool list of a connection test when there was one; `provenance` the preset's markers when the connector came from one. */
export function toolStatus(tool: string, provenance: Record<string, { provenance: ToolProvenance }> | undefined, discovered?: string[]): ToolStatus {
  if (discovered) return discovered.includes(tool) ? "on-server" : "not-on-server";
  const p = provenance && Object.prototype.hasOwnProperty.call(provenance, tool) ? provenance[tool].provenance : undefined;
  return p ?? "unverified";
}

/** A capability map proposed for a server's tool list, taken from a preset whose tool names the server has under one common prefix. */
export interface MapSuggestion {
  /** The preset the map comes from. */
  preset: string;
  title: string;
  /** What the server puts in front of the preset's tool names ("" when they are the same), e.g. `linear_`. */
  prefix: string;
  /** The capabilities all of whose tools the server has, with the server's names. */
  capabilities: Record<string, string[]>;
  /** Capabilities of the preset the server has no tool for. */
  missing: string[];
  matched: number;
  total: number;
}

/**
 * Presets whose capability map fits a discovered tool list: for each, the one
 * prefix under which most of its tool names are on the server (a gateway that
 * serves several services names them `<service>_<tool>`). Only exact names
 * after the prefix count: nothing is guessed. Best fit first; a preset that
 * covers less than half of its capabilities is left out. Deterministic.
 */
export function suggestMaps(presets: Array<{ id: string; title: string; capabilities: Record<string, string[]> }>, discovered: string[], limit = 3): MapSuggestion[] {
  const have = new Set(discovered);
  const out: MapSuggestion[] = [];
  for (const preset of presets) {
    const caps = Object.entries(preset.capabilities).filter(([, tools]) => tools.length > 0);
    if (!caps.length) continue;
    const names = [...new Set(caps.flatMap(([, tools]) => tools))];
    const prefixes = new Map<string, number>([["", 0]]);
    for (const d of discovered) {
      for (const t of names) {
        if (d.length > t.length && d.endsWith(t) && /[_\-./:]$/.test(d.slice(0, -t.length))) prefixes.set(d.slice(0, -t.length), 0);
      }
    }
    for (const prefix of prefixes.keys()) prefixes.set(prefix, names.filter((t) => have.has(prefix + t)).length);
    const [prefix, hits] = [...prefixes.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1))[0];
    if (!hits) continue;
    const capabilities: Record<string, string[]> = {};
    const missing: string[] = [];
    for (const [cap, tools] of caps) {
      if (tools.every((t) => have.has(prefix + t))) capabilities[cap] = tools.map((t) => prefix + t);
      else missing.push(cap);
    }
    const matched = Object.keys(capabilities).length;
    if (matched * 2 < caps.length) continue;
    out.push({ preset: preset.id, title: preset.title, prefix, capabilities, missing, matched, total: caps.length });
  }
  return out.sort((a, b) => b.matched - a.matched || b.matched / b.total - a.matched / a.total || (a.preset < b.preset ? -1 : 1)).slice(0, limit);
}
