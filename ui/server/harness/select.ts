/**
 * Which harness runs an agent.
 *
 * The order to try them in comes from, first match wins:
 *   - the launch itself (`LaunchOptions.harness`): a resume or a recovery
 *     names the harness that owns the session, and nothing else is tried;
 *   - config `harness.agents.<agent>.harness`, then the agent definition's
 *     `harness`, then config `harness.default`;
 * followed by the fallbacks: config `harness.agents.<agent>.fallbacks`, else
 * the definition's `fallbacks`, else config `harness.fallbacks`.
 *
 * A harness in that chain is skipped when this build does not have it, when
 * its CLI is not installed, or when it lacks something the agent needs (an
 * agent with the `subagents` ability needs a harness with native
 * sub-agents; an agent whose required capability comes from a connector that
 * another harness provides cannot run here). The first one left runs the agent; the ones after it are
 * what a transient failure falls back to (../runs.ts).
 *
 * Pure: the adapters, what is installed and the config all come in.
 */
import type { Ability } from "../../../engine/agents.ts";
import type { HarnessConfig } from "../../../engine/config.ts";
import type { HarnessCapabilities } from "./types.ts";

/** Harness capabilities an agent's abilities need. An ability that is not listed needs none: every harness has a shell and file tools. */
export const ABILITY_REQUIREMENTS: Partial<Record<Ability, { capability: keyof HarnessCapabilities; what: string }>> = {
  subagents: { capability: "subagents", what: "native sub-agents" },
};

export interface HarnessCandidate {
  id: string;
  capabilities: HarnessCapabilities;
  /** Its CLI is on PATH. */
  available: boolean;
}

export interface SelectInput {
  /** Canonical agent id. */
  agent: string;
  /** The agent definition's own `harness`, `fallbacks` and (effective) abilities; undefined for an agent without a definition. */
  definition?: { harness?: string; fallbacks?: string[]; abilities?: Ability[] };
  /** Config `harness`. */
  config: HarnessConfig;
  /** The registered harnesses with whether each is installed. */
  harnesses: HarnessCandidate[];
  /** Set by a launch that names its harness: only this one is considered. */
  pinned?: string;
  /** Harnesses already tried for this piece of work (a fallback never goes back to one). */
  exclude?: string[];
  /**
   * Why a harness cannot run the agent for a reason of the configuration
   * (a capability it needs is provided by a connector of another harness),
   * or undefined when it can.
   */
  unusable?: (harness: string) => string | undefined;
}

export interface HarnessSelection {
  /** The harness to run with; undefined when none in the chain can. */
  harness?: string;
  /** What to try after it, in order, already filtered the same way. */
  fallbacks: string[];
  /** The whole chain as configured, before filtering. */
  chain: string[];
  /** Why each harness of the chain that was passed over was. */
  skipped: Array<{ harness: string; reason: string }>;
  /**
   * Set when nothing in the chain can run the agent for a reason that
   * installing a CLI would not fix (a missing capability, an unknown id):
   * the launch is refused with it.
   */
  refusal?: string;
  /**
   * Set when nothing in the chain is installed: the first registered harness
   * of the chain. Launching with it fails visibly ("could not start …"),
   * which is what a missing CLI did before there was a choice.
   */
  notInstalled?: string;
}

const own = <T,>(o: Record<string, T> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);

/** The configured order for an agent, without duplicates. */
export function harnessChain(i: Pick<SelectInput, "agent" | "definition" | "config" | "pinned">): string[] {
  if (i.pinned) return [i.pinned];
  const perAgent = own(i.config.agents, i.agent);
  const first = perAgent?.harness ?? i.definition?.harness ?? i.config.default;
  const fallbacks = perAgent?.fallbacks ?? (i.definition?.fallbacks?.length ? i.definition.fallbacks : undefined) ?? i.config.fallbacks ?? [];
  return [...new Set([first, ...fallbacks])];
}

/** What the agent needs that this harness lacks, as text; undefined when it has everything. */
export function missingForAgent(abilities: Ability[] | undefined, capabilities: HarnessCapabilities): string | undefined {
  for (const a of abilities ?? []) {
    const need = ABILITY_REQUIREMENTS[a];
    if (need && !capabilities[need.capability]) return `no ${need.what} (the agent has the '${a}' ability)`;
  }
  return undefined;
}

export function selectHarness(i: SelectInput): HarnessSelection {
  const chain = harnessChain(i);
  const byId = new Map(i.harnesses.map((h) => [h.id, h]));
  const skipped: HarnessSelection["skipped"] = [];
  const usable: string[] = [];
  let firstRegistered: string | undefined;
  let lacking = false;
  for (const id of chain) {
    if (i.exclude?.includes(id)) {
      skipped.push({ harness: id, reason: "already tried" });
      continue;
    }
    const h = byId.get(id);
    if (!h) {
      skipped.push({ harness: id, reason: "not a harness of this build" });
      continue;
    }
    const missing = missingForAgent(i.definition?.abilities, h.capabilities) ?? i.unusable?.(id);
    if (missing) {
      lacking = true;
      skipped.push({ harness: id, reason: missing });
      continue;
    }
    firstRegistered ??= id;
    if (!h.available) {
      skipped.push({ harness: id, reason: "its CLI is not installed" });
      continue;
    }
    usable.push(id);
  }
  const out: HarnessSelection = { harness: usable[0], fallbacks: usable.slice(1), chain, skipped };
  if (!out.harness) {
    if (firstRegistered) out.notInstalled = firstRegistered;
    else {
      const why = skipped.filter((s) => s.reason !== "already tried").map((s) => `${s.harness}: ${s.reason}`).join("; ");
      out.refusal = `blocked: ${i.agent} cannot run on any configured harness (${why || "none configured"})${lacking ? " — set a harness that has what it needs under Harnesses in Settings, or as the agent's `harness`" : ""}`;
    }
  }
  return out;
}
