import { BASE } from "../api";

/**
 * The Settings API (ui/server/settings.ts, ui/server/connectors.ts).
 *
 * Every call that fails throws a SettingsError carrying the server's
 * field-level errors, so a form can put each message next to its field.
 */

export interface FieldError {
  /** Dotted config path, e.g. "tracker.keyPattern" or "projects[1].repo"; "" = the request as a whole. */
  path: string;
  message: string;
}

export class SettingsError extends Error {
  readonly status: number;
  readonly errors: FieldError[];
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : `request failed (${status})`);
    this.status = status;
    this.body = body;
    const listed = Array.isArray(body.errors) ? (body.errors as FieldError[]) : [];
    // Older answers list problems as "path: message" strings.
    const problems = Array.isArray(body.problems) ? (body.problems as string[]) : [];
    this.errors = listed.length
      ? listed
      : problems.map((p) => {
          const i = p.indexOf(": ");
          return i > 0 ? { path: p.slice(0, i), message: p.slice(i + 2) } : { path: "", message: p };
        });
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${url}`, {
    method,
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 300) };
  }
  if (!res.ok) throw new SettingsError(res.status, data);
  return data as T;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export interface SectionView<V = Record<string, unknown>, M = Record<string, unknown>> {
  id: string;
  title: string;
  description: string;
  writable: boolean;
  value: V;
  /** The file each key is written to: the shared profile, this machine's local file, or both. */
  layers: Record<string, "profile" | "local" | "split">;
  meta: M;
  restartNeeded: string[];
}

export interface SaveResult<V = Record<string, unknown>, M = Record<string, unknown>> {
  ok: true;
  section: SectionView<V, M>;
  warnings: string[];
  restartNeeded: string[];
  changed: string[];
  overridesMoved: string[];
}

export interface SettingsIndex {
  sections: Array<{ id: string; title: string; description: string; writable: boolean }>;
  restartNeeded: string[];
  /** The modules the config switches on now. */
  modulesOn?: string[];
  configExists: boolean;
  warnings: string[];
}

/** Check a workflow definition as a save would, without saving: its problems and the lifecycle it would make. */
export const checkWorkflow = (workflow: { stages: unknown[] }) => call<{ ok: boolean; errors: FieldError[]; warnings: string[]; workflow: { template: string; stages: unknown[] }; lifecycle: unknown }>("POST", "/api/workflow/check", { workflow });

export const getIndex = () => call<SettingsIndex>("GET", "/api/settings");
export const getSection = <V, M = Record<string, unknown>>(id: string) => call<SectionView<V, M>>("GET", `/api/settings/${encodeURIComponent(id)}`);
export const putSection = <V, M = Record<string, unknown>>(id: string, value: Partial<V>) => call<SaveResult<V, M>>("PUT", `/api/settings/${encodeURIComponent(id)}`, value);

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

export interface HarnessInfo {
  id: string;
  displayName: string;
  available: boolean;
  path?: string;
  version?: string;
  versionError?: string;
  capabilities: Record<string, boolean>;
  /** How each capability flag was established, for a harness whose adapter says. */
  evidence?: Record<string, string>;
  isDefault: boolean;
  tiers: Record<string, string>;
  prices?: Record<string, { input: number; cachedInput?: number; output: number; cacheWrite?: number }>;
  sandbox?: string;
}

export interface HarnessReport {
  default: string;
  defaultRegistered: boolean;
  tiers: string[];
  fallbacks?: string[];
  agents?: Record<string, { harness?: string; fallbacks?: string[] }>;
  harnesses: HarnessInfo[];
}

export const getHarnesses = () => call<HarnessReport>("GET", "/api/harnesses");

/** What probing one harness found (POST /api/harnesses/:id/probe): `ok` when its CLI is there and answers. */
export interface HarnessProbe {
  id: string;
  ok: boolean;
  checkedAt: string;
  ms: number;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}
export const probeHarness = (id: string) => call<HarnessProbe>("POST", `/api/harnesses/${encodeURIComponent(id)}/probe`);

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------

export interface OnboardingStep {
  id: string;
  title: string;
  essential: boolean;
  done: boolean;
  detail: string;
  section: string;
}

export interface OnboardingStatus {
  complete: boolean;
  missing: string[];
  steps: OnboardingStep[];
  dismissed: boolean;
  configExists: boolean;
}

export const getOnboarding = () => call<OnboardingStatus>("GET", "/api/onboarding");
export const dismissOnboarding = () => call<{ ok: true }>("POST", "/api/onboarding/dismiss");
export const resumeOnboarding = () => call<{ ok: true }>("POST", "/api/onboarding/resume");

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export interface ProfileExport {
  kind: string;
  version: number;
  exportedAt: string;
  profile: Record<string, unknown>;
  secretsNeeded: string[];
  envNeeded: string[];
  notes: string[];
  /** Config paths left out because they name a path of the exporting machine; an import keeps this install's own value there. */
  omitted: string[][];
}

export interface StdioCommand {
  id: string;
  argv: string[];
  env: string[];
}

export interface ImportResult {
  ok: true;
  dryRun: boolean;
  changed: string[];
  /** Among `changed`: in the config now, gone after the import. */
  removed: string[];
  /** Left out of the file as machine-specific, and kept as this install has it. */
  kept: string[];
  ignored: string[];
  warnings: string[];
  stdio: StdioCommand[];
  restartNeeded: string[];
}

export const exportProfile = () => call<ProfileExport>("GET", "/api/profile/export");
export const importProfile = (profile: unknown, opts: { dryRun?: boolean; confirmArgv?: Record<string, string[]> } = {}) =>
  call<ImportResult>("POST", "/api/profile/import", { profile, ...opts });

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

export interface JobInfo {
  job: string;
  title: string;
  /** The automation rule that starts the job; absent = it runs on demand. */
  rule?: string;
  interval?: string;
  model?: string;
  /** Cadence in effect, ms; 0 = off; null = follows the shared sync cadence. */
  effectiveMs: number | null;
  effectiveModel?: string;
  overriddenBy: string[];
  runnable: boolean;
  running: boolean;
}

export const getSchedules = () => call<{ jobs: JobInfo[] }>("GET", "/api/schedules");
export const runJob = (job: string) => call<{ ok: true; launched: boolean; alreadyRunning: boolean }>("POST", `/api/schedules/${encodeURIComponent(job)}/run`);

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface AuditEntry {
  at: string;
  actor: string;
  via: string;
  from?: string;
  action: string;
  target: Record<string, string>;
  /** stdio command lines the call was about: saved, tested, imported or refused. Environment by name only. */
  commands?: Array<{ id?: string; argv: string[]; env: string[] }>;
  status: number;
  ok: boolean;
  changed: string[];
}

export const getAudit = (limit = 50) => call<{ entries: AuditEntry[] }>("GET", `/api/audit?limit=${limit}`);

// ---------------------------------------------------------------------------
// Connectors and secrets
// ---------------------------------------------------------------------------

export interface McpEntry {
  transport: "http" | "sse" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface Connector {
  kind: string;
  provider: string;
  enabled: boolean;
  description?: string;
  /** Left out for a connector whose server the harness provides (`source: "harness"`). */
  mcp?: McpEntry;
  /** "harness": the MCP server is one the harness already has; the swarm keeps no address and no secret for it. */
  source?: "harness";
  /** With `source: "harness"`: the harness that has the server, and the server's name there. */
  harness?: string;
  server?: string;
  /** With `source: "harness"`: the server's tools as last listed. Written by the server, never sent. */
  listed?: ListedTools;
  capabilities: Record<string, string[]>;
  notes?: Record<string, string>;
  toolsConfirmed?: boolean;
  toolAliases?: Record<string, string>;
  preset?: string;
}

/** The tool names of a harness-provided connector's server, with when and how they were read. */
export interface ListedTools {
  at: string;
  via: "direct" | "harness" | "manual";
  tools: string[];
}

/** Whether a connector can be used as it is, and exactly what is missing otherwise. */
export interface ConnectorReadiness {
  ready: boolean;
  provides: string[];
  problems: string[];
  missingTools: Record<string, string[]>;
}

/** What a harness can do for a connector that uses one of its servers. */
export interface ConnectorHarness {
  id: string;
  displayName: string;
  /** It can say which MCP servers it has. */
  discover: boolean;
  /** It can list a server's tools itself, and what that costs. */
  listThroughHarness: { costNote: string; verified: boolean } | null;
}

/** One MCP server a harness has. The address or command line is masked; nothing here is a credential. */
export interface HarnessServer {
  name: string;
  transport?: "stdio" | "http" | "sse" | "other";
  target?: string;
  scope?: string;
  state?: "connected" | "needs-auth" | "failed" | "pending-approval" | "disabled" | "not-checked";
  stateDetail?: string;
  reach: "direct" | "unknown" | "harness";
  attachable: boolean;
  note?: string;
}

export interface HarnessServers {
  ok: boolean;
  harness: ConnectorHarness;
  servers: HarnessServer[];
  sources: string[];
  verified: boolean;
  probed?: boolean;
  note?: string;
  error?: string;
  /** Server name → the connectors that already use it. */
  used: Record<string, string[]>;
}

export interface ConnectorInfo extends Connector {
  id: string;
  readiness?: ConnectorReadiness;
  /** With its tools listed and nothing mapped: preset maps that fit those tools. */
  mapSuggestions?: Array<{ preset: string; title: string; prefix: string; capabilities: Record<string, string[]>; notes: Record<string, string>; missing: string[]; matched: number; total: number }>;
  needs: {
    secrets: Array<{ name: string; set: boolean; available: boolean }>;
    env: Array<{ name: string; set: boolean }>;
  };
}

export interface ConnectorList {
  connectors: ConnectorInfo[];
  /** The capability vocabulary: id → what it is. */
  capabilities: Record<string, { kind: string; description: string; write?: boolean }>;
  connected: Record<string, string[]>;
  kinds: string[];
  harnesses?: ConnectorHarness[];
}

/** Where a tool name of a preset comes from. */
export interface PresetToolInfo {
  provenance: "confirmed-from-docs" | "to-be-confirmed";
  /** The documentation page that names the tool. */
  source?: string;
}

export interface ConnectorPreset {
  id: string;
  title: string;
  description: string;
  toolsConfirmed: boolean;
  secrets?: string[];
  /** The MCP server the template is written for, and the documentation it was taken from. */
  server?: { name: string; docs: string[]; checked?: string };
  /** What to do before the connector works, one step per entry. */
  setup?: string[];
  /** Tool name → where it comes from. */
  tools?: Record<string, PresetToolInfo>;
  /** Settings that usually go with the connector. */
  settings?: { tracker?: Record<string, unknown> };
  connector: Connector;
}

export interface ConnectorUser {
  agent: string;
  capabilities: string[];
  active: boolean;
}

export interface ConnectorsMeta {
  usedBy: Record<string, ConnectorUser[]>;
  secrets: Record<string, { source: string; available: boolean }>;
}

export interface TestResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  server?: { name?: string; version?: string };
  protocolVersion?: string;
  tools?: Array<{ name: string; description?: string }>;
  capabilityCheck?: {
    unknownTools: Array<{ capability: string; tool: string }>;
    unmappedTools: string[];
    /** One entry per mapped tool name: on the server, close to one that is (with the suggestion), or like nothing there. */
    reconcile?: Array<{ capability: string; tool: string; match: "exact" | "closest" | "missing"; suggestion?: string; score?: number; alternatives?: string[] }>;
  };
  toolsConfirmed?: boolean;
  /** A harness-provided connector: the harness holds the server's sign-in, so only it can list the tools. */
  needsHarness?: boolean;
  /** What listing through the harness costs, when the harness can; null when it cannot. */
  throughHarness?: { costNote: string; verified: boolean } | null;
  /** How the tools were listed, and the list as it is now stored. */
  via?: ListedTools["via"];
  listed?: ListedTools;
  readiness?: ConnectorReadiness;
}

export const listConnectors = () => call<ConnectorList>("GET", "/api/connectors");
export const listPresets = () => call<{ presets: ConnectorPreset[] }>("GET", "/api/connectors/presets");
export const getConnectorsMeta = () => getSection<{ connectors: Record<string, Connector> }, ConnectorsMeta>("connectors").then((s) => s.meta);
export const createConnector = (id: string, connector: Connector, confirmArgv?: string[]) =>
  call<{ ok: true; connector: ConnectorInfo }>("POST", "/api/connectors", { id, connector, ...(confirmArgv ? { confirmArgv } : {}) });
export const updateConnector = (id: string, connector: Connector, confirmArgv?: string[]) =>
  call<{ ok: true; connector: ConnectorInfo }>("PUT", `/api/connectors/${encodeURIComponent(id)}`, { connector, ...(confirmArgv ? { confirmArgv } : {}) });
export const deleteConnector = (id: string) => call<{ ok: true }>("DELETE", `/api/connectors/${encodeURIComponent(id)}`);
/** Connect to a saved connector's server and list its tools; `confirm` records that the capability map matches them. */
export const testConnector = (id: string, confirm = true, confirmArgv?: string[]) =>
  call<TestResult>("POST", `/api/connectors/${encodeURIComponent(id)}/test`, { confirm, ...(confirmArgv ? { confirmArgv } : {}) });
/** The MCP servers a harness itself has (no model involved). `probe` also asks it for each server's connection state, which connects to every one. */
export const discoverHarnessServers = (harness?: string, probe = false) =>
  call<HarnessServers>("GET", `/api/connectors/harness-servers?${new URLSearchParams({ ...(harness ? { harness } : {}), ...(probe ? { probe: "1" } : {}) }).toString()}`);
/** List a harness-provided connector's tools with one invocation of the harness. Only ever called from the button that says what it costs. */
export const listThroughHarness = (id: string) => call<TestResult>("POST", `/api/connectors/${encodeURIComponent(id)}/list-through-harness`, { confirm: true });
/** The tool names of a harness-provided connector, typed in by hand. */
export const setListedTools = (id: string, tools: string[]) => call<TestResult>("PUT", `/api/connectors/${encodeURIComponent(id)}/listed`, { tools });
export const testDraftConnector = (id: string, connector: Connector, confirmArgv?: string[]) =>
  call<TestResult>("POST", "/api/connectors/test", { id, connector, ...(confirmArgv ? { confirmArgv } : {}) });
/** Write-only: the value is stored on the server and never read back. */
export const setSecret = (name: string, value: string) => call<{ ok: true; available: boolean }>("PUT", `/api/secrets/${encodeURIComponent(name)}`, { value });
export const setSecretRef = (name: string, ref: string) => call<{ ok: true; available: boolean }>("PUT", `/api/secrets/${encodeURIComponent(name)}`, { ref });
export const deleteSecret = (name: string) => call<{ ok: true }>("DELETE", `/api/secrets/${encodeURIComponent(name)}`);

/** The command line a 409 "needsConfirmation" answer asks the user to confirm, or null for any other failure. */
export function confirmationOf(err: unknown): { argv: string[]; env: string[] } | null {
  if (!(err instanceof SettingsError) || err.status !== 409 || err.body.needsConfirmation !== true || !Array.isArray(err.body.argv)) return null;
  return { argv: err.body.argv as string[], env: Array.isArray(err.body.env) ? (err.body.env as string[]) : [] };
}

// ---------------------------------------------------------------------------
// Slack bot (ui/server/slack.ts)
// ---------------------------------------------------------------------------

/** Where a setting's value in effect comes from. */
export type SlackSource = "environment" | "settings" | "file" | "none";

/** One of the two tokens: never its value, only whether one is stored and where the one in effect comes from. */
export interface SlackTokenInfo {
  stored: boolean;
  source: SlackSource;
  /** The environment variable that wins over the stored value. */
  env: string;
  setByEnvironment: boolean;
}

export interface SlackStatus {
  running: boolean;
  connected: boolean;
  /** off | not-running | starting | waiting | connecting | connected | error */
  state: string;
  summary: string;
  pid?: number;
  startedAt?: string;
  helloAt?: string;
  lastEventAt?: string;
  lastError?: string;
  bot?: string;
  workspace?: string;
  userId?: string;
  missing: string[];
  heartbeatAt?: string;
}

export interface SlackView {
  module: { enabled: boolean };
  botToken: SlackTokenInfo;
  appToken: SlackTokenInfo;
  user: { stored: { id?: string; email?: string }; effective: { id?: string; email?: string }; source: SlackSource; env: string[]; setByEnvironment: boolean };
  complete: boolean;
  missing: string[];
  legacyFile: { file: string; exists: boolean; has: { botToken: boolean; appToken: boolean; user: boolean }; importable: boolean; imported: boolean; otherKeys: string[] };
  /** The app manifest, as JSON text. */
  manifest: string;
  status: SlackStatus;
  process: { supervised: boolean; note: string };
  testApiBase?: string;
}

export interface SlackCheck {
  step: "botToken" | "appToken" | "user";
  name: string;
  ok: boolean;
  detail: string;
  /** Slack's error code, exactly as it answered. */
  error?: string;
  explanation?: string;
  skipped?: boolean;
}

export interface SlackTestResult {
  ok: boolean;
  checks: SlackCheck[];
  bot?: { name: string; id?: string };
  workspace?: { name: string; id?: string; url?: string };
  user?: { id: string; name?: string };
  /** Which value each step used: "typed", or where the one in effect comes from. */
  used: { botToken: string; appToken: string; user: string };
}

export interface SlackChange {
  botToken?: string;
  appToken?: string;
  /** A member id or an email; "" removes the stored user. */
  user?: string;
  enabled?: boolean;
}

export const getSlack = () => call<SlackView>("GET", "/api/slack");
export const saveSlack = (change: SlackChange) => call<SlackView & { ok: true; saved: string[] }>("PUT", "/api/slack", change);
export const clearSlack = () => call<SlackView & { ok: true }>("DELETE", "/api/slack");
export const testSlack = (typed: Pick<SlackChange, "botToken" | "appToken" | "user">) => call<SlackTestResult>("POST", "/api/slack/test", typed);
export const importSlackEnv = () => call<SlackView & { ok: true; imported: string[]; note: string }>("POST", "/api/slack/import", {});

/** How the own process of each module that has one is doing (GET /api/modules), by module id. Only a module whose process reports has more than its entry. */
export interface ModuleProcessInfo {
  entry: string;
  running?: boolean;
  connected?: boolean;
  state?: string;
  summary?: string;
}
export const getModuleProcesses = () =>
  call<{ modules: Array<{ id: string; process?: ModuleProcessInfo }> }>("GET", "/api/modules").then((r) => Object.fromEntries(r.modules.filter((m) => m.process).map((m) => [m.id, m.process as ModuleProcessInfo])));

// ---------------------------------------------------------------------------
// Packs: what is installed under packs/, installing one, removing one
// ---------------------------------------------------------------------------

/** What a pack brings, as read from its files (engine/pack-install.ts `PackContents`). */
export interface PackContents {
  declaredName?: string;
  description: string;
  modules: Array<{ id: string; title: string; description: string; agents: string[]; commands: string[]; tabs: string[]; sections: string[]; server: boolean; process: boolean }>;
  agents: string[];
  commands: string[];
  connectorPresets: string[];
  fragments: Array<{ agent: string; sections: string[] }>;
  agentExtras: string[];
  environmentProviders: string[];
  code: { engine: number; server: number; client: number; tests: number };
  template?: true;
}

export interface InstalledPack {
  name: string;
  /** A symbolic link: not loaded. */
  linked: boolean;
  /** A git clone: updated by the person, with git. */
  git: boolean;
  /** Tracked by the swarm's own repository; false = installed, cloned or written on this machine. */
  shipped: boolean;
  /** The same in words: "shipped with the swarm" or "installed on this machine". */
  origin: string;
  description: string;
  modules: string[];
  agents: string[];
  /** Listed in config `packs`. */
  enabled: boolean;
  contents: PackContents;
}

export interface PackPreview {
  id: string;
  source: string;
  kind: "git" | "folder";
  name: string;
  contents: PackContents;
  problems: string[];
  notes: string[];
  canInstall: boolean;
  expiresAt: string;
  trust: string;
}

export interface PackInstallResult {
  ok: true;
  name: string;
  path: string;
  source: string;
  contents: PackContents;
  warnings: string[];
  typecheck: { ok: boolean; problems: string[]; elsewhere: number; projects: string[] };
  next: string[];
  restartNeeded: true;
  restart: string;
}

export const getPacks = () => call<{ packs: InstalledPack[]; trust: string }>("GET", "/api/packs");
export const previewPack = (source: string) => call<PackPreview>("POST", "/api/packs/preview", { source });
export const cancelPackPreview = (id: string) => call<{ ok: true }>("DELETE", `/api/packs/preview/${encodeURIComponent(id)}`);
export const installPack = (id: string) => call<PackInstallResult>("POST", "/api/packs/install", { id });
export const removeInstalledPack = (name: string) => call<{ ok: true; name: string; restart: string }>("DELETE", `/api/packs/${encodeURIComponent(name)}`);
