/**
 * Settings — the HTTP side of engine/settings.ts.
 *
 *   GET  /api/settings                    → the sections, and what is waiting for a restart
 *   GET  /api/settings/:section           → { value, layers, meta, restartNeeded }
 *   PUT  /api/settings/:section           ← some or all of the section's keys   → 200 | 400 { errors: [{ path, message }] }
 *   GET  /api/harnesses                   → the registered harnesses: installed?, version, tier → model
 *   POST /api/harnesses/:id/probe         → probe one harness now: on PATH?, answers --version? (starts no run)
 *   GET  /api/onboarding                  → what a working swarm still lacks
 *   POST /api/onboarding/dismiss|resume   → close the wizard / show it again
 *   GET  /api/profile/export              → the committable profile (no secrets, no identity, no machine paths)
 *   POST /api/profile/import              ← { profile, dryRun?, confirmArgv? }
 *   GET  /api/schedules                   → the background jobs: cadence, model, what overrides them, running?
 *   POST /api/schedules/:job/run          → start a job now
 *   GET  /api/audit?limit=                → the newest audit entries
 *
 * Connectors and secrets have their own routes (./connectors.ts), agent
 * definitions theirs (./agent-settings.ts); the Connectors section here is
 * read-only and adds who uses each connector.
 *
 * Like every /api route these need the server token (index.ts), and every
 * mutation — a job started by hand included — is written to the audit log
 * (./audit.ts). No route returns a secret's value. The Connectors section
 * does show each connector's `${secret:NAME}` references and which secrets
 * are set: names, which the page needs to offer the write-only fields.
 *
 * Each route wraps a function returning `{ status, body }`, so the behaviour
 * is tested without a server (tests/settings.test.ts).
 */
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";

import {
  ConfigError,
  MODEL_TIERS,
  SCHEDULE_ENV,
  SCHEDULE_RULES,
  syncScheduleOf,
  loadConfig,
  loadConfigDetailed,
  moduleEnabled,
  publicConfig,
  scheduleOf,
  type ScheduleJob,
  type SwarmConfig,
} from "../../engine/config.ts";
import {
  SETTINGS_SECTIONS,
  checkWorkflow,
  connectorUsers,
  exportProfile,
  getSection,
  importProfile,
  onboardingDismissed,
  onboardingStatus,
  putSection,
  restartNeeded,
  sectionKeys,
  sectionSpec,
  setOnboardingDismissed,
  type BootState,
  type SettingsContext,
} from "../../engine/settings.ts";
import { loadSources } from "../../engine/agents.ts";
import { installedModules, moduleOfSchedule } from "../../engine/modules.ts";
import { resolveSlackSettings } from "../../slack/settings.ts";
import { readAudit } from "./audit.ts";
import { lifecycleOf } from "./workflow-view.ts";
import { detectHarnesses, hasHarness, listHarnesses } from "./harness/index.ts";

export interface JobControl {
  /** What the job does, for the page. */
  title: string;
  /** Start it now. false = it was already running (or cannot run). */
  run?: () => boolean | Promise<boolean>;
  running?: () => boolean;
}

export interface SettingsDeps {
  /** The data directory (contains `.swarm/`). */
  root: string;
  /** The checkout: agents/, packs/, engine/. */
  appDir: string;
  env?: NodeJS.ProcessEnv;
  /** What this process was started with. */
  boot: BootState;
  /** Read-only facts for the Server section. */
  serverInfo?: () => Record<string, unknown>;
  /** Whether an agent id has a definition the harness can run. */
  agentExists?: (id: string) => boolean;
  /** The background jobs that can be started by hand, by schedule key. */
  jobs?: Partial<Record<ScheduleJob, JobControl>>;
  log?: (msg: string) => void;
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

function context(d: SettingsDeps): SettingsContext {
  return {
    root: d.root,
    appDir: d.appDir,
    env: d.env ?? process.env,
    harnessIds: listHarnesses().map((h) => h.id),
    agentExists: d.agentExists,
    agentIds: () => {
      try {
        return loadSources(d.appDir, loadConfig({ root: d.root })).agents.map((a) => a.id).sort();
      } catch {
        return [];
      }
    },
    featureStages: () => featureStages(d.root),
    boot: d.boot,
    serverInfo: d.serverInfo?.(),
  };
}

/** Every work item's key and stage, read from the records as they are on disk (a record that cannot be read is left out). */
export function featureStages(root: string): Array<{ key: string; stage: string }> {
  const dir = path.join(root, ".swarm", "features");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Array<{ key: string; stage: string }> = [];
  for (const n of names.sort()) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      if (rec && typeof rec.key === "string" && typeof rec.stage === "string") out.push({ key: rec.key, stage: rec.stage });
    } catch {
      /* being written, or not a record */
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

export function settingsIndex(d: SettingsDeps): Reply {
  const { config, warnings, exists } = loadConfigDetailed({ root: d.root });
  return {
    status: 200,
    body: {
      // A key that is the config block of a module this process does not run is not listed (engine/settings.ts hiddenPaths).
      sections: SETTINGS_SECTIONS.map((s) => ({ id: s.id, title: s.title, description: s.description, writable: s.writable, keys: sectionKeys(s, config, d.boot) })),
      restartNeeded: restartNeeded(config, d.boot),
      /** The modules the config switches on now: a section that is a module's own settings is listed only for these. */
      modulesOn: installedModules().filter((m) => moduleEnabled(config, m.id)).map((m) => m.id),
      configExists: exists,
      warnings,
    },
  };
}

export function readSection(d: SettingsDeps, id: string): Reply {
  if (!sectionSpec(id)) return { status: 404, body: { ok: false, error: `no settings section '${id}'` } };
  const view = getSection(id, context(d));
  if (id === "connectors") {
    const cfg = loadConfig({ root: d.root });
    view.meta = { ...view.meta, usedBy: connectorUsers(d.appDir, cfg), secrets: publicConfig(cfg, { root: d.root, env: d.env ?? process.env }).secrets };
  }
  return { status: 200, body: { ...view } };
}

/** Check a workflow definition as a save would, without saving: its problems, and the lifecycle it describes. */
export function workflowCheck(d: SettingsDeps, body: unknown): Reply {
  const wf = body && typeof body === "object" && !Array.isArray(body) && "workflow" in body ? (body as { workflow: unknown }).workflow : body;
  const res = checkWorkflow(wf, context(d));
  return { status: 200, body: { ...res, lifecycle: lifecycleOf({ workflow: res.workflow as SwarmConfig["workflow"] }) } };
}

export function writeSection(d: SettingsDeps, id: string, body: unknown): Reply {
  const res = putSection(id, body, context(d));
  if (!res.ok) return { status: res.status, body: { ok: false, error: res.error, errors: res.errors } };
  d.log?.(`section '${id}' saved (${res.changed.length ? res.changed.join(", ") : "no change"})`);
  const { status, ...rest } = res;
  return { status, body: rest };
}

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

/** The registered harnesses as found on this machine, with the configured default and tier → model map. Starts no run. */
export async function harnessesReport(d: SettingsDeps): Promise<Reply> {
  const cfg = loadConfig({ root: d.root });
  const detected = await detectHarnesses(d.env ?? process.env);
  return {
    status: 200,
    body: {
      default: cfg.harness.default,
      /** false = the configured default is not a harness of this build. */
      defaultRegistered: hasHarness(cfg.harness.default),
      tiers: MODEL_TIERS,
      /** Tried in this order when the chosen harness cannot run an agent or its run ends on a transient failure. */
      fallbacks: cfg.harness.fallbacks ?? [],
      /** Per agent: the harness and fallbacks set in the config (they win over the agent definition's own). */
      agents: cfg.harness.agents ?? {},
      harnesses: detected.map((h) => ({
        ...h,
        isDefault: h.id === cfg.harness.default,
        tiers: cfg.harnesses[h.id]?.tiers ?? {},
        /** USD per million tokens, per model: what the engine computes cost from when the harness does not report it. */
        prices: cfg.harnesses[h.id]?.prices ?? {},
        ...(cfg.harnesses[h.id]?.sandbox ? { sandbox: cfg.harnesses[h.id].sandbox } : {}),
      })),
    },
  };
}

/**
 * Probe one harness now: is its CLI on the PATH of this server, and does it
 * answer when asked for its version. Starts no run. `ok` is both.
 */
export async function harnessProbe(d: SettingsDeps, id: string): Promise<Reply> {
  if (!hasHarness(id)) return { status: 404, body: { ok: false, error: `no harness "${id}" in this build` } };
  const t0 = Date.now();
  const h = (await detectHarnesses(d.env ?? process.env)).find((x) => x.id === id);
  if (!h) return { status: 404, body: { ok: false, error: `no harness "${id}" in this build` } };
  const answered = h.available && !!h.version;
  return {
    status: 200,
    body: {
      id,
      ok: answered,
      checkedAt: new Date().toISOString(),
      ms: Date.now() - t0,
      checks: [
        { name: "CLI on the server's PATH", ok: h.available, detail: h.available ? (h.path ?? "") : "not found" },
        { name: "Answers when asked for its version", ok: answered, detail: answered ? String(h.version) : h.available ? (h.versionError ?? "no answer") : "not asked: the CLI was not found" },
      ],
      harness: h,
    },
  };
}

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------

export async function onboardingReport(d: SettingsDeps): Promise<Reply> {
  const { config, exists } = loadConfigDetailed({ root: d.root });
  const id = config.harness.default;
  const found = (await detectHarnesses(d.env ?? process.env)).find((h) => h.id === id);
  const status = onboardingStatus(config, {
    harness: { id, registered: !!found, available: found?.available === true, path: found?.path, version: found?.version },
    dismissed: onboardingDismissed(d.root),
    configExists: exists,
    // The optional Slack step counts what the environment and a legacy file provide too.
    slack: (({ complete, missing }) => ({ complete, missing }))(resolveSlackSettings({ root: d.root, env: d.env ?? process.env, config })),
  });
  return { status: 200, body: { ...status } };
}

export function onboardingDismiss(d: SettingsDeps, dismissed: boolean): Reply {
  setOnboardingDismissed(d.root, dismissed);
  return { status: 200, body: { ok: true, dismissed } };
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export function profileExport(d: SettingsDeps): Reply {
  return { status: 200, body: { ...exportProfile(loadConfig({ root: d.root })) } };
}

export function profileImport(d: SettingsDeps, body: unknown): Reply {
  if (!isObject(body) || body.profile === undefined) return { status: 400, body: { ok: false, error: "send { profile, dryRun?, confirmArgv? }", errors: [{ path: "profile", message: "required" }] } };
  const res = importProfile(body.profile, context(d), { dryRun: body.dryRun === true, confirmArgv: body.confirmArgv });
  if (res.ok && !res.dryRun) d.log?.(`profile imported (${res.changed.length} path(s) changed)`);
  const { status, ...rest } = res;
  return { status, body: rest };
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

const JOB_TITLES: Record<ScheduleJob, string> = {
  tick: "Lifecycle tick: discover, reconcile, dispatch",
  prSync: "Pull-request sync: status, merges, tracker write-backs",
  prConflict: "Pull-request conflicts: rebase branches that fell behind",
  trackerSync: "Tracker status sync (runs when a stage changes)",
  issueCreate: "Create the tracker issue of a local task (runs on demand)",
  poolFetch: "Team backlog: fetch one issue by its key (runs on demand)",
  myPrsSync: "My pull requests: list and refresh",
  myPrsStatus: "My pull requests: status only",
};

export function schedulesReport(d: SettingsDeps): Reply {
  const cfg: SwarmConfig = loadConfig({ root: d.root });
  const env = d.env ?? process.env;
  // A job of an optional module is listed only while this process runs that module (engine/modules.ts `schedules`):
  // one switched on in the config and waiting for a restart has no routes and no timers yet, and no row here.
  const listed = (job: string): boolean => {
    const owner = moduleOfSchedule(job);
    return !owner || d.boot.modules[owner.id] === true;
  };
  const jobs = (Object.keys(cfg.schedules) as ScheduleJob[]).filter(listed).map((job) => {
    const owner = moduleOfSchedule(job);
    // The cadence is the trigger of the job's rule (config `automation.rules`); a job without one runs on demand.
    const ruleId = SCHEDULE_RULES[job];
    const rule = ruleId ? cfg.automation.rules[ruleId] : undefined;
    const stored: { interval?: string; model?: string } = {
      ...(rule ? { interval: rule.enabled === false || rule.trigger?.kind !== "schedule" ? "0" : rule.trigger.every } : {}),
      model: (cfg.schedules[job] as { model?: string }).model,
    };
    const eff = scheduleOf(cfg, job, env);
    const names = SCHEDULE_ENV[job] ?? {};
    const control = d.jobs?.[job];
    return {
      job,
      title: control?.title ?? JOB_TITLES[job] ?? job,
      ...(owner ? { module: owner.id } : {}),
      ...(ruleId ? { rule: ruleId } : {}),
      interval: stored.interval,
      model: stored.model,
      /** Cadence in effect, ms; 0 = off; null = follows the shared sync cadence. */
      effectiveMs: Number.isNaN(eff.intervalMs) ? null : eff.intervalMs,
      effectiveModel: eff.model,
      /** Environment variables that override the stored value in this process. */
      overriddenBy: [names.interval, names.model].filter((n): n is string => !!n && env[n] !== undefined && env[n] !== ""),
      runnable: typeof control?.run === "function",
      running: control?.running?.() === true,
    };
  });
  const shared = syncScheduleOf(cfg, {});
  return { status: 200, body: { jobs, sync: { interval: cfg.automation.schedule.every, weekdaysOnly: shared.weekdaysOnly, days: cfg.automation.schedule.days } } };
}

export async function runJobNow(d: SettingsDeps, job: string): Promise<Reply> {
  const control = Object.prototype.hasOwnProperty.call(d.jobs ?? {}, job) ? d.jobs![job as ScheduleJob] : undefined;
  if (!control?.run) return { status: 404, body: { ok: false, error: `'${job}' is not a job that can be started by hand` } };
  const launched = await control.run();
  d.log?.(`job '${job}' ${launched ? "started by hand" : "not started (already running)"}`);
  return { status: 200, body: { ok: true, job, launched, alreadyRunning: !launched } };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function registerSettings(app: FastifyInstance, d: SettingsDeps): Promise<void> {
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

  app.get("/api/settings", (_req, reply) => send(reply, guarded(() => settingsIndex(d))));
  app.get<{ Params: { section: string } }>("/api/settings/:section", (req, reply) => send(reply, guarded(() => readSection(d, req.params.section))));
  app.put<{ Params: { section: string } }>("/api/settings/:section", (req, reply) => send(reply, guarded(() => writeSection(d, req.params.section, req.body))));

  // A workflow definition checked without saving it, with the lifecycle it would make (what the editor's diagram draws).
  app.post("/api/workflow/check", (req, reply) => send(reply, guarded(() => workflowCheck(d, req.body))));

  app.get("/api/harnesses", (_req, reply) => send(reply, guarded(() => harnessesReport(d))));
  app.post<{ Params: { id: string } }>("/api/harnesses/:id/probe", (req, reply) => send(reply, guarded(() => harnessProbe(d, req.params.id))));

  app.get("/api/onboarding", (_req, reply) => send(reply, guarded(() => onboardingReport(d))));
  app.post("/api/onboarding/dismiss", (_req, reply) => send(reply, guarded(() => onboardingDismiss(d, true))));
  app.post("/api/onboarding/resume", (_req, reply) => send(reply, guarded(() => onboardingDismiss(d, false))));

  app.get("/api/profile/export", (_req, reply) => send(reply, guarded(() => profileExport(d))));
  app.post("/api/profile/import", (req, reply) => send(reply, guarded(() => profileImport(d, req.body))));

  app.get("/api/schedules", (_req, reply) => send(reply, guarded(() => schedulesReport(d))));
  app.post<{ Params: { job: string } }>("/api/schedules/:job/run", (req, reply) => send(reply, guarded(() => runJobNow(d, req.params.job))));

  app.get<{ Querystring: { limit?: string } }>("/api/audit", async (req) => {
    const n = Number(req.query.limit);
    return { entries: readAudit(d.root, Number.isInteger(n) && n > 0 ? Math.min(n, 1000) : 100) };
  });
}
