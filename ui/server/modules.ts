/**
 * Optional modules on the server.
 *
 * A module's server entry (the `server` path of its definition in
 * engine/modules.ts) exports `serverModule`: its routes, its scheduled jobs,
 * and the config values its timers are derived from. The server loads the
 * entry of every module that is enabled at boot, and of no other: a module
 * that is off has no routes (its addresses answer 404) and no jobs, and its
 * code is not even loaded. The entries are found through the module
 * definitions, never by a static import, so the core does not depend on any
 * pack being installed.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { FastifyInstance } from "fastify";

import type { SwarmConfig } from "../../engine/config.ts";
import { installedModules, installedPacks, moduleUi, type ModuleDefinition } from "../../engine/modules.ts";
import type { StepResult, StepSpec } from "./dispatch.ts";
import type { AutomationRuntime } from "./automation.ts";
import type { ReviewDeps } from "./reviews.ts";

export type { FastifyInstance };

/** What a module gets from the server: how to start runs and jobs, and where to log. */
export interface ModuleContext extends ReviewDeps {
  /** Start one agent run and wait for it to end (a module's pass runs its steps through this). */
  runStep: (spec: StepSpec) => Promise<StepResult>;
  /** Environment for the engine CLIs (carries the data directory). */
  engineEnv: NodeJS.ProcessEnv;
  spawnJob: ReviewDeps["spawnJob"];
  parseInterval: (s: string | undefined) => number;
  log: (msg: string) => void;
  /** The single-flight names of the runs going now. */
  runningJobs: () => string[];
  /** Start the lifecycle's discovery run by itself — nothing else of the tick. False when one is going already (or it may not run). */
  runDiscovery: (opts?: { label?: string; onExit?: () => void }) => boolean;
  /** Why the last attempt to start `agent` was refused (a capability no connector provides, a harness that cannot run it), when it was. */
  whyNotStarted: (agent: string) => string | undefined;
  /** The automation runtime: a module registers what of its own can be started and decided, and raises its events (./automation.ts). */
  automation: AutomationRuntime;
  /** The id of the run going under a single-flight name, when one is. */
  launchedRun: (name: string) => string | undefined;
  /** A run's log file as the events the browser is shown (redacted like every other log view). */
  parseRunLogFile: (file: string) => Array<{ kind: "system" | "text" | "tool" | "result" | "final" | "error"; text: string }>;
}

export interface ServerModule {
  /** The id of its definition. */
  id: string;
  /** Add the module's routes. Called once, at boot, only when the module is on. */
  register(app: FastifyInstance, ctx: ModuleContext): Promise<void> | void;
  /** Arm the module's timers. `rearm` = after a config change (the earlier timers were dropped). */
  startJobs?(ctx: ModuleContext, rearm: boolean): Promise<void> | void;
  /** The config values the timers are built from: a change re-arms the jobs. */
  scheduleInputs?(cfg: SwarmConfig): unknown;
}

export interface LoadedModule {
  def: ModuleDefinition;
  server: ServerModule;
}

/** Load the server entry of each given module. A module without one (it has no routes) is skipped; a broken entry is an error. */
export async function loadServerModules(repoDir: string, defs: ModuleDefinition[]): Promise<LoadedModule[]> {
  const out: LoadedModule[] = [];
  for (const def of defs) {
    if (!def.server) continue;
    const file = path.join(repoDir, def.server);
    const loaded = (await import(pathToFileURL(file).href)) as { serverModule?: ServerModule };
    const server = loaded.serverModule;
    if (!server || server.id !== def.id || typeof server.register !== "function") throw new Error(`module '${def.id}': ${def.server} does not export a serverModule with that id`);
    out.push({ def, server });
  }
  return out;
}

/** What GET /api/modules answers: every installed module and whether this process runs it. */
export function modulesReport(
  cfg: SwarmConfig,
  booted: (id: string) => boolean,
  configured: (id: string) => boolean,
  routes: (id: string) => string[] = () => [],
  /** How a module's own process is doing, when it has one and reports (the Slack bot). */
  processStatus: (id: string) => Record<string, unknown> | undefined = () => undefined,
  /** The findings of the config as it is now: the ones about a module that is not installed are passed on. */
  warnings: string[] = [],
) {
  const sentence = / is configured but its pack is not installed/;
  return {
    /** Modules the config has a switch or a settings block for that nothing installed here brings. */
    notInstalled: warnings.filter((w) => sentence.test(w)).map((w) => ({ id: w.slice(0, w.indexOf(":")).replace(/^modules\./, ""), message: w.slice(w.indexOf(":") + 2) })),
    modules: installedModules().map((m) => ({
      id: m.id,
      title: m.title,
      description: m.description,
      ...(m.pack ? { pack: m.pack } : {}),
      /** Runs in this process (decided at boot). */
      enabled: booted(m.id),
      /** What the config says now; differs from `enabled` until the server restarts. */
      configured: configured(m.id),
      ...(m.config ? { configPath: m.config.path } : {}),
      agents: m.agents ?? [],
      commands: m.commands ?? [],
      clis: m.clis ?? {},
      tabs: (m.tabs ?? []).map((t) => t.id),
      sections: (m.sections ?? []).map((s) => s.id),
      passes: m.passes ?? {},
      /** The routes it registered in this process, as "METHOD /pattern"; none while it is off. */
      routes: routes(m.id),
      /** Only a process of its own: switching it needs no restart of the server. */
      ...(m.standalone ? { standalone: true } : {}),
      ...(m.process ? { process: { entry: m.process.entry, ...(processStatus(m.id) ?? {}) } } : {}),
    })),
    packs: installedPacks().map((p) => ({ name: p.name, enabled: cfg.packs.includes(p.name), modules: p.modules.map((m) => m.id), environmentProviders: p.environmentProviders ?? [] })),
    ui: moduleUi(booted),
  };
}
