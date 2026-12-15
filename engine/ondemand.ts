/**
 * On-demand agent runs (RUN-<n>).
 *
 * Run an agent on demand against ANY change — a PR or branch in any repo
 * (someone else's included) or one of your swarm tasks — without putting it on
 * the board. The testing-agent first analyses the change (what it does, risk
 * areas, a test plan shaped by your instructions), then runs the exact same
 * test round as a test stage of the lifecycle, through the same `test-*` CLI commands
 * (they accept a RUN-<n> key) with the same evidence rules and verdict.
 *
 * A run NEVER moves a feature's stage, never pushes, comments or opens PRs:
 * the result is the run's own analysis + test report, for you to act on.
 *
 *   .swarm/ondemand/RUN-<n>.json     OnDemandRun
 *   .swarm/evidence/RUN-<n>/<round>/ evidence files (same layout as features)
 *
 * Same rules as engine/state.ts: plain JSON, deterministic, no network.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { STATE_VERSION, migrateOnDemandRun } from "./migrations/state.js";
import { SWARM_DIR, nowIso, type LogEntry } from "./state.js";
import type { TestLayer, TestReport } from "./testing.js";

export const ONDEMAND_DIR = path.join(SWARM_DIR, "ondemand");

export const RUN_AGENTS = ["testing", "analysis"] as const;
/** testing = analyse the change, then run the testing workflow; analysis = analysis + test plan only. */
export type RunAgent = (typeof RUN_AGENTS)[number];

export const RUN_STATUSES = ["queued", "analyzing", "testing", "done", "failed", "canceled"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunTarget {
  kind: "pr" | "branch" | "feature";
  /** "owner/repo" on the code host (pr/branch). */
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  /** Branch under test (pr: its head branch, filled in by the agent). */
  branch?: string;
  /** What the change is compared against; default the repo's default branch / the PR base. */
  baseBranch?: string;
  /** Swarm feature key (kind feature): its work[] branches are tested. */
  featureKey?: string;
  /** Exact commit(s) tested, recorded by the agent (repo → sha). */
  headShas?: Record<string, string>;
}

export interface RunOptions {
  /** Layers to run; default all four. */
  layers?: TestLayer[];
  /**
   * The ephemeral test environment (config `testing.ephemeralEnv`): "auto" may
   * provision one for the branch; "existing" uses `environmentInstance`;
   * "none" skips e2e/UI on a hosted environment.
   */
  environment?: "auto" | "existing" | "none";
  /** Name or id of an existing environment (environment: existing). */
  environmentInstance?: string;
}

/** What the change does and how it will be tested — written before testing. */
export interface RunAnalysis {
  /** Markdown: what the PR/branch changes, in plain words. */
  summary: string;
  /** Files changed, lines, repos — from the diff. */
  diffStats?: { files: number; additions: number; deletions: number };
  /** What could break, most likely first. */
  riskAreas: string[];
  /** Markdown: the test plan per layer, shaped by the instructions. */
  testPlan: string;
  /** Things the agent could not determine. */
  openQuestions?: string[];
  analyzedAt: string;
  by: string;
}

export interface OnDemandRun {
  /** Version of the record's shape (STATE_VERSION). */
  schema?: number;
  id: string; // "RUN-12"
  agent: RunAgent;
  target: RunTarget;
  /** Your guidance for the agent (what to focus on, how to reproduce, accounts, data). */
  instructions?: string;
  options?: RunOptions;
  /** Short human title, e.g. "shop-api#672" or "PROJ-80: <title>". */
  title: string;
  status: RunStatus;
  claimedAt?: string;
  claimedBy?: string;
  analysis?: RunAnalysis;
  testReport?: TestReport;
  /** Final verdict (testing runs): the last round's result. */
  verdict?: "pass" | "partial" | "fail" | "blocked";
  /** Markdown findings for the change's author when the round fails. */
  findings?: string;
  error?: string;
  logs: LogEntry[];
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export function isRunId(id: string): boolean {
  return /^RUN-\d{1,7}$/.test(id);
}

function runFile(id: string): string {
  if (!isRunId(id)) throw new Error(`invalid run id: ${id}`);
  return path.join(ONDEMAND_DIR, `${id}.json`);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

export async function listRuns(): Promise<OnDemandRun[]> {
  await fs.mkdir(ONDEMAND_DIR, { recursive: true });
  const out: OnDemandRun[] = [];
  for (const f of (await fs.readdir(ONDEMAND_DIR)).filter((x) => /^RUN-\d+\.json$/.test(x))) {
    const r = await readJson<OnDemandRun>(path.join(ONDEMAND_DIR, f));
    if (r) out.push(migrateOnDemandRun(r));
  }
  return out.sort((a, b) => Number(b.id.slice(4)) - Number(a.id.slice(4)));
}

export async function getRun(id: string): Promise<OnDemandRun | null> {
  const r = await readJson<OnDemandRun>(runFile(id));
  return r ? migrateOnDemandRun(r) : null;
}

export async function saveRun(r: OnDemandRun): Promise<void> {
  r.schema = STATE_VERSION;
  r.updatedAt = nowIso();
  const file = runFile(r.id);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(r, null, 2));
  await fs.rename(tmp, file);
}

export async function nextRunId(): Promise<string> {
  const runs = await listRuns();
  const max = runs.reduce((m, r) => Math.max(m, Number(r.id.slice(4)) || 0), 0);
  return `RUN-${max + 1}`;
}

export function logRun(r: OnDemandRun, agent: string, level: LogEntry["level"], msg: string): void {
  r.logs.push({ ts: nowIso(), agent, level, msg });
  if (r.logs.length > 300) r.logs = r.logs.slice(-300);
}
