/**
 * Test report contract (a stage whose work is test rounds — `verifying` in
 * the "full" template; any agent stage with `testRounds` in a lifecycle of
 * one's own).
 *
 * The stage's agent (the testing-agent in the built-in templates) tests the
 * feature's branch across four layers — unit, integration, e2e
 * (local stack or an ephemeral hosted environment) and UI (a headless browser). Every
 * round of testing is one TestIteration; every test is one TestCase, and every
 * case that ran carries at least one piece of evidence (API response, log
 * line, screenshot, command output…).
 *
 * A failing iteration sends a bug report back to the stage the definition
 * names (`back`); the fix comes forward again and then a new iteration runs.
 * After `maxIterations` failing rounds the feature is blocked for the human.
 * A passing one moves the feature to the stage's `next`.
 *
 * A round can also be run ON DEMAND for a feature whose PR is already open
 * (it is in a stage that holds it for its pull requests): the feature stays
 * there so the PR jobs keep watching it; a pass just attaches the report, a
 * fail still goes to that stage's `back`.
 *
 *   feature.testReport                     TestReport (on the feature record)
 *   .swarm/evidence/<KEY>/<n>/<file>       evidence files (screenshots, logs…)
 *
 * The verdict and the resulting stage are computed here, deterministically,
 * from the recorded cases — never taken from the agent's word. Agents mutate
 * this state ONLY through `npx tsx engine/cli.ts test-*`.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { DEFAULT_TEST_AGENT } from "./lifecycle.js";
import { SWARM_DIR, type Feature, type Stage } from "./state.js";

export const EVIDENCE_DIR = path.join(SWARM_DIR, "evidence");

/** Failing rounds before the feature is blocked for the human (config `testing.maxIterations`). */
export const DEFAULT_MAX_ITERATIONS = 3;

export const TEST_LAYERS = ["unit", "integration", "e2e", "ui"] as const;
export type TestLayer = (typeof TEST_LAYERS)[number];

export const CASE_STATUSES = ["pass", "fail", "blocked", "skipped"] as const;
/** blocked = could not run here (env, VPN, Docker…) — never counted as a pass. */
export type CaseStatus = (typeof CASE_STATUSES)[number];

export const EVIDENCE_KINDS = [
  "api_response",
  "log",
  "screenshot",
  "command_output",
  "db_query",
  "network",
  "console",
  "file",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface TestEvidence {
  kind: EvidenceKind;
  title: string;
  /** Inline text (response body, log lines, command output). Trimmed to 20 KB. */
  content?: string;
  /** File under the iteration's evidence dir, relative to .swarm/evidence/<KEY>/. */
  path?: string;
}

export interface TestCase {
  id: string;
  layer: TestLayer;
  name: string;
  /** The acceptance criterion / scenario this case proves. */
  criterion?: string;
  status: CaseStatus;
  repo?: string;
  /** The command, request or browser flow that was run. */
  command?: string;
  expected?: string;
  actual?: string;
  /** For blocked/skipped: what was missing or why it was not run. */
  reason?: string;
  /** Test counts for a suite run (e.g. gradle/vitest). */
  counts?: { passed?: number; failed?: number; skipped?: number };
  durationMs?: number;
  evidence: TestEvidence[];
  recordedAt: string;
}

/**
 * Where a round ran. `ephemeral` = a short-lived hosted environment of the
 * provider named in config `testing.ephemeralEnv` (provisioned through the
 * capability `testenv.provision`).
 */
export interface TestEnv {
  kind: "local" | "ephemeral" | "none";
  url?: string;
  /** ephemeral: name of the provider. */
  provider?: string;
  /** ephemeral: how the provider names the environment (a subdomain, a namespace, a slug). */
  instance?: string;
  /** ephemeral: the provider's id of the environment. */
  instanceId?: string;
  /** Image or build tag the environment runs. */
  webTag?: string;
  /** Per-repo commit under test. */
  commits?: Record<string, string>;
  notes?: string;
}

export type IterationResult = "running" | "pass" | "partial" | "fail" | "blocked";

export interface TestIteration {
  n: number;
  startedAt: string;
  finishedAt?: string;
  result: IterationResult;
  env?: TestEnv;
  cases: TestCase[];
  summary?: string;
  /** Required when the result is fail: what the implementer must fix. */
  bugReport?: string;
  /** Stage the feature moved to when this iteration finished. */
  nextStage?: Stage;
  /** Started from the UI on an open PR (the feature is in a stage that holds it for its pull requests): only a fail moves the feature. */
  onDemand?: boolean;
}

export interface TestReport {
  iterations: TestIteration[];
  /** Final verdict once a round passes (or partial / blocked). */
  verdict?: Exclude<IterationResult, "running">;
  /** What was covered, and the gaps (markdown). */
  coverage?: string;
  /** What the human should still check by hand (markdown). */
  manualChecks?: string;
  updatedAt?: string;
}

const MAX_INLINE = 20_000;

export function currentIteration(f: Feature): TestIteration | undefined {
  const it = f.testReport?.iterations.at(-1);
  return it && it.result === "running" ? it : undefined;
}

/** Directory evidence files for iteration n are copied into. */
export function evidenceDir(key: string, n: number): string {
  return path.join(EVIDENCE_DIR, key, String(n));
}

/** Validate a case and normalise its evidence; throws with a message the agent can act on. */
export function validateCase(c: Partial<TestCase>): asserts c is Omit<TestCase, "recordedAt"> {
  if (!c.id || typeof c.id !== "string") throw new Error("case needs an id");
  if (!c.name) throw new Error(`case ${c.id}: needs a name`);
  if (!c.layer || !TEST_LAYERS.includes(c.layer)) {
    throw new Error(`case ${c.id}: layer must be one of ${TEST_LAYERS.join("|")}`);
  }
  if (!c.status || !CASE_STATUSES.includes(c.status)) {
    throw new Error(`case ${c.id}: status must be one of ${CASE_STATUSES.join("|")}`);
  }
  const ev = c.evidence ?? [];
  for (const e of ev) {
    if (!EVIDENCE_KINDS.includes(e.kind)) {
      throw new Error(`case ${c.id}: evidence kind must be one of ${EVIDENCE_KINDS.join("|")}`);
    }
    if (!e.title) throw new Error(`case ${c.id}: every evidence item needs a title`);
    if (!e.content && !e.path) throw new Error(`case ${c.id}: evidence "${e.title}" needs content or a file path`);
  }
  if ((c.status === "pass" || c.status === "fail") && ev.length === 0) {
    throw new Error(
      `case ${c.id}: a ${c.status} needs at least one evidence item (api_response, log, screenshot, command_output…)`,
    );
  }
  if ((c.status === "blocked" || c.status === "skipped") && !c.reason) {
    throw new Error(`case ${c.id}: a ${c.status} case needs a reason`);
  }
}

/**
 * Copy evidence files into the iteration's evidence dir and trim inline
 * content. Paths in the result are relative to .swarm/evidence/<KEY>/.
 */
export async function storeEvidence(
  key: string,
  n: number,
  caseId: string,
  evidence: TestEvidence[],
): Promise<TestEvidence[]> {
  const dir = evidenceDir(key, n);
  const out: TestEvidence[] = [];
  for (const [i, e] of evidence.entries()) {
    const item: TestEvidence = { kind: e.kind, title: e.title };
    if (e.content) {
      item.content =
        e.content.length > MAX_INLINE ? `${e.content.slice(0, MAX_INLINE)}\n… (truncated)` : e.content;
    }
    if (e.path) {
      const src = path.resolve(e.path);
      try {
        await fs.access(src);
      } catch {
        throw new Error(`evidence file not found: ${e.path}`);
      }
      await fs.mkdir(dir, { recursive: true });
      const safeCase = caseId.replace(/[^A-Za-z0-9._-]/g, "_");
      const name = `${safeCase}-${i + 1}-${path.basename(src).replace(/[^A-Za-z0-9._-]/g, "_")}`;
      await fs.copyFile(src, path.join(dir, name));
      item.path = `${n}/${name}`;
    }
    out.push(item);
  }
  return out;
}

/** The verdict of a round, from its cases alone. */
export function verdictOf(cases: TestCase[]): Exclude<IterationResult, "running"> {
  if (cases.some((c) => c.status === "fail")) return "fail";
  const passed = cases.filter((c) => c.status === "pass").length;
  if (passed === 0) return "blocked";
  return cases.every((c) => c.status === "pass" || c.status === "skipped") ? "pass" : "partial";
}

/**
 * The core agent that tests: it runs the on-demand runs, and a stage it works runs test rounds without saying so.
 * Which stages run test rounds is the workflow's business (`testRounds` of a stage, engine/lifecycle.ts
 * `runsTestRounds`): a round started in such a stage is that stage's own; any other round is on demand.
 */
export const TESTING_AGENT = DEFAULT_TEST_AGENT;

/**
 * Where a finished round sends the feature. `flow` is the stage the round ran
 * in, as the workflow defines it: what it hands on to and where it sends a
 * failure back to.
 *   pass / partial → `flow.next`
 *   fail           → `flow.back` with the bug report, or blocked after maxIterations
 *   blocked        → blocked (nothing could run — the human has to unblock the env)
 * With `stayIn` (an on-demand round), everything but a fail keeps that stage.
 */
export function nextStageFor(
  result: Exclude<IterationResult, "running">,
  failedRounds: number,
  maxIterations: number,
  flow: { next: Stage; back: Stage },
  stayIn?: Stage,
): { stage: Stage; note: string } {
  if (stayIn && result !== "fail") {
    return { stage: stayIn, note: `on-demand round ${result}; report attached, stage unchanged` };
  }
  switch (result) {
    case "pass":
      return { stage: flow.next, note: "all tests passed" };
    case "partial":
      return { stage: flow.next, note: "tests passed; some layers blocked or skipped (see report)" };
    case "blocked":
      return { stage: "blocked", note: "no test could run in this environment (see report)" };
    case "fail":
      return failedRounds >= maxIterations || flow.back === "blocked"
        ? { stage: "blocked", note: `tests still failing after ${failedRounds} rounds; needs you` }
        : { stage: flow.back, note: `tests failed (round ${failedRounds} of ${maxIterations}); bug report sent back to ${flow.back}` };
  }
}

export function failedRounds(report: TestReport | undefined): number {
  return (report?.iterations ?? []).filter((it) => it.result === "fail").length;
}

// ---------------------------------------------------------------------------
// Markdown rendering (CLI `test-report`, UI download)
// ---------------------------------------------------------------------------

const STATUS_ICON: Record<CaseStatus, string> = { pass: "✅", fail: "❌", blocked: "⛔", skipped: "⏭️" };

function fence(text: string): string {
  const ticks = text.includes("```") ? "````" : "```";
  return `${ticks}\n${text}\n${ticks}`;
}

export function layerSummary(cases: TestCase[]): Record<TestLayer, Record<CaseStatus, number>> {
  const out = {} as Record<TestLayer, Record<CaseStatus, number>>;
  for (const l of TEST_LAYERS) out[l] = { pass: 0, fail: 0, blocked: 0, skipped: 0 };
  for (const c of cases) out[c.layer][c.status]++;
  return out;
}

/**
 * Render the report. `evidenceUrl` maps an evidence path to a link (the UI
 * server passes its evidence route); without it the local file path is shown.
 */
export function renderReportMarkdown(
  f: Feature,
  evidenceUrl: (p: string) => string = (p) => path.join(EVIDENCE_DIR, f.key, p),
): string {
  const r = f.testReport;
  const lines: string[] = [`# Test report — ${f.key}: ${f.title}`, ""];
  if (!r || r.iterations.length === 0) {
    lines.push("_No testing recorded yet._");
    return lines.join("\n");
  }
  const last = r.iterations.at(-1)!;
  lines.push(
    `**Verdict:** ${r.verdict ?? last.result} · **Rounds:** ${r.iterations.length} · **Failed rounds:** ${failedRounds(r)}`,
    "",
  );

  lines.push("## Latest round by layer", "", "| Layer | Pass | Fail | Blocked | Skipped |", "|---|---|---|---|---|");
  const sum = layerSummary(last.cases);
  for (const l of TEST_LAYERS) {
    const s = sum[l];
    lines.push(`| ${l} | ${s.pass} | ${s.fail} | ${s.blocked} | ${s.skipped} |`);
  }
  lines.push("");
  if (r.coverage) lines.push("## Coverage and gaps", "", r.coverage, "");
  if (r.manualChecks) lines.push("## Still to check by hand", "", r.manualChecks, "");

  lines.push("## Rounds", "");
  for (const it of r.iterations) {
    lines.push(
      `### Round ${it.n} — ${it.result}${it.nextStage ? ` → ${it.nextStage}` : ""}`,
      "",
      `Started ${it.startedAt}${it.finishedAt ? ` · finished ${it.finishedAt}` : ""}`,
    );
    if (it.env) {
      const e = it.env;
      const bits = [e.kind, e.url, e.instance && `${e.provider ?? "instance"} ${e.instance}`, e.webTag && `image ${e.webTag}`]
        .filter(Boolean)
        .join(" · ");
      lines.push(`Environment: ${bits}`);
      if (e.commits) {
        lines.push(`Commits: ${Object.entries(e.commits).map(([repo, sha]) => `${repo}@${sha.slice(0, 10)}`).join(", ")}`);
      }
    }
    lines.push("");
    if (it.summary) lines.push(it.summary, "");
    if (it.bugReport) lines.push("**Bug report sent to the implementer:**", "", it.bugReport, "");
    for (const c of it.cases) {
      lines.push(`#### ${STATUS_ICON[c.status]} [${c.layer}] ${c.name}`, "");
      if (c.criterion) lines.push(`- Criterion: ${c.criterion}`);
      if (c.repo) lines.push(`- Repo: ${c.repo}`);
      if (c.command) lines.push(`- Ran: \`${c.command.replace(/`/g, "'")}\``);
      if (c.counts) {
        lines.push(`- Counts: ${c.counts.passed ?? 0} passed, ${c.counts.failed ?? 0} failed, ${c.counts.skipped ?? 0} skipped`);
      }
      if (c.expected) lines.push(`- Expected: ${c.expected}`);
      if (c.actual) lines.push(`- Actual: ${c.actual}`);
      if (c.reason) lines.push(`- Reason: ${c.reason}`);
      lines.push("");
      for (const e of c.evidence) {
        lines.push(`**Evidence — ${e.kind}: ${e.title}**`, "");
        if (e.path) {
          lines.push(e.kind === "screenshot" ? `![${e.title}](${evidenceUrl(e.path)})` : `[${e.path}](${evidenceUrl(e.path)})`, "");
        }
        if (e.content) lines.push(fence(e.content), "");
      }
    }
  }
  return lines.join("\n");
}
