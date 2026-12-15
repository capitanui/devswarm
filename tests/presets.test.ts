/**
 * Connector presets and provider breadth.
 *
 *   1. Every preset data file is a valid preset: a valid connector, every
 *      capability in the vocabulary, a usage note per mapped capability, a
 *      provenance marker on every tool name (with the documentation address
 *      when the documentation names it), the secrets it lists.
 *   2. The presets of the documented providers exist, each written for a documented MCP
 *      server; a tracker preset carries the tracker settings that go with it.
 *   3. The validation catches what it is there to catch.
 *   4. The capability vocabulary covers CI, logs, metrics, cloud reads and
 *      tracker transitions, and the core agents that need them declare them
 *      with a missing-capability policy that fits.
 *   5. No core prompt names a CI or observability product, or reaches for one
 *      code host's command-line client to read a build.
 *   6. Reconciling a capability map with a discovered tool list: exact,
 *      closest (with the suggestion), missing; aliases; applying the fixes.
 *   7. A Jira + GitHub + Jenkins + Splunk profile renders every core agent
 *      and command with no unresolved placeholder and no required capability
 *      missing for the lifecycle agents — for the file renderer and for the
 *      inline one.
 *
 * Reads the checkout only; nothing is connected to. Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { useDataDir } from "./data-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "presets-test-"));
// The engine resolves its data directory when it is imported: keep it off any real one.
useDataDir(path.join(tmp, "data"));

const { DEFAULT_CONFIG, connectorFromPreset, readConnectorPreset, stageAgentsOf, validateConfig } = await import("../engine/config.ts");
const { templateStages } = await import("../engine/lifecycle.ts");
const connectors = await import("../engine/connectors.ts");
const { CAPABILITIES, applySuggestions, closestTools, listConnectorPresets, reconcileTools, referencedSecrets, replaceTool, toolNameSimilarity, toolStatus, validateConnectorPreset } = connectors;
const agents = await import("../engine/agents.ts");
const { lintSources, renderAll, FORBIDDEN_LITERALS } = await import("../engine/render.ts");
const { capabilityCheck } = await import("../ui/server/connectors.ts");
const { toolActions, sameAction } = await import("../engine/tool-match.ts");
const { planTrackerSettings } = await import("../engine/tracker-preset.ts");
type SwarmConfig = import("../engine/config.ts").SwarmConfig;
type ConnectorPreset = import("../engine/config.ts").ConnectorPreset;
type ConnectorConfig = import("../engine/config.ts").ConnectorConfig;

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}
const clone = <T>(v: T): T => structuredClone(v);

const CORE_DIR = path.join(REPO, "engine", "connector-presets");
const coreIds = fs.readdirSync(CORE_DIR).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")).sort();
const packsDir = path.join(REPO, "packs");
const packOf = (id: string): string | undefined => (fs.existsSync(packsDir) ? fs.readdirSync(packsDir) : []).find((n) => fs.existsSync(path.join(packsDir, n, "connector-presets", `${id}.json`)));
const all = listConnectorPresets();
const core = all.filter((p) => coreIds.includes(p.id));

// ---------------------------------------------------------------------------
// 1. Every preset is a valid preset
// ---------------------------------------------------------------------------
{
  ok(all.length >= coreIds.length && core.length === coreIds.length, `every data file is a preset (${all.length})`);
  for (const p of all) {
    const pack = packOf(p.id);
    same(validateConnectorPreset(p, pack ? { ownPrefix: `${pack}.` } : {}), [], `preset ${p.id} validates`);
    const secrets = Object.fromEntries(referencedSecrets(p.connector.mcp).secrets.map((s) => [s, "env:X"]));
    same(validateConfig({ ...clone(DEFAULT_CONFIG), connectors: { [p.id]: connectorFromPreset(p) }, secrets } as SwarmConfig), { problems: [], warnings: [] }, `preset ${p.id} is a connector the config schema accepts`);
    for (const cap of Object.keys(p.connector.capabilities)) ok(Object.hasOwn(CAPABILITIES, cap) || (pack && cap.startsWith(`${pack}.`)), `preset ${p.id}: ${cap} is in the vocabulary`);
  }
  for (const p of core) {
    for (const cap of Object.keys(p.connector.capabilities)) ok((p.connector.notes?.[cap] ?? "").length > 20, `preset ${p.id} has a usage note for ${cap}`);
    const mapped = [...new Set(Object.values(p.connector.capabilities).flat())];
    if (p.toolsConfirmed) continue; // the local browser: pinned to one version of its server
    same(Object.keys(p.tools ?? {}).sort(), [...mapped].sort(), `preset ${p.id}: every tool name has a provenance marker, and only those`);
    for (const [tool, info] of Object.entries(p.tools ?? {})) {
      ok(info.provenance === "confirmed-from-docs" || info.provenance === "to-be-confirmed", `preset ${p.id}: ${tool} is confirmed-from-docs or to-be-confirmed`);
      if (info.provenance === "confirmed-from-docs") ok(/^https:\/\//.test(info.source ?? "") && p.server!.docs.includes(info.source!), `preset ${p.id}: ${tool} names the documentation page it comes from`);
    }
    same([p.connector.enabled, p.connector.toolsConfirmed], [false, false], `preset ${p.id} is off and unconfirmed until a test`);
    // No machine in a preset (tests/neutral-lint.test.ts looks through them for company and person names); a placeholder is spelled REPLACE-ME.
    const text = JSON.stringify(p);
    ok(!/\/Users\//i.test(text), `preset ${p.id} names no machine`);
    ok(!/"(?:Authorization|[A-Z_]*(?:TOKEN|PASSWORD|KEY))":"(?!\$\{secret:|Bearer \$\{secret:|Basic \$\{secret:)[^"]/.test(text.replace(/"AWS_API_MCP_PROFILE_NAME":"[^"]*"/, "")), `preset ${p.id} holds no credential, only references`);
  }
}

// ---------------------------------------------------------------------------
// 2. The documented providers
// ---------------------------------------------------------------------------
{
  const byId = (id: string): ConnectorPreset => readConnectorPreset(id);
  const WANTED: Record<string, { kind: string; caps: string[] }> = {
    jira: { kind: "tracker", caps: ["tracker.issue.get", "tracker.issue.list", "tracker.issue.create", "tracker.issue.update", "tracker.issue.transition", "tracker.status.list", "tracker.comment.create"] },
    linear: { kind: "tracker", caps: ["tracker.issue.get", "tracker.issue.list", "tracker.issue.create", "tracker.issue.update", "tracker.status.list", "tracker.comment.create"] },
    github: { kind: "codehost", caps: ["codehost.pr.read", "codehost.pr.search", "codehost.pr.create", "codehost.pr.update", "codehost.pr.review", "codehost.code.read", "ci.runs.read", "ci.logs.read", "ci.rerun"] },
    gitlab: { kind: "codehost", caps: ["codehost.pr.read", "codehost.pr.search", "codehost.pr.create", "codehost.code.read", "ci.runs.read", "ci.logs.read", "ci.rerun"] },
    jenkins: { kind: "ci", caps: ["ci.runs.read", "ci.logs.read", "ci.rerun"] },
    "github-actions": { kind: "ci", caps: ["ci.runs.read", "ci.logs.read", "ci.rerun"] },
    splunk: { kind: "observability", caps: ["logs.query", "logs.schema"] },
    grafana: { kind: "observability", caps: ["logs.query", "metrics.query", "dashboards.read"] },
    opensearch: { kind: "observability", caps: ["logs.query", "logs.schema"] },
    elasticsearch: { kind: "observability", caps: ["logs.query", "logs.schema"] },
    "aws-cloudwatch": { kind: "observability", caps: ["logs.query", "metrics.query"] },
    aws: { kind: "cloud", caps: ["cloud.resources.read"] },
  };
  for (const [id, want] of Object.entries(WANTED)) {
    const p = byId(id);
    same(p.connector.kind, want.kind, `preset ${id} is a ${want.kind} connector`);
    for (const cap of want.caps) ok(Object.hasOwn(p.connector.capabilities, cap), `preset ${id} maps ${cap}`);
    ok(p.server && p.server.name.length > 3 && p.server.docs.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(p.server.checked ?? ""), `preset ${id} names the MCP server it is written for, its documentation and when it was read`);
    ok((p.setup ?? []).length > 0, `preset ${id} says how to set it up`);
    ok(Object.values(p.tools ?? {}).some((t) => t.provenance === "confirmed-from-docs") || Object.values(p.tools ?? {}).every((t) => t.provenance === "to-be-confirmed"), `preset ${id} marks its tool names`);
  }
  // Where the documentation does not name the tools, the preset says so instead of claiming it.
  ok(Object.values(byId("linear").tools!).every((t) => t.provenance === "to-be-confirmed"), "a server whose documentation lists no tool names has every name to be confirmed");
  ok(Object.values(byId("jenkins").tools!).every((t) => t.provenance === "confirmed-from-docs"), "a server whose documentation lists them has them confirmed from it");

  const generic = byId("generic-mcp");
  same([generic.connector.kind, generic.connector.capabilities, generic.tools, generic.connector.enabled], ["generic", {}, {}, false], "the generic preset maps nothing and is off");
  ok((generic.setup ?? []).length >= 3, "… and says how to fill it in");

  // What a preset says about its own usage: the idioms the agents need.
  const note = (id: string, cap: string): string => byId(id).connector.notes?.[cap] ?? "";
  ok(/JQL/.test(note("jira", "tracker.issue.list")) && /currentUser\(\)/.test(note("jira", "tracker.issue.list")) && /statusCategory/.test(note("jira", "tracker.issue.list")) && /page/i.test(note("jira", "tracker.issue.list")), "Jira: the query language, assigned to me, status categories, paging");
  ok(/transition/i.test(note("jira", "tracker.issue.transition")) && /tracker\.issue\.transition/.test(note("jira", "tracker.issue.update")) && /transitions/i.test(note("jira", "tracker.status.list")), "Jira: a status change is a transition, not an edit");
  ok(/"me"/.test(note("linear", "tracker.issue.list")) && /cursor/.test(note("linear", "tracker.issue.list")) && /status name/.test(note("linear", "tracker.issue.update")) && /no transitions/i.test(note("linear", "tracker.issue.update")), "Linear: filters, assigned to me, cursor paging, a status is set by name");
  ok(/SPL/.test(note("splunk", "logs.query")) && /index=/.test(note("splunk", "logs.query")) && /earliest=/.test(note("splunk", "logs.query")), "Splunk: the search language, the index and the time range");
  ok(/LogQL/.test(note("grafana", "logs.query")) && /PromQL/.test(note("grafana", "metrics.query")), "Grafana: the two query languages");
  ok(/query_dsl/.test(note("opensearch", "logs.query")) && /search_after/.test(note("opensearch", "logs.query")), "OpenSearch: the query body and how to page");
  ok(/Logs Insights/.test(note("aws-cloudwatch", "logs.query")) && /query id/.test(note("aws-cloudwatch", "logs.query")) && /namespace/.test(note("aws-cloudwatch", "metrics.query")), "CloudWatch: the query language, the asynchronous query, how a metric is named");
  ok(/nextCursor/.test(note("jenkins", "ci.logs.read")) && /full path/.test(note("jenkins", "ci.runs.read")), "Jenkins: how a job is named and how a log pages");
  ok(/failed_only/.test(note("github", "ci.logs.read")) && /get_check_runs/.test(note("github", "codehost.pr.read")), "GitHub: failed job logs and the checks of a pull request");

  // Tracker settings that go with a tracker preset.
  const jira = byId("jira").settings!.tracker!;
  const asConfig = (tracker: Record<string, unknown>): SwarmConfig => ({ ...clone(DEFAULT_CONFIG), tracker: { ...clone(DEFAULT_CONFIG.tracker), ...tracker } }) as SwarmConfig;
  same(validateConfig(asConfig(jira)).problems, [], "the Jira tracker settings are valid config");
  same(Object.keys(jira.statusCategories!).sort(), ["completed", "started", "unstarted"], "Jira's three status categories map to three of the neutral ones");
  same([jira.statusCategories!.unstarted![0], jira.statusCategories!.started![0], jira.statusCategories!.completed![0]], ["new", "indeterminate", "done"], "… by the keys the tracker reports");
  ok(Object.values(jira.statusMap!).every((t) => typeof t === "object" && !!t.transition && !!t.status), "the Jira status map is made of transitions, each with the status it ends in");
  ok(new RegExp(`^(?:${jira.keyPattern})$`).test("SHOP_2-17") && /\{key\}/.test(jira.issueUrlTemplate!) && /\/browse\//.test(jira.issueUrlTemplate!), "… with a key pattern and an issue address template");
  const linear = byId("linear").settings!.tracker!;
  same(validateConfig(asConfig(linear)).problems, [], "the Linear tracker settings are valid config");
  ok(Object.values(linear.statusMap!).every((t) => typeof t === "string"), "the Linear status map is made of status names");
  ok(byId("github").settings === undefined, "a preset that is not a tracker brings no tracker settings");
}

// ---------------------------------------------------------------------------
// 3. The validation catches what it is there to catch
// ---------------------------------------------------------------------------
{
  const base = readConnectorPreset("jenkins");
  const broken = (mutate: (p: any) => void, re: RegExp, what: string): void => {
    const p = clone(base) as any;
    mutate(p);
    const found = validateConnectorPreset(p);
    ok(found.some((x) => re.test(x)), `${what} (${found.join("; ") || "nothing reported"})`);
  };
  broken((p) => delete p.tools.getBuildLog, /"getBuildLog" needs a provenance marker/, "a tool name without a provenance marker");
  broken((p) => (p.tools.getBuildLog = { provenance: "sure" }), /needs a provenance marker/, "a marker that is not one of the two");
  broken((p) => delete p.tools.getBuildLog.source, /needs the address of the page/, "confirmed-from-docs without the page");
  broken((p) => (p.tools.getBuildLog.source = "https://elsewhere.example/doc"), /not among "server.docs"/, "a source the preset's documentation list does not hold");
  broken((p) => (p.tools.extra = { provenance: "to-be-confirmed" }), /"extra", which no capability maps/, "a marker for a tool nothing maps");
  broken((p) => (p.connector.capabilities["ci.unknown.thing"] = ["getJob"]), /not in the vocabulary/, "a capability outside the vocabulary");
  broken((p) => (p.connector.notes["logs.query"] = "x"), /usage note for "logs.query"/, "a usage note for a capability it does not map");
  broken((p) => (p.secrets = []), /"secrets" must list exactly/, "a secret the MCP entry refers to and the preset does not list");
  broken((p) => delete p.server, /needs "server"/, "a template without the server it is written for");
  broken((p) => (p.server.docs = []), /"server.docs" needs/, "a template without documentation");
  broken((p) => (p.settings = { tracker: { provider: "x" } }), /tracker settings belong to a tracker preset/, "tracker settings on a preset that is not a tracker");
  broken((p) => (p.connector.mcp.headers.Authorization = "Bearer pasted-token-0123456789"), /credential/, "a credential written into the preset");
  same(validateConnectorPreset(readConnectorPreset("jira"), {}).length, 0, "(the unbroken ones pass)");
}

// ---------------------------------------------------------------------------
// 4. Vocabulary, and the agents that need it
// ---------------------------------------------------------------------------
const sources = agents.loadSources(REPO, { packs: [] });
const agent = (id: string) => {
  const def = sources.agents.find((a: any) => a.id === id);
  assert.ok(def, `agent ${id} exists`);
  return def!;
};
{
  for (const cap of ["ci.runs.read", "ci.logs.read", "ci.rerun", "ci.runs.trigger", "logs.query", "logs.schema", "metrics.query", "metrics.schema", "alerts.read", "cloud.resources.read", "tracker.issue.update", "tracker.issue.transition", "tracker.status.list"]) {
    ok(Object.hasOwn(CAPABILITIES, cap), `${cap} is in the vocabulary`);
  }
  same([CAPABILITIES["ci.runs.read"].kind, CAPABILITIES["logs.query"].kind, CAPABILITIES["metrics.query"].kind, CAPABILITIES["cloud.resources.read"].kind, CAPABILITIES["tracker.issue.transition"].kind], ["ci", "observability", "observability", "cloud", "tracker"], "… under the kind of connector that provides each");
  same([CAPABILITIES["ci.rerun"].write, CAPABILITIES["tracker.issue.transition"].write, CAPABILITIES["ci.logs.read"].write, CAPABILITIES["cloud.resources.read"].write], [true, true, undefined, undefined], "re-running a build and a transition are writes; reads are not");
  ok(!Object.values(CAPABILITIES).some((c: any) => /Jira|Linear|GitHub|GitLab|Jenkins|Splunk|Grafana|CloudWatch/.test(c.description)), "the vocabulary names no product");

  const caps = (id: string) => agent(id).capabilities;
  const has = (id: string, list: "required" | "optional", cap: string): boolean => caps(id)[list].flatMap(agents.capabilityAlternatives).includes(cap);
  for (const cap of ["ci.runs.read", "ci.logs.read", "ci.rerun"]) ok(has("pr-doctor", "optional", cap), `pr-doctor may use ${cap}`);
  same(agent("pr-doctor").onMissing, "block", "pr-doctor still needs the code host, and nothing of CI, to run");
  ok(!caps("pr-doctor").required.some((c: string) => c.startsWith("ci.")), "… CI is optional for it: without it the checks themselves and a local reproduction are what it has");
  same([caps("metrics-analyst").required, agent("metrics-analyst").onMissing], [["logs.query|metrics.query"], "skip-stage"], "metrics-analyst needs logs or metrics; without either its stage is skipped");
  for (const cap of ["alerts.read", "cloud.resources.read", "dashboards.read"]) ok(has("metrics-analyst", "optional", cap), `metrics-analyst may use ${cap}`);
  same([caps("release-tester").required, agent("release-tester").onMissing], [[], "degrade"], "release-tester runs with whatever is connected");
  for (const cap of ["logs.query", "metrics.query", "ci.runs.read", "ci.logs.read"]) ok(has("release-tester", "optional", cap), `release-tester may use ${cap}`);
  same([caps("testing-agent").required, agent("testing-agent").onMissing], [[], "degrade"], "testing-agent runs with whatever is connected");
  for (const cap of ["logs.query", "ci.runs.read", "ci.logs.read"]) ok(has("testing-agent", "optional", cap), `testing-agent may use ${cap}`);
  same([caps("tracker-sync").required, agent("tracker-sync").onMissing], [["tracker.issue.get", "tracker.issue.update|tracker.issue.transition"], "block"], "tracker-sync needs to read an issue and to change it, by an edit or by a transition");
  ok(has("tracker-sync", "optional", "tracker.status.list"), "… and lists statuses or transitions when it can");
  ok(has("pr-sync", "optional", "tracker.issue.transition") && has("pr-sync", "optional", "tracker.issue.update") && has("pr-sync", "required", "codehost.pr.read"), "pr-sync needs the code host and may write the tracker either way");
  for (const id of ["feature-analyst", "pr-manager"]) ok(has(id, "optional", "tracker.issue.transition"), `${id} may perform a transition`);

  // The policy holds in the gate: one connector that only transitions is enough for the tracker write-backs.
  const connectorOf = (capabilities: Record<string, string[]>): ConnectorConfig => ({ kind: "tracker", provider: "t", enabled: true, mcp: { transport: "http", url: "https://mcp.example.test/mcp" }, capabilities });
  const gate = (id: string, c: Record<string, ConnectorConfig>) => agents.capabilityGate(agent(id), { connectors: c }).action;
  same(gate("tracker-sync", { t: connectorOf({ "tracker.issue.get": ["get"], "tracker.issue.transition": ["move"] }) }), "run", "a tracker that only moves by transition");
  same(gate("tracker-sync", { t: connectorOf({ "tracker.issue.get": ["get"], "tracker.issue.update": ["save"] }) }), "run", "a tracker that sets a status by name");
  same(gate("tracker-sync", { t: connectorOf({ "tracker.issue.get": ["get"] }) }), "block", "a tracker that cannot be changed");
  same([gate("metrics-analyst", {}), gate("release-tester", {}), gate("testing-agent", {})], ["skip", "run", "run"], "with nothing connected: skip, degrade, degrade");
}

// ---------------------------------------------------------------------------
// 5. No product in a core prompt
// ---------------------------------------------------------------------------
{
  same(lintSources(sources, REPO), [], "the core sources pass the lint");
  const caught = (line: string): string[] => FORBIDDEN_LITERALS.filter((l: any) => l.re.test(line)).map((l: any) => l.what);
  ok(caught("read the Jenkins console").includes("a CI product") && caught("for GitHub Actions, find the run id").includes("a CI product"), "the lint catches a CI product");
  ok(caught("query Splunk").includes("an observability product") && caught('{"tool":"elasticsearch_search"}').includes("an observability product") && caught("a PromQL query").includes("an observability product"), "… an observability product or its query language");
  ok(caught("`gh run view <id> --log-failed`").includes("a command of one code host's command-line client"), "… and a command of one host's client");
  same(caught("read the failed job's log with `ci.logs.read` and query `logs.query`"), [], "… and not the capabilities");
  for (const a of sources.agents) {
    ok(!/\{\{cli:(?:ci|failedJobLog|rerunFailed|repoClone)\}\}/.test(a.raw), `${a.id} has no command-line hint for CI`);
  }
  const doctor = agent("pr-doctor").body;
  ok(/`ci\.runs\.read`/.test(doctor) && /`ci\.logs\.read`/.test(doctor) && /`ci\.rerun`/.test(doctor), "pr-doctor names the CI capabilities");
  ok(/With no CI capability connected/.test(doctor) && /not connected → leave the re-run to the user/.test(doctor), "… with what to do when none is connected");
  ok(/No particular (?:monitoring )?product is assumed/.test(agent("metrics-analyst").body), "the observability agent says no product is assumed");
  for (const id of ["tracker-sync", "pr-sync"]) ok(/`tracker\.issue\.transition`/.test(agent(id).body) && /`tracker\.status\.list`/.test(agent(id).body), `${id} performs a transition through the capability`);
}

// ---------------------------------------------------------------------------
// 6. Reconciling a map with the discovered tools
// ---------------------------------------------------------------------------
{
  same(toolNameSimilarity("get_issue", "getIssue"), 1, "two spellings of the same words are the same name");
  ok(toolNameSimilarity("get_issue", "jira_get_issue") > toolNameSimilarity("get_issue", "jira_get_issues_development_info"), "a name whose words are all there beats a longer one");
  ok(toolNameSimilarity("get_issue", "list_dashboards") < 0.2, "unrelated names are unlike");
  same(toolNameSimilarity("", "x"), 0, "an empty name is like nothing");

  const discovered = ["jira_get_issue", "jira_search", "jira_transition_issue", "jira_get_transitions", "jira_update_issue", "jira_get_issues_development_info"];
  const map = { "tracker.issue.get": ["get_issue"], "tracker.issue.list": ["search_issues"], "tracker.issue.update": ["jira_update_issue", "transition_issue"], "tracker.status.list": ["list_statuses"] };
  const r = reconcileTools(map, discovered);
  same(r.map((x) => [x.capability, x.tool, x.match, x.suggestion]), [
    ["tracker.issue.get", "get_issue", "closest", "jira_get_issue"],
    ["tracker.issue.list", "search_issues", "missing", undefined],
    ["tracker.issue.update", "jira_update_issue", "exact", undefined],
    ["tracker.issue.update", "transition_issue", "closest", "jira_transition_issue"],
    ["tracker.status.list", "list_statuses", "missing", undefined],
  ], "each mapped name: exact, closest with its suggestion, or missing — in map order");
  ok(r[1].alternatives!.includes("jira_search"), "a missing name still offers the nearest tools to choose from");
  ok(r[0].score! >= 0.5 && r[0].score! < 1, "a suggestion carries how alike the names are");
  same(reconcileTools(map, discovered), r, "the result is the same on every call");
  same(reconcileTools(map, []).map((x) => x.match), ["missing", "missing", "missing", "missing", "missing"], "a server with no tools: everything is missing");
  same(reconcileTools({}, discovered), [], "an empty map: nothing to reconcile");
  same(reconcileTools({ a: ["getIssue"] }, ["get_issue"])[0], { capability: "a", tool: "getIssue", match: "closest", suggestion: "get_issue", score: 1 }, "another spelling of a discovered tool is suggested, not accepted: the server's spelling is what a call needs");
  same(reconcileTools({ a: ["db_list"] }, ["db2_list"], { aliases: { db_: "db2_" } })[0].match, "exact", "a tool under the connector's other prefix counts as there");
  same(reconcileTools({ a: ["db2_list"] }, ["db_list"], { aliases: { db_: "db2_" } })[0].match, "exact", "… in either direction");
  same(reconcileTools({ a: ["get_issue", "get_issues"] }, ["get_issue"])[1].suggestion, undefined, "a name the capability already maps is not suggested a second time");
  same(closestTools("run_query", ["run_search", "list_indexes", "run_query_async"], 2).map((c) => c.tool), ["run_query_async", "run_search"], "the nearest tools, best first");

  // A name that differs only in its verb is the most alike and the wrong replacement: a read must not become a merge or a delete.
  same([toolActions("get_merge_request"), toolActions("accept_merge_request"), toolActions("pull_request_read"), toolActions("create_or_update_file"), toolActions("issues")], [["read", "merge"], ["merge"], ["read"], ["create", "update"], []], "what a tool does is read from the verbs of its name, the leading one first");
  ok(sameAction("get_issue", "issue_read") && sameAction("list_runs", "searchRuns") && !sameAction("get_issue", "delete_issue") && !sameAction("update_file", "create_or_update_file") && !sameAction("get_issue", "get_or_delete_issue") && sameAction("get_merge_request", "list_merge_requests"), "verbs that mean the same count as the same action; others do not");
  ok(toolNameSimilarity("get_merge_request", "accept_merge_request") >= 0.5 && toolNameSimilarity("jira_get_issue", "jira_delete_issue") >= 0.5, "(such names are alike enough to pass the threshold on words alone)");
  const unsafe: Array<[Record<string, string[]>, string[]]> = [
    [{ "codehost.pr.read": ["get_merge_request"] }, ["accept_merge_request", "save_merge_request"]],
    [{ "tracker.issue.get": ["jira_get_issue"], "tracker.issue.update": ["jira_update_issue"] }, ["jira_delete_issue", "jira_search", "jira_batch_create_issues"]],
    [{ "codehost.pr.update": ["update_pull_request"] }, ["pull_request_read", "merge_pull_request", "create_pull_request", "list_pull_requests"]],
    [{ "ci.runs.read": ["get_build"] }, ["trigger_build", "delete_build", "cancel_build", "rebuild_build"]],
    [{ "tracker.issue.list": ["issues"] }, ["nuke_issues"]],
  ];
  for (const [caps, tools] of unsafe) {
    const rec = reconcileTools(caps, tools);
    const what = Object.values(caps).flat().join(", ");
    same(rec.map((x) => [x.match, x.suggestion]), rec.map(() => ["missing", undefined]), `${what}: a tool that does something else is not suggested`);
    for (const x of rec) ok((x.alternatives ?? []).every((t) => sameAction(x.tool, t)), `${x.tool}: … nor offered as an alternative a click applies`);
    same(applySuggestions(caps, rec), caps, `${what}: the bulk fix leaves the map as it is`);
  }
  same(reconcileTools({ "tracker.issue.get": ["jira_get_issue"] }, ["jira_delete_issue", "jira_search"])[0].alternatives, ["jira_search"], "another tool that reads stays among the alternatives");
  same(reconcileTools({ a: ["get_pull_request"], b: ["get_merge_request"] }, ["pull_request_read", "accept_merge_request", "list_merge_requests"]).map((x) => x.suggestion), ["pull_request_read", "list_merge_requests"], "a tool that does the same under other words is still suggested");
  // The bulk fix does not trust a reconciliation it is handed (an older server's answer): an unsafe suggestion in it is skipped.
  same(applySuggestions({ a: ["get_merge_request"], b: ["getIssue"] }, [
    { capability: "a", tool: "get_merge_request", match: "closest", suggestion: "accept_merge_request", score: 0.606 },
    { capability: "b", tool: "getIssue", match: "closest", suggestion: "get_issue", score: 1 },
  ]), { a: ["get_merge_request"], b: ["get_issue"] }, "the bulk fix applies only suggestions that do what the mapped name does");
  same(capabilityCheck({ ...connectorFromPreset(readConnectorPreset("gitlab")), capabilities: { "codehost.pr.read": ["get_merge_request"] } }, ["accept_merge_request", "save_merge_request"]).reconcile.map((x: any) => [x.match, x.suggestion]), [["missing", undefined]], "the server's test answer follows the same rule");

  const fixed = applySuggestions(map, r);
  same(fixed, { "tracker.issue.get": ["jira_get_issue"], "tracker.issue.list": ["search_issues"], "tracker.issue.update": ["jira_update_issue", "jira_transition_issue"], "tracker.status.list": ["list_statuses"] }, "applying the suggestions replaces the close names and leaves the missing ones");
  same(map["tracker.issue.get"], ["get_issue"], "… without changing the map it was given");
  same(replaceTool(fixed, "tracker.issue.list", "search_issues", "jira_search")["tracker.issue.list"], ["jira_search"], "one name is replaced by a chosen tool");
  same(Object.keys(replaceTool(fixed, "tracker.status.list", "list_statuses")), ["tracker.issue.get", "tracker.issue.list", "tracker.issue.update"], "removing a capability's only tool removes the capability");
  same(replaceTool({ a: ["x", "y"] }, "a", "x", "y"), { a: ["y"] }, "a replacement the capability already has is not listed twice");
  const done = replaceTool(replaceTool(fixed, "tracker.issue.list", "search_issues", "jira_search"), "tracker.status.list", "list_statuses", "jira_get_transitions");
  ok(reconcileTools(done, discovered).every((x) => x.match === "exact"), "after the fixes every mapped tool is on the server");

  // How a name is shown: by the preset's marker before a test, by the server's list after.
  const prov = { a: { provenance: "confirmed-from-docs" as const }, b: { provenance: "to-be-confirmed" as const } };
  same([toolStatus("a", prov), toolStatus("b", prov), toolStatus("c", prov), toolStatus("a", undefined)], ["confirmed-from-docs", "to-be-confirmed", "unverified", "unverified"], "before a test: the preset's marker, or unverified");
  same([toolStatus("a", prov, ["a"]), toolStatus("b", prov, ["a"]), toolStatus("constructor", prov)], ["on-server", "not-on-server", "unverified"], "after a test: on the server or not, whatever the marker said");

  // The server's test answer carries the same reconciliation: a preset against a server that names its tools differently.
  const jenkins = connectorFromPreset(readConnectorPreset("jenkins"));
  const check = capabilityCheck(jenkins, ["get_job", "get_jobs", "get_build", "get_build_log", "search_build_log", "trigger_build", "who_am_i"]);
  same(check.unknownTools.length, check.reconcile.filter((x: any) => x.match !== "exact").length, "the test answer lists every mapped name the server lacks");
  same(check.reconcile.filter((x: any) => x.match === "closest").map((x: any) => [x.tool, x.suggestion]), [["getJobs", "get_jobs"], ["getJob", "get_job"], ["getBuild", "get_build"], ["getBuildLog", "get_build_log"], ["searchBuildLog", "search_build_log"], ["triggerBuild", "trigger_build"]], "… with the server's own spelling as the suggestion for each");
  same(check.unmappedTools, ["get_job", "get_jobs", "get_build", "get_build_log", "search_build_log", "trigger_build", "who_am_i"], "… and the tools nothing maps");
  const after = capabilityCheck({ ...jenkins, capabilities: applySuggestions(jenkins.capabilities, check.reconcile) }, ["get_job", "get_jobs", "get_build", "get_build_log", "search_build_log", "trigger_build", "who_am_i"]);
  same(after.unknownTools.map((u: any) => u.tool).sort(), ["findJobsWithScmUrl", "getBuildScm", "getTestResults", "rebuildBuild"], "one click fixes the close names; what the server does not have at all stays flagged");
  same(capabilityCheck(jenkins, Object.keys(readConnectorPreset("jenkins").tools!)).unknownTools, [], "against the documented server the preset matches as it is");
}

// ---------------------------------------------------------------------------
// 7. A Jira + GitHub + Jenkins + Splunk profile renders
// ---------------------------------------------------------------------------
{
  const use = (id: string, change: (c: ConnectorConfig) => void = () => undefined): ConnectorConfig => {
    const c = { ...connectorFromPreset(readConnectorPreset(id)), enabled: true };
    change(c);
    return c;
  };
  const jiraSettings = readConnectorPreset("jira").settings!.tracker!;
  const cfg: SwarmConfig = {
    ...clone(DEFAULT_CONFIG),
    identity: { codeHostLogin: "ada", trackerUser: "ada@shop.example" },
    // The lifecycle with every stage, so every stage agent is checked against the presets.
    workflow: { template: "full", stages: templateStages("full") },
    // The pull-request list is switched on here: its agents use the code host and the CI connectors too.
    modules: { ...clone(DEFAULT_CONFIG.modules), myPullRequests: { enabled: true } },
    // The preset's tracker settings as "Apply These Tracker Settings" writes them on a fresh install, and the site's own address.
    tracker: { ...(planTrackerSettings(clone(DEFAULT_CONFIG.tracker) as any, clone(jiraSettings) as any).tracker as any), team: "SHOP", issueUrlTemplate: "https://shop.atlassian.example/browse/{key}" },
    codeHost: { provider: "github", org: "shop" },
    projects: [{ name: "web", repo: "shop/web", defaultBranch: "main", build: "npm run build", test: "npm test" }],
    connectors: {
      jira: use("jira", (c) => void (c.mcp!.env = { ...c.mcp!.env, JIRA_URL: "https://shop.atlassian.example", JIRA_USERNAME: "ada@shop.example" })),
      // Builds run on Jenkins here, so the code host's connector gives up its own CI tools (as its setup note says).
      github: use("github", (c) => {
        for (const cap of Object.keys(c.capabilities)) if (cap.startsWith("ci.")) delete c.capabilities[cap];
        for (const cap of Object.keys(c.notes ?? {})) if (cap.startsWith("ci.")) delete c.notes![cap];
        c.mcp!.headers = { ...c.mcp!.headers, "X-MCP-Toolsets": "context,repos,issues,pull_requests" };
      }),
      jenkins: use("jenkins", (c) => void (c.mcp!.url = "https://ci.shop.example/mcp-server/mcp")),
      splunk: use("splunk", (c) => void (c.mcp!.url = "https://splunk.shop.example:8089/services/mcp")),
    },
    secrets: { jira: "env:JIRA_TOKEN", github: "env:GH_TOKEN", jenkins: "env:JENKINS_BASIC", splunk: "env:SPLUNK_TOKEN" },
  } as SwarmConfig;
  same(validateConfig(cfg), { problems: [], warnings: [] }, "the profile is valid config");

  const out = renderAll({ root: REPO, config: cfg, configRoot: tmp, dryRun: true });
  same(out.problems, [], "the profile renders without a problem");
  const inProfile = agents.loadSources(REPO, cfg);
  same(out.files.length, inProfile.agents.length + inProfile.commands.length - out.notInWorkflow.length, "every agent and command of the profile is rendered — but for the agents of stages its workflow does not have");
  ok(inProfile.agents.length >= 15 && inProfile.commands.length >= 5, `… the core ones (${inProfile.agents.length} agents, ${inProfile.commands.length} commands)`);
  for (const f of out.files) {
    ok(!/\{\{[^{}\n]*\}\}/.test(f.content), `${f.file} has no unresolved placeholder`);
    ok(!/<[a-z -]+ not configured>/.test(f.content.replace(/<ephemeral test-environment provider not configured>/g, "")), `${f.file} has no value left unset`);
  }
  const rendered = (id: string) => out.files.find((f) => f.id === id && f.rendered)!;

  // The lifecycle agents (every stage's agent), the jobs that keep the tracker and the pull requests in step, and the agents of the pull-request list.
  const lifecycle = [...new Set([...Object.values(stageAgentsOf(cfg)), "tracker-discovery", "tracker-sync", "pr-sync", "pr-doctor", "pr-conflict-monitor", "task-tracker-creator", "my-prs-sync", "my-prs-status"])];
  same([...new Set(Object.values(stageAgentsOf(cfg)))].sort(), ["code-reviewer", "feature-analyst", "feature-implementer", "metrics-analyst", "pr-manager", "release-tester", "testing-agent"], "the stage agents are the core ones");
  for (const id of lifecycle) {
    same(rendered(id).rendered!.missingRequired, [], `${id}: no required capability is missing`);
    same(agents.capabilityGate(agent(id), cfg).action, "run", `${id} may run`);
  }

  // Each agent got the tools of the right server, under the harness's naming, with the connector's usage note.
  const doctor = rendered("pr-doctor");
  ok(["mcp__jenkins__getBuildLog", "mcp__jenkins__getBuild", "mcp__jenkins__rebuildBuild", "mcp__github__pull_request_read"].every((t) => doctor.tools!.includes(t)), "pr-doctor: the builds from Jenkins, the pull request from GitHub");
  ok(!doctor.tools!.some((t) => /actions_|get_job_logs|triggerBuild/.test(t)), "… not the code host's CI tools, and not the tool that starts a new build");
  ok(/How to use it here: The log tool pages with `skip` and `limit`/.test(doctor.content), "… with Jenkins' usage note in the prompt");
  const sync = rendered("tracker-sync");
  same(sync.tools!.filter((t) => t.startsWith("mcp__")), ["mcp__jira__jira_get_issue", "mcp__jira__jira_update_issue", "mcp__jira__jira_transition_issue", "mcp__jira__jira_get_transitions"], "tracker-sync: read, edit, transition, list the transitions — nothing else of the tracker");
  ok(/Status changes are transitions/.test(sync.content) && !/Not connected here/.test(sync.content), "… with the transition recipe, and nothing reported as not connected");
  // The preset maps the stages its workflow has a status for; a stage it leaves out is said to leave the issue alone, not reported as unset.
  same(Object.keys(cfg.tracker.statusMap!), ["analyzing", "implementing", "in_review", "done"], "the preset's status map covers the work, the review and the end");
  ok(/here: none — this stage is not mapped, so the issue stays in the status it has/.test(rendered("pr-manager").content), "pr-manager: a stage with no entry leaves the tracker alone");
  const withTesting = renderAll({ root: REPO, config: { ...cfg, tracker: { ...cfg.tracker, statusMap: { ...cfg.tracker.statusMap, testing: { transition: "Ready for test", status: "In Test" } } } }, configRoot: tmp, dryRun: true });
  ok(/here: transition "?Ready for test/.test(withTesting.files.find((f) => f.id === "pr-manager")!.content), "… and a team's own entry for it is rendered as the transition");
  const metrics = rendered("metrics-analyst");
  ok(metrics.tools!.includes("mcp__splunk__splunk_run_query") && /The query is SPL/.test(metrics.content), "metrics-analyst: Splunk, with its query language");
  same(metrics.rendered!.missingOptional.sort(), ["cloud.resources.read", "dashboards.read", "metrics.schema"], "… and what this profile does not connect is listed as not connected");
  ok(/Not connected here: .*`dashboards\.read`/.test(metrics.content), "… in the prompt too");
  ok(rendered("feature-analyst").tools!.includes("mcp__jira__jira_get_issue") && rendered("tracker-discovery").tools!.includes("mcp__jira__jira_search"), "the analyst and discovery read the tracker");
  ok(/assignee = currentUser\(\)/.test(rendered("tracker-discovery").content), "discovery is told how \"assigned to me\" is asked here");
  // No rendered prompt of this profile names a product it does not have.
  for (const f of out.files) ok(!/\bLinear\b|\bGitLab\b|Grafana|CloudWatch|OpenSearch/.test(f.content), `${f.file} names no product outside the profile`);

  // The inline renderer (a harness without agent files) gives the same result in the neutral tool naming.
  for (const id of lifecycle) {
    const { prompt, rendered: r } = agents.renderInlinePrompt(agent(id), { root: REPO, config: cfg, configRoot: tmp });
    same([r.problems, r.missingRequired], [[], []], `${id} renders inline`);
    ok(!/\{\{[^{}\n]*\}\}/.test(prompt), `${id}: the inline prompt has no unresolved placeholder`);
  }
  ok(agents.renderInlinePrompt(agent("pr-doctor"), { root: REPO, config: cfg, configRoot: tmp }).prompt.includes("`jenkins/getBuildLog`"), "… with tools named <connector>/<tool>");

  // The same agents with no CI and no observability connected: the lifecycle still runs, the metrics stage is skipped.
  const bare: SwarmConfig = { ...cfg, connectors: { jira: cfg.connectors.jira, github: cfg.connectors.github } };
  const bareOut = renderAll({ root: REPO, config: bare, configRoot: tmp, dryRun: true });
  same(bareOut.problems, [], "a profile without CI and observability renders too");
  ok(/Not connected here: .*`ci\.runs\.read`.*`ci\.logs\.read`.*`ci\.rerun`/.test(bareOut.files.find((f) => f.id === "pr-doctor")!.content), "pr-doctor is told CI is not connected");
  same([agents.capabilityGate(agent("pr-doctor"), bare).action, agents.capabilityGate(agent("metrics-analyst"), bare).action, agents.capabilityGate(agent("testing-agent"), bare).action], ["run", "skip", "run"], "… it still runs; the metrics stage is skipped; testing degrades");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`presets: ok — ${checks} checks, ${all.length} presets`);
