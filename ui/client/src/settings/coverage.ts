/**
 * Connectors at a glance: what state each connector is in, and which
 * capabilities are covered — by which connectors, for which agents. Pure:
 * built from what GET /api/connectors and the connectors section answer.
 */
import type { ConnectorInfo, ConnectorList, ConnectorsMeta, TestResult } from "./api";

export type ConnectorState = "ready" | "disabled" | "missing" | "unconfirmed" | "failing" | "testing";

export interface ConnectorStatus {
  state: ConnectorState;
  /** One or two words. */
  label: string;
  /** What is wrong, or what the last test found. */
  detail: string;
}

/** A connector's state, the worst thing first: a failed test, something it needs that is not there, a map that was never checked. */
export function connectorStatus(c: ConnectorInfo, result?: TestResult | "running"): ConnectorStatus {
  if (result === "running") return { state: "testing", label: "Testing", detail: "Asking the server for its tools…" };
  const missing = [...c.needs.secrets.filter((s) => !s.available).map((s) => `secret ${s.name}`), ...c.needs.env.filter((e) => !e.set).map((e) => `variable ${e.name}`)];
  if (result && !result.ok) return { state: "failing", label: "Test failed", detail: result.error ?? "The server did not answer." };
  if (missing.length) return { state: "missing", label: "Not usable", detail: `Missing: ${missing.join(", ")}.` };
  if (!c.enabled) return { state: "disabled", label: "Disabled", detail: "Agents are not given its tools." };
  // A connector the harness provides is usable once its tools are listed and its capability map fits them.
  if (c.source === "harness" && c.readiness && !c.readiness.ready) return { state: "unconfirmed", label: c.listed ? "Incomplete" : "Not listed", detail: c.readiness.problems.join(" ") };
  if (c.toolsConfirmed === false) return { state: "unconfirmed", label: "Unconfirmed", detail: "Its capability map has not been checked against the server's tools. Test it." };
  if (result && result.ok) return { state: "ready", label: "Ready", detail: `Tested: ${result.tools?.length ?? 0} tools in ${result.latencyMs} ms.` };
  return { state: "ready", label: "Ready", detail: "Enabled, with a confirmed capability map." };
}

/**
 * The capabilities a connector provides now. One the swarm declares provides everything it maps; one the harness
 * provides (`source: "harness"`) provides what its listed tools cover — nothing before they are listed.
 */
export function providedCapabilities(c: ConnectorInfo): string[] {
  return c.source === "harness" && c.readiness ? c.readiness.provides : Object.keys(c.capabilities);
}

export type CoverageState = "covered" | "disabled" | "none";

export interface CoverageRow {
  capability: string;
  description: string;
  write: boolean;
  /** Enabled connectors that provide it. */
  providers: string[];
  /** Connectors that map it but are disabled. */
  disabledProviders: string[];
  /** Enabled connectors that map it but do not provide it: the harness's server has not been listed, or lacks a mapped tool. */
  waitingProviders: string[];
  /** Agents that use it through one of those connectors. */
  agents: string[];
  state: CoverageState;
}

export interface Coverage {
  rows: CoverageRow[];
  covered: number;
  total: number;
  /** Capabilities agents rely on that no enabled connector provides. */
  gaps: string[];
}

export function capabilityCoverage(list: ConnectorList, meta: ConnectorsMeta | null): Coverage {
  const ids = new Set<string>(Object.keys(list.capabilities));
  for (const c of list.connectors) for (const cap of Object.keys(c.capabilities)) ids.add(cap);
  const rows: CoverageRow[] = [...ids].sort().map((capability) => {
    const maps = list.connectors.filter((c) => Object.prototype.hasOwnProperty.call(c.capabilities, capability));
    const providers = maps.filter((c) => c.enabled && providedCapabilities(c).includes(capability)).map((c) => c.id);
    const waitingProviders = maps.filter((c) => c.enabled && !providedCapabilities(c).includes(capability)).map((c) => c.id);
    const disabledProviders = maps.filter((c) => !c.enabled).map((c) => c.id);
    const agents = new Set<string>();
    for (const c of maps) for (const u of meta?.usedBy[c.id] ?? []) if (u.capabilities.includes(capability)) agents.add(u.agent);
    const info = list.capabilities[capability];
    return {
      capability,
      description: info?.description ?? "",
      write: !!info?.write,
      providers,
      disabledProviders,
      waitingProviders,
      agents: [...agents].sort(),
      state: providers.length ? "covered" : disabledProviders.length ? "disabled" : "none",
    };
  });
  return {
    rows,
    covered: rows.filter((r) => r.state === "covered").length,
    total: rows.length,
    gaps: rows.filter((r) => r.state !== "covered" && r.agents.length > 0).map((r) => r.capability),
  };
}

/** How a capability flag of a harness was established, in words. */
export const EVIDENCE_LABEL: Record<string, string> = {
  "verified-from-help": "from the CLI's help",
  "verified-from-docs": "from its documentation",
  "verified-in-use": "seen in use",
  unknown: "not established",
};

export interface CapabilityCell {
  harness: string;
  has: boolean;
  evidence: string;
}

export interface CapabilityRow {
  capability: string;
  label: string;
  cells: CapabilityCell[];
}

/** One row per capability, one cell per harness: whether it has it, and how that is known. */
export function harnessCapabilityRows(harnesses: { id: string; capabilities: Record<string, boolean>; evidence?: Record<string, string> }[], labels: Record<string, string>): CapabilityRow[] {
  const ids = new Set<string>(Object.keys(labels));
  for (const h of harnesses) for (const k of Object.keys(h.capabilities)) ids.add(k);
  return [...ids].map((capability) => ({
    capability,
    label: labels[capability] ?? capability,
    cells: harnesses.map((h) => {
      const has = h.capabilities[capability] === true;
      // An adapter that gives no evidence states its flags outright: they were established by running the harness.
      const how = h.evidence?.[capability];
      return { harness: h.id, has, evidence: how ? (EVIDENCE_LABEL[how] ?? how) : has ? EVIDENCE_LABEL["verified-in-use"] : "not offered" };
    }),
  }));
}
