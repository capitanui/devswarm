/**
 * Tracker and code-host neutrality.
 *
 *   1. The code-host module: PR references, addresses, remotes, the default
 *      organisation, team slugs — for the public host and a self-hosted one.
 *   2. Tracker settings: key pattern, issue addresses, the label, status
 *      targets (a status name or a transition), status categories.
 *   3. The normalised issue an agent hands to `reconcile`: neutral names,
 *      the record's own names, the names of state version 1.
 *   4. Config version 1 → 2: the profile and the local layer, on disk, with
 *      a backup; a version-2 file is left alone.
 *   5. State of version 1 loads in the current shape:
 *      feature records, intents, on-demand runs, test environments, PR
 *      snapshots — through the modules and through the engine CLI.
 *   6. The CLI: `reconcile` with normalised issues, a transition-based status
 *      map queuing a transition, and the old command names as aliases.
 *
 * Everything runs in a temporary data dir. Run: npm test.
 */
import assert from "node:assert/strict";
import { dataDir, useDataDir } from "./data-dir.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-test-"));
// The engine modules resolve the state dir when they are imported: keep them off the real one.
useDataDir(path.join(tmp, "import-root"));

const { codeHostOf, slugify } = await import("../engine/codehost.ts");
const config = await import("../engine/config.ts");
const { issueToFields, isClosedCategory } = await import("../engine/tracker.ts");
const stateMigration = await import("../engine/migrations/state.ts");
const { migrateV1Layer, issueUrlTemplateFromBase } = await import("../engine/migrations/config-v1.ts");
const modulesOn = async (cfg: any): Promise<string[]> => (await import("../engine/modules.ts")).enabledModules(cfg).map((m) => m.id);
const { connectorPresetDirs, readConnectorPreset, CONFIG_VERSION, DEFAULT_CONFIG, loadConfig, loadConfigDetailed } = config;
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
// 1. Code host
// ---------------------------------------------------------------------------
{
  const host = codeHostOf({ provider: "github", org: "acme" });
  same([host.provider, host.host, host.origin, host.org], ["github", "github.com", "https://github.com", "acme"], "the public host is the default");
  same(host.prId("acme", "shop", 12), "acme/shop#12", "a PR id");
  same(host.parsePrId("acme/shop#12"), { owner: "acme", repo: "shop", number: 12 }, "a PR id parses");
  same(host.parsePrId("shop#12"), null, "a PR id needs its owner");
  const byUrl = host.parsePrRef("https://github.com/other/api/pull/7/files");
  same(byUrl && [byUrl.owner, byUrl.repo, byUrl.number, byUrl.slug, byUrl.url], ["other", "api", 7, "other/api", "https://github.com/other/api/pull/7"], "a PR address parses, whatever follows the number");
  const bare = host.parsePrRef("shop#3");
  same(bare && [bare.slug, bare.number], ["acme/shop", 3], "a bare repo is in the default organisation");
  same(host.parsePrRef("https://elsewhere.example/other/api/pull/7"), null, "an address on another host is not a PR here");
  same(codeHostOf({ provider: "github" }).parsePrRef("shop#3"), null, "…and without an organisation a bare repo is not enough");
  same(host.prUrl("acme/shop", 12), "https://github.com/acme/shop/pull/12", "PR address");
  same(host.repoUrl("acme/shop"), "https://github.com/acme/shop", "repo address");
  ok(host.branchUrl("acme/shop", "feat/x").startsWith("https://github.com/acme/shop/tree/"), "branch address");
  ok(host.commitUrl("acme/shop", "abc123").endsWith("/acme/shop/commit/abc123"), "commit address");
  const ref = { owner: "acme", repo: "shop", number: 12 };
  ok(host.isReviewUrl("https://github.com/acme/shop/pull/12#pullrequestreview-99", ref), "a review address of that PR");
  ok(!host.isReviewUrl("https://github.com/acme/shop/pull/13#pullrequestreview-99", ref), "…not of another PR");
  ok(!host.isReviewUrl("https://github.com/acme/shop/pull/12", ref), "…and not the PR page itself");
  ok(host.reviewUrlShape(ref).includes("/acme/shop/pull/12"), "the expected shape is spelled out");
  ok(host.isRepoSlug("acme/shop") && !host.isRepoSlug("shop") && !host.isRepoSlug(7), "owner/repo");
  same(host.repoFromRemote("git@github.com:acme/shop.git"), "acme/shop", "ssh remote");
  same(host.repoFromRemote("https://github.com/acme/shop.git"), "acme/shop", "https remote");
  same(host.repoFromRemote("git@elsewhere.example:acme/shop.git"), undefined, "a remote on another host");
  same([host.qualifyRepo("shop"), host.qualifyRepo("other/api")], ["acme/shop", "other/api"], "a bare repo gets the default organisation");
  same([host.stripOrg("acme/shop"), host.stripOrg("other/api")], ["shop", "other/api"], "the default organisation is dropped for display");
  same([host.shortPrId("acme/shop#12"), host.shortPrId("other/api#7")], ["shop#12", "other/api#7"], "…in PR ids too");
  same([host.teamSlug("Core Team"), host.teamSlug("acme/core-team")], ["acme/core-team", "acme/core-team"], "a team name becomes a slug in the organisation");
  same(codeHostOf({ provider: "github" }).teamSlug("Core Team"), undefined, "no organisation, no team slug");
  same(host.teamLabel("acme/core-team"), "Core Team", "a team slug reads as a name");
  same(slugify("Core  Team!"), "core-team", "slugify");
  ok(host.search.authoredOpen("ada").includes("ada") && host.search.reviewRequestedTeam("ada", "acme/core-team").includes("acme/core-team") && host.search.inOrg("acme").includes("acme") && host.search.inRepo("acme/shop").includes("acme/shop"), "search hints in the provider's syntax");

  const own = codeHostOf({ provider: "github", host: "git.corp.example", org: "acme" });
  same([own.origin, own.prUrl("acme/shop", 1)], ["https://git.corp.example", "https://git.corp.example/acme/shop/pull/1"], "a self-hosted server");
  same(own.repoFromRemote("git@git.corp.example:acme/shop.git"), "acme/shop", "…and its remotes");
  same(own.parsePrRef("https://github.com/acme/shop/pull/1"), null, "…the public host is then another host");
  same(codeHostOf({ provider: "" }).provider, "github", "the one implemented provider is the fallback (the config schema refuses any other)");
}

// ---------------------------------------------------------------------------
// 2. Tracker settings
// ---------------------------------------------------------------------------
const cfgOf = (tracker: Partial<SwarmConfig["tracker"]>): SwarmConfig => ({ ...structuredClone(DEFAULT_CONFIG), tracker: { ...structuredClone(DEFAULT_CONFIG.tracker), ...tracker } });
{
  const blank = structuredClone(DEFAULT_CONFIG);
  same([blank.version, CONFIG_VERSION], [6, 6], "config version 6");
  same(blank.app.name, "Swarm", "the product name defaults to Swarm");
  same([blank.tracker.provider, blank.tracker.team, blank.tracker.issueUrlTemplate, blank.codeHost.org], ["", "", "", undefined], "no tracker, team, address or organisation is built in");
  ok(!("linear" in blank.tracker), "no provider-named block");
  same(config.trackerLabel(blank), "tracker", "an unnamed tracker is called the tracker");
  same(config.trackerLabel(cfgOf({ provider: "jira" })), "Jira", "a provider gets its usual spelling");
  same(config.trackerLabel(cfgOf({ provider: "jira", label: "Service Desk" })), "Service Desk", "a label wins");

  const jira = cfgOf({ provider: "jira", keyPattern: "SHOP-\\d+", issueUrlTemplate: "https://tracker.example/browse/{key}" });
  ok(config.isIssueKey(jira, "SHOP-12") && !config.isIssueKey(jira, "CORE-12") && !config.isIssueKey(jira, "xSHOP-12") && !config.isIssueKey(jira, 12), "the key pattern decides what a key is");
  same(config.issueKeysIn(jira, "fix SHOP-12 and SHOP-7 (not CORE-1, not XSHOP-3), SHOP-12 again"), ["SHOP-12", "SHOP-7"], "keys are found in text, once each, on word boundaries");
  same(config.issueUrlFor(jira, "SHOP-12"), "https://tracker.example/browse/SHOP-12", "the issue address comes from the template");
  same(config.issueUrlFor(blank, "SHOP-12"), undefined, "no template, no address");
  ok(config.isTrackerUrl(jira, "https://tracker.example/browse/SHOP-12") && !config.isTrackerUrl(jira, "https://elsewhere.example/browse/SHOP-12"), "an issue address is on the template's host");
  ok(config.isTrackerUrl(blank, "https://anything.example/x") && !config.isTrackerUrl(blank, "ftp://x") && !config.isTrackerUrl(blank, "nope"), "without a template any web address will do");

  // Status targets.
  same(config.statusMapOf(blank), { analyzing: "In Progress", implementing: "In Progress", in_review: "In Review", done: "Done", canceled: "Canceled" }, "an unset status map is the one the stages of the workflow give (each stage's own status)");
  ok(!JSON.stringify(config.statusMapOf(blank)).includes("In Production"), "…which has no status of one team's workflow");
  same(config.statusTargetParts("In Review"), { status: "In Review" }, "a status name");
  same(config.statusTargetParts({ transition: "31", status: "Done" }), { status: "Done", transition: "31" }, "a transition with the status it ends in");
  same(config.statusTargetParts({ transition: "Start work" }), { transition: "Start work" }, "a transition alone");
  same([config.statusTargetParts(""), config.statusTargetParts(undefined), config.statusTargetParts({})], [undefined, undefined, undefined], "nothing is no target");
  same(config.statusTargetText("In Review"), "In Review", "a status reads as its name");
  ok(config.statusTargetText({ transition: "Start work", status: "In Progress" }).includes("Start work") && config.statusTargetText({ transition: "Start work", status: "In Progress" }).includes("In Progress"), "a transition reads with both");

  // Status categories.
  same(config.statusCategoryOf(blank, "started"), "started", "a neutral category is itself");
  same(config.statusCategoryOf(blank, "Started"), "started", "…in any case");
  same(config.statusCategoryOf(blank, "indeterminate"), undefined, "a native name the config does not map is unknown");
  const mapped = cfgOf({ statusCategories: { started: ["indeterminate", "In Progress"], completed: ["done"], canceled: ["Won't Do", "duplicate"] } });
  same([config.statusCategoryOf(mapped, "indeterminate"), config.statusCategoryOf(mapped, "DONE"), config.statusCategoryOf(mapped, "duplicate")], ["started", "completed", "canceled"], "native names map to categories");
  same(config.statusCategoryOf(mapped, undefined, "Won't Do"), "canceled", "…and a status name is tried when there is no category");
  ok(isClosedCategory("completed") && isClosedCategory("canceled") && !isClosedCategory("started") && !isClosedCategory(undefined), "closed categories");

  // Validation.
  const bad = (mutate: (c: any) => void, re: RegExp, what: string): void => {
    const root = fs.mkdtempSync(path.join(tmp, "bad-"));
    fs.mkdirSync(path.join(root, ".swarm"));
    const c: any = { version: 6, tracker: {} };
    mutate(c);
    fs.writeFileSync(path.join(root, ".swarm", "config.json"), JSON.stringify(c));
    assert.throws(() => loadConfig({ root }), (e: any) => re.test([e.message, ...(e.problems ?? [])].join("\n")), what);
    checks++;
  };
  bad((c) => (c.tracker.statusMap = { done: { transition: 5 } }), /statusMap/, "a status target must be a name or {status, transition}");
  {
    const root = fs.mkdtempSync(path.join(tmp, "warn-"));
    fs.mkdirSync(path.join(root, ".swarm"));
    fs.writeFileSync(path.join(root, ".swarm", "config.json"), JSON.stringify({ version: 6, tracker: { statusCategories: { finished: ["x"] }, linear: { team: "x" }, issueUrlBase: "https://x.example/" }, codeHost: { urlBase: "https://x.example" } }));
    const { warnings, config: loaded } = loadConfigDetailed({ root });
    ok(warnings.some((w) => /statusCategories\.finished/.test(w)), "a category that is not one of the six is reported and ignored");
    ok(warnings.some((w) => /tracker\.linear/.test(w) && /tracker\.team/.test(w)), "the provider-named block of version 1 in a version-2 file is reported, with where its settings went");
    ok(warnings.some((w) => /issueUrlBase/.test(w) && /issueUrlTemplate/.test(w)) && warnings.some((w) => /urlBase/.test(w) && /codeHost\.host/.test(w)), "…and so are the other renamed settings");
    same(loaded.tracker.team, "", "…none of them is read");
  }
  bad((c) => (c.codeHost = { provider: "gitlab" }), /codeHost\.provider/, "a code host that is not implemented is refused");
  bad((c) => (c.tracker.keyPattern = "("), /keyPattern/, "a key pattern must be a regular expression");

  // Presets: the core ones and each pack's.
  const dirs = connectorPresetDirs();
  const packPresets = fs.existsSync(path.join(REPO, "packs")) && fs.readdirSync(path.join(REPO, "packs")).some((p) => fs.existsSync(path.join(REPO, "packs", p, "connector-presets")));
  ok(dirs.some((d) => d.endsWith(path.join("engine", "connector-presets"))) && dirs.some((d) => d.includes(`${path.sep}packs${path.sep}`)) === packPresets, "presets come from the core and from the packs that bring some");
  ok(!fs.readdirSync(path.join(REPO, "engine", "connector-presets")).some((f) => /gateway/.test(f)), "no company's gateway among the core presets");
  for (const id of ["linear", "jira"]) ok(/statusCategory/.test(readConnectorPreset(id).connector.notes?.["tracker.issue.list"] ?? ""), `the ${id} preset says how its issues map to the normalised shape`);
  ok(/transition/i.test(readConnectorPreset("jira").connector.notes?.["tracker.issue.update"] ?? ""), "the jira preset explains transitions");
  ok(config.ephemeralEnvOf(blank) === undefined, "no ephemeral test-environment provider by default");
  same(config.ephemeralEnvOf({ testing: { ephemeralEnv: { provider: "preview" } } }), { provider: "preview", enabled: true, keep: false }, "a named provider is on and not kept unless said");
}

// ---------------------------------------------------------------------------
// 3. Normalised issue
// ---------------------------------------------------------------------------
{
  const cfg = cfgOf({ statusCategories: { started: ["indeterminate"], canceled: ["duplicate"] } });
  const neutral = {
    key: "SHOP-1", id: "10001", url: "https://tracker.example/browse/SHOP-1", title: "Fix it", team: "Shop", project: "Checkout",
    status: "In Dev", statusCategory: "indeterminate", priority: { value: 2, name: "High" }, labels: ["bug"], parent: "SHOP-0",
    branch: "shop-1-fix-it", assignee: "Ada", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", source: "assigned", somethingElse: 1,
  };
  same(issueToFields(cfg, neutral), {
    issueId: "10001", issueUrl: "https://tracker.example/browse/SHOP-1", trackerStatus: "In Dev", trackerStatusCategory: "started", parentKey: "SHOP-0",
    gitBranchName: "shop-1-fix-it", issueCreatedAt: "2026-01-01T00:00:00Z", issueUpdatedAt: "2026-01-02T00:00:00Z",
    key: "SHOP-1", title: "Fix it", team: "Shop", project: "Checkout", priority: 2, labels: ["bug"], assignee: "Ada", source: "assigned",
  }, "the neutral shape maps onto the record, category resolved, unknown fields dropped");
  same(issueToFields(cfg, { key: "SHOP-2", title: "t", issueUrl: "https://x.example/2", issueId: "2", trackerStatus: "Todo", trackerStatusCategory: "unstarted", gitBranchName: "b", parentKey: "SHOP-0" }),
    { key: "SHOP-2", title: "t", issueId: "2", issueUrl: "https://x.example/2", trackerStatus: "Todo", trackerStatusCategory: "unstarted", parentKey: "SHOP-0", gitBranchName: "b" }, "the record's own names are accepted");
  same(issueToFields(cfg, { key: "SHOP-3", title: "t", trackerStatus: "Duplicate", trackerStatusType: "duplicate" }).trackerStatusCategory, "canceled", "the version-1 field and value are accepted");
  same("trackerStatusCategory" in issueToFields(cfg, { key: "SHOP-4", title: "t", status: "Mystery", statusCategory: "weird" }), false, "a category that cannot be resolved is not stored");
}

// ---------------------------------------------------------------------------
// 4. Config version 1 → 2
// ---------------------------------------------------------------------------
const V1_PROFILE = {
  version: 1,
  tracker: {
    provider: "linear", issueUrlBase: "https://tracker.example/acme/issue/", keyPattern: "[A-Z][A-Z0-9]+-\\d+",
    linear: { team: "Core", assigned: { excludeStatusTypes: ["completed", "canceled", "duplicate"] }, pool: { teams: ["Core"], statusTypes: ["triage", "backlog", "unstarted"], unassignedOnly: true, limit: 50 } },
  },
  codeHost: { provider: "github", org: "acme", urlBase: "https://git.corp.example" },
  testing: { maxIterations: 2 },
  connectors: { hub: { kind: "generic", provider: "hub", enabled: true, mcp: { transport: "http", url: "https://hub.example/mcp" }, capabilities: { "testenv.instance.manage": ["env_create", "env_delete"] } } },
};
{
  same(issueUrlTemplateFromBase("https://tracker.example/acme/issue/"), "https://tracker.example/acme/issue/{key}", "an issue-address prefix becomes a template");
  const notes: string[] = [];
  const v2 = migrateV1Layer(structuredClone(V1_PROFILE), { profile: true, notes });
  same(v2.version, 2, "version 2");
  same(v2.tracker, {
    provider: "linear", keyPattern: "[A-Z][A-Z0-9]+-\\d+", issueUrlTemplate: "https://tracker.example/acme/issue/{key}", team: "Core",
    assigned: { excludeCategories: ["completed", "canceled"] },
    pool: { teams: ["Core"], unassignedOnly: true, limit: 50, categories: ["triage", "backlog", "unstarted"] },
    statusMap: { analyzing: "In Progress", implementing: "In Progress", in_review: "In Review", testing: "In Production", done: "Done", canceled: "Canceled" },
    statusCategories: { canceled: ["canceled", "duplicate"] },
  }, "the provider block is flattened; the status map version 1 implied is written out; its extra status type is kept as a category name");
  same(v2.codeHost, { provider: "github", org: "acme", host: "git.corp.example" }, "the code host keeps its host");
  same(v2.testing, { maxIterations: 2 }, "what has no version-1 shape is left as it is");
  same(v2.connectors.hub.capabilities["testenv.provision"], ["env_create", "env_delete"], "a connector that managed environments now also provisions them");
  ok(notes.length >= 1, "the migration says what it did");
  same(V1_PROFILE.tracker.linear.team, "Core", "the input is not changed");
  same(migrateV1Layer({ version: 1, identity: { trackerUser: "Ada" } }), { version: 2, identity: { trackerUser: "Ada" } }, "a local layer only carries what it set, and is left as it is");

  // On disk.
  const root = path.join(tmp, "v1-root");
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  const file = path.join(root, ".swarm", "config.json");
  const local = path.join(root, ".swarm", "config.local.json");
  fs.writeFileSync(file, JSON.stringify(V1_PROFILE, null, 2));
  fs.writeFileSync(local, JSON.stringify({ version: 1, identity: { trackerUser: "Ada" }, testing: { maxIterations: 4 } }, null, 2));
  const loaded = loadConfigDetailed({ root });
  same([loaded.config.version, loaded.config.tracker.team, loaded.config.tracker.pool?.categories, loaded.config.codeHost.host], [6, "Core", ["triage", "backlog", "unstarted"], "git.corp.example"], "a version-1 install loads as today's version");
  same(loaded.config.testing?.maxIterations, 4, "…with the local layer's value over the profile's");
  same(config.statusMapOf(loaded.config).testing, "In Production", "…and the same status map as before");
  ok(loaded.migration?.some((n) => /from version 1 to version 6/.test(n)) && loaded.migration.some((n) => /\.v1\.bak/.test(n)), "the upgrade is reported, with the name of the backup");
  same([JSON.parse(fs.readFileSync(file, "utf8")).version, JSON.parse(fs.readFileSync(local, "utf8")).version], [6, 6], "both files are rewritten");
  same([loaded.config.workflow.template, loaded.config.workflow.stages.map((st) => st.id).join(" ")], ["full", "discovered analyzing awaiting_answers awaiting_approval implementing review verifying in_review testing awaiting_test_signoff analyzing_metrics"], "…on the lifecycle it had: the full one, every stage of before");
  same(await modulesOn(loaded.config), ["teamPool", "myPullRequests", "reviewRequests"], "…and the views that were built in then are switched on, as modules");
  same(JSON.parse(fs.readFileSync(`${file}.v1.bak`, "utf8")), V1_PROFILE, "the version-1 profile is kept as a backup");
  ok(fs.existsSync(`${local}.v1.bak`), "…and the local file too");
  const before = fs.readFileSync(file, "utf8");
  const again = loadConfigDetailed({ root });
  same([fs.readFileSync(file, "utf8") === before, again.migration ?? null], [true, null], "a second load changes nothing");

  // An installed pack has its part in each version step (PackDefinition.migrateConfig), after the core's.
  const seen: Array<[string, number, number, boolean]> = [];
  const packs = [
    { name: "keeps", modules: [], migrateConfig: (layer: any, from: number, o: { profile: boolean }) => (seen.push(["keeps", from, layer.version, o.profile]), from === 1 ? { ...layer, version: 99, kept: { since: from } } : undefined) },
    { name: "plain", modules: [] },
    { name: "breaks", modules: [], migrateConfig: () => { throw new Error("no"); } },
  ];
  const packNotes: string[] = [];
  const v2Layer = { version: 2, tracker: { team: "Core" } };
  const stepped = config.migratePackLayer(v2Layer, 1, { profile: true, notes: packNotes }, packs);
  same([stepped, seen, v2Layer], [{ version: 2, tracker: { team: "Core" }, kept: { since: 1 } }, [["keeps", 1, 2, true]], { version: 2, tracker: { team: "Core" } }], "a pack's part of a version step: it gets the layer after the core's step and the version it came from; what it returns is taken, except the version");
  same(packNotes, ["the pack 'breaks' could not migrate its part of the version-1 config: no"], "… a pack that fails is left out and named, the file still loads");
  same([config.migratePackLayer(v2Layer, 2, {}, packs), config.migratePackLayer(v2Layer, 1, {}, [])], [v2Layer, v2Layer], "… and a pack with nothing to add, or no pack, leaves the layer as it is");
}

// ---------------------------------------------------------------------------
// Version 2 → 3: the views that were part of every installation are optional modules
// ---------------------------------------------------------------------------
{
  const { migrateV2Layer, V2_BUILT_IN_MODULES } = await import("../engine/migrations/config-v2.ts");
  same([...V2_BUILT_IN_MODULES], ["teamPool", "myPullRequests", "reviewRequests"], "the three modules that were built in");
  const V2_PROFILE = {
    version: 2,
    app: { name: "Forge", description: "Ours." },
    tracker: { provider: "linear", team: "Core", pool: { teams: ["Core"], limit: 25 } },
    prs: { autoUpdateBranch: true },
    reviews: { syncInterval: "45m" },
    schedules: { myPrsSync: { interval: "30m" } },
    modules: { holograms: { enabled: true } },
  };
  const notes: string[] = [];
  const v3 = migrateV2Layer(structuredClone(V2_PROFILE), { profile: true, notes });
  same(v3.version, 3, "version 3");
  same(v3.modules, { holograms: { enabled: true }, teamPool: { enabled: true }, myPullRequests: { enabled: true }, reviewRequests: { enabled: true } }, "the three are switched on; a module the file switched keeps its switch");
  same([v3.tracker, v3.prs, v3.reviews, v3.schedules], [V2_PROFILE.tracker, V2_PROFILE.prs, V2_PROFILE.reviews, V2_PROFILE.schedules], "their settings stay where they were");
  ok(notes.length === 1 && /Settings → Modules/.test(notes[0]), "the migration says what it did, and where to switch them off");
  same(V2_PROFILE.modules, { holograms: { enabled: true } }, "the input is not changed");
  same(migrateV2Layer({ version: 2, modules: { teamPool: { enabled: false } } }, { profile: true }).modules.teamPool, { enabled: false }, "a switch the file already carries is kept");
  same(migrateV2Layer({ version: 2, identity: { trackerUser: "Ada" } }), { version: 3, identity: { trackerUser: "Ada" } }, "a local layer gets the version only: the switches belong to the profile");

  // On disk.
  const root = path.join(tmp, "v2-root");
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  const file = path.join(root, ".swarm", "config.json");
  const local = path.join(root, ".swarm", "config.local.json");
  fs.writeFileSync(file, JSON.stringify(V2_PROFILE, null, 2));
  fs.writeFileSync(local, JSON.stringify({ version: 2, identity: { trackerUser: "Ada" } }, null, 2));
  const loaded = loadConfigDetailed({ root });
  same(loaded.config.version, 6, "a version-2 install loads as today's version");
  same(await modulesOn(loaded.config), ["teamPool", "myPullRequests", "reviewRequests"], "…with the three views switched on");
  same([loaded.config.modules.holograms, loaded.warnings.filter((w) => /holograms/.test(w))], [{ enabled: true }, ["modules.holograms: module holograms is configured but its pack is not installed — install it or remove the block"]], "…and a module it had switched on that is not installed here keeps its switch: it is reported, not an error");
  const cadence = (rule: string): unknown => (loaded.config.automation.rules[rule]?.trigger as { every?: string } | undefined)?.every;
  same([loaded.config.tracker.pool?.limit, cadence("review-requests-sync"), cadence("my-prs-sync"), loaded.config.automation.rules["pr.update-branch"]?.enabled], [25, "45m", "30m", true], "…and their settings (what starts a job is its automation rule since version 6)");
  ok(loaded.migration?.some((n) => /from version 2 to version 6/.test(n)) && loaded.migration.some((n) => /\.v2\.bak/.test(n)), "the upgrade is reported, with the name of the backup");
  same([JSON.parse(fs.readFileSync(file, "utf8")).version, JSON.parse(fs.readFileSync(local, "utf8")).version], [6, 6], "both files are rewritten");
  same(JSON.parse(fs.readFileSync(`${file}.v2.bak`, "utf8")), V2_PROFILE, "the version-2 profile is kept as a backup");
  ok(fs.existsSync(`${local}.v2.bak`), "…and the local file too");
  const before = fs.readFileSync(file, "utf8");
  same([fs.readFileSync(file, "utf8") === before, loadConfigDetailed({ root }).migration ?? null], [true, null], "a second load changes nothing");

  // A new install has none of them.
  same(await modulesOn(structuredClone(DEFAULT_CONFIG)), [], "a new install has every module off");
  const fresh = path.join(tmp, "v3-fresh");
  fs.mkdirSync(path.join(fresh, ".swarm"), { recursive: true });
  fs.writeFileSync(path.join(fresh, ".swarm", "config.json"), JSON.stringify({ version: 6 }));
  same(await modulesOn(loadConfig({ root: fresh })), [], "…and so has a current file that does not name them");
}

// ---------------------------------------------------------------------------
// 4b. Config version 3 → 4: the lifecycle becomes data
// ---------------------------------------------------------------------------
{
  const { migrateV3Layer, V3_LIFECYCLE } = await import("../engine/migrations/config-v3.ts");
  const { templateStages, matchingTemplate } = await import("../engine/lifecycle.ts");
  same(V3_LIFECYCLE, templateStages("full"), "the lifecycle of version 3, frozen in the migration, is the template \"full\"");

  // Pure.
  const notes: string[] = [];
  const plain = migrateV3Layer({ version: 3, gateAfterAnalysis: true, app: { name: "Forge" } }, { profile: true, notes });
  same([plain.version, plain.workflow.template, plain.workflow.stages, "gateAfterAnalysis" in plain, plain.app], [4, "full", templateStages("full"), false, { name: "Forge" }], "a version-3 profile gets the lifecycle it ran written out as the template \"full\"; the gate switch is gone");
  ok(notes.some((n) => /keeps the one it had/.test(n)) && notes.some((n) => /gateAfterAnalysis is removed/.test(n)), "the migration says what it did");
  const edited = migrateV3Layer({ version: 3, workflow: { stages: { implementing: { agent: "my-coder" }, verifying: { agent: "" }, awaiting_approval: { agent: "sneaky" } } } }, { profile: true });
  same(
    [edited.workflow.template, edited.workflow.stages.find((st: any) => st.id === "implementing").agent, edited.workflow.stages.find((st: any) => st.id === "verifying").agent, "agent" in edited.workflow.stages.find((st: any) => st.id === "awaiting_approval")],
    ["full", "my-coder", "", false],
    "the agents the file set are kept on their stages (\"\" = none); a gate gets none — and it is still the template \"full\"",
  );
  same(matchingTemplate(edited.workflow.stages), "full", "… which is what the stages are: a template is the shape of the lifecycle, whichever agents work it");
  const localLayer = migrateV3Layer({ version: 3, workflow: { stages: { review: { agent: "" } } } }, { baseStages: { implementing: { agent: "my-coder" } } }).workflow;
  same([localLayer.template, matchingTemplate(localLayer.stages)], ["full", "full"], "a local layer that set agents is on the template \"full\" too");
  same(migrateV3Layer({ version: 3, identity: { trackerUser: "Ada" } }), { version: 4, identity: { trackerUser: "Ada" } }, "a local layer that set no agents gets the version only");
  const localStages = migrateV3Layer({ version: 3, workflow: { stages: { review: { agent: "" } } } }, { baseStages: { implementing: { agent: "my-coder" } } }).workflow.stages;
  same([localStages.find((st: any) => st.id === "review").agent, localStages.find((st: any) => st.id === "implementing").agent], ["", "my-coder"], "a local layer that set agents carries the whole list, with the profile's agents under its own");

  // On disk.
  const V3_PROFILE = { version: 3, app: { name: "Forge", description: "Ours." }, gateAfterAnalysis: false, workflow: { stages: { implementing: { agent: "my-coder" } } }, tracker: { statusMap: { testing: "QA", done: "Shipped" } } };
  const root = path.join(tmp, "v3-root");
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  const file = path.join(root, ".swarm", "config.json");
  const local = path.join(root, ".swarm", "config.local.json");
  fs.writeFileSync(file, JSON.stringify(V3_PROFILE, null, 2));
  fs.writeFileSync(local, JSON.stringify({ version: 3, identity: { trackerUser: "Ada" } }, null, 2));
  const loaded = loadConfigDetailed({ root });
  same([loaded.config.version, loaded.config.workflow.template, loaded.config.workflow.stages.map((st) => st.id)], [6, "full", templateStages("full").map((st) => st.id)], "a version-3 install loads as today's version, on the lifecycle it had: the template \"full\"");
  same(config.stageAgentsOf(loaded.config), { discovered: "feature-analyst", analyzing: "feature-analyst", implementing: "my-coder", review: "code-reviewer", verifying: "testing-agent", in_review: "pr-manager", testing: "release-tester", analyzing_metrics: "metrics-analyst" }, "…with the agents it had");
  same(config.statusMapOf(loaded.config), { testing: "QA", done: "Shipped" }, "…and the status map it had");
  same(loaded.warnings.filter((w) => /workflow/.test(w)), [], "…with nothing to say about the workflow");
  ok(loaded.migration?.some((n) => /from version 3 to version 6/.test(n)) && loaded.migration.some((n) => /\.v3\.bak/.test(n)) && loaded.migration.some((n) => /gateAfterAnalysis was false, but that switch was never enforced/.test(n)), "the upgrade is reported: the backup, and what became of the gate switch");
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  same([written.version, "gateAfterAnalysis" in written, Array.isArray(written.workflow.stages), JSON.parse(fs.readFileSync(local, "utf8"))], [6, false, true, { version: 6, identity: { trackerUser: "Ada" }, migrated: { from: 3, packs: (await import("../engine/modules.ts")).installedPacks().map((p) => p.name) } }], "both files are rewritten in the new shape, each with the version it came from");
  same(JSON.parse(fs.readFileSync(`${file}.v3.bak`, "utf8")), V3_PROFILE, "the version-3 profile is kept as a backup");
  ok(fs.existsSync(`${local}.v3.bak`), "…and the local file too");
  const before = fs.readFileSync(file, "utf8");
  same([fs.readFileSync(file, "utf8") === before, loadConfigDetailed({ root }).migration ?? null], [true, null], "a second load changes nothing");

  // A version-3 file with nothing of its own about the workflow: exactly the full template.
  const bare = path.join(tmp, "v3-bare");
  fs.mkdirSync(path.join(bare, ".swarm"), { recursive: true });
  fs.writeFileSync(path.join(bare, ".swarm", "config.json"), JSON.stringify({ version: 3 }));
  const old = loadConfig({ root: bare });
  same([old.workflow.template, old.workflow.stages], ["full", templateStages("full")], "an installation from before the change runs the full lifecycle, as it did");
  // A new installation does not.
  same([DEFAULT_CONFIG.workflow.template, DEFAULT_CONFIG.workflow.stages], ["standard", templateStages("standard")], "a new installation starts on the standard template");
  const fresh = path.join(tmp, "v4-fresh");
  fs.mkdirSync(path.join(fresh, ".swarm"), { recursive: true });
  fs.writeFileSync(path.join(fresh, ".swarm", "config.json"), JSON.stringify({ version: 6, workflow: { template: "minimal" } }));
  same([loadConfig({ root: fresh }).workflow.template, loadConfig({ root: fresh }).workflow.stages], ["minimal", templateStages("minimal")], "a file that names a template gets its stages");
}

// ---------------------------------------------------------------------------
// 5. State version 1
// ---------------------------------------------------------------------------
const OLD_FEATURE = {
  key: "CORE-1", title: "Old record", stage: "in_review", source: "assigned", issueUrl: "https://tracker.example/acme/issue/CORE-1", issueId: "id-1",
  trackerStatus: "Duplicate", trackerStatusType: "duplicate", repos: [], work: [], questions: [], gates: [], history: [], logs: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  linearCreate: { status: "done", requestedAt: "2026-01-01T00:00:00Z" },
  linkedPrs: [{ url: "https://git.corp.example/acme/shop/pull/1", matchedBy: "linear-attachment" }],
  testReport: { iterations: [{ n: 1, env: { kind: "ephemeral", url: "https://x.example", provider: "preview", instance: "swarm-core-1", instanceId: "i-1", webTag: "t" }, cases: [] }] },
};
{
  const f: any = stateMigration.migrateFeatureRecord(structuredClone(OLD_FEATURE));
  same([f.schema, f.trackerStatusCategory, "trackerStatusType" in f, f.trackerCreate?.status, "linearCreate" in f, f.linkedPrs[0].matchedBy], [stateMigration.STATE_VERSION, "canceled", false, "done", false, "tracker-attachment"], "a version-1 feature record");
  same(f.testReport, OLD_FEATURE.testReport, "…its test report is left as it is");
  const current = { key: "CORE-2", schema: 2, trackerStatusCategory: "started", trackerCreate: { status: "pending" }, testReport: { iterations: [{ env: { kind: "ephemeral", provider: "preview", instance: "p1" } }] } };
  same(stateMigration.migrateFeatureRecord(structuredClone(current)), current, "a current record is unchanged");
  same(stateMigration.migrateFeatureRecord({ key: "X-1", trackerStatusType: "started", trackerStatusCategory: "completed" }), { key: "X-1", trackerStatusCategory: "completed", schema: 2 }, "the new field wins over the old one");
  same(stateMigration.migrateIntent({ kind: "create-linear", key: "LOCAL-1" }), { kind: "create-issue", key: "LOCAL-1" }, "a queued intent");
  same(stateMigration.migrateIntent({ kind: "approve", key: "CORE-1" }), { kind: "approve", key: "CORE-1" }, "…others untouched");
  same(stateMigration.migrateOnDemandRun({ id: "RUN-1", options: { layers: ["e2e"], environment: "existing", environmentInstance: "x" }, testReport: { iterations: [{ env: { kind: "local" } }] } }),
    { id: "RUN-1", options: { layers: ["e2e"], environment: "existing", environmentInstance: "x" }, testReport: { iterations: [{ env: { kind: "local" } }] }, schema: 2 }, "an on-demand run");
  same(stateMigration.migratePrRecord({ id: "acme/shop#1", linearKey: "CORE-1" }), { id: "acme/shop#1", issueKey: "CORE-1" }, "a PR snapshot row");
  same(Object.keys(stateMigration.LEGACY_CLI_COMMANDS).sort(), ["claim-linear-create", "fail-linear-create", "linear-creates", "link-linear"], "the old command names that still work");
}

// ---------------------------------------------------------------------------
// 6. The engine CLI on a data dir
// ---------------------------------------------------------------------------
{
  const root = path.join(tmp, "cli-root");
  const dir = (...p: string[]) => path.join(root, ".swarm", ...p);
  for (const d of ["features", "inbox", "ondemand", "prs"]) fs.mkdirSync(dir(d), { recursive: true });
  fs.writeFileSync(dir("config.json"), JSON.stringify({
    version: 6,
    tracker: {
      provider: "jira", team: "Shop", keyPattern: "(?:SHOP|CORE)-\\d+", issueUrlTemplate: "https://tracker.example/browse/{key}",
      statusMap: { implementing: { transition: "Start work", status: "In Dev" }, in_review: "In Review", done: { transition: "31" }, canceled: "Won't Do" },
      statusCategories: { started: ["indeterminate"], completed: ["done"], unstarted: ["new"] },
    },
    codeHost: { provider: "github", org: "acme" },
  }));
  /** The same config with the team backlog module switched on or off. */
  const backlogModule = (enabled: boolean) => {
    const c = JSON.parse(fs.readFileSync(dir("config.json"), "utf8"));
    c.modules = { teamPool: { enabled } };
    fs.writeFileSync(dir("config.json"), JSON.stringify(c));
  };
  const cli = (args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs"), path.join(REPO, "engine", "cli.ts"), ...args], {
      cwd: REPO, input, encoding: "utf8", env: { ...process.env, ...dataDir(root), SWARM_RUN_ID: "" },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const json = (r: { out: string }) => JSON.parse(r.out);
  const record = (key: string) => JSON.parse(fs.readFileSync(dir("features", `${key}.json`), "utf8"));

  // An old record on disk loads in the new shape, and is written back in it.
  fs.writeFileSync(dir("features", "CORE-1.json"), JSON.stringify(OLD_FEATURE));
  const shown = cli(["feature", "CORE-1"]);
  same(shown.code, 0, `feature prints an old record: ${shown.err}`);
  same([json(shown).trackerStatusCategory, json(shown).trackerCreate?.status, json(shown).testReport.iterations[0].env.kind], ["canceled", "done", "ephemeral"], "…in the current shape");
  ok("trackerStatusType" in record("CORE-1"), "reading alone does not rewrite the file");

  // reconcile with normalised issues.
  const issues = [
    { key: "SHOP-1", id: "10001", url: "https://tracker.example/browse/SHOP-1", title: "Assigned", team: "Shop", status: "Selected", statusCategory: "indeterminate", priority: 2, labels: ["bug"], parent: "SHOP-9", branch: "shop-1-assigned", assignee: "Ada", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", source: "assigned" },
    { key: "SHOP-2", id: "10002", url: "https://tracker.example/browse/SHOP-2", title: "Pool", team: "Shop", status: "New", statusCategory: "new", source: "team-pool" },
    { key: "CORE-1", id: "id-1", url: "https://tracker.example/acme/issue/CORE-1", title: "Old record", status: "In Review", statusCategory: "indeterminate", source: "assigned" },
  ];
  // Without the team backlog module an issue nobody assigned is not taken in, and nothing is pruned.
  const assignedOnly = cli(["reconcile", "--prune-pool"], JSON.stringify(issues));
  same([assignedOnly.code, json(assignedOnly).ignored, json(assignedOnly).reconciled, json(assignedOnly).pruned], [0, ["SHOP-2"], 2, []], `reconcile leaves a backlog issue out while the module is off, and says so: ${assignedOnly.err}`);
  same([fs.existsSync(dir("features", "SHOP-2.json")), record("SHOP-1").stage], [false, "discovered"], "…the assigned issues are taken in all the same");
  backlogModule(true);
  const rec = cli(["reconcile"], JSON.stringify(issues));
  same(rec.code, 0, `reconcile takes normalised issues: ${rec.err}`);
  const s1 = record("SHOP-1");
  same([s1.schema, s1.stage, s1.issueId, s1.issueUrl, s1.trackerStatus, s1.trackerStatusCategory, s1.priority, s1.parentKey, s1.gitBranchName, s1.assignee, s1.issueUpdatedAt],
    [2, "discovered", "10001", "https://tracker.example/browse/SHOP-1", "Selected", "started", 2, "SHOP-9", "shop-1-assigned", "Ada", "2026-01-02T00:00:00Z"], "an assigned issue becomes a feature with the record's fields");
  same([record("SHOP-2").stage, record("SHOP-2").trackerStatusCategory], ["candidate", "unstarted"], "a pool issue becomes a candidate, its native category mapped");
  const c1 = record("CORE-1");
  same([c1.schema, c1.trackerStatus, c1.trackerStatusCategory, "trackerStatusType" in c1, "linearCreate" in c1, c1.testReport.iterations[0].env.instance], [2, "In Review", "started", false, false, "swarm-core-1"], "an old record is saved in the current shape once it changes");

  // A stage mapped to a transition queues the transition.
  const moved = cli(["set-stage", "SHOP-1", "analyzing", "--by", "test", "--force"]);
  same(moved.code, 0, `set-stage: ${moved.err}`);
  same(record("SHOP-1").trackerSync, undefined, "a stage that is not mapped queues nothing");
  for (const stage of ["awaiting_approval", "implementing"]) {
    const r = cli(["set-stage", "SHOP-1", stage, "--by", "test", "--force"]);
    same(r.code, 0, `set-stage ${stage}: ${r.err}`);
  }
  const sync = record("SHOP-1").trackerSync;
  same([sync.target, sync.transition, sync.status], ["In Dev", "Start work", "pending"], "a transition target is queued with the status it ends in");
  const pending = json(cli(["tracker-pending"]));
  same(pending.map((p: any) => [p.key, p.trackerSync.transition]), [["SHOP-1", "Start work"]], "…and listed for the tracker-sync job");

  // The old command names still work, and say so.
  const viaOld = cli(["linear-creates"]);
  const viaNew = cli(["issue-creates"]);
  same([viaOld.code, viaOld.out], [viaNew.code, viaNew.out], "an old command name runs the new command");
  ok(/deprecated/i.test(viaOld.err) && /issue-creates/.test(viaOld.err) && !/deprecated/i.test(viaNew.err), "…with a deprecation note on stderr only");

  // An intent queued under its old kind is applied.
  const local = cli(["create-task"], JSON.stringify({ title: "Local task", description: "Something that needs doing.", startNow: false }));
  same(local.code, 0, `create-task: ${local.err}`);
  {
    const key = json(local).key as string;
    const f = record(key);
    fs.writeFileSync(dir("features", `${key}.json`), JSON.stringify({ ...f, analysis: "Done.", stage: "awaiting_approval" }));
    fs.writeFileSync(dir("inbox", "0001-old.json"), JSON.stringify({ id: "old", ts: "2026-01-01T00:00:00Z", source: "ui", intent: { kind: "create-linear", key } }));
    const applied = cli(["apply-intents"]);
    same(applied.code, 0, `apply-intents: ${applied.err}`);
    same([record(key).trackerCreate?.status, "linearCreate" in record(key)], ["pending", false], "a create-linear intent in the inbox queues the issue creation");
    // …and the agent's link-issue takes the normalised shape.
    const claim = cli(["claim-linear-create", key, "--by", "task-tracker-creator"]);
    same(claim.code, 0, `the old claim command: ${claim.err}`);
    const link = cli(["link-issue", key], JSON.stringify({ key: "SHOP-77", id: "10077", url: "https://tracker.example/browse/SHOP-77", team: "Shop", status: "New", statusCategory: "new", branch: "shop-77-local-task" }));
    same(link.code, 0, `link-issue: ${link.err}`);
    const linked = record("SHOP-77");
    same([linked.legacyKey, linked.issueId, linked.trackerStatusCategory, linked.gitBranchName, linked.trackerCreate?.status], [key, "10077", "unstarted", "shop-77-local-task", "done"], "the local task is re-keyed to the issue");
    const refused = cli(["link-issue", "SHOP-77"], JSON.stringify({ key: "SHOP-78", id: "1", url: "ftp://nope" }));
    ok(refused.code !== 0, "an issue address that is not a web address is refused");
  }

  // On-demand runs: a PR of the configured host.
  const run = cli(["run-create"], JSON.stringify({ target: { kind: "pr", pr: "shop#5" }, agent: "testing", options: { layers: ["e2e"], environment: "existing", environmentInstance: "preview-1" } }));
  same(run.code, 0, `run-create: ${run.err}`);
  const stored = JSON.parse(fs.readFileSync(dir("ondemand", `${json(run).id}.json`), "utf8"));
  same([stored.target.repo, stored.target.prUrl], ["acme/shop", "https://github.com/acme/shop/pull/5"], "a bare repo is in the default organisation, its address from the code-host module");
  same([stored.schema, stored.options], [2, { layers: ["e2e"], environment: "existing", environmentInstance: "preview-1" }], "the run's options are stored");
  ok(cli(["run-create"], JSON.stringify({ target: { kind: "pr", pr: "https://elsewhere.example/acme/shop/pull/5" } })).code !== 0, "a PR on another host is refused");

  // A test environment is recorded with its provider.
  const key = "CORE-1"; // in_review: a round may be started on it
  const started = cli(["test-start", key]);
  same(started.code, 0, `a round starts: ${started.err}`);
  const env = cli(["test-env", key], JSON.stringify({ kind: "ephemeral", provider: "preview", url: "https://preview-1.example", instance: "preview-1", instanceId: "i-9" }));
  same(env.code, 0, `test-env: ${env.err}`);
  const round = record(key).testReport.iterations.at(-1);
  same([round.env.kind, round.env.provider, round.env.instance, round.env.instanceId], ["ephemeral", "preview", "preview-1", "i-9"], "an ephemeral environment is stored with its provider and instance");
  ok(cli(["test-env", key], JSON.stringify({ kind: "cloud" })).code !== 0, "an unknown environment kind is refused");
}

// ---------------------------------------------------------------------------
// 7. The client: what it shows comes from the server's config
// ---------------------------------------------------------------------------
{
  // Loaded by path so this file is not type-checked against the client's DOM types.
  const load = (rel: string): Promise<any> => import(path.join(REPO, "ui", "client", "src", rel));
  const app = await load("appConfig.ts");
  const { nowIsoLikeApply } = await load("optimistic.ts");
  const types = await load("types.ts");
  const base = app.appConfigNow();
  same([base.loaded, base.app.name, base.stageAgents, base.tracker.statusMap, base.tracker.issueUrlTemplate, base.codeHost.org], [false, "Swarm", {}, {}, "", undefined], "before the config has loaded the client knows no agent, status, address or organisation");
  ok(!("STAGE_NEXT_AGENT" in types), "the client has no stage → agent map of its own");
  const cfg = { ...base, tracker: { ...base.tracker, label: "Jira", issueUrlTemplate: "https://tracker.example/browse/{key}", keyPattern: "SHOP-\\d+", statusMap: { done: { transition: "31", status: "Closed" }, canceled: "Won't Do" } } };
  const f = { key: "SHOP-1", stage: "in_review", issueUrl: "https://tracker.example/browse/SHOP-1", questions: [], gates: [], work: [], history: [], logs: [] };
  const finished = nowIsoLikeApply(f, { kind: "finish", key: "SHOP-1" }, cfg);
  same([finished.stage, finished.trackerSync.target, finished.trackerSync.transition, finished.trackerSync.status], ["done", "Closed", "31", "pending"], "Mark done shows the configured status and transition");
  const closed = nowIsoLikeApply(f, { kind: "close", key: "SHOP-1", resolution: "canceled" }, cfg);
  same([closed.stage, closed.trackerSync.target], ["canceled", "Won't Do"], "Close shows the configured status for canceled");
  same(nowIsoLikeApply(f, { kind: "finish", key: "SHOP-1" }, base).trackerSync, undefined, "a stage that is not mapped shows no tracker sync");
  same(nowIsoLikeApply({ ...f, issueUrl: undefined }, { kind: "finish", key: "SHOP-1" }, cfg).trackerSync, undefined, "…and neither does a task with no issue");
  same([app.statusTargetLabel(cfg, "done"), app.statusTargetLabel(cfg, "canceled"), app.statusTargetLabel(cfg, "testing")], ["Closed", "Won't Do", undefined], "the close dialog names the configured statuses");
  same([app.issueUrlFor(cfg, "SHOP-1"), app.issueUrlFor(base, "SHOP-1")], ["https://tracker.example/browse/SHOP-1", undefined], "issue links come from the template");
  ok(app.isIssueKey(cfg, "SHOP-1") && !app.isIssueKey(cfg, "CORE-1"), "the client recognises keys by the configured pattern");
}

// ---------------------------------------------------------------------------
// 8. Keys, patches, hints and aliases (review of phase 6)
// ---------------------------------------------------------------------------
{
  // An anchored key pattern works for whole keys and inside text; anchors anywhere else are refused.
  const anchored = cfgOf({ provider: "jira", keyPattern: "^[A-Z]+-\\d+$" });
  ok(config.isIssueKey(anchored, "SHOP-12") && !config.isIssueKey(anchored, "shop-12"), "an anchored pattern still decides what a key is");
  same(config.issueKeysIn(anchored, "SHOP-12: fix (see CORE-3)"), ["SHOP-12", "CORE-3"], "…and still finds keys inside text");
  same([config.unanchored("^A-\\d+$"), config.unanchored("A-\\d+"), config.unanchored("A-[$]"), config.unanchored("A\\$")], ["A-\\d+", "A-\\d+", "A-[$]", "A\\$"], "only the outer anchors are dropped");
  const problemsOf = (keyPattern: string): string[] => config.validateConfig({ ...structuredClone(DEFAULT_CONFIG), tracker: { ...DEFAULT_CONFIG.tracker, keyPattern } }).problems.filter((p: string) => p.includes("keyPattern"));
  same(problemsOf("^[A-Z]+-\\d+$"), [], "outer anchors are accepted");
  same(problemsOf("[A-Z^$]+-\\d+"), [], "…and so are ^ and $ inside a character class");
  ok(problemsOf("^SHOP-\\d+$|^CORE-\\d+$").length === 1, "an anchor inside the pattern is reported (it would find nothing in text)");
  ok(problemsOf("\\d*").length === 1, "a pattern that matches nothing at all is reported");
  ok(config.isFeatureKey(anchored, "LOCAL-3") && config.isFeatureKey(anchored, "SHOP-1") && !config.isFeatureKey(anchored, "../../evil") && !config.isFeatureKey(anchored, "LOCAL-x"), "a feature key is an issue key or a local task's key");

  // Review addresses: owner, repository and host compare without case.
  const own = codeHostOf({ provider: "github", host: "git.example.com" });
  ok(own.isReviewUrl("https://git.example.com/ACME/shop/pull/3#pullrequestreview-9", { owner: "acme", repo: "shop", number: 3 }), "a review address whose owner is cased differently");
  ok(own.isReviewUrl("https://GIT.example.com/acme/Shop/pull/3#pullrequestreview-9", { owner: "acme", repo: "shop", number: 3 }), "…or its host or repository");
  ok(!own.isReviewUrl("https://git.example.com/acme/shop/pull/31#pullrequestreview-9", { owner: "acme", repo: "shop", number: 3 }) && !own.isReviewUrl("https://git.example.com/acme/shop/pull/3#PULLREQUESTREVIEW-x", { owner: "acme", repo: "shop", number: 3 }), "…but not another PR's, nor a malformed anchor");

  // Search and command-line hints come from the code-host module and reach the prompts through placeholders.
  const host = codeHostOf({ provider: "github", org: "acme" });
  ok(/user-review-requested:@me/.test(host.searchHint("reviewRequestedUser")!) && /author:ada/.test(host.searchHint("authoredOpen", "ada")!) && /team-review-requested:<team>/.test(host.searchHint("reviewRequestedTeam")!), "search hints, for the authenticated user or a login");
  same([host.searchHint("inOrg"), host.searchHint("nope"), host.cliHint("nope")], ["org:<org>", undefined, undefined], "an unknown hint is undefined");
  ok(host.cliHint("prCreate")!.startsWith(host.cli.name) && host.cliHint("name") === host.cli.name, "command-line hints");
  same([host.cliHint("ci"), host.cliHint("failedJobLog"), host.cliHint("rerunFailed")], [undefined, undefined, undefined], "the code host has no hint for CI: builds and logs are reached through the ci.* capabilities");
  const agents = await import("../engine/agents.ts");
  const sources = agents.loadSources(REPO, { packs: [] });
  const render = (id: string, cfg: SwarmConfig) => agents.renderAgent(sources.agents.find((a: any) => a.id === id)!, { root: REPO, config: cfg });
  const withLogin = { ...structuredClone(DEFAULT_CONFIG), identity: { codeHostLogin: "ada" } } as SwarmConfig;
  const reviews = render("review-requests-sync", structuredClone(DEFAULT_CONFIG) as SwarmConfig);
  same(reviews.problems, [], "review-requests-sync renders cleanly");
  ok(reviews.body.includes(host.searchHint("reviewRequestedUser")!) && reviews.body.includes(host.searchHint("reviewedBy")!), "…with the host's queries filled in");
  ok(render("my-prs-sync", withLogin).body.includes(host.searchHint("authoredOpen", "ada")!), "a configured login is used in the queries");
  ok(render("pr-manager", withLogin).body.includes(host.cliHint("prCreate")!), "the command-line client's commands are filled in");
  ok(!/\{\{cli:/.test(fs.readFileSync(path.join(REPO, "agents", "pr-doctor.md"), "utf8")) && /ci\.logs\.read/.test(render("pr-doctor", withLogin).body), "pr-doctor reads CI through capabilities, not through one host's command-line client");
  for (const name of Object.keys((await import("../engine/codehost.ts")).SEARCH_HINTS)) ok(host.searchHint(name) !== undefined, `search hint ${name} is implemented`);
  for (const name of Object.keys((await import("../engine/codehost.ts")).CLI_HINTS)) ok(host.cliHint(name) !== undefined, `command-line hint ${name} is implemented`);
  {
    const def = structuredClone(sources.agents.find((a: any) => a.id === "pr-doctor")!);
    def.body += "\n{{search:nope}} {{cli:nope}}\n";
    same(agents.renderAgent(def, { root: REPO, config: withLogin }).problems.length, 2, "an unknown hint is a render problem");
  }

  // Both jobs that flush tracker write-backs handle a transition that has no target status.
  for (const id of ["pr-sync", "tracker-sync"]) {
    const body = fs.readFileSync(path.join(REPO, "agents", `${id}.md`), "utf8");
    ok(/trackerSync\.transition/.test(body) && /"transition":"<transition>"/.test(body), `${id} performs a queued transition and records it`);
  }

  // What version 1 had in code moves into the config on migration.
  const migrated = migrateV1Layer({ version: 1, connectors: { other: { capabilities: {} } } }, { profile: true });
  same(migrated.connectors.other.toolAliases, undefined, "a connector of version 1 gets no aliases it did not have");
  same(config.connectorProblems("gw", { kind: "generic", provider: "x", enabled: false, mcp: { transport: "http", url: "https://mcp.example/mcp" }, capabilities: {}, toolAliases: { a_: "b_" } }), [], "toolAliases is a connector field");

  // The engine CLI: keys and patches.
  const root = path.join(tmp, "cli-root-2");
  const dir = (...p: string[]) => path.join(root, ".swarm", ...p);
  fs.mkdirSync(dir("features"), { recursive: true });
  fs.writeFileSync(dir("config.json"), JSON.stringify({
    version: 6,
    tracker: { provider: "jira", team: "Shop", keyPattern: "^SHOP-\\d+$", issueUrlTemplate: "https://tracker.example/browse/{key}", statusCategories: { canceled: ["canceled", "duplicate"], started: ["indeterminate"] } },
  }));
  const run = (file: string, args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs"), path.join(REPO, "engine", file), ...args], {
      cwd: REPO, input, encoding: "utf8", env: { ...process.env, ...dataDir(root), SWARM_RUN_ID: "" },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const cli = (args: string[], input?: string) => run("cli.ts", args, input);
  const record = (key: string) => JSON.parse(fs.readFileSync(dir("features", `${key}.json`), "utf8"));

  const bad = cli(["reconcile"], JSON.stringify([{ key: "SHOP-1", title: "fine" }, { key: "../../evil", title: "x" }]));
  ok(bad.code !== 0 && /keyPattern/.test(bad.err), "reconcile refuses a key that is not an issue key");
  same([fs.readdirSync(dir("features")), fs.existsSync(path.join(root, "evil.json")), fs.existsSync(path.join(root, ".swarm", "evil.json"))], [[], false, false], "…before writing anything, inside or outside the features directory");
  ok(cli(["reconcile"], JSON.stringify([{ key: "lowercase-1", title: "y" }])).code !== 0, "…and a key the pattern does not match");
  ok(cli(["feature", "../config"]).code !== 0 && cli(["delete", "../config", "--yes"]).out.includes("config") === false, "a key cannot name a file outside the features directory");
  ok(fs.existsSync(dir("config.json")), "…so nothing outside it is read or removed");
  same(cli(["reconcile"], JSON.stringify([{ key: "SHOP-1", title: "fine", status: "Doing", statusCategory: "indeterminate" }])).code, 0, "a well-formed key is reconciled (anchored pattern)");
  same(record("SHOP-1").trackerStatusCategory, "started", "…its category mapped");

  same(cli(["patch", "SHOP-1"], JSON.stringify({ trackerStatus: "Duplicate", trackerStatusCategory: "duplicate" })).code, 0, "patch with the tracker's own name for a category");
  same(record("SHOP-1").trackerStatusCategory, "canceled", "…stores the neutral category");
  same(cli(["patch", "SHOP-1"], JSON.stringify({ trackerStatusType: "indeterminate" })).code, 0, "patch with the old field name on a record that has the new one");
  same([record("SHOP-1").trackerStatusCategory, "trackerStatusType" in record("SHOP-1")], ["started", false], "…the patched value wins, under the new name");
  const odd = cli(["patch", "SHOP-1"], JSON.stringify({ trackerStatusCategory: "who-knows", trackerStatus: "Odd" }));
  same([odd.code, record("SHOP-1").trackerStatusCategory, record("SHOP-1").trackerStatus], [0, "started", "Odd"], "a category nobody knows is not stored (the rest of the patch is)");
  ok(/not a status category/.test(odd.err), "…and patch says so");

  // The UI server accepts an intent under its old kind, and tool aliases come from the connector.
  const server = fs.readFileSync(path.join(REPO, "ui", "server", "index.ts"), "utf8");
  ok(/function validateIntent\([^)]*\)[^{]*\{[\s\S]{0,400}migrateIntent\(/.test(server), "POST /api/intents migrates a renamed intent kind before validating it");
  same((stateMigration.migrateIntent({ kind: "create-linear", key: "LOCAL-1" }) as any).kind, "create-issue", "…create-linear → create-issue");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`tracker-codehost: ok — ${checks} checks`);
