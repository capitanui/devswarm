/**
 * Capabilities of the agents that have no definition file.
 *
 * An agent with a definition gets the MCP servers its tool allowlist names.
 * One without (a job whose whole instruction is its prompt) used to get every
 * server; now it gets the servers that provide the capabilities listed here
 * and no others. An agent that is not listed gets no MCP server at all.
 *
 * Override or extend per agent in config `runs.capabilities`. The ids are the
 * vocabulary of engine/connectors.ts; "area.*" asks for everything connected
 * under an area.
 */
import type { SwarmConfig } from "../../engine/config.ts";
import { moduleRunMetadata } from "../../engine/modules.ts";

export const AGENT_CAPABILITIES: Record<string, string[]> = {
  /** Answers questions about a feature from its code and analysis. Read-only. */
  "inquiry-answerer": ["tracker.issue.get", "codehost.pr.read", "codehost.code.read", "codehost.code.search", "docs.search", "docs.read"],
  /** Carries out a user instruction for one feature; opens or updates a pull request only when told to. */
  "directive-runner": ["tracker.issue.get", "codehost.pr.read", "codehost.pr.search", "codehost.pr.create", "codehost.pr.update", "codehost.pr.updateBranch", "codehost.code.read", "codehost.code.search"],
  // The jobs of the installed optional modules that have no definition file (engine/modules.ts `runs.capabilities`).
  ...moduleRunMetadata().capabilities,
};

/** The capabilities an agent without a definition runs with: config `runs.capabilities.<agent>`, else the built-in list, else none. */
export function agentCapabilities(cfg: Pick<SwarmConfig, "runs"> | null | undefined, agent: string): string[] {
  const own = <T,>(o: Record<string, T> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);
  return own(cfg?.runs?.capabilities, agent) ?? own(AGENT_CAPABILITIES, agent) ?? [];
}
