/**
 * Optional modules.
 *
 * A module is a feature that can be switched on or off in the config
 * (`modules.<id>.enabled`). It declares, as data:
 *
 *   - id, title, description;
 *   - its config block: where it sits in the config and the schema fragment
 *     that validates it (a core module's block is part of the core schema);
 *   - the agents and commands that belong to it (rendered only while it is on),
 *     the text it adds to the prompt of another agent (fragments), and the
 *     kinds of intent that are its own (refused while it is off);
 *   - the entries of `schedules` that are its jobs (shown in Settings only
 *     while it is on);
 *   - its engine CLIs;
 *   - its server entry: a file that exports `serverModule` (routes and
 *     scheduled jobs; see ui/server/modules.ts);
 *   - its client tabs, and the sections it adds to another module's tab
 *     (the components are in the module's client entry; see
 *     ui/client/src/moduleRegistry.tsx);
 *   - what its runs are called and capped at.
 *
 * Core modules are listed here. A pack (packs/<name>/pack.ts) brings more;
 * the installed packs are listed in ONE generated file, packs/index.ts
 * (scripts/gen-pack-registry.ts), which is the only place the core imports
 * from packs/. A checkout whose packs folder is empty has an empty list there.
 *
 * A module is on when its flag is set, it is installed, and (for a pack's
 * module) its pack is listed in config `packs`. A module that is off
 * registers no routes and no jobs, renders no agents and shows no tabs.
 *
 * Node built-ins only; no value import from ./config.ts (which imports this).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { installedPackNames, registrySource } from "../scripts/gen-pack-registry.js";
import type { DecisionDeclaration, JobDeclaration } from "./automation.js";
import type { ConfigSpec, SwarmConfig } from "./config.js";

/** Where a tab sits in the navigation. */
export type TabGroup = "work" | "codeHost" | "insights" | "system";

export interface ModuleTab {
  /** Also the location hash of the tab. */
  id: string;
  label: string;
  /** One line under the page title. */
  hint: string;
  group: TabGroup;
  /** 16×16 line icon: the `d` of each SVG path. */
  icon: string[];
  /** Kinds of run target whose items are opened in this tab ("open this" from a run, a notification, another tab). */
  opens?: string[];
}

/** A view a module adds inside another module's tab. */
export interface ModuleSection {
  id: string;
  /** Id of the tab it is shown in. The tab is shown while any of its sections is on, even with its own module off. */
  tab: string;
  label: string;
  /** Heading of the tab when this is its only view. */
  title: string;
  hint?: string;
  /** Regular expression source: ids of items this section opens (cross-tab "open this" requests). */
  focus?: string;
}

/** What a module's runs are called and capped at, by agent id (merged into the launch policy tables). */
export interface ModuleRunMetadata {
  /** Run-name prefix → agent id, for runs recorded without one. */
  agentByPrefix?: Record<string, string>;
  /** Run name → agent id. */
  agentByName?: Record<string, string>;
  /** Agent id → what its run does, in Title Case. */
  actions?: Record<string, string>;
  /** Agent id → default cost cap of one run. */
  budgetsUsd?: Record<string, number>;
  /** Agent id → default effort. */
  effort?: Record<string, string>;
  /** Agent id → the capabilities a job of the module that has no definition file runs with (ui/server/job-capabilities.ts). */
  capabilities?: Record<string, string[]>;
}

export interface ModuleProcess {
  /** Path of its entry from the checkout root; run with tsx. */
  entry: string;
  /** A file (from the checkout root) it cannot run without; when absent it is skipped with `hint`. */
  requires?: string;
  /**
   * Path (from the checkout root) of a file that exports `processReadiness`:
   * whether the process has the settings it needs, and what is missing when
   * it does not (engine/module-processes.ts). Not ready, it is not started.
   */
  ready?: string;
  hint?: string;
}

/** What a module's `ready` file answers. `missing` is what to set, in words; never a value. */
export interface ProcessReadiness {
  ready: boolean;
  missing: string[];
}

export interface ModuleDefinition {
  id: string;
  title: string;
  description: string;
  /** The pack it comes from; absent for a core module. Set by the registry, not by the pack. */
  pack?: string;
  /** Its config block: dotted path in the config, and the schema fragment (absent = validated by the core schema). */
  config?: { path: string; schema?: ConfigSpec };
  /** Agent ids that exist only for this module. */
  agents?: string[];
  /** Command names that exist only for this module. */
  commands?: string[];
  /** Kinds of intent (engine/state.ts `Intent`) that exist only for this module: refused while it is off. */
  intents?: string[];
  /**
   * A directory (from the checkout root) of text for the prompts of agents the
   * module does not own: `<agent id>/<section>.md`, placed like a pack's
   * fragments (engine/agents.ts) and only while the module is on.
   */
  fragments?: string;
  /** Keys of config `schedules` that are this module's jobs: Settings lists them only while the module is on. */
  schedules?: string[];
  /** Engine CLIs, name → path from the checkout root. */
  clis?: Record<string, string>;
  /** Path (from the checkout root) of the file that exports `serverModule`. */
  server?: string;
  /** A separate process the start script runs while the module is on (scripts/start.sh asks `engine/cli.ts module-processes`). */
  process?: ModuleProcess;
  /**
   * Nothing of it runs inside the server: no routes, no jobs, no agents, no
   * tabs — only its own process. Switching it on or off therefore needs no
   * restart of the server (the start script starts and stops the process).
   */
  standalone?: boolean;
  tabs?: ModuleTab[];
  sections?: ModuleSection[];
  /** Passes `npm run tick -- <name>` can start: name → the server route that starts one. */
  passes?: Record<string, { path: string; what: string }>;
  runs?: ModuleRunMetadata;
  /** Jobs of its own that are not agents: the trigger kinds each supports and its default (engine/automation.ts). Its agents declare theirs in their frontmatter. */
  jobs?: JobDeclaration[];
  /** Points where a person decides and a policy may decide instead. */
  decisions?: DecisionDeclaration[];
}

/** A provider of ephemeral test environments a pack knows how to drive (config `testing.ephemeralEnv.provider`). */
export interface EnvironmentProvider {
  id: string;
  title: string;
  description: string;
  /** The capability its connector provides. */
  capability: string;
}

/** What a pack's pack.ts exports (next to the data in its pack.json, fragments, agents and commands). */
export interface PackDefinition {
  name: string;
  modules: ModuleDefinition[];
  environmentProviders?: EnvironmentProvider[];
  /**
   * The pack's part of a config migration (engine/config.ts). Called for a
   * config file written in an earlier version, once for each version step it
   * goes through, after the core's own step: `layer` is the file in the shape
   * of version `from + 1`, `from` the version it had. Returns the layer to go
   * on with, or nothing to leave it as it is. For what a module of the pack
   * needs written out so that an install of that version behaves as before.
   * Only an installed pack is asked; one installed after the file was
   * migrated is asked then, for every step the file went through, with the
   * file as it is by then (engine/config.ts `latePackSteps`) — so it reads
   * its own blocks only, and leaves alone what the file already has.
   * Pure: it reads and writes no file.
   */
  migrateConfig?: (layer: Record<string, any>, from: number, opts: { profile: boolean }) => Record<string, any> | void;
}

/**
 * The installed packs: packs/index.ts, a generated file. It is written after
 * `npm install` and before every typecheck, test run, build and start. A
 * checkout in which none of those has run yet does not have it: it is written
 * here then, from the directories under packs/, so that a command run
 * directly (`npx tsx engine/cli.ts …`) loads all the same. A file that is
 * there is never rewritten here, and a registry that fails to load for any
 * other reason (a pack that does not compile) still fails.
 */
async function loadInstalledPacks(): Promise<PackDefinition[]> {
  const packs = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "packs");
  const registry = path.join(packs, "index.ts");
  if (!fs.existsSync(registry)) {
    fs.mkdirSync(packs, { recursive: true });
    // Written beside the target, then renamed: a process that reads the registry never sees half a file.
    const tmp = `${registry}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, registrySource(installedPackNames(packs)));
    fs.renameSync(tmp, registry);
  }
  return (await import("../packs/index.js")).INSTALLED_PACKS;
}
const INSTALLED_PACKS: PackDefinition[] = await loadInstalledPacks();

/**
 * Modules that are part of the core. Off on a fresh install.
 *
 * The first three are views of one person's way of working — a team backlog
 * to pick from, the pull requests one has open, the reviews one is asked for.
 * The lifecycle (assigned issue → done) needs none of them.
 */
export const CORE_MODULES: ModuleDefinition[] = [
  {
    id: "teamPool",
    title: "Team backlog",
    description: "Lists your team's unassigned backlog next to the board so you can claim an issue into the lifecycle, add one by its key, and see which backlog issues already have a pull request.",
    config: { path: "tracker.pool" },
    agents: ["pool-pr-check"],
    // Claiming and dismissing a backlog issue (engine/team-pool.ts).
    intents: ["claim", "dismiss"],
    fragments: "agents/fragments/teamPool",
    schedules: ["poolFetch"],
    server: "ui/server/pool.ts",
    tabs: [
      {
        id: "pool",
        label: "Team backlog",
        hint: "Your team's backlog: issues you can claim",
        group: "work",
        icon: ["M2.5 4h11", "M2.5 8h11", "M2.5 12h7"],
      },
    ],
    runs: {
      agentByPrefix: { "pool-fetch:": "pool-fetch" },
      actions: { "pool-pr-check": "Find PRs For Backlog Issues", "pool-refresh": "Refresh From Tracker", "pool-fetch": "Add To Backlog By ID" },
      budgetsUsd: { "pool-refresh": 6 },
      effort: { "pool-pr-check": "low" },
      capabilities: { "pool-fetch": ["tracker.issue.get"] },
    },
  },
  {
    id: "myPullRequests",
    title: "My pull requests",
    description: "Lists every pull request you have open with its checks, merge state and reviews, keeps branches up to date, tells you when one is ready to merge, and lets an agent rebase, fix checks or address a review on request.",
    config: { path: "prs" },
    agents: ["my-prs-sync", "my-prs-status", "pr-doctor"],
    commands: ["swarm-prs"],
    clis: { prs: "engine/prs-cli.ts" },
    schedules: ["myPrsSync", "myPrsStatus"],
    server: "ui/server/prs.ts",
    tabs: [
      {
        id: "prs",
        label: "My pull requests",
        hint: "Your open pull requests",
        group: "codeHost",
        icon: ["M3 3.75a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0", "M3 12.25a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0", "M10 12.25a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0", "M4.5 5.25v5.5", "M11.5 10.75V7a2.5 2.5 0 0 0-2.5-2.5H7", "M8.5 3 7 4.5 8.5 6"],
        opens: ["pr"],
      },
    ],
    runs: {
      agentByPrefix: { "pr-doctor-": "pr-doctor" },
      actions: { "my-prs-sync": "Full Sync", "my-prs-status": "Status Poll" },
      budgetsUsd: { "pr-doctor": 8 },
      effort: { "my-prs-status": "low", "my-prs-sync": "low" },
    },
  },
  {
    id: "reviewRequests",
    title: "Review requests",
    description: "Lists the pull requests waiting for your review or your team's, drafts a review for you to edit, posts the one you approve, and answers questions about a pull request.",
    config: { path: "reviews" },
    agents: ["review-requests-sync", "pr-reviewer", "review-poster", "pr-explainer"],
    clis: { reviews: "engine/reviews-cli.ts" },
    server: "ui/server/reviews.ts",
    tabs: [
      {
        id: "reviews",
        label: "Review requests",
        hint: "Pull requests waiting for your review",
        group: "codeHost",
        icon: ["M1.75 8s2.25-4.25 6.25-4.25S14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z", "M6.1 8a1.9 1.9 0 1 0 3.8 0a1.9 1.9 0 1 0 -3.8 0"],
      },
    ],
    runs: {
      budgetsUsd: { "pr-reviewer": 5 },
      effort: { "review-requests-sync": "low", "review-poster": "low" },
    },
  },
  {
    id: "slack",
    title: "Slack bot",
    description: "A Socket Mode bot that sends what needs you as direct messages and takes approvals and answers from there.",
    config: { path: "slack" },
    process: { entry: "slack/index.ts", ready: "slack/ready.ts", hint: "Settings → Slack, or see slack/README.md" },
    standalone: true,
  },
];

const ID_RE = /^[a-z][A-Za-z0-9]*$/;

/** Every installed module: the core ones, then each installed pack's, in registry order. A second module with an id already taken is dropped. */
export function installedModules(): ModuleDefinition[] {
  const out: ModuleDefinition[] = [...CORE_MODULES];
  for (const pack of INSTALLED_PACKS) {
    for (const m of pack.modules) {
      if (!ID_RE.test(m.id) || out.some((o) => o.id === m.id)) continue;
      out.push({ ...m, pack: pack.name });
    }
  }
  return out;
}

export function installedPacks(): PackDefinition[] {
  return [...INSTALLED_PACKS];
}

export function findModule(id: string): ModuleDefinition | undefined {
  return installedModules().find((m) => m.id === id);
}

type ModuleFlags = Pick<SwarmConfig, "modules" | "packs">;

/** Whether a module runs under this config: flag set, installed, and its pack (if any) enabled. */
export function moduleOn(cfg: ModuleFlags, id: string): boolean {
  const flags = cfg.modules ?? {};
  if (!Object.prototype.hasOwnProperty.call(flags, id) || flags[id]?.enabled !== true) return false;
  const def = findModule(id);
  if (!def) return false;
  return def.pack ? (cfg.packs ?? []).includes(def.pack) : true;
}

export function enabledModules(cfg: ModuleFlags): ModuleDefinition[] {
  return installedModules().filter((m) => moduleOn(cfg, m.id));
}

/**
 * Agent ids and command names that belong to a module that is off: they are
 * not rendered and cannot be launched. With `cfg.modules` absent (a caller
 * that only knows the packs) nothing is held back.
 */
export function heldBack(cfg: Pick<SwarmConfig, "packs"> & Partial<Pick<SwarmConfig, "modules">>): { agents: Set<string>; commands: Set<string> } {
  const agents = new Set<string>();
  const commands = new Set<string>();
  if (!cfg.modules) return { agents, commands };
  for (const m of installedModules()) {
    if (moduleOn({ modules: cfg.modules, packs: cfg.packs }, m.id)) continue;
    for (const a of m.agents ?? []) agents.add(a);
    for (const c of m.commands ?? []) commands.add(c);
  }
  return { agents, commands };
}

/** The separate processes of the modules that are on, in registry order. */
export function moduleProcesses(cfg: ModuleFlags): Array<ModuleProcess & { id: string; title: string }> {
  return enabledModules(cfg).flatMap((m) => (m.process ? [{ id: m.id, title: m.title, ...m.process }] : []));
}

/** Whether switching a module takes effect without restarting the server (it is only a process of its own). */
export function moduleIsStandalone(id: string): boolean {
  return findModule(id)?.standalone === true;
}

/** The fragment directories (absolute) of the modules that are on, in registry order. With `cfg.modules` absent, none. */
export function moduleFragmentDirs(root: string, cfg: Pick<SwarmConfig, "packs"> & Partial<Pick<SwarmConfig, "modules">>): Array<{ module: string; dir: string }> {
  if (!cfg.modules) return [];
  const flags = { modules: cfg.modules, packs: cfg.packs };
  return installedModules().flatMap((m) => (m.fragments && moduleOn(flags, m.id) ? [{ module: m.id, dir: `${root.replace(/\/+$/, "")}/${m.fragments}` }] : []));
}

/** The module a key of config `schedules` belongs to, when it belongs to one. */
export function moduleOfSchedule(job: string): ModuleDefinition | undefined {
  return installedModules().find((m) => (m.schedules ?? []).includes(job));
}

/** The module whose config block sits at a dotted config path (`config.path`), when one does. */
export function moduleOfConfigPath(at: string): ModuleDefinition | undefined {
  return installedModules().find((m) => m.config?.path === at);
}

/** The module a kind of intent belongs to, when it belongs to one. */
export function moduleOfIntent(kind: string): ModuleDefinition | undefined {
  return installedModules().find((m) => (m.intents ?? []).includes(kind));
}

/** The module an agent belongs to, when it belongs to one. */
export function moduleOfAgent(agent: string): ModuleDefinition | undefined {
  return installedModules().find((m) => (m.agents ?? []).includes(agent));
}

export interface ModuleUi {
  tabs: Array<ModuleTab & { module: string; pack?: string; enabled: boolean }>;
  sections: Array<ModuleSection & { module: string; pack?: string }>;
}

/**
 * The tabs and sections the client shows for a set of enabled module ids: the
 * tabs of the enabled modules, the sections of the enabled modules, and the
 * tab a section is shown in even when that tab's own module is off
 * (`enabled: false` on it).
 */
export function moduleUi(enabled: (id: string) => boolean): ModuleUi {
  const all = installedModules();
  const sections = all.filter((m) => enabled(m.id)).flatMap((m) => (m.sections ?? []).map((s) => ({ ...s, module: m.id, ...(m.pack ? { pack: m.pack } : {}) })));
  const hosts = new Set(sections.map((s) => s.tab));
  const tabs = all.flatMap((m) =>
    (m.tabs ?? []).filter((t) => enabled(m.id) || hosts.has(t.id)).map((t) => ({ ...t, module: m.id, ...(m.pack ? { pack: m.pack } : {}), enabled: enabled(m.id) })),
  );
  return { tabs, sections: sections.filter((s) => tabs.some((t) => t.id === s.tab)) };
}

/** The run metadata of every installed module, merged (the module does not have to be on: old records keep their labels). */
export function moduleRunMetadata(): Required<ModuleRunMetadata> {
  const out: Required<ModuleRunMetadata> = { agentByPrefix: {}, agentByName: {}, actions: {}, budgetsUsd: {}, effort: {}, capabilities: {} };
  for (const m of installedModules()) {
    for (const k of Object.keys(out) as Array<keyof ModuleRunMetadata>) Object.assign(out[k], m.runs?.[k] ?? {});
  }
  return out;
}

/** Problems in the module declarations themselves (ids, duplicate tabs, a section without its tab). */
export function moduleProblems(): string[] {
  const problems: string[] = [];
  const seen = new Set<string>(CORE_MODULES.map((m) => m.id));
  for (const pack of INSTALLED_PACKS) {
    for (const m of pack.modules) {
      if (!ID_RE.test(m.id)) problems.push(`pack '${pack.name}': module id '${m.id}' must be letters and digits, starting with a lowercase letter`);
      else if (seen.has(m.id)) problems.push(`pack '${pack.name}': module id '${m.id}' is already taken`);
      seen.add(m.id);
    }
  }
  // A pack declares what can be decided automatically; it cannot switch any of it on. (The catalog drops the flag
  // whatever the declaration says — engine/automation.ts `buildCatalog` — and this names it for the pack's author.)
  for (const pack of INSTALLED_PACKS) {
    for (const m of pack.modules) {
      for (const d of (m.decisions ?? []) as Array<{ id: string; defaultEnabled?: unknown }>) {
        if (d.defaultEnabled !== undefined) problems.push(`pack '${pack.name}': decision '${d.id}' sets defaultEnabled — a decision point of a pack is off until the person gives it a rule`);
      }
    }
  }
  const all = installedModules();
  const tabIds = all.flatMap((m) => (m.tabs ?? []).map((t) => t.id));
  for (const id of tabIds) if (tabIds.filter((t) => t === id).length > 1) problems.push(`tab '${id}' is declared more than once`);
  // A tab in the group "work" is a view of Work, at /work/<tab id>: it cannot take the name of one of Work's own addresses.
  for (const m of all) for (const t of m.tabs ?? []) if (t.group === "work" && ["board", "repos", "item"].includes(t.id)) problems.push(`module '${m.id}': tab '${t.id}' is a view of Work and cannot be named board, repos or item`);
  for (const m of all) for (const s of m.sections ?? []) if (!tabIds.includes(s.tab)) problems.push(`module '${m.id}': section '${s.id}' is shown in tab '${s.tab}', which no installed module has`);
  return [...new Set(problems)];
}
