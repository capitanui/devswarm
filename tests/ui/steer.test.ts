/**
 * Settings, and steering / compare / export on the run page (UI redesign,
 * build steps 8 and 9), without a browser.
 *
 *   1. Settings — search within the sections, the sections that need a
 *      restart, unsaved changes (the store the forms report to, when a move
 *      away asks first, the navigation guard), the navigation rendered with
 *      its marks;
 *   2. connectors at a glance — each connector's state, capability coverage,
 *      the gaps; harnesses — every capability flag with its evidence; both
 *      rendered;
 *   3. the controls of a run — stop, resume, retry, each only where it
 *      applies and where the harness supports it; rendered in the header
 *      with Compare and Export;
 *   4. comparing two runs — the figures, the differences, the tool mix,
 *      what keeps two runs from being compared like for like; rendered;
 *   5. the addresses: /runs/compare, the export.
 *
 * Nothing is drawn: this checks structure and behaviour, not appearance.
 * Run: npm test.
 */
import assert from "node:assert/strict";

import { AppearanceSection, SETTINGS_NAV, SettingsNav } from "../../ui/client/src/settings/Settings.tsx";
import { HarnessProbeResult } from "../../ui/client/src/settings/sections.tsx";
import { WorkflowDiagram, diagramNodes } from "../../ui/client/src/settings/WorkflowDiagram.tsx";
import { lifecycleFrom } from "../../ui/client/src/work/workflow.ts";
import { lifecycleOf } from "../../ui/server/workflow-view.ts";
import { templateStages, type StageDefinition } from "../../engine/lifecycle.ts";
import { WorkflowEditor, type WorkflowEditorMeta } from "../../ui/client/src/settings/WorkflowEditor.tsx";
import { addStage, fromTemplate, generalErrors, moveStage, removeStage, renameStage, runsTestRounds, stageErrors, takes, templateOf, testRoundsValue, withKind, type StageDraft, type TemplateInfo } from "../../ui/client/src/settings/workflowModel.ts";
import { discardMessage, dirtySections, leaveMessage, markDirty, restartSections, searchSettings, staysOnSection } from "../../ui/client/src/settings/settingsModel.ts";
import { capabilityCoverage, connectorStatus, harnessCapabilityRows } from "../../ui/client/src/settings/coverage.ts";
import { ConnectorOverview, HarnessCapabilityTable } from "../../ui/client/src/settings/Overview.tsx";
import type { ConnectorInfo, ConnectorList, ConnectorsMeta, HarnessInfo } from "../../ui/client/src/settings/api.ts";
import { runControls } from "../../ui/client/src/run/controls.ts";
import { comparable, compareRuns, figuresOf, traceExportUrl } from "../../ui/client/src/run/compareModel.ts";
import { CompareView, ComparePage } from "../../ui/client/src/run/Compare.tsx";
import { RunView } from "../../ui/client/src/run/RunPage.tsx";
import { applyEvents, emptyTrace } from "../../ui/client/src/run/traceModel.ts";
import type { FollowerSnapshot } from "../../ui/client/src/run/runStream.ts";
import type { TraceEvent } from "../../ui/client/src/run/traceTypes.ts";
import { buildPath, parsePath } from "../../ui/client/src/shell/router.ts";
import { screenOf } from "../../ui/client/src/shell/navModel.ts";
import { createElement, renderToStaticMarkup } from "../../ui/client/src/shell/testing.ts";
import { claudeCodeAdapter, codexAdapter, traceOf } from "./run-fixtures.ts";

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;
const noop = () => undefined;

// ---------------------------------------------------------------------------
// 1. Settings: search, restart, unsaved changes, navigation
// ---------------------------------------------------------------------------
{
  const ids = SETTINGS_NAV.map((s) => s.id);
  same(ids, ["environment", "harnesses", "connectors", "projects", "workflow", "agents", "schedules", "modules", "slack", "server", "appearance"], "every Settings section is still there, in its order");
  ok(SETTINGS_NAV.every((s) => typeof s.render === "function" && s.label && s.hint && (s.terms?.length ?? 0) > 0), "… each with a page, a description and the words it is found by");

  same(searchSettings(SETTINGS_NAV, ""), [], "an empty query finds nothing (the whole navigation is shown)");
  same(searchSettings(SETTINGS_NAV, "   "), [], "… blanks are an empty query");
  same(searchSettings(SETTINGS_NAV, "conn").map((h) => h.id)[0], "connectors", "a section is found by the start of its name");
  same(searchSettings(SETTINGS_NAV, "token").map((h) => h.id), ["connectors", "server", "slack"], "… or by what is set on it, every section that has it");
  same(searchSettings(SETTINGS_NAV, "theme")[0], { id: "appearance", label: "Appearance", terms: ["theme"], score: 60 }, "a hit names the terms that matched");
  same(searchSettings(SETTINGS_NAV, "MODEL tiers").map((h) => h.id), ["harnesses"], "every word has to match; case is ignored");
  same(searchSettings(SETTINGS_NAV, "gates")[0].id, "workflow", "gates are found in Workflow");
  same(searchSettings(SETTINGS_NAV, "repositories").map((h) => h.id), ["projects"], "a word of the description or the terms is enough");
  same(searchSettings(SETTINGS_NAV, "zebra"), [], "no match, no hit");
  const ranked = searchSettings(SETTINGS_NAV, "s");
  ok(ranked[0].score >= ranked[ranked.length - 1].score && ranked.slice(0, 2).every((h) => /^s/i.test(h.label)), "a name that starts with the query comes first");

  same([...restartSections(["server.port", "server.host", "harness.default", "modules.reviewRequests", "something.else"], ids)].sort(), ["harnesses", "modules", "server"], "the sections whose saved values need a restart, from the config paths");
  same(restartSections([], ids).size, 0, "no path, no restart");

  same([staysOnSection("/settings/server", "server"), staysOnSection("/settings/server?item=DEMO-1", "server"), staysOnSection("/settings/server/", "server"), staysOnSection("/settings/agents", "server"), staysOnSection("/work", "server"), staysOnSection("/settings", "server")], [true, true, true, false, false, false], "a move that stays on the section with the changes does not ask");
  same([leaveMessage(["Server"]), leaveMessage(["Server", "Workflow"])], ["Server has unsaved changes. Leave and discard them?", "Server and Workflow have unsaved changes. Leave and discard them?"], "what is asked before unsaved changes are left");

  same(dirtySections(), [], "nothing is unsaved to begin with");
  markDirty("workflow", true);
  markDirty("server", true);
  markDirty("server", true);
  const snap = dirtySections();
  same(snap, ["server", "workflow"], "a form reports its unsaved changes, once");
  ok(dirtySections() === snap, "the list is the same object until it changes (a stable snapshot)");
  markDirty("workflow", false);
  same(dirtySections(), ["server"], "… and that they were saved or discarded");

  const nav = renderToStaticMarkup(createElement(SettingsNav, { current: "server", query: "", onQuery: noop, incomplete: new Set(["connectors"]), unsaved: dirtySections(), restart: new Set(["server", "modules"]) }));
  ok(/<nav class="st-nav" aria-label="Settings sections">/.test(nav) && /<input type="search" class="input" placeholder="Search settings" value=""\/>/.test(nav) && /<span class="sr-only">Search the settings<\/span>/.test(nav), "navigation: a labelled search box above the sections");
  same(count(nav, /<a href="\/settings\/[a-z]+" class="st-nav-item/g), 10, "navigation: every section is a real link");
  ok(/<a href="\/settings\/server" class="st-nav-item is-on" aria-current="page"/.test(nav), "navigation: the current section is marked");
  const item = (id: string): string => nav.slice(nav.indexOf(`href="/settings/${id}"`), nav.indexOf("</a>", nav.indexOf(`href="/settings/${id}"`)));
  ok(/title="Unsaved changes"/.test(item("server")) && /<span class="sr-only">Restart needed<\/span>/.test(item("server")), "navigation: a section with unsaved changes and a restart pending says both");
  ok(/<span class="sr-only">Setup not complete<\/span>/.test(item("connectors")) && !/Unsaved|Restart/.test(item("connectors")), "navigation: a section where setup is not complete says so");
  ok(/<span class="sr-only">Restart needed<\/span>/.test(item("modules")) && !/class="sm /.test(item("projects")), "navigation: … and a section with nothing to say has no mark");
  const found = renderToStaticMarkup(createElement(SettingsNav, { current: "server", query: "token", onQuery: noop, incomplete: new Set<string>(), unsaved: [], restart: new Set<string>() }));
  ok(count(found, /class="st-nav-item/g) === 2 && /<p class="st-search-count" role="status">2 sections<\/p>/.test(found) && text(found).includes("API token"), "navigation: a search shows the sections that match, how many, and what matched");
  ok(text(renderToStaticMarkup(createElement(SettingsNav, { current: "server", query: "zebra", onQuery: noop, incomplete: new Set<string>(), unsaved: [], restart: new Set<string>() }))).includes("No section matches"), "navigation: … or that none does");
  markDirty("server", false);

  // More than one editor in a section: the section is unsaved while any of them is.
  markDirty("connectors", true, "connector-editor");
  markDirty("connectors", true);
  markDirty("connectors", false);
  same(dirtySections(), ["connectors"], "a dialog over a section reports its own unsaved changes: the section stays marked when its form has none");
  markDirty("connectors", false, "connector-editor");
  markDirty("agents", true, "prompt");
  same(dirtySections(), ["agents"], "… the agent prompt editor likewise, and the mark goes when the editor is done");
  markDirty("agents", false, "prompt");
  markDirty("agents", false, "prompt");
  same([dirtySections(), discardMessage("The connector tracker")], [[], "The connector tracker has unsaved changes. Close and discard them?"], "what closing an editor with unsaved changes asks");

  // Appearance: theme and density.
  const appearance = renderToStaticMarkup(createElement(AppearanceSection, {}));
  ok(/role="radiogroup" aria-label="Theme"/.test(appearance) && /role="radiogroup" aria-label="Density"/.test(appearance) && /role="radio" aria-checked="true"[^>]*><span>Comfortable<\/span>/.test(appearance) && /role="radio" aria-checked="false"[^>]*><span>Compact<\/span>/.test(appearance), "appearance: the theme and the density are radio groups, the current one checked");
  same(searchSettings(SETTINGS_NAV, "density").map((h) => h.id), ["appearance"], "… and the search finds the density under Appearance");

  // Harnesses: the probe.
  const idle = renderToStaticMarkup(createElement(HarnessProbeResult, { name: "Codex", state: undefined, onRun: noop }));
  ok(/<button type="button" class="btn btn-sm" aria-label="Run probe of Codex">Run probe<\/button>/.test(idle) && !/st-probe"/.test(idle), "harness: a Run probe button, named for its harness");
  ok(/disabled=""[^>]*>Probing…/.test(renderToStaticMarkup(createElement(HarnessProbeResult, { name: "Codex", state: "running", onRun: noop }))), "… disabled while the probe runs");
  const passed = renderToStaticMarkup(createElement(HarnessProbeResult, { name: "Codex", state: { id: "codex", ok: true, checkedAt: "2026-03-01T09:00:00.000Z", ms: 42, checks: [{ name: "CLI on the server's PATH", ok: true, detail: "/bin/codex" }, { name: "Answers when asked for its version", ok: true, detail: "1.2.3" }] }, onRun: noop }));
  ok(text(passed).includes("Probe passed · 42 ms") && text(passed).includes("/bin/codex") && text(passed).includes("1.2.3") && count(passed, /<li>/g) === 2, "… a probe that passed says so, with each check and what it found");
  const failedProbe = renderToStaticMarkup(createElement(HarnessProbeResult, { name: "Codex", state: { id: "codex", ok: false, checkedAt: "", ms: 3, checks: [{ name: "CLI on the server's PATH", ok: false, detail: "not found" }] }, onRun: noop }));
  ok(text(failedProbe).includes("Probe failed") && text(failedProbe).includes("not found") && /<span class="sr-only">Failed<\/span>|title="Failed"/.test(failedProbe), "… one that failed says which check, in words as well as colour");
  ok(text(renderToStaticMarkup(createElement(HarnessProbeResult, { name: "Codex", state: { error: "503 Service Unavailable" }, onRun: noop }))).includes("Probe could not run: 503"), "… and a probe that could not be run says why");

  // Workflow: the diagram is drawn from the definition, whatever it is.
  const viewOf = (stages: StageDefinition[]) => lifecycleFrom(JSON.parse(JSON.stringify(lifecycleOf({ workflow: { stages } }))));
  const full = templateStages("full");
  const nodes = diagramNodes(viewOf(full), (id) => id.toUpperCase());
  same(nodes.map((n) => [n.id, n.kind]), [["discovered", "agent"], ["analyzing", "agent"], ["awaiting_answers", "wait"], ["awaiting_approval", "wait"], ["implementing", "agent"], ["review", "agent"], ["verifying", "agent"], ["in_review", "agent"], ["testing", "agent"], ["awaiting_test_signoff", "wait"], ["analyzing_metrics", "agent"], ["done", "end"]], "diagram: the lifecycle in order — stages an agent works, points where it waits for the person, then where it ends");
  same([nodes[4].detail, nodes[3].detail, nodes[3].back, nodes[9].back, nodes[2].back, nodes[1].next, nodes[5].back], ["FEATURE-IMPLEMENTER", "Waits for your approval", 'A "no" goes back to Analyzing', 'A "no" goes back to Implementing', "Then back to Analyzing", "Then Awaiting approval", "Sends work back to Implementing"], "… each with its agent, or what is waited for, where a no sends the work, and where it leads when that is not the next box");
  const draft = diagramNodes(viewOf(full.map((st) => (st.id === "review" ? { ...st, agent: "" } : st.id === "testing" ? { ...st, agent: "" } : st.id === "implementing" ? { ...st, agent: "other-agent" } : st))));
  same([draft[5].kind, draft[5].detail, draft[5].skipped, draft[8].detail, draft[8].skipped, draft[4].detail], ["idle", "No agent: the stage is passed", true, "No agent: work waits here until you move it", false, "other-agent"], "… a stage left without an agent is passed or holds the work, as its definition says; another agent is named");
  const minimal = diagramNodes(viewOf(templateStages("minimal")));
  same(minimal.map((n) => n.id), ["discovered", "analyzing", "awaiting_answers", "implementing", "in_review", "done"], "diagram: the minimal template is what it says — no gate, no review, no test stage");
  const own = diagramNodes(viewOf([{ id: "build", label: "Build", kind: "agent", agent: "implementer", next: "audit" }, { id: "audit", label: "Security audit", kind: "agent", agent: "sec-auditor", next: "merge", back: "build" }, { id: "merge", label: "Merge", kind: "wait", until: "pr-merged", next: "done" }]));
  same(own.map((n) => [n.label, n.kind, n.detail, n.back]), [["Build", "agent", "implementer", undefined], ["Security audit", "agent", "sec-auditor", "Sends work back to Build"], ["Merge", "wait", "Waits for the pull requests to be merged", undefined], ["Done", "end", "Finished", undefined]], "diagram: a lifecycle of stages the core never heard of is drawn the same way");
  const diagram = renderToStaticMarkup(createElement(WorkflowDiagram, { nodes: draft }));
  ok(/<ol class="wf" aria-label="The workflow, in order">/.test(diagram) && count(diagram, /<li class="wf-node/g) === 12 && count(diagram, /<svg class="wf-arrow"[^>]*aria-hidden="true"/g) === 11 && /class="wf-node wf-idle is-skipped"/.test(diagram) && !/<(button|input|select|a)\b/.test(diagram), "diagram: an ordered list with arrows between its boxes, and nothing in it to edit");
  ok(text(renderToStaticMarkup(createElement(WorkflowDiagram, { nodes: [] }))).includes("no stage to draw"), "… and a workflow without a stage says so");

  // Workflow: the editor's edits.
  const templates: TemplateInfo[] = (["minimal", "standard", "full"] as const).map((id) => ({ id, title: id, description: "", stages: templateStages(id) as StageDraft[] }));
  const std = fromTemplate(templates[1]);
  same([templateOf(std, templates), templateOf(fromTemplate(templates[0]), templates), templateOf(fromTemplate(templates[2]), templates)], ["standard", "minimal", "full"], "editor: stages taken from a template are that template");
  ok(std !== templates[1].stages && std[0] !== templates[1].stages[0], "… as a copy: editing it leaves the template alone");
  same(
    [templateOf(std.map((st) => (st.id === "review" ? { ...st, agent: "my-reviewer" } : st)), templates), templateOf(std.map((st) => (st.id === "review" ? { ...st, agent: "" } : st)), templates), templateOf(std.map((st) => (st.id === "review" ? { ...st, retries: 2 } : st)), templates)],
    ["standard", "standard", "custom"],
    "… another agent on a stage (or none) leaves it the template; any other edit makes it custom",
  );
  const tester = { id: "t", label: "T", kind: "agent" as const, agent: "testing-agent" };
  const ownTester = { id: "t", label: "T", kind: "agent" as const, agent: "my-tester" };
  same(
    [runsTestRounds(tester, "testing-agent"), runsTestRounds(ownTester, "testing-agent"), runsTestRounds({ ...ownTester, testRounds: true }, "testing-agent"), runsTestRounds({ ...tester, testRounds: false }, "testing-agent"), testRoundsValue(ownTester, true, "testing-agent"), testRoundsValue(ownTester, false, "testing-agent"), testRoundsValue(tester, true, "testing-agent"), testRoundsValue(tester, false, "testing-agent")],
    [true, false, true, false, true, undefined, undefined, false],
    "editor: a stage runs test rounds when it says so, else when the agent that tests by default works it; the choice is stored only where it differs from that",
  );
  const added = addStage(std, std.findIndex((st) => st.id === "review"));
  const at = added.findIndex((st) => st.id === "new_stage");
  same([at, added[at], added[at - 1].next, templateOf(added, templates), std.length], [6, { id: "new_stage", label: "New stage", kind: "agent", agent: "", next: "in_review" }, "new_stage", "custom", 7], "editor: a stage added after another is spliced into the flow — the one before hands on to it, it hands on to what that one did; the list is custom now");
  same(addStage(added, at)[at + 1].id, "new_stage_2", "… and a second new stage gets an id of its own");
  const renamed = renameStage(added, at, "security_review");
  same([renamed[at].id, renamed[at - 1].next], ["security_review", "security_review"], "editor: renaming a stage takes the stages that lead to it along");
  same(removeStage(renamed, at), std, "editor: removing it again repairs the flow: what led to it leads on to what it led to");
  const noGate = removeStage(std, std.findIndex((st) => st.id === "awaiting_approval"));
  same([noGate.find((st) => st.id === "analyzing")!.next, noGate.some((st) => st.id === "awaiting_approval")], ["implementing", false], "… so removing the approval gate makes the analysis hand on to the implementation");
  const noImpl = removeStage(std, std.findIndex((st) => st.id === "implementing"));
  same([noImpl.find((st) => st.id === "awaiting_approval")!.next, "back" in noImpl.find((st) => st.id === "review")!], ["review", false], "… and a \"sends back to\" that named a removed stage is cleared, for the check to ask for one");
  same([moveStage(std, 1, -1).slice(0, 2).map((st) => st.id), moveStage(std, 0, -1).map((st) => st.id), moveStage(std, 6, 1).map((st) => st.id)], [["analyzing", "discovered"], std.map((st) => st.id), std.map((st) => st.id)], "editor: a stage moves one place up or down, and stays where it is at an end");
  const asGate = withKind(std.find((st) => st.id === "review")!, "gate", std);
  same(asGate, { id: "review", label: "Code review", kind: "gate", artefact: "review verdict", next: "in_review", back: "implementing" }, "editor: a stage turned into a gate keeps its name and targets and drops what only an agent stage has");
  same(withKind(asGate, "wait", std), { id: "review", label: "Code review", kind: "wait", artefact: "review verdict", next: "in_review", back: "implementing", until: "signoff" }, "… into a wait it gets something to wait for");
  same([withKind(asGate, "agent", std).agent, takes("gate", "agent"), takes("agent", "retries"), takes("question", "next"), takes("wait", "until")], ["", false, true, false, true], "… and back into an agent stage it has no agent yet; each kind has its own fields");
  const errors = [
    { path: "workflow.stages[2] (awaiting_answers)", message: "needs \"back\"" },
    { path: "workflow.stages.2.kind", message: "expected one of …" },
    { path: "workflow.stages", message: "no path leads to 'done'" },
    { path: "tracker.statusMap.zzz", message: "not a stage" },
  ];
  same([stageErrors(errors, 2), stageErrors(errors, 0), generalErrors(errors)], [['needs "back"', "kind: expected one of …"], [], ["no path leads to 'done'"]], "editor: a problem is shown at the stage it names; one about the flow as a whole above the list");

  // Workflow: the editor itself.
  const meta: WorkflowEditorMeta = { templates, kinds: ["agent", "gate", "question", "wait"], waitConditions: ["pr-merged", "signoff"], missingPolicies: ["block", "skip"], fixedStages: [{ id: "done", label: "Done" }, { id: "blocked", label: "Blocked" }], terminalStages: ["done", "blocked"], agents: ["feature-analyst", "feature-implementer", "code-reviewer", "pr-manager", "sec-auditor"] };
  const editor = renderToStaticMarkup(createElement(WorkflowEditor, { value: { stages: std }, meta, errors: [], checking: false, onChange: noop }));
  ok(/role="radiogroup" aria-label="Workflow template"/.test(editor) && count(editor, /<input type="radio" name="workflow-template"/g) === 3 && /<input type="radio" name="workflow-template" checked=""/.test(editor), "editor: the templates are a radio group, the one the stages are is checked");
  ok(count(editor, /<li class="wfe-stage/g) === 7 && text(editor).includes("Valid") && count(editor, /aria-label="Remove [^"]+"/g) === 7 && /aria-label="Move Code review up"/.test(editor) && /aria-label="Add a stage after Code review"/.test(editor), "editor: a row per stage, each with its own named controls to move, add after and remove");
  ok(/<option value="sec-auditor"/.test(editor) && /<option value="done"/.test(editor), "editor: the agents offered are those the installation has (its packs' too); a stage can hand on to another stage or to a fixed end");
  const withErrors = renderToStaticMarkup(createElement(WorkflowEditor, { value: { stages: noImpl }, meta, errors: [{ path: "workflow.stages[4] (review)", message: "an agent stage that can fail needs \"back\"" }, { path: "workflow.stages", message: "no path leads to 'done'" }], checking: false, onChange: noop }));
  ok(text(withErrors).includes("2 problems") && count(withErrors, /role="alert"/g) >= 2 && text(withErrors).includes('an agent stage that can fail needs "back"') && text(withErrors).includes("no path leads to 'done'"), "editor: the problems of the definition are shown inline — at the stage, and above the list");
  const wizard = renderToStaticMarkup(createElement(WorkflowEditor, { value: { stages: std }, meta, errors: [], checking: false, templatesOnly: true, onChange: noop }));
  ok(count(wizard, /<input type="radio" name="workflow-template"/g) === 3 && !/<li class="wfe-stage/.test(wizard), "editor: the setup wizard offers the templates only");
}

// ---------------------------------------------------------------------------
// 2. Connectors and harnesses at a glance
// ---------------------------------------------------------------------------
{
  const connector = (id: string, over: Partial<ConnectorInfo> = {}): ConnectorInfo => ({ id, kind: "tracker", provider: "example", enabled: true, mcp: { transport: "http", url: "https://mcp.example.test" }, capabilities: {}, needs: { secrets: [], env: [] }, ...over });
  const tracker = connector("tracker", { capabilities: { "tracker.read": ["get_issue"], "tracker.write": ["save_issue"] } });
  const host = connector("codehost", { kind: "codehost", capabilities: { "codehost.pr.read": ["get_pr"] }, toolsConfirmed: false });
  const chat = connector("chat", { kind: "chat", enabled: false, capabilities: { "chat.post": ["post"] } });
  const broken = connector("metrics", { kind: "observability", capabilities: { "metrics.query": ["query"] }, needs: { secrets: [{ name: "METRICS_TOKEN", set: true, available: false }], env: [{ name: "METRICS_URL", set: false }] } });

  same(connectorStatus(tracker), { state: "ready", label: "Ready", detail: "Enabled, with a confirmed capability map." }, "a connector that is enabled and confirmed is ready");
  same(connectorStatus(tracker, { ok: true, latencyMs: 42, tools: [{ name: "get_issue" }, { name: "save_issue" }] }).detail, "Tested: 2 tools in 42 ms.", "… and says what its last test found");
  same([connectorStatus(host).state, connectorStatus(chat).state, connectorStatus(tracker, "running").state], ["unconfirmed", "disabled", "testing"], "a map never checked, a disabled connector, a test under way");
  same(connectorStatus(broken), { state: "missing", label: "Not usable", detail: "Missing: secret METRICS_TOKEN, variable METRICS_URL." }, "what a connector needs and has not got is named (names only)");
  same([connectorStatus(tracker, { ok: false, latencyMs: 9, error: "401 Unauthorized" }), connectorStatus(broken, { ok: false, latencyMs: 1 }).detail], [{ state: "failing", label: "Test failed", detail: "401 Unauthorized" }, "The server did not answer."], "a failed test comes before everything else");

  const list: ConnectorList = {
    connectors: [tracker, host, chat, broken],
    capabilities: { "tracker.read": { kind: "tracker", description: "Read issues" }, "tracker.write": { kind: "tracker", description: "Change issues", write: true }, "codehost.pr.read": { kind: "codehost", description: "Read pull requests" }, "chat.post": { kind: "chat", description: "Post a message", write: true }, "docs.search": { kind: "docs", description: "Search documentation" } },
    connected: {},
    kinds: ["tracker", "codehost", "chat"],
  };
  const meta: ConnectorsMeta = { usedBy: { tracker: [{ agent: "feature-analyst", capabilities: ["tracker.read"], active: true }, { agent: "tracker-sync", capabilities: ["tracker.read", "tracker.write"], active: true }], chat: [{ agent: "notifier", capabilities: ["chat.post"], active: false }] }, secrets: {} };
  const cov = capabilityCoverage(list, meta);
  same(cov.rows.map((r) => `${r.capability} ${r.state} [${r.providers}] [${r.disabledProviders}] [${r.agents}]`), ["chat.post disabled [] [chat] [notifier]", "codehost.pr.read covered [codehost] [] []", "docs.search none [] [] []", "metrics.query covered [metrics] [] []", "tracker.read covered [tracker] [] [feature-analyst,tracker-sync]", "tracker.write covered [tracker] [] [tracker-sync]"], "coverage: every capability of the vocabulary and of the maps, who provides it, and which agents use it");
  same([cov.covered, cov.total, cov.gaps], [4, 6, ["chat.post"]], "… how many are covered, and the gaps agents rely on");
  same(capabilityCoverage(list, null).gaps, [], "without the usage nothing is called a gap");

  // A connector the harness provides covers what its listed tools provide — nothing before they are listed.
  const heldBase = { kind: "tracker", provider: "example", enabled: true, source: "harness" as const, harness: "claude-code", server: "team", capabilities: { "tracker.read": ["get_issue"], "tracker.write": ["save_issue"] }, needs: { secrets: [], env: [] } };
  const unlisted: ConnectorInfo = { id: "held", ...heldBase, readiness: { ready: false, provides: [], problems: ["connector 'held' uses server 'team' of claude-code, whose tools have not been listed yet"], missingTools: {} } };
  const partly: ConnectorInfo = { id: "held", ...heldBase, listed: { at: "2026-01-01T00:00:00.000Z", via: "direct", tools: ["get_issue"] }, readiness: { ready: false, provides: ["tracker.read"], problems: ["x"], missingTools: { "tracker.write": ["save_issue"] } } };
  const heldMeta: ConnectorsMeta = { usedBy: { held: [{ agent: "tracker-sync", capabilities: ["tracker.read", "tracker.write"], active: true }] }, secrets: {} };
  const row = (c: ConnectorInfo) => capabilityCoverage({ ...list, connectors: [c] }, heldMeta).rows.filter((r) => r.capability.startsWith("tracker.")).map((r) => `${r.capability} ${r.state} [${r.providers}] [${r.waitingProviders}]`);
  same(row(unlisted), ["tracker.read none [] [held]", "tracker.write none [] [held]"], "coverage: a harness-provided connector whose tools are not listed covers nothing");
  same(capabilityCoverage({ ...list, connectors: [unlisted] }, heldMeta).gaps, ["tracker.read", "tracker.write"], "… and what agents rely on there is a gap");
  same(row(partly), ["tracker.read covered [held] []", "tracker.write none [] [held]"], "… listed: what its tools provide is covered, what maps a tool the server lacks is not");
  const heldHtml = text(renderToStaticMarkup(createElement(ConnectorOverview, { list: { ...list, connectors: [partly] }, meta: heldMeta })));
  ok(heldHtml.includes("1 of 2 capabilities") && heldHtml.includes("held (not provided yet)"), "overview: such a connector is shown with what it provides of what it maps");

  const html = renderToStaticMarkup(createElement(ConnectorOverview, { list, meta, results: { tracker: { ok: false, latencyMs: 3, error: "401 Unauthorized" } } }));
  const words = text(html);
  same(count(html, /<table class="st-table">/g), 2, "overview: a status table and a coverage table");
  ok(/<th scope="row">tracker <span class="st-dim">tracker<\/span><\/th><td title="401 Unauthorized">/.test(html) && words.includes("Test failed") && words.includes("401 Unauthorized"), "overview: a connector's state as a word, with what is wrong");
  ok(words.includes("Not usable") && words.includes("Missing: secret METRICS_TOKEN, variable METRICS_URL.") && words.includes("Unconfirmed") && words.includes("Disabled"), "overview: every state is said in words");
  ok(words.includes("2 capabilities") && words.includes("1 capability") && words.includes("2 agents") && words.includes("0 agents"), "overview: what each provides and how many agents use it");
  ok(words.includes("4 of 6 covered") && /role="status">Agents rely on a capability no enabled connector provides: chat\.post\.</.test(html), "overview: the coverage count, and the gap as a notice");
  ok(/<th scope="row" title="Change issues"><code>tracker\.write<\/code><span class="st-dim"> writes<\/span><\/th>/.test(html) && words.includes("Only by a disabled connector") && words.includes("No connector") && words.includes("chat (disabled)"), "overview: a capability's row says whether it writes, how it is covered and by whom");
  ok(/<th scope="col">Capability<\/th>/.test(html) && count(html, /<th scope="row"/g) === 4 + 6, "overview: the tables have column and row headers");

  const harnesses: HarnessInfo[] = [
    { id: "alpha", displayName: "Alpha CLI", available: true, capabilities: { subagents: true, resume: true, budgetCap: false }, isDefault: true, tiers: {} },
    { id: "beta", displayName: "Beta CLI", available: true, capabilities: { subagents: false, resume: true, budgetCap: false, extra: true }, evidence: { subagents: "unknown", resume: "verified-from-docs", budgetCap: "verified-from-help" }, isDefault: false, tiers: {} },
  ];
  const rows = harnessCapabilityRows(harnesses, { subagents: "native sub-agents", resume: "session resume" });
  same(rows.map((r) => [r.capability, r.label, ...r.cells.map((c) => `${c.has ? "yes" : "no"}: ${c.evidence}`)]), [["subagents", "native sub-agents", "yes: seen in use", "no: not established"], ["resume", "session resume", "yes: seen in use", "yes: from its documentation"], ["budgetCap", "budgetCap", "no: not offered", "no: from the CLI's help"], ["extra", "extra", "no: not offered", "yes: seen in use"]], "harnesses: a row per capability, a cell per harness, each with how it is known");
  const table = renderToStaticMarkup(createElement(HarnessCapabilityTable, { harnesses, labels: { subagents: "native sub-agents", resume: "session resume" } }));
  ok(/<caption class="sr-only">What each harness can do, and how that is known<\/caption>/.test(table) && /<th scope="col">Alpha CLI<\/th><th scope="col">Beta CLI<\/th>/.test(table), "harness table: a caption and a column per harness");
  ok(count(table, /<tbody>[\s\S]*?<tr>/g) === 1 && count(table, /<th scope="row"/g) === 4 && text(table).includes("Yes from its documentation") && text(table).includes("No not established"), "harness table: Yes or No in words, with the evidence beside it");
}

// ---------------------------------------------------------------------------
// 3. Controls
// ---------------------------------------------------------------------------
const stateOf = (events: TraceEvent[], id = "r1") => applyEvents(emptyTrace(id), events);
const snapshotOf = (events: TraceEvent[], connection: FollowerSnapshot["connection"] = "ended", id = "r1"): FollowerSnapshot => ({ state: stateOf(events, id), connection });
const done = traceOf(claudeCodeAdapter, "done.log", "done");
const usage = traceOf(claudeCodeAdapter, "trace-usage.log", "done");
const codexDone = traceOf(codexAdapter, "codex-documented/done.jsonl", "done");
{
  const target = { type: "feature", key: "DEMO-12" };
  const ids = (c: ReturnType<typeof runControls>) => c.map((x) => `${x.id}${x.enabled ? "" : " (off)"}`);
  same(ids(runControls({ live: true })), ["stop"], "a run that is going can be stopped — and nothing else");
  same(ids(runControls({ live: true, run: { id: "r", status: "running", kind: "step", target }, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "failed" } })), ["stop"], "… whatever else is true of it");
  same(ids(runControls({ live: false })), [], "a run the list does not know has no control");
  same(ids(runControls({ live: false, run: { id: "r", status: "done", kind: "step", target }, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "review" } })), [], "a run that finished needs none");
  const interrupted = { id: "r", status: "interrupted", kind: "step", target };
  same(ids(runControls({ live: false, run: interrupted, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "implementing" } })), ["resume"], "an interrupted lifecycle step can be resumed where the harness can continue a session");
  same(ids(runControls({ live: false, run: { ...interrupted, status: "orphaned" }, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "implementing" } })), ["resume"], "… an orphaned one too");
  same(ids(runControls({ live: false, run: interrupted, capabilities: { resume: false }, feature: { key: "DEMO-12", stage: "implementing" } })), [], "a harness without session resume is not offered it");
  same(ids(runControls({ live: false, run: interrupted, feature: { key: "DEMO-12", stage: "implementing" } })), [], "… nor is it offered before the harness's capabilities are known");
  same(ids(runControls({ live: false, run: { ...interrupted, kind: "ask" }, capabilities: { resume: true } })), [], "only a lifecycle step is resumed");
  same(ids(runControls({ live: false, run: { ...interrupted, target: { type: "pr", key: "x#1" } }, capabilities: { resume: true } })), [], "… and only a work item's");
  const busy = runControls({ live: false, run: interrupted, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "implementing" }, busy: true });
  same([ids(busy), busy[0].title], [["resume (off)"], "A run is already working on this work item."], "resume is off, with the reason, while another run works on the item");
  same(runControls({ live: false, run: { ...interrupted, supersededBy: "r2" }, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "implementing" } })[0].title, "Another run (r2) took this step over.", "… or when another run took the step over");
  same(ids(runControls({ live: false, run: interrupted, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "failed" } })), ["resume (off)", "retry"], "a failed work item is retried, not resumed");
  same(ids(runControls({ live: false, run: { id: "r", status: "failed", kind: "step", target }, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "blocked" } })), ["retry"], "a failed run of a blocked work item can be retried");
  same(ids(runControls({ live: false, run: { id: "r", status: "failed", kind: "step", target }, feature: { key: "DEMO-12", stage: "implementing" } })), [], "… not when the work item has moved on");
  same(ids(runControls({ live: false, run: { id: "r", status: "failed", kind: "step", target }, feature: { key: "DEMO-12", stage: "failed" }, busy: true })), ["retry (off)"], "retry is off while a run works on the item");
  ok(runControls({ live: true })[0].danger === true && runControls({ live: true })[0].title.length > 20, "stop is marked as the destructive one and says what it does");

  const controls = runControls({ live: false, run: interrupted, capabilities: { resume: true }, feature: { key: "DEMO-12", stage: "failed" } });
  const html = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(done), selected: null, onSelect: noop, initialView: "timeline", controls, onControl: noop, comparePath: buildPath({ section: "runs", view: "compare", compare: { a: "r1" } }), exportable: true }));
  ok(/<a href="\/runs\/compare\?a=r1" class="btn btn-ghost btn-sm"[^>]*>Compare<\/a>/.test(html), "run header: Compare is a link to the compare page of this run");
  ok(/<a class="btn btn-ghost btn-sm" href="\/api\/runs\/r1\/trace\/export" download="run-r1-trace\.json" title="[^"]*Secrets were removed[^"]*">Export JSON<\/a>/.test(html), "run header: Export JSON downloads the trace, and says secrets are not in it");
  ok(/<button type="button" class="btn btn-ghost btn-sm" disabled="" title="The work item is in failed: there is no interrupted step to resume\.">Resume<\/button><button type="button" class="btn btn-ghost btn-sm" title="Go back to the step the work item was on, and run it again\.">Retry<\/button>/.test(html), "run header: the controls are buttons; one that cannot be used is off and says why");
  const live = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(traceOf(claudeCodeAdapter, "done.log", null), "live"), selected: null, onSelect: noop, initialView: "timeline", controls: runControls({ live: true }), onControl: noop }));
  ok(/<button type="button" class="btn btn-ghost btn-sm btn-danger" title="Stop the run now[^"]*">Stop<\/button>/.test(live) && !/>Resume</.test(live) && !/Export JSON/.test(live), "run header: a live run has Stop; without the props there is no export link");
  const legacy = renderToStaticMarkup(createElement(RunView, { runId: "r1", snapshot: snapshotOf(traceOf(claudeCodeAdapter, "done.log", null), "live"), selected: null, onSelect: noop, initialView: "timeline", onStop: noop }));
  ok(/>Stop<\/button>/.test(legacy), "run header: onStop alone still gives a live run its Stop");
  ok(!/<textarea|placeholder="[^"]*message/i.test(html + live), "run header: there is no message box — neither harness can take a message into a run that is going");
}

// ---------------------------------------------------------------------------
// 4. Compare
// ---------------------------------------------------------------------------
{
  const a = figuresOf(stateOf(usage, "ra"));
  const b = figuresOf(stateOf(done, "rb"));
  const c = compareRuns(a, b);
  same(c.rows.map((r) => r.id), ["status", "harness", "model", "duration", "tokens", "input", "output", "cacheRead", "cacheWrite", "cost", "turns", "toolCalls", "toolErrors"], "the figures compared: status, harness, model, duration, tokens by kind, cost, turns, tool calls");
  ok(c.sameAgent && c.rows.every((r) => typeof r.a === "string" && typeof r.b === "string"), "two runs of the same agent, every figure as text");
  const row = (id: string) => c.rows.find((r) => r.id === id)!;
  same([row("status").trend, row("harness").delta, row("model").delta], ["none", "", ""], "status, harness and model are shown side by side, not subtracted");
  ok(row("duration").a === "1m 00s" && row("duration").b === "1m 00s" && row("duration").delta === "same" && row("duration").trend === "same", "equal figures are said to be the same");
  const tokens = row("tokens");
  ok(a.summary.tokenTotal !== b.summary.tokenTotal ? /^[+−]/.test(tokens.delta) && /\(([+−])\d+%\)$/.test(tokens.delta) && tokens.trend !== "same" : tokens.delta === "same", `a difference is B against A, absolute and in percent (${tokens.delta})`);
  same(row("toolCalls").trend, a.summary.toolCalls === b.summary.toolCalls ? "same" : b.summary.toolCalls > a.summary.toolCalls ? "up" : "down", "the trend says which way B went");
  ok(c.tools.length > 0 && c.tools.every((t) => t.aShare >= 0 && t.aShare <= 100 && t.bShare >= 0 && t.bShare <= 100), "the tool mix: every tool either run called, with its share of each run's calls");
  same(c.tools.reduce((n, t) => n + t.a, 0), a.tools.reduce((n, t) => n + t.calls, 0), "… the calls of run A all counted");
  ok(c.tools.every((t, i) => i === 0 || c.tools[i - 1].a + c.tools[i - 1].b >= t.a + t.b), "… the most called first");

  const x = compareRuns(a, figuresOf(stateOf(codexDone, "rc")));
  ok(x.notes.some((n) => n.includes("different harnesses")), "runs of different harnesses are said to count differently");
  const unknownCost = figuresOf(stateOf(done, "ru"));
  unknownCost.summary = { ...unknownCost.summary, cost: "unknown", costUsd: undefined };
  const u = compareRuns(a, unknownCost);
  same([u.rows.find((r) => r.id === "cost")!.delta, u.rows.find((r) => r.id === "cost")!.trend, u.notes.some((n) => n.includes("no cost difference"))], ["", "none", true], "a cost that is unknown or partial gives no difference, and a note says so");
  const liveB = figuresOf(stateOf(traceOf(claudeCodeAdapter, "done.log", null), "rl"), undefined, Date.parse("2026-03-01T09:10:00.000Z"));
  const l = compareRuns(a, liveB);
  ok(l.notes.some((n) => n.includes("still going")) && l.rows.find((r) => r.id === "duration")!.delta === "", "a run that is still going is compared on its figures so far, without a duration difference");
  const other = figuresOf(stateOf(done, "ro"));
  other.summary = { ...other.summary, agent: "Implementer" };
  const d = compareRuns(a, other);
  ok(!d.sameAgent && d.notes[0].includes("different agents"), "runs of different agents can be put side by side, and are said to be so");

  const recs = [
    { id: "r1", agent: "feature-analyst", startedAt: "2026-03-01T09:00:00Z", status: "done" },
    { id: "r2", agent: "feature-analyst", startedAt: "2026-03-02T09:00:00Z", status: "failed" },
    { id: "r3", agent: "implementer", startedAt: "2026-03-03T09:00:00Z", status: "done" },
    { id: "r4", agent: "feature-analyst", startedAt: "2026-03-04T09:00:00Z", status: "done" },
    { id: "r2", agent: "feature-analyst", startedAt: "2026-03-02T09:00:00Z", status: "failed" },
  ];
  same(comparable(recs[0], recs).map((r) => r.id), ["r4", "r2"], "what a run can be compared with: the other runs of the same agent, newest first, each once");
  same(comparable(undefined, recs), [], "a run the list does not know offers none");

  const html = renderToStaticMarkup(createElement(CompareView, { a: { snapshot: snapshotOf(usage, "ended", "ra") }, b: { snapshot: snapshotOf(done, "ended", "rb") } }));
  const words = text(html);
  ok(/<caption class="sr-only">The two runs, figure by figure; the last column is run B against run A<\/caption>/.test(html) && /<th scope="col">B against A<\/th>/.test(html), "compare: a table with a caption and a column for the difference");
  for (const w of ["Duration", "Tokens", "Input tokens", "Output tokens", "Cache read", "Cost", "Turns", "Tool calls", "Failed tool calls", "Tool mix"]) ok(words.includes(w), `compare: shows ${w}`);
  same(count(html, /<tr><th scope="row">/g), c.rows.length + c.tools.length, "compare: a row per figure and per tool");
  ok(/<a href="\/runs\/ra"/.test(html) && /<a href="\/runs\/rb"/.test(html), "compare: each run links to its page");
  ok(count(html, /class="cmp-bar-fill cmp-bar-a" style="width:\d+%"/g) === c.tools.length && /\d+ calls? · \d+%/.test(words), "compare: the tool mix is a bar with its number beside it");
  ok(tokens.trend === "same" || /(more|less): [+−]/.test(words), "compare: a difference is said in words (more / less), not by colour alone");
  const missing = renderToStaticMarkup(createElement(CompareView, { a: { snapshot: snapshotOf(usage, "ended", "ra") }, b: { snapshot: { state: emptyTrace("zz"), connection: "missing" } } }));
  ok(/role="alert"/.test(missing) && text(missing).includes("One of the runs has no trace."), "compare: a run without a trace is said to have none");
  ok(text(renderToStaticMarkup(createElement(CompareView, { a: { snapshot: { state: emptyTrace("ra"), connection: "loading" } }, b: { snapshot: snapshotOf(done, "ended", "rb") } }))).includes("Loading the two traces"), "compare: loading is said");
  const page = renderToStaticMarkup(createElement(ComparePage, { a: "r1", records: recs }));
  ok(/<a href="\/runs\/r1" class="run-back" aria-label="Back to the run">/.test(page) && count(page, /<option value="r[24]"/g) === 2 && !/<option value="r3"/.test(page) && text(page).includes("Choose the run to compare with."), "compare page: the other runs of the same agent to choose from, and the way back to the run");
  ok(text(renderToStaticMarkup(createElement(ComparePage, { a: "r3", records: recs }))).includes("There is no other run of this agent"), "compare page: an agent with one run says so");
}

// ---------------------------------------------------------------------------
// 5. Addresses
// ---------------------------------------------------------------------------
{
  same(parsePath("/runs/compare", "?a=r1&b=r2"), { section: "runs", view: "compare", compare: { a: "r1", b: "r2" } }, "/runs/compare names the two runs");
  same(parsePath("/runs/compare", "?a=r1"), { section: "runs", view: "compare", compare: { a: "r1" } }, "… or one, with the other still to choose");
  same(parsePath("/runs/compare"), { section: "runs", view: "runs" }, "… and without any it is the runs list");
  same([buildPath({ section: "runs", view: "compare", compare: { a: "r1", b: "r2" } }), buildPath({ section: "runs", view: "compare", compare: { a: "r1" } })], ["/runs/compare?a=r1&b=r2", "/runs/compare?a=r1"], "the address is written back the same");
  same(screenOf(parsePath("/runs/compare", "?a=r1&b=r2")!, []), screenOf(parsePath("/runs/r1")!, []), "the compare page is part of the Runs screen");
  same([traceExportUrl("r1"), traceExportUrl("a b", true)], ["/api/runs/r1/trace/export", "/api/runs/a%20b/trace/export?blobs=1"], "the export's address, with the stored payloads on request");
}

console.log(`ui settings + steering: ok — ${checks} checks`);
