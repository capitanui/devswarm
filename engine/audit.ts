/**
 * Audit log of settings changes: who, when, what — never a secret value.
 *
 * One JSON line per mutation in `.swarm/audit.log` (0600). "What" is the
 * action (an HTTP route, or a CLI command), the item it named (a connector
 * id, a secret name, a section), the command lines it made this machine able
 * to run, and the config paths that differ afterwards. Request bodies are
 * never written.
 *
 * The file is written by the UI server (ui/server/audit.ts hooks every
 * settings route) and by the engine CLI for the changes it makes itself
 * (`profile-import`). Node built-ins and the config only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { configPaths, loadConfig, redactedArgv, type McpServerConfig } from "./config.js";

/** A command line a change stored, tested or was refused: what a stdio connector starts. */
export interface AuditCommand {
  /** The connector, when it has an id. */
  id?: string;
  /** The executable and its arguments as configured: references stay references, a pasted credential is masked. */
  argv: string[];
  /** Names of the environment variables it is given. Never their values. */
  env: string[];
}

export interface AuditEntry {
  /** ISO time the change was answered. */
  at: string;
  /** Who: the OS user the server runs as, and the configured identity when there is one. */
  actor: string;
  /** How the caller authenticated: the bearer token (scripts, the dev client's proxy), the browser session, or a command on this machine. */
  via: "bearer" | "session" | "local";
  /** Address the request came from. */
  from?: string;
  /** What was called: "PUT /api/settings/:section", "cli profile-import". */
  action: string;
  /** The item the call named: { section: "workflow" }, { id: "tracker" }, { name: "TOKEN" }. */
  target: Record<string, string>;
  /** stdio command lines the call was about (saved, tested, imported or refused). */
  commands?: AuditCommand[];
  /** HTTP status of the answer (CLI: 200 or 400). */
  status: number;
  ok: boolean;
  /** Config paths that differ after the call. Paths only. */
  changed: string[];
  /** An automatic decision: the conditions its rule evaluated, each with what it found. */
  facts?: Array<{ id: string; label: string; value: string; ok: boolean }>;
}

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 200;
const MAX_COMMANDS = 50;

export function auditFile(root: string): string {
  return path.join(configPaths(root).dir, "audit.log");
}

/** Who the server acts for: the OS user, plus the configured logins. */
export function auditActor(root: string): string {
  let user = "unknown";
  try {
    user = os.userInfo().username;
  } catch {
    /* no passwd entry (a container) */
  }
  try {
    const id = loadConfig({ root }).identity;
    const who = id.codeHostLogin ?? id.trackerUser;
    return who ? `${user} (${who})` : user;
  } catch {
    return user;
  }
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The command line of an MCP entry as it may be logged, or undefined when the
 * entry is not stdio. `mcp` may be unvalidated input (a refused request is
 * logged too), so nothing about its shape is assumed.
 */
export function auditCommand(mcp: unknown, id?: string): AuditCommand | undefined {
  if (!isObject(mcp) || mcp.transport !== "stdio") return undefined;
  const argv = redactedArgv(mcp as Partial<McpServerConfig>)
    .slice(0, MAX_ARGS)
    .map((a) => (a.length > MAX_ARG_LENGTH ? `${a.slice(0, MAX_ARG_LENGTH)}…` : a));
  const env = isObject(mcp.env) ? Object.keys(mcp.env).slice(0, MAX_ARGS).map((k) => k.slice(0, MAX_ARG_LENGTH)) : [];
  return { ...(id !== undefined ? { id: id.slice(0, MAX_ARG_LENGTH) } : {}), argv, env };
}

/** The stdio command lines among a map of connectors (a config's, a profile's), for the log. */
export function auditCommands(connectors: unknown): AuditCommand[] {
  if (!isObject(connectors)) return [];
  const out: AuditCommand[] = [];
  for (const [id, c] of Object.entries(connectors)) {
    const cmd = isObject(c) ? auditCommand(c.mcp, id) : undefined;
    if (cmd) out.push(cmd);
    if (out.length >= MAX_COMMANDS) break;
  }
  return out;
}

/** Append one entry. Never throws: a full disk must not fail the change that was already made. */
export function appendAudit(root: string, entry: AuditEntry): void {
  const file = auditFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Keep one earlier file when it grows large.
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* no file yet */
    }
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (err) {
    process.stderr.write(`audit log: could not write ${file}: ${(err as Error).message}\n`);
  }
}

/** The newest `limit` entries, newest first. */
export function readAudit(root: string, limit = 100): AuditEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(auditFile(root), "utf8");
  } catch {
    return [];
  }
  const out: AuditEntry[] = [];
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    if (!lines[i]) continue;
    try {
      out.push(JSON.parse(lines[i]) as AuditEntry);
    } catch {
      /* a torn line */
    }
  }
  return out;
}
