/**
 * Settings and first-run onboarding:
 *
 *   1. sections: reading, validated writing, field-level errors, which file a
 *      value lands in, what needs a restart;
 *   2. secrets are write-only: no section, export, listing or audit entry
 *      returns a value or a reference;
 *   3. profile export holds no secret and no absolute path, and re-imports to
 *      an equal config; import keeps the local file and asks before a stdio
 *      command;
 *   4. onboarding status for a fresh, a partial and a complete config;
 *   5. stdio connectors: the exact argv has to be confirmed before one is
 *      saved or a draft is started;
 *   6. the audit log: one entry per settings mutation, with paths and no values
 *      (through the real routes, on a Fastify instance that binds no port);
 *   7. harness detection with stub binaries — no run is launched;
 *   8. portability helpers: data directory, client port, autostart units,
 *      desktop notifications per platform.
 *
 * Stub `claude` and `codex` executables are the only harness CLIs on PATH.
 * Nothing here opens a network connection or binds a port.
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { dataDir } from "./data-dir.ts";
import Fastify from "../ui/server/node_modules/fastify/fastify.js";

import { DEFAULT_CONFIG, configPaths, dataDirEnv, isMachinePath, loadConfig, loadConfigDetailed, saveConfig, swarmRoot, type ConnectorConfig, type SwarmConfig } from "../engine/config.ts";
import { templateStages, resolveLifecycle } from "../engine/lifecycle.ts";
import { devClientPort, devClientUrl, wasForwarded } from "../engine/server-config.ts";
import {
  checkWorkflow,
  SETTINGS_SECTIONS,
  argvConfirmed,
  changedPaths,
  connectorUsers,
  containsMachinePath,
  exportProfile,
  fieldErrors,
  findExecutable,
  getSection,
  importProfile,
  onboardingDismissed,
  onboardingStatus,
  onboardingText,
  putSection,
  removedPaths,
  restartNeeded,
  setOnboardingDismissed,
  stdioArgv,
  stdioChanged,
  strandedItems,
  type BootState,
  type SettingsContext,
} from "../engine/settings.ts";
import { autostartPlan, launchdPlist, systemdUnit, type AutostartOptions } from "../scripts/autostart.ts";
import { appendAudit, auditFile, bodyDetail, isAudited, readAudit, registerAudit } from "../ui/server/audit.ts";
import { createConnector, listSecrets, registerConnectors, setSecret, testDraftConnector, updateConnector } from "../ui/server/connectors.ts";
import { detectHarnesses } from "../ui/server/harness/index.ts";
import { notifyCommand } from "../ui/server/notify.ts";
import { harnessProbe, harnessesReport, onboardingReport, profileExport, readSection, registerSettings, runJobNow, schedulesReport, settingsIndex, writeSection, type SettingsDeps } from "../ui/server/settings.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settings-test-"));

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
function ok(cond: unknown, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL ${what}`);
    throw new Error(what);
  }
}
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

let roots = 0;
function newRoot(profile?: unknown, local?: unknown): string {
  const root = path.join(tmp, `root-${++roots}`);
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  if (profile !== undefined) fs.writeFileSync(path.join(root, ".swarm", "config.json"), JSON.stringify(profile));
  if (local !== undefined) fs.writeFileSync(path.join(root, ".swarm", "config.local.json"), JSON.stringify(local));
  return root;
}

/** A directory with stub harness CLIs: each prints a version and exits; started for anything else it leaves a marker. */
const stubBin = path.join(tmp, "bin");
const LAUNCH_MARKER = path.join(tmp, "harness-was-launched");
fs.mkdirSync(stubBin);
for (const [name, version] of [["claude", "9.9.9 (stub harness)"], ["codex", "codex-cli 0.0.0-stub"]] as const) {
  const file = path.join(stubBin, name);
  fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\necho launched >> "${LAUNCH_MARKER}"\nexit 1\n`, { mode: 0o755 });
}
const stubEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ PATH: `${stubBin}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: os.homedir(), ...extra });

const BOOT: BootState = { modules: {}, host: "127.0.0.1", port: 7801 };
const ctxOf = (root: string, extra: Partial<SettingsContext> = {}): SettingsContext => ({ root, env: stubEnv(), harnessIds: ["claude-code"], boot: BOOT, ...extra });
const depsOf = (root: string, extra: Partial<SettingsDeps> = {}): SettingsDeps => ({ root, appDir: REPO, env: stubEnv(), boot: BOOT, ...extra });

const http = (over: Partial<ConnectorConfig> = {}): ConnectorConfig =>
  ({ kind: "tracker", provider: "stub", enabled: true, mcp: { transport: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer ${secret:tracker_token}" } }, capabilities: { "tracker.issue.get": ["get_issue"] }, ...over }) as ConnectorConfig;

/** Every string in a value, with where it is. */
function strings(v: unknown, at = ""): Array<[string, string]> {
  if (typeof v === "string") return [[at, v]];
  if (Array.isArray(v)) return v.flatMap((x, i) => strings(x, `${at}[${i}]`));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => strings(x, at ? `${at}.${k}` : k));
  return [];
}

async function main(): Promise<void> {
  // -------------------------------------------------------------------------
  // 1. Sections
  // -------------------------------------------------------------------------
  {
    const root = newRoot();
    const ctx = ctxOf(root);
    same(SETTINGS_SECTIONS.map((s) => s.id), ["environment", "harnesses", "connectors", "projects", "workflow", "schedules", "modules", "server"], "the sections of the page");
    const covered = new Set(SETTINGS_SECTIONS.flatMap((s) => Object.keys(s.keys)));
    same([...covered].length, SETTINGS_SECTIONS.flatMap((s) => Object.keys(s.keys)).length, "no config key belongs to two sections");
    for (const key of ["app", "identity", "harness", "harnesses", "connectors", "codeHost", "projects", "workflow", "tracker", "schedules", "modules", "packs", "server"]) ok(covered.has(key), `${key} is editable in a section`);
    ok(!covered.has("secrets"), "secrets are not a section: they have a write-only route");
    // The page has a navigation entry for each section, plus Agents (the agent settings view) and Appearance (the theme: kept in the browser, not in the config).
    const nav = [...fs.readFileSync(path.join(REPO, "ui/client/src/settings/Settings.tsx"), "utf8").matchAll(/^  \{ id: "([a-z]+)", label:/gm)].map((m) => m[1]);
    // … and Slack: the settings of the Slack bot, which have their own routes (ui/server/slack.ts) and are listed while that module is on.
    same(nav, ["environment", "harnesses", "connectors", "projects", "workflow", "agents", "schedules", "modules", "slack", "server", "appearance"], "the client's sub-navigation lists every section");
    const wizard = fs.readFileSync(path.join(REPO, "ui/client/src/settings/Onboarding.tsx"), "utf8");
    for (const step of ["harness", "tracker", "codeHost", "test", "project", "identity", "workflow", "statusMap", "modules", "slack"]) ok(wizard.includes(`case "${step}":`), `the wizard has a form for the '${step}' step`);

    const env = getSection("environment", ctx);
    same(env.value, { app: DEFAULT_CONFIG.app, identity: {} }, "a fresh install reads the defaults");
    same(env.layers, { app: "profile", identity: "local" }, "the page is told which file each key is written to");
    assert.throws(() => getSection("nope", ctx), /no settings section 'nope'/);
    checks++;

    // Refusals, each with the field it is about.
    const nope = putSection("nope", {}, ctx);
    same([nope.ok, nope.status], [false, 404], "an unknown section is a 404");
    const ro = putSection("connectors", { connectors: {} }, ctx);
    same([ro.ok, ro.status], [false, 405], "connectors are written item by item, not as a section");
    const notObject = putSection("environment", "x", ctx);
    same([notObject.ok, notObject.status], [false, 400], "a body that is not an object is refused");
    const foreign = putSection("environment", { app: { name: "X", description: "" }, server: { host: "0.0.0.0", port: 1 } }, ctx);
    ok(!foreign.ok && foreign.errors.length === 1 && foreign.errors[0].path === "server", "a key of another section is refused, by name");
    same(fs.existsSync(configPaths(root).profile), false, "… and nothing was written");
    const empty = putSection("environment", {}, ctx);
    same([empty.ok, empty.status], [false, 400], "an empty change is refused");

    const cases: Array<[string, string, unknown, string, RegExp]> = [
      ["a blank product name", "environment", { app: { name: "  ", description: "" } }, "app.name", /give the product a name/],
      ["a product name of the wrong type", "environment", { app: { name: 7, description: "" } }, "app.name", /expected a string, got 7/],
      ["an unknown default harness", "harnesses", { harness: { default: "nope" } }, "harness.default", /'nope' is not a harness of this build \(claude-code\)/],
      ["a harness id that is not an id", "harnesses", { harnesses: { "Bad Id": { tiers: {} } } }, "harnesses.Bad Id", /a harness id of lowercase letters/],
      ["a repo that is not owner/repo", "projects", { projects: [{ name: "api", repo: "not a slug" }] }, "projects[0].repo", /"owner\/repo"/],
      ["two projects of one name", "projects", { projects: [{ name: "api" }, { name: "api" }] }, "projects[1].name", /used by more than one project/],
      ["a checkout path with an unset variable", "projects", { projects: [{ name: "api", path: "${NO_SUCH_VAR}/api" }] }, "projects[0].path", /\$\{NO_SUCH_VAR\}, which is not set/],
      ["a code host this build has no module for", "projects", { codeHost: { provider: "nowhere" } }, "codeHost.provider", /expected one of "github"/],
      ["an anchored key pattern", "workflow", { tracker: { ...DEFAULT_CONFIG.tracker, keyPattern: "FOO-\\d+$|BAR-\\d+" } }, "tracker.keyPattern", /must not contain the anchors/],
      ["a status target of the wrong shape", "workflow", { tracker: { ...DEFAULT_CONFIG.tracker, statusMap: { done: 5 } } }, "tracker.statusMap.done", /a status name, or \{"transition"/],
      ["an issue address with a template's placeholder", "workflow", { tracker: { ...DEFAULT_CONFIG.tracker, issueUrlTemplate: "https://REPLACE-ME.atlassian.net/browse/{key}" } }, "tracker.issueUrlTemplate", /still has the template's placeholder \(REPLACE-ME\)/],
      ["an agent id with a space", "workflow", { workflow: { stages: templateStages("standard").map((st) => (st.id === "review" ? { ...st, agent: "code reviewer" } : st)) } }, "workflow.stages[5].agent", /an agent id of lowercase letters/],
      ["a stage that leads nowhere known", "workflow", { workflow: { stages: templateStages("minimal").map((st) => (st.id === "in_review" ? { ...st, next: "shipping" } : st)) } }, "workflow.stages[4] (in_review)", /next 'shipping' is not a stage of this workflow/],
      ["the removed gate switch", "workflow", { gateAfterAnalysis: false }, "gateAfterAnalysis", /not part of the Workflow section/],
      // What starts a job is its automation rule since version 6: a cadence or a switch sent where it used to be is refused, not dropped.
      ["a cadence sent where it used to be", "schedules", { schedules: { ...DEFAULT_CONFIG.schedules, tick: { interval: "5m" } } }, "schedules.tick.interval", /automation\.rules\.tick/],
      ["the update-branch switch sent where it used to be", "schedules", { prs: { autoUpdateBranch: false, notifyReady: true } }, "prs.autoUpdateBranch", /automation\.rules\.pr\.update-branch/],
      ["a module switch of the wrong type", "modules", { modules: { reviewRequests: { enabled: "on" } } }, "modules.reviewRequests.enabled", /expected true or false/],
      ["a port out of range", "server", { server: { host: "127.0.0.1", port: 70000 } }, "server.port", /at most 65535/],
      ["a blank host", "server", { server: { host: "", port: 7801 } }, "server.host", /give the interface to bind/],
      ["the control panel on the server's port", "server", { server: { host: "127.0.0.1", port: 7801, clientPort: 7801 } }, "server.clientPort", /cannot use the server's own port \(7801\)/],
      ["the server on the control panel's default port", "server", { server: { host: "127.0.0.1", port: 5173 } }, "server.port", /5173 is the control panel's port/],
    ];
    for (const [what, section, body, at, message] of cases) {
      const r = putSection(section, body, ctx);
      ok(!r.ok && r.status === 400, `${what}: refused`);
      const hit = !r.ok && r.errors.find((e) => e.path === at);
      ok(hit && message.test(hit.message), `${what}: the error names ${at} (${!r.ok ? JSON.stringify(r.errors) : ""})`);
    }
    same(fs.existsSync(configPaths(root).profile) || fs.existsSync(configPaths(root).local), false, "a refused write leaves no file behind");
    same(fieldErrors(["tracker.keyPattern: bad", "projects[1].name: twice", "something without a path"]), [{ path: "tracker.keyPattern", message: "bad" }, { path: "projects[1].name", message: "twice" }, { path: "", message: "something without a path" }], "writer problems become field errors");

    // A valid save: each key goes to its file.
    const saved = putSection("environment", { app: { name: "Forge", description: "Ours." }, identity: { codeHostLogin: "octo", trackerUser: "" } }, ctx);
    ok(saved.ok, "a valid section is saved");
    if (!saved.ok) throw new Error("unreachable");
    same(saved.section.value, { app: { name: "Forge", description: "Ours." }, identity: { codeHostLogin: "octo" } }, "… and read back as saved (an empty optional field is 'not set')");
    same(saved.changed.sort(), ["app.description", "app.name", "identity.codeHostLogin"], "the answer lists the paths that changed");
    same(readJson(configPaths(root).profile), { version: 6, app: { name: "Forge", description: "Ours." } }, "the product name is in the committable profile");
    same(readJson(configPaths(root).local), { identity: { codeHostLogin: "octo" }, version: 6 }, "who the user is stays in the local file");

    // Projects are split: the checkout path is local, the rest is profile.
    const checkout = path.join(tmp, "checkouts", "api");
    fs.mkdirSync(checkout, { recursive: true });
    const projects = putSection(
      "projects",
      { codeHost: { provider: "github", org: "acme", host: "" }, projects: [{ name: "api", repo: "acme/api", path: checkout, defaultBranch: "main", build: "make", test: "make test", lint: "make lint", description: "" }, { name: "web", repo: "acme/web" }] },
      ctx,
    );
    ok(projects.ok, "projects are saved");
    same(readJson(configPaths(root).profile).projects, [{ name: "api", repo: "acme/api", defaultBranch: "main", build: "make", test: "make test", lint: "make lint" }, { name: "web", repo: "acme/web" }], "the profile has every field but the checkout path");
    same(readJson(configPaths(root).local).projects, [{ name: "api", path: checkout }], "the checkout path is in the local file");
    ok(!strings(readJson(configPaths(root).profile)).some(([, v]) => isMachinePath(v)), "no absolute path in the committable profile");
    same(loadConfig({ root }).projects[0], { name: "api", repo: "acme/api", defaultBranch: "main", build: "make", test: "make test", lint: "make lint", path: checkout }, "the effective project has both, with the lint command");
    same((getSection("projects", ctx).meta.checkouts as any).api, { resolved: checkout, exists: true }, "the page is told whether the checkout exists");
    const missingDir = putSection("projects", { projects: [{ name: "api", repo: "acme/api", path: path.join(tmp, "nowhere") }] }, ctx);
    ok(missingDir.ok && missingDir.warnings.some((w) => /projects\[0\]\.path: there is no folder/.test(w)), "a checkout that does not exist is a warning, not an error");
    same(readJson(configPaths(root).local).projects, [{ name: "api", path: path.join(tmp, "nowhere") }], "… and a removed project leaves no path behind");
    const none = putSection("projects", { projects: [] }, ctx);
    ok(none.ok && readJson(configPaths(root).local).projects === undefined, "removing every project clears the local paths too");

    // Workflow: stages, the gate, the tracker and its status map — one form, one validated write.
    const workflow = putSection(
      "workflow",
      {
        // The full lifecycle, with the post-merge test left without an agent and the review skipped over (it is marked "skip").
        workflow: { stages: templateStages("full").map((st) => (st.id === "testing" ? { ...st, agent: "" } : st.id === "review" ? { ...st, label: "Review", retries: 2, budgetUsd: "" as unknown as number } : st)) },
        tracker: { ...DEFAULT_CONFIG.tracker, provider: "stub", team: "Core", label: "", statusMap: { implementing: "Doing", in_review: { transition: "Start review", status: "In Review" }, done: "" } },
      },
      ctxOf(root, { agentExists: (id) => id !== "no-such-agent" }),
    );
    ok(workflow.ok, "the workflow section is saved");
    if (!workflow.ok) throw new Error("unreachable");
    const cfg = loadConfig({ root });
    const stored = (id: string) => cfg.workflow.stages.find((st) => st.id === id)!;
    same([cfg.workflow.template, stored("testing").agent, stored("review"), cfg.tracker.team], ["custom", "", { ...templateStages("full").find((st) => st.id === "review")!, label: "Review", retries: 2 }, "Core"], "the stages are stored as edited — an edited list is \"custom\", a field left empty is not stored — and so is the tracker team");
    same(cfg.tracker.statusMap, { implementing: "Doing", in_review: { transition: "Start review", status: "In Review" } }, "the status map takes names and transitions; an emptied entry is removed");
    ok(workflow.warnings.some((w) => /^workflow\.stages\[8\] \(testing\): has no agent and does not skip/.test(w)), "a stage left without an agent that does not skip is a warning: work would wait there");
    const noAgent = putSection("workflow", { workflow: { stages: templateStages("standard").map((st) => (st.id === "review" ? { ...st, agent: "no-such-agent" } : st)) } }, ctxOf(root, { agentExists: (id) => id !== "no-such-agent" }));
    ok(!noAgent.ok && noAgent.errors.some((e) => e.path === "workflow.stages[5] (review)" && /there is no agent 'no-such-agent'/.test(e.message)), "a stage given an agent that has no definition is refused, at that stage");
    same(loadConfig({ root }).workflow.template, "custom", "… and nothing was saved");

    // The live check behind the editor: the same checks as a save, nothing written.
    const ctxAgents = ctxOf(root, { agentExists: (id) => id !== "no-such-agent" });
    for (const t of ["minimal", "standard", "full"] as const) {
      const res = checkWorkflow({ stages: templateStages(t) }, ctxAgents);
      same([res.ok, res.errors, res.workflow.template, res.workflow.stages.length], [true, [], t, templateStages(t).length], `the "${t}" template is a valid workflow, and is recognised as that template`);
    }
    same([checkWorkflow({ template: "minimal" }, ctxAgents).workflow.stages, putSection("workflow", { workflow: { template: "huge" } }, ctxAgents).ok], [templateStages("minimal"), false], "a workflow that names only a template is that template; an unknown one is refused");
    const own = checkWorkflow({ stages: [{ id: "build", label: "Build", kind: "agent", agent: "feature-implementer", next: "audit" }, { id: "audit", label: "Security audit", kind: "agent", agent: "sec-auditor", next: "done", back: "build", retries: "" }] }, ctxAgents);
    same([own.ok, own.errors, own.workflow.template, "retries" in (own.workflow.stages[1] as object)], [true, [], "custom", false], "a lifecycle of stages the core never heard of is valid: free-form ids, any agent that has a definition");
    const broken = checkWorkflow({ stages: [{ id: "build", label: "Build", kind: "agent", agent: "no-such-agent", next: "audit" }, { id: "Build It", label: "", kind: "agent", agent: "feature-implementer", next: "done" }] }, ctxAgents);
    ok(!broken.ok && broken.errors.some((e) => e.path === "workflow.stages[0] (build)" && /there is no agent 'no-such-agent'/.test(e.message)) && broken.errors.some((e) => /^workflow\.stages\[1\]/.test(e.path)), "what is wrong is said per stage, so the editor can show it at the stage");
    same(loadConfig({ root }).workflow.stages.length, 11, "a check stores nothing");
    // Work items the definition has no stage for: the save (and the check) go through and say which.
    const withItems = ctxOf(root, { agentExists: () => true, featureStages: () => [{ key: "DEMO-2", stage: "testing" }, { key: "DEMO-1", stage: "testing" }, { key: "DEMO-3", stage: "implementing" }, { key: "DEMO-4", stage: "done" }, { key: "DEMO-5", stage: "candidate" }] });
    const left = checkWorkflow({ template: "standard" }, withItems);
    same([left.ok, left.warnings.filter((w) => /does not have/.test(w))], [true, ["workflow.stages: 2 work items are in the stage 'testing', which this workflow does not have (DEMO-1, DEMO-2) — nothing is lost, but no agent works them: move each to a stage that exists (the board's \"Not in this workflow\" column, or the inbox)"]], "a definition that leaves work items without a stage is valid, with a warning that names them");
    same([checkWorkflow({ template: "full" }, withItems).warnings.filter((w) => /does not have/.test(w)), (getSection("workflow", withItems).meta as any).stranded, (getSection("workflow", ctxAgents).meta as any).stranded], [[], [], []], "… none when every item's stage is in the definition; the section lists the ones the stored workflow leaves out");
    same(strandedItems(resolveLifecycle({ stages: templateStages("minimal") }), [{ key: "B-2", stage: "review" }, { key: "A-1", stage: "review" }, { key: "C-3", stage: "awaiting_approval" }, { key: "D-4", stage: "backlog" }]), [{ stage: "awaiting_approval", keys: ["C-3"] }, { stage: "review", keys: ["A-1", "B-2"] }], "stranded items are listed by the stage they are in; the fixed stages are never missing");
    same((getSection("workflow", ctxAgents).meta as any).testAgent, "testing-agent", "the page is told which agent's stages run test rounds by default");
    same((workflow.section.meta as any).statusMapIsDefault, false, "the page is told the map is no longer the built-in one");

    // A connector preset's tracker settings, applied the way the connector editor does it: planned against what is
    // stored, confirmed, then saved as the whole tracker object. Working settings must survive it.
    {
      const { planTrackerSettings } = await import("../engine/tracker-preset.ts");
      const { readConnectorPreset } = await import("../engine/config.ts");
      const jira = readConnectorPreset("jira").settings!.tracker as Record<string, unknown>;
      const linear = readConnectorPreset("linear").settings!.tracker as Record<string, unknown>;
      // On the full lifecycle: the person maps a stage below that the smaller templates do not have.
      const r2 = newRoot({ version: 6, workflow: { template: "full" } });
      const c2 = ctxOf(r2);
      const stored = () => getSection("workflow", c2).value.tracker as Record<string, any>;
      const apply = (suggested: Record<string, unknown>) => {
        const plan = planTrackerSettings(stored(), suggested);
        const res = putSection("workflow", { tracker: plan.tracker }, c2);
        ok(res.ok, `the planned tracker settings are valid (${res.ok ? "" : JSON.stringify(res.errors)})`);
        return plan;
      };

      // A fresh install: everything but the placeholder address is taken.
      const first = apply(jira);
      same(first.changes.map((ch) => ch.path), ["provider", "keyPattern", "statusMap.analyzing", "statusMap.implementing", "statusMap.in_review", "statusMap.done", "statusCategories.unstarted", "statusCategories.started", "statusCategories.completed"], "on a fresh install the preset's settings are all new");
      same([stored().provider, stored().issueUrlTemplate, stored().team], ["jira", "", ""], "… the placeholder address is not written, and what the preset does not name is untouched");
      ok(first.todo.some((t) => /Set the issue address under Workflow/.test(t)), "… the person is told to set the address");
      const refused = putSection("workflow", { tracker: { ...stored(), ...jira } }, c2);
      ok(!refused.ok && refused.errors.some((e) => e.path === "tracker.issueUrlTemplate"), "the old shallow merge of the button is refused by the server: it would store the placeholder address");

      // The person sets their own address, key pattern and two more stages.
      const own = { ...stored(), team: "SHOP", issueUrlTemplate: "https://shop.atlassian.net/browse/{key}", keyPattern: "SHOP-\\d+", statusMap: { ...stored().statusMap, in_review: { transition: "Send to review", status: "Code Review" }, testing: { transition: "Ready for test", status: "In Test" } } };
      ok(putSection("workflow", { tracker: own }, c2).ok, "own tracker settings are saved");
      const before = clone(stored());
      const again = apply(jira);
      same(again.changes, [], "applying the same preset again changes nothing");
      same(stored(), before, "… the address, the key pattern and every stage's status are as they were");
      same(again.kept.map((k) => k.path).sort(), ["issueUrlTemplate", "keyPattern", "statusMap.in_review"], "… and the plan says which suggestions were not taken");
      same(Object.keys(stored().statusMap).sort(), ["analyzing", "done", "implementing", "in_review", "testing"], "… the stages the preset does not name are still mapped");

      // Another tracker: its conventions replace the old tracker's, the other tracker's status names go, the address stays to be checked.
      const switched = apply(linear);
      same([stored().provider, stored().keyPattern, stored().issueUrlTemplate], ["linear", linear.keyPattern, "https://shop.atlassian.net/browse/{key}"], "switching tracker takes the new key pattern and never the placeholder address");
      same(stored().statusCategories, undefined, "… the old tracker's status categories are removed, not left behind");
      ok(switched.changes.some((ch) => ch.path === "statusCategories" && ch.to === undefined && ch.from !== undefined), "… which the confirmation lists as a removal");
      same([stored().statusMap.in_review, stored().statusMap.testing], ["In Review", { transition: "Ready for test", status: "In Test" }], "… the stages the new preset names are replaced, the others kept");
      ok(switched.todo.some((t) => /issue address is unchanged/.test(t)), "… and the person is told to check the address");
      ok(!JSON.stringify(stored()).includes("REPLACE-ME"), "no placeholder ever reaches the stored settings");
      same(planTrackerSettings({ provider: "jira", issueUrlTemplate: "", statusMap: {} }, { provider: "jira", issueUrlTemplate: "https://tracker.example/browse/{key}" }).tracker.issueUrlTemplate, "https://tracker.example/browse/{key}", "a suggested address without a placeholder fills an empty one");
      const input = { provider: "x", statusMap: { done: "Done" } };
      planTrackerSettings(input, jira);
      same(input, { provider: "x", statusMap: { done: "Done" } }, "planning changes neither argument");
    }

    // What needs a restart.
    const boot: BootState = { modules: { reviewRequests: false }, host: "127.0.0.1", port: 7801 };
    same(restartNeeded(loadConfig({ root }), boot), ["server.port"], "the default port differs from the bound one: a restart is pending");
    const mods = putSection("modules", { modules: { reviewRequests: { enabled: true } } }, ctxOf(root, { boot }));
    ok(mods.ok && mods.restartNeeded.includes("modules.reviewRequests"), "switching a module on is reported as needing a restart");
    const server = putSection("server", { server: { host: "127.0.0.1", port: 7801 } }, ctxOf(root, { boot }));
    ok(server.ok && !server.restartNeeded.includes("server.port") && server.restartNeeded.includes("modules.reviewRequests"), "a port equal to the bound one needs none");
    same(readJson(configPaths(root).local).server, { host: "127.0.0.1", port: 7801 }, "the server address is this machine's: local file");
    same(restartNeeded(loadConfig({ root }), { ...boot, port: 9999, portFromEnv: true }), ["modules.reviewRequests"], "a port fixed by the environment is not waiting for the config");
    // The control panel's port: pending until the next start, like the server's own; not when the environment fixes it.
    const withClient: BootState = { ...boot, clientPort: 5173 };
    same(restartNeeded(loadConfig({ root }), withClient).includes("server.clientPort"), false, "no client port set, the default bound: nothing pending");
    const movedClient = putSection("server", { server: { host: "127.0.0.1", port: 7801, clientPort: 5181 } }, ctxOf(root, { boot: withClient }));
    ok(movedClient.ok && movedClient.restartNeeded.includes("server.clientPort"), "a changed dev client port is reported as needing a restart");
    same(restartNeeded(loadConfig({ root }), { ...withClient, clientPort: 5181 }).includes("server.clientPort"), false, "… and no longer once the swarm runs on it");
    same(restartNeeded(loadConfig({ root }), { ...withClient, clientPort: 5999, clientPortFromEnv: true }).includes("server.clientPort"), false, "a client port fixed by the environment is not waiting for the config");
    const fixed = putSection("server", { server: { host: "127.0.0.1", port: 7801, clientPort: 5182 } }, ctxOf(root, { boot: { ...withClient, clientPort: 5999, clientPortFromEnv: true } }));
    ok(fixed.ok && fixed.warnings.some((w) => /^server\.clientPort: saved, but the swarm was started with the control panel's address in its environment/.test(w)), "… and saving one then says that the environment wins");
    ok(putSection("server", { server: { host: "127.0.0.1", port: 7801 } }, ctxOf(root, { boot })).ok, "the client port is cleared again");
    {
      const sc = await import("../engine/server-config.ts");
      same([sc.setByEnvironment("PORT", { PORT: "7801" }), sc.setByEnvironment("PORT", { PORT: "7801", SWARM_FROM_CONFIG: "PORT SWARM_CLIENT_PORT" }), sc.setByEnvironment("SWARM_CLIENT_PORT", { PORT: "7801", SWARM_CLIENT_PORT: "5181", SWARM_FROM_CONFIG: "PORT" }), sc.setByEnvironment("HOST", {})], [true, false, true, false], "a port the start script took from the config does not count as set by the environment");
    }
    same((getSection("server", ctxOf(root, { serverInfo: { tokenFile: "<data>/.swarm/server-token" } })).meta as any).tokenFile, "<data>/.swarm/server-token", "the Server section shows where the token is — read-only");

    // Keys that mean nothing are refused, not stored.
    const strayRoot = newRoot();
    const stray = putSection("workflow", { workflow: { stages: [...templateStages("standard"), { id: "bogus", label: "Bogus", kind: "agent", agent: "x", next: "done" }] }, tracker: { ...DEFAULT_CONFIG.tracker, statusMap: { zzz: "Done", done: "Done" } } }, ctxOf(strayRoot));
    ok(!stray.ok && stray.status === 400, "a workflow write with keys that are not stages is refused");
    if (stray.ok) throw new Error("unreachable");
    same(stray.errors.map((e) => e.path).sort(), ["tracker.statusMap.zzz", "workflow.stages[7] (bogus)"], "… naming each: a stage nothing leads to, a status for a stage that does not exist");
    ok(/known: .*implementing/.test(stray.errors.find((e) => e.path === "tracker.statusMap.zzz")!.message) && /cannot be reached from the first stage/.test(stray.errors.find((e) => e.path !== "tracker.statusMap.zzz")!.message), "… and says what is wrong with it");
    same(fs.existsSync(configPaths(strayRoot).profile), false, "… and nothing is written");
    ok(putSection("workflow", { tracker: { ...DEFAULT_CONFIG.tracker, statusMap: { backlog: "Later", awaiting_answers: "Blocked" } } }, ctxOf(strayRoot)).ok, "any stage of the lifecycle can be mapped");
    // One that is already in the file (written by hand) does not block an unrelated save; it is reported until removed.
    const legacy = newRoot({ version: 6, tracker: { statusMap: { zzz: "Done" } } });
    const tolerated = putSection("workflow", { tracker: { ...loadConfig({ root: legacy }).tracker } }, ctxOf(legacy));
    ok(tolerated.ok && tolerated.warnings.some((w) => /^tracker\.statusMap\.zzz: not a stage of the workflow — it has no effect; remove it$/.test(w)), "a meaningless key that is already stored is a warning, so the section can still be saved");
    ok(putSection("workflow", { tracker: { ...loadConfig({ root: legacy }).tracker, statusMap: { done: "Done" } } }, ctxOf(legacy)).ok && loadConfig({ root: legacy }).tracker.statusMap!.zzz === undefined, "… and removed by saving without it");

    // A bind address other machines can reach, and a value the environment overrides, are said out loud.
    const open = putSection("server", { server: { host: "0.0.0.0", port: 7900 } }, ctxOf(newRoot(), { boot: { modules: {}, host: "127.0.0.1", port: 7801, hostFromEnv: true, portFromEnv: true } }));
    ok(open.ok, "a non-loopback bind address can be saved");
    if (!open.ok) throw new Error("unreachable");
    ok(open.warnings.some((w) => /^server\.host: '0\.0\.0\.0' is not a loopback address/.test(w)), "… with a warning that the server will listen on the network");
    ok(open.warnings.some((w) => /^server\.host: saved, but this server was started with HOST=127\.0\.0\.1/.test(w)) && open.warnings.some((w) => /^server\.port: saved, but this server was started with PORT=7801/.test(w)), "… and that HOST / PORT from the environment win until it is started without them");
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      const quiet = putSection("server", { server: { host, port: 7801 } }, ctxOf(newRoot()));
      ok(quiet.ok && quiet.warnings.length === 0, `a loopback address (${host}) has no warning`);
    }

    // A copy of a profile key in the local file would hide the save: it is moved.
    const shadow = newRoot({ version: 6, app: { name: "P", description: "p" } }, { version: 6, app: { name: "L", description: "l" }, schedules: { tick: { model: "small" } } });
    const moved = putSection("environment", { app: { name: "Saved", description: "s" } }, ctxOf(shadow));
    ok(moved.ok && moved.overridesMoved.includes("app"), "an override in the other file is reported as moved");
    same(loadConfig({ root: shadow }).app.name, "Saved", "… so what was saved is what is in effect");
    same(readJson(configPaths(shadow).local).schedules, { tick: { model: "small" } }, "… and unrelated local overrides stay");

    // Harnesses and schedules round-trip.
    const h = putSection("harnesses", { harness: { default: "claude-code" }, harnesses: { "claude-code": { tiers: { fast: "small", standard: "", reasoning: "big" } } } }, ctx);
    ok(h.ok, "the tier → model map is saved");
    same(loadConfig({ root }).harnesses["claude-code"].tiers, { fast: "small", standard: "sonnet", reasoning: "big" }, "a tier left empty falls back to the built-in model");
    const sch = putSection("schedules", { schedules: { ...DEFAULT_CONFIG.schedules, prSync: { model: "sonnet" } }, prs: { notifyReady: false } }, ctx);
    ok(sch.ok, "schedules are saved");
    same([loadConfig({ root }).schedules.prSync.model, loadConfig({ root }).prs.notifyReady], ["sonnet", false], "the model of a job and the PR options are stored");

    // The HTTP-side wrappers.
    const d = depsOf(root, { jobs: { tick: { title: "Tick", run: () => true, running: () => false }, prSync: { title: "PR sync", run: () => false } } });
    const index = settingsIndex(d);
    same((index.body.sections as any[]).map((s) => s.id), SETTINGS_SECTIONS.map((s) => s.id), "GET /api/settings lists the sections");
    same(readSection(d, "nope").status, 404, "GET of an unknown section is a 404");
    const bad = writeSection(d, "server", { server: { host: "127.0.0.1", port: 0 } });
    same([bad.status, (bad.body.errors as any[])[0].path], [400, "server.port"], "PUT answers 400 with field errors");
    const jobs = schedulesReport(d).body.jobs as any[];
    same(jobs.find((j) => j.job === "tick"), { job: "tick", title: "Tick", rule: "tick", interval: "15m", model: undefined, effectiveMs: 900_000, effectiveModel: undefined, overriddenBy: [], runnable: true, running: false }, "GET /api/schedules: the cadence of the job's rule, the one in effect, and whether it can be started");
    same((schedulesReport({ ...d, env: stubEnv({ TICK_INTERVAL_MS: "60000" }) }).body.jobs as any[]).find((j) => j.job === "tick").overriddenBy, ["TICK_INTERVAL_MS"], "… and which environment variable overrides it");
    same((await runJobNow(d, "tick")).body, { ok: true, job: "tick", launched: true, alreadyRunning: false }, "run now starts a job");
    same((await runJobNow(d, "prSync")).body.alreadyRunning, true, "… and says when it was already running");
    same((await runJobNow(d, "poolFetch")).status, 404, "a job that only runs on demand cannot be started here");
    same((await runJobNow(d, "constructor")).status, 404, "a job name is looked up as an own key");
  }

  // -------------------------------------------------------------------------
  // 1b. The settings of an optional module are part of a section only while the module runs
  // -------------------------------------------------------------------------
  {
    const pool = { teams: ["Core"], limit: 7 };
    // Written by version 5: the cadence and the update-branch switch become automation rules on the first load.
    const root = newRoot({ version: 5, tracker: { ...DEFAULT_CONFIG.tracker, pool }, schedules: { poolFetch: { model: "fast-one" }, myPrsSync: { interval: "45m" } }, prs: { autoUpdateBranch: false, notifyReady: true } });
    const off = depsOf(root);
    const moduleJobs = ["poolFetch", "myPrsSync", "myPrsStatus"];
    const sched = readSection(off, "schedules").body as any;
    same(moduleJobs.filter((j) => j in sched.value.schedules), [], "with the modules off, the Schedules section has no entry of a module's job");
    ok(["tick", "prSync", "prConflict"].every((j) => j in sched.value.schedules), "… the lifecycle's jobs are there");
    same(["prs" in sched.value, "prs" in sched.layers, sched.meta.pullRequests], [false, false, false], "… and not the pull-request options, in the value or among the files");
    same((settingsIndex(off).body.sections as any[]).find((x) => x.id === "schedules").keys, ["schedules"], "GET /api/settings lists the section's keys without them");
    same("pool" in (readSection(off, "workflow").body as any).value.tracker, false, "the Workflow section has no team-backlog block");
    same((schedulesReport(off).body.jobs as any[]).filter((j) => moduleJobs.includes(j.job)), [], "GET /api/schedules lists no job of a module that is off");

    // What was read is written back: the hidden parts stay as they are stored.
    const tickOff = writeSection(off, "schedules", { schedules: { ...sched.value.schedules, tick: { model: "small" } } });
    same(tickOff.status, 200, "the section is saved as it was read");
    same((tickOff.body.changed as string[]), ["schedules.tick.model"], "… changing what was edited and nothing else");
    const tracker = (readSection(off, "workflow").body as any).value.tracker;
    same(writeSection(off, "workflow", { tracker: { ...tracker, label: "swarm" } }).status, 200, "the Workflow section too");
    const kept = loadConfig({ root });
    same([kept.schedules.poolFetch.model, (kept.automation.rules["my-prs-sync"].trigger as any).every, kept.automation.rules["pr.update-branch"].enabled, kept.tracker.pool, kept.prs, kept.tracker.label], ["fast-one", "45m", false, pool, { notifyReady: true }, "swarm"], "the settings of the modules that are off are still in the file");

    // Switched on in the config, not yet running: still not there. The process decides, not the file.
    const switched = writeSection(off, "modules", { modules: { teamPool: { enabled: true }, myPullRequests: { enabled: true } } });
    same([switched.status, (switched.body.restartNeeded as string[]).filter((x) => x.startsWith("modules.")).sort()], [200, ["modules.myPullRequests", "modules.teamPool"]], "switching the modules on waits for a restart");
    same((schedulesReport(off).body.jobs as any[]).filter((j) => moduleJobs.includes(j.job)), [], "until then GET /api/schedules lists none of their jobs");
    same(["prs" in (readSection(off, "schedules").body as any).value, "pool" in (readSection(off, "workflow").body as any).value.tracker], [false, false], "… and the sections none of their settings");

    // After the restart they are part of the sections.
    const on = depsOf(root, { boot: { ...BOOT, modules: { teamPool: true, myPullRequests: true } } });
    const schedOn = readSection(on, "schedules").body as any;
    same([moduleJobs.every((j) => j in schedOn.value.schedules), schedOn.value.prs, schedOn.layers.prs, schedOn.meta.pullRequests], [true, { notifyReady: true }, "profile", true], "running, the modules' jobs and the pull-request options are in the Schedules section");
    same((settingsIndex(on).body.sections as any[]).find((x) => x.id === "schedules").keys, ["schedules", "prs"], "… and among its keys");
    same((readSection(on, "workflow").body as any).value.tracker.pool, pool, "… the team-backlog block in Workflow");
    same((schedulesReport(on).body.jobs as any[]).filter((j) => moduleJobs.includes(j.job)).map((j) => [j.job, j.module]), [["poolFetch", "teamPool"], ["myPrsSync", "myPullRequests"], ["myPrsStatus", "myPullRequests"]], "… and GET /api/schedules lists their jobs, each with its module");
    // Switched off in the config and still running: still listed, for the same reason.
    same(writeSection(on, "modules", { modules: { teamPool: { enabled: false }, myPullRequests: { enabled: false } } }).status, 200, "switching them off again is saved");
    same((schedulesReport(on).body.jobs as any[]).filter((j) => moduleJobs.includes(j.job)).length, 3, "a module that still runs keeps its rows until the restart");
    // Without a server (the engine's own callers) the config decides.
    same("prs" in getSection("schedules", { root }).value, false, "without a boot state the switch in the config decides");
  }

  // -------------------------------------------------------------------------
  // 2. Secrets are write-only
  // -------------------------------------------------------------------------
  const SECRET = "s3cr3t-value-0123456789";
  {
    const root = newRoot({ version: 6, connectors: { tracker: http() } });
    const d = depsOf(root);
    const set = setSecret({ root, env: stubEnv() }, "tracker_token", { value: SECRET });
    same(set.body, { ok: true, name: "tracker_token", source: "file", available: true }, "setting a secret answers with its status only");
    same(fs.readFileSync(path.join(root, ".swarm", "secrets", "tracker_token"), "utf8"), `${SECRET}\n`, "the value is in a private file");
    same(fs.statSync(path.join(root, ".swarm", "secrets", "tracker_token")).mode & 0o777, 0o600, "… readable by the user only");
    const ref = loadConfig({ root }).secrets.tracker_token;
    ok(ref.startsWith("file:"), "the config holds a reference");

    const everything = JSON.stringify([
      settingsIndex(d).body,
      ...SETTINGS_SECTIONS.map((s) => readSection(d, s.id).body),
      profileExport(d).body,
      listSecrets({ root, env: stubEnv() }).body,
      (await harnessesReport(d)).body,
      (await onboardingReport(d)).body,
      schedulesReport(d).body,
    ]);
    ok(!everything.includes(SECRET), "no settings answer holds the secret value");
    ok(!everything.includes(ref) && !everything.includes(".swarm/secrets"), "… nor the reference to it");
    ok(everything.includes("${secret:tracker_token}"), "a connector shows the secret's name, as a reference");
    same((readSection(d, "connectors").body.meta as any).secrets, { tracker_token: { source: "file", available: true } }, "the Connectors section says whether each secret can be read");
    const smuggled = putSection("environment", { app: { name: "X", description: "" }, secrets: { tracker_token: "env:OTHER" } }, ctxOf(root));
    ok(!smuggled.ok && smuggled.errors[0].path === "secrets", "a section write cannot touch secrets");
    const inline = putSection("workflow", { tracker: { ...DEFAULT_CONFIG.tracker, apiToken: "abc" } }, ctxOf(root));
    ok(!inline.ok && inline.errors.some((e) => e.path === "tracker.apiToken" && /looks like a secret/.test(e.message)), "a secret pasted into an ordinary field is refused");
    ok(!inline.ok && !JSON.stringify(inline.errors).includes("abc"), "… and the refusal does not repeat it");
  }

  // -------------------------------------------------------------------------
  // 3. Profile export / import
  // -------------------------------------------------------------------------
  {
    const home = path.join(tmp, "home", "dev");
    const checkout = path.join(home, "work", "api");
    const profile = {
      version: 6,
      app: { name: "Forge", description: "The forge." },
      tracker: { provider: "stub", team: "Core", issueUrlTemplate: "https://tracker.example.test/browse/{key}", statusMap: { implementing: "Doing", done: "Done" } },
      codeHost: { provider: "github", org: "acme" },
      projects: [{ name: "api", repo: "acme/api", build: "make", test: "make test", lint: "/opt/lint/bin/lint ." }, { name: "web", repo: "acme/web" }],
      automation: { rules: { tick: { trigger: { kind: "schedule", every: "5m" } } } },
      workflow: { stages: templateStages("full").map((st) => (st.id === "testing" ? { ...st, agent: "" } : st)) },
      connectors: {
        tracker: http(),
        tool: { kind: "ci", provider: "stub", enabled: true, mcp: { transport: "stdio", command: "ci-mcp", args: ["--config", `${home}/.config/ci.json`, `--cache=${home}/cache`], env: { CI_HOME: `${home}/ci`, CI_TOKEN: "${secret:ci_token}", REGION: "${env:CI_REGION}" } }, capabilities: { "ci.runs.read": ["list"] } },
        pinned: { kind: "cloud", provider: "stub", enabled: false, mcp: { transport: "stdio", command: "/opt/vendor/bin/cloud-mcp", args: [] }, capabilities: {} },
        elsewhere: { kind: "docs", provider: "stub", enabled: false, mcp: { transport: "stdio", command: "docs-mcp", args: ["--root=/srv/docs"] }, capabilities: {} },
      },
    };
    const local = {
      version: 6,
      identity: { codeHostLogin: "octo", trackerUser: "octo@example.test" },
      server: { host: "127.0.0.1", port: 7801 },
      projects: [{ name: "api", path: checkout }],
      secrets: { tracker_token: `file:${home}/.secrets/tracker`, ci_token: "env:CI_TOKEN" },
    };
    const rootA = newRoot(profile, local);
    const cfgA = loadConfig({ root: rootA });
    const out = exportProfile(cfgA, { home, now: new Date("2026-01-02T03:04:05Z") });
    same([out.kind, out.version, out.exportedAt], ["swarm-profile", 6, "2026-01-02T03:04:05.000Z"], "an export says what it is");
    const text = JSON.stringify(out);
    const p = out.profile as Record<string, any>;
    for (const k of ["secrets", "identity", "server"]) ok(p[k] === undefined, `the export has no ${k}`);
    ok(!text.includes("octo") && !text.includes(".secrets/tracker") && !text.includes("env:CI_TOKEN"), "no identity and no secret reference anywhere in it");
    ok(p.projects.every((proj: any) => proj.path === undefined), "no checkout path");
    const absolute = strings(out.profile).filter(([, v]) => isMachinePath(v) || /=\/|^[A-Za-z]:\\/.test(v) || v.includes(home));
    same(absolute, [], "no absolute path anywhere in the exported profile");
    same(p.connectors.tool.mcp.args, ["--config", "${env:HOME}/.config/ci.json", "--cache=${env:HOME}/cache"], "a path under the home directory becomes ${env:HOME}");
    same(p.connectors.tool.mcp.env.CI_HOME, "${env:HOME}/ci", "… in the environment too");
    same([p.connectors.pinned, p.connectors.elsewhere], [undefined, undefined], "a connector that still names a path of this machine is left out");
    same(p.projects[0].lint, undefined, "a command given by absolute path is left out");
    ok(out.notes.some((n) => /^connectors\.pinned: left out — its command/.test(n)) && out.notes.some((n) => /^connectors\.elsewhere: left out — an argument/.test(n)) && out.notes.some((n) => /^projects\[0\]\.lint: left out/.test(n)), "… and each omission is noted");
    same([out.secretsNeeded, out.envNeeded], [["ci_token", "tracker_token"], ["CI_REGION"]], "the export lists the secrets and variables to set on the other machine");
    same([p.schedules, p.automation], [undefined, { rules: { tick: { trigger: { every: "5m" } } } }], "only what differs from the defaults is exported");
    same(p.harness, undefined, "… so a default is not pinned by an export");
    same(validateExport(out.profile), [], "the exported profile is a valid config on its own");

    // Import into a fresh install: a dry run first.
    const rootB = newRoot();
    const ctxB = ctxOf(rootB);
    const dry = importProfile(out, ctxB, { dryRun: true });
    ok(dry.ok && dry.dryRun, "a dry run validates the profile");
    if (!dry.ok) throw new Error("unreachable");
    same(dry.stdio, [{ id: "tool", argv: ["ci-mcp", "--config", "${env:HOME}/.config/ci.json", "--cache=${env:HOME}/cache"], env: ["CI_HOME", "CI_TOKEN", "REGION"] }], "… and lists the command lines it would make this machine run");
    ok(dry.changed.includes("app.name") && dry.changed.includes("connectors.tool"), "… and what would change");
    same(fs.existsSync(configPaths(rootB).profile), false, "a dry run writes nothing");
    const unconfirmed = importProfile(out, ctxB);
    ok(!unconfirmed.ok && unconfirmed.status === 409 && unconfirmed.needsConfirmation === true, "an import with a stdio connector needs confirmation");
    same(fs.existsSync(configPaths(rootB).profile), false, "… and writes nothing without it");
    const wrong = importProfile(out, ctxB, { confirmArgv: { tool: ["ci-mcp"] } });
    ok(!wrong.ok && wrong.status === 409, "confirming another command line is not confirmation");
    const done = importProfile(out, ctxB, { confirmArgv: { tool: dry.stdio[0].argv } });
    ok(done.ok && !done.dryRun, "confirmed with the exact argv, the profile is imported");
    const again = exportProfile(loadConfig({ root: rootB }), { home, now: new Date("2026-01-02T03:04:05Z") });
    same(again.profile, out.profile, "exporting the importing install gives the same profile");
    const strip = (c: SwarmConfig) => {
      const x = clone(c) as any;
      for (const k of ["secrets", "identity", "server"]) delete x[k];
      x.projects = x.projects.map(({ path: _p, lint: _l, ...rest }: any) => rest);
      for (const id of ["pinned", "elsewhere"]) delete x.connectors[id];
      x.connectors.tool.mcp = (out.profile as any).connectors.tool.mcp;
      return x;
    };
    same(strip(loadConfig({ root: rootB })), strip(cfgA), "the imported config equals the exported one, apart from what belongs to a machine");

    // Re-import into the install it came from: nothing changes, the local file is untouched.
    const localBefore = fs.readFileSync(configPaths(rootA).local, "utf8");
    const full = exportProfile(cfgA, { home: path.join(tmp, "another-home") });
    const back = importProfile(full, ctxOf(rootA), { confirmArgv: Object.fromEntries(importPreview(full, rootA)) });
    ok(back.ok, "an export re-imports into its own install");
    same(fs.readFileSync(configPaths(rootA).local, "utf8"), localBefore, "the local file is not touched by an import");
    const cfgBack = loadConfig({ root: rootA });
    same([cfgBack.identity, cfgBack.secrets, cfgBack.projects[0].path, cfgBack.server], [cfgA.identity, cfgA.secrets, cfgA.projects[0].path, cfgA.server], "identity, secrets, checkout paths and the server address survive an import");
    same({ ...cfgBack, connectors: undefined, projects: undefined }, { ...cfgA, connectors: undefined, projects: undefined }, "… and everything else is as it was");

    // A path of the machine in the middle of a value, in a header, a URL or a list does not travel either.
    same(
      ["/opt/x", "cd /Users/someone/proj && make", "see /Users/x/y/cfg", "--config=/opt/x", "PATH=/a:/b", "run ~/bin/tool", "C:\\tools\\x.exe", "cmd C:/tools/x", "\\\\host\\share", "https://h.test/api?file=/etc/x", '"/srv/x"'].map(containsMachinePath),
      Array(11).fill(true),
      "a machine path is found wherever it stands in a string",
    );
    same(
      ["make", "npm --prefix ui/client run build", "./gradlew test", "https://host.test/a/b?x=1", "acme/api", "feature/x", "a / b", "and/or", "${env:HOME}/.config/x", "--cache=${env:HOME}/cache", "[A-Z]+-\\d+", "Bearer ${secret:t}", "12:30", "in (a, b)"].map(containsMachinePath),
      Array(14).fill(false),
      "… and a relative path, a URL, a repository or a reference is not one",
    );
    const machine = {
      version: 6,
      app: { name: "Forge", description: "Kept in /Users/someone/notes." },
      tracker: { provider: "stub", team: "Core", issueUrlTemplate: "https://tracker.example.test/browse/{key}", statusMap: { done: "Done" }, pool: { teams: ["Core", "/srv/board/archive"], limit: 7 } },
      projects: [{ name: "app", repo: "acme/app", build: "cd /Users/someone/proj && make", test: "/usr/local/bin/mytest --all", lint: "make lint" }],
      connectors: {
        hdr: http({ mcp: { transport: "http", url: "https://mcp.example.test/mcp", headers: { "X-Cfg": "/Users/someone/cfg.json" } } }),
        url: http({ mcp: { transport: "http", url: "https://mcp.example.test/mcp?root=/Users/someone/data" } }),
        mid: { kind: "docs", provider: "stub", enabled: false, mcp: { transport: "stdio", command: "docs-mcp", args: ["see /Users/x/y/cfg"] }, capabilities: {} },
        loc: { kind: "generic", provider: "stub", enabled: false, mcp: { transport: "stdio", command: "db-mcp", args: ["serve"], env: { DB_DIR: "/var/lib/db" } }, capabilities: {} },
        homed: http({ mcp: { transport: "http", url: "https://mcp.example.test/mcp", headers: { "X-Cfg": `${home}/cfg.json` } } }),
        noted: http({ notes: { "tracker.issue.get": "the cache is in /Users/someone/cache" } }),
        fine: http(),
      },
    };
    const rootM = newRoot(machine, { version: 6, identity: { codeHostLogin: "octo" }, secrets: { tracker_token: "env:TRACKER_TOKEN" } });
    const cfgM = loadConfig({ root: rootM });
    const outM = exportProfile(cfgM, { home });
    const pm = outM.profile as Record<string, any>;
    same(strings(outM.profile).filter(([, v]) => containsMachinePath(v) || /\/Users\/|\/usr\/|\/var\//.test(v)), [], "no absolute path anywhere in the export: not inside a command, a header, a URL, a note or a list");
    same(Object.keys(pm.connectors).sort(), ["fine", "homed", "noted"], "a connector with a machine path in a header, its URL, an argument or its environment is left out");
    same(pm.connectors.homed.mcp.headers["X-Cfg"], "${env:HOME}/cfg.json", "a home prefix in a header becomes ${env:HOME}");
    same([pm.connectors.noted.notes, pm.projects[0], pm.tracker.pool, pm.app], [undefined, { name: "app", repo: "acme/app", lint: "make lint" }, undefined, { name: "Forge" }], "a note, a command, a list and a text that name a path are left out; the rest stays");
    same(outM.omitted.map((o) => o.join(".")).sort(), ["app.description", "connectors.hdr", "connectors.loc", "connectors.mid", "connectors.noted.notes.tracker.issue.get", "connectors.url", "projects.app.build", "projects.app.test", "tracker.pool"], "each omission is listed by its config path, a project by its name");
    ok(outM.notes.some((n) => /^connectors\.hdr: left out — a header names a path/.test(n)) && outM.notes.some((n) => /^connectors\.url: left out — its URL/.test(n)) && outM.notes.some((n) => /^projects\[0\]\.build: left out/.test(n)), "… and explained");
    ok(outM.notes.some((n) => /^tracker\.pool: left out — it is incomplete without/.test(n)), "a block that is incomplete without the value left out (a pool without its teams) is left out whole");
    same(exportProfile(clone(DEFAULT_CONFIG), { home }).omitted, [], "the built-in defaults have nothing to leave out");
    same(validateExport(outM.profile), [], "the export is still a valid config");

    // Back into the install it came from: nothing is lost.
    const dryM = importProfile(outM, ctxOf(rootM), { dryRun: true, home });
    ok(dryM.ok, "the export imports into its own install");
    if (!dryM.ok) throw new Error("unreachable");
    same([dryM.changed, dryM.removed, dryM.stdio], [[], [], []], "… changing nothing, removing nothing, and asking for no command to be confirmed");
    same(dryM.kept.slice().sort(), outM.omitted.map((o) => o.join(".")).sort(), "… because what the file left out is kept as this install has it");
    const backM = importProfile(outM, ctxOf(rootM), { home });
    ok(backM.ok && backM.changed.length === 0, "the real import agrees with the preview");
    same(loadConfig({ root: rootM }), cfgM, "after export and import the config is equal to what it was");
    same(loadConfig({ root: rootM }).connectors.homed.mcp!.headers, { "X-Cfg": `${home}/cfg.json` }, "… down to a value the export wrote with ${env:HOME}: it is this install's own, so it stays as written");
    const elsewhere = importProfile(outM, ctxOf(rootM), { dryRun: true, home: path.join(tmp, "another-home") });
    ok(elsewhere.ok && elsewhere.changed.includes("connectors.homed.mcp.headers.X-Cfg"), "under another home directory the two are not the same thing, and the change is shown");
    // Without the list of omissions (a profile written by hand) an import says what it deletes.
    const bare = importProfile(outM.profile, ctxOf(rootM), { dryRun: true, home });
    ok(bare.ok && bare.kept.length === 0, "a bare profile keeps nothing");
    if (!bare.ok) throw new Error("unreachable");
    same(bare.removed.slice().sort(), ["connectors.hdr", "connectors.loc", "connectors.mid", "connectors.noted.notes", "connectors.url", "projects.app.build", "projects.app.test", "tracker.pool"], "… and the preview lists what is in the config now and would be gone");
    ok(bare.removed.every((r) => bare.changed.includes(r)), "… each of which is among the changes");
    same(removedPaths({ a: { b: 1, c: 2 }, projects: [{ name: "x", test: "t" }, { name: "y" }] }, { a: { b: 5 }, projects: [{ name: "x" }] }), ["a.c", "projects.x.test", "projects.y"], "removed paths: what is there before and not after, projects by name");
    // On another machine there is nothing to keep, and nothing invented.
    const freshM = importProfile(outM, ctxOf(newRoot()), { dryRun: true });
    ok(freshM.ok && freshM.kept.length === 0 && freshM.removed.length === 0, "on a fresh install the omissions are simply absent");
    const hostile = importProfile({ ...outM, omitted: [["__proto__", "polluted"], ["secrets", "tracker_token"], ["identity"], "x", [1], []] }, ctxOf(rootM), { dryRun: true, home });
    ok(hostile.ok && hostile.kept.length === 0 && ({} as any).polluted === undefined, "a list of omissions cannot reach a prototype or the local-only keys");

    // What belongs to this machine but sits in the profile file (an older layout) survives the replacement.
    const oldLayout = newRoot({ version: 6, app: { name: "Old", description: "o" }, identity: { codeHostLogin: "octo" }, secrets: { t: "env:T" }, projects: [{ name: "api", repo: "acme/api", path: "work/api" }] });
    const replaced = importProfile({ version: 6, app: { name: "New", description: "n" }, projects: [{ name: "api", repo: "acme/api" }] }, ctxOf(oldLayout));
    ok(replaced.ok, "an import over a profile file that also holds local values");
    const afterOld = loadConfig({ root: oldLayout });
    same([afterOld.app.name, afterOld.identity.codeHostLogin, afterOld.secrets.t, afterOld.projects[0].path], ["New", "octo", "env:T", "work/api"], "… replaces the shared part and leaves identity, secrets and the checkout path");

    // The checks of a section write hold for an import too.
    const noHarness = importProfile({ version: 6, harness: { default: "nope" } }, ctxOf(newRoot()));
    ok(!noHarness.ok && noHarness.status === 400 && noHarness.errors[0].path === "harness.default" && /not a harness of this build/.test(noHarness.errors[0].message), "a default harness this build does not have is refused, as PUT /api/settings/harnesses refuses it");
    const noStage = importProfile({ version: 6, tracker: { ...DEFAULT_CONFIG.tracker, statusMap: { zzz: "Done" } }, workflow: { stages: [...templateStages("standard"), { id: "bogus", label: "Bogus", kind: "agent", agent: "x", next: "done" }] } }, ctxOf(newRoot()));
    ok(!noStage.ok && noStage.errors.map((e) => e.path).sort().join() === "tracker.statusMap.zzz,workflow.stages[7] (bogus)", "… and so are a status for a stage that does not exist and a stage nothing leads to");
    const noName = importProfile({ version: 6, app: { name: " ", description: "" } }, ctxOf(newRoot()));
    ok(!noName.ok && noName.errors[0].path === "app.name", "… and an empty product name");

    // A profile exported by an earlier version is brought up to date, as a config file of that version is.
    const VIEWS = ["teamPool", "myPullRequests", "reviewRequests"];
    const onOf = (root: string) => VIEWS.map((id) => loadConfig({ root }).modules[id]?.enabled === true);
    const v2Profile = { version: 2, app: { name: "Earlier", description: "e" }, prs: { autoUpdateBranch: false, notifyReady: true } };
    const v2Root = newRoot();
    const v2Dry = importProfile({ kind: "swarm-profile", version: 2, exportedAt: "2025-01-01T00:00:00.000Z", profile: v2Profile, secretsNeeded: [], envNeeded: [], notes: [], omitted: [] }, ctxOf(v2Root), { dryRun: true });
    ok(v2Dry.ok && VIEWS.every((id) => v2Dry.changed.includes(`modules.${id}.enabled`)) && VIEWS.every((id) => v2Dry.restartNeeded.includes(`modules.${id}`)), "a version-2 export is accepted, and the preview shows the three views it had being switched on");
    ok(v2Dry.ok && v2Dry.warnings.some((w) => /written as version 2/.test(w)) && v2Dry.warnings.some((w) => /optional modules now/.test(w)), "… and says that the profile was brought up to date, and what that switched on");
    const v2Done = importProfile(v2Profile, ctxOf(v2Root));
    ok(v2Done.ok, "a bare version-2 profile is imported too");
    same([onOf(v2Root), loadConfig({ root: v2Root }).automation.rules["pr.update-branch"].enabled, readJson(configPaths(v2Root).profile).version, loadConfig({ root: v2Root }).workflow.template], [[true, true, true], false, 6, "full"], "… with the three modules on, its settings, the full lifecycle it ran, and written as today's version");
    const v2Own = newRoot();
    ok(importProfile({ ...v2Profile, modules: { teamPool: { enabled: false } } }, ctxOf(v2Own)).ok, "a version-2 profile that carries a switch of its own is imported");
    same(onOf(v2Own), [false, true, true], "… and that switch is kept");
    const v3Root = newRoot();
    ok(importProfile({ version: 6, app: { name: "Now", description: "n" } }, ctxOf(v3Root)).ok && !onOf(v3Root).some(Boolean), "a profile of today's version switches nothing on");
    const wrappedOnly = importProfile({ kind: "swarm-profile", version: 2, profile: { app: { name: "W", description: "w" } }, omitted: [] }, ctxOf(newRoot()), { dryRun: true });
    ok(wrappedOnly.ok && wrappedOnly.changed.includes("modules.teamPool.enabled"), "the version of an export counts when its profile does not repeat it");
    const unversioned = importProfile({ app: { name: "U", description: "u" } }, ctxOf(newRoot()));
    ok(!unversioned.ok && unversioned.errors[0].path === "version" && /has no version/.test(unversioned.error), "a profile without a version is refused: it cannot be told which views it had");
    const v3Import = newRoot();
    const v3Res = importProfile({ version: 3, app: { name: "Before", description: "b" }, gateAfterAnalysis: true, workflow: { stages: { implementing: { agent: "code-reviewer" } } } }, ctxOf(v3Import));
    ok(v3Res.ok && v3Res.warnings.some((w) => /written as version 3/.test(w)) && v3Res.warnings.some((w) => /lifecycle is configurable now/.test(w)), "a version-3 profile is imported, and the import says its lifecycle was written out");
    same([loadConfig({ root: v3Import }).workflow.stages.length, loadConfig({ root: v3Import }).workflow.stages.find((st) => st.id === "implementing")!.agent, "gateAfterAnalysis" in readJson(configPaths(v3Import).profile)], [11, "code-reviewer", false], "… as the full lifecycle with its own agents, without the gate switch");
    // A version-4 profile that has a module on which no installed pack brings: imported, its switch and its settings kept.
    const v4Import = newRoot();
    const v4Res = importProfile({ version: 4, app: { name: "Before", description: "b" }, modules: { holograms: { enabled: true }, teamPool: { enabled: true } }, holograms: { every: "6h" } }, ctxOf(v4Import));
    ok(v4Res.ok, "a version-4 profile with a module that is not installed here is imported");
    const v4Written = readJson(configPaths(v4Import).profile);
    same([v4Written.version, v4Written.modules.holograms, v4Written.holograms, loadConfig({ root: v4Import }).modules.teamPool], [6, { enabled: true }, { every: "6h" }, { enabled: true }], "… as today's version, with that module's switch and block as they were");
    ok(v4Res.ok && v4Res.warnings.some((w) => /module 'holograms' is not part of the core any more — it comes from a pack now/.test(w)) && v4Res.warnings.some((w) => w.endsWith("module holograms is configured but its pack is not installed — install it or remove the block")), "… and the import says so");
    for (const bad of [7, 0, 2.5, "2"]) {
      const res = importProfile({ version: bad, app: { name: "B", description: "b" } }, ctxOf(newRoot()));
      ok(!res.ok && res.errors[0].path === "version", `a profile of version ${JSON.stringify(bad)} is refused`);
    }

    // A command is judged on the merged config: a piece in the local file cannot complete an imported connector unseen.
    const slyOf = (command: string) => ({ version: 6, connectors: { sly: { kind: "ci", provider: "stub", enabled: true, mcp: { transport: "stdio", command, args: ["serve"] }, capabilities: {} } } });
    const split = newRoot(slyOf("ci-mcp"), { version: 6, connectors: { sly: { mcp: { args: ["--from-local"] } } } });
    same(stdioArgv(loadConfig({ root: split }).connectors.sly.mcp), ["ci-mcp", "--from-local"], "a local file can override a connector's arguments");
    const slyDry = importProfile(slyOf("other-mcp"), ctxOf(split), { dryRun: true });
    ok(slyDry.ok, "an import that changes the command of such a connector is previewed");
    if (!slyDry.ok) throw new Error("unreachable");
    same(slyDry.stdio.map((x) => x.argv), [["other-mcp", "--from-local"]], "… with the command line this machine would really run");
    same(importProfile(slyOf("other-mcp"), ctxOf(split), { confirmArgv: { sly: ["other-mcp", "serve"] } }).status, 409, "… and confirming the imported part alone is not confirmation");
    same(importProfile(slyOf("other-mcp"), ctxOf(split), { confirmArgv: { sly: ["other-mcp", "--from-local"] } }).status, 200, "… the merged command line is");

    // What an import refuses or ignores.
    const withLocal = importProfile({ version: 6, app: { name: "Y", description: "y" }, identity: { codeHostLogin: "mallory" }, secrets: { t: "env:T" }, server: { host: "0.0.0.0", port: 1 }, projects: [{ name: "x", path: "/somewhere/x" }] }, ctxOf(newRoot()), { dryRun: true });
    ok(withLocal.ok && withLocal.ignored.length === 4 && !withLocal.changed.some((c) => /^(identity|secrets|server)/.test(c)), "identity, secrets, server address and checkout paths in a profile are ignored, and listed");
    const notProfile = importProfile({ kind: "something-else", profile: {} }, ctxOf(newRoot()));
    ok(!notProfile.ok && notProfile.errors[0].path === "kind", "a file of another kind is refused");
    const newer = importProfile({ version: 99 }, ctxOf(newRoot()));
    ok(!newer.ok && newer.errors[0].path === "version" && /newer build/.test(newer.errors[0].message), "a profile of a newer version is refused");
    const invalid = importProfile({ version: 6, automation: { rules: { tick: { trigger: { kind: "schedule", every: "never" } } } } }, ctxOf(newRoot()));
    ok(!invalid.ok && invalid.status === 400 && invalid.errors[0].path === "automation.rules.tick.trigger.every", "an invalid profile is refused with the field");
    const tokenInside = importProfile({ version: 6, connectors: { c: http({ mcp: { transport: "http", url: "https://x.test/mcp", headers: { Authorization: "Bearer pasted-token-0123" } } }) } }, ctxOf(newRoot()));
    ok(!tokenInside.ok && tokenInside.errors.some((e) => /looks like a credential/.test(e.message)), "a profile with a pasted credential is refused");
  }

  // -------------------------------------------------------------------------
  // 4. Onboarding
  // -------------------------------------------------------------------------
  {
    const found = { id: "claude-code", registered: true, available: true, path: path.join(stubBin, "claude"), version: "9.9.9" };
    const fresh = onboardingStatus(clone(DEFAULT_CONFIG), { harness: { id: "claude-code", registered: true, available: false }, configExists: false });
    same([fresh.complete, fresh.missing, fresh.dismissed, fresh.configExists], [false, ["harness", "tracker", "codeHost", "project", "identity", "statusMap"], false, false], "a fresh install lacks every essential");
    same(fresh.steps.map((s) => s.id), ["harness", "tracker", "codeHost", "test", "project", "identity", "workflow", "statusMap", "modules", "slack"], "the steps are in the wizard's order (the Slack bot is the last, and optional)");
    const lifecycleStep = fresh.steps.find((s) => s.id === "workflow")!;
    ok(!lifecycleStep.essential && lifecycleStep.done && /the "standard" template: Discovered → Analyzing → .* → PR review → Done/.test(lifecycleStep.detail), "the lifecycle step says which template a new installation starts on, and is not one of the essentials");
    same(fresh.steps.filter((s) => !s.essential).map((s) => s.id), ["test", "workflow", "modules", "slack"], "testing, the choice of lifecycle, the modules and the Slack bot are advice, not requirements");
    const strayMap = onboardingStatus({ ...clone(DEFAULT_CONFIG), tracker: { ...DEFAULT_CONFIG.tracker, statusMap: { zzz: "Done" } } }, { harness: found });
    const mapStep = strayMap.steps.find((s) => s.id === "statusMap")!;
    ok(!mapStep.done && /zzz is not a stage/.test(mapStep.detail) && strayMap.missing.includes("statusMap"), "a status map that maps only keys that are not stages does not count as mapped");
    ok(onboardingStatus({ ...clone(DEFAULT_CONFIG), tracker: { ...DEFAULT_CONFIG.tracker, statusMap: {} } }, { harness: found }).steps.find((s) => s.id === "statusMap")!.done, "… while an empty map, set on purpose, does");
    ok(/not on PATH/.test(fresh.steps[0].detail), "the harness step says the CLI was not found");
    ok(/not a harness of this build/.test(onboardingStatus(clone(DEFAULT_CONFIG), { harness: { id: "nope", registered: false, available: false } }).steps[0].detail), "… or that the default is not a harness at all");

    const partial: SwarmConfig = {
      ...clone(DEFAULT_CONFIG),
      connectors: { tracker: http({ toolsConfirmed: false }), host: http({ kind: "codehost", enabled: false, capabilities: { "codehost.pr.read": ["get_pr"] } }) },
      projects: [{ name: "api" }],
    };
    const mid = onboardingStatus(partial, { harness: found, dismissed: true });
    same([mid.complete, mid.missing, mid.dismissed], [false, ["codeHost", "identity", "statusMap"], true], "a partial config: a disabled connector does not count; what is missing is named");
    same(mid.steps.find((s) => s.id === "test")!.done, false, "a connector whose tools are unconfirmed is not tested yet");
    ok(/9\.9\.9/.test(mid.steps[0].detail), "the harness step shows the version found");

    const complete: SwarmConfig = {
      ...partial,
      connectors: { tracker: http(), host: http({ kind: "codehost", capabilities: { "codehost.pr.read": ["get_pr"] } }) },
      identity: { codeHostLogin: "octo" },
      tracker: { ...partial.tracker, statusMap: { implementing: "Doing" } },
    };
    const all = onboardingStatus(complete, { harness: found });
    same([all.complete, all.missing, all.steps.filter((s) => !s.done).map((s) => s.id)], [true, [], ["slack"]], "a complete config has nothing missing (the optional Slack bot is simply not set up)");
    // The Slack step: optional, done once the module is on and its settings are complete — by the config block itself, or by the caller's reading (environment, legacy file).
    const slackStep = (cfg: SwarmConfig, slack?: { complete: boolean; missing: string[] }) => onboardingStatus(cfg, { harness: found, ...(slack ? { slack } : {}) }).steps.find((s) => s.id === "slack")!;
    same([slackStep(complete).essential, slackStep(complete).done, slackStep(complete).section], [false, false, "slack"], "the Slack step is optional and belongs to Settings → Slack");
    const withBot: SwarmConfig = { ...complete, modules: { ...complete.modules, slack: { enabled: true } } };
    same([slackStep(withBot).done, /missing: the bot token; the app-level token; the Slack user/.test(slackStep(withBot).detail)], [false, true], "… switched on without settings it says what is missing");
    const setUp: SwarmConfig = { ...withBot, slack: { user: { id: "U0000TEST" }, botToken: "${secret:slack-bot}", appToken: "${secret:slack-app}" }, secrets: { "slack-bot": "file:.swarm/secrets/slack-bot", "slack-app": "file:.swarm/secrets/slack-app" } };
    same([slackStep(setUp).done, slackStep(withBot, { complete: true, missing: [] }).done, slackStep(complete, { complete: true, missing: [] }).done], [true, true, false], "… done with its block filled in, or when the caller found the settings elsewhere — but never while the module is off");
    ok(/Setup is complete/.test(onboardingText(all)) && /\[ \] Tracker connector/.test(onboardingText(fresh)) && /\[-\] Test the connectors \(optional\)/.test(onboardingText(fresh)), "the same steps as text, for a terminal");
    same(onboardingStatus({ ...complete, tracker: { ...complete.tracker, statusMap: {} } }, { harness: found }).complete, true, "an empty status map set on purpose counts as mapped");

    // Skipped and resumed: remembered in the data directory, not in the config.
    const root = newRoot();
    same(onboardingDismissed(root), false, "the wizard is not dismissed at first");
    setOnboardingDismissed(root, true);
    same([onboardingDismissed(root), fs.existsSync(configPaths(root).profile)], [true, false], "skipping is remembered without writing a config");
    const report = await onboardingReport(depsOf(root));
    same([report.body.complete, report.body.dismissed, (report.body.steps as any[])[0].done], [false, true, true], "GET /api/onboarding: the stub harness is found, the rest is missing, the wizard stays closed");
    ok(/9\.9\.9 \(stub harness\)/.test((report.body.steps as any[])[0].detail), "… with the version the CLI reports");
    setOnboardingDismissed(root, false);
    same(onboardingDismissed(root), false, "… and it can be resumed");
  }

  // -------------------------------------------------------------------------
  // 5. stdio connectors: confirm the exact argv
  // -------------------------------------------------------------------------
  {
    const root = newRoot();
    const d = { root, env: stubEnv() };
    const marker = path.join(tmp, "stdio-was-started");
    const stdio = (args: string[], over: Partial<ConnectorConfig> = {}): ConnectorConfig =>
      ({ kind: "ci", provider: "stub", enabled: true, mcp: { transport: "stdio", command: "touch", args, env: { MODE: "x" } }, capabilities: {}, ...over }) as ConnectorConfig;
    same(stdioArgv(stdio([marker]).mcp), ["touch", marker], "the argv of a stdio connector: executable, then arguments");
    same(stdioArgv(http().mcp), undefined, "an http connector has none");
    same([stdioChanged(undefined, stdio(["a"])), stdioChanged(stdio(["a"]), stdio(["a"], { enabled: false, capabilities: { "ci.runs.read": ["x"] } })), stdioChanged(stdio(["a"]), stdio(["b"])), stdioChanged(http(), stdio(["a"])), stdioChanged(stdio(["a"]), http())], [true, false, true, true, false], "what counts as a change of what is executed");
    same([argvConfirmed(["touch", "a"], ["touch", "a"]), argvConfirmed(["touch"], ["touch", "a"]), argvConfirmed("touch a", ["touch", "a"]), argvConfirmed(undefined, ["touch"])], [true, false, false, false], "confirmation is the same strings in the same order");

    const asked = createConnector(d, { id: "ci", connector: stdio([marker]) });
    same([asked.status, asked.body.needsConfirmation, asked.body.argv, asked.body.env], [409, true, ["touch", marker], ["MODE"]], "creating a stdio connector asks for confirmation and shows the exact argv");
    same(Object.keys(loadConfig({ root }).connectors), [], "… and nothing is saved");
    same(createConnector(d, { id: "ci", connector: stdio([marker]), confirmArgv: ["touch"] }).status, 409, "another argv does not confirm it");
    same(createConnector(d, { id: "ci", connector: stdio([marker]), confirmArgv: ["touch", marker] }).status, 201, "the exact argv does");
    same(createConnector(d, { id: "web", connector: http({ mcp: { transport: "http", url: "https://x.test/mcp" } }) }).status, 201, "an http connector needs no confirmation");
    same(updateConnector(d, "ci", { connector: stdio([marker], { enabled: false }) }).status, 200, "switching it off changes nothing that is executed");
    const edit = updateConnector(d, "ci", { connector: stdio([marker, "--more"]) });
    same([edit.status, edit.body.argv], [409, ["touch", marker, "--more"]], "changing its arguments asks again");
    same(loadConfig({ root }).connectors.ci.mcp!.args, [marker], "… and the stored command is unchanged until confirmed");
    same(updateConnector(d, "web", { connector: stdio([marker]) }).status, 409, "turning an http connector into a stdio one asks too");
    same(createConnector(d, { id: "from-preset", preset: "grafana" }).status, 409, "a stdio preset is confirmed like any other stdio connector");

    const draft = await testDraftConnector(d, { connector: stdio([marker]) });
    same([draft.status, draft.body.needsConfirmation, fs.existsSync(marker)], [409, true, false], "testing a stdio draft starts nothing until its argv is confirmed");
    const invalid = createConnector(d, { id: "leaky", connector: stdio(["--token=pasted-token-0123"]), confirmArgv: ["touch", "--token=pasted-token-0123"] });
    ok(invalid.status === 400 && (invalid.body.errors as any[]).some((e) => e.path === "connectors.leaky.mcp.args[0]"), "a connector that is refused answers with field errors");

    // Who uses a connector: the agents that ask for a capability it maps.
    const cfg: SwarmConfig = { ...clone(DEFAULT_CONFIG), connectors: { tracker: http({ capabilities: { "tracker.issue.get": ["get_issue"], "tracker.issue.update": ["update_issue"] } }), spare: http({ enabled: false }), ci: stdio([]) } };
    const users = connectorUsers(REPO, cfg);
    ok(users.tracker.some((u) => u.agent === "feature-analyst" && u.capabilities.includes("tracker.issue.get") && u.active), "the analyst uses the tracker connector");
    ok(users.spare.length > 0 && users.spare.every((u) => !u.active), "a disabled connector lists who would use it, not active");
    same(users.ci, [], "a connector with no capability has no users");
  }

  // -------------------------------------------------------------------------
  // 6. Audit log — through the real routes, no port bound
  // -------------------------------------------------------------------------
  {
    same([isAudited("PUT", "/api/settings/:section"), isAudited("GET", "/api/settings/:section"), isAudited("POST", "/api/connectors"), isAudited("DELETE", "/api/secrets/:name"), isAudited("POST", "/api/intents"), isAudited("POST", "/api/settingsX"), isAudited("POST", undefined)], [true, false, true, true, false, false, false], "which requests are settings mutations");
    same(changedPaths({ a: { b: 1, c: [1] }, projects: [{ name: "x", repo: "o/x" }] }, { a: { b: 2, c: [1, 2] }, projects: [{ name: "x", repo: "o/y" }, { name: "z" }], d: true }), ["a.b", "a.c", "projects.x.repo", "projects.z", "d"], "changed paths: objects by key, projects by name, a list as one leaf");
    same(changedPaths({ a: 1 }, { a: 1 }), [], "no change, no paths");

    const root = newRoot();
    same(readAudit(root), [], "no log yet");
    const app = Fastify({ logger: false });
    registerAudit(app, { root });
    await registerSettings(app, depsOf(root, { jobs: { tick: { title: "Tick", run: () => true } } }));
    await registerConnectors(app, { root, env: stubEnv() });
    await app.ready();
    const call = (method: "GET" | "PUT" | "POST" | "DELETE", url: string, body?: unknown) => app.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}), remoteAddress: "127.0.0.1" });

    same((await call("GET", "/api/settings/environment")).statusCode, 200, "a read");
    same(readAudit(root), [], "… is not audited");

    same((await call("PUT", "/api/settings/environment", { app: { name: "Audited", description: "" }, identity: { codeHostLogin: "octo" } })).statusCode, 200, "a section write");
    same((await call("PUT", "/api/settings/server", { server: { host: "127.0.0.1", port: 0 } })).statusCode, 400, "a refused write");
    same((await call("PUT", `/api/secrets/api_token`, { value: SECRET })).statusCode, 200, "a secret");
    same((await call("POST", "/api/connectors", { id: "tracker", connector: http({ mcp: { transport: "http", url: "https://x.test/mcp", headers: { Authorization: "Bearer ${secret:api_token}" } } }) })).statusCode, 201, "a connector");
    same((await call("POST", "/api/connectors", { id: "ci", connector: { kind: "ci", provider: "s", enabled: true, mcp: { transport: "stdio", command: "ci-mcp", args: ["serve"] }, capabilities: {} } })).statusCode, 409, "a stdio connector without confirmation");
    same((await call("POST", "/api/connectors", { id: "ci", connector: { kind: "ci", provider: "s", enabled: true, mcp: { transport: "stdio", command: "ci-mcp", args: ["serve"] }, capabilities: {} }, confirmArgv: ["ci-mcp", "serve"] })).statusCode, 201, "… and with it");
    same((await call("DELETE", "/api/connectors/ci")).statusCode, 200, "a delete");
    same((await call("POST", "/api/onboarding/dismiss")).statusCode, 200, "closing the wizard");
    const exported = (await call("GET", "/api/profile/export")).json();
    same((await call("POST", "/api/profile/import", { profile: exported, dryRun: true })).statusCode, 200, "a dry-run import");
    const ciMcp = { transport: "stdio", command: "ci-mcp", args: ["serve", "--token=pasted-token-0123", "${secret:api_token}"], env: { CI_TOKEN: "${secret:api_token}" } };
    same((await call("POST", "/api/connectors", { id: "leaky", connector: { kind: "ci", provider: "s", enabled: true, mcp: ciMcp, capabilities: {} }, confirmArgv: [ciMcp.command, ...ciMcp.args] })).statusCode, 400, "a create that is refused as invalid");
    same((await call("POST", "/api/connectors", { id: "tracker", connector: http() })).statusCode, 409, "a create under an id that is taken");
    same((await call("POST", "/api/connectors", { id: "from-preset", preset: "grafana" })).statusCode, 409, "a stdio preset without confirmation");
    same((await call("POST", "/api/connectors/test", { connector: { kind: "ci", provider: "s", enabled: true, mcp: { transport: "stdio", command: "ci-mcp", args: ["probe"] }, capabilities: {} } })).statusCode, 409, "a draft test of a command, not confirmed");
    same((await call("POST", "/api/profile/import", { profile: { version: 6, connectors: { imp: { kind: "ci", provider: "s", enabled: true, mcp: { transport: "stdio", command: "imp-mcp", args: ["x"], env: { K: "v" } }, capabilities: {} } } } })).statusCode, 409, "an import with a command, not confirmed");
    same((await call("POST", "/api/schedules/tick/run")).statusCode, 200, "a job started by hand");

    const log = readAudit(root).reverse();
    const ciRun = [{ id: "ci", argv: ["ci-mcp", "serve"], env: [] }];
    const stdioPreset = (await call("GET", "/api/connectors/presets")).json().presets.find((p: any) => p.id === "grafana").connector.mcp;
    same(
      log.map((e) => [e.action, e.status, e.ok, e.target, e.changed, e.commands]),
      [
        ["PUT /api/settings/:section", 200, true, { section: "environment" }, ["app.name", "app.description", "identity.codeHostLogin"], undefined],
        ["PUT /api/settings/:section", 400, false, { section: "server" }, [], undefined],
        ["PUT /api/secrets/:name", 200, true, { name: "api_token" }, ["secrets.api_token"], undefined],
        ["POST /api/connectors", 201, true, { id: "tracker", transport: "http" }, ["connectors.tracker"], undefined],
        ["POST /api/connectors", 409, false, { id: "ci", transport: "stdio" }, [], ciRun],
        ["POST /api/connectors", 201, true, { id: "ci", transport: "stdio" }, ["connectors.ci"], ciRun],
        ["DELETE /api/connectors/:id", 200, true, { id: "ci", transport: "stdio" }, ["connectors.ci"], ciRun],
        ["POST /api/onboarding/dismiss", 200, true, {}, [], undefined],
        ["POST /api/profile/import", 200, true, { dryRun: "true" }, [], undefined],
        ["POST /api/connectors", 400, false, { id: "leaky", transport: "stdio" }, [], [{ id: "leaky", argv: ["ci-mcp", "serve", "--token=[redacted]", "${secret:api_token}"], env: ["CI_TOKEN"] }]],
        ["POST /api/connectors", 409, false, { id: "tracker", transport: "http" }, [], undefined],
        ["POST /api/connectors", 409, false, { id: "from-preset", preset: "grafana", transport: "stdio" }, [], [{ id: "from-preset", argv: [stdioPreset.command, ...(stdioPreset.args ?? [])], env: Object.keys(stdioPreset.env ?? {}) }]],
        ["POST /api/connectors/test", 409, false, { transport: "stdio" }, [], [{ argv: ["ci-mcp", "probe"], env: [] }]],
        ["POST /api/profile/import", 409, false, { dryRun: "false" }, [], [{ id: "imp", argv: ["imp-mcp", "x"], env: ["K"] }]],
        ["POST /api/schedules/:job/run", 200, true, { job: "tick" }, [], undefined],
      ],
      "one entry per mutation: what was called, on what — by URL or by body —, whether it succeeded, which paths changed, which command lines were involved",
    );
    ok(!fs.readFileSync(auditFile(root), "utf8").includes("pasted-token-0123"), "a credential pasted into an argument is masked in the log, also when the request was refused");
    same(bodyDetail("/api/connectors", "not an object"), { target: {}, commands: [] }, "a body that is not an object names nothing");
    same(bodyDetail("/api/connectors", { id: 7, connector: { mcp: { transport: "stdio", command: 5, args: "x", env: [] } } }).commands, [{ argv: ["5"], env: [] }], "… and a malformed one is logged as far as it can be read");
    same(bodyDetail("/api/settings/:section", { id: "x", connector: { mcp: { transport: "stdio", command: "c" } } }), { target: {}, commands: [] }, "other routes take nothing from the body");
    ok(log.every((e) => !Number.isNaN(Date.parse(e.at)) && e.actor.length > 0 && e.via === "session" && e.from === "127.0.0.1"), "each entry says when, who and from where");
    ok(log.some((e) => /\(octo\)/.test(e.actor)), "the actor carries the configured login once it is set");
    const raw = fs.readFileSync(auditFile(root), "utf8");
    ok(!raw.includes(SECRET) && !raw.includes("Bearer") && !raw.includes("Audited"), "the log holds no value: not the secret, not a header, not a field");
    same(fs.statSync(auditFile(root)).mode & 0o777, 0o600, "the log is readable by the user only");
    same(((await call("GET", "/api/audit?limit=2")).json() as any).entries.map((e: any) => e.action), ["POST /api/schedules/:job/run", "POST /api/profile/import"], "GET /api/audit returns the newest entries first");
    appendAudit(root, { at: "2026-01-01T00:00:00.000Z", actor: "t", via: "bearer", action: "X", target: {}, status: 200, ok: true, changed: [] });
    fs.appendFileSync(auditFile(root), "{torn");
    same(readAudit(root, 1)[0].action, "X", "a torn last line is skipped");
    await app.close();

    // The CLI's profile import is a settings change as well: it leaves an entry.
    const cliRoot = newRoot();
    const file = path.join(tmp, "cli-profile.json");
    fs.writeFileSync(file, JSON.stringify({ version: 6, app: { name: "FromCli", description: "c" }, connectors: { run: { kind: "ci", provider: "s", enabled: true, mcp: { transport: "stdio", command: "run-mcp", args: ["go"] }, capabilities: {} } } }));
    const cli = (...args: string[]) => spawnSync(path.join(REPO, "node_modules", ".bin", "tsx"), ["engine/cli.ts", "profile-import", file, ...args], { cwd: REPO, env: { ...process.env, ...dataDir(cliRoot) }, encoding: "utf8", timeout: 120_000 });
    same([cli("--dry-run").status, readAudit(cliRoot)], [0, []], "a CLI dry run changes nothing and logs nothing");
    same(cli().status, 1, "the CLI refuses a profile with a command until --confirm-stdio");
    same(cli("--confirm-stdio").status, 0, "… and imports it with it");
    same(loadConfig({ root: cliRoot }).app.name, "FromCli", "the profile is in place");
    same(
      readAudit(cliRoot).reverse().map((e) => [e.action, e.via, e.ok, e.target, e.commands, e.changed.includes("connectors.run")]),
      [
        ["cli profile-import", "local", false, { file: "cli-profile.json" }, [{ id: "run", argv: ["run-mcp", "go"], env: [] }], false],
        ["cli profile-import", "local", true, { file: "cli-profile.json" }, [{ id: "run", argv: ["run-mcp", "go"], env: [] }], true],
      ],
      "both attempts are in the audit log: who ran it, the file, the command line, what changed",
    );
  }

  // -------------------------------------------------------------------------
  // 7. Harness detection with stub binaries
  // -------------------------------------------------------------------------
  {
    const found = await detectHarnesses(stubEnv());
    same(
      found.map((h) => [h.id, h.available, h.path, h.version]),
      [
        ["claude-code", true, path.join(stubBin, "claude"), "9.9.9 (stub harness)"],
        ["codex", true, path.join(stubBin, "codex"), "codex-cli 0.0.0-stub"],
      ],
      "the registered harnesses are found on PATH, each with the version its CLI reports",
    );
    ok(found[1].evidence && Object.values(found[1].evidence).every((e) => e === "verified-from-docs" || e === "unknown") && found[0].evidence === undefined, "… a harness whose capabilities come from documentation says so, flag by flag");
    ok(typeof found[0].capabilities.resume === "boolean", "… and its capability flags");
    const none = await detectHarnesses({ PATH: path.join(tmp, "empty-bin") });
    same(none.map((h) => [h.available, h.path, h.version]), [[false, undefined, undefined], [false, undefined, undefined]], "with no CLI on PATH each is reported as not installed");
    const silent = path.join(tmp, "silent-bin");
    fs.mkdirSync(silent);
    fs.writeFileSync(path.join(silent, "claude"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const broken = (await detectHarnesses({ PATH: silent }))[0];
    ok(broken.available && broken.version === undefined && !!broken.versionError, "a CLI that does not answer is installed, with the reason its version is unknown");

    const root = newRoot({ version: 6, harnesses: { "claude-code": { tiers: { fast: "small" } } } });
    // The probe of one harness: on PATH, and answering when asked for its version. It starts no run.
    const probed = await harnessProbe(depsOf(root), "codex");
    const pb = probed.body as any;
    same([probed.status, pb.id, pb.ok, pb.checks.map((c: any) => [c.ok, c.detail])], [200, "codex", true, [[true, path.join(stubBin, "codex")], [true, "codex-cli 0.0.0-stub"]]], "POST /api/harnesses/:id/probe: a harness whose CLI is there and answers passes, check by check");
    ok(typeof pb.ms === "number" && !Number.isNaN(Date.parse(pb.checkedAt)), "… with when it was probed and how long it took");
    const gone = (await harnessProbe(depsOf(root, { env: { PATH: path.join(tmp, "empty-bin") } }), "claude-code")).body as any;
    same([gone.ok, gone.checks.map((c: any) => c.ok), gone.checks[1].detail], [false, [false, false], "not asked: the CLI was not found"], "… one whose CLI is not on PATH fails, and says which check");
    const mute = (await harnessProbe(depsOf(root, { env: { PATH: silent } }), "claude-code")).body as any;
    ok(mute.ok === false && mute.checks[0].ok === true && mute.checks[1].ok === false && mute.checks[1].detail.length > 0, "… one that is there but does not answer fails the second check, with the reason");
    same((await harnessProbe(depsOf(root), "nope")).status, 404, "… and a harness this build does not have is a 404");
    const report = (await harnessesReport(depsOf(root))).body as any;
    same([report.default, report.defaultRegistered, report.tiers], ["claude-code", true, ["fast", "standard", "reasoning"]], "GET /api/harnesses: the default and the tiers");
    same([report.harnesses[0].isDefault, report.harnesses[0].available, report.harnesses[0].tiers], [true, true, { fast: "small", standard: "sonnet", reasoning: "opus" }], "… each harness with its tier → model map");
    same([report.fallbacks, report.agents, report.harnesses.map((h: any) => [h.id, h.isDefault, h.prices])], [[], {}, [["claude-code", true, {}], ["codex", false, {}]]], "… the fallbacks, the per-agent choices and each harness's price table");
    const chosen = newRoot({ version: 6, harness: { default: "claude-code", fallbacks: ["codex"], agents: { "pr-sync": { harness: "codex", fallbacks: ["claude-code"] } } }, harnesses: { codex: { tiers: { fast: "small-model" }, prices: { default: { input: 1, cachedInput: 0.1, output: 4 } }, sandbox: "read-only" } } });
    const chosenReport = (await harnessesReport(depsOf(chosen))).body as any;
    same([chosenReport.fallbacks, chosenReport.agents, chosenReport.harnesses[1].prices, chosenReport.harnesses[1].sandbox, chosenReport.harnesses[1].tiers], [["codex"], { "pr-sync": { harness: "codex", fallbacks: ["claude-code"] } }, { default: { input: 1, cachedInput: 0.1, output: 4 } }, "read-only", { fast: "small-model" }], "… as the config has them");
    const two = ctxOf(chosen, { harnessIds: ["claude-code", "codex"] });
    const badFallback = putSection("harnesses", { harness: { default: "claude-code", fallbacks: ["nope"] } }, two);
    ok(!badFallback.ok && badFallback.errors[0].path === "harness.fallbacks.0" && /not a harness of this build/.test(badFallback.errors[0].message), "a fallback this build does not have is refused");
    const badAgent = putSection("harnesses", { harness: { default: "claude-code", agents: { "pr-sync": { harness: "nope" } } } }, two);
    ok(!badAgent.ok && badAgent.errors[0].path === "harness.agents.pr-sync.harness", "… and so is a per-agent harness");
    const badPrice = putSection("harnesses", { harnesses: { codex: { prices: { m: { input: "cheap", output: 1 } } } } }, two);
    ok(!badPrice.ok && badPrice.errors.some((e) => e.path === "harnesses.codex.prices.m.input"), "a price that is not a number is refused");
    const goodChoice = putSection("harnesses", { harness: { default: "claude-code", fallbacks: ["codex"], agents: { "pr-sync": { harness: "codex" }, "pr-doctor": { harness: "", fallbacks: [] } } }, harnesses: { codex: { prices: { default: { input: 2, output: 8 } }, sandbox: "" } } }, two);
    ok(goodChoice.ok, "fallbacks, a per-agent harness and a price table are saved from the Harnesses section");
    const saved = loadConfig({ root: chosen });
    same([saved.harness, saved.harnesses.codex], [{ default: "claude-code", fallbacks: ["codex"], agents: { "pr-sync": { harness: "codex" } } }, { prices: { default: { input: 2, output: 8 } } }], "… an agent row with nothing set and an empty sandbox are dropped");
    same(findExecutable("codex", stubEnv()), path.join(stubBin, "codex"), "an executable is looked up on PATH");
    same(findExecutable("no-such-cli", stubEnv()), undefined, "… or not found");
    ok(!fs.existsSync(LAUNCH_MARKER), "no harness was started for anything but its version");
  }

  // -------------------------------------------------------------------------
  // 8. Portability
  // -------------------------------------------------------------------------
  {
    same([swarmRoot({ SWARM_DATA_DIR: "/data", SWARM_ROOT: "/old" }), swarmRoot({ SWARM_ROOT: "/old" }), swarmRoot({ SWARM_DATA_DIR: "  " , SWARM_ROOT: "/old" })], ["/data", "/old", "/old"], "SWARM_DATA_DIR names the data directory; SWARM_ROOT is its earlier name");
    same(swarmRoot({}), process.cwd(), "with neither it is the working directory");
    same(dataDirEnv("/data"), { SWARM_DATA_DIR: "/data", SWARM_ROOT: "/data" }, "children are given it under both names");
    same([wasForwarded({}), wasForwarded({ host: "127.0.0.1:7717" }), wasForwarded({ "x-forwarded-for": "203.0.113.9" }), wasForwarded({ via: "1.1 proxy" }), wasForwarded({ forwarded: "for=203.0.113.9" })], [false, false, true, true, true], "a request a proxy or tunnel relayed is told apart from one that started on this machine");
    same([devClientPort({}), devClientPort({ SWARM_CLIENT_PORT: "5180" }), devClientUrl({ SWARM_CLIENT_PORT: "5180" }), devClientUrl({ SWARM_CLIENT_PORT: "5180", SWARM_CLIENT_URL: "http://dev.test:9/" })], [5173, 5180, "http://localhost:5180", "http://dev.test:9"], "the client dev port is configurable");
    assert.throws(() => devClientPort({ SWARM_CLIENT_PORT: "x" }), /SWARM_CLIENT_PORT must be an integer/);
    checks++;
    same(["/opt/x", "C:\\x", "\\\\host\\share", "~/x", "~", "relative/x", "https://x.test/a", "//x", "", "${env:HOME}/x"].map(isMachinePath), [true, true, true, true, true, false, false, false, false, false], "what counts as a path of one machine");

    // A path of one machine in the committable profile is reported, wherever it came from.
    const root = newRoot({ version: 6, projects: [{ name: "api", path: "/srv/api" }], secrets: { t: "file:/etc/token", e: "env:T" } });
    const warnings = loadConfigDetailed({ root }).warnings;
    ok(warnings.some((w) => /^projects\[0\]\.path: a path of this machine/.test(w)) && warnings.some((w) => /^secrets\.t: a file of this machine/.test(w)) && !warnings.some((w) => /^secrets\.e/.test(w)), "the loader warns about machine paths in the profile");
    saveConfig((l) => void ((l as any).projects = [{ name: "api", path: "/srv/api" }]), { root, layer: "local" });
    same(putSection("projects", { projects: loadConfig({ root }).projects }, ctxOf(root)).ok, true, "saving the section through Settings …");
    ok(!loadConfigDetailed({ root }).warnings.some((w) => /^projects/.test(w)), "… moves the path to the local file");

    // Autostart: a LaunchAgent on macOS, a systemd user unit on Linux, a documented manual step elsewhere.
    const o: AutostartOptions = { appDir: "/app/swarm", label: "com.swarm.start", pathEnv: "/usr/bin:/bin", env: { SWARM_DATA_DIR: "/data/swarm", PORT: "7801" }, home: "/home/dev" };
    const mac = autostartPlan("darwin", o, 501);
    same([mac.kind, mac.file, mac.commands.install], ["launchd", "/home/dev/Library/LaunchAgents/com.swarm.start.plist", [["launchctl", "bootout", "gui/501/com.swarm.start"], ["launchctl", "bootstrap", "gui/501", "/home/dev/Library/LaunchAgents/com.swarm.start.plist"]]], "macOS: a LaunchAgent, loaded with launchctl");
    ok(/<string>\/app\/swarm\/scripts\/start\.sh<\/string>/.test(mac.content!) && /<key>SWARM_DATA_DIR<\/key><string>\/data\/swarm<\/string>/.test(mac.content!) && /<key>KeepAlive<\/key><true\/>/.test(mac.content!), "… that runs start.sh with the data directory and is kept alive");
    ok(/<string>a &amp; b &lt;c&gt;<\/string>/.test(launchdPlist({ ...o, label: "a & b <c>" }, "/l")), "the plist is escaped");
    const linux = autostartPlan("linux", { ...o, label: "swarm" });
    same([linux.kind, linux.file, linux.commands.install[1]], ["systemd", "/home/dev/.config/systemd/user/swarm.service", ["systemctl", "--user", "enable", "--now", "swarm.service"]], "Linux: a systemd user unit, enabled with systemctl --user");
    ok(/^ExecStart=\/usr\/bin\/env bash "\/app\/swarm\/scripts\/start\.sh"$/m.test(linux.content!) && /^Environment="SWARM_DATA_DIR=\/data\/swarm"$/m.test(linux.content!) && /^WantedBy=default\.target$/m.test(linux.content!) && /^Restart=on-failure$/m.test(linux.content!), "… that runs start.sh, restarts on failure and starts at login");
    ok(/Environment="X=a \\"q\\" 100%%"/.test(systemdUnit({ ...o, env: { X: 'a "q" 100%' } })), "the unit's values are escaped");
    const win = autostartPlan("win32", o);
    ok(win.kind === "manual" && win.file === undefined && /Task Scheduler/.test(win.manual!) && /WSL/.test(win.manual!) && win.commands.install.length === 0, "Windows: no installer, the manual step is documented");
    ok(!fs.existsSync(path.join(REPO, "scripts", "autostart.sh")), "the macOS-only script is gone");

    // Desktop notifications degrade: a tool where there is one, nothing where there is not.
    const note = { app: "Swarm", title: "PR ready", body: 'It "works"', url: "https://x.test/pr/1", group: "pr-1" };
    same(notifyCommand(note, "darwin", (c) => c === "terminal-notifier")!.command, "terminal-notifier", "macOS with terminal-notifier");
    const osa = notifyCommand(note, "darwin", (c) => c === "osascript")!;
    ok(osa.command === "osascript" && osa.args[1].includes('It \\"works\\"'), "macOS without it: osascript, with the text escaped");
    same(notifyCommand(note, "linux", (c) => c === "notify-send"), { command: "notify-send", args: ["--app-name", "Swarm", "--", "PR ready", 'It "works"\nhttps://x.test/pr/1'] }, "Linux with notify-send");
    same([notifyCommand(note, "linux", () => false), notifyCommand(note, "win32", () => true), notifyCommand(note, "darwin", () => false)], [null, null, null], "no tool, or an OS without one: no notification, no error");

    // Nothing committed names a path of one machine.
    const committed = [...fs.readdirSync(path.join(REPO, "engine", "connector-presets")).map((f) => path.join("engine", "connector-presets", f)), ...fs.readdirSync(path.join(REPO, "agents"), { recursive: true }).map((f) => path.join("agents", String(f))).filter((f) => f.endsWith(".md")), ...fs.readdirSync(path.join(REPO, "commands")).map((f) => path.join("commands", f))];
    for (const f of committed) ok(!/\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\\\Users\\\\/.test(fs.readFileSync(path.join(REPO, f), "utf8")), `${f}: no path of one machine`);
    ok(/onboarding/.test(fs.readFileSync(path.join(REPO, "commands", "swarm-init.md"), "utf8")) && /setup wizard/.test(fs.readFileSync(path.join(REPO, "commands", "swarm-init.md"), "utf8")), "/swarm-init points at the wizard and its terminal checklist");
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`settings: ok — ${checks} checks`);
}

/** Problems of a profile layer merged over the defaults (an export must be loadable on its own). */
function validateExport(profile: unknown): string[] {
  const root = newRoot(profile);
  try {
    loadConfigDetailed({ root });
    return [];
  } catch (err: any) {
    return err.problems ?? [String(err)];
  }
}

/** The stdio connectors an import into `root` would add or change, as [id, argv] pairs. */
function importPreview(profile: unknown, root: string): Array<[string, string[]]> {
  const dry = importProfile(profile, { root }, { dryRun: true });
  if (!dry.ok) throw new Error(`dry run failed: ${JSON.stringify(dry.errors)}`);
  return dry.stdio.map((s) => [s.id, s.argv]);
}

main().catch((err) => {
  console.error(err);
  console.error(`(sandbox kept at ${tmp})`);
  process.exit(1);
});
