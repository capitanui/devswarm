/**
 * MCP servers a harness already has: reading its own configuration.
 *
 * A connector can name a server the harness has configured (and signed in
 * to) instead of declaring one itself (config `connectors.<id>.source:
 * "harness"`). This module is what the adapters share for that: the shape of
 * a discovered server, the parsers of each harness's configuration and
 * listing output, and the masking of anything that could be a credential.
 *
 * Two shapes, kept apart on purpose:
 *   - `HarnessMcpServer` is what leaves the process (the API, the UI): name,
 *     transport, a masked address or command line, scope, state. It never
 *     holds a header value, an environment value, a URL parameter value or a
 *     URL's user part.
 *   - `HarnessMcpEntry` is the entry as the harness wrote it, credentials
 *     included. It is read at the moment it is needed (a direct tool listing,
 *     a launch), passed to the MCP client or written to a run's private
 *     file, and never stored, returned or logged.
 *
 * Nothing here starts a process or opens a connection.
 *
 * What was relied on, per harness:
 *
 * Claude Code (read from the installed CLI: `claude mcp --help`, `claude mcp
 * list --help`, `claude --help`, and the files it writes; CLI 2.1.x)
 *   - `claude mcp add --scope user|local|project` writes the entry to
 *     `~/.claude.json` → `mcpServers` (user), `~/.claude.json` →
 *     `projects["<absolute checkout path>"].mcpServers` (local), or
 *     `<checkout>/.mcp.json` → `mcpServers` (project). `CLAUDE_CONFIG_DIR`
 *     moves `.claude.json` into that directory. Seen in the files; the
 *     precedence local > project > user is from the CLI's documentation.
 *   - An entry is `{ type: "http" | "sse", url, headers? }` or
 *     `{ type?: "stdio", command, args?, env? }`. A project file may write
 *     `${VAR}` / `${VAR:-default}` in its values (from the documentation).
 *   - `claude mcp list` prints one line per server, `<name>: <address or
 *     command> [(HTTP|SSE)] - <mark> <state>`, after connecting to each one
 *     (a health check: it starts stdio servers and calls http ones). It also
 *     shows servers that are in no file: the account's connectors and the
 *     ones plugins bring. Seen in its output. Because it connects to
 *     everything, discovery only runs it when asked to (`probe`).
 *   - A sign-in made with `claude mcp login` (OAuth) is kept by the CLI
 *     outside these files; the swarm never reads it.
 *
 * Codex (the CLI is not installed where this was written: from the
 * documentation the adapter already cites, unverified against a CLI)
 *   - `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) holds
 *     `[mcp_servers.<name>]` tables: stdio `command`, `args`, `env`,
 *     `env_vars`, `cwd`; http `url`, `bearer_token_env_var`, `http_headers`,
 *     `env_http_headers`; and `enabled`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { redactedArgv, type McpServerConfig } from "../../../engine/config.ts";

/** What the harness says about a server's connection, when it says. */
export type HarnessServerState = "connected" | "needs-auth" | "failed" | "pending-approval" | "disabled" | "not-checked";

/**
 * How the tools of a server can be listed:
 *   - `direct`: the harness's configuration holds everything needed (a stdio
 *     command, an http address with static headers) — the swarm's own MCP
 *     client lists them, no model involved;
 *   - `unknown`: an http address without headers — it may be open, or its
 *     sign-in may be held by the harness; the direct listing is tried and a
 *     refusal means the latter;
 *   - `harness`: only the harness can reach it (its sign-in is held there, or
 *     the server is in no configuration file).
 */
export type HarnessServerReach = "direct" | "unknown" | "harness";

/** One MCP server of a harness, as it may be shown. Holds no credential. */
export interface HarnessMcpServer {
  name: string;
  transport?: "stdio" | "http" | "sse" | "other";
  /** Its address or command line, with anything that could be a credential masked. */
  target?: string;
  /** Where the harness keeps it, when it says: user, local, project, account, plugin. */
  scope?: string;
  state?: HarnessServerState;
  /** The harness's own words for the state (masked, shortened). */
  stateDetail?: string;
  reach: HarnessServerReach;
  /** Whether a run can be given this server. */
  attachable: boolean;
  /** Why not, or anything else worth knowing. */
  note?: string;
}

export interface HarnessMcpDiscovery {
  harness: string;
  /** false = the harness could not be asked (see `error`): the UI offers typing the server name. */
  ok: boolean;
  servers: HarnessMcpServer[];
  /** What was read: file names (home written as ~) and subcommands. */
  sources: string[];
  /** false = implemented from documentation only, not checked against the CLI. */
  verified: boolean;
  /** The listing subcommand was run, so `state` is filled in. */
  probed?: boolean;
  note?: string;
  error?: string;
}

/** A server's entry as the harness wrote it. May hold credentials: never store, return or log one. */
export interface HarnessMcpEntry {
  name: string;
  scope: string;
  /** The entry itself, as written. */
  raw: Record<string, unknown>;
  /** The same as the swarm's MCP client takes it (references to the environment filled in), or null when it cannot speak that transport. */
  mcp: McpServerConfig | null;
  reach: HarnessServerReach;
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (o: unknown): Record<string, string> => (isObject(o) ? Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "string")) as Record<string, string> : {});

// ---------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------

const MASK = "[redacted]";
/** A long run of token characters between separators: what a key or a token looks like, whatever its issuer. */
const LONG_TOKEN_RE = /(?<![A-Za-z0-9_\-+=~])[A-Za-z0-9_\-+=~]{28,}(?![A-Za-z0-9_\-+=~])/g;

/** An address without its user part, with every parameter value and anything token-shaped masked. */
export function redactUrl(url: string): string {
  let out = String(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, `$1${MASK}@`);
  const q = out.indexOf("?");
  if (q >= 0) {
    const [query, hash = ""] = out.slice(q + 1).split("#");
    out = `${out.slice(0, q)}?${query.split("&").map((p) => (p.includes("=") ? `${p.slice(0, p.indexOf("=") + 1)}${MASK}` : p)).join("&")}${hash ? "#…" : ""}`;
  }
  const [head, ...rest] = out.split("?");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(head)?.[0] ?? "";
  return [scheme + head.slice(scheme.length).replace(LONG_TOKEN_RE, MASK), ...rest].join("?");
}

/** A command line with every argument that could be a credential masked. */
export function redactCommand(command: string, args: string[] = []): string {
  return redactedArgv({ transport: "stdio", command, args })
    .map((a, i) => (i === 0 ? a : /^[a-z][a-z0-9+.-]*:\/\//i.test(a) ? redactUrl(a) : a.replace(LONG_TOKEN_RE, MASK)))
    .join(" ");
}

/** A masked, shortened line of text the harness printed. */
function redactText(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, (m) => redactUrl(m))
    .replace(LONG_TOKEN_RE, MASK)
    .slice(0, 200);
}

/**
 * Every value of an entry that could be a credential (header values,
 * environment values, arguments, the address), for scrubbing them out of any
 * text that comes back from a connection made with it.
 */
export function entrySecretValues(entry: HarnessMcpEntry): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => void (typeof v === "string" && v.length >= 6 && out.add(v));
  for (const src of [entry.raw, entry.mcp ?? {}] as Array<Record<string, any>>) {
    for (const v of Object.values(strings(src.headers))) {
      add(v);
      add(v.replace(/^\s*\S+\s+/, "")); // "Bearer <token>": the token on its own too
    }
    for (const v of Object.values(strings(src.env))) add(v);
    for (const a of Array.isArray(src.args) ? src.args : []) if (typeof a === "string" && redactCommand("x", [a]) !== `x ${a}`) add(a);
    if (typeof src.url === "string" && redactUrl(src.url) !== src.url) {
      add(src.url);
      for (const m of src.url.matchAll(/[?&][^=&#\s]+=([^&#\s]+)/g)) add(m[1]);
      const user = /^[a-z][a-z0-9+.-]*:\/\/([^/@\s]*)@/i.exec(src.url)?.[1];
      for (const part of (user ?? "").split(":")) add(part);
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

const homeOf = (env: NodeJS.ProcessEnv): string => env.HOME || env.USERPROFILE || os.homedir();
const tilde = (file: string, env: NodeJS.ProcessEnv): string => {
  const home = homeOf(env);
  return home && file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
};

/** `${VAR}` and `${VAR:-default}` filled in from the environment, as Claude Code does for the values of an entry. */
export function expandEnvRefs(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => env[name] ?? fallback ?? "");
}

/** One entry of a Claude Code `mcpServers` map as the swarm's MCP client takes it; null for a transport it cannot speak. */
function claudeEntryMcp(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): McpServerConfig | null {
  const fill = (v: string) => expandEnvRefs(v, env);
  const map = (o: unknown) => Object.fromEntries(Object.entries(strings(o)).map(([k, v]) => [k, fill(v)]));
  const type = typeof raw.type === "string" ? raw.type : typeof raw.command === "string" ? "stdio" : typeof raw.url === "string" ? "http" : "";
  if (type === "stdio" && typeof raw.command === "string" && raw.command) {
    const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string").map(fill) : [];
    const vars = map(raw.env);
    return { transport: "stdio", command: fill(raw.command), ...(args.length ? { args } : {}), ...(Object.keys(vars).length ? { env: vars } : {}) };
  }
  if ((type === "http" || type === "sse") && typeof raw.url === "string" && /^https?:\/\//.test(fill(raw.url))) {
    const headers = map(raw.headers);
    return { transport: type, url: fill(raw.url), ...(Object.keys(headers).length ? { headers } : {}) };
  }
  return null;
}

function claudeEntry(name: string, scope: string, raw: Record<string, unknown>, env: NodeJS.ProcessEnv): HarnessMcpEntry {
  const mcp = claudeEntryMcp(raw, env);
  // A sign-in the CLI holds: an entry that names an OAuth client, or a headers helper it runs itself.
  const held = isObject(raw.oauth) || typeof raw.headersHelper === "string";
  const reach: HarnessServerReach = !mcp || held ? "harness" : mcp.transport === "stdio" || Object.keys(mcp.headers ?? {}).length ? "direct" : "unknown";
  return { name, scope, raw, mcp, reach };
}

/** The files Claude Code keeps MCP servers in, for a checkout. */
export function claudeConfigFiles(env: NodeJS.ProcessEnv, repoDir: string): { user: string; project: string } {
  return { user: path.join(env.CLAUDE_CONFIG_DIR || homeOf(env), ".claude.json"), project: path.join(repoDir, ".mcp.json") };
}

/**
 * The MCP servers in Claude Code's configuration files for a checkout: user,
 * project and local scope, the narrower scope winning for a name that is in
 * several. A file that is missing or unreadable contributes nothing.
 */
export function readClaudeMcpEntries(o: { env: NodeJS.ProcessEnv; repoDir: string }): { entries: HarnessMcpEntry[]; sources: string[] } {
  const files = claudeConfigFiles(o.env, o.repoDir);
  const sources: string[] = [];
  const byName = new Map<string, HarnessMcpEntry>();
  const read = (file: string): Record<string, any> | null => {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return isObject(data) ? data : null;
    } catch {
      return null;
    }
  };
  const take = (servers: unknown, scope: string) => {
    for (const [name, raw] of Object.entries(isObject(servers) ? servers : {})) if (isObject(raw)) byName.set(name, claudeEntry(name, scope, raw, o.env));
  };
  const user = read(files.user);
  if (user) {
    sources.push(tilde(files.user, o.env));
    take(user.mcpServers, "user");
  }
  const project = read(files.project);
  if (project) {
    sources.push(path.join("<checkout>", ".mcp.json"));
    take(project.mcpServers, "project");
  }
  if (user && isObject(user.projects)) {
    const own = Object.hasOwn(user.projects, o.repoDir) ? user.projects[o.repoDir] : undefined;
    if (isObject(own)) take(own.mcpServers, "local");
  }
  return { entries: [...byName.values()], sources };
}

/** A discovered entry as it may be shown. */
export function describeEntry(e: HarnessMcpEntry): HarnessMcpServer {
  const raw = e.raw;
  const transport: HarnessMcpServer["transport"] = e.mcp ? e.mcp.transport : typeof raw.type === "string" && ["stdio", "http", "sse"].includes(raw.type) ? (raw.type as "stdio") : "other";
  const target =
    typeof raw.command === "string" ? redactCommand(raw.command, Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : []) : typeof raw.url === "string" ? redactUrl(raw.url) : undefined;
  return {
    name: e.name,
    transport,
    ...(target ? { target } : {}),
    scope: e.scope,
    reach: e.reach,
    attachable: true,
    ...(e.reach === "harness" ? { note: "its sign-in is held by the harness: its tools can only be listed through the harness" } : {}),
  };
}

export interface ListedHarnessServer {
  name: string;
  target: string;
  transport?: "http" | "sse";
  state: HarnessServerState;
  stateDetail?: string;
}

/**
 * The lines of `claude mcp list`: `<name>: <address or command> [(HTTP|SSE)]
 * - <mark> <state>`. A name may itself contain colons (a plugin's server), so
 * it ends at the first colon that is followed by a space; the state starts
 * after the last " - " that is followed by one of the marks.
 */
export function parseClaudeMcpList(output: string): ListedHarnessServer[] {
  const out: ListedHarnessServer[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^(.+?): (.*) - (✓|✔|✗|✘|!|⏸|-|○|◯) (.*)$/u.exec(line.trim());
    if (!m) continue;
    const [, name, body, mark, words] = m;
    const kind = /\((HTTP|SSE)\)\s*$/.exec(body);
    const target = body.replace(/\s*\((HTTP|SSE)\)\s*$/, "").trim();
    const state: HarnessServerState =
      mark === "✓" || mark === "✔"
        ? "connected"
        : /needs auth/i.test(words)
          ? "needs-auth"
          : /pending approval/i.test(words)
            ? "pending-approval"
            : /disabled/i.test(words)
              ? "disabled"
              : /not checked/i.test(words)
                ? "not-checked"
                : "failed";
    out.push({ name, target, ...(kind ? { transport: kind[1].toLowerCase() as "http" | "sse" } : {}), state, stateDetail: redactText(words) });
  }
  return out;
}

/** The discovery result for Claude Code from its files and, when it was run, its listing. */
export function claudeDiscovery(harness: string, files: { entries: HarnessMcpEntry[]; sources: string[] }, listed?: ListedHarnessServer[]): HarnessMcpDiscovery {
  const servers = files.entries.map(describeEntry);
  const byName = new Map(servers.map((s) => [s.name, s]));
  for (const l of listed ?? []) {
    const known = byName.get(l.name);
    if (known) {
      known.state = l.state;
      if (l.stateDetail) known.stateDetail = l.stateDetail;
      continue;
    }
    // In the listing but in no file: the account's connectors and the servers plugins bring.
    const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(l.target);
    const [command, ...args] = l.target.split(/\s+/);
    const server: HarnessMcpServer = {
      name: l.name,
      transport: isUrl ? (l.transport ?? "http") : "stdio",
      target: isUrl ? redactUrl(l.target) : redactCommand(command, args),
      scope: /^plugin:/.test(l.name) ? "plugin" : "account",
      state: l.state,
      ...(l.stateDetail ? { stateDetail: l.stateDetail } : {}),
      reach: "harness",
      attachable: false,
      note: "not in a configuration file of the harness (it comes from the account or a plugin): a run is limited to the servers it is given by file, so this one cannot be attached — add it to the harness itself (user scope) to use it",
    };
    servers.push(server);
    byName.set(l.name, server);
  }
  return { harness, ok: true, servers, sources: [...files.sources, ...(listed ? ["claude mcp list"] : [])], verified: true, ...(listed ? { probed: true } : {}) };
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

/** Where Codex keeps its configuration. */
export function codexConfigFile(env: NodeJS.ProcessEnv): string {
  return path.join(env.CODEX_HOME || path.join(homeOf(env), ".codex"), "config.toml");
}

/** A TOML value of the kinds an MCP entry uses: string, boolean, number, list of strings, inline table of strings. Anything else is undefined. */
function tomlValue(text: string): unknown {
  const t = text.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  const str = (s: string): string | undefined => {
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      try {
        return JSON.parse(s.replace(/\\U[0-9a-fA-F]{8}/g, "?")) as string;
      } catch {
        return undefined;
      }
    }
    return s.startsWith("'") && s.endsWith("'") && s.length >= 2 ? s.slice(1, -1) : undefined;
  };
  /** Split at top-level commas (not inside a string). */
  const parts = (body: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let quote = "";
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (quote) {
        cur += ch;
        if (ch === "\\" && quote === '"') cur += body[++i] ?? "";
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ",") {
        out.push(cur);
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out.map((p) => p.trim()).filter(Boolean);
  };
  if (t.startsWith("[") && t.endsWith("]")) return parts(t.slice(1, -1)).map(str).filter((v): v is string => v !== undefined);
  if (t.startsWith("{") && t.endsWith("}")) {
    const out: Record<string, string> = {};
    for (const p of parts(t.slice(1, -1))) {
      const eq = p.indexOf("=");
      const v = eq > 0 ? str(p.slice(eq + 1).trim()) : undefined;
      if (v !== undefined) out[tomlBareKey(p.slice(0, eq))] = v;
    }
    return out;
  }
  return str(t);
}

const tomlBareKey = (k: string): string => {
  const t = k.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
};

/** A line without its comment (a `#` outside a string). */
function stripComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

/**
 * The `[mcp_servers.<name>]` tables of a Codex config.toml (and their
 * `.env` / `.http_headers` / `.env_http_headers` sub-tables). A small reader
 * for exactly that: everything else in the file is skipped.
 */
export function parseCodexMcpServers(toml: string): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  let target: Record<string, unknown> | null = null;
  const lines = toml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = stripComment(lines[i]).trim();
    if (!line) continue;
    const header = /^\[\s*mcp_servers\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*(?:\.\s*([A-Za-z0-9_-]+)\s*)?\]$/.exec(line);
    if (header) {
      const server = (out[tomlBareKey(header[1])] ??= {});
      target = header[2] ? ((server[header[2]] ??= {}) as Record<string, unknown>) : server;
      continue;
    }
    if (line.startsWith("[")) {
      target = null;
      continue;
    }
    if (!target) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    // A list or table written over several lines: read on until its brackets close.
    const open = (s: string) => (s.match(/[[{]/g)?.length ?? 0) - (s.match(/[\]}]/g)?.length ?? 0);
    while (open(line.slice(eq + 1)) > 0 && i + 1 < lines.length) line += ` ${stripComment(lines[++i]).trim()}`;
    const value = tomlValue(line.slice(eq + 1).replace(/,\s*([\]}])/g, "$1"));
    if (value !== undefined) target[tomlBareKey(line.slice(0, eq))] = value;
  }
  return out;
}

/** The entries of a Codex configuration, as the swarm's MCP client takes them where it can. */
export function codexMcpEntriesOf(toml: string, env: NodeJS.ProcessEnv): HarnessMcpEntry[] {
  return Object.entries(parseCodexMcpServers(toml)).map(([name, raw]) => {
    let mcp: McpServerConfig | null = null;
    let reach: HarnessServerReach = "harness";
    if (typeof raw.command === "string" && raw.command) {
      const vars = { ...strings(raw.env) };
      // `env_vars` forwards variables of the CLI's own environment by name.
      for (const n of Array.isArray(raw.env_vars) ? raw.env_vars : []) if (typeof n === "string" && env[n] !== undefined) vars[n] = env[n]!;
      const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : [];
      mcp = { transport: "stdio", command: raw.command, ...(args.length ? { args } : {}), ...(Object.keys(vars).length ? { env: vars } : {}) };
      reach = "direct";
    } else if (typeof raw.url === "string" && /^https?:\/\//.test(raw.url)) {
      const headers: Record<string, string> = { ...strings(raw.http_headers) };
      for (const [h, n] of Object.entries(strings(raw.env_http_headers))) if (env[n]) headers[h] = env[n]!;
      const bearer = typeof raw.bearer_token_env_var === "string" ? env[raw.bearer_token_env_var] : undefined;
      if (bearer) headers.Authorization = `Bearer ${bearer}`;
      mcp = { transport: "http", url: raw.url, ...(Object.keys(headers).length ? { headers } : {}) };
      reach = Object.keys(headers).length ? "direct" : "unknown";
    }
    return { name, scope: "user", raw, mcp, reach };
  });
}

/** The discovery result for Codex from its configuration file. */
export function codexDiscovery(harness: string, entries: HarnessMcpEntry[], source: string): HarnessMcpDiscovery {
  return {
    harness,
    ok: true,
    servers: entries.map((e) => ({ ...describeEntry(e), ...(e.raw.enabled === false ? { state: "disabled" as const } : {}) })),
    sources: [source],
    verified: false,
    note: "read from the Codex configuration file as its documentation describes it; not checked against an installed CLI",
  };
}

export { tilde as homeRelative };
