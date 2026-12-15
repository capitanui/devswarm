/**
 * One feature through every stage of the "full" lifecycle template, twice: on a tracker whose
 * statuses change by transition (a Jira-shaped config, taken from the jira
 * preset's tracker settings) and on one whose statuses are set by name (a
 * Linear-shaped config, from the linear preset's).
 *
 * The engine is driven the way the swarm drives it — its CLI, on a data dir —
 * and never touches a tracker. What the tracker-sync job would do is played by
 * a recording fake: it reads `tracker-pending`, performs each queued
 * write-back on an in-memory tracker with that tracker's rules (a workflow of
 * named transitions, or free status names), records it, and reports back with
 * `patch`. The test then checks the recorded write-backs, stage by stage.
 *
 * Checked for both: the issue is found and keyed by the config's key pattern,
 * its address comes from the issue URL template, the tracker's own status
 * categories are stored as the neutral ones, every stage has the agent the
 * workflow names, the human gates hold, and the tracker ends in its completed
 * category when the feature is done.
 *
 * Nothing here reaches a network or starts a harness. Run: npm test.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { dataDir, useDataDir } from "./data-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lifecycle-test-"));
// The engine resolves its data directory when it is imported: keep it off any real one.
useDataDir(path.join(tmp, "data"));

const { connectorFromPreset, readConnectorPreset, validateConfig, DEFAULT_CONFIG, issueKeysIn, issueUrlFor, moduleEnabled } = await import("../engine/config.ts");
const { enabledModules } = await import("../engine/modules.ts");
const { templateStages } = await import("../engine/lifecycle.ts");
type TrackerConfig = import("../engine/config.ts").TrackerConfig;
type SwarmConfig = import("../engine/config.ts").SwarmConfig;

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

// ---------------------------------------------------------------------------
// The recording fake tracker
// ---------------------------------------------------------------------------

interface FakeIssue {
  key: string;
  id: string;
  title: string;
  status: string;
  assignee?: string;
}
interface WriteBack {
  key: string;
  /** What was done on the tracker. */
  op: "transition" | "set-status" | "assign";
  /** The transition's name, the status name, or the assignee. */
  value: string;
  /** The status the issue has afterwards. */
  status: string;
}

/** A tracker's rules: its statuses with their native category, and how a status changes. */
interface TrackerRules {
  /** status name → the tracker's own name for its category. */
  categories: Record<string, string>;
  /** Transition workflow: from status → transition name → status it ends in. Absent = statuses are set by name. */
  transitions?: Record<string, Record<string, string>>;
  me: string;
}

class FakeTracker {
  readonly issues = new Map<string, FakeIssue>();
  readonly writes: WriteBack[] = [];
  readonly refused: string[] = [];
  constructor(readonly rules: TrackerRules, private readonly url: (key: string) => string) {}

  add(issue: FakeIssue): void {
    this.issues.set(issue.key, issue);
  }
  /** The issue as discovery hands it to `reconcile`: the engine's neutral shape, the tracker's own category name. */
  normalised(key: string, source: "assigned" | "team-pool") {
    const i = this.issues.get(key)!;
    return { key: i.key, id: i.id, url: this.url(i.key), title: i.title, team: "Shop", status: i.status, statusCategory: this.rules.categories[i.status], ...(i.assignee ? { assignee: i.assignee } : {}), source };
  }
  /** Perform one queued write-back. Returns the issue's new status, or throws with the tracker's refusal. */
  apply(key: string, sync: { target?: string; transition?: string; assignToMe?: boolean }): string {
    const issue = this.issues.get(key);
    if (!issue) throw new Error(`no issue ${key}`);
    if (sync.assignToMe) {
      issue.assignee = this.rules.me;
      this.writes.push({ key, op: "assign", value: this.rules.me, status: issue.status });
    }
    if (sync.transition) {
      const open = this.rules.transitions?.[issue.status] ?? {};
      if (!this.rules.transitions) throw new Error(`this tracker has no transitions (asked for "${sync.transition}")`);
      if (!Object.hasOwn(open, sync.transition)) throw new Error(`transition "${sync.transition}" is not available from "${issue.status}" (available: ${Object.keys(open).join(", ") || "none"})`);
      issue.status = open[sync.transition];
      this.writes.push({ key, op: "transition", value: sync.transition, status: issue.status });
    } else if (sync.target) {
      if (this.rules.transitions) throw new Error(`a status cannot be set by name on this tracker (asked for "${sync.target}"): it changes by transition`);
      if (!Object.hasOwn(this.rules.categories, sync.target)) throw new Error(`no status "${sync.target}"`);
      issue.status = sync.target;
      this.writes.push({ key, op: "set-status", value: sync.target, status: issue.status });
    }
    return issue.status;
  }
}

// ---------------------------------------------------------------------------
// Driving the engine
// ---------------------------------------------------------------------------

function engineOn(root: string) {
  const dir = (...p: string[]) => path.join(root, ".swarm", ...p);
  const run = (args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs"), path.join(REPO, "engine", "cli.ts"), ...args], {
      cwd: REPO, input, encoding: "utf8", env: { ...process.env, ...dataDir(root), SWARM_RUN_ID: "" },
    });
    assert.equal(r.status, 0, `engine ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim() ? JSON.parse(r.stdout) : undefined;
  };
  return {
    cli: run,
    record: (key: string) => JSON.parse(fs.readFileSync(dir("features", `${key}.json`), "utf8")),
    stage: (key: string, stage: string, by: string) => run(["set-stage", key, stage, "--by", by]),
    /** A person's move: to any stage of the workflow, whatever the stage it is in leads to. */
    force: (key: string, stage: string) => run(["set-stage", key, stage, "--by", "test", "--force"]),
    patch: (key: string, body: unknown) => run(["patch", key], JSON.stringify(body)),
    intent: (intent: unknown) => {
      run(["enqueue"], JSON.stringify(intent));
      return run(["apply-intents"]);
    },
    next: (key: string) => (run(["next"]) as any[]).find((r) => r.key === key),
  };
}
type Engine = ReturnType<typeof engineOn>;

/** What the tracker-sync job does: every pending write-back performed on the tracker, and the result written back. */
function flush(engine: Engine, tracker: FakeTracker): void {
  for (const p of engine.cli(["tracker-pending"]) as any[]) {
    try {
      const status = tracker.apply(p.key, p.trackerSync);
      engine.patch(p.key, { trackerSync: { ...p.trackerSync, status: "done", syncedAt: new Date().toISOString() }, trackerStatus: status, trackerStatusCategory: tracker.rules.categories[status] });
    } catch (e) {
      tracker.refused.push(`${p.key}: ${(e as Error).message}`);
      engine.patch(p.key, { trackerSync: { ...p.trackerSync, status: "failed", error: (e as Error).message } });
    }
  }
}

interface Shape {
  name: string;
  config: SwarmConfig;
  rules: TrackerRules;
  key: string;
  /** Per lifecycle step: the write-backs the tracker must have seen, as [op, value, status afterwards]. */
  expected: Record<string, Array<[WriteBack["op"], string, string]>>;
  /** Whether logs or metrics are connected (else the metrics stage is skipped). */
  observability: boolean;
  /** The neutral category the tracker shows per step. */
  categories: Record<string, string>;
  /**
   * Where the issue comes from. `backlog`: the team backlog module is on, the issue is found in the team's
   * backlog and claimed. `assigned`: every optional module is off, the issue is one assigned to the person.
   */
  entry: "backlog" | "assigned";
}

function drive(shape: Shape): void {
  const { name, config, key } = shape;
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  same(validateConfig(config), { problems: [], warnings: [] }, `${name}: the config is valid`);
  fs.writeFileSync(path.join(root, ".swarm", "config.json"), JSON.stringify(config));
  const engine = engineOn(root);
  const tracker = new FakeTracker(shape.rules, (k) => issueUrlFor(config, k)!);
  const firstStatus = Object.keys(shape.rules.categories)[0];
  tracker.add({ key, id: `id-${key}`, title: "Export orders as CSV", status: firstStatus });

  let seen = 0;
  /** The write-backs since the last step, and the state the engine has after the tracker answered. */
  const step = (label: string) => {
    flush(engine, tracker);
    const got = tracker.writes.slice(seen).map((w) => [w.op, w.value, w.status]);
    seen = tracker.writes.length;
    same(got, shape.expected[label] ?? [], `${name} · ${label}: the write-backs on the tracker`);
    same(tracker.refused, [], `${name} · ${label}: the tracker refused nothing`);
    const f = engine.record(key);
    ok(f.trackerSync === undefined || f.trackerSync.status === "done", `${name} · ${label}: nothing is left pending`);
    if (shape.categories[label]) same(f.trackerStatusCategory, shape.categories[label], `${name} · ${label}: the tracker's category, in the neutral vocabulary`);
    same(f.trackerStatus, tracker.issues.get(key)!.status, `${name} · ${label}: the record shows the tracker's status`);
    return f;
  };
  const agentAt = (stage: string, agent: string | null) => {
    const row = engine.next(key);
    same([row.stage, row.nextAgent], [stage, agent], `${name}: ${stage} → ${agent ?? "a person"}`);
  };

  // Key pattern and issue address.
  same(issueKeysIn(config, `please look at ${key}, thanks`), [key], `${name}: the key pattern finds the issue key`);
  ok(issueUrlFor(config, key)!.includes(key) && !issueUrlFor(config, key)!.includes("{key}"), `${name}: the issue address comes from the template`);

  let f: any;
  if (shape.entry === "backlog") {
    // candidate: found in the team's backlog (the team backlog module is on).
    same(moduleEnabled(config, "teamPool"), true, `${name}: the team backlog module is on`);
    engine.cli(["reconcile"], JSON.stringify([tracker.normalised(key, "team-pool")]));
    f = engine.record(key);
    same([f.stage, f.issueUrl, f.trackerStatus, f.trackerStatusCategory], ["candidate", issueUrlFor(config, key), firstStatus, "unstarted"], `${name}: a backlog issue is a candidate, its category mapped from the tracker's own`);
    agentAt("candidate", null);

    // discovered: claimed by the user — assigned on the tracker.
    same(engine.intent({ kind: "claim", key }).applied?.[0]?.ok ?? engine.record(key).stage === "discovered", true, `${name}: the claim is applied`);
    f = step("discovered");
    same([f.stage, tracker.issues.get(key)!.assignee], ["discovered", shape.rules.me], `${name}: claimed, and assigned on the tracker`);
  } else {
    // discovered: an issue assigned to the person, with every optional module off.
    same(enabledModules(config).map((m) => m.id), [], `${name}: every optional module is off`);
    tracker.issues.get(key)!.assignee = shape.rules.me;
    engine.cli(["reconcile"], JSON.stringify([tracker.normalised(key, "assigned")]));
    f = step("discovered");
    same([f.stage, f.issueUrl, f.trackerStatus], ["discovered", issueUrlFor(config, key), firstStatus], `${name}: an assigned issue enters the lifecycle directly`);
  }
  agentAt("discovered", "feature-analyst");

  // analyzing → awaiting_answers → analyzing → awaiting_approval.
  engine.stage(key, "analyzing", "feature-analyst");
  step("analyzing");
  agentAt("analyzing", "feature-analyst");
  engine.patch(key, { questions: [{ id: "q1", text: "CSV or spreadsheet?" }], stage: "awaiting_answers" });
  step("awaiting_answers");
  agentAt("awaiting_answers", null);
  engine.intent({ kind: "answer", key, questionId: "q1", answer: "CSV" });
  same(engine.record(key).stage, "analyzing", `${name}: an answered question sends it back to analysis`);
  step("analyzing again");
  engine.patch(key, { analysis: "Add an export endpoint.", repos: ["web"], gates: [{ id: "gate-analysis", type: "approval", stage: "implementing", status: "pending" }], stage: "awaiting_approval" });
  step("awaiting_approval");
  agentAt("awaiting_approval", null);

  // implementing → review → verifying → in_review.
  engine.intent({ kind: "approve", key, gateId: "gate-analysis" });
  f = step("implementing");
  same(f.stage, "implementing", `${name}: an approved gate starts the implementation`);
  agentAt("implementing", "feature-implementer");
  engine.patch(key, { work: [{ repo: "web", branch: `feature/${key.toLowerCase()}` }], stage: "review" });
  step("review");
  agentAt("review", "code-reviewer");
  engine.stage(key, "verifying", "code-reviewer");
  step("verifying");
  agentAt("verifying", "testing-agent");
  engine.stage(key, "in_review", "testing-agent");
  step("in_review");
  agentAt("in_review", "pr-manager");

  // testing → awaiting_test_signoff → analyzing_metrics → done.
  engine.patch(key, { work: [{ repo: "web", prUrl: "https://code.example/shop/web/pull/7", prStatus: "merged" }], stage: "testing" });
  step("testing");
  agentAt("testing", "release-tester");
  engine.patch(key, { gates: [{ id: "gate-test", type: "approval", stage: "analyzing_metrics", onReject: "implementing", status: "pending" }], stage: "awaiting_test_signoff" });
  step("awaiting_test_signoff");
  agentAt("awaiting_test_signoff", null);
  engine.intent({ kind: "approve", key, gateId: "gate-test" });
  same(engine.record(key).stage, "analyzing_metrics", `${name}: the sign-off opens the metrics stage`);
  step("analyzing_metrics");
  if (shape.observability) {
    agentAt("analyzing_metrics", "metrics-analyst");
    engine.patch(key, { metrics: { summary: "No new errors in the first hour." }, stage: "done" });
  } else {
    // Nothing that reads logs or metrics is connected: the stage is skipped, not blocked.
    const row = engine.next(key);
    same([row.stage, row.nextAgent], ["done", null], `${name}: without logs or metrics the metrics stage is skipped`);
    ok(engine.record(key).history.some((h: any) => h.from === "analyzing_metrics" && h.to === "done" && h.by === "engine" && /logs\.query/.test(h.note ?? "")), `${name}: … by the engine, with the missing capability on record`);
  }
  f = step("done");
  same([f.stage, f.trackerStatusCategory], ["done", "completed"], `${name}: done here, completed on the tracker`);
  agentAt("done", null);

  // The whole path, in order, as the record's history has it.
  same(
    f.history.map((h: any) => h.to).filter((s: string, i: number, all: string[]) => s !== all[i - 1]),
    [...(shape.entry === "backlog" ? ["candidate"] : []), "discovered", "analyzing", "awaiting_answers", "analyzing", "awaiting_approval", "implementing", "review", "verifying", "in_review", "testing", "awaiting_test_signoff", "analyzing_metrics", "done"],
    `${name}: every lifecycle stage was passed, in order`,
  );
  // A reconcile after the end changes nothing: the tracker and the board agree.
  engine.cli(["reconcile"], JSON.stringify([tracker.normalised(key, "assigned")]));
  same([engine.record(key).stage, (engine.cli(["tracker-pending"]) as any[]).length, tracker.writes.length], ["done", 0, seen], `${name}: a later reconcile queues nothing`);

  // A write-back the tracker refuses is recorded as failed, not lost and not repeated silently.
  const other = `${key.split("-")[0]}-99`;
  tracker.add({ key: other, id: `id-${other}`, title: "Second issue", status: firstStatus, assignee: shape.rules.me });
  engine.cli(["reconcile"], JSON.stringify([tracker.normalised(other, "assigned")]));
  // Started, finished, then picked up again: the workflow has no way back to "in progress" from its last status.
  for (const stage of ["analyzing", "done", "analyzing"]) {
    engine.force(other, stage);
    flush(engine, tracker);
  }
  const sync = engine.record(other).trackerSync;
  if (shape.rules.transitions) {
    same([sync.status, tracker.refused.length, /not available from/.test(sync.error)], ["failed", 1, true], `${name}: a transition the workflow does not offer from the current status fails, with the tracker's reason`);
  } else {
    same([sync.status, tracker.refused.length, tracker.issues.get(other)!.status], ["done", 0, sync.target], `${name}: a status is set by name from any status`);
  }
}

// ---------------------------------------------------------------------------
// The two shapes
// ---------------------------------------------------------------------------

const use = (id: string) => ({ ...connectorFromPreset(readConnectorPreset(id)), enabled: true });
const withTracker = (tracker: Partial<TrackerConfig>, extra: Partial<SwarmConfig>): SwarmConfig =>
  ({
    ...structuredClone(DEFAULT_CONFIG),
    // The lifecycle with every stage: what an installation from before templates runs on.
    workflow: { template: "full", stages: templateStages("full") },
    identity: { codeHostLogin: "ada", trackerUser: "ada@shop.example" },
    codeHost: { provider: "github", org: "shop" },
    projects: [{ name: "web", repo: "shop/web", defaultBranch: "main" }],
    ...extra,
    tracker: { ...structuredClone(DEFAULT_CONFIG.tracker), ...structuredClone(tracker), team: "Shop" },
  }) as SwarmConfig;

// Jira-shaped: the preset's tracker settings (only the site's address filled in), plus what a team with a test
// column adds by hand: a transition for the stage after the merge. Every mapped stage is a transition.
const jiraPreset = readConnectorPreset("jira").settings!.tracker!;
const jira: Shape = {
  name: "jira-shaped",
  key: "SHOP-12",
  observability: true,
  entry: "backlog",
  config: withTracker(
    {
      ...jiraPreset,
      issueUrlTemplate: jiraPreset.issueUrlTemplate!.replace("REPLACE-ME", "shop"),
      statusMap: { ...jiraPreset.statusMap, testing: { transition: "Ready for test", status: "In Test" } },
    },
    { connectors: { jira: use("jira"), github: use("github"), splunk: use("splunk") }, secrets: { jira: "env:JIRA_TOKEN", github: "env:GH_TOKEN", splunk: "env:SPLUNK_TOKEN" }, modules: { ...structuredClone(DEFAULT_CONFIG.modules), teamPool: { enabled: true } } },
  ),
  rules: {
    me: "ada@shop.example",
    // The tracker's three categories, by the keys it reports.
    categories: { "To Do": "new", "In Progress": "indeterminate", "In Review": "indeterminate", "In Test": "indeterminate", Done: "done" },
    // A workflow of named transitions, each open only from some statuses; a finished issue can only be reopened.
    transitions: {
      "To Do": { "In Progress": "In Progress", Done: "Done" },
      "In Progress": { "To Do": "To Do", "In Review": "In Review", Done: "Done" },
      "In Review": { "In Progress": "In Progress", "Ready for test": "In Test", Done: "Done" },
      "In Test": { "In Progress": "In Progress", Done: "Done" },
      Done: { Reopen: "To Do" },
    },
  },
  expected: {
    discovered: [["assign", "ada@shop.example", "To Do"]],
    analyzing: [["transition", "In Progress", "In Progress"]],
    in_review: [["transition", "In Review", "In Review"]],
    testing: [["transition", "Ready for test", "In Test"]],
    done: [["transition", "Done", "Done"]],
  },
  categories: { discovered: "unstarted", analyzing: "started", implementing: "started", in_review: "started", testing: "started", done: "completed" },
};
same(Object.keys(jiraPreset.statusMap!), ["analyzing", "implementing", "in_review", "done"], "the Jira preset maps the work, the review and the end by itself");

// Linear-shaped: the preset's tracker settings as they are.
const linearPreset = readConnectorPreset("linear").settings!.tracker!;
const linear: Shape = {
  name: "linear-shaped",
  key: "SHOP-34",
  observability: false,
  entry: "assigned",
  config: withTracker(
    { ...linearPreset, issueUrlTemplate: linearPreset.issueUrlTemplate!.replace("REPLACE-ME", "shop") },
    { connectors: { linear: use("linear"), github: use("github") }, secrets: { linear: "env:LINEAR_KEY", github: "env:GH_TOKEN" } },
  ),
  rules: {
    me: "ada@shop.example",
    // The tracker's state types.
    categories: { Todo: "unstarted", Backlog: "backlog", "In Progress": "started", "In Review": "started", Done: "completed", Canceled: "canceled" },
  },
  expected: {}, // filled in below from the preset's status map
  categories: { discovered: "unstarted", analyzing: "started", in_review: "started", done: "completed" },
};

// What the Linear-shaped status map asks for: a status name per mapped stage, written once when it changes.
{
  const map = linearPreset.statusMap as Record<string, string>;
  ok(Object.values(map).every((v) => typeof v === "string" && Object.hasOwn(linear.rules.categories, v)), "the Linear-shaped status map names statuses, all of them real ones");
  // Assigned already on the tracker: taking it in writes nothing back.
  let shown = "Todo";
  for (const stage of ["analyzing", "implementing", "review", "verifying", "in_review", "testing", "analyzing_metrics", "done"]) {
    const want = map[stage];
    if (!want || want === shown) continue;
    linear.expected[stage] = [["set-status", want, want]];
    shown = want;
  }
  same(shown, "Done", "the Linear-shaped map ends in the tracker's completed status");
  same(Object.keys(linear.expected).length >= 3, true, "… and moves the issue at several stages on the way");
}
// What the Jira-shaped status map asks for: transitions only.
ok(Object.values(jira.config.tracker.statusMap!).every((t) => typeof t === "object" && !!t.transition), "the Jira-shaped status map names transitions only");

drive(jira);
drive(linear);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`lifecycle: ok — ${checks} checks`);
