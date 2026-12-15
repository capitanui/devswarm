/**
 * The lifecycle as data (engine/lifecycle.ts) and the engine that runs it.
 *
 *  1. Validation — what makes a definition one the engine can run, and that
 *     each refusal says where and what: a duplicate id, an unknown agent, an
 *     unreachable stage, no way to done, a cycle nothing works, a reference
 *     to a stage that is not there.
 *  2. The built-in templates — valid, in the shape their names promise, and
 *     the stages each leaves out.
 *  3. Transitions — which moves the definition allows, for whom, and what a
 *     refused move says (pure: `checkMove`, `allowedTargets`).
 *  4. The engine CLI on a lifecycle of stages the core has never heard of:
 *     an agent hands on, sends back up to its limit, a gate opens by itself
 *     and holds, a wait ends when the pull requests are merged.
 *  5. A record in a stage the workflow no longer has — after a workflow edit
 *     — is kept, reported, never worked and never lost; a person moves it to
 *     a stage that exists.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-test-"));
// The engine resolves its data directory when it is imported: keep it off any real one.
useDataDir(path.join(tmp, "data"));

const lifecycle = await import("../engine/lifecycle.ts");
const { computeNext } = await import("../engine/workflow.ts");
const { validateConfig, DEFAULT_CONFIG, statusMapOf } = await import("../engine/config.ts");
const { lifecycleOf } = await import("../ui/server/workflow-view.ts");
const { WORKFLOW_TEMPLATES, allowedTargets, checkMove, definedStatusMap, finishableStages, matchingTemplate, pullRequestStages, recoverableStages, resolveLifecycle, stagesOfAgent, templateStages, waitingStages, workflowProblems } = lifecycle;
type StageDefinition = import("../engine/lifecycle.ts").StageDefinition;

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

/** A lifecycle of stages the core does not know: its own ids, and an agent of the installation's own. */
const OWN: StageDefinition[] = [
  { id: "triage", label: "Triage", kind: "agent", agent: "feature-analyst", next: "build" },
  { id: "questions", label: "Questions", kind: "question" },
  { id: "build", label: "Build", kind: "agent", agent: "feature-implementer", next: "sec_review", recoverable: true, status: "In Progress" },
  { id: "sec_review", label: "Security review", kind: "agent", agent: "sec-auditor", next: "sec_ok", back: "build", retries: 1 },
  { id: "sec_ok", label: "Security sign-off", kind: "gate", next: "ship", back: "build" },
  { id: "ship", label: "Ship", kind: "wait", until: "pr-merged", next: "done", status: "In Review" },
];
const CORE_AGENTS = new Set(["feature-analyst", "feature-implementer", "code-reviewer", "testing-agent", "pr-manager", "release-tester", "metrics-analyst", "sec-auditor"]);
const agentExists = (id: string): boolean => CORE_AGENTS.has(id);
const problemsOf = (stages: unknown): string[] => workflowProblems({ stages }, { agentExists });
const edit = (stages: StageDefinition[], id: string, patch: Partial<StageDefinition>): StageDefinition[] => stages.map((s) => (s.id === id ? { ...s, ...patch } : s));

// ---------------------------------------------------------------------------
// 1. Validation
// ---------------------------------------------------------------------------
{
  same(problemsOf(OWN), [], "a lifecycle of free-form stage ids, with an agent the core does not ship, is valid");

  const one = (stages: unknown, re: RegExp, what: string): void => {
    const p = problemsOf(stages);
    ok(p.length === 1 && re.test(p[0]), `${what} — got ${JSON.stringify(p)}`);
  };
  one([...OWN, OWN[2]], /^workflow\.stages\[6\] \(build\): the id 'build' is used twice \(also by stages\[2\]\) — every stage needs its own id$/, "a duplicate id is refused, naming both places");
  one(edit(OWN, "sec_review", { agent: "ghost" }), /^workflow\.stages\[3\] \(sec_review\): there is no agent 'ghost' — it needs a definition \(agents\/ghost\.md/, "an agent without a definition is refused, saying where one goes");
  one([...OWN, { id: "island", label: "Island", kind: "agent", agent: "code-reviewer", next: "done" }], /^workflow\.stages\[6\] \(island\): cannot be reached from the first stage \('triage'\) — no stage hands on to it or sends work back to it$/, "an unreachable stage is refused");
  one(edit(OWN, "ship", { next: "build" }), /^workflow\.stages: no path leads from the first stage \('triage'\) to 'done' — the last stage of the flow has to hand on to 'done'$/, "a workflow with no way to done is refused");
  one(edit(OWN, "build", { next: "shipping" }), /^workflow\.stages\[2\] \(build\): next 'shipping' is not a stage of this workflow \(did you mean 'ship'\?\)$/, "a hand-on to a stage that is not there is refused, with the nearest one");
  one(edit(OWN, "sec_ok", { back: "sec_ok" }), /^workflow\.stages\[4\] \(sec_ok\): back points at the stage itself$/, "a stage that leads to itself is refused");
  one(edit(OWN, "build", { next: "backlog" }), /^workflow\.stages\[2\] \(build\): next 'backlog' is not a stage of this workflow that an item can be handed to$/, "parking is a person's move, not a hand-on");
  one(edit(OWN, "triage", { id: "Triage Now" }), /^workflow\.stages\[0\] \(Triage Now\): id "Triage Now" is not a stage id: a lowercase letter, then lowercase letters, digits and "_"/, "an id outside the pattern is refused");
  one(edit(OWN, "triage", { id: "done" }), /^workflow\.stages\[0\] \(done\): 'done' is a fixed stage of every workflow/, "a fixed stage's id cannot be taken by a stage of the flow");
  one(edit(OWN, "sec_ok", { agent: "sec-auditor" }), /^workflow\.stages\[4\] \(sec_ok\): "agent" does not apply to a gate stage \(it takes: next, back\)$/, "a field of another kind is refused");
  const stuck = problemsOf([{ id: "wait_a", label: "A", kind: "wait", until: "pr-merged", next: "wait_b" }, { id: "wait_b", label: "B", kind: "wait", until: "pr-merged", next: "wait_a" }]);
  ok(stuck.length === 2 && /no path leads from the first stage \('wait_a'\) to 'done'/.test(stuck[0]) && /'wait_a' → 'wait_b' → 'wait_a' is a cycle with no agent and no person in it/.test(stuck[1]), `two waits that only lead to each other never reach done, and are a cycle nothing works — got ${JSON.stringify(stuck)}`);
  same(problemsOf(edit(OWN, "sec_ok", { next: "sec_review", back: "build" })).map((p) => p.split(":")[0]), ["workflow.stages[5] (ship)", "workflow.stages"], "a gate that leads back only: the stage nothing leads to any more is named, and that done is out of reach");
  const deadEnd = problemsOf([...edit(OWN, "sec_review", { back: "pit" }), { id: "pit", label: "Pit", kind: "gate", next: "pit2", back: "pit2" }, { id: "pit2", label: "Pit 2", kind: "gate", next: "pit", back: "pit" }]);
  ok(deadEnd.some((p) => /^workflow\.stages\[6\] \(pit\): an item that gets here can never reach 'done' — no path leads from this stage to it$/.test(p)), `a stage with no way on to done is refused — got ${JSON.stringify(deadEnd)}`);

  // A cycle nothing works: every stage in it is passed without an agent or a person.
  const loop = [
    { id: "build", label: "Build", kind: "agent", agent: "feature-implementer", next: "merge" },
    { id: "merge", label: "Merge", kind: "wait", until: "pr-merged", next: "extra" },
    { id: "extra", label: "Extra check", kind: "agent", agent: "", onMissing: "skip", next: "merge", back: "release" },
    { id: "release", label: "Release", kind: "gate", next: "done", back: "build" },
  ];
  const cycle = problemsOf(loop);
  ok(cycle.length === 1 && /^workflow\.stages: 'merge' → 'extra' → 'merge' is a cycle with no agent and no person in it — an item would go round for ever; give one of these stages an agent, or put a gate in the cycle$/.test(cycle[0]), `a cycle with no agent and no human step is refused — got ${JSON.stringify(cycle)}`);
  same(problemsOf(edit(loop as StageDefinition[], "extra", { agent: "code-reviewer" })), [], "… and is fine once an agent works one of its stages");
  same(problemsOf(edit(OWN, "sec_review", { back: "triage" })), [], "a cycle through stages an agent works (a send-back) is what a lifecycle is made of");

  same(workflowProblems({ stages: [] }), ["workflow.stages: the workflow has no stage — it needs at least one that an agent works"], "an empty workflow is refused");
  same(workflowProblems("full"), ['workflow: expected an object with "stages"'], "… and so is something that is not a definition");
  ok(workflowProblems({ template: "huge", stages: OWN }).some((p) => /^workflow\.template: there is no template 'huge' \(known: minimal, standard, full, or "custom"\)$/.test(p)), "an unknown template name is refused, with the ones there are");
  ok(problemsOf([{ id: "questions", label: "Q", kind: "question" }, ...OWN.filter((s) => s.id !== "questions")]).some((p) => /the first stage is where work enters, and a question stage only holds work that an agent sent there/.test(p)), "work cannot enter at a question stage");
  const several = problemsOf([...edit(edit(OWN, "sec_review", { agent: "ghost" }), "sec_ok", { back: undefined }), OWN[0]]);
  same(several.length, 3, `every problem of a definition is reported at once — got ${JSON.stringify(several)}`);

  // The config loader runs the same checks (without the agents, which it cannot see), and names the place.
  const cfgWith = (stages: unknown) => validateConfig({ ...structuredClone(DEFAULT_CONFIG), workflow: { stages } } as never).problems;
  same(cfgWith(OWN), [], "config: the lifecycle of one's own is valid config");
  ok(cfgWith(edit(OWN, "ship", { next: "build" })).some((p) => /^workflow\.stages: no path leads/.test(p)), "config: a definition that cannot be run is refused when the config is read");
  ok(cfgWith([{ id: "a", label: 7, kind: "sprint" }]).some((p) => /^workflow\.stages/.test(p)), "config: … and so is a stage of the wrong shape");
}

// ---------------------------------------------------------------------------
// 2. The built-in templates
// ---------------------------------------------------------------------------
{
  same(WORKFLOW_TEMPLATES.map((t) => t.id), ["minimal", "standard", "full"], "three templates are built in");
  for (const t of WORKFLOW_TEMPLATES) {
    same(problemsOf(t.stages), [], `the "${t.id}" template is a valid workflow, worked by agents the core ships`);
    same([matchingTemplate(templateStages(t.id)), t.title.length > 0 && t.description.length > 0], [t.id, true], `… recognised as itself, with a title and a description for the picker`);
    same(lifecycleOf({ workflow: { stages: t.stages } }).board.at(-1)?.id, "not_in_workflow", "… and its board has the column for records the workflow has lost");
  }
  const ids = (t: string) => templateStages(t).map((s) => s.id);
  const kinds = (t: string) => templateStages(t).map((s) => s.kind);
  same(ids("minimal"), ["discovered", "analyzing", "awaiting_answers", "implementing", "in_review"], "minimal: analyse, implement, pull request — and where a question waits");
  ok(!kinds("minimal").includes("gate") && !templateStages("minimal").some((s) => s.kind === "wait"), "minimal: no gate and no sign-off");
  same(templateStages("minimal").find((s) => s.id === "in_review")!.next, "done", "minimal: the merged pull request is the end");
  same(ids("standard"), ["discovered", "analyzing", "awaiting_answers", "awaiting_approval", "implementing", "review", "in_review"], "standard: analysis with an approval gate, implement, internal review, pull request");
  same([templateStages("standard").find((s) => s.id === "awaiting_approval")!.kind, templateStages("standard").find((s) => s.id === "in_review")!.next], ["gate", "done"], "standard: the gate is a stage; the merged pull request is the end");
  same(ids("full"), ["discovered", "analyzing", "awaiting_answers", "awaiting_approval", "implementing", "review", "verifying", "in_review", "testing", "awaiting_test_signoff", "analyzing_metrics"], "full: every stage of the lifecycle the swarm had before it was configurable");
  same(matchingTemplate(edit(templateStages("full"), "review", { retries: 2 })), "custom", "a template with a stage edited is a lifecycle of one's own");
  same([matchingTemplate(edit(templateStages("full"), "review", { agent: "my-reviewer" })), matchingTemplate(edit(templateStages("full"), "review", { agent: "" }))], ["full", "full"], "… but another agent on a stage (or none) leaves it the template: which agent works a stage is the installation's choice");
  same([DEFAULT_CONFIG.workflow.template, matchingTemplate(DEFAULT_CONFIG.workflow.stages)], ["standard", "standard"], "a new installation starts on the standard template");

  // What the rest of the engine reads from a definition.
  const full = resolveLifecycle({ stages: templateStages("full") });
  const own = resolveLifecycle({ stages: OWN });
  same([full.entry, own.entry, own.stages.length, own.byId.get("done")?.kind], ["discovered", "triage", 6, "terminal"], "the first stage is where work enters; the fixed ends are part of every lifecycle");
  same([waitingStages(full), waitingStages(own)], [["awaiting_answers", "awaiting_approval", "awaiting_test_signoff", "blocked"], ["questions", "sec_ok", "blocked"]], "where an item waits for the person: the question, gate and sign-off stages of the definition");
  same([recoverableStages(full), recoverableStages(own)], [["analyzing", "implementing"], ["build"]], "which interrupted runs are resumed: the stages marked recoverable");
  same([pullRequestStages(full).map((s) => s.id), pullRequestStages(own).map((s) => s.id), pullRequestStages(resolveLifecycle({ stages: templateStages("minimal") })).map((s) => s.id)], [["in_review"], ["ship"], ["in_review"]], "where an item waits for its pull requests: the stages that hold until they are merged");
  same([finishableStages(full), finishableStages(own)], [["in_review", "testing", "awaiting_test_signoff", "analyzing_metrics", "blocked"], ["ship", "blocked"]], "what a person may finish by hand: from the pull-request stage on");
  same([stagesOfAgent(full, "feature-analyst").map((s) => s.id), stagesOfAgent(own, "sec-auditor").map((s) => s.id), stagesOfAgent(own, "code-reviewer")], [["discovered", "analyzing"], ["sec_review"], []], "the stages an agent works come from the definition");
  same([definedStatusMap(own), statusMapOf({ ...structuredClone(DEFAULT_CONFIG), workflow: { stages: OWN } } as never)], [{ build: "In Progress", ship: "In Review", done: "Done", canceled: "Canceled" }, { build: "In Progress", ship: "In Review", done: "Done", canceled: "Canceled" }], "the tracker status of a stage is part of its definition, and is the status map when none is set");
}

// ---------------------------------------------------------------------------
// 3. Transitions
// ---------------------------------------------------------------------------
{
  const own = resolveLifecycle({ stages: OWN });
  same(
    Object.fromEntries(own.stages.map((s) => [s.id, allowedTargets(own, s.id)])),
    {
      triage: ["build", "questions", "blocked", "failed"],
      questions: ["triage", "build", "sec_review", "blocked"],
      build: ["sec_review", "questions", "blocked", "failed"],
      sec_review: ["sec_ok", "build", "questions", "blocked", "failed"],
      sec_ok: ["ship", "build", "blocked"],
      ship: ["done", "blocked"],
    },
    "where an item can go from each stage: what the stage hands on to, where it sends back, a question, blocked or failed",
  );
  same(allowedTargets(own, "done"), [], "a fixed end leads nowhere by itself");

  const move = (from: string, to: string, by: string, extra: { force?: boolean; history?: Array<{ from: string | null; to: string }> } = {}) => checkMove(own, { from, to, by, ...extra });
  same(move("build", "sec_review", "feature-implementer"), { ok: true, to: "sec_review" }, "an agent hands on from its own stage");
  same(move("sec_review", "build", "sec-auditor"), { ok: true, to: "build" }, "… or sends the item back");
  same(move("build", "questions", "feature-implementer"), { ok: true, to: "questions" }, "… or asks a question");
  same(move("build", "build", "feature-implementer"), { ok: true, to: "build" }, "staying in the stage is always fine");
  const refused = (v: ReturnType<typeof checkMove>, re: RegExp, what: string): void => ok(!v.ok && re.test(v.message), `${what} — got ${JSON.stringify(v)}`);
  refused(move("build", "ship", "feature-implementer"), /^the workflow does not allow 'build' → 'ship': from 'build' \(agent\) an item can go to 'sec_review', 'questions', 'blocked', 'failed'/, "a move the definition does not have is refused, saying what it does allow");
  refused(move("sec_review", "sec_ok", "feature-implementer"), /^feature-implementer may not move an item out of 'sec_review': sec-auditor works it \(feature-implementer works 'build'\)$/, "an agent may not move an item out of another agent's stage");
  refused(move("sec_ok", "ship", "sec-auditor"), /^sec-auditor may not move an item out of 'sec_ok': it is a gate stage, which no agent works/, "… and never through a gate: that is the person's");
  refused(move("build", "done", "feature-implementer", { force: true }), /^feature-implementer works a stage of the workflow and cannot override it: only a person can move an item to any stage$/, "the override is a person's: an agent that works a stage cannot use it");
  refused(move("build", "review", "ui", { force: true }), /^'review' is not a stage of the current workflow \(stages: triage, questions, build, sec_review, sec_ok, ship, done, canceled, failed, blocked, backlog, candidate\)$/, "nobody can move an item to a stage the workflow does not have");
  same(move("build", "ship", "ui", { force: true }), { ok: true, to: "ship" }, "a person's override reaches any stage of the workflow");
  same(move("triage", "build", "tick"), { ok: true, to: "build" }, "a job that works no stage may make a move the definition allows");
  refused(move("triage", "ship", "tick"), /^the workflow does not allow 'triage' → 'ship'/, "… and no other");
  refused(move("review", "build", "tick"), /^'review' is not a stage of the current workflow, so the workflow does not say where an item in it goes — a person can move it/, "from a stage the workflow no longer has only a person moves the item");
  same(move("review", "build", "ui", { force: true }), { ok: true, to: "build" }, "… and a person can");
  // The retry limit of a stage.
  const once = [{ from: "sec_review", to: "build" }];
  same(move("sec_review", "build", "sec-auditor", { history: [] }), { ok: true, to: "build" }, "retries: the first send-back goes through");
  same(move("sec_review", "build", "sec-auditor", { history: once }), { ok: true, to: "blocked", note: "'sec_review' sent it back to 'build' 1 time already (limit 1); needs you" }, "retries: past the limit the item is blocked for the person instead, and the verdict says why");
  same(move("sec_review", "sec_ok", "sec-auditor", { history: once }), { ok: true, to: "sec_ok" }, "retries: handing on is never limited");

  // The same rules on the full template: its moves are the ones the fixed lifecycle had.
  const full = resolveLifecycle({ stages: templateStages("full") });
  const fullMove = (from: string, to: string, by: string) => checkMove(full, { from, to, by }).ok;
  same(
    [fullMove("analyzing", "awaiting_approval", "feature-analyst"), fullMove("analyzing", "awaiting_answers", "feature-analyst"), fullMove("implementing", "review", "feature-implementer"), fullMove("review", "implementing", "code-reviewer"), fullMove("review", "verifying", "code-reviewer"), fullMove("verifying", "in_review", "testing-agent"), fullMove("in_review", "testing", "pr-manager"), fullMove("testing", "awaiting_test_signoff", "release-tester"), fullMove("analyzing_metrics", "done", "metrics-analyst")],
    [true, true, true, true, true, true, true, true, true],
    "full: every hand-off of the lifecycle as it was is a move the definition allows",
  );
  same([fullMove("analyzing", "implementing", "feature-analyst"), fullMove("implementing", "in_review", "feature-implementer"), fullMove("review", "done", "code-reviewer")], [false, false, false], "full: … and an agent cannot skip the gate, the review or the rest of the flow");

  // The pure decision behind `next`, on a lifecycle of one's own.
  const f = (key: string, stage: string) => ({ key, stage }) as never;
  const { rows } = computeNext({ features: [f("A-1", "triage"), f("A-2", "sec_review"), f("A-3", "sec_ok"), f("A-4", "ship"), f("A-5", "questions"), f("A-6", "review")], lifecycle: own, agents: lifecycle.stageAgentMap(own), triggered: ["A-6"], leaseLive: () => false });
  same(rows.map((r) => [r.key, r.nextAgent, r.orphaned ?? false]), [["A-1", "feature-analyst", false], ["A-2", "sec-auditor", false], ["A-3", null, false], ["A-4", null, false], ["A-5", null, false], ["A-6", null, true]], "next: each stage's own agent; nobody for a gate, a wait, a question — or a stage the workflow does not have, even when triggered");
  ok(/stage 'review' is not in the current workflow — move the item to a stage that exists/.test(rows[5].reason), "… which is said in so many words");
}

// ---------------------------------------------------------------------------
// 4. The engine CLI on a lifecycle of one's own
// ---------------------------------------------------------------------------
const root = path.join(tmp, "own");
fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
const configFile = path.join(root, ".swarm", "config.json");
const writeWorkflow = (workflow: unknown): void => fs.writeFileSync(configFile, JSON.stringify({ version: 6, workflow }));
const env: NodeJS.ProcessEnv = { ...process.env, ...dataDir(root) };
delete env.SWARM_RUN_ID;
const run = (args: string[], input = "") => spawnSync("npx", ["tsx", "engine/cli.ts", ...args], { cwd: REPO, env, input, encoding: "utf8" });
const engine = (args: string[], input = ""): any => {
  const r = run(args, input);
  assert.equal(r.status, 0, `engine ${args.join(" ")}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
const refusal = (args: string[]): string => {
  const r = run(args);
  assert.notEqual(r.status, 0, `engine ${args.join(" ")} should have been refused`);
  return r.stderr.trim();
};
const stageOf = (key: string): string => engine(["feature", key]).stage;
const nextOf = (key: string): any => (engine(["next"]) as any[]).find((r) => r.key === key);
{
  writeWorkflow({ stages: OWN });
  const wf = engine(["workflow"]);
  same([wf.template, wf.entry, wf.question, wf.stages.map((s: any) => s.id), wf.orphaned], ["custom", "triage", "questions", OWN.map((s) => s.id), []], "`workflow` prints the lifecycle in effect");
  same(wf.stages.find((s: any) => s.id === "sec_review").leadsTo, ["sec_ok", "build", "questions", "blocked", "failed"], "… with where each stage leads");
  ok(wf.problems.length === 1 && /there is no agent 'sec-auditor'/.test(wf.problems[0]) && run(["workflow", "--check"]).status === 1, "… and what is wrong with it: here an agent that has no definition yet (--check fails on it)");

  same(engine(["reconcile"], JSON.stringify([{ key: "OWN-1", title: "A change" }])).created, ["OWN-1"], "an issue enters");
  same(stageOf("OWN-1"), "triage", "… at the first stage of the definition, whatever it is called");
  ok(/^OWN-1: the workflow does not allow 'triage' → 'sec_review': from 'triage' \(agent\) an item can go to 'build', 'questions', 'blocked', 'failed' — or a person moves it with set-stage --force$/.test(refusal(["set-stage", "OWN-1", "sec_review", "--by", "feature-analyst"])), "set-stage: a move the definition does not allow is refused with a clear message");
  ok(/^OWN-1: feature-implementer may not move an item out of 'triage': feature-analyst works it/.test(refusal(["set-stage", "OWN-1", "build", "--by", "feature-implementer"])), "set-stage: an agent cannot move an item out of another agent's stage");
  ok(/^OWN-1: 'review' is not a stage of the current workflow/.test(refusal(["set-stage", "OWN-1", "review", "--by", "ui", "--force"])), "set-stage: a stage the workflow does not have is refused even with the override");
  same(stageOf("OWN-1"), "triage", "… and a refused move changes nothing");

  same(engine(["set-stage", "OWN-1", "build", "--by", "feature-analyst"]).stage, "build", "the first agent hands on to the next stage");
  same(engine(["set-stage", "OWN-1", "sec_review", "--by", "feature-implementer"]).stage, "sec_review", "… whose agent hands on to a stage the core never heard of");
  same([nextOf("OWN-1").nextAgent, nextOf("OWN-1").reason], ["sec-auditor", "sec_review -> sec-auditor"], "… which is worked by the agent its definition names");
  same(engine(["set-stage", "OWN-1", "build", "--by", "sec-auditor", "--note", "a hole"]).stage, "build", "that agent sends the item back");
  engine(["set-stage", "OWN-1", "sec_review", "--by", "feature-implementer"]);
  const blocked = engine(["set-stage", "OWN-1", "build", "--by", "sec-auditor", "--note", "still a hole"]);
  same([blocked.stage, blocked.error], ["blocked", "'sec_review' sent it back to 'build' 1 time already (limit 1); needs you"], "… and past the stage's retry limit the item is blocked for the person, with the reason");
  same(engine(["set-stage", "OWN-1", "sec_review", "--by", "ui", "--force"]).stage, "sec_review", "a person puts it back");

  const gated = engine(["set-stage", "OWN-1", "sec_ok", "--by", "sec-auditor"]);
  same([gated.stage, gated.gates], ["sec_ok", [{ id: "gate-sec_ok", type: "approval", stage: "ship", onReject: "build", status: "pending" }]], "entering a gate opens its approval: approve → where the gate leads, reject → where it sends back");
  same([nextOf("OWN-1").nextAgent, nextOf("OWN-1").reason], [null, "waiting on the human to approve (Security sign-off)"], "the gate holds the item");
  engine(["enqueue"], JSON.stringify({ kind: "reject", key: "OWN-1", gateId: "gate-sec_ok", note: "not yet" }));
  same([engine(["apply-intents"]).applied.map((a: any) => a.ok), stageOf("OWN-1")], [[true], "build"], "a rejection sends it back to the stage the gate names");
  engine(["set-stage", "OWN-1", "sec_review", "--by", "ui", "--force"]);
  engine(["set-stage", "OWN-1", "sec_ok", "--by", "sec-auditor"]);
  const pending = engine(["feature", "OWN-1"]).gates.filter((g: any) => g.status === "pending");
  same(pending.length, 1, "the gate is opened again on the next visit");
  engine(["enqueue"], JSON.stringify({ kind: "approve", key: "OWN-1", gateId: pending[0].id }));
  same([engine(["apply-intents"]).applied.map((a: any) => a.detail), stageOf("OWN-1")], [[`approved ${pending[0].id} -> ship`], "ship"], "an approval moves it on");

  same(nextOf("OWN-1").reason, "waiting for its pull requests to be merged", "a wait for merged pull requests holds the item");
  engine(["patch", "OWN-1", "--by", "pr-sync"], JSON.stringify({ work: [{ repo: "app", prUrl: "https://git.example/app/pull/1", prStatus: "open" }] }));
  same([nextOf("OWN-1").stage, stageOf("OWN-1")], ["ship", "ship"], "… while a pull request is open");
  engine(["patch", "OWN-1", "--by", "pr-sync"], JSON.stringify({ work: [{ repo: "app", prUrl: "https://git.example/app/pull/1", prStatus: "merged" }] }));
  same([nextOf("OWN-1").stage, stageOf("OWN-1")], ["done", "done"], "… and ends by itself once they are all merged: the item is done");
  same(engine(["feature", "OWN-1"]).history.map((h: any) => h.to).filter((to: string, i: number, all: string[]) => all[i - 1] !== to).slice(-3), ["sec_ok", "ship", "done"], "the history records the path through the stages of the definition");
}

// ---------------------------------------------------------------------------
// 5. A record in a stage the workflow no longer has
// ---------------------------------------------------------------------------
{
  engine(["reconcile"], JSON.stringify([{ key: "OWN-1", title: "A change" }, { key: "OWN-2", title: "Left behind" }, { key: "OWN-3", title: "On its way" }]));
  engine(["set-stage", "OWN-2", "build", "--by", "feature-analyst"]);
  engine(["set-stage", "OWN-2", "sec_review", "--by", "feature-implementer"]);
  const before = engine(["feature", "OWN-2"]);

  // The person switches to the minimal template: `sec_review`, `sec_ok`, `ship`, `triage`, `build` are gone.
  writeWorkflow({ template: "minimal" });
  const wf = engine(["workflow"]);
  same([wf.template, wf.problems, wf.orphaned], ["minimal", [], [{ key: "OWN-2", stage: "sec_review" }, { key: "OWN-3", stage: "triage" }]], "after a workflow edit `workflow` lists the records left in stages it no longer has");
  same(engine(["feature", "OWN-2"]), before, "the record is kept as it was: nothing is lost, nothing is rewritten");
  same(engine(["features"]).map((x: any) => [x.key, x.stage]), [["OWN-1", "done"], ["OWN-2", "sec_review"], ["OWN-3", "triage"]], "`features` still lists every record");

  const row = nextOf("OWN-2");
  same([row.nextAgent, row.orphaned, row.reason], [null, true, "stage 'sec_review' is not in the current workflow — move the item to a stage that exists (open it on the board and choose Move, or `set-stage <KEY> <stage> --force`)"], "the tick does not crash on it and starts nothing: it reports the stage as not in the current workflow, and the way out");
  engine(["enqueue"], JSON.stringify({ kind: "trigger", key: "OWN-2" }));
  ok(engine(["apply-intents"]).applied.length === 1 && nextOf("OWN-2").nextAgent === null, "… a trigger does not start an agent on it either");
  for (const cmd of [["tracker-pending"], ["features"], ["next"], ["apply-intents"], ["workflow"]]) same(run(cmd).status, 0, `\`${cmd.join(" ")}\` runs with such a record on the board`);
  ok(/^OWN-2: 'sec_review' is not a stage of the current workflow, so the workflow does not say where an item in it goes — a person can move it to a stage that exists/.test(refusal(["set-stage", "OWN-2", "implementing", "--by", "tick"])), "nothing but a person moves it");
  ok(/is not a stage of the current workflow/.test(refusal(["set-stage", "OWN-2", "sec_ok", "--by", "ui", "--force"])), "… and only to a stage that exists");

  // The board and the inbox are built from the same records.
  const view = lifecycleOf({ workflow: { stages: templateStages("minimal") } });
  ok(!view.known.includes("sec_review") && view.board.some((c) => c.rest && c.id === "not_in_workflow"), "the board has a column for it: \"Not in this workflow\"");

  // The way out: the person moves it (the Move control of the drawer sends this intent).
  engine(["enqueue"], JSON.stringify({ kind: "move", key: "OWN-2", stage: "implementing", note: "back on track" }));
  same(engine(["apply-intents"]).applied, [{ intent: "move", key: "OWN-2", ok: true, detail: "sec_review -> implementing" }], "the move intent puts it in a stage that exists");
  same([stageOf("OWN-2"), nextOf("OWN-2").nextAgent, nextOf("OWN-2").orphaned ?? false], ["implementing", "feature-implementer", false], "… where the workflow takes it up again");
  engine(["enqueue"], JSON.stringify({ kind: "move", key: "OWN-3", stage: "sec_review" }));
  const bad = engine(["apply-intents"]).applied[0];
  ok(bad.ok === false && /'sec_review' is not a stage of the current workflow/.test(bad.detail) && stageOf("OWN-3") === "triage", "a move to a stage that does not exist is refused, and the record stays where it was");
  same(engine(["set-stage", "OWN-3", "discovered", "--by", "ui", "--force"]).stage, "discovered", "`set-stage --force` is the same way out on the command line");
  same(engine(["workflow"]).orphaned, [], "no record is left outside the workflow");
}

// ---------------------------------------------------------------------------
// Test rounds belong to the stages the definition says, whichever agent works them
// ---------------------------------------------------------------------------
{
  const { runsTestRounds, testRoundStages } = lifecycle;
  const full = resolveLifecycle({ stages: templateStages("full") });
  same(testRoundStages(full).map((s) => s.id), ["verifying"], "full: the stage the core testing agent works runs test rounds, without saying so");
  const withTests = (on?: boolean): StageDefinition[] => OWN.map((s) => (s.id === "sec_review" && on !== undefined ? { ...s, testRounds: on } : s));
  same([testRoundStages(resolveLifecycle({ stages: OWN })).map((s) => s.id), testRoundStages(resolveLifecycle({ stages: withTests(true) })).map((s) => s.id)], [[], ["sec_review"]], "a lifecycle of one's own: a stage worked by another agent runs test rounds when it says so (testRounds)");
  same(
    [runsTestRounds({ id: "t", label: "T", kind: "agent", agent: "testing-agent", testRounds: false }), runsTestRounds({ id: "t", label: "T", kind: "agent", agent: "", testRounds: true }), runsTestRounds({ id: "g", label: "G", kind: "gate" })],
    [false, false, false],
    "… a stage can say it does not; a stage without an agent, or that is not an agent stage, never does",
  );
  same(problemsOf(withTests(true)), [], "testRounds is a field of an agent stage");
  ok(problemsOf(OWN.map((s) => (s.id === "sec_ok" ? { ...s, testRounds: true } : s))).some((p) => /"testRounds" does not apply to a gate stage/.test(p)), "… and of no other kind");

  writeWorkflow({ stages: OWN });
  engine(["reconcile"], JSON.stringify([{ key: "OWN-9", title: "Tested by our own agent" }]));
  engine(["set-stage", "OWN-9", "build", "--by", "feature-analyst"]);
  engine(["set-stage", "OWN-9", "sec_review", "--by", "feature-implementer"]);
  ok(/^OWN-9 is in sec_review, not ship$/.test(refusal(["test-start", "OWN-9"])), "test-start: refused in a stage whose work is not test rounds, naming the stages where a round can run");
  writeWorkflow({ stages: withTests(true) });
  const started = engine(["test-start", "OWN-9"]);
  same([started.n, started.onDemand], [1, false], "with testRounds on the stage, its agent — one the core does not know — starts a round of the stage itself");
  engine(["test-case", "OWN-9"], JSON.stringify({ id: "scan", layer: "unit", name: "dependency scan", status: "fail", evidence: [{ kind: "command_output", title: "scan", content: "1 finding" }] }));
  const failed = engine(["test-finish", "OWN-9", "--by", "sec-auditor"], JSON.stringify({ summary: "one finding", bugReport: "A vulnerable dependency." }));
  same([failed.result, failed.stage, stageOf("OWN-9")], ["fail", "build", "build"], "test-finish: a failing round sends the item where the stage sends work back to");
  engine(["set-stage", "OWN-9", "sec_review", "--by", "feature-implementer"]);
  engine(["test-start", "OWN-9"]);
  engine(["test-case", "OWN-9"], JSON.stringify({ id: "scan", layer: "unit", name: "dependency scan", status: "pass", evidence: [{ kind: "command_output", title: "scan", content: "clean" }] }));
  const passed = engine(["test-finish", "OWN-9", "--by", "sec-auditor"], JSON.stringify({ summary: "clean" }));
  same([passed.result, passed.stage, stageOf("OWN-9")], ["pass", "sec_ok", "sec_ok"], "… and a passing one hands it on to the stage's next");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`workflow: ok — ${checks} checks`);
