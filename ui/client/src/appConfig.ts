import { useSyncExternalStore } from "react";
import { BASE } from "./api";
import { RESUME_EVENT } from "./useAutoReload";
import { codeHostOf, type CodeHost, type CodeHostSettings } from "./codeHost";
import type { ModuleUi } from "./moduleApi";
import { agentInfosFrom, agentNameOf as nameOf, agentSummaryOf as summaryOf, type AgentInfos } from "./shell/agentText";
import type { Stage } from "./types";
import { NO_LIFECYCLE, lifecycleFrom, setLifecycle, type Lifecycle } from "./work/workflow";

/**
 * What the client needs from the swarm config (GET /api/config): the product
 * name, who the user is, which optional modules this server runs and the tabs
 * and sections they bring, the tracker
 * (what it is called, where issues live, what an issue key looks like, which
 * status each stage maps to), the code host, which agent owns each
 * lifecycle stage, and what every agent is called and does (from its
 * definition on the server). Nothing of this is built into the client: until
 * the config has loaded, identity is empty, every optional module counts as
 * off, no stage has an agent and no agent has a description.
 */
export type ModuleName = string;

/** Where a stage moves the issue: a status name, or a transition (with the status it ends in). */
export type StatusTarget = string | { status?: string; transition?: string };

export interface TrackerSettings {
  /** What to call the tracker (its configured label or provider name); "Tracker" when nothing is configured. */
  label: string;
  /** Issue page address with `{key}`; "" or no `{key}` = no links. */
  issueUrlTemplate: string;
  /** Regular expression source an issue key matches in full. */
  keyPattern: string;
  /** Stage → status (or transition) the engine queues when a feature enters it. */
  statusMap: Record<string, StatusTarget>;
  /** The user's team. */
  team: string;
}

export interface AppConfig {
  loaded: boolean;
  app: { name: string; description: string };
  identity: { trackerUser?: string; codeHostLogin?: string };
  /** The optional modules this server runs, by id. A module that is not listed is off. */
  modules: Record<ModuleName, { enabled: boolean }>;
  /** The tabs and sections of those modules: the navigation is built from them. */
  moduleUi: ModuleUi;
  tracker: TrackerSettings;
  codeHost: CodeHostSettings;
  /** What to call the code host; "Code host" until the config has loaded. */
  codeHostLabel: string;
  /** The workflow as the board, the stage rail and the hand-off timeline draw it; empty until the config has loaded. */
  lifecycle: Lifecycle;
  /** The agent that owns each stage (config `workflow.stages`); a stage without one is absent. */
  stageAgents: Record<string, string>;
  /** Every agent in use, by id: its display name and what its definition says it does. */
  agents: AgentInfos;
  /** The agent that runs on-demand test rounds; "" until the config has loaded. */
  onDemandAgent: string;
  /** The ephemeral test-environment provider (config `testing.ephemeralEnv`), when one is named. */
  ephemeralEnv?: { provider: string; enabled: boolean };
}

const INITIAL: AppConfig = {
  loaded: false,
  app: { name: "Swarm", description: "" },
  identity: {},
  modules: {},
  moduleUi: { tabs: [], sections: [] },
  tracker: { label: "Tracker", issueUrlTemplate: "", keyPattern: "[A-Z][A-Z0-9]+-\\d+", statusMap: {}, team: "" },
  codeHost: { provider: "" },
  codeHostLabel: "Code host",
  lifecycle: NO_LIFECYCLE,
  stageAgents: {},
  agents: {},
  onDemandAgent: "",
};

let current: AppConfig = INITIAL;
const listeners = new Set<() => void>();
let started = false;

const capital = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);

async function load(): Promise<void> {
  const res = await fetch(`${BASE}/api/config`);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const c = await res.json();
  const env = c.testing?.ephemeralEnv;
  const next: AppConfig = {
    loaded: true,
    app: { name: c.app?.name || INITIAL.app.name, description: c.app?.description ?? "" },
    identity: c.identity ?? {},
    modules: c.modules ?? {},
    moduleUi: { tabs: Array.isArray(c.moduleUi?.tabs) ? c.moduleUi.tabs : [], sections: Array.isArray(c.moduleUi?.sections) ? c.moduleUi.sections : [] },
    tracker: {
      label: capital(c.tracker?.label || INITIAL.tracker.label),
      issueUrlTemplate: c.tracker?.issueUrlTemplate ?? "",
      keyPattern: c.tracker?.keyPattern || INITIAL.tracker.keyPattern,
      statusMap: c.tracker?.statusMap ?? {},
      team: c.tracker?.team ?? "",
    },
    codeHost: { provider: c.codeHost?.provider ?? "", host: c.codeHost?.host, org: c.codeHost?.org },
    codeHostLabel: c.codeHost?.label || INITIAL.codeHostLabel,
    lifecycle: lifecycleFrom(c.lifecycle),
    stageAgents: stageAgentsFrom(c.stageAgents) ?? stageAgentsFrom(c.workflow?.stages) ?? {},
    agents: agentInfosFrom(c.agents),
    onDemandAgent: typeof c.onDemandAgent === "string" ? c.onDemandAgent : "",
    ...(env?.provider ? { ephemeralEnv: { provider: env.provider, enabled: env.enabled !== false } } : {}),
  };
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  current = next;
  setLifecycle(next.lifecycle);
  document.title = `${next.app.name} · control panel`;
  for (const fn of listeners) fn();
}

/** Stage → agent, from the server's resolved map (`stageAgents`) or the raw `workflow.stages`; a stage set to "" has no agent. */
function stageAgentsFrom(stages: unknown): Record<string, string> | undefined {
  if (!stages || typeof stages !== "object") return undefined;
  const out: Record<string, string> = {};
  // The raw `workflow.stages` is a list of stage definitions; the server's resolved map is stage → agent.
  if (Array.isArray(stages)) {
    for (const v of stages) {
      const st = v as { id?: unknown; kind?: unknown; agent?: unknown } | null;
      if (st && typeof st.id === "string" && st.kind === "agent" && typeof st.agent === "string" && st.agent) out[st.id] = st.agent;
    }
    return out;
  }
  for (const [stage, v] of Object.entries(stages as Record<string, unknown>)) {
    const agent = typeof v === "string" ? v : (v as { agent?: unknown } | null)?.agent;
    if (typeof agent === "string" && agent) out[stage] = agent;
  }
  return out;
}

/** What to call an agent (see shell/agentText.ts); `fallback` when there is no agent. */
export function agentNameOf(cfg: Pick<AppConfig, "agents">, id: string | null | undefined, fallback = ""): string {
  return nameOf(cfg.agents, id, fallback);
}

/** What an agent does, in a sentence; "" when the server gave no description. */
export function agentSummaryOf(cfg: Pick<AppConfig, "agents">, id: string | null | undefined): string {
  return summaryOf(cfg.agents, id);
}

const RETRY_MS = 10_000;
const REFRESH_MS = 5 * 60_000;

function start(): void {
  if (started) return;
  started = true;
  const tick = () => {
    void load()
      .then(() => setTimeout(tick, REFRESH_MS))
      .catch(() => setTimeout(tick, RETRY_MS));
  };
  tick();
  window.addEventListener(RESUME_EVENT, () => void load().catch(() => {}));
}

/** Read the config again now — after Settings saved something the rest of the UI shows (name, labels, stage agents). */
export function reloadAppConfig(): void {
  void load().catch(() => {});
}

function subscribe(fn: () => void): () => void {
  start();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useAppConfig(): AppConfig {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => current,
  );
}

/** The config as last loaded, for code that is not a component (optimistic updates, formatters). */
export function appConfigNow(): AppConfig {
  return current;
}

/** The agent that works a feature in `stage` (config `workflow.stages`), or null for a human gate or a terminal stage. */
export function useStageAgent(stage: Stage): string | null {
  return useAppConfig().stageAgents[stage] ?? null;
}

/** The user's login on the code host (config `identity.codeHostLogin`), to recognise their own PRs. */
export function useMe(): string | undefined {
  return useAppConfig().identity.codeHostLogin || undefined;
}

/** The code host (config `codeHost`): PR references, addresses, team names. */
export function useCodeHost(): CodeHost {
  return codeHostOf(useAppConfig().codeHost);
}

/** What the code host is called, for labels (from the server's code-host module). */
export function useCodeHostLabel(): string {
  return useAppConfig().codeHostLabel;
}

/** …and outside a component. */
export function codeHostName(): string {
  return current.codeHostLabel;
}

/** The code host outside a component. */
export function codeHostNow(): CodeHost {
  return codeHostOf(current.codeHost);
}

/** What the tracker is called, for labels: the configured name, else "Tracker". */
export function trackerName(): string {
  return current.tracker.label;
}

/** Link to an issue by key, from config `tracker.issueUrlTemplate`. Undefined when the template has no `{key}`. */
export function issueUrlFor(cfg: AppConfig, key: string): string | undefined {
  const t = cfg.tracker.issueUrlTemplate;
  return t && t.includes("{key}") ? t.replace("{key}", encodeURIComponent(key)) : undefined;
}

/** Whether `key` is an issue key of the configured tracker (config `tracker.keyPattern`). */
export function isIssueKey(cfg: AppConfig, key: string): boolean {
  try {
    return new RegExp(`^(?:${cfg.tracker.keyPattern})$`).test(key);
  } catch {
    return false;
  }
}

/**
 * What the engine queues on the tracker when a feature enters `stage`
 * (config `tracker.statusMap`): the status name it ends in and/or the
 * transition performed. Undefined when the stage is not mapped.
 */
export function statusTargetFor(cfg: AppConfig, stage: string): { target?: string; transition?: string } | undefined {
  const t = Object.prototype.hasOwnProperty.call(cfg.tracker.statusMap, stage) ? cfg.tracker.statusMap[stage] : undefined;
  if (!t) return undefined;
  if (typeof t === "string") return { target: t };
  const out = { ...(t.status ? { target: t.status } : {}), ...(t.transition ? { transition: t.transition } : {}) };
  return out.target || out.transition ? out : undefined;
}

/** A status target as text for people: the status name, else the transition's name. */
export function statusTargetLabel(cfg: AppConfig, stage: string): string | undefined {
  const t = statusTargetFor(cfg, stage);
  return t ? t.target ?? t.transition : undefined;
}
