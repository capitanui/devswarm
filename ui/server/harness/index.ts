/**
 * Harness registry: the agent CLIs a run can be executed with, by id.
 *
 * Claude Code and the Codex CLI are registered. Another harness is added by
 * implementing HarnessAdapter (./types.ts) and calling `registerHarness`.
 * Which one runs an agent is decided per launch (./select.ts).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";

import type { ConnectorConfig } from "../../../engine/config.ts";
import { connectorOfServer, connectorsForHarness, isHarnessProvided } from "../../../engine/connectors.ts";
import { entrySecretValues } from "./mcp-discovery.ts";
import { CLAUDE_CODE, claudeCodeAdapter } from "./claude-code.ts";
import { codexAdapter } from "./codex.ts";
import type { CapabilityEvidence, HarnessAdapter, HarnessCapabilities, HarnessContext } from "./types.ts";

export * from "./types.ts";
export { agentVersionOf } from "./util.ts";
export { CLAUDE_CODE, claudeCodeAdapter } from "./claude-code.ts";
export { CODEX, codexAdapter } from "./codex.ts";
export { selectHarness, harnessChain, missingForAgent, type HarnessCandidate, type HarnessSelection } from "./select.ts";
export { checkLimits } from "./watchdog.ts";
export { isTransientReason } from "./util.ts";
export type { RunsConfig } from "../../../engine/config.ts";

/** Harness of runs that name none — also every run recorded before run records had a `harness` field. */
export const DEFAULT_HARNESS = CLAUDE_CODE;

const adapters = new Map<string, HarnessAdapter>();

export function registerHarness(adapter: HarnessAdapter): void {
  adapters.set(adapter.id, adapter);
}

registerHarness(claudeCodeAdapter);
registerHarness(codexAdapter);

export function listHarnesses(): HarnessAdapter[] {
  return [...adapters.values()];
}

export function hasHarness(id: string): boolean {
  return adapters.has(id);
}

/** The adapter for a harness id (default when none is given). Throws on an unknown id — use for launching. */
export function getHarness(id?: string): HarnessAdapter {
  const adapter = adapters.get(id ?? DEFAULT_HARNESS);
  if (!adapter) throw new Error(`unknown harness '${id}' (registered: ${[...adapters.keys()].join(", ")})`);
  return adapter;
}

/**
 * The adapter that can read a recorded run: its `harness`, or the default when
 * the record has none (old records) or names one this build doesn't know.
 */
export function harnessOf(run: { harness?: string } | undefined | null): HarnessAdapter {
  return adapters.get(run?.harness ?? DEFAULT_HARNESS) ?? adapters.get(DEFAULT_HARNESS)!;
}

/**
 * The connector and tool of a tool id of `harness`, or null for a built-in
 * tool. A tool of a server the harness provides belongs to the connector
 * that names that server; a server that is no connector keeps its own name.
 */
export function connectorTool(harness: HarnessAdapter, connectors: Record<string, ConnectorConfig>, toolId: string): { server: string; tool: string } | null {
  const parsed = harness.parseToolId(toolId);
  if (!parsed) return null;
  return { server: connectorOfServer(connectorsForHarness(connectors, harness.id), parsed.server, harness.serverKey, parsed.tool) ?? parsed.server, tool: parsed.tool };
}

/**
 * Every value that could be a credential in the harnesses' own entries of
 * the servers that harness-provided connectors name, read from the
 * harnesses' configuration now. For scrubbing what a run that was given
 * such an entry writes (its trace, its log): never stored, returned or logged.
 */
export function harnessEntrySecrets(connectors: Record<string, ConnectorConfig>, ctx: HarnessContext, env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const c of Object.values(connectors)) {
    if (!isHarnessProvided(c) || !c.server || !c.harness) continue;
    try {
      const entry = adapters.get(c.harness)?.harnessMcpEntry?.(ctx, c.server, env);
      if (entry) for (const v of entrySecretValues(entry)) out.add(v);
    } catch {
      /* a configuration that cannot be read gives a run nothing either */
    }
  }
  return [...out];
}

/** One registered harness as found on this machine. */
export interface DetectedHarness {
  id: string;
  displayName: string;
  /** Its CLI is on PATH. */
  available: boolean;
  path?: string;
  /** What the CLI printed for its version (first line). */
  version?: string;
  /** Why the version could not be read (the CLI is there but did not answer). */
  versionError?: string;
  capabilities: HarnessCapabilities;
  /** How each capability flag was established, for a harness whose adapter says. */
  evidence?: Partial<Record<keyof HarnessCapabilities, CapabilityEvidence>>;
}

const VERSION_TIMEOUT_MS = 5000;
const versionCache = new Map<string, { stamp: string; version?: string; versionError?: string }>();

/** The first line a CLI prints for its version. Started directly (no shell), with a short timeout; it is not a run. */
function readVersion(file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ version?: string; versionError?: string }> {
  let stamp = "";
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}:${args.join(" ")}`;
  } catch {
    /* gone since detect() */
  }
  const hit = versionCache.get(file);
  if (hit && hit.stamp === stamp) return Promise.resolve({ version: hit.version, versionError: hit.versionError });
  return new Promise((resolve) => {
    execFile(file, [...args], { env, timeout: VERSION_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      const line = String(stdout || stderr || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 120);
      const out = err && !line ? { versionError: err.killed ? `no answer within ${VERSION_TIMEOUT_MS / 1000}s` : String(err.message).split("\n")[0].slice(0, 200) } : { version: line };
      versionCache.set(file, { stamp, ...out });
      resolve(out);
    });
  });
}

/**
 * Every registered harness with whether its CLI is installed and which
 * version it reports: each adapter's `detect()`, then `<cli> --version`.
 * No run is launched.
 */
export async function detectHarnesses(env: NodeJS.ProcessEnv = process.env): Promise<DetectedHarness[]> {
  return Promise.all(
    listHarnesses().map(async (h) => {
      const found = h.detect(env);
      const version = found.available && found.path ? await readVersion(found.path, h.versionArgs ?? ["--version"], env) : {};
      return { id: h.id, displayName: h.displayName, available: found.available, ...(found.path ? { path: found.path } : {}), ...version, capabilities: h.capabilities, ...(h.evidence ? { evidence: h.evidence } : {}) };
    }),
  );
}
