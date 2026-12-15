/**
 * Connector registry: the external services agents reach through MCP.
 *
 * A connector (config `connectors.<id>`, schema in ./config.ts) names one MCP
 * server and says which abstract *capabilities* it provides and through which
 * of its tools. Agents and jobs ask for capabilities; `resolveCapabilities`
 * turns a list of them into the concrete tools, the smallest set of servers
 * that provides them, and the capabilities nothing provides.
 *
 * Nothing here opens a connection: the engine makes no network calls. Secrets
 * are only ever resolved by `resolveMcpServer`, which a launch (or the
 * connection test) calls at the moment it needs the values.
 */
import fs from "node:fs";
import path from "node:path";

import {
  CONNECTOR_KINDS,
  connectorPresetDirs,
  connectorProblems,
  isSecretName,
  mcpValues,
  readConnectorPreset,
  resolveSecretRef,
  valueRefs,
  VALUE_REF_RE,
  type ConnectorConfig,
  type ConnectorKind,
  type ConnectorPreset,
  type McpServerConfig,
  type ResolveOptions,
  type SwarmConfig,
  unlistedTools,
} from "./config.js";

// ---------------------------------------------------------------------------
// Capability vocabulary
// ---------------------------------------------------------------------------

export interface CapabilityInfo {
  /** The kind of connector that usually provides it. */
  kind: ConnectorKind;
  description: string;
  /** Changes something outside the swarm. */
  write?: boolean;
}

/**
 * The core vocabulary. A capability is a dotted id, `<area>.<object>.<action>`.
 * Core agents and jobs only ask for capabilities listed here, so any connector
 * that maps them makes those agents work.
 *
 * The vocabulary is open: a connector may map ids that are not listed (a pack
 * adds its own under its own prefix, e.g. `acme.warehouse.read`), and the
 * resolver treats them like any other.
 */
export const CAPABILITIES: Record<string, CapabilityInfo> = {
  // Tracker: issues and their workflow.
  "tracker.issue.get": { kind: "tracker", description: "Read one issue by key or id: title, description, status, assignee, links." },
  "tracker.issue.list": { kind: "tracker", description: "List or search issues (by team, status, assignee, text)." },
  "tracker.issue.create": { kind: "tracker", description: "Create an issue.", write: true },
  "tracker.issue.update": { kind: "tracker", description: "Change an issue: fields, assignee and — on a tracker that sets a status directly — its status.", write: true },
  "tracker.issue.transition": { kind: "tracker", description: "Move an issue through its workflow by performing a transition (trackers where a status cannot be set directly).", write: true },
  "tracker.comment.list": { kind: "tracker", description: "Read the comments of an issue." },
  "tracker.comment.create": { kind: "tracker", description: "Comment on an issue.", write: true },
  "tracker.status.list": { kind: "tracker", description: "The statuses a team's issues can have, or the transitions open to one issue." },
  "tracker.team.list": { kind: "tracker", description: "The teams or projects of the tracker." },
  "tracker.label.list": { kind: "tracker", description: "The labels issues can carry." },
  "tracker.attachment.create": { kind: "tracker", description: "Attach a link (e.g. a pull request) to an issue.", write: true },
  "tracker.document.get": { kind: "tracker", description: "Read a document linked from an issue." },
  "tracker.image.read": { kind: "tracker", description: "Read the images embedded in an issue." },
  "tracker.customerNeed.list": { kind: "tracker", description: "Customer requests attached to an issue." },

  // Code host: repositories and pull requests.
  "codehost.pr.read": { kind: "codehost", description: "Read a pull request: state, diff, files, reviews, comments, checks." },
  "codehost.pr.search": { kind: "codehost", description: "Find pull requests (by author, reviewer, branch, state)." },
  // One capability per kind of change, so an agent is given exactly the write tools its work needs.
  "codehost.pr.create": { kind: "codehost", description: "Open a pull request.", write: true },
  "codehost.pr.update": { kind: "codehost", description: "Change a pull request: title, description, base, state (close, reopen).", write: true },
  "codehost.pr.updateBranch": { kind: "codehost", description: "Bring a pull request's branch up to date with its base.", write: true },
  "codehost.pr.comment": { kind: "codehost", description: "Comment on a pull request's conversation.", write: true },
  "codehost.pr.reply": { kind: "codehost", description: "Reply in a review thread of a pull request.", write: true },
  "codehost.pr.review": { kind: "codehost", description: "Create or submit a review on a pull request; resolve a review thread.", write: true },
  "codehost.pr.reviewComment": { kind: "codehost", description: "Add a line or file comment to a pending review.", write: true },
  "codehost.code.read": { kind: "codehost", description: "Read a file or directory of a repository at a ref." },
  "codehost.code.search": { kind: "codehost", description: "Search code across repositories." },
  "codehost.repo.search": { kind: "codehost", description: "Find repositories." },
  "codehost.branch.list": { kind: "codehost", description: "List the branches of a repository." },

  // CI: whatever builds and tests a commit, the code host's own or a separate server.
  "ci.runs.read": { kind: "ci", description: "List builds, pipelines or workflow runs and read their status and jobs." },
  "ci.logs.read": { kind: "ci", description: "Read the log of a build or job." },
  "ci.rerun": { kind: "ci", description: "Run a finished build, or its failed jobs, again.", write: true },
  "ci.runs.trigger": { kind: "ci", description: "Start a new build, pipeline or workflow run.", write: true },

  // Observability: logs and metrics, wherever they are kept (a log platform, a metrics store, a cloud provider's monitoring).
  "logs.query": { kind: "observability", description: "Query logs in the service's own query language." },
  "logs.schema": { kind: "observability", description: "Discover what can be queried: indices, log groups, labels, fields." },
  "metrics.query": { kind: "observability", description: "Query metrics (instant or range)." },
  "metrics.schema": { kind: "observability", description: "Discover metric names, namespaces and label values." },
  "dashboards.read": { kind: "observability", description: "Find dashboards and read their panels and queries." },
  "alerts.read": { kind: "observability", description: "Read alert rules or alarms and which of them are firing." },

  // Cloud.
  "cloud.resources.read": { kind: "cloud", description: "Read the state and configuration of cloud resources (read-only calls of the provider's API)." },
  "cloud.docs.search": { kind: "cloud", description: "Search the cloud provider's documentation." },

  // Documentation.
  "docs.search": { kind: "docs", description: "Search internal documentation." },
  "docs.read": { kind: "docs", description: "Read a documentation page." },

  // Test environments.
  "testenv.instance.read": { kind: "testenv", description: "List test environments and what they run." },
  "testenv.instance.manage": { kind: "testenv", description: "Create, upgrade, restart or delete a test environment.", write: true },
  "testenv.provision": { kind: "testenv", description: "Provision an ephemeral test environment for a branch or image (config testing.ephemeralEnv names the provider).", write: true },
  "browser.use": { kind: "testenv", description: "Drive a browser: navigate, click, type, read the page and its console." },
};

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

/** A connector's id with its tool name → the id the harness knows the tool by. */
export type ToolIdFn = (server: string, tool: string) => string;

/** Harness-neutral tool id, used when no harness is given. */
export const neutralToolId: ToolIdFn = (server, tool) => `${server}/${tool}`;

export interface CapabilityBinding {
  capability: string;
  /** Id of the connector that provides it. */
  connector: string;
  /** For a connector the harness provides: the harness's own name of its server (otherwise the server is named by the connector id). */
  server?: string;
  /** Tool names on that connector's server. */
  tools: string[];
  /** How to do it on that server, when the connector says. */
  note?: string;
}

export interface ResolvedCapabilities {
  /** Tool ids in the harness's naming, without duplicates, in the order asked for. */
  tools: string[];
  /** The fewest connectors that provide everything connected, in config order. */
  servers: string[];
  /** Which connector provides each capability, and through which tools. */
  bindings: CapabilityBinding[];
  /** Asked for, but provided by no enabled connector. */
  missing: string[];
  /** Chosen connectors whose capability map has not been checked against their tool list. */
  unconfirmed: string[];
}

export function enabledConnectors(connectors: Record<string, ConnectorConfig>): Array<[string, ConnectorConfig]> {
  return Object.entries(connectors).filter(([, c]) => c.enabled);
}

// ---------------------------------------------------------------------------
// Connectors the harness provides
// ---------------------------------------------------------------------------

/** Whether the connector's MCP server is one the harness already has (config `source: "harness"`). */
export function isHarnessProvided(c: Pick<ConnectorConfig, "source"> | undefined | null): boolean {
  return c?.source === "harness";
}

/** The name the harness knows a connector's server by: the connector id, or the harness's own name of a server it provides. */
export function connectorServerName(id: string, c: Pick<ConnectorConfig, "source" | "server"> | undefined): string {
  return isHarnessProvided(c) && typeof c!.server === "string" && c!.server ? c!.server : id;
}

/**
 * The connector a server name belongs to: the id itself, or the
 * harness-provided connector that names that server. `norm` is how the
 * harness writes a server name inside a tool id (default: as it is).
 * Several connectors may name one server of the harness (a gateway that is
 * both tracker and code host): with `tool`, the one whose capability map has
 * that tool is taken; an enabled one before a disabled one; then config order.
 */
export function connectorOfServer(connectors: Record<string, ConnectorConfig>, server: string, norm: (name: string) => string = (n) => n, tool?: string): string | undefined {
  const held = Object.entries(connectors).filter(([id, c]) => isHarnessProvided(c) && norm(connectorServerName(id, c)) === server);
  if (held.length) {
    const maps = (c: ConnectorConfig): boolean => tool !== undefined && Object.values(c.capabilities ?? {}).some((tools) => tools.includes(tool));
    const pick = held.find(([, c]) => c.enabled && maps(c)) ?? held.find(([, c]) => maps(c)) ?? held.find(([, c]) => c.enabled) ?? held[0];
    return pick[0];
  }
  return Object.hasOwn(connectors, server) && !isHarnessProvided(connectors[server]) ? server : undefined;
}

export interface ConnectorReadiness {
  /** The connector can be used as it is. */
  ready: boolean;
  /** Capabilities it provides now. */
  provides: string[];
  /** What is missing, one sentence each; empty when ready. */
  problems: string[];
  /** Per capability it maps but does not provide: the mapped tools the server does not have. */
  missingTools: Record<string, string[]>;
}

/**
 * Whether a connector can be used and which capabilities it provides. One
 * the swarm declares provides everything it maps. One the harness provides
 * provides nothing until its tools have been listed (Test in Settings), and
 * then each capability whose mapped tools are all in that list.
 */
export function connectorReadiness(id: string, c: ConnectorConfig): ConnectorReadiness {
  const caps = Object.keys(c.capabilities);
  if (!isHarnessProvided(c)) return { ready: true, provides: caps, problems: [], missingTools: {} };
  const where = `server '${c.server ?? "?"}' of ${c.harness ?? "the harness"}`;
  if (!c.listed) {
    return { ready: false, provides: [], problems: [`connector '${id}' uses ${where}, whose tools have not been listed yet — test it under Connectors in Settings`], missingTools: {} };
  }
  const missingTools: Record<string, string[]> = {};
  const provides: string[] = [];
  for (const cap of caps) {
    const missing = unlistedTools(c, cap);
    if (missing.length) missingTools[cap] = missing;
    else provides.push(cap);
  }
  const problems = Object.entries(missingTools).map(([cap, tools]) => `connector '${id}': ${cap} is mapped to ${tools.map((t) => `"${t}"`).join(", ")}, which ${where} does not have`);
  return { ready: problems.length === 0, provides, problems, missingTools };
}

/**
 * Why enabled harness-provided connectors do not provide capabilities they
 * map (their tools are not listed, or a mapped tool is not on the server):
 * the sentences a gate adds when it names a missing capability. `wanted`
 * narrows it to the connectors that map one of those capabilities.
 */
export function harnessConnectorProblems(connectors: Record<string, ConnectorConfig>, wanted?: string[]): string[] {
  const asks = (cap: string): boolean => !wanted || wanted.some((w) => (w.endsWith(".*") ? cap.startsWith(w.slice(0, -1)) : w === cap));
  const out: string[] = [];
  for (const [id, c] of enabledConnectors(connectors)) {
    if (!isHarnessProvided(c)) continue;
    const r = connectorReadiness(id, c);
    if (!c.listed) {
      if (Object.keys(c.capabilities).some(asks)) out.push(...r.problems);
    } else {
      for (const [cap, tools] of Object.entries(r.missingTools)) {
        if (asks(cap)) out.push(`connector '${id}': ${cap} is mapped to ${tools.map((t) => `"${t}"`).join(", ")}, which server '${c.server}' of ${c.harness} does not have`);
      }
    }
  }
  return out;
}

/**
 * The connectors a run on `harness` can use: every connector the swarm
 * declares, and the harness-provided ones of that harness. One that another
 * harness provides is left out — that harness's servers do not exist here.
 */
export function connectorsForHarness(connectors: Record<string, ConnectorConfig>, harness: string): Record<string, ConnectorConfig> {
  return Object.fromEntries(Object.entries(connectors).filter(([, c]) => !isHarnessProvided(c) || c.harness === harness));
}

/**
 * The harness each of these capabilities ties a run to, if any: for every
 * capability that only harness-provided connectors provide, the harnesses
 * that have such a connector. A run that needs it can only be started on one
 * of them.
 */
export function harnessBoundCapabilities(connectors: Record<string, ConnectorConfig>, wanted: string[]): Array<{ capability: string; harnesses: string[]; connectors: string[] }> {
  const providers = connectedCapabilities(connectors);
  const out: Array<{ capability: string; harnesses: string[]; connectors: string[] }> = [];
  const caps = new Set<string>();
  for (const w of wanted) {
    if (w.endsWith(".*")) Object.keys(providers).filter((c) => c.startsWith(w.slice(0, -1))).forEach((c) => caps.add(c));
    else if (Object.hasOwn(providers, w)) caps.add(w);
  }
  for (const capability of caps) {
    const ids = providers[capability];
    if (!ids.every((id) => isHarnessProvided(connectors[id]))) continue;
    out.push({ capability, harnesses: [...new Set(ids.map((id) => connectors[id].harness!))], connectors: ids });
  }
  return out;
}

/** A new connector from a preset for a server the harness already has: the preset's kind, capability map, notes and aliases; not its MCP entry or secrets. Enabled: it only waits for its tools to be listed. */
export function harnessConnectorFromPreset(preset: ConnectorPreset, harness: string, server: string): ConnectorConfig {
  const { mcp: _mcp, ...rest } = JSON.parse(JSON.stringify(preset.connector)) as ConnectorConfig;
  void _mcp;
  // A preset is saved switched off because its address and secrets have to be filled in first; here there is nothing to fill in.
  return { ...rest, enabled: true, source: "harness", harness, server, preset: preset.id };
}

/** Every capability some enabled connector provides, with the connectors that do. */
export function connectedCapabilities(connectors: Record<string, ConnectorConfig>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [id, c] of enabledConnectors(connectors)) {
    // A harness-provided connector provides what its listed tools cover, and nothing before they are listed.
    for (const cap of isHarnessProvided(c) ? connectorReadiness(id, c).provides : Object.keys(c.capabilities)) {
      if (!Object.hasOwn(out, cap)) out[cap] = [];
      out[cap].push(id);
    }
  }
  return out;
}

/**
 * Concrete tools, servers and gaps for a list of capabilities.
 *
 * An entry ending in `.*` asks for every connected capability under that
 * prefix ("codehost.*"); it is missing when there is none. Only enabled
 * connectors count. When several provide a capability, the one that is
 * needed anyway is used; otherwise the one that covers most of what is
 * still open, then config order — so the server set stays as small as a
 * greedy choice gets it, and the result is the same on every call.
 */
export function resolveCapabilities(connectors: Record<string, ConnectorConfig>, wanted: string[], toolId: ToolIdFn = neutralToolId): ResolvedCapabilities {
  const enabled = enabledConnectors(connectors);
  const order = enabled.map(([id]) => id);
  const providers = connectedCapabilities(connectors);

  // Expand wildcards; keep the order asked for.
  const caps: string[] = [];
  const missing: string[] = [];
  const want = (cap: string) => void (caps.includes(cap) || caps.push(cap));
  for (const w of wanted) {
    if (w.endsWith(".*")) {
      const under = Object.keys(providers).filter((c) => c.startsWith(w.slice(0, -1)));
      if (!under.length && !missing.includes(w)) missing.push(w);
      under.forEach(want);
    } else if (Object.hasOwn(providers, w)) want(w); // own keys only: "constructor" is not a capability
    else if (!missing.includes(w)) missing.push(w);
  }

  // Choose a connector per capability.
  const chosen = new Map<string, string>();
  const used = new Set<string>();
  for (const cap of caps) {
    if (providers[cap].length === 1) {
      chosen.set(cap, providers[cap][0]);
      used.add(providers[cap][0]);
    }
  }
  for (;;) {
    const open = caps.filter((c) => !chosen.has(c));
    if (!open.length) break;
    for (const cap of open) {
      const have = providers[cap].find((id) => used.has(id));
      if (have) chosen.set(cap, have);
    }
    const still = caps.filter((c) => !chosen.has(c));
    if (!still.length) break;
    // Take the connector that covers most of what is still open (first in config order on a tie).
    let best = "";
    let bestCount = 0;
    for (const id of order) {
      const count = still.filter((c) => providers[c].includes(id)).length;
      if (count > bestCount) [best, bestCount] = [id, count];
    }
    used.add(best);
  }

  const bindings: CapabilityBinding[] = caps.map((capability) => {
    const connector = chosen.get(capability)!;
    const c = connectors[connector];
    const note = c.notes && Object.hasOwn(c.notes, capability) ? c.notes[capability] : undefined;
    return { capability, connector, ...(isHarnessProvided(c) ? { server: connectorServerName(connector, c) } : {}), tools: [...c.capabilities[capability]], ...(note ? { note } : {}) };
  });
  const tools: string[] = [];
  for (const b of bindings) for (const t of b.tools) {
    const id = toolId(b.server ?? b.connector, t);
    if (!tools.includes(id)) tools.push(id);
  }
  const servers = order.filter((id) => used.has(id));
  return { tools, servers, bindings, missing, unconfirmed: servers.filter((id) => connectors[id].toolsConfirmed === false) };
}

/** "How to do it here" lines for a prompt: one per resolved capability that has a note. */
export function usageNotes(resolved: ResolvedCapabilities): string[] {
  return resolved.bindings.filter((b) => b.note).map((b) => `${b.capability} (${b.connector}): ${b.note}`);
}

/** The block a prompt gets for these lines; empty when there are none. */
export function usageNotesBlock(notes: string[]): string {
  return notes.length ? `\n\nHow to use the connected services here (from the connector settings):\n${notes.map((n) => `- ${n}`).join("\n")}` : "";
}

// ---------------------------------------------------------------------------
// Secrets — resolved at use time only
// ---------------------------------------------------------------------------

/** An MCP server entry with every `${secret:…}` / `${env:…}` replaced by its value. Never store or log one. */
export interface ResolvedMcpServer {
  /** Server name the harness sees: the connector id. */
  name: string;
  mcp: McpServerConfig;
  /** The values that were filled in, for scrubbing them out of any text that leaves the process. */
  secretValues: string[];
}

/** The MCP entry of a connector as it is written in the config: references in place, nothing resolved. */
export function unresolvedMcpServer(name: string, connector: ConnectorConfig): ResolvedMcpServer {
  if (!connector.mcp) throw new Error(`connector '${name}' has no MCP entry of its own: the harness provides its server`);
  return { name, mcp: connector.mcp, secretValues: [] };
}

/** Whether an MCP entry refers to a secret or an environment variable. */
export function hasValueRefs(mcp: McpServerConfig | undefined): boolean {
  return !!mcp && mcpValues(mcp).some((v) => valueRefs(v.value).length > 0);
}

/** The secrets and environment variables an MCP entry refers to. */
export function referencedSecrets(mcp: McpServerConfig | undefined): { secrets: string[]; env: string[] } {
  const secrets = new Set<string>();
  const env = new Set<string>();
  if (!mcp) return { secrets: [], env: [] };
  for (const v of mcpValues(mcp)) for (const r of valueRefs(v.value)) (r.type === "secret" ? secrets : env).add(r.name);
  return { secrets: [...secrets], env: [...env] };
}

/**
 * Fill in the references of one connector's MCP entry, now. Throws naming the
 * connector and the reference (never a value) when one cannot be read.
 */
export function resolveMcpServer(name: string, connector: ConnectorConfig, cfg: Pick<SwarmConfig, "secrets">, opts: ResolveOptions = {}): ResolvedMcpServer {
  const env = opts.env ?? process.env;
  const secretValues = new Set<string>();
  const fill = (value: string, where: string): string =>
    value.replace(VALUE_REF_RE, (_m, type: string, ref: string) => {
      let v: string;
      if (type === "env") {
        v = env[ref] ?? "";
        if (!v) throw new Error(`connector '${name}': ${where} needs the environment variable ${ref}, which is not set`);
      } else {
        const secretRef = isSecretName(ref) && Object.hasOwn(cfg.secrets, ref) ? cfg.secrets[ref] : undefined;
        if (secretRef === undefined) throw new Error(`connector '${name}': ${where} needs the secret "${ref}", which is not set`);
        try {
          v = resolveSecretRef(secretRef, opts);
        } catch (err) {
          throw new Error(`connector '${name}': ${where}: ${(err as Error).message}`);
        }
      }
      secretValues.add(v);
      return v;
    });
  const map = (m: Record<string, string> | undefined, label: string) =>
    m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, fill(v, `${label} ${k}`)])) : undefined;
  const src = connector.mcp;
  if (!src) throw new Error(`connector '${name}' has no MCP entry of its own: the harness provides its server`);
  const mcp: McpServerConfig = { transport: src.transport };
  if (src.url !== undefined) mcp.url = fill(src.url, "the URL");
  if (src.headers) mcp.headers = map(src.headers, "header");
  if (src.command !== undefined) mcp.command = src.command;
  if (src.args) mcp.args = src.args.map((a, i) => fill(a, `argument ${i + 1}`));
  if (src.env) mcp.env = map(src.env, "env");
  return { name, mcp, secretValues: [...secretValues] };
}

/** `text` with every given secret value replaced, longest first so one inside another does not leave a tail. */
export function redact(text: string, secretValues: string[]): string {
  let out = text;
  for (const v of [...secretValues].filter(Boolean).sort((a, b) => b.length - a.length)) out = out.split(v).join("[redacted]");
  return out;
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

/** Every preset data file, by id. A file that is not a preset is skipped. */
export function listConnectorPresets(dir?: string): ConnectorPreset[] {
  const out = new Map<string, ConnectorPreset>();
  // The built-in presets and those a pack ships (packs/<name>/connector-presets); the first of an id wins.
  for (const d of dir ? [dir] : connectorPresetDirs()) {
    let files: string[];
    try {
      files = fs.readdirSync(d).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      const id = path.basename(f, ".json");
      if (out.has(id)) continue;
      try {
        out.set(id, readConnectorPreset(id, d));
      } catch {
        /* not a preset */
      }
    }
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * What is wrong with a preset data file, beyond "it parses": the connector it
 * holds must be a valid connector, every tool name of its capability map
 * carries a provenance marker (and a documentation address when the marker
 * says the documentation names it), the secrets it lists are the ones its MCP
 * entry refers to, and its usage notes are for capabilities it maps.
 * `ownPrefix` is the prefix of capabilities a pack's preset may add ("<pack>.").
 */
export function validateConnectorPreset(preset: ConnectorPreset, opts: { ownPrefix?: string } = {}): string[] {
  const problems: string[] = [];
  const at = `preset ${preset?.id ?? "?"}`;
  const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObj(preset) || !isObj(preset.connector)) return [`${at}: needs "id" and "connector"`];
  for (const k of ["id", "title", "description"] as const) if (typeof preset[k] !== "string" || !preset[k].trim()) problems.push(`${at}: "${k}" is required`);
  if (typeof preset.toolsConfirmed !== "boolean") problems.push(`${at}: "toolsConfirmed" must be true or false`);
  const c = preset.connector;
  problems.push(...connectorProblems(preset.id, c).map((p) => `${at}: ${p}`));
  if (!(CONNECTOR_KINDS as readonly string[]).includes(c.kind)) return problems;
  const caps = isObj(c.capabilities) ? c.capabilities : {};
  for (const cap of Object.keys(caps)) {
    if (!Object.hasOwn(CAPABILITIES, cap) && !(opts.ownPrefix && cap.startsWith(opts.ownPrefix))) problems.push(`${at}: capability "${cap}" is not in the vocabulary`);
  }
  for (const cap of Object.keys(isObj(c.notes) ? c.notes : {})) if (!Object.hasOwn(caps, cap)) problems.push(`${at}: a usage note for "${cap}", which the preset does not map`);
  const refs = referencedSecrets(c.mcp).secrets;
  const listed = preset.secrets ?? [];
  if ([...refs].sort().join(",") !== [...listed].sort().join(",")) problems.push(`${at}: "secrets" must list exactly the secrets the MCP entry refers to (${refs.join(", ") || "none"})`);
  const mapped = [...new Set(Object.values(caps).flat())];
  if (preset.tools !== undefined || !preset.toolsConfirmed) {
    const tools = isObj(preset.tools) ? preset.tools : {};
    for (const t of mapped) {
      const info = Object.hasOwn(tools, t) ? tools[t] : undefined;
      if (!isObj(info) || (info.provenance !== "confirmed-from-docs" && info.provenance !== "to-be-confirmed")) {
        problems.push(`${at}: tool "${t}" needs a provenance marker ("confirmed-from-docs" or "to-be-confirmed") under "tools"`);
      } else if (info.provenance === "confirmed-from-docs" && !(typeof info.source === "string" && /^https:\/\/[^\s/]+\/\S*$/.test(info.source))) {
        problems.push(`${at}: tool "${t}" is marked confirmed-from-docs and needs the address of the page that names it ("source")`);
      } else if (info.provenance === "confirmed-from-docs" && !(preset.server?.docs ?? []).includes(info.source!)) {
        problems.push(`${at}: the source of tool "${t}" is not among "server.docs"`);
      }
    }
    for (const t of Object.keys(tools)) if (!mapped.includes(t)) problems.push(`${at}: "tools" names "${t}", which no capability maps`);
  }
  if (preset.server !== undefined) {
    if (!isObj(preset.server) || typeof preset.server.name !== "string" || !preset.server.name.trim()) problems.push(`${at}: "server.name" is required`);
    const docs = isObj(preset.server) && Array.isArray(preset.server.docs) ? preset.server.docs : [];
    if (mapped.length && !docs.length) problems.push(`${at}: "server.docs" needs the documentation the tool names come from`);
    for (const d of docs) if (typeof d !== "string" || !/^https:\/\//.test(d)) problems.push(`${at}: "server.docs" entries are https addresses`);
    if (preset.server.checked !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(preset.server.checked))) problems.push(`${at}: "server.checked" is a date (YYYY-MM-DD)`);
  } else if (!preset.toolsConfirmed && mapped.length) problems.push(`${at}: a template needs "server" (the MCP server it is written for, with its documentation)`);
  if (preset.setup !== undefined && !(Array.isArray(preset.setup) && preset.setup.every((x) => typeof x === "string" && x.trim()))) problems.push(`${at}: "setup" is a list of steps`);
  if (preset.settings !== undefined) {
    if (!isObj(preset.settings) || Object.keys(preset.settings).some((k) => k !== "tracker")) problems.push(`${at}: "settings" may only hold "tracker"`);
    else if (preset.settings.tracker !== undefined && c.kind !== "tracker") problems.push(`${at}: tracker settings belong to a tracker preset`);
  }
  return problems;
}

export { applySuggestions, closestTools, reconcileTools, replaceTool, suggestMaps, toolNameSimilarity, toolStatus, type MapSuggestion, type ToolReconciliation, type ToolStatus } from "./tool-match.js";
