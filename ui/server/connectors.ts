/**
 * Connectors and secrets — the HTTP side of the connector registry
 * (engine/connectors.ts, config `connectors` and `secrets`).
 *
 *   GET    /api/connectors              → { connectors, capabilities (vocabulary), connected, kinds }
 *   GET    /api/connectors/presets      → { presets }
 *   POST   /api/connectors              ← { id, connector } | { id, preset }      create
 *   PUT    /api/connectors/:id          ← { connector }                           replace
 *                                         (+ confirmArgv for a stdio command, see below)
 *   DELETE /api/connectors/:id
 *   POST   /api/connectors/:id/test     ← { timeoutMs?, confirm? }                connect, list tools,
 *                                         reconcile the capability map with them
 *   POST   /api/connectors/test         ← { id?, connector, timeoutMs? }          the same for one not saved yet
 *   GET    /api/connectors/harness-servers?harness=&probe=1                       the MCP servers a harness itself has
 *   POST   /api/connectors/:id/list-through-harness ← { confirm: true }           list a harness-provided connector's
 *                                         tools with one invocation of the harness (explicit, never implied)
 *   PUT    /api/connectors/:id/listed   ← { tools: [...] }                        the same list, typed in by hand
 *   GET    /api/secrets                 → { secrets: { name: { source, available } } }
 *   PUT    /api/secrets/:name           ← { value } | { ref }                     write-only
 *   DELETE /api/secrets/:name
 *
 * Like every /api route these need the server token (index.ts).
 *
 * Secrets are write-only: a value sent here is stored in a private file
 * (`.swarm/secrets/<name>`, 0600) and the config keeps a reference to it; no
 * route returns a value or a reference, only whether the secret can be read.
 * A connector refers to a secret as `${secret:NAME}`, so connector payloads
 * never contain one either. The connection test resolves secrets for the one
 * connection it opens and scrubs them from any error text.
 *
 * A stdio connector is a command this machine will execute. Saving one that
 * is new, or whose command, arguments or environment changed, and testing a
 * draft of one, therefore needs `confirmArgv`: the exact command line the
 * user was shown, as a list of strings. Without it the answer is a 409 with
 * `needsConfirmation` and that command line, and nothing is saved or started.
 * The server starts the command without a shell (mcp-client.ts).
 *
 * A connector the harness provides (`source: "harness"`, see
 * engine/config.ts) has no MCP entry and no secret here: it names a server
 * of a harness. Its Test reads that server's entry from the harness's own
 * configuration at that moment and, when the entry is enough to reach the
 * server (a stdio command, an http address with static headers), lists the
 * tools with the swarm's MCP client — no model involved. When the harness
 * holds the server's sign-in the answer says so (`needsHarness`) and the
 * tools are listed by `list-through-harness`: one minimal invocation of the
 * harness, started only by that request with `confirm: true`. Either way the
 * tool names are stored on the connector (`listed`, with the time), which is
 * what makes it usable (engine/connectors.ts `connectorReadiness`). Nothing
 * of the harness's entry — address parameters, headers, environment — is
 * stored, returned or logged: discovery answers with masked addresses and
 * command lines only, and what a connection made with the entry returns is
 * scrubbed of the entry's values.
 *
 * A draft of such a connector is tested the same way before it is saved.
 * The tools that test listed are remembered by this process for a short
 * while (by harness and server, names only) and become the connector's
 * `listed` when it is saved, so the user does not test twice. A request can
 * never supply `listed` or `toolsConfirmed` of such a connector itself: both
 * are derived here from a listing.
 *
 * Each route is a thin wrapper over a function that returns `{ status, body }`,
 * so the behaviour is tested without a server (tests/connectors.test.ts).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { FastifyInstance } from "fastify";

import {
  CONNECTOR_KINDS,
  ConfigError,
  checkConnector,
  configPaths,
  connectorFromPreset,
  isSecretName,
  isSecretRef,
  loadConfig,
  publicConfig,
  readConnectorPreset,
  saveConfig,
  type ConnectorConfig,
  type ListedTools,
  type McpServerConfig,
  type SwarmConfig,
  unlistedTools,
} from "../../engine/config.ts";
import {
  CAPABILITIES,
  connectedCapabilities,
  connectorReadiness,
  harnessConnectorFromPreset,
  isHarnessProvided,
  listConnectorPresets,
  reconcileTools,
  suggestMaps,
  redact,
  referencedSecrets,
  resolveMcpServer,
} from "../../engine/connectors.ts";
import { argvConfirmed, fieldErrors, stdioArgv, stdioChanged } from "../../engine/settings.ts";
import { DEFAULT_HARNESS, hasHarness, getHarness, listHarnesses, type HarnessAdapter, type HarnessContext, type HarnessMcpEntry } from "./harness/index.ts";
import { entrySecretValues, redactCommand } from "./harness/mcp-discovery.ts";
import { findOnPath } from "./harness/util.ts";
import { testMcpServer, type McpTestResult } from "./mcp-client.ts";

export interface ConnectorDeps {
  /** Directory that contains `.swarm/`. */
  root: string;
  /** Environment `${env:…}` references and stdio servers see (default: this process's). */
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  /** The checkout the harnesses run in (their project-scoped MCP configuration is read from it). Default: `root`. */
  repoDir?: string;
  /** The harness adapter of an id, or undefined (default: the registry). Tests give a stub. */
  harness?: (id: string) => HarnessAdapter | undefined;
  now?: () => Date;
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

const CONNECTOR_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]|_(?!_))*$/;
const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (error: string, extra: Record<string, unknown> = {}): Reply => ({ status: 400, body: { ok: false, error, ...extra } });
const notFound = (what: string): Reply => ({ status: 404, body: { ok: false, error: `${what} not found` } });

/** A ConfigError as a 400 with its problems; anything else is rethrown. */
function configFailure(err: unknown): Reply {
  if (err instanceof ConfigError) return bad("the config would be invalid — nothing was saved", { problems: err.problems, errors: fieldErrors(err.problems) });
  throw err;
}

/**
 * The 409 that asks for confirmation of a stdio command, or null when none is
 * needed: the connector is not stdio, what it executes did not change, or the
 * request carries the command line as the user saw it.
 */
function stdioConfirmation(prev: ConnectorConfig | undefined, next: ConnectorConfig, confirmArgv: unknown, always = false): Reply | null {
  const argv = stdioArgv(next.mcp);
  if (!next.mcp || !argv || !(always || stdioChanged(prev, next)) || argvConfirmed(confirmArgv, argv)) return null;
  return {
    status: 409,
    body: {
      ok: false,
      error: "this connector runs a command on this machine — confirm the exact command line to continue",
      needsConfirmation: true,
      /** The executable and its arguments, as they will be started (without a shell). References stay references. */
      argv,
      /** Names of the environment variables it is given. */
      env: Object.keys(isObject(next.mcp.env) ? next.mcp.env : {}),
    },
  };
}

/** Capability maps to offer for a connector whose tools are listed and that maps none: from the presets of its kind, with each preset's usage notes for what fits. */
function mapSuggestionsFor(c: ConnectorConfig) {
  const tools = c.listed?.tools;
  if (!tools?.length || Object.keys(c.capabilities ?? {}).length) return [];
  const presets = listConnectorPresets().filter((p) => c.kind === "generic" || p.connector.kind === c.kind || p.connector.kind === "generic");
  return suggestMaps(presets.map((p) => ({ id: p.id, title: p.title, capabilities: p.connector.capabilities })), tools).map((s) => {
    const notes = presets.find((p) => p.id === s.preset)?.connector.notes ?? {};
    return { ...s, notes: Object.fromEntries(Object.entries(notes).filter(([cap]) => cap in s.capabilities)) };
  });
}

/** A connector as stored, plus what it needs to be usable. Holds references to secrets, never values. */
function describeConnector(id: string, c: ConnectorConfig, cfg: SwarmConfig, d: ConnectorDeps) {
  const env = d.env ?? process.env;
  const refs = referencedSecrets(c.mcp);
  const status = publicConfig(cfg, { root: d.root, env }).secrets;
  return {
    id,
    ...c,
    /** Whether it can be used as it is, the capabilities it provides now, and exactly what is missing otherwise. */
    readiness: connectorReadiness(id, c),
    /** With its tools listed and nothing mapped yet: the presets whose map fits those tools, to apply with one click. */
    ...(mapSuggestionsFor(c).length ? { mapSuggestions: mapSuggestionsFor(c) } : {}),
    needs: {
      secrets: refs.secrets.map((name) => ({ name, set: Object.hasOwn(cfg.secrets, name), available: status[name]?.available === true })),
      env: refs.env.map((name) => ({ name, set: !!env[name] })),
    },
  };
}

/** The connector fields of a request body, and nothing else. */
function connectorOf(body: unknown): ConnectorConfig | string {
  if (!isObject(body)) return "'connector' must be an object";
  const out: Record<string, unknown> = {};
  if (body.source === "harness") {
    // The harness has the server: no MCP entry is taken, whatever was sent. `listed` is the server's to write (a listing), never the request's.
    for (const k of ["source", "harness", "server"]) if (body[k] !== undefined && body[k] !== null) out[k] = body[k];
  } else {
    const mcpIn = isObject(body.mcp) ? body.mcp : {};
    const mcp: Record<string, unknown> = {};
    for (const k of ["transport", "url", "headers", "command", "args", "env"]) if (mcpIn[k] !== undefined && mcpIn[k] !== null) mcp[k] = mcpIn[k];
    out.mcp = mcp;
  }
  for (const k of ["kind", "provider", "enabled", "description", "capabilities", "notes", "toolsConfirmed", "toolAliases", "preset"]) {
    if (body[k] !== undefined && body[k] !== null) out[k] = body[k];
  }
  // Whether the map of a harness-provided connector fits its server's tools is worked out from the listed tools (`settleListing`), never taken from a request.
  if (out.source === "harness") delete out.toolsConfirmed;
  out.enabled ??= false;
  out.capabilities ??= {};
  return out as unknown as ConnectorConfig;
}

/** Whether a config file itself (not the merged config) has `key` under `section`. */
function layerHas(root: string, layer: "profile" | "local", section: "connectors" | "secrets", key: string): boolean {
  try {
    const part = JSON.parse(fs.readFileSync(configPaths(root)[layer], "utf8"))?.[section];
    return isObject(part) && Object.hasOwn(part, key);
  } catch {
    return false;
  }
}

/** Whether the local (machine) layer defines this connector too. */
const inLocalLayer = (root: string, id: string): boolean => layerHas(root, "local", "connectors", id);

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------

export function listConnectors(d: ConnectorDeps): Reply {
  const cfg = loadConfig({ root: d.root });
  return {
    status: 200,
    body: {
      /** The harnesses a connector can come from, and what each can do for one. */
      harnesses: listHarnesses().map((h) => harnessInfo(h)),
      connectors: Object.entries(cfg.connectors).map(([id, c]) => describeConnector(id, c, cfg, d)),
      /** The core capability vocabulary. */
      capabilities: CAPABILITIES,
      /** Capability → the enabled connectors that provide it. */
      connected: connectedCapabilities(cfg.connectors),
      kinds: CONNECTOR_KINDS,
    },
  };
}

export function listPresets(): Reply {
  return { status: 200, body: { presets: listConnectorPresets() } };
}

/** Store a connector in the profile (the committable file); a copy in the local file would shadow it, so it is dropped. */
function storeConnector(d: ConnectorDeps, id: string, connector: ConnectorConfig): SwarmConfig {
  const cfg = saveConfig(
    (layer) => {
      (layer as any).connectors = { ...(layer as any).connectors, [id]: connector };
    },
    { root: d.root },
  );
  if (inLocalLayer(d.root, id)) {
    return saveConfig((layer) => void delete (layer as any).connectors[id], { root: d.root, layer: "local" });
  }
  return cfg;
}

export function createConnector(d: ConnectorDeps, body: unknown): Reply {
  if (!isObject(body)) return bad("send { id, connector } or { id, preset }");
  const id = body.id;
  if (typeof id !== "string" || !CONNECTOR_ID_RE.test(id) || id.length > 64) return bad('\'id\' must be letters, digits, "-" and single "_" (it becomes the MCP server name)');
  if (Object.hasOwn(loadConfig({ root: d.root }).connectors, id)) return { status: 409, body: { ok: false, error: `connector '${id}' already exists` } };
  let connector: ConnectorConfig | string;
  if (body.preset !== undefined && isObject(body.connector) && body.connector.source === "harness") {
    // A preset for a server the harness already has: its capability map, notes and aliases; not its MCP entry or secrets.
    try {
      const base = harnessConnectorFromPreset(readConnectorPreset(String(body.preset)), String(body.connector.harness ?? ""), String(body.connector.server ?? ""));
      const over = connectorOf({ ...base, ...body.connector });
      connector = typeof over === "string" ? over : { ...over, preset: String(body.preset) };
    } catch (err) {
      return bad((err as Error).message);
    }
  } else if (body.preset !== undefined) {
    try {
      connector = connectorFromPreset(readConnectorPreset(String(body.preset)));
    } catch (err) {
      return bad((err as Error).message);
    }
    // Fields sent along override the preset's.
    if (isObject(body.connector)) {
      const over = connectorOf({ ...connector, ...body.connector, mcp: { ...(connector.mcp ?? {}), ...(isObject(body.connector.mcp) ? body.connector.mcp : {}) } });
      if (typeof over === "string") return bad(over);
      connector = { ...over, preset: String(body.preset) };
    }
  } else connector = connectorOf(body.connector);
  if (typeof connector === "string") return bad(connector);
  if (isHarnessProvided(connector) && !harnessOfId(d, connector.harness)) return bad(`'${String(connector.harness).slice(0, 64)}' is not a harness of this build`, { errors: [{ path: `connectors.${id}.harness`, message: "not a harness of this build" }] });
  const confirm = stdioConfirmation(undefined, connector, body.confirmArgv);
  if (confirm) return confirm;
  settleListing(d, connector);
  try {
    const cfg = storeConnector(d, id, connector);
    forgetDraftListing(d, connector);
    d.log?.(`connector '${id}' created`);
    return { status: 201, body: { ok: true, connector: describeConnector(id, cfg.connectors[id], cfg, d) } };
  } catch (err) {
    return configFailure(err);
  }
}

export function updateConnector(d: ConnectorDeps, id: string, body: unknown): Reply {
  const stored = loadConfig({ root: d.root }).connectors;
  if (!Object.hasOwn(stored, id)) return notFound(`connector '${id}'`);
  const connector = connectorOf(isObject(body) ? body.connector : undefined);
  if (typeof connector === "string") return bad(connector);
  // The listed tools belong to the server they were read from: kept while the connector still names it.
  const prev = stored[id];
  if (isHarnessProvided(connector) && isHarnessProvided(prev) && prev.listed && prev.harness === connector.harness && prev.server === connector.server) connector.listed = prev.listed;
  const confirm = stdioConfirmation(stored[id], connector, isObject(body) ? body.confirmArgv : undefined);
  if (confirm) return confirm;
  settleListing(d, connector);
  try {
    const cfg = storeConnector(d, id, connector);
    forgetDraftListing(d, connector);
    d.log?.(`connector '${id}' updated`);
    return { status: 200, body: { ok: true, connector: describeConnector(id, cfg.connectors[id], cfg, d) } };
  } catch (err) {
    return configFailure(err);
  }
}

export function deleteConnector(d: ConnectorDeps, id: string): Reply {
  if (!Object.hasOwn(loadConfig({ root: d.root }).connectors, id)) return notFound(`connector '${id}'`);
  try {
    saveConfig((layer) => void (isObject((layer as any).connectors) && delete (layer as any).connectors[id]), { root: d.root });
    if (inLocalLayer(d.root, id)) saveConfig((layer) => void delete (layer as any).connectors[id], { root: d.root, layer: "local" });
  } catch (err) {
    return configFailure(err);
  }
  d.log?.(`connector '${id}' deleted`);
  return { status: 200, body: { ok: true } };
}

/**
 * How the capability map of a connector compares with the tools its server
 * really has: every mapped name is on the server, is not but resembles one
 * that is (the suggestion a click applies), or resembles nothing.
 */
export function capabilityCheck(connector: ConnectorConfig, tools: string[]) {
  const reconcile = reconcileTools(connector.capabilities, tools, { aliases: connector.toolAliases });
  const mapped = new Set(Object.values(connector.capabilities).flat());
  return {
    /** Mapped to a capability, but the server has no such tool. */
    unknownTools: reconcile.filter((r) => r.match !== "exact").map((r) => ({ capability: r.capability, tool: r.tool })),
    /** Tools of the server that no capability uses. */
    unmappedTools: tools.filter((t) => !mapped.has(t)),
    /** One entry per mapped tool name, in map order: exact, closest (with the suggestion) or missing (with the nearest names). */
    reconcile,
  };
}

/**
 * Connect to a connector's server, list its tools, disconnect. `connector`
 * is a saved one or a draft from the request; either way it is validated
 * first, and its secrets are resolved for this one connection only.
 */
async function runTest(d: ConnectorDeps, id: string, connector: ConnectorConfig, timeoutMs: unknown): Promise<McpTestResult & { capabilityCheck?: ReturnType<typeof capabilityCheck> }> {
  const cfg = loadConfig({ root: d.root });
  const started = Date.now();
  let resolved;
  try {
    resolved = resolveMcpServer(id, connector, cfg, { root: d.root, env: d.env });
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: (err as Error).message };
  }
  const ms = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 1000), 60_000) : undefined;
  const result = await testMcpServer(resolved, { timeoutMs: ms, baseEnv: d.env });
  if (!result.ok) return result;
  // A server controls its tool names and descriptions; they must not carry our secrets back out either.
  const scrub = (s: string) => redact(s, resolved.secretValues);
  const tools = result.tools.map((t) => ({ name: scrub(t.name), ...(t.description !== undefined ? { description: scrub(t.description) } : {}) }));
  // …nor may what it says about itself.
  const server = result.server
    ? { ...(result.server.name !== undefined ? { name: scrub(result.server.name) } : {}), ...(result.server.version !== undefined ? { version: scrub(result.server.version) } : {}) }
    : undefined;
  return {
    ...result,
    ...(server ? { server } : {}),
    ...(result.protocolVersion !== undefined ? { protocolVersion: scrub(result.protocolVersion) } : {}),
    tools,
    // The comparison is made on the scrubbed names, so its suggestions, alternatives and unmapped list cannot carry a secret either.
    capabilityCheck: capabilityCheck(connector, tools.map((t) => t.name)),
  };
}

// ---------------------------------------------------------------------------
// Connectors the harness provides
// ---------------------------------------------------------------------------

/**
 * The tools a test of a draft listed, by config root, harness and server:
 * names only, kept in this process for a short while. Saving a connector
 * that names that server takes them as its `listed`, so a test made in the
 * editor is not thrown away by Save.
 */
const draftListings = new Map<string, { at: number; tools: string[] }>();
const DRAFT_LISTING_TTL_MS = 15 * 60_000;
const draftKey = (d: ConnectorDeps, c: Pick<ConnectorConfig, "harness" | "server">): string => JSON.stringify([path.resolve(d.root), c.harness ?? "", c.server ?? ""]);
const nowMs = (d: ConnectorDeps): number => (d.now?.() ?? new Date()).getTime();

function rememberDraftListing(d: ConnectorDeps, c: ConnectorConfig, tools: string[]): void {
  for (const [k, v] of draftListings) if (Math.abs(nowMs(d) - v.at) > DRAFT_LISTING_TTL_MS) draftListings.delete(k);
  draftListings.set(draftKey(d, c), { at: nowMs(d), tools: [...new Set(tools)] });
}

function forgetDraftListing(d: ConnectorDeps, c: ConnectorConfig): void {
  if (isHarnessProvided(c)) draftListings.delete(draftKey(d, c));
}

/**
 * What a harness-provided connector that is about to be stored knows of its
 * server's tools: the list it already has (kept by the caller while it names
 * the same server), else the one a test of its draft just read. Whether the
 * capability map fits (`toolsConfirmed`) follows from that list alone.
 */
function settleListing(d: ConnectorDeps, connector: ConnectorConfig): void {
  if (!isHarnessProvided(connector)) return;
  if (!connector.listed) {
    const seen = draftListings.get(draftKey(d, connector));
    if (seen && Math.abs(nowMs(d) - seen.at) <= DRAFT_LISTING_TTL_MS) connector.listed = { at: new Date(seen.at).toISOString(), via: "direct", tools: seen.tools };
  }
  // An empty map confirms nothing.
  connector.toolsConfirmed = !!connector.listed && Object.keys(connector.capabilities ?? {}).length > 0 && Object.keys(connector.capabilities ?? {}).every((cap) => unlistedTools(connector, cap).length === 0);
}

/** A text shortened to `max` characters at a word, with a mark that it was. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:(]+$/, "")}…`;
}

function harnessOfId(d: ConnectorDeps, id: string | undefined): HarnessAdapter | undefined {
  if (!id) return undefined;
  return d.harness ? d.harness(id) : hasHarness(id) ? getHarness(id) : undefined;
}

const harnessCtx = (d: ConnectorDeps): HarnessContext => ({ swarmDir: configPaths(d.root).dir, repoDir: d.repoDir ?? d.root });

/** What a harness can do for a connector that uses one of its servers. */
function harnessInfo(h: HarnessAdapter) {
  return {
    id: h.id,
    displayName: h.displayName,
    /** It can say which MCP servers it has. Without it the server's name is typed in. */
    discover: typeof h.discoverMcpServers === "function",
    /** It can list a server's tools itself, with what that costs; null when it cannot. */
    listThroughHarness: h.toolLister ? { costNote: h.toolLister.costNote, verified: h.toolLister.verified } : null,
  };
}

/**
 * The MCP servers a harness itself has configured: names, transports, masked
 * addresses or command lines, scope, and (with `probe`) connection state.
 * Model-free; the answer holds no credential.
 */
export async function discoverHarnessServers(d: ConnectorDeps, query: unknown): Promise<Reply> {
  const q = isObject(query) ? query : {};
  const cfg = loadConfig({ root: d.root });
  const wanted = typeof q.harness === "string" && q.harness ? q.harness : cfg.harness.default || DEFAULT_HARNESS;
  const harness = harnessOfId(d, wanted);
  if (!harness) return bad(`'${String(wanted).slice(0, 64)}' is not a harness of this build`);
  const info = harnessInfo(harness);
  /** Server name → the connectors that already use it. */
  const used: Record<string, string[]> = {};
  for (const [id, c] of Object.entries(cfg.connectors)) if (isHarnessProvided(c) && c.harness === harness.id && c.server) (used[c.server] ??= []).push(id);
  if (!harness.discoverMcpServers) {
    return { status: 200, body: { ok: false, harness: info, servers: [], sources: [], verified: false, used, error: `${harness.displayName} cannot report its MCP servers — type the server's name as it is known there` } };
  }
  let found;
  try {
    found = await harness.discoverMcpServers(harnessCtx(d), { env: d.env ?? process.env, probe: q.probe === true || q.probe === "1" || q.probe === "true" });
  } catch (err) {
    // The message of a failed read may quote a line of the file it read: only its first, shortened line is passed on.
    return { status: 200, body: { ok: false, harness: info, servers: [], sources: [], verified: false, used, error: `${harness.displayName} could not be asked for its MCP servers (${String((err as Error).message).split("\n")[0].slice(0, 120)}) — type the server's name instead` } };
  }
  d.log?.(`harness '${harness.id}' asked for its MCP servers: ${found.servers.length} found`);
  return { status: 200, body: { ...found, harness: info, used } };
}

type HarnessTest =
  | (Extract<McpTestResult, { ok: true }> & { capabilityCheck: ReturnType<typeof capabilityCheck>; via: ListedTools["via"] })
  | {
      ok: false;
      latencyMs: number;
      error: string;
      /** The harness holds the server's sign-in: the swarm cannot reach it itself, only the harness can list its tools. */
      needsHarness?: boolean;
      /** What listing through the harness costs, when the harness can; null when it cannot. */
      throughHarness?: { costNote: string; verified: boolean } | null;
    };

const AUTH_REFUSAL_RE = /\b40[13]\b|unauthori[sz]ed|forbidden|authenticat|oauth|sign[- ]?in|log[- ]?in/i;

/** The harness, its entry for the connector's server, and why not when there is none. */
function harnessEntryOf(d: ConnectorDeps, connector: ConnectorConfig): { harness: HarnessAdapter; entry: HarnessMcpEntry | null; error?: string } | { error: string } {
  const harness = harnessOfId(d, connector.harness);
  if (!harness) return { error: `'${connector.harness}' is not a harness of this build` };
  if (!harness.harnessMcpEntry) return { harness, entry: null };
  let entry: HarnessMcpEntry | null;
  try {
    entry = harness.harnessMcpEntry(harnessCtx(d), connector.server ?? "", d.env ?? process.env);
  } catch {
    return { harness, entry: null, error: `the configuration of ${harness.displayName} could not be read` };
  }
  return { harness, entry };
}

/** What both listings of a harness-provided connector answer with: the tools (scrubbed) and how the capability map fits them. */
function listedResult(connector: ConnectorConfig, tools: Array<{ name: string; description?: string }>, secrets: string[], via: ListedTools["via"], latencyMs: number, extra: Partial<Extract<McpTestResult, { ok: true }>> = {}): Extract<HarnessTest, { ok: true }> {
  const scrub = (s: string) => redact(s, secrets);
  const clean = tools.map((t) => ({ name: scrub(t.name), ...(t.description !== undefined ? { description: scrub(t.description) } : {}) }));
  return { ...extra, ok: true, latencyMs, tools: clean, capabilityCheck: capabilityCheck(connector, clean.map((t) => t.name)), via };
}

/**
 * The direct test of a harness-provided connector: the server's entry is
 * read from the harness's configuration now, and the swarm's MCP client
 * lists its tools with it. No model is involved, and nothing is started
 * through the harness: when the entry is not enough, the answer says so.
 */
async function runHarnessTest(d: ConnectorDeps, id: string, connector: ConnectorConfig, b: Record<string, any>): Promise<HarnessTest | Reply> {
  const started = Date.now();
  const fail = (error: string, extra: Record<string, unknown> = {}): HarnessTest => ({ ok: false, latencyMs: Date.now() - started, error, ...extra });
  const found = harnessEntryOf(d, connector);
  if (!("harness" in found)) return fail(found.error);
  const { harness, entry } = found;
  const through = harness.toolLister ? { costNote: harness.toolLister.costNote, verified: harness.toolLister.verified } : null;
  if (found.error) return fail(found.error);
  if (!harness.harnessMcpEntry) return fail(`${harness.displayName} cannot report its configuration, so the swarm cannot reach '${connector.server}' itself`, { needsHarness: true, throughHarness: through });
  if (!entry) return fail(`${harness.displayName} has no MCP server named '${connector.server}' in its configuration — add it there, or correct the name`);
  if (!entry.mcp || entry.reach === "harness") {
    return fail(`the sign-in of '${connector.server}' is held by ${harness.displayName}: the swarm cannot reach the server itself`, { needsHarness: true, throughHarness: through });
  }
  if (entry.mcp.transport === "stdio") {
    // Listing starts the command the harness has configured: the user confirms the command line (credentials masked) first.
    const argv = redactCommand(entry.mcp.command ?? "", entry.mcp.args ?? []).split(" ");
    if (!argvConfirmed(b.confirmArgv, argv)) {
      return {
        status: 409,
        body: { ok: false, error: `listing the tools starts the command ${harness.displayName} has configured for '${connector.server}' — confirm the command line to continue`, needsConfirmation: true, argv, env: Object.keys(entry.mcp.env ?? {}) },
      };
    }
  }
  const secrets = entrySecretValues(entry);
  const ms = typeof b.timeoutMs === "number" && Number.isFinite(b.timeoutMs) ? Math.min(Math.max(b.timeoutMs, 1000), 60_000) : undefined;
  const result = await testMcpServer({ name: id, mcp: entry.mcp, secretValues: secrets }, { timeoutMs: ms, baseEnv: d.env });
  if (!result.ok) {
    const error = redact(result.error, secrets);
    // An address without credentials that refuses the listing: the sign-in is the harness's.
    const held = entry.reach === "unknown" && AUTH_REFUSAL_RE.test(error);
    return held
      ? fail(`'${connector.server}' refused the swarm's own connection (${clip(error, 400)}): its sign-in is held by ${harness.displayName}`, { needsHarness: true, throughHarness: through })
      : { ...result, error };
  }
  const scrub = (s: string) => redact(s, secrets);
  return listedResult(connector, result.tools, secrets, "direct", result.latencyMs, {
    ...(result.server ? { server: { ...(result.server.name !== undefined ? { name: scrub(result.server.name) } : {}), ...(result.server.version !== undefined ? { version: scrub(result.server.version) } : {}) } } : {}),
    ...(result.protocolVersion !== undefined ? { protocolVersion: scrub(result.protocolVersion) } : {}),
  });
}

const isReply = (v: unknown): v is Reply => isObject(v) && typeof v.status === "number" && isObject(v.body);

/** Remember a harness-provided connector's tool list (names only) with the time it was read. */
function storeListed(d: ConnectorDeps, id: string, via: ListedTools["via"], tools: string[], confirmed: boolean): ListedTools | undefined {
  const listed: ListedTools = { at: (d.now?.() ?? new Date()).toISOString(), via, tools: [...new Set(tools)] };
  try {
    saveConfig(
      (layer) => {
        const stored = (layer as any).connectors?.[id];
        if (isObject(stored)) {
          stored.listed = listed;
          stored.toolsConfirmed = confirmed;
        }
      },
      { root: d.root, layer: inLocalLayer(d.root, id) ? "local" : "profile" },
    );
    return listed;
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return undefined;
  }
}

/** The answer to a listing of a saved harness-provided connector: stored when it worked, with what the connector provides now. */
function answerListing(d: ConnectorDeps, id: string, result: HarnessTest): Reply {
  if (!result.ok) {
    d.log?.(`connector '${id}' tested: failed${result.needsHarness ? " (its sign-in is held by the harness)" : ""}`);
    return { status: 200, body: { ...result } };
  }
  const listed = storeListed(d, id, result.via, result.tools.map((t) => t.name), result.capabilityCheck.unknownTools.length === 0 && result.capabilityCheck.reconcile.length > 0);
  const now = loadConfig({ root: d.root }).connectors[id];
  d.log?.(`connector '${id}' tools listed ${result.via === "harness" ? "through the harness" : result.via === "manual" ? "by hand" : "directly"}: ${result.tools.length} tools`);
  return { status: 200, body: { ...result, ...(listed ? { listed } : {}), ...(now ? { readiness: connectorReadiness(id, now), toolsConfirmed: now.toolsConfirmed === true } : {}) } };
}

const LIST_THROUGH_HARNESS_TIMEOUT_MS = 120_000;
const LIST_OUTPUT_MAX = 8 * 1024 * 1024;

/**
 * List a harness-provided connector's tools through the harness: one
 * invocation of its CLI that is given only that server. It may cost a short
 * model call, so it runs only for a request that says `confirm: true` — the
 * answer to one that does not is a 409 with the cost note and nothing is
 * started. The process is stopped as soon as its output names the tools.
 */
export async function listThroughHarness(d: ConnectorDeps, id: string, body: unknown): Promise<Reply> {
  const all = loadConfig({ root: d.root }).connectors;
  const connector = Object.hasOwn(all, id) ? all[id] : undefined;
  if (!connector) return notFound(`connector '${id}'`);
  if (!isHarnessProvided(connector)) return bad(`connector '${id}' is not provided by a harness — use Test`);
  const harness = harnessOfId(d, connector.harness);
  if (!harness) return bad(`'${connector.harness}' is not a harness of this build`);
  const lister = harness.toolLister;
  if (!lister) return bad(`${harness.displayName} cannot list a server's tools itself — enter the tool names by hand`);
  if (!isObject(body) || body.confirm !== true) {
    return { status: 409, body: { ok: false, needsConfirmation: true, error: "listing through the harness starts the harness once — confirm to continue", costNote: lister.costNote, verified: lister.verified } };
  }
  const env = d.env ?? process.env;
  const started = Date.now();
  let entry: HarnessMcpEntry | null = null;
  try {
    entry = harness.harnessMcpEntry?.(harnessCtx(d), connector.server ?? "", env) ?? null;
  } catch {
    /* judged by the command below */
  }
  const secrets = entry ? entrySecretValues(entry) : [];
  let cmd;
  try {
    cmd = lister.command(harnessCtx(d), { server: connector.server ?? "", env });
  } catch (err) {
    return { status: 200, body: { ok: false, latencyMs: Date.now() - started, error: redact((err as Error).message, secrets) } };
  }
  d.log?.(`connector '${id}': listing tools through ${harness.id} (one harness invocation)`);
  const listing = await new Promise<{ tools: Array<{ name: string; description?: string }>; error?: string }>((resolve) => {
    const file = path.isAbsolute(cmd.command) ? cmd.command : (findOnPath(cmd.command, cmd.env) ?? cmd.command);
    let out = "";
    let settled = false;
    const finish = (r: { tools: Array<{ name: string; description?: string }>; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    // No shell; the output is read, never logged or stored.
    const child = spawn(file, cmd.args, { cwd: harnessCtx(d).repoDir, env: cmd.env, stdio: [cmd.stdin !== undefined ? "pipe" : "ignore", "pipe", "ignore"], shell: false });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({ tools: [], error: `${harness.displayName} did not report its tools within ${LIST_THROUGH_HARNESS_TIMEOUT_MS / 1000}s` });
    }, LIST_THROUGH_HARNESS_TIMEOUT_MS);
    if (cmd.stdin !== undefined) child.stdin?.end(cmd.stdin);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled || out.length > LIST_OUTPUT_MAX) return;
      out += chunk;
      const seen = lister.parse(out, connector.server ?? "");
      if (seen.done) {
        // It said what was asked: stop it (this process only) before it does anything else.
        child.kill("SIGTERM");
        finish(seen);
      }
    });
    child.on("error", (err) => finish({ tools: [], error: `could not start ${harness.displayName}: ${String(err.message).split("\n")[0].slice(0, 200)}` }));
    child.on("close", () => {
      const seen = lister.parse(out, connector.server ?? "");
      finish(seen.done || seen.tools.length ? seen : { tools: [], error: seen.error ?? `${harness.displayName} ended without reporting its tools` });
    });
  });
  for (const f of cmd.cleanup ?? []) fs.rmSync(f, { force: true });
  if (!listing.tools.length) {
    d.log?.(`connector '${id}': listing through ${harness.id} found no tools`);
    return { status: 200, body: { ok: false, latencyMs: Date.now() - started, error: redact(listing.error ?? `${harness.displayName} reported no tools for '${connector.server}'`, secrets) } };
  }
  return answerListing(d, id, listedResult(connector, listing.tools, secrets, "harness", Date.now() - started));
}

/**
 * The tool list of a harness-provided connector, typed in by the user: for a
 * harness that can neither report its configuration nor list tools itself.
 * The names are taken as given — they are what the capability map is checked
 * against, not proof that the server has them.
 */
export function setListedTools(d: ConnectorDeps, id: string, body: unknown): Reply {
  const all = loadConfig({ root: d.root }).connectors;
  const connector = Object.hasOwn(all, id) ? all[id] : undefined;
  if (!connector) return notFound(`connector '${id}'`);
  if (!isHarnessProvided(connector)) return bad(`connector '${id}' is not provided by a harness`);
  const tools = isObject(body) && Array.isArray(body.tools) ? body.tools : null;
  if (!tools || !tools.length || tools.length > 2000 || !tools.every((t) => typeof t === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/.test(t))) return bad("'tools' must be a list of tool names as the server lists them");
  return answerListing(d, id, listedResult(connector, (tools as string[]).map((name) => ({ name })), [], "manual", 0));
}

export async function testConnector(d: ConnectorDeps, id: string, body: unknown): Promise<Reply> {
  const all = loadConfig({ root: d.root }).connectors;
  const connector = Object.hasOwn(all, id) ? all[id] : undefined;
  if (!connector) return notFound(`connector '${id}'`);
  const b = isObject(body) ? body : {};
  if (isHarnessProvided(connector)) {
    const tested = await runHarnessTest(d, id, connector, b);
    return isReply(tested) ? tested : answerListing(d, id, tested);
  }
  const result = await runTest(d, id, connector, b.timeoutMs);
  let confirmed: boolean | undefined;
  // "confirm": the map was checked against the live tool list — remember that when every mapped tool exists.
  if (b.confirm === true && result.ok && result.capabilityCheck && !result.capabilityCheck.unknownTools.length && connector.toolsConfirmed === false) {
    try {
      saveConfig(
        (layer) => {
          const stored = (layer as any).connectors?.[id];
          if (isObject(stored)) stored.toolsConfirmed = true;
        },
        { root: d.root, layer: inLocalLayer(d.root, id) ? "local" : "profile" },
      );
      confirmed = true;
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
    }
  }
  d.log?.(`connector '${id}' tested: ${result.ok ? `${result.tools.length} tools in ${result.latencyMs} ms` : "failed"}`);
  return { status: 200, body: { ...result, ...(confirmed ? { toolsConfirmed: true } : {}) } };
}

export async function testDraftConnector(d: ConnectorDeps, body: unknown): Promise<Reply> {
  if (!isObject(body)) return bad("send { connector }");
  const id = typeof body.id === "string" && CONNECTOR_ID_RE.test(body.id) ? body.id : "draft";
  const connector = connectorOf(body.connector);
  if (typeof connector === "string") return bad(connector);
  // The same rules a saved connector meets, checked against the config it would join.
  const cfg = loadConfig({ root: d.root });
  const found = { problems: [] as string[], warnings: [] as string[] };
  if (isHarnessProvided(connector)) {
    // A draft of a harness-provided connector: the same direct listing, with nothing stored.
    checkConnector(id, connector, cfg.secrets, found);
    if (found.problems.length) return bad("the connector is not valid", { problems: found.problems, errors: fieldErrors(found.problems) });
    const tested = await runHarnessTest(d, id, connector, body);
    if (isReply(tested)) return tested;
    // Remembered (names only) so that saving this connector does not ask for the same test again.
    if (tested.ok) rememberDraftListing(d, connector, tested.tools.map((t) => t.name));
    return { status: 200, body: { ...tested, ...(tested.ok ? { keptForSave: true } : {}) } };
  }
  const mcp = (connector.mcp ?? {}) as Partial<McpServerConfig>;
  if (!["http", "sse", "stdio"].includes(String(mcp.transport))) found.problems.push(`connectors.${id}.mcp.transport: expected one of "http", "sse", "stdio"`);
  for (const k of ["headers", "env"] as const) {
    if (mcp[k] !== undefined && !(isObject(mcp[k]) && Object.values(mcp[k]!).every((v) => typeof v === "string"))) found.problems.push(`connectors.${id}.mcp.${k}: expected an object of strings`);
  }
  if (mcp.args !== undefined && !(Array.isArray(mcp.args) && mcp.args.every((a) => typeof a === "string"))) found.problems.push(`connectors.${id}.mcp.args: expected a list of strings`);
  if (!isObject(connector.capabilities) || !Object.values(connector.capabilities).every((t) => Array.isArray(t) && t.every((x) => typeof x === "string"))) {
    found.problems.push(`connectors.${id}.capabilities: expected capability → list of tool names`);
  }
  if (!found.problems.length) checkConnector(id, connector, cfg.secrets, found);
  if (found.problems.length) return bad("the connector is not valid", { problems: found.problems, errors: fieldErrors(found.problems) });
  // Testing a stdio draft starts its command: always confirmed, whatever is stored under that id.
  const confirm = stdioConfirmation(undefined, connector, body.confirmArgv, true);
  if (confirm) return confirm;
  return { status: 200, body: { ...(await runTest(d, id, connector, body.timeoutMs)) } };
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

function secretsDir(root: string): string {
  return path.join(configPaths(root).dir, "secrets");
}

/** Connectors whose MCP entry refers to a secret. */
function usersOf(cfg: SwarmConfig, name: string): string[] {
  return Object.entries(cfg.connectors).filter(([, c]) => referencedSecrets(c.mcp).secrets.includes(name)).map(([id]) => id);
}

/** Every secret's status. Never a value, never a reference. */
export function listSecrets(d: ConnectorDeps): Reply {
  const cfg = loadConfig({ root: d.root });
  const status = publicConfig(cfg, { root: d.root, env: d.env ?? process.env }).secrets;
  return { status: 200, body: { secrets: Object.fromEntries(Object.entries(status).map(([name, s]) => [name, { ...s, usedBy: usersOf(cfg, name) }])) } };
}

/**
 * Set a secret. `{ value }` stores the value in a private file under
 * `.swarm/secrets/` and points the config at it; `{ ref }` points the config
 * at an environment variable or a file the user manages ("env:NAME",
 * "file:path"). The reference goes in the local file: where a secret lives
 * is a property of the machine. The answer says only whether it can be read.
 */
export function setSecret(d: ConnectorDeps, name: string, body: unknown): Reply {
  if (!isSecretName(name)) return bad('a secret name is letters, digits, ".", "_" and "-"');
  if (!isObject(body) || (body.value === undefined) === (body.ref === undefined)) return bad("send either { value } or { ref }");
  let ref: string;
  let file: string | undefined;
  if (body.value !== undefined) {
    if (typeof body.value !== "string" || !body.value || body.value.length > 65536) return bad("'value' must be a non-empty string");
    if (/[\r\n]/.test(body.value.replace(/\r?\n$/, ""))) return bad("'value' must be a single line");
    const dir = secretsDir(d.root);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    file = path.join(dir, name);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${body.value.replace(/\r?\n$/, "")}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    ref = `file:.swarm/secrets/${name}`;
  } else {
    // Never echo what was sent: it may be the secret itself, pasted into the wrong field.
    if (!isSecretRef(body.ref)) return bad('\'ref\' must be "env:NAME" or "file:path" — to store a value, send { value }');
    ref = body.ref;
  }
  try {
    const cfg = saveConfig((layer) => void ((layer as any).secrets = { ...(layer as any).secrets, [name]: ref }), { root: d.root, layer: "local" });
    d.log?.(`secret '${name}' set`);
    return { status: 200, body: { ok: true, name, ...publicConfig(cfg, { root: d.root, env: d.env ?? process.env }).secrets[name] } };
  } catch (err) {
    if (file) fs.rmSync(file, { force: true });
    return configFailure(err);
  }
}

export function deleteSecret(d: ConnectorDeps, name: string): Reply {
  const cfg = loadConfig({ root: d.root });
  if (!isSecretName(name) || !Object.hasOwn(cfg.secrets, name)) return notFound(`secret '${name}'`);
  try {
    for (const layer of ["local", "profile"] as const) {
      if (layerHas(d.root, layer, "secrets", name)) saveConfig((l) => void delete (l as any).secrets[name], { root: d.root, layer });
    }
  } catch (err) {
    return configFailure(err);
  }
  // Only a value this server stored is deleted; a file the user pointed at is theirs.
  fs.rmSync(path.join(secretsDir(d.root), name), { force: true });
  d.log?.(`secret '${name}' deleted`);
  return { status: 200, body: { ok: true, usedBy: usersOf(cfg, name) } };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerConnectors(app: FastifyInstance, d: ConnectorDeps): Promise<void> {
  const send = async (reply: { code: (n: number) => unknown }, r: Reply | Promise<Reply>) => {
    const res = await r;
    reply.code(res.status);
    return res.body;
  };
  /** A config that cannot be loaded is a 500 with its problems, as on /api/config. */
  const guarded = (fn: () => Reply | Promise<Reply>): Promise<Reply> =>
    Promise.resolve()
      .then(fn)
      .catch((err) => {
        if (err instanceof ConfigError) return { status: 500, body: { ok: false, error: err.message, problems: err.problems } };
        throw err;
      });

  app.get("/api/connectors", (_req, reply) => send(reply, guarded(() => listConnectors(d))));
  app.get("/api/connectors/presets", (_req, reply) => send(reply, guarded(() => listPresets())));
  app.post("/api/connectors", (req, reply) => send(reply, guarded(() => createConnector(d, req.body))));
  app.post("/api/connectors/test", (req, reply) => send(reply, guarded(() => testDraftConnector(d, req.body))));
  app.get("/api/connectors/harness-servers", (req, reply) => send(reply, guarded(() => discoverHarnessServers(d, req.query))));
  app.post<{ Params: { id: string } }>("/api/connectors/:id/list-through-harness", (req, reply) => send(reply, guarded(() => listThroughHarness(d, req.params.id, req.body))));
  app.put<{ Params: { id: string } }>("/api/connectors/:id/listed", (req, reply) => send(reply, guarded(() => setListedTools(d, req.params.id, req.body))));
  app.put<{ Params: { id: string } }>("/api/connectors/:id", (req, reply) => send(reply, guarded(() => updateConnector(d, req.params.id, req.body))));
  app.delete<{ Params: { id: string } }>("/api/connectors/:id", (req, reply) => send(reply, guarded(() => deleteConnector(d, req.params.id))));
  app.post<{ Params: { id: string } }>("/api/connectors/:id/test", (req, reply) => send(reply, guarded(() => testConnector(d, req.params.id, req.body))));

  app.get("/api/secrets", (_req, reply) => send(reply, guarded(() => listSecrets(d))));
  app.put<{ Params: { name: string } }>("/api/secrets/:name", (req, reply) => send(reply, guarded(() => setSecret(d, req.params.name, req.body))));
  app.delete<{ Params: { name: string } }>("/api/secrets/:name", (req, reply) => send(reply, guarded(() => deleteSecret(d, req.params.name))));
}
