/**
 * What an agent is called and what it does, from what the server says about
 * it (GET /api/config `agents`: every agent in use, with the name and the
 * description of its definition). The client names no agent itself.
 *
 * Pure: no React, no fetch.
 */

export interface AgentInfo {
  name: string;
  description: string;
}
export type AgentInfos = Record<string, AgentInfo>;

/** Words that keep a fixed casing inside an agent name. */
const AGENT_WORD: Record<string, string> = { pr: "Pr", prs: "Prs", ui: "UI", ci: "Ci" };

/** A display name from an agent id: one PascalCase word. Already-Pascal names pass through. */
export function agentDisplayName(id: string | null | undefined): string {
  if (!id) return "";
  if (!/[-_:\s]/.test(id) && /^[A-Z]/.test(id)) return id;
  return id
    .split(/[-_:\s]+/)
    .filter(Boolean)
    .map((p) => AGENT_WORD[p.toLowerCase()] ?? p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

/** The `agents` of the server's config as the client keeps them; anything malformed is dropped or filled in from the id. */
export function agentInfosFrom(agents: unknown): AgentInfos {
  const out: AgentInfos = {};
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) return out;
  for (const [id, v] of Object.entries(agents as Record<string, { name?: unknown; description?: unknown } | null>)) {
    out[id] = { name: typeof v?.name === "string" && v.name ? v.name : agentDisplayName(id), description: typeof v?.description === "string" ? v.description : "" };
  }
  return out;
}

/** What to call an agent: the name the server gives it, else one made from its id; `fallback` when there is no agent. */
export function agentNameOf(agents: AgentInfos, id: string | null | undefined, fallback = ""): string {
  if (!id) return fallback;
  return agents[id]?.name ?? agentDisplayName(id);
}

const SUMMARY_MAX = 260;

/**
 * What an agent does, in a sentence: the beginning of its definition's
 * description (the whole of it is written for the agent itself and runs to
 * a paragraph). "" when the server gave none.
 */
export function agentSummaryOf(agents: AgentInfos, id: string | null | undefined): string {
  const text = (id ? agents[id]?.description : "")?.replace(/\s+/g, " ").trim() ?? "";
  if (!text) return "";
  // A sentence ends at a full stop followed by a capital: "e.g. a" does not end one.
  const end = text.search(/[.!?](?=\s+[A-Z`"(])/);
  const first = end < 0 ? text : text.slice(0, end + 1);
  return first.length > SUMMARY_MAX ? `${first.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : first;
}
