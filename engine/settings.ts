/**
 * Settings: the config as the Settings page and the first-run wizard see it.
 *
 * The config (engine/config.ts) is one validated document in two files. This
 * module cuts it into the sections of the Settings page, reads and writes one
 * section at a time through the config's writer, and turns the writer's
 * problems into field-level errors. It also holds what the page needs beside
 * plain reading and writing:
 *
 *   - profile export and import: the committable part of the config, with no
 *     secret, no identity and no path of one machine in it;
 *   - onboarding status: what a working swarm still lacks;
 *   - what a change needs a restart for;
 *   - which config paths a change touched (for the audit log — paths only,
 *     never values).
 *
 * Secrets are not a section. A secret is set through its own write-only route
 * (ui/server/connectors.ts) and nothing here returns a secret's value. What a
 * section does show is the name: a connector's `${secret:NAME}` reference is
 * part of its entry. A profile export has no `secrets` block at all.
 *
 * Node built-ins and the config only: the UI server, the engine CLI and the
 * tests all use it. Nothing here makes a network call or starts a process.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  lifecycleOfConfig,
  CONFIG_VERSION,
  ConfigError,
  DEFAULT_CONFIG,
  expandPath,
  isMachinePath,
  loadConfig,
  loadConfigDetailed,
  migrateProfileLayer,
  settleOutward,
  moduleEnabled,
  readConfigLayers,
  saveConfigLayers,
  statusMapOf,
  validateConfig,
  configPaths,
  swarmRoot,
  type ConfigLayer,
  type ConnectorConfig,
  type McpServerConfig,
  type SwarmConfig,
} from "./config.js";
import { allCapabilities, effectiveCapabilities, loadSources } from "./agents.js";
import { codeHostProviders } from "./codehost.js";
import { CAPABILITIES, connectedCapabilities, connectorReadiness, harnessConnectorProblems, isHarnessProvided, resolveCapabilities } from "./connectors.js";
import { buildCatalog, effectiveRules, unconfirmedOutward } from "./automation.js";
import { installedModules, installedPacks, moduleOfConfigPath } from "./modules.js";
import { INSTALLED_HERE, listInstalled } from "./pack-install.js";
import { SCHEDULE_RULES, automationOf, secretTemplateName, type ScheduleJob } from "./config.js";
import { DEFAULT_CLIENT_PORT, isLoopbackAddress } from "./server-config.js";
import {
  STAGE_ID_RE,
  STAGE_KINDS,
  STAGE_MISSING_POLICIES,
  TERMINAL_STAGES,
  WAIT_CONDITIONS,
  WORKFLOW_TEMPLATES,
  DEFAULT_TEST_AGENT,
  hasStage,
  matchingTemplate,
  templateStages,
  workflowProblems,
  workflowTemplate,
  type Lifecycle,
} from "./lifecycle.js";
import { PLACEHOLDER, hasPlaceholder } from "./tracker-preset.js";

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/**
 * Where a top-level config key is written: the committable profile, the
 * local file of this machine, or — for projects — both (the checkout path is
 * local, the rest is profile).
 */
type KeyLayer = "profile" | "local" | "split";

export interface SectionSpec {
  id: string;
  title: string;
  /** What it holds, for the page. */
  description: string;
  /** The top-level config keys of the section and the file each is written to. */
  keys: Record<string, KeyLayer>;
  /** false = read here, written through its own routes. */
  writable: boolean;
}

/** The modules the config files have a switch or a settings block for that nothing installed in this checkout brings. */
function notInstalledModules(root: string | undefined): Array<{ id: string; message: string }> {
  let warnings: string[];
  try {
    warnings = loadConfigDetailed(root === undefined ? {} : { root }).warnings;
  } catch {
    return [];
  }
  return warnings.filter((w) => / is configured but its pack is not installed/.test(w)).map((w) => ({ id: w.slice(0, w.indexOf(":")).replace(/^modules\./, ""), message: w.slice(w.indexOf(":") + 2) }));
}

export const SETTINGS_SECTIONS: readonly SectionSpec[] = [
  { id: "environment", title: "Environment", description: "What the product is called and who the swarm acts as.", keys: { app: "profile", identity: "local" }, writable: true },
  { id: "harnesses", title: "Harnesses", description: "The agent CLIs runs are executed with, and the model each tier runs on.", keys: { harness: "profile", harnesses: "profile" }, writable: true },
  { id: "connectors", title: "Connectors", description: "External services, reached through MCP.", keys: { connectors: "profile" }, writable: false },
  { id: "projects", title: "Projects", description: "The repositories the swarm may work in.", keys: { codeHost: "profile", projects: "split" }, writable: true },
  { id: "workflow", title: "Workflow", description: "The lifecycle: its stages, what works each and where it leads, and how stages map to the tracker.", keys: { workflow: "profile", tracker: "profile" }, writable: true },
  { id: "schedules", title: "Schedules", description: "How often the background jobs run and on which model.", keys: { schedules: "profile", prs: "profile" }, writable: true },
  { id: "modules", title: "Modules", description: "Optional features and the knowledge packs they come from.", keys: { modules: "profile", packs: "profile" }, writable: true },
  { id: "server", title: "Server", description: "Where the UI server listens.", keys: { server: "local" }, writable: true },
];

export type SectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

export function sectionSpec(id: string): SectionSpec | undefined {
  return SETTINGS_SECTIONS.find((s) => s.id === id);
}

/** One problem with one field. `path` is the dotted config path ("tracker.keyPattern", "projects[1].repo"); "" = the request as a whole. */
export interface FieldError {
  path: string;
  message: string;
}

/** The writer's problems ("path: message") as field errors. A problem without a path is filed under "". */
export function fieldErrors(problems: string[]): FieldError[] {
  return problems.map((p) => {
    // A path starts with a config key; what follows may hold any character a map key can (a connector id, a harness id).
    const m = /^([A-Za-z_$][A-Za-z0-9_$]*(?:[.[][^:]*)?): ([\s\S]*)$/.exec(p);
    return m ? { path: m[1], message: m[2] } : { path: "", message: p };
  });
}

/** What the running server was started with: a config that differs from it takes effect at the next start. */
export interface BootState {
  /** Module id → whether this process runs it. */
  modules: Record<string, boolean>;
  host: string;
  port: number;
  /** Set when HOST / PORT come from the environment: the config value is then not what the server binds. */
  hostFromEnv?: boolean;
  portFromEnv?: boolean;
  /** The dev client's port this server allows as an origin (and scripts/start.sh started the client on). Unset = not known. */
  clientPort?: number;
  /** Set when the client's address comes from the environment (SWARM_CLIENT_PORT / SWARM_CLIENT_URL). */
  clientPortFromEnv?: boolean;
}

/** The config paths whose current value only takes effect after a restart. Empty = nothing pending. */
export function restartNeeded(cfg: SwarmConfig, boot: BootState | undefined): string[] {
  if (!boot) return [];
  const out: string[] = [];
  for (const m of installedModules()) {
    // A module that is only a process of its own is started and stopped while the server runs (engine/module-processes.ts).
    if (m.standalone) continue;
    if (moduleEnabled(cfg, m.id) !== (boot.modules[m.id] === true)) out.push(`modules.${m.id}`);
  }
  if (!boot.hostFromEnv && cfg.server.host !== boot.host) out.push("server.host");
  if (!boot.portFromEnv && cfg.server.port !== boot.port) out.push("server.port");
  if (boot.clientPort !== undefined && !boot.clientPortFromEnv && (cfg.server.clientPort ?? DEFAULT_CLIENT_PORT) !== boot.clientPort) out.push("server.clientPort");
  return out;
}

export interface SettingsContext {
  /** The data directory (contains `.swarm/`). */
  root: string;
  /** What the server knows about itself, shown read-only in the Server section (bound address, token file, directories). */
  serverInfo?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  /**
   * The checkout with agents/ and packs/. With it an import can say which automation rules of the file would act
   * outside the swarm and are therefore not in effect until they are confirmed here (it never switches one on,
   * with or without this).
   */
  appDir?: string;
  /** Ids of the harnesses this build can run (ui/server/harness). Unset = not checked. */
  harnessIds?: string[];
  /** Whether an agent id has a definition. Unset = not checked. */
  agentExists?: (id: string) => boolean;
  /** The ids of the agents that have a definition, for the stage → agent choice. Unset = not listed. */
  agentIds?: () => string[];
  /** Every work item with the stage it is in, for telling which a workflow leaves without a stage. Unset = not checked. */
  featureStages?: () => Array<{ key: string; stage: string }>;
  boot?: BootState;
}

/** The work items a lifecycle has no stage for, by the stage they are in (in order of stage id, keys sorted). */
export function strandedItems(lc: Lifecycle, features: Array<{ key: string; stage: string }>): Array<{ stage: string; keys: string[] }> {
  const by = new Map<string, string[]>();
  for (const f of features) if (typeof f.stage === "string" && !hasStage(lc, f.stage)) by.set(f.stage, [...(by.get(f.stage) ?? []), f.key]);
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([stage, keys]) => ({ stage, keys: keys.sort() }));
}

/** What a save (and the editor) says about work items the workflow has no stage for. */
function strandedWarnings(lc: Lifecycle, ctx: SettingsContext): string[] {
  let features: Array<{ key: string; stage: string }> = [];
  try {
    features = ctx.featureStages?.() ?? [];
  } catch {
    return [];
  }
  return strandedItems(lc, features).map(({ stage, keys }) => {
    const shown = keys.slice(0, 5).join(", ") + (keys.length > 5 ? `, and ${keys.length - 5} more` : "");
    return `workflow.stages: ${keys.length === 1 ? "1 work item is" : `${keys.length} work items are`} in the stage '${stage}', which this workflow does not have (${shown}) — nothing is lost, but no agent works ${keys.length === 1 ? "it" : "them"}: move ${keys.length === 1 ? "it" : "each"} to a stage that exists (the board's "Not in this workflow" column, or the inbox)`;
  });
}

export interface SectionView {
  id: string;
  title: string;
  description: string;
  writable: boolean;
  /** The section's part of the effective config. Never holds a secret's value; a connector entry shows its `${secret:NAME}` references, which are names. */
  value: Record<string, unknown>;
  /** The file each key is written to. */
  layers: Record<string, KeyLayer>;
  /** What the page shows beside the form: choices, derived values. */
  meta: Record<string, unknown>;
  restartNeeded: string[];
}

/**
 * Whether a module's settings are shown: it runs in this process (`boot`,
 * when the caller is the server), else its switch is on. A module switched on
 * and waiting for a restart has no routes, no jobs and no settings yet.
 */
function moduleShown(cfg: SwarmConfig, boot: BootState | undefined, id: string): boolean {
  return boot ? boot.modules[id] === true : moduleEnabled(cfg, id);
}

/**
 * The parts of a section that belong to a module that is not shown, as path
 * segments from the config root: its config block (`config.path`) and its
 * entries of `schedules`. They are left out of what a section returns, and a
 * write that does not carry them leaves them as they are stored.
 */
export function hiddenPaths(spec: SectionSpec, cfg: SwarmConfig, boot: BootState | undefined): string[][] {
  const out: string[][] = [];
  for (const m of installedModules()) {
    if (moduleShown(cfg, boot, m.id)) continue;
    const block = m.config?.path.split(".");
    if (block && hasOwn(spec.keys, block[0])) out.push(block);
    if (hasOwn(spec.keys, "schedules")) for (const job of m.schedules ?? []) out.push(["schedules", job]);
  }
  return out;
}

/** The value at a path of plain objects; undefined when the path leaves them. */
function dig(node: unknown, segs: string[]): unknown {
  let at: unknown = node;
  for (const k of segs) at = isObject(at) && hasOwn(at, k) ? at[k] : undefined;
  return at;
}

/** Remove the value at a path of plain objects. Edits `node` in place. */
function prune(node: unknown, segs: string[]): void {
  const parent = dig(node, segs.slice(0, -1));
  if (isObject(parent)) delete parent[segs[segs.length - 1]];
}

/** The section's keys as listed for a caller: without a key that is, as a whole, the block of a module that is not shown. */
export function sectionKeys(spec: SectionSpec, cfg: SwarmConfig, boot: BootState | undefined): string[] {
  const whole = new Set(hiddenPaths(spec, cfg, boot).filter((segs) => segs.length === 1).map((segs) => segs[0]));
  return Object.keys(spec.keys).filter((k) => !whole.has(k));
}

function sectionMeta(id: string, cfg: SwarmConfig, ctx: SettingsContext): Record<string, unknown> {
  switch (id) {
    case "projects":
      return {
        /** The code hosts this build has a module for. */
        codeHostProviders: codeHostProviders(),
        /** Per project: the checkout path made absolute, and whether there is a folder there. */
        checkouts: Object.fromEntries(
          cfg.projects.map((p) => {
            let resolved: string | undefined;
            let problem: string | undefined;
            if (p.path) {
              try {
                resolved = expandPath(p.path, { root: ctx.root, env: ctx.env });
              } catch (err) {
                problem = (err as Error).message;
              }
            }
            return [p.name, { resolved, exists: resolved ? fs.existsSync(resolved) : false, ...(problem ? { problem } : {}) }];
          }),
        ),
      };
    case "workflow": {
      const lc = lifecycleOfConfig(cfg);
      return {
        /** The ids of the stages an agent works, in order. */
        stages: lc.stages.filter((s) => s.kind === "agent").map((s) => s.id),
        /** The built-in lifecycles a workflow can be started from. */
        templates: WORKFLOW_TEMPLATES,
        /** The template the stored stages are (or "custom"). */
        template: matchingTemplate(cfg.workflow.stages),
        kinds: STAGE_KINDS,
        waitConditions: WAIT_CONDITIONS,
        missingPolicies: STAGE_MISSING_POLICIES,
        /** The fixed stages every workflow has, with what they are called. */
        fixedStages: lc.system.map((s) => ({ id: s.id, label: s.label })),
        /** The fixed stages a stage may hand on to. */
        terminalStages: TERMINAL_STAGES,
        stageIdPattern: STAGE_ID_RE.source,
        /** What is wrong with the stored definition (agents without a definition included, when the caller can tell). */
        problems: workflowProblems(cfg.workflow, ctx.agentExists ? { agentExists: ctx.agentExists } : {}),
        /** The agent whose stages run test rounds without saying so (a stage's `testRounds` says otherwise). */
        testAgent: DEFAULT_TEST_AGENT,
        /** Work items in a stage the stored workflow does not have, by that stage: each waits to be moved to a stage that exists. */
        stranded: (() => {
          try {
            return strandedItems(lc, ctx.featureStages?.() ?? []);
          } catch {
            return [];
          }
        })(),
        /** The work items in each stage, by stage: what removing or renaming a stage would leave in a stage the workflow does not have. */
        stageItems: (() => {
          const by: Record<string, string[]> = {};
          try {
            for (const f of ctx.featureStages?.() ?? []) if (typeof f.stage === "string") (by[f.stage] ??= []).push(f.key);
          } catch {
            return {};
          }
          for (const keys of Object.values(by)) keys.sort();
          return by;
        })(),
        /** The stage → target map in effect (what the stages say themselves when `tracker.statusMap` is not set). */
        effectiveStatusMap: statusMapOf(cfg),
        statusMapIsDefault: cfg.tracker.statusMap === undefined,
        /** Stages a status can be mapped for: those of the workflow and the ends of the lifecycle. */
        mappableStages: [...lc.stages.map((s) => s.id), "done", "canceled"],
        /** The agents a stage can be given to (those with a definition), when the caller can list them. */
        agents: ctx.agentIds?.() ?? [],
      };
    }
    case "modules":
      return {
        installed: installedModules().map((m) => ({ id: m.id, title: m.title, description: m.description, ...(m.pack ? { pack: m.pack } : {}), ...(m.standalone ? { standalone: true } : {}) })),
        // Every pack found under packs/ when this process started, enabled or not, with what it brings and where it came from.
        packs: (() => {
          const found = listInstalled();
          return installedPacks().map((p) => {
            const here = found.find((x) => x.name === p.name);
            return { name: p.name, modules: p.modules.map((m) => m.id), moduleTitles: p.modules.map((m) => m.title), agents: here?.agents ?? [], description: here?.description ?? "", origin: here?.origin ?? INSTALLED_HERE };
          });
        })(),
        running: ctx.boot?.modules ?? {},
        notInstalled: notInstalledModules(ctx.root),
      };
    case "schedules": {
      // The options next to the jobs (`prs`) are the config block of a module: there only while that module is shown.
      const owner = moduleOfConfigPath("prs");
      return { pullRequests: !owner || moduleShown(cfg, ctx.boot, owner.id) };
    }
    case "harnesses":
      return { registered: ctx.harnessIds ?? [] };
    case "server":
      return { ...(ctx.serverInfo ?? {}) };
    default:
      return {};
  }
}

/** One section of the effective config. Throws on an unknown id. */
export function getSection(id: string, ctx: SettingsContext): SectionView {
  const spec = sectionSpec(id);
  if (!spec) throw new Error(`no settings section '${id}'`);
  const cfg = loadConfig({ root: ctx.root });
  const value: Record<string, unknown> = {};
  for (const k of Object.keys(spec.keys)) value[k] = clone((cfg as Record<string, any>)[k]);
  // What belongs to a module that is not shown is not part of the answer.
  const layers = { ...spec.keys };
  for (const segs of hiddenPaths(spec, cfg, ctx.boot)) {
    prune(value, segs);
    if (segs.length === 1) delete layers[segs[0]];
  }
  return {
    id: spec.id,
    title: spec.title,
    description: spec.description,
    writable: spec.writable,
    value,
    layers,
    meta: sectionMeta(id, cfg, ctx),
    restartNeeded: restartNeeded(cfg, ctx.boot),
  };
}

/** Optional text fields left empty in a form are "not set", not "set to nothing". */
function dropEmpty(o: unknown, keys: string[]): void {
  if (!isObject(o)) return;
  for (const k of keys) if (o[k] === "" || o[k] === null) delete o[k];
}

/** A section value as it is stored: empty optional fields removed. Edits `value` in place. */
function normalise(id: string, value: Record<string, any>): void {
  if (id === "environment") dropEmpty(value.identity, ["trackerUser", "codeHostLogin"]);
  if (id === "projects") {
    dropEmpty(value.codeHost, ["host", "org"]);
    if (Array.isArray(value.projects)) for (const p of value.projects) dropEmpty(p, ["repo", "path", "description", "audience", "defaultBranch", "build", "test", "lint"]);
  }
  // A workflow that names only a template is that template (as in the config file).
  if (id === "workflow" && isObject(value.workflow) && value.workflow.stages === undefined && typeof value.workflow.template === "string" && workflowTemplate(value.workflow.template)) {
    value.workflow.stages = templateStages(value.workflow.template);
  }
  if (id === "workflow" && isObject(value.workflow) && Array.isArray(value.workflow.stages)) {
    // A field left empty in the editor is "not set"; an agent set to "" is a choice ("no agent") and stays.
    for (const st of value.workflow.stages) {
      dropEmpty(st, ["next", "back", "until", "onMissing", "status", "artefact", "retries", "budgetUsd"]);
      if (isObject(st) && isObject(st.status)) {
        dropEmpty(st.status, ["status", "transition"]);
        if (!Object.keys(st.status).length) delete st.status;
      }
      if (isObject(st) && st.recoverable === false) delete st.recoverable;
    }
    // Which template the stages are is worked out here, not taken from the form: a list whose stages were edited is "custom" (another agent on a stage leaves it the template's).
    value.workflow.template = matchingTemplate(value.workflow.stages);
  }
  if (id === "workflow" && isObject(value.tracker)) {
    dropEmpty(value.tracker, ["label", "project"]);
    if (isObject(value.tracker.statusMap)) {
      for (const [stage, target] of Object.entries(value.tracker.statusMap)) {
        if (target === "" || target === null) delete value.tracker.statusMap[stage];
        else if (isObject(target)) {
          dropEmpty(target, ["status", "transition"]);
          if (!Object.keys(target).length) delete value.tracker.statusMap[stage];
        }
      }
    }
    dropEmpty(value.tracker.assigned, ["query"]);
    dropEmpty(value.tracker.pool, ["query"]);
  }
  if (id === "schedules" && isObject(value.schedules)) for (const job of Object.values(value.schedules)) dropEmpty(job, ["interval", "model"]);
  if (id === "harnesses" && isObject(value.harnesses)) {
    for (const h of Object.values(value.harnesses)) {
      if (!isObject(h)) continue;
      dropEmpty(h.tiers, ["fast", "standard", "reasoning"]);
      dropEmpty(h, ["sandbox"]);
    }
  }
  if (id === "harnesses" && isObject(value.harness) && isObject(value.harness.agents)) {
    // An agent row with nothing set means "as the definition says".
    for (const [agent, o] of Object.entries(value.harness.agents)) {
      if (!isObject(o)) continue;
      dropEmpty(o, ["harness"]);
      if (Array.isArray(o.fallbacks) && !o.fallbacks.length && o.harness === undefined) delete value.harness.agents[agent];
    }
  }
}

/** Whether a bind address is reachable from this machine only. */
function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || isLoopbackAddress(h);
}

/**
 * Checks the schema cannot make: they need the section, the machine or the
 * build. `stored` is the config before the write: a key that means nothing
 * (a stage that does not exist) cannot be added, but one that is already in
 * the file does not block an unrelated save — it is reported until removed.
 */
function sectionChecks(id: string, value: Record<string, any>, ctx: SettingsContext, stored?: SwarmConfig): { errors: FieldError[]; warnings: string[] } {
  const errors: FieldError[] = [];
  const warnings: string[] = [];
  /** Keys of `map` that are not in `known`: an error when new, a warning when already stored. */
  const unknownKeys = (map: unknown, known: readonly string[], at: string, storedMap: unknown, what: string): void => {
    if (!isObject(map)) return;
    for (const k of Object.keys(map)) {
      if (known.includes(k)) continue;
      if (isObject(storedMap) && hasOwn(storedMap, k)) warnings.push(`${at}.${k}: ${what} — it has no effect; remove it`);
      else errors.push({ path: `${at}.${k}`, message: `${what} (known: ${known.join(", ")})` });
    }
  };
  if (id === "environment" && isObject(value.app) && typeof value.app.name === "string" && !value.app.name.trim()) errors.push({ path: "app.name", message: "give the product a name" });
  if (id === "harnesses" && isObject(value.harness) && typeof value.harness.default === "string" && ctx.harnessIds && !ctx.harnessIds.includes(value.harness.default)) {
    errors.push({ path: "harness.default", message: `'${value.harness.default}' is not a harness of this build (${ctx.harnessIds.join(", ") || "none"})` });
  }
  if (id === "harnesses" && isObject(value.harness) && ctx.harnessIds) {
    const known = ctx.harnessIds;
    const unknown = (h: unknown, at: string): void => {
      if (typeof h === "string" && !known.includes(h)) errors.push({ path: at, message: `'${h}' is not a harness of this build (${known.join(", ") || "none"})` });
    };
    if (Array.isArray(value.harness.fallbacks)) value.harness.fallbacks.forEach((h: unknown, i: number) => unknown(h, `harness.fallbacks.${i}`));
    if (isObject(value.harness.agents)) {
      for (const [agent, o] of Object.entries(value.harness.agents)) {
        if (!isObject(o)) continue;
        unknown(o.harness, `harness.agents.${agent}.harness`);
        if (Array.isArray(o.fallbacks)) o.fallbacks.forEach((h: unknown, i: number) => unknown(h, `harness.agents.${agent}.fallbacks.${i}`));
      }
    }
  }
  if (id === "server" && isObject(value.server)) {
    const { host, port, clientPort } = value.server;
    // The control panel's dev server and the API cannot share a port: the next start would fail, with the panel unreachable to undo it.
    if (typeof port === "number" && port === (typeof clientPort === "number" ? clientPort : DEFAULT_CLIENT_PORT)) {
      if (typeof clientPort === "number") errors.push({ path: "server.clientPort", message: `the control panel cannot use the server's own port (${port}) — give it another, or leave it empty for ${DEFAULT_CLIENT_PORT}` });
      else errors.push({ path: "server.port", message: `${port} is the control panel's port (the default, as no dev client port is set) — choose another, or set a dev client port` });
    }
    if (ctx.boot?.clientPortFromEnv && ctx.boot.clientPort !== undefined && typeof clientPort === "number" && clientPort !== ctx.boot.clientPort) warnings.push(`server.clientPort: saved, but the swarm was started with the control panel's address in its environment (SWARM_CLIENT_PORT / SWARM_CLIENT_URL, port ${ctx.boot.clientPort}), which wins — the saved value is used when it is started without it`);
    if (typeof host === "string" && !host.trim()) errors.push({ path: "server.host", message: 'give the interface to bind, e.g. "127.0.0.1"' });
    else if (typeof host === "string" && !isLoopbackHost(host)) {
      warnings.push(`server.host: '${host}' is not a loopback address — from the next start the server listens on the network, where other machines can reach it (every request still needs the token; add the name it is reached under to SWARM_ALLOWED_HOSTS)`);
    }
    // A value the environment overrides is stored but not what this server binds, now or after a restart with the same environment.
    if (ctx.boot?.hostFromEnv && typeof host === "string" && host !== ctx.boot.host) warnings.push(`server.host: saved, but this server was started with HOST=${ctx.boot.host} in its environment, which wins — the saved value is used once it is started without HOST`);
    if (ctx.boot?.portFromEnv && typeof port === "number" && port !== ctx.boot.port) warnings.push(`server.port: saved, but this server was started with PORT=${ctx.boot.port} in its environment, which wins — the saved value is used once it is started without PORT`);
  }
  if (id === "projects" && Array.isArray(value.projects)) {
    value.projects.forEach((p: any, i: number) => {
      if (!isObject(p) || typeof p.path !== "string" || !p.path) return;
      try {
        const resolved = expandPath(p.path, { root: ctx.root, env: ctx.env });
        if (!fs.existsSync(resolved)) warnings.push(`projects[${i}].path: there is no folder at ${p.path} on this machine`);
      } catch (err) {
        errors.push({ path: `projects[${i}].path`, message: (err as Error).message });
      }
    });
  }
  if (id === "workflow") {
    // The definition as a whole: ids, references, reachability, the way to done — and, here, that every agent has a definition.
    if (hasOwn(value, "workflow")) {
      for (const e of fieldErrors(workflowProblems(value.workflow, ctx.agentExists ? { agentExists: ctx.agentExists } : {}))) errors.push(e);
    }
    const lc = lifecycleOfConfig(isObject(value.workflow) && Array.isArray(value.workflow.stages) ? { workflow: value.workflow as SwarmConfig["workflow"] } : stored);
    const stageIds = [...lc.stages, ...lc.system].map((s) => s.id);
    if (isObject(value.tracker)) unknownKeys(value.tracker.statusMap, stageIds, "tracker.statusMap", stored?.tracker.statusMap, "not a stage of the workflow");
    else if (hasOwn(value, "workflow") && stored?.tracker.statusMap) {
      for (const k of Object.keys(stored.tracker.statusMap)) if (!stageIds.includes(k)) warnings.push(`tracker.statusMap.${k}: '${k}' is no longer a stage of the workflow — the entry has no effect; remove it`);
    }
    // Work items in a stage the definition does not have: saved all the same (they are kept and can be moved), but said.
    if (hasOwn(value, "workflow") && !errors.length) warnings.push(...strandedWarnings(lc, ctx));
    // A connector preset's address with its placeholder still in it would send every issue link to a host that does not exist.
    if (isObject(value.tracker) && hasPlaceholder(value.tracker.issueUrlTemplate)) {
      const what = `still has the template's placeholder (${PLACEHOLDER}) in it`;
      if (stored?.tracker.issueUrlTemplate === value.tracker.issueUrlTemplate) warnings.push(`tracker.issueUrlTemplate: ${what} — issue links lead nowhere until your own address is set`);
      else errors.push({ path: "tracker.issueUrlTemplate", message: `${what}: put your own site or workspace name there` });
    }
  }
  if (id === "workflow" && isObject(value.workflow) && Array.isArray(value.workflow.stages)) {
    value.workflow.stages.forEach((st: unknown, i: number) => {
      if (isObject(st) && st.kind === "agent" && st.agent === "" && st.onMissing !== "skip") warnings.push(`workflow.stages[${i}] (${String(st.id)}): has no agent and does not skip — an item that gets there waits until you give the stage an agent or move the item`);
    });
  }
  if (id === "modules" && Array.isArray(value.packs)) {
    const known = new Set(installedPacks().map((p) => p.name));
    value.packs.forEach((name: unknown, i: number) => {
      if (typeof name === "string" && !known.has(name)) warnings.push(`packs[${i}]: the pack '${name}' is not installed in this checkout — it is ignored`);
    });
  }
  return { errors, warnings };
}

export type PutResult =
  | { ok: true; status: 200; section: SectionView; warnings: string[]; restartNeeded: string[]; changed: string[]; overridesMoved: string[] }
  | { ok: false; status: 400 | 404 | 405; error: string; errors: FieldError[] };

/**
 * Write one section. `body` holds some or all of the section's keys, each with
 * its complete new value; a key that is left out is not touched. The merged
 * config is validated before anything is written: a rejected write leaves
 * both files as they were and says which field is wrong.
 *
 * A value is written to the file its key belongs in. A copy of that key in
 * the other file would hide what was just saved, so it is removed there
 * (reported as `overridesMoved`).
 */
export interface WorkflowCheck {
  ok: boolean;
  errors: FieldError[];
  warnings: string[];
  /** The definition as it would be stored: fields left empty dropped, `template` worked out from the stages. */
  workflow: { template: string; stages: unknown[] };
}

/**
 * Check a workflow definition without saving it — what Settings → Workflow
 * shows while the person edits: the same checks a save runs (ids, kinds,
 * references, agents that have a definition, reachability, the way to done),
 * and the definition as a save would store it.
 */
export function checkWorkflow(body: unknown, ctx: SettingsContext): WorkflowCheck {
  const value: Record<string, any> = { workflow: isObject(body) ? clone(body) : body };
  if (isObject(value.workflow)) normalise("workflow", value);
  const { errors, warnings } = sectionChecks("workflow", value, ctx, undefined);
  const wf = isObject(value.workflow) ? value.workflow : {};
  return { ok: errors.length === 0, errors, warnings, workflow: { template: typeof wf.template === "string" ? wf.template : "custom", stages: Array.isArray(wf.stages) ? wf.stages : [] } };
}

export function putSection(id: string, body: unknown, ctx: SettingsContext): PutResult {
  const spec = sectionSpec(id);
  if (!spec) return { ok: false, status: 404, error: `no settings section '${id}'`, errors: [] };
  if (!spec.writable) return { ok: false, status: 405, error: `the ${spec.title} section is written item by item through its own routes (/api/${id})`, errors: [] };
  if (!isObject(body)) return { ok: false, status: 400, error: "send an object with the section's keys", errors: [{ path: "", message: "expected a JSON object" }] };
  const unknown = Object.keys(body).filter((k) => !hasOwn(spec.keys, k));
  if (unknown.length) {
    return { ok: false, status: 400, error: "the request has keys that are not part of this section — nothing was saved", errors: unknown.map((k) => ({ path: k, message: `not part of the ${spec.title} section (its keys: ${Object.keys(spec.keys).join(", ")})` })) };
  }
  if (!Object.keys(body).length) return { ok: false, status: 400, error: "nothing to save", errors: [{ path: "", message: `send at least one of: ${Object.keys(spec.keys).join(", ")}` }] };
  const value = clone(body);
  normalise(id, value);
  const before = loadConfig({ root: ctx.root });
  const extra = sectionChecks(id, value, ctx, before);
  // What starts a job is a rule of `automation` since version 6: a cadence or a switch sent where it used to be would be dropped without a word.
  if (id === "schedules") {
    const whereNow = (job: string): string => (SCHEDULE_RULES[job as ScheduleJob] ? `automation.rules.${SCHEDULE_RULES[job as ScheduleJob]}` : "automation.rules");
    if (isObject(value.schedules)) {
      for (const [job, entry] of Object.entries(value.schedules)) {
        if (job === "sync") extra.errors.push({ path: "schedules.sync", message: "the shared cadence is automation.schedule now — set it under Settings → Workflow → Automations" });
        else if (isObject(entry) && entry.interval !== undefined) extra.errors.push({ path: `schedules.${job}.interval`, message: `a job's cadence is the trigger of its rule now (${whereNow(job)}) — set it under Settings → Workflow → Automations` });
      }
    }
    if (isObject(value.prs) && value.prs.autoUpdateBranch !== undefined) extra.errors.push({ path: "prs.autoUpdateBranch", message: "automatic update-branch is the rule automation.rules.pr.update-branch now — switch it under Settings → Workflow → Automations" });
  }
  if (extra.errors.length) return { ok: false, status: 400, error: "the settings are not valid — nothing was saved", errors: extra.errors };

  // The section was read without the parts of a module that is not shown (hiddenPaths): a key written back without
  // such a part keeps what the file it is written to has there, instead of dropping it.
  const hidden = hiddenPaths(spec, before, ctx.boot).filter((segs) => segs.length > 1 && hasOwn(value, segs[0]) && dig(value, segs) === undefined);
  const keepHidden = (key: string, stored: unknown): void => {
    for (const segs of hidden) {
      if (segs[0] !== key) continue;
      const mine = dig(stored, segs.slice(1));
      if (mine === undefined) continue;
      let at: any = value[key];
      for (const k of segs.slice(1, -1)) {
        if (!isObject(at)) break;
        if (!isObject(at[k])) at[k] = {};
        at = at[k];
      }
      if (isObject(at)) at[segs[segs.length - 1]] = clone(mine);
    }
  };

  const overridesMoved: string[] = [];
  let after: SwarmConfig;
  try {
    after = saveConfigLayers(
      (profile, local) => {
        const p = profile as Record<string, any>;
        const l = local as Record<string, any>;
        for (const [key, layer] of Object.entries(spec.keys)) {
          if (!hasOwn(value, key)) continue;
          if (layer === "split") {
            // Projects: the checkout path is this machine's, everything else is shared.
            const projects = Array.isArray(value[key]) ? (value[key] as any[]) : value[key];
            if (!Array.isArray(projects)) {
              p[key] = projects; // the schema reports the wrong type
              continue;
            }
            p[key] = projects.map((proj) => (isObject(proj) ? Object.fromEntries(Object.entries(proj).filter(([k]) => k !== "path")) : proj));
            const withPath = projects.filter((proj) => isObject(proj) && typeof proj.name === "string" && proj.path !== undefined).map((proj) => ({ name: proj.name, path: proj.path }));
            if (withPath.length) l[key] = withPath;
            else delete l[key];
            continue;
          }
          const [target, other] = layer === "profile" ? [p, l] : [l, p];
          keepHidden(key, other[key]);
          keepHidden(key, target[key]);
          target[key] = value[key];
          if (hasOwn(other, key)) {
            delete other[key];
            overridesMoved.push(key);
          }
        }
      },
      { root: ctx.root },
    );
  } catch (err) {
    if (err instanceof ConfigError) return { ok: false, status: 400, error: "the settings are not valid — nothing was saved", errors: fieldErrors(err.problems) };
    throw err;
  }
  const schemaWarnings = loadConfigDetailed({ root: ctx.root }).warnings.filter((w) => Object.keys(spec.keys).some((k) => w.startsWith(`${k}.`) || w.startsWith(`${k}[`) || w.startsWith(`${k}:`)));
  return {
    ok: true,
    status: 200,
    section: getSection(id, ctx),
    warnings: [...schemaWarnings, ...extra.warnings],
    restartNeeded: restartNeeded(after, ctx.boot),
    changed: changedPaths(before, after),
    overridesMoved,
  };
}

// ---------------------------------------------------------------------------
// What changed (paths only)
// ---------------------------------------------------------------------------

/**
 * The dotted paths at which two configs differ. Objects are walked key by
 * key; `projects` are matched by name; any other list is one leaf. No value
 * is returned, so the result is safe to log.
 */
export function changedPaths(before: unknown, after: unknown, at = ""): string[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (at === "projects" && Array.isArray(before) && Array.isArray(after)) {
    const byName = (list: any[]) => Object.fromEntries(list.filter((p) => isObject(p) && typeof p.name === "string").map((p) => [p.name, p]));
    const sameOrder = JSON.stringify(before.map((p) => p?.name)) === JSON.stringify(after.map((p) => p?.name));
    const out = changedPaths(byName(before), byName(after), at);
    return out.length || sameOrder ? out : [at];
  }
  if (isObject(before) && isObject(after)) {
    const out: string[] = [];
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) out.push(...changedPaths(before[k], after[k], at ? `${at}.${k}` : k));
    return out;
  }
  return [at];
}

// ---------------------------------------------------------------------------
// stdio connectors: what would be executed
// ---------------------------------------------------------------------------

/**
 * The command line a stdio connector starts, as it is written in the config:
 * the executable, then its arguments. `${secret:…}` and `${env:…}` stay as
 * references — they are filled in only for the process itself. Undefined for
 * a connector that is not stdio.
 */
export function stdioArgv(mcp: Partial<McpServerConfig> | undefined): string[] | undefined {
  if (!mcp || mcp.transport !== "stdio") return undefined;
  return [String(mcp.command ?? ""), ...(Array.isArray(mcp.args) ? mcp.args.map(String) : [])];
}

/**
 * Whether saving `next` in place of `prev` changes what is executed on this
 * machine: a stdio connector that is new, or whose command, arguments or
 * environment differ. Switching one on or off, or editing its capability map,
 * does not.
 */
export function stdioChanged(prev: Pick<ConnectorConfig, "mcp"> | undefined, next: Pick<ConnectorConfig, "mcp">): boolean {
  if (next.mcp?.transport !== "stdio") return false;
  if (prev?.mcp?.transport !== "stdio") return true;
  const part = (m: McpServerConfig) => JSON.stringify([m.command ?? "", m.args ?? [], Object.entries(m.env ?? {}).sort(([a], [b]) => a.localeCompare(b))]);
  return part(prev.mcp) !== part(next.mcp);
}

/** Whether `confirm` is the argv the caller was shown: the same strings in the same order. */
export function argvConfirmed(confirm: unknown, argv: string[]): boolean {
  return Array.isArray(confirm) && confirm.length === argv.length && confirm.every((a, i) => a === argv[i]);
}

export interface ConnectorUser {
  agent: string;
  /** The capabilities of the connector this agent asks for. */
  capabilities: string[];
  /** The agent's runs are given this connector's server now (it is enabled and the resolver chose it). */
  active: boolean;
}

/**
 * Per connector: the agents that depend on it — every agent in use (core and
 * enabled packs) that asks for a capability the connector maps. `appDir` is
 * the checkout with agents/ and packs/.
 */
export function connectorUsers(appDir: string, cfg: SwarmConfig): Record<string, ConnectorUser[]> {
  const out: Record<string, ConnectorUser[]> = Object.fromEntries(Object.keys(cfg.connectors).map((id) => [id, []]));
  let sources;
  try {
    sources = loadSources(appDir, cfg);
  } catch {
    return out;
  }
  for (const def of sources.agents) {
    const wanted = allCapabilities(effectiveCapabilities(def, sources.packs));
    if (!wanted.length) continue;
    const asks = (cap: string): boolean => wanted.some((w) => (w.endsWith(".*") ? cap.startsWith(w.slice(0, -1)) : w === cap));
    const chosen = new Set(resolveCapabilities(cfg.connectors, wanted).servers);
    for (const [id, c] of Object.entries(cfg.connectors)) {
      const capabilities = Object.keys(c.capabilities).filter(asks);
      if (capabilities.length) out[id].push({ agent: def.id, capabilities, active: chosen.has(id) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Profile export / import
// ---------------------------------------------------------------------------

export const PROFILE_KIND = "swarm-profile";
/** Config keys that belong to one machine or one person and never travel with a profile. */
export const LOCAL_ONLY_KEYS = ["secrets", "identity", "server", "slack"] as const;

export interface ProfileExport {
  kind: typeof PROFILE_KIND;
  /** Config version of `profile`. */
  version: number;
  exportedAt: string;
  /** The committable profile: what differs from the built-in defaults, without anything of one machine. */
  profile: ConfigLayer;
  /** Names of the secrets its connectors refer to: set them on the importing machine. */
  secretsNeeded: string[];
  /** Environment variables its connectors refer to. */
  envNeeded: string[];
  /** What was left out, and why. */
  notes: string[];
  /**
   * The config paths of what was left out because it names a path of the
   * exporting machine, as segments (`["connectors", "local-db"]`,
   * `["projects", "api", "test"]` — a project by its name). An import keeps
   * the importing install's own value at each.
   */
  omitted: string[][];
}

/** `value` without what equals the default; undefined when nothing is left. Lists and scalars are kept or dropped whole. */
function diffFromDefault(value: unknown, def: unknown): unknown {
  if (isObject(value) && isObject(def)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const d = diffFromDefault(v, def[k]);
      if (d !== undefined) out[k] = d;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return JSON.stringify(value) === JSON.stringify(def) ? undefined : clone(value);
}

/** What may stand before a path inside a longer string: the start, white space, `=`, a quote, `:` (a PATH list), a shell or list separator. */
const PATH_BOUNDARY = String.raw`(?:^|[\s='"\x60(:,;|&<>\[{])`;
/**
 * A path of one machine anywhere in a string: POSIX-absolute (`/opt/x`, but
 * not the `//` of a URL), under a home directory (`~/x`), a Windows drive
 * (`C:\x`, `C:/x`) or a UNC share (`\\host\x`).
 */
const MACHINE_PATH_RE = new RegExp(`${PATH_BOUNDARY}(?:\\/(?!\\/)[^\\s/]|~(?:[\\\\/]|$)|[A-Za-z]:(?:\\\\|\\/(?!\\/))|\\\\\\\\[^\\\\])`);

/**
 * Whether a string names a place on one machine — as the whole value
 * (`/opt/tool`), after an option (`--config=/opt/x`), or in the middle of a
 * command or a sentence (`cd /home/me/proj && make`, `see /srv/docs`). A URL
 * path (`https://host/path`) and a relative path (`ui/client`) are not.
 */
export function containsMachinePath(v: string): boolean {
  return isMachinePath(v) || MACHINE_PATH_RE.test(v);
}

/** `v` with the home directory — wherever a path may start in it — and a leading `~` written as `${env:HOME}`. */
function rehomer(home: string): (v: string) => string {
  const dir = home.replace(/[\\/]+$/, "");
  const homeRe = dir ? new RegExp(`(${PATH_BOUNDARY})${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[\\\\/]|$|[\\s'"\x60:,;|&<>)\\]}])`, "g") : undefined;
  const tildeRe = new RegExp(`(${PATH_BOUNDARY})~(?=[\\\\/]|$)`, "g");
  return (v) => (homeRe ? v.replace(homeRe, "$1${env:HOME}") : v).replace(tildeRe, "$1${env:HOME}");
}

/** The parts of an MCP entry a home directory may be written in. */
const REHOMED_FIELDS = ["url", "headers", "args", "env"] as const;

/** The templated values of an MCP entry (URL, headers, arguments, environment) made independent of the home directory. Edits `mcp` in place. */
function rehomeMcp(mcp: Record<string, any>, rehome: (v: string) => string): void {
  const each = (v: unknown): unknown => (typeof v === "string" ? rehome(v) : v);
  if (typeof mcp.url === "string") mcp.url = rehome(mcp.url);
  if (Array.isArray(mcp.args)) mcp.args = mcp.args.map(each);
  for (const k of ["headers", "env"] as const) if (isObject(mcp[k])) mcp[k] = Object.fromEntries(Object.entries(mcp[k]).map(([name, v]) => [name, each(v)]));
}

/** JSON with object keys in order, to compare two values whatever order their keys were written in. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
}

/** Path segments that would reach an object's prototype: never followed. */
const UNSAFE_SEGMENT = new Set(["__proto__", "constructor", "prototype"]);

/**
 * The committable profile of a config: everything that differs from the
 * built-in defaults, minus what belongs to one machine or one person —
 * secrets (not even the references), identity, the server address, checkout
 * paths. A home-directory prefix in a connector's URL, headers, arguments or
 * environment becomes `${env:HOME}`. A connector that still names a path of
 * this machine anywhere in its MCP entry is left out, as is any other value
 * with such a path in it (a build command that changes into an absolute
 * directory, …); each is listed in `notes` and, by its config path, in
 * `omitted`. The result holds no secret and no absolute path.
 *
 * `omitted` is what makes a round trip lossless: an import keeps this
 * machine's own value at each of those paths instead of deleting it.
 */
export function exportProfile(cfg: SwarmConfig, opts: { home?: string; now?: Date } = {}): ProfileExport {
  const home = (opts.home ?? os.homedir()).replace(/[\\/]+$/, "");
  const notes: string[] = [];
  const omitted: string[][] = [];
  const full = clone(cfg) as Record<string, any>;
  for (const k of LOCAL_ONLY_KEYS) delete full[k];
  // What the person confirmed on this machine is this machine's: the export carries the rules, not the allowance to act outside the swarm.
  if (isObject(full.automation)) {
    delete full.automation.consent;
    for (const rule of Object.values(isObject(full.automation.rules) ? full.automation.rules : {})) if (isObject(rule)) delete rule.outward;
  }
  full.projects = (full.projects as any[]).map((p) => {
    const { path: _path, ...rest } = p;
    void _path;
    return rest;
  });

  const secretsNeeded = new Set<string>();
  const envNeeded = new Set<string>();
  const rehome = rehomer(home);
  for (const [id, c] of Object.entries(full.connectors as Record<string, ConnectorConfig>)) {
    const mcp = c.mcp;
    if (!mcp) {
      // The harness provides its server: what that server's tools are is read again on the machine that imports the profile.
      delete (full.connectors[id] as ConnectorConfig).listed;
      continue;
    }
    rehomeMcp(mcp, rehome);
    const names = (values: unknown[]): boolean => values.some((v) => typeof v === "string" && containsMachinePath(v));
    const local = [
      names([mcp.command]) ? "its command" : "",
      names(mcp.args ?? []) ? "an argument" : "",
      names(Object.values(mcp.env ?? {})) ? "an environment value" : "",
      names([mcp.url]) ? "its URL" : "",
      names(Object.values(mcp.headers ?? {})) ? "a header" : "",
    ].filter(Boolean);
    if (local.length) {
      delete full.connectors[id];
      omitted.push(["connectors", id]);
      notes.push(`connectors.${id}: left out — ${local.join(" and ")} names a path of this machine; add the connector on the machine that imports the profile`);
      continue;
    }
    for (const v of [mcp.url ?? "", ...Object.values(mcp.headers ?? {}), ...(mcp.args ?? []), ...Object.values(mcp.env ?? {})]) {
      for (const m of v.matchAll(/\$\{(secret|env):([^}]*)\}/g)) (m[1] === "secret" ? secretsNeeded : envNeeded).add(m[2]);
    }
  }

  // Any other value with a path of this machine in it (a build command given by absolute path, a note that names a
  // folder, …) does not travel either. `segs` is the config path; a project is named, not numbered.
  const holdsPath = (node: unknown): boolean => (typeof node === "string" ? containsMachinePath(node) : Array.isArray(node) ? node.some(holdsPath) : isObject(node) ? Object.entries(node).some(([k, v]) => containsMachinePath(k) || holdsPath(v)) : false);
  const leaveOut = (parent: Record<string, any>, k: string, segs: string[], shown: string): void => {
    delete parent[k];
    omitted.push(segs);
    notes.push(`${shown}: left out — names a path of this machine`);
  };
  const sweep = (node: Record<string, any>, segs: string[], shown: string): void => {
    for (const [k, v] of Object.entries(node)) {
      const here = [...segs, k];
      const label = shown ? `${shown}.${k}` : k;
      if (containsMachinePath(k)) leaveOut(node, k, here, label);
      else if (typeof v === "string") {
        if (containsMachinePath(v)) leaveOut(node, k, here, label);
      } else if (Array.isArray(v)) {
        if (!segs.length && k === "projects") {
          v.forEach((proj, i) => isObject(proj) && typeof proj.name === "string" && sweep(proj, [k, proj.name], `${k}[${i}]`));
        } else if (holdsPath(v)) leaveOut(node, k, here, label); // a list is kept or left out whole
      } else if (isObject(v)) {
        const had = Object.keys(v).length > 0;
        sweep(v, here, label);
        if (had && !Object.keys(v).length) delete node[k]; // nothing of it is left to carry
      }
    }
  };
  sweep(full, [], "");

  let profile = (diffFromDefault(full, DEFAULT_CONFIG) ?? {}) as Record<string, any>;
  // Leaving a value out can leave its surroundings incomplete (a pool without its teams). What no longer validates
  // is left out as a whole — first the block the problem is in, then its top-level key.
  for (let depth = 2; depth >= 1; depth--) {
    const blocks = new Set(
      fieldErrors(validateConfig(previewMerge(profile, {})).problems)
        .map((e) => e.path.split(/[.[]/).slice(0, depth))
        .filter((segs) => segs[0] && segs[0] !== "projects" && segs.length === depth && valueAt(full, segs) !== undefined)
        .map((segs) => JSON.stringify(segs)),
    );
    for (const key of blocks) {
      const segs = JSON.parse(key) as string[];
      const parent = valueAt(full, segs.slice(0, -1));
      if (!isObject(parent)) continue;
      delete parent[segs[segs.length - 1]];
      for (let i = omitted.length - 1; i >= 0; i--) if (segs.every((x, n) => omitted[i][n] === x)) omitted.splice(i, 1); // covered by the block
      omitted.push(segs);
      notes.push(`${segs.join(".")}: left out — it is incomplete without a value that names a path of this machine`);
    }
    if (blocks.size) profile = (diffFromDefault(full, DEFAULT_CONFIG) ?? {}) as Record<string, any>;
  }
  profile.version = CONFIG_VERSION;
  if (cfg.projects.some((p) => p.path)) notes.push("projects: checkout paths are left out — set each project's local path on the importing machine");
  if (Object.keys(cfg.secrets).length) notes.push("secrets: left out — set them again on the importing machine (Settings → Connectors)");
  if (omitted.length) notes.push("importing this file into the install it came from keeps the values that were left out; another machine has to set its own");
  envNeeded.delete("HOME");
  return {
    kind: PROFILE_KIND,
    version: CONFIG_VERSION,
    exportedAt: (opts.now ?? new Date()).toISOString(),
    profile: profile as ConfigLayer,
    secretsNeeded: [...secretsNeeded].sort(),
    envNeeded: [...envNeeded].sort(),
    notes,
    omitted,
  };
}

export interface ImportOptions {
  /** Validate and report, write nothing. */
  dryRun?: boolean;
  /** Connector id → the argv the user was shown and agreed to, for every stdio connector the import adds or changes. */
  confirmArgv?: unknown;
  /** The home directory of this machine (default: the OS user's). */
  home?: string;
}

export type ImportResult =
  | {
      ok: true;
      status: 200;
      dryRun: boolean;
      /** Config paths the import changes (or would change). */
      changed: string[];
      /** Among `changed`: what is in the config now and would be gone afterwards (a connector, a project, an optional value). */
      removed: string[];
      /** What the file left out as belonging to the exporting machine and this install has: its own value stays. */
      kept: string[];
      /** Parts of the file that were not imported, and why. */
      ignored: string[];
      warnings: string[];
      /** stdio connectors the import adds or changes: what each would execute. */
      stdio: Array<{ id: string; argv: string[]; env: string[] }>;
      /**
       * Automation rules of the file that are switched on and would act outside the swarm (post, approve, write,
       * push) without a person. The import does not switch them on: each is not in effect until it is confirmed
       * on this machine (Settings → Workflow), where what it will do is said before it is saved.
       */
      unconfirmed: Array<{ id: string; statement: string }>;
      restartNeeded: string[];
    }
  | { ok: false; status: 400 | 409; error: string; errors: FieldError[]; needsConfirmation?: true; stdio?: Array<{ id: string; argv: string[]; env: string[] }> };

/** The value at a config path given as segments; a project is found by its name. */
function valueAt(node: unknown, segs: string[]): unknown {
  let at: unknown = node;
  for (let i = 0; i < segs.length; i++) {
    if (Array.isArray(at) && i === 1 && segs[0] === "projects") at = at.find((p) => isObject(p) && p.name === segs[i]);
    else if (isObject(at) && hasOwn(at, segs[i])) at = at[segs[i]];
    else return undefined;
  }
  return at;
}

/** Put `value` at a config path, making the objects on the way. false = it has no place (a project the layer does not have). */
function placeAt(node: Record<string, any>, segs: string[], value: unknown): boolean {
  let at: any = node;
  for (let i = 0; i < segs.length - 1; i++) {
    if (Array.isArray(at)) {
      if (!(i === 1 && segs[0] === "projects")) return false;
      at = at.find((p) => isObject(p) && p.name === segs[i]);
      if (!at) return false;
    } else if (isObject(at)) {
      if (at[segs[i]] === undefined) at[segs[i]] = {};
      at = at[segs[i]];
    } else return false;
  }
  if (!isObject(at)) return false;
  at[segs[segs.length - 1]] = value;
  return true;
}

/** The paths that are in `before` and not in `after`. Projects are matched by name. */
export function removedPaths(before: unknown, after: unknown, at = ""): string[] {
  if (before === undefined || before === null) return [];
  if (after === undefined || after === null) return [at];
  if (at === "projects" && Array.isArray(before) && Array.isArray(after)) {
    const byName = (list: any[]) => Object.fromEntries(list.filter((p) => isObject(p) && typeof p.name === "string").map((p) => [p.name, p]));
    return removedPaths(byName(before), byName(after), at);
  }
  if (isObject(before) && isObject(after)) return Object.keys(before).flatMap((k) => removedPaths(before[k], after[k], at ? `${at}.${k}` : k));
  return [];
}

/**
 * Replace the committable profile with an exported one. The local file
 * (identity, checkout paths, secrets, server address) is not touched, and
 * anything of that kind in the imported file is ignored and reported. The
 * result is checked as a whole — the schema, and the checks a section write
 * makes — before it is written.
 *
 * The profile is replaced, not merged: what the file does not have is gone
 * afterwards, and the answer lists it (`removed`). Two things are not lost
 * that way. What the export left out because it names a path of its machine
 * (`omitted`) stays as this install has it (`kept`), so an export imports
 * back into its own install without loss. And what belongs to this machine
 * but sits in the profile file of an older layout (identity, secrets, the
 * server address, a checkout path) is carried over.
 *
 * A profile written by an earlier version (an export of an older build) is
 * brought to today's shape first, by the steps a profile file on disk goes
 * through: the views an installation of that age had built in are switched
 * on as modules. The answer says so in `warnings`. A profile without a
 * version is refused, like a config file without one.
 *
 * Importing a stdio connector means this machine will execute its command:
 * each one the import adds or changes — in the config as it would be, local
 * file included — must be confirmed with the exact argv (`confirmArgv`),
 * otherwise nothing is written and the answer lists them.
 */
export function importProfile(input: unknown, ctx: SettingsContext, opts: ImportOptions = {}): ImportResult {
  const fail = (error: string, errors: FieldError[] = [{ path: "", message: error }]): ImportResult => ({ ok: false, status: 400, error, errors });
  if (!isObject(input)) return fail("a profile is a JSON object");
  let imported: Record<string, any>;
  let omitted: string[][] = [];
  if (input.kind !== undefined || input.profile !== undefined) {
    if (input.kind !== PROFILE_KIND) return fail(`not a profile export (expected kind "${PROFILE_KIND}")`, [{ path: "kind", message: `expected "${PROFILE_KIND}"` }]);
    if (!isObject(input.profile)) return fail("the export has no profile", [{ path: "profile", message: "expected an object" }]);
    imported = clone(input.profile);
    if (Array.isArray(input.omitted)) {
      omitted = input.omitted.filter((segs): segs is string[] => Array.isArray(segs) && segs.length > 0 && segs.length <= 16 && segs.every((x) => typeof x === "string" && x !== "" && !UNSAFE_SEGMENT.has(x)));
    }
  } else imported = clone(input);
  // An export carries its version twice (on the export and in the profile); a bare profile only in itself.
  if (imported.version === undefined && isObject(input.profile) && input.version !== undefined) imported.version = input.version;
  const version = imported.version;
  if (version === undefined) {
    return fail(`the profile has no version; this build reads version ${CONFIG_VERSION}`, [
      { path: "version", message: `add "version": ${CONFIG_VERSION} to a profile written by hand for this build, or the version the file was written for (an older one is brought up to date on import)` },
    ]);
  }
  const older = typeof version === "number" && Number.isInteger(version) && version >= 1 && version < CONFIG_VERSION;
  if (version !== CONFIG_VERSION && !older) {
    return fail(`the profile is version ${JSON.stringify(version)}; this build reads version ${CONFIG_VERSION}`, [
      { path: "version", message: typeof version === "number" && version > CONFIG_VERSION ? "written by a newer build — update the swarm" : `expected a whole number from 1 to ${CONFIG_VERSION}` },
    ]);
  }
  // A profile of an earlier version goes through the steps a profile file on disk goes through (engine/migrations/):
  // what that version had built in and is an optional module today is switched on, as for an installation of that age.
  const migrationNotes: string[] = [];
  if (older) {
    imported = migrateProfileLayer(imported, migrationNotes);
    migrationNotes.unshift(`the profile was written as version ${version}; it is imported in the shape of version ${CONFIG_VERSION}`);
  }

  const ignored: string[] = [];
  for (const k of LOCAL_ONLY_KEYS) {
    if (imported[k] !== undefined) {
      delete imported[k];
      ignored.push(`${k}: belongs to one machine — not imported`);
    }
  }
  if (Array.isArray(imported.projects)) {
    imported.projects.forEach((p: any, i: number) => {
      if (isObject(p) && p.path !== undefined) {
        delete p.path;
        ignored.push(`projects[${i}].path: a checkout path belongs to one machine — not imported`);
      }
    });
  }
  imported.version = CONFIG_VERSION;
  // Reported below (`ignored`), and never written: an allowance to act outside the swarm is not something a file gives.
  const importedOutward = isObject(imported.automation) ? clone(imported.automation) : undefined;
  if (isObject(imported.automation)) {
    delete imported.automation.consent;
    for (const rule of Object.values(isObject(imported.automation.rules) ? imported.automation.rules : {})) if (isObject(rule)) delete rule.outward;
  }

  const warnings: string[] = [...migrationNotes];
  const noteMachinePaths = (node: unknown, at: string): void => {
    if (Array.isArray(node)) return node.forEach((item, i) => noteMachinePaths(item, `${at}[${i}]`));
    if (typeof node === "string" && containsMachinePath(node)) warnings.push(`${at}: names a path of one machine — check that it exists here`);
    if (isObject(node)) for (const [k, v] of Object.entries(node)) noteMachinePaths(v, at ? `${at}.${k}` : k);
  };
  noteMachinePaths(imported, "");

  // What a section write would refuse (a default harness this build does not have, a stage that does not exist, …) is refused here too.
  const before = loadConfig({ root: ctx.root });
  for (const spec of SETTINGS_SECTIONS) {
    const found = sectionChecks(spec.id, imported, ctx, before);
    if (found.errors.length) return { ok: false, status: 400, error: "the profile is not valid — nothing was imported", errors: found.errors };
    warnings.push(...found.warnings);
  }

  /** The profile file after the import, given the one that is there now. */
  const kept: string[] = [];
  const rehome = rehomer(opts.home ?? os.homedir());
  const build = (current: Record<string, any>, note: boolean): Record<string, any> => {
    const layer = clone(imported);
    for (const segs of omitted) {
      if ((LOCAL_ONLY_KEYS as readonly string[]).includes(segs[0])) continue;
      const mine = valueAt(current, segs);
      if (mine === undefined || valueAt(layer, segs) !== undefined) continue; // nothing here to keep, or the file has its own value
      if (placeAt(layer, segs, clone(mine)) && note) kept.push(segs.join("."));
    }
    // An export writes this machine's home directory as ${env:HOME}. Where the file's value is this install's own
    // value written that way, the install's stays: the same thing, and no command line changes under the user.
    if (isObject(layer.connectors) && isObject(current.connectors)) {
      for (const [id, theirs] of Object.entries(layer.connectors)) {
        const mine = hasOwn(current.connectors, id) ? current.connectors[id] : undefined;
        if (!isObject(theirs) || !isObject(theirs.mcp) || !isObject(mine) || !isObject(mine.mcp)) continue;
        const portable = clone(mine.mcp);
        rehomeMcp(portable, rehome);
        for (const k of REHOMED_FIELDS) if (mine.mcp[k] !== undefined && stable(portable[k]) === stable(theirs.mcp[k])) theirs.mcp[k] = clone(mine.mcp[k]);
      }
    }
    // An older layout kept these in the profile file; they are this machine's and stay where they are.
    for (const k of LOCAL_ONLY_KEYS) if (current[k] !== undefined) layer[k] = clone(current[k]);
    if (Array.isArray(current.projects) && Array.isArray(layer.projects)) {
      for (const mine of current.projects) {
        const theirs = isObject(mine) && mine.path !== undefined ? layer.projects.find((p: any) => isObject(p) && p.name === mine.name) : undefined;
        if (theirs) theirs.path = mine.path;
      }
    }
    return layer;
  };

  // The config the import would produce: defaults, the new profile file, this machine's local file.
  const layers = readConfigLayers({ root: ctx.root });
  const layer = build(layers.profile as Record<string, any>, true);
  const preview = previewMerge(layer, layers.local);
  const found = validateConfig(preview);
  if (found.problems.length) return { ok: false, status: 400, error: "the profile is not valid — nothing was imported", errors: fieldErrors(found.problems) };
  warnings.push(...found.warnings);

  // What this machine would execute afterwards that it does not execute now — judged on the merged config, so a
  // piece of a connector in the local file cannot complete an imported one unseen.
  const stdio: Array<{ id: string; argv: string[]; env: string[] }> = [];
  for (const [id, c] of Object.entries(isObject(preview.connectors) ? preview.connectors : {})) {
    if (!isObject(c) || !isObject(c.mcp)) continue;
    const prev = hasOwn(before.connectors, id) ? before.connectors[id] : undefined;
    if (stdioChanged(prev, c as ConnectorConfig)) stdio.push({ id, argv: stdioArgv(c.mcp as McpServerConfig)!, env: Object.keys(isObject(c.mcp.env) ? c.mcp.env : {}) });
  }

  // A file cannot allow anything to act outside the swarm: that is confirmed on each machine. What it brings of
  // that kind is imported as a rule that is not in effect, and said here.
  const fileRules = isObject(importedOutward) && isObject(importedOutward.rules) ? importedOutward.rules : {};
  for (const [id, rule] of Object.entries(fileRules)) {
    if (isObject(rule) && rule.outward !== undefined) ignored.push(`automation.rules.${id}.outward: an allowance to act outside the swarm is given on each machine — not imported`);
  }
  if (isObject(importedOutward) && importedOutward.consent !== undefined) ignored.push("automation.consent: what was confirmed on another machine — not imported");
  let notConfirmed: Array<{ id: string; statement: string }> = [];
  try {
    notConfirmed = ctx.appDir ? unconfirmedRules(ctx.appDir, preview as SwarmConfig, ctx.env) : [];
  } catch {
    /* the catalog cannot be read: the rules still are not in effect, and Settings → Workflow says so */
  }
  for (const u of notConfirmed) warnings.push(`automation.rules.${u.id}: NOT in effect — it would act outside the swarm without you (${u.statement}) and a file cannot allow that. Confirm it under Settings → Workflow to switch it on.`);

  const changed = changedPaths(before, preview);
  const removed = removedPaths(before, preview);
  const pending = restartNeeded(preview as SwarmConfig, ctx.boot);
  if (opts.dryRun) return { ok: true, status: 200, dryRun: true, changed, removed, kept, ignored, warnings, stdio, unconfirmed: notConfirmed, restartNeeded: pending };

  const confirm = isObject(opts.confirmArgv) ? opts.confirmArgv : {};
  const unconfirmed = stdio.filter((s) => !argvConfirmed(confirm[s.id], s.argv));
  if (unconfirmed.length) {
    return {
      ok: false,
      status: 409,
      error: "the profile has connectors that run a command on this machine — confirm each command line to import it",
      errors: unconfirmed.map((s) => ({ path: `connectors.${s.id}.mcp`, message: `would run: ${s.argv.join(" ")}` })),
      needsConfirmation: true,
      stdio: unconfirmed,
    };
  }

  let after: SwarmConfig;
  try {
    after = saveConfigLayers(
      (profile) => {
        const next = build(profile as Record<string, any>, false);
        for (const k of Object.keys(profile)) delete (profile as Record<string, any>)[k];
        Object.assign(profile, next);
      },
      { root: ctx.root },
    );
  } catch (err) {
    if (err instanceof ConfigError) return { ok: false, status: 400, error: "the profile is not valid — nothing was imported", errors: fieldErrors(err.problems) };
    throw err;
  }
  return { ok: true, status: 200, dryRun: false, changed: changedPaths(before, after), removed: removedPaths(before, after), kept, ignored, warnings, stdio, unconfirmed: notConfirmed, restartNeeded: restartNeeded(after, ctx.boot) };
}

/** The rules of `cfg` that are switched on, would act outside the swarm and are not confirmed on this machine, with what each would do. */
export function unconfirmedRules(appDir: string, cfg: SwarmConfig, env: Record<string, string | undefined> = process.env): Array<{ id: string; statement: string }> {
  const stages = lifecycleOfConfig(cfg).stages;
  const catalog = buildCatalog({ agents: loadSources(appDir, cfg).agents, stages, modules: installedModules(), moduleOn: (m) => moduleEnabled(cfg, m), isWriteCapability: (c) => CAPABILITIES[c]?.write === true });
  return unconfirmedOutward(effectiveRules(automationOf(cfg, env), catalog, stages.filter((st) => st.kind === "agent").map((st) => st.id)), catalog);
}

/** Defaults + a profile layer + a local layer, merged the way the loader merges them (objects by key, projects by name, the rest replaced). */
function previewMerge(profile: Record<string, any>, local: Record<string, any>): Record<string, any> {
  const merge = (base: any, over: any, key = ""): any => {
    if (over === undefined) return clone(base);
    if (key === "projects" && Array.isArray(base) && Array.isArray(over)) {
      const out = base.map((p) => clone(p));
      const fromBase = out.length;
      for (const p of over) {
        const i = isObject(p) ? out.findIndex((x, at) => at < fromBase && isObject(x) && x.name === p.name) : -1;
        if (i >= 0) out[i] = { ...out[i], ...clone(p) };
        else out.push(clone(p));
      }
      return out;
    }
    if (!isObject(base) || !isObject(over)) return clone(over);
    const out: Record<string, any> = {};
    for (const k of new Set([...Object.keys(base), ...Object.keys(over)])) out[k] = merge(base[k], over[k], k);
    return out;
  };
  const { version: _v, ...localRest } = local;
  void _v;
  return settleOutward(merge(merge(DEFAULT_CONFIG, profile), localRest), local);
}

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------

export interface OnboardingStep {
  id: "harness" | "tracker" | "codeHost" | "test" | "project" | "identity" | "workflow" | "statusMap" | "modules" | "slack";
  title: string;
  /** Without it the swarm cannot work an issue end to end. */
  essential: boolean;
  done: boolean;
  /** What is there, or what is missing. */
  detail: string;
  /** The Settings section where it is set. */
  section: string;
}

export interface OnboardingStatus {
  /** Every essential step is done. */
  complete: boolean;
  /** Ids of the essential steps that are not done. */
  missing: string[];
  steps: OnboardingStep[];
  /** The user closed the wizard without finishing; it can be resumed. */
  dismissed: boolean;
  /** Whether a profile file exists at all (false = running on built-in defaults). */
  configExists: boolean;
}

export interface OnboardingInput {
  /** The default harness as the server sees it. */
  harness: { id: string; registered: boolean; available: boolean; path?: string; version?: string };
  dismissed?: boolean;
  configExists?: boolean;
  /** The Slack bot's settings as they are in effect (environment and legacy file included), when the caller resolved them. */
  slack?: { complete: boolean; missing: string[] };
}

/** Enabled connectors that provide a capability under `prefix` ("tracker.", "codehost."). */
function providers(cfg: Pick<SwarmConfig, "connectors">, prefix: string): string[] {
  const out = new Set<string>();
  for (const [capability, ids] of Object.entries(connectedCapabilities(cfg.connectors))) if (capability.startsWith(prefix)) for (const id of ids) out.add(id);
  return [...out];
}

/** The optional Slack step: the bot is on and has its two tokens and its user. Never essential. */
function slackStep(cfg: SwarmConfig, input: OnboardingInput): OnboardingStep {
  const on = moduleEnabled(cfg, "slack");
  // Without the caller's reading (which knows the environment and a legacy file), what the config block itself holds.
  const fromConfig = (): { complete: boolean; missing: string[] } => {
    const b = cfg.slack ?? {};
    const has = (v: string | undefined): boolean => {
      const name = secretTemplateName(v);
      return name !== undefined && hasOwn(cfg.secrets, name);
    };
    const missing = [has(b.botToken) ? "" : "the bot token", has(b.appToken) ? "" : "the app-level token", b.user?.id || b.user?.email ? "" : "the Slack user"].filter(Boolean);
    return { complete: missing.length === 0, missing };
  };
  const state = input.slack ?? fromConfig();
  return {
    id: "slack",
    title: "Slack bot",
    essential: false,
    done: on && state.complete,
    detail: on
      ? state.complete
        ? "on, with its tokens and its user set"
        : `on, but not set up yet — missing: ${state.missing.join("; ")}`
      : state.complete
        ? "its settings are there, but the module is off"
        : "off — skip this unless you want the swarm in a Slack DM",
    section: "slack",
  };
}

/**
 * What a working swarm needs and whether it is there: a harness that is
 * installed, a tracker connector, a code-host connector, at least one
 * project, who the user is, and a status map. Two further steps are advice,
 * not requirements: connectors checked against their server's tool list, and
 * the optional modules. Pure: the harness detection is passed in.
 */
export function onboardingStatus(cfg: SwarmConfig, input: OnboardingInput): OnboardingStatus {
  const trackers = providers(cfg, "tracker.");
  const codeHosts = providers(cfg, "codehost.");
  const enabled = Object.entries(cfg.connectors).filter(([, c]) => c.enabled);
  const unconfirmed = enabled.filter(([, c]) => c.toolsConfirmed === false && !isHarnessProvided(c)).map(([id]) => id);
  // A connector the harness provides counts once its tools are listed and its capability map fits them.
  const held = (prefix: string): string => harnessConnectorProblems(cfg.connectors, [`${prefix}*`]).join("; ");
  const notReady = enabled.filter(([id, c]) => isHarnessProvided(c) && !connectorReadiness(id, c).ready).map(([id]) => id);
  const identity = [cfg.identity.codeHostLogin ? `code host: ${cfg.identity.codeHostLogin}` : "", cfg.identity.trackerUser ? `tracker: ${cfg.identity.trackerUser}` : ""].filter(Boolean);
  const mapKeys = Object.keys(cfg.tracker.statusMap ?? {});
  const lc = lifecycleOfConfig(cfg);
  const mapped = mapKeys.filter((k) => lc.byId.has(k));
  const template = matchingTemplate(cfg.workflow.stages);
  const stray = mapKeys.filter((k) => !mapped.includes(k));
  const on = installedModules().filter((m) => moduleEnabled(cfg, m.id)).map((m) => m.id);
  const h = input.harness;
  const steps: OnboardingStep[] = [
    {
      id: "harness",
      title: "Agent harness",
      essential: true,
      done: h.registered && h.available,
      detail: !h.registered ? `'${h.id}' is not a harness of this build — choose another as the default` : h.available ? `${h.id}${h.version ? ` ${h.version}` : ""} found${h.path ? ` at ${h.path}` : ""}` : `the ${h.id} CLI is not on PATH — install it, then check again`,
      section: "harnesses",
    },
    {
      id: "tracker",
      title: "Tracker connector",
      essential: true,
      done: trackers.length > 0,
      detail: trackers.length ? `provided by ${trackers.join(", ")}` : held("tracker.") || "no enabled connector provides a tracker capability — add one",
      section: "connectors",
    },
    {
      id: "codeHost",
      title: "Code-host connector",
      essential: true,
      done: codeHosts.length > 0,
      detail: codeHosts.length ? `provided by ${codeHosts.join(", ")}` : held("codehost.") || "no enabled connector provides a code-host capability — add one",
      section: "connectors",
    },
    {
      id: "test",
      title: "Test the connectors",
      essential: false,
      done: enabled.length > 0 && unconfirmed.length === 0 && notReady.length === 0,
      detail: !enabled.length
        ? "no connector to test yet"
        : unconfirmed.length || notReady.length
          ? [unconfirmed.length ? `not yet checked against the server's tool list: ${unconfirmed.join(", ")}` : "", notReady.length ? `provided by the harness, tools not listed or not matching the capability map: ${notReady.join(", ")}` : ""].filter(Boolean).join("; ")
          : "every enabled connector's tools are confirmed",
      section: "connectors",
    },
    {
      id: "project",
      title: "A project",
      essential: true,
      done: cfg.projects.length > 0,
      detail: cfg.projects.length ? `${cfg.projects.length} project${cfg.projects.length === 1 ? "" : "s"}: ${cfg.projects.map((p) => p.name).join(", ")}` : "no repository to work in — add one",
      section: "projects",
    },
    {
      id: "identity",
      title: "Who you are",
      essential: true,
      done: identity.length > 0,
      detail: identity.length ? identity.join("; ") : "your login on the code host (and, if it differs from “me”, your tracker user) is not set",
      section: "environment",
    },
    {
      id: "workflow",
      title: "Lifecycle",
      essential: false,
      done: true,
      detail: `${template === "custom" ? "your own lifecycle" : `the "${template}" template`}: ${lc.stages.map((s) => s.label).join(" → ")} → Done — choose another template or edit the stages under Workflow`,
      section: "workflow",
    },
    {
      id: "statusMap",
      title: "Status map",
      essential: true,
      done: cfg.tracker.statusMap !== undefined && (mapped.length > 0 || stray.length === 0),
      detail:
        cfg.tracker.statusMap === undefined
          ? "the stages are not mapped to your tracker's statuses yet — the built-in names are a guess"
          : mapped.length
            ? `${mapped.length} stage${mapped.length === 1 ? "" : "s"} mapped`
            : stray.length
              ? `nothing is mapped: ${stray.join(", ")} ${stray.length === 1 ? "is not a stage" : "are not stages"}`
              : "no stage moves the issue (set on purpose)",
      section: "workflow",
    },
    {
      id: "modules",
      title: "Optional modules",
      essential: false,
      done: true,
      detail: on.length ? `on: ${on.join(", ")}` : "none switched on",
      section: "modules",
    },
    slackStep(cfg, input),
  ];
  const missing = steps.filter((s) => s.essential && !s.done).map((s) => s.id);
  return { complete: missing.length === 0, missing, steps, dismissed: input.dismissed === true, configExists: input.configExists !== false };
}

/** The executable `command` on PATH, or undefined. Looked up, never run. */
export function findExecutable(command: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const exts = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = path.join(dir, `${command}${ext}`);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return file;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

/** Where "the wizard was closed" is remembered: a small file in the data directory, not part of the config. */
export function onboardingStateFile(root: string = swarmRoot()): string {
  return path.join(configPaths(root).dir, "onboarding.json");
}

export function onboardingDismissed(root: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(onboardingStateFile(root), "utf8"))?.dismissed === true;
  } catch {
    return false;
  }
}

export function setOnboardingDismissed(root: string, dismissed: boolean): void {
  const file = onboardingStateFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ dismissed, at: new Date().toISOString() }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** The onboarding steps as text, for a terminal (`engine/cli.ts onboarding`, the /swarm-init command). */
export function onboardingText(status: OnboardingStatus): string {
  const lines = status.steps.map((s) => `${s.done ? "[x]" : s.essential ? "[ ]" : "[-]"} ${s.title}${s.essential ? "" : " (optional)"} — ${s.detail}  (Settings → ${sectionSpec(s.section)?.title ?? s.section})`);
  lines.push("", status.complete ? "Setup is complete." : `Still missing: ${status.missing.join(", ")}. Open the control panel — the setup wizard walks through these.`);
  return lines.join("\n");
}
