/**
 * Automation in the Workflow editor, without a browser: the model the
 * diagram is drawn from (ui/client/src/settings/automationModel.ts) and the
 * markup of the lane and of the lifecycle's badges.
 *
 * The view is the one the server answers (ui/server/automation-routes.ts
 * `automationView`) for this checkout's agents and modules, so what is
 * checked here is what the editor gets.
 *
 *   1. the lifecycle's badges: how each stage's agent is started, who
 *      decides at a gate, a sign-off and a question;
 *   2. the Automations lane: grouped by module, a chain read left to right
 *      from a timer to an outward action, modules that are off not shown;
 *   3. the form's model: the kinds a target supports, what is sent;
 *   4. what started a run, in words.
 *
 * Nothing is drawn: this checks structure and behaviour, not appearance.
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadSources } from "../../engine/agents.ts";
import { DEFAULT_AUTOMATION, DEFAULT_RULES, buildCatalog, type AutomationConfig, type Rule } from "../../engine/automation.ts";
import { DEFAULT_CONFIG } from "../../engine/config.ts";
import { templateStages } from "../../engine/lifecycle.ts";
import { installedModules } from "../../engine/modules.ts";
import { AutomationRuntime } from "../../ui/server/automation.ts";
import { automationView } from "../../ui/server/automation-routes.ts";
import { AutomationLane, TriggerBadge } from "../../ui/client/src/settings/Automation.tsx";
import { draftOf, laneGroups, ruleToSend, stageMark, startedByWords, supportedKinds, triggerOfKind, type AutomationView, type LaneGroup } from "../../ui/client/src/settings/automationModel.ts";
import { WorkflowDiagram, diagramNodes } from "../../ui/client/src/settings/WorkflowDiagram.tsx";
import { lifecycleFrom } from "../../ui/client/src/work/workflow.ts";
import { lifecycleOf } from "../../ui/server/workflow-view.ts";
import { createElement, renderToStaticMarkup } from "../../ui/client/src/shell/testing.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-automation-test-"));

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (err: any) {
    console.error(`FAIL ${what}\n${err.message}`);
    throw err;
  }
}
const ok = (cond: unknown, what: string): void => same(!!cond, true, what);
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const VIEWS = ["teamPool", "myPullRequests", "reviewRequests"];
const cfgAll = structuredClone(DEFAULT_CONFIG) as any;
for (const id of VIEWS) (cfgAll.modules[id] ??= {}).enabled = true;
const agents = loadSources(REPO, cfgAll).agents;
const modules = installedModules();

let n = 0;
function viewOf(rules: Record<string, Partial<Rule>>, opts: { on?: string[]; template?: string; paused?: boolean } = {}): AutomationView {
  const on = opts.on ?? VIEWS;
  const stages = templateStages(opts.template ?? "full");
  const catalog = buildCatalog({ agents, stages, modules, moduleOn: (m) => on.includes(m) });
  const cfg: AutomationConfig = { ...structuredClone(DEFAULT_AUTOMATION), rules: { ...structuredClone(DEFAULT_RULES), ...rules }, paused: opts.paused === true };
  const stageIds = () => stages.filter((s) => s.kind === "agent").map((s) => s.id);
  const runtime = new AutomationRuntime({ swarmDir: path.join(tmp, `v${++n}`, ".swarm"), automation: () => cfg, catalog: () => catalog, stageIds, log: () => {} });
  for (const s of catalog.startables) runtime.registerStarter(s.id, { start: () => ({ started: true }) });
  return automationView({ root: tmp, runtime, catalog: () => catalog, stageIds, baseUrl: () => "http://127.0.0.1:7999", log: () => {}, moduleTitle: (id) => modules.find((m) => m.id === id)?.title ?? id }) as unknown as AutomationView;
}
const chain = (g: LaneGroup | undefined): string[] => (g?.rows ?? []).map((r) => `${r.from ? `(${r.from}) → ` : ""}${r.nodes.map((x) => `${x.id}[${x.badge}]`).join(" → ")}${r.to ? ` → (${r.to})` : ""}`);
const group = (view: AutomationView, id: string): LaneGroup | undefined => laneGroups(view).find((g) => g.id === id);

// ---------------------------------------------------------------------------
// 1. The lifecycle's badges
// ---------------------------------------------------------------------------
{
  const fresh = viewOf({});
  // The lifecycle as the client has it (GET /api/config): each stage says whether it waits on the person.
  const drawn = lifecycleFrom(JSON.parse(JSON.stringify(lifecycleOf({ workflow: { stages: templateStages("full") } }))));
  const stages = drawn.stages;
  const marks = Object.fromEntries(stages.map((s) => [s.id, stageMark(fresh, s as any)]));
  same(
    stages.map((s) => [s.id, marks[s.id]?.badge, marks[s.id]?.ruleId]),
    [
      ["discovered", "tick", "stage:discovered"],
      ["analyzing", "tick", "stage:analyzing"],
      ["awaiting_answers", "person", ""],
      ["awaiting_approval", "person", "gate:awaiting_approval"],
      ["implementing", "tick", "stage:implementing"],
      ["review", "tick", "stage:review"],
      ["verifying", "tick", "stage:verifying"],
      ["in_review", "tick", "stage:in_review"],
      ["testing", "tick", "stage:testing"],
      ["awaiting_test_signoff", "person", "signoff:awaiting_test_signoff"],
      ["analyzing_metrics", "tick", "stage:analyzing_metrics"],
    ],
    "fresh install, full workflow: every agent stage is started by the tick, a person decides the gate and the sign-off and answers the questions",
  );
  ok(/only you have/.test(marks.awaiting_answers!.words), "the question stage says why it stays a person's");
  same(stageMark(null, stages[0] as any), undefined, "before the view is loaded a stage has no badge");

  const tuned = viewOf({
    "gate:awaiting_approval": { enabled: true, target: "gate:awaiting_approval", policy: { maxRisk: "low" } },
    "signoff:awaiting_test_signoff": { enabled: true, target: "signoff:awaiting_test_signoff", policy: {}, dryRun: true },
    "stage:implementing": { enabled: true, target: "stage:implementing", trigger: { kind: "manual" } },
  });
  const m = (id: string) => stageMark(tuned, stages.find((s) => s.id === id) as any)!;
  same([m("awaiting_approval").badge, m("awaiting_approval").automatic, m("awaiting_approval").words], ["policy", true, "Automatic: approved when no question is open and the risk is at most low"], "a gate with a policy: the badge says policy, the words summarise it");
  same([m("awaiting_test_signoff").badge, /^Dry run/.test(m("awaiting_test_signoff").words)], ["policy · dry run", true], "a sign-off policy in dry run says so");
  same([m("implementing").badge, m("implementing").automatic], ["manual", false], "a stage set to manual says the tick leaves it alone");

  // On the diagram: one badge per stage, each a button that opens its rule — but the question's, which has none.
  const nodes = diagramNodes(drawn);
  const opened: string[] = [];
  const html = renderToStaticMarkup(createElement(WorkflowDiagram, { nodes, marks: Object.fromEntries(stages.map((s) => [s.id, stageMark(tuned, s as any)])), onOpen: (id: string) => void opened.push(id) }));
  const rulesOnDiagram = [...html.matchAll(/data-rule="([^"]+)"/g)].map((x) => x[1]);
  same(rulesOnDiagram, ["stage:discovered", "stage:analyzing", "gate:awaiting_approval", "stage:implementing", "stage:review", "stage:verifying", "stage:in_review", "stage:testing", "signoff:awaiting_test_signoff", "stage:analyzing_metrics"], "the diagram has a badge button for every stage with a rule");
  ok(/aria-label="[^"]*Awaiting approval[^"]*Automatic: approved when[^"]*Edit\."/i.test(html), "… each named for a screen reader with the stage and what is in effect");
  ok(text(html).includes("policy · dry run") && text(html).includes("manual") && text(html).includes("tick"), "… and the badges are in the picture");
  const plain = renderToStaticMarkup(createElement(WorkflowDiagram, { nodes }));
  ok(!/data-rule=/.test(plain) && !/wf-mark/.test(plain), "without marks the diagram is as it was");
}

// ---------------------------------------------------------------------------
// 2. The Automations lane
// ---------------------------------------------------------------------------
{
  const fresh = viewOf({});
  const groups = laneGroups(fresh);
  same(groups.map((g) => g.id), ["core", "teamPool", "myPullRequests", "reviewRequests"], "the lane has a group for the lifecycle's own jobs and one per module that is on");
  const everyNode = groups.flatMap((g) => g.rows.flatMap((r) => r.nodes.map((x) => x.id)));
  same(everyNode.length, new Set(everyNode).size, "a node is drawn once");
  ok(!everyNode.some((id) => /^(stage|gate|signoff):/.test(id)) && !["feature-analyst", "feature-implementer", "code-reviewer", "pr-manager"].includes(everyNode.find((id) => ["feature-analyst", "feature-implementer", "code-reviewer", "pr-manager"].includes(id)) ?? ""), "the lifecycle's stages are not repeated in the lane: they are in the diagram above");
  for (const id of ["tick", "tracker-discovery", "tracker-sync", "pr-sync", "pr-conflict-monitor", "recovery", "pool-pr-check", "backlog.claim", "my-prs-sync", "pr.update-branch", "pr-doctor", "review-requests-sync", "pr-reviewer", "review.post", "review-poster"]) ok(everyNode.includes(id), `the lane shows ${id}`);
  ok(!laneGroups(viewOf({}, { on: VIEWS.filter((m) => m !== "teamPool") })).some((g) => g.id === "teamPool" || g.rows.some((r) => r.nodes.some((x) => x.id === "pool-pr-check" || x.id === "backlog.claim"))), "… and nothing of a module that is off");
  same(chain(group(fresh, "reviewRequests")).filter((c) => c.includes("pr-reviewer")), ["pr-reviewer[manual] → review.post[person] → review-poster[manual]"], "fresh install, review requests: the reviewer is manual, a person decides the post");
  same(chain(group(fresh, "reviewRequests"))[0], "review-requests-sync[schedule]", "… the sync is on its schedule, first in its group: what is in effect comes before what is manual");
  ok(/every 10 minutes/i.test(group(fresh, "reviewRequests")!.rows[0].nodes[0].words), "… and its words say how often");
  same(chain(group(fresh, "core"))[0], "tick[schedule] → tracker-discovery[after]", "the lifecycle's own chain: the tick, then discovery");
  same(chain(group(fresh, "myPullRequests")).slice(0, 4), ["my-prs-sync[schedule] → pr.update-branch[policy] → pr-doctor[manual]", `(${group(fresh, "myPullRequests")!.rows[0].nodes[0].title}) → pr.rebase[person] → (${group(fresh, "myPullRequests")!.rows[0].nodes[2].title})`, `(${group(fresh, "myPullRequests")!.rows[0].nodes[0].title}) → pr.fix-checks[person] → (${group(fresh, "myPullRequests")!.rows[0].nodes[2].title})`, `(${group(fresh, "myPullRequests")!.rows[0].nodes[0].title}) → pr.address-review[person] → (${group(fresh, "myPullRequests")!.rows[0].nodes[2].title})`], "my pull requests: the sync that runs leads to the one automatic decision (update a branch that is only behind) and to the three a person takes, each ending in pr-doctor");
  ok(chain(group(fresh, "teamPool")).some((c) => / → backlog\.claim\[person\]$/.test(c)) && chain(group(fresh, "teamPool")).some((c) => / → pool-pr-check\[after\]$/.test(c)), "team backlog: discovery leads to the pull-request check and to the claim a person makes");

  // The owner's example: schedule → sync → reviewer → auto-post policy → poster, read at a glance.
  const auto = viewOf({
    "pr-reviewer": { enabled: true, target: "pr-reviewer", trigger: { kind: "after", of: ["review-requests-sync"], items: "new" } },
    "review.post": { enabled: true, target: "review.post", outward: true, policy: { post: "approve-with-comments" } },
  });
  same(chain(group(auto, "reviewRequests"))[0], "review-requests-sync[schedule] → pr-reviewer[after] → review.post[policy] → review-poster[manual]", "with the reviewer after the sync and the auto-post policy on, the lane reads: timer → sync → reviewer → policy → poster");
  const nodes = group(auto, "reviewRequests")!.rows[0].nodes;
  same(nodes.map((x) => [x.id, x.kind, x.quiet, x.outward]), [["review-requests-sync", "start", false, false], ["pr-reviewer", "start", false, false], ["review.post", "decision", false, true], ["review-poster", "start", true, false]], "… the policy node is marked as acting outside the swarm; the poster itself starts only when the policy or a person says");
  const html = renderToStaticMarkup(createElement(AutomationLane, { view: auto, onOpen: () => {} }));
  ok(/Review requests/.test(text(html)) && /Team backlog/.test(text(html)) && /My pull requests/.test(text(html)), "rendered: the groups carry their module's name");
  const order = ["review-requests-sync", "pr-reviewer", "review.post", "review-poster"].map((id) => html.indexOf(`data-node="${id}"`));
  ok(order.every((at) => at >= 0) && order.every((at, i) => i === 0 || at > order[i - 1]), "rendered: the chain's nodes are in the document in the order they run");
  ok((html.match(/class="wf-arrow"/g) ?? []).length >= 3, "rendered: arrows between them, the lifecycle diagram's own");
  ok(/acts outside/i.test(text(html)), "rendered: an outward automatic node says so");
  ok(/<button[^>]*data-node="review\.post"/.test(html), "rendered: a node is a button that opens its rule");

  // A module that is off is not in the lane.
  same(laneGroups(viewOf({}, { on: [] })).map((g) => g.id), ["core"], "with every module off only the lifecycle's own jobs are in the lane");
  same(laneGroups(viewOf({}, { on: ["reviewRequests"] })).map((g) => g.id), ["core", "reviewRequests"], "one module on: its group, and no other");

  // A paused or invalid rule shows on its node.
  const broken = viewOf({ "pr-reviewer": { enabled: true, target: "pr-reviewer", trigger: { kind: "after", of: ["nothing-here"] } } });
  const node = group(broken, "reviewRequests")!.rows.flatMap((r) => r.nodes).find((x) => x.id === "pr-reviewer")!;
  ok(node.problem && /not an agent or a job/.test(node.problem), "a rule that is not valid shows its problem on the node");
  ok(/au-badge/.test(renderToStaticMarkup(createElement(TriggerBadge, { badge: "every 10m", automatic: true }))) && /paused/i.test(renderToStaticMarkup(createElement(TriggerBadge, { badge: "every 10m", automatic: true, paused: true }))), "a badge says when its rule is paused");
}

// ---------------------------------------------------------------------------
// 3. The form's model
// ---------------------------------------------------------------------------
{
  const view = viewOf({});
  same(supportedKinds(view, "pr-reviewer"), ["manual", "after", "event", "webhook", "slack"], "the form offers the trigger kinds the reviewer supports");
  same(supportedKinds(view, "review-poster"), ["manual"], "… for the poster only manual");
  same(supportedKinds(view, "stage:implementing"), ["stage", "manual"], "… for a stage: the tick, or a person");
  same(triggerOfKind("schedule", view, "pr-sync").kind, "schedule", "choosing a kind gives a trigger of that kind to fill in");
  same(triggerOfKind("after", view, "pr-reviewer"), { kind: "after", of: ["review-requests-sync"], items: "new" }, "… for the reviewer, \"after\" starts from the sync of its module, for new requests");
  const draft = draftOf(view, "review.post");
  same([draft.target, draft.enabled, draft.policy], ["review.post", false, {}], "the form of a decision nobody set up starts as: a person decides");
  same(ruleToSend({ enabled: true, target: "pr-sync", trigger: { kind: "schedule", every: "10m", days: undefined, hours: undefined } as any, guards: { maxPerHour: undefined, singleFlight: "" } as any }), { enabled: true, target: "pr-sync", trigger: { kind: "schedule", every: "10m" } }, "what is sent holds no empty field");
}

// ---------------------------------------------------------------------------
// 4. What started a run
// ---------------------------------------------------------------------------
{
  same(
    [
      startedByWords(undefined),
      startedByWords({ kind: "person" }),
      startedByWords({ kind: "person", rule: "tracker-sync" }),
      startedByWords({ kind: "stage", rule: "stage:implementing" }),
      startedByWords({ kind: "schedule", rule: "pr-sync" }),
      startedByWords({ kind: "after", rule: "pr-reviewer", detail: "after review-requests-sync" }),
      startedByWords({ kind: "event", rule: "tracker-sync", detail: "tracker.write_back_queued" }),
      startedByWords({ kind: "webhook", rule: "review-requests-sync", detail: "ci" }),
      startedByWords({ kind: "slack", rule: "review-requests-sync", detail: "direct message" }),
      startedByWords({ kind: "decision", rule: "review.post" }),
    ],
    [
      "",
      "You",
      "You (asked first by rule tracker-sync)",
      "The lifecycle tick, for its stage · rule stage:implementing",
      "Schedule · rule pr-sync",
      "After review-requests-sync · rule pr-reviewer",
      "Event tracker.write_back_queued · rule tracker-sync",
      "Webhook ci · rule review-requests-sync",
      "Slack (direct message) · rule review-requests-sync",
      "Automatic decision · rule review.post",
    ],
    "what started a run, in words, for every kind — with the rule",
  );
  const words = startedByWords({ kind: "after", rule: "pr-reviewer", detail: "after review-requests-sync" });
  ok(/After review-requests-sync/.test(words) && /pr-reviewer/.test(words), `"after X" names X and the rule (${words})`);
  ok(/webhook/i.test(startedByWords({ kind: "webhook", rule: "x", detail: "ci" })) && /ci/.test(startedByWords({ kind: "webhook", rule: "x", detail: "ci" })), "a webhook start names the hook");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`ui automation: ok — ${checks} checks`);
