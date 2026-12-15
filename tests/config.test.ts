/**
 * Config foundation (engine/config.ts):
 *
 *   1. a fresh install; a file without a version is refused;
 *   2. validation errors and warnings;
 *   3. layering (defaults → profile → local file) and environment overrides;
 *   4. secret references: resolved at use time, never written or returned;
 *   5. concurrent saves, in one process and across processes, lose nothing;
 *   6. change notification.
 *
 * Everything runs in a temp dir. Run: npm test.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_VERSION,
  ConfigError,
  DEFAULT_CONFIG,
  MODULES,
  configBlock,
  configPaths,
  configSchemaProblems,
  expandPath,
  isIssueKey,
  isTrackerUrl,
  loadConfig,
  loadConfigDetailed,
  moduleEnabled,
  onConfigChange,
  prsOptionsOf,
  publicConfig,
  resolveProjects,
  resolveSecret,
  saveConfig,
  scheduleOf,
  serverEnv,
  syncScheduleOf,
  uninstalledModules,
  useLastGoodConfig,
  validateConfig,
  watchConfig,
  type SwarmConfig,
} from "../engine/config.ts";
import { formerModuleBlock } from "../engine/migrations/config-v4.ts";
import { EXAMPLE_PACK } from "./clone.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
/**
 * Whether the example pack (examples/packs/) is installed in this checkout: the config block of a pack's module
 * is validated by the fragment the pack brings, which is checked only then. It is not in a clone;
 * tests/example-pack.test.ts runs this file again in a copy that has it.
 */
const PACK = fs.existsSync(path.join(REPO, "packs", EXAMPLE_PACK, "pack.ts"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "config-test-"));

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
  same(Boolean(cond), true, what);
}

let seq = 0;
/** A new swarm root, optionally with a profile and a local file. */
function newRoot(profile?: unknown, local?: unknown): string {
  const root = path.join(tmp, `root-${++seq}`);
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  if (profile !== undefined) fs.writeFileSync(configPaths(root).profile, typeof profile === "string" ? profile : JSON.stringify(profile, null, 2));
  if (local !== undefined) fs.writeFileSync(configPaths(root).local, JSON.stringify(local, null, 2));
  return root;
}
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

/** The ConfigError thrown by `fn`; fails when it does not throw one. */
function configError(fn: () => unknown, what: string): ConfigError {
  try {
    fn();
  } catch (err) {
    ok(err instanceof ConfigError, `${what}: throws a ConfigError (got ${err})`);
    return err as ConfigError;
  }
  throw new Error(`FAIL ${what}: expected a ConfigError, nothing was thrown`);
}
function hasProblem(err: ConfigError, re: RegExp, what: string): void {
  ok(err.problems.some((p) => re.test(p)), `${what}: a problem matching ${re} in\n  ${err.problems.join("\n  ")}`);
}

// ---------------------------------------------------------------------------
// 1. A fresh install, and a file the core cannot read
// ---------------------------------------------------------------------------

function testFreshInstall(): void {
  // Fresh install: no file at all.
  const fresh = loadConfigDetailed({ root: newRoot() });
  same(fresh.exists, false, "fresh install: no profile");
  same(fresh.config, DEFAULT_CONFIG, "fresh install runs on the defaults");
  ok(MODULES.includes("reviewRequests") && MODULES.includes("slack"), "the core modules are installed");
  ok(MODULES.every((m) => fresh.config.modules[m].enabled === false), "fresh install: every optional module off");
  same([fresh.config.packs, fresh.config.connectors], [[], {}], "fresh install: no pack, no connector");

  // A module no installed pack brings is ignored with a warning, never an error.
  const unknown = loadConfigDetailed({ root: newRoot({ version: 6, modules: { reviewRequests: { enabled: true }, holograms: { enabled: true } }, holograms: { every: "6h" } }) });
  same(unknown.warnings, ["modules.holograms: module holograms is configured but its pack is not installed — install it or remove the block"], "a module nothing installed brings is one warning, for its switch and its settings");
  same([moduleEnabled(unknown.config, "reviewRequests"), moduleEnabled(unknown.config, "holograms"), moduleEnabled(unknown.config, "slack")], [true, false, false], "… and it is off");
  // An unknown block that has no switch in `modules` is not taken for a module: it is an unknown key like any other.
  const stray = loadConfigDetailed({ root: newRoot({ version: 6, holograms: { every: "6h" }, leftovers: { a: 1 }, trakcer: { team: "Core" } }) });
  same(stray.warnings, ["holograms: unknown key, ignored", "leftovers: unknown key, ignored", 'trakcer: unknown key, ignored (did you mean "tracker"?)'], "a stray or mistyped block is an unknown key, not a module whose pack is missing");
  same([uninstalledModules({ holograms: { every: "6h" } }), uninstalledModules({ modules: { holograms: { enabled: false } }, holograms: { every: "6h" } }), uninstalledModules({ modules: { holograms: {} } })], [[], ["holograms"], ["holograms"]], "… a block is a module's when it has a switch; a switch alone is one too");
  same([formerModuleBlock("holograms"), formerModuleBlock("tracker"), formerModuleBlock("")], [false, false, false], "the blocks of the modules the core used to bring are known by a digest: no other key matches");
  same(configSchemaProblems(), [], "the config blocks of the installed modules all have their place in the schema");

  // A profile without a version: the core does not guess its shape. The file is left as it was.
  const text = JSON.stringify({ pollInterval: "15m", repos: [{ name: "shop" }] }, null, 2);
  const unversioned = newRoot(text);
  const err = configError(() => loadConfig({ root: unversioned }), "a profile without a version");
  hasProblem(err, /^version: missing — this build reads version 6\. Add "version": 6/, "no version");
  same([fs.readFileSync(configPaths(unversioned).profile, "utf8"), fs.readdirSync(configPaths(unversioned).dir)], [text, ["config.json"]], "… the file is untouched and nothing is written next to it");
  // The local file holds overrides only: it may leave the version out.
  same(loadConfig({ root: newRoot({ version: 6 }, { identity: { trackerUser: "Ada" } }) }).identity.trackerUser, "Ada", "a local file without a version is read");
}

// ---------------------------------------------------------------------------
// 2. Validation
// ---------------------------------------------------------------------------

function testValidation(): void {
  same(validateConfig(DEFAULT_CONFIG), { problems: [], warnings: [] }, "the defaults are valid");

  const bad = newRoot({
    version: 6,
    server: { port: 70000, host: 5 },
    automation: { paused: "yes", rules: { tick: { trigger: { every: "soon" } } } },
    tracker: { provider: "jira", keyPattern: "([A-Z", issueUrlTemplate: "tracker.example/{key}", statusMap: { done: { note: "x" }, in_review: { transition: "Start review", status: "In Review" } }, assigned: { excludeCategories: ["closed"] } },
    codeHost: { provider: "bitbucket", host: "https://git.example.com" },
    projects: [{ name: "ok" }, { name: "bad name", repo: "noslash" }, { name: "ok" }, { description: "nameless" }],
    modules: { reviewRequests: { enabled: "true" } },
    ...(PACK ? { greeting: { name: 7 } } : {}),
    runs: { effort: { "feature-analyst": "extreme" }, budgetsUsd: { x: -1 } },
    prs: { notifyReady: "no" },
  });
  const err = configError(() => loadConfig({ root: bad }), "invalid profile");
  ok(err.message.includes(configPaths(bad).profile), "the message names the file");
  const expected: [RegExp, string][] = [
    [/^server\.port: expected a number of at most 65535, got 70000$/, "port range"],
    [/^server\.host: expected a string, got 5$/, "host type"],
    [/^automation\.rules\.tick\.trigger\.every: expected a duration such as "15m".*got "soon"$/, "duration"],
    [/^automation\.paused: expected true or false, got "yes"$/, "boolean"],
    [/^codeHost\.provider: expected one of "github", got "bitbucket"$/, "enum"],
    [/^tracker\.issueUrlTemplate: expected an http\(s\) address with \{key\}/, "issue URL template"],
    [/^tracker\.statusMap\.done: needs "status" or "transition"$/, "status target"],
    [/^tracker\.assigned\.excludeCategories\[0\]: expected one of "triage", .*got "closed"$/, "status category"],
    [/^tracker\.keyPattern: not a valid regular expression/, "regex"],
    [/^codeHost\.host: expected a host name such as "git\.example\.com", got "https:\/\/git\.example\.com"$/, "host"],
    [/^projects\[1\]\.name: expected a name of letters, digits, \. _ -, got "bad name"$/, "project name"],
    [/^projects\[1\]\.repo: expected "owner\/repo", got "noslash"$/, "project slug"],
    [/^projects\[2\]\.name: "ok" is used by more than one project$/, "duplicate project"],
    [/^projects\[3\]\.name: required, but missing$/, "required field"],
    [/^modules\.reviewRequests\.enabled: expected true or false, got "true"$/, "module flag"],
    // The config block of a pack's module is validated by the fragment the pack brings.
    ...(PACK ? ([[/^greeting\.name: expected a string, got 7$/, "a module's schema fragment"]] as [RegExp, string][]) : []),
    [/^runs\.effort\.feature-analyst: expected one of "low", "medium", "high", "xhigh", "max", got "extreme"$/, "map of enums"],
    [/^runs\.budgetsUsd\.x: expected a number of at least 0, got -1$/, "map of numbers"],
    [/^prs\.notifyReady: expected true or false, got "no"$/, "a boolean in a block"],
  ];
  for (const [re, what] of expected) hasProblem(err, re, what);
  same(err.problems.length, expected.length, `exactly the expected problems:\n  ${err.problems.join("\n  ")}`);

  // A cadence has to fit a timer (Node turns a longer delay into 1 ms); a lookback does not arm one.
  const long = configError(
    () => loadConfig({ root: newRoot({ version: 6, automation: { rules: { tick: { trigger: { every: "30d" } }, "pr-sync": { trigger: { every: "24d" } }, "review-requests-sync": { trigger: { every: "25d" } } } } }) }),
    "interval too long",
  );
  same(
    long.problems,
    ["automation.rules.tick.trigger.every", "automation.rules.review-requests-sync.trigger.every"].map((k) => `${k}: expected an interval of at most 24d (a longer timer cannot be armed), got ${JSON.stringify(k.includes("review") ? "25d" : "30d")}`),
    "an interval over 24d is rejected; 24d is not",
  );
  // Warnings do not stop the load.
  const warned = loadConfigDetailed({ root: newRoot({ version: 6, servr: {}, githubOrg: "x", projects: [{ name: "a", githubRepo: "o/a" }] }) });
  same(
    [...warned.warnings].sort(),
    [
      'githubOrg: not used any more — set codeHost.org instead',
      'projects[0].githubRepo: not used any more — set repo instead',
      'servr: unknown key, ignored (did you mean "server"?)',
    ],
    "unknown and moved keys are warnings",
  );

  // File-level problems.
  hasProblem(configError(() => loadConfig({ root: newRoot("{ not json") }), "broken JSON"), /^not valid JSON/, "broken JSON");
  hasProblem(configError(() => loadConfig({ root: newRoot("[1]") }), "array file"), /top level must be a JSON object/, "array file");
  hasProblem(configError(() => loadConfig({ root: newRoot({ version: CONFIG_VERSION + 1 }) }), "newer file"), new RegExp(`version: this file is version ${CONFIG_VERSION + 1}, but this build reads up to version ${CONFIG_VERSION}`), "newer version");
  hasProblem(configError(() => loadConfig({ root: newRoot({ version: "1" }) }), "odd version"), /version: expected 6, got "1"/, "odd version");
  hasProblem(configError(() => loadConfig({ root: newRoot({ version: 6 }, { server: { port: "x" } }) }), "bad local file"), /^server\.port: expected a number, got "x"$/, "problem in the local file");

  // saveConfig refuses an invalid result and writes nothing.
  const root = newRoot({ version: 6 });
  const before = fs.readFileSync(configPaths(root).profile, "utf8");
  const saveErr = configError(() => saveConfig((c) => void (c.server = { port: 0 }), { root }), "invalid save");
  hasProblem(saveErr, /^server\.port: expected a number of at least 1, got 0$/, "invalid save");
  ok(/nothing was written/.test(saveErr.message), "the message says nothing was written");
  same(fs.readFileSync(configPaths(root).profile, "utf8"), before, "the file is untouched after a refused save");
  same(loadConfig({ root }).server.port, DEFAULT_CONFIG.server.port, "and the config in effect is the old one");
}

// ---------------------------------------------------------------------------
// 3. Layering and environment overrides
// ---------------------------------------------------------------------------

function testLayering(): void {
  const root = newRoot(
    {
      version: 5,
      codeHost: { provider: "github", org: "acme", host: "github.com" },
      projects: [
        { name: "app", repo: "acme/app", description: "from the profile", defaultBranch: "main", build: "make", test: "make test" },
        { name: "lib", repo: "acme/lib", path: "../lib" },
        { name: "docs", repo: "acme/docs", path: "${NOT_SET_ANYWHERE}/docs" },
      ],
      schedules: { tick: { interval: "5m" }, prSync: { interval: "2h" } },
      reviews: { teams: ["acme/a", "acme/b"] },
      server: { port: 7801 },
    },
    {
      version: 5,
      identity: { codeHostLogin: "octo", trackerUser: "octo@example.com" },
      projects: [
        { name: "app", path: "${CODE}/app" },
        { name: "scratch", path: "~/scratch" },
      ],
      schedules: { tick: { interval: "1m" } },
      reviews: { teams: ["acme/local"] },
    },
  );
  const cfg = loadConfig({ root });
  same(cfg.identity, { codeHostLogin: "octo", trackerUser: "octo@example.com" }, "identity from the local file");
  // Both files were written by version 5: each cadence is the trigger of the job's rule now (the migration, layer by layer).
  same(cfg.automation.rules.tick, { enabled: true, target: "tick", trigger: { kind: "schedule", every: "1m", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] } }, "local beats profile");
  same([cfg.schedules.prSync, cfg.automation.rules["pr-sync"]], [{ model: "haiku" }, { enabled: true, target: "pr-sync", trigger: { kind: "schedule", every: "2h" } }], "profile beats defaults; untouched default keys stay");
  same(cfg.automation.schedule, DEFAULT_CONFIG.automation.schedule, "defaults fill what no file sets");
  same(cfg.server, { host: "127.0.0.1", port: 7801 }, "objects merge key by key");
  same(cfg.reviews?.teams, ["acme/local"], "lists are replaced, not concatenated");
  same(cfg.projects.map((p) => p.name), ["app", "lib", "docs", "scratch"], "projects merge by name; a local-only project is added");
  same(cfg.projects[0], { name: "app", repo: "acme/app", description: "from the profile", defaultBranch: "main", build: "make", test: "make test", path: "${CODE}/app" }, "a project's fields from both layers");
  ok(MODULES.every((m) => !cfg.modules[m].enabled), "modules default to off in a v1 file that does not set them");

  // Paths: ${VAR}, ~ and relative ones resolve at use time.
  const env = { CODE: "/srv/code", HOME: "/home/octo" };
  const problems: string[] = [];
  const projects = resolveProjects(cfg, { root, env, onProblem: (m) => problems.push(m) });
  same(projects.map((p) => p.path), ["/srv/code/app", path.resolve(root, "../lib"), undefined, "/home/octo/scratch"], "paths: ${VAR}, relative to the root, unset variable, ~");
  same(projects[0], { name: "app", githubRepo: "acme/app", path: "/srv/code/app", description: "from the profile", defaultBranch: "main", build: "make", test: "make test" }, "resolved project shape");
  same(problems, [`project 'docs': path "\${NOT_SET_ANYWHERE}/docs" uses \${NOT_SET_ANYWHERE}, which is not set`], "an unresolvable path is reported, not fatal");
  assert.throws(() => expandPath("${A}/${B}", { root, env: {} }), /uses \$\{A\}, \$\{B\}, which are not set/);
  checks++;

  // Environment variables override the config, and are not written back.
  same(scheduleOf(cfg, "tick", { TICK_INTERVAL_MS: "0" }).intervalMs, 0, "TICK_INTERVAL_MS=0 switches the tick off");
  same(scheduleOf(cfg, "tick", { TICK_INTERVAL_MS: "90000" }).intervalMs, 90_000, "TICK_INTERVAL_MS in ms");
  same(scheduleOf(cfg, "tick", { TICK_INTERVAL_MS: "junk" }).intervalMs, 60_000, "an unreadable env value falls back to the config");
  same(scheduleOf(cfg, "prSync", { PR_SYNC_INTERVAL_MS: "10m", PR_SYNC_MODEL: "sonnet" }), { intervalMs: 600_000, model: "sonnet" }, "PR_SYNC_* override");
  same(scheduleOf(cfg, "myPrsStatus", { MY_PRS_STATUS_INTERVAL_MS: "15m", MY_PRS_STATUS_MODEL: "opus" }), { intervalMs: 900_000, model: "opus" }, "MY_PRS_STATUS_* override");
  same(scheduleOf(cfg, "trackerSync", { TRACKER_SYNC_MODEL: "sonnet" }).model, "sonnet", "TRACKER_SYNC_MODEL override");
  same(syncScheduleOf(cfg, { SYNC_INTERVAL: "20m", SYNC_WEEKDAYS_ONLY: "0" }), { intervalMs: 1_200_000, weekdaysOnly: false }, "SYNC_* override");
  same(prsOptionsOf(cfg, { AUTO_UPDATE_BRANCH: "0", NOTIFY_PR_READY: "0" }), { autoUpdateBranch: false, notifyReady: false }, "PR switches override");
  same(serverEnv({}, { root }), { HOST: "127.0.0.1", PORT: "7801" }, "server address from the config");
  same(serverEnv({ PORT: "9000", HOST: "0.0.0.0", OTHER: "x" }, { root }), { PORT: "9000", HOST: "0.0.0.0", OTHER: "x" }, "HOST/PORT in the environment win");
  {
    // The dev client's port: from `server.clientPort` when set, the environment wins, absent otherwise (the client then uses its default).
    const withClient = newRoot({ version: 6 }, { server: { host: "127.0.0.1", port: 7802, clientPort: 5180 } });
    same(serverEnv({}, { root: withClient }), { HOST: "127.0.0.1", PORT: "7802", SWARM_CLIENT_PORT: "5180" }, "the dev client port from the config");
    same(serverEnv({ SWARM_CLIENT_PORT: "5199" }, { root: withClient }).SWARM_CLIENT_PORT, "5199", "SWARM_CLIENT_PORT in the environment wins");
    hasProblem(configError(() => loadConfig({ root: newRoot({ version: 6 }, { server: { clientPort: 70000 } }) }), "bad client port"), /^server\.clientPort: /, "a client port out of range is refused");
  }

  // Saving writes only the chosen layer.
  const profileBefore = fs.readFileSync(configPaths(root).profile, "utf8");
  const after = saveConfig((l) => void ((l.identity ??= {}).codeHostLogin = "hubber"), { root, layer: "local" });
  same(after.identity.codeHostLogin, "hubber", "a local save takes effect");
  same(fs.readFileSync(configPaths(root).profile, "utf8"), profileBefore, "a local save leaves the profile alone");
  saveConfig((p) => void ((p.prs ??= {}).notifyReady = false), { root });
  const profile = readJson(configPaths(root).profile);
  same(profile.prs.notifyReady, false, "a profile save lands in the profile");
  ok(profile.identity === undefined && profile.automation.schedule === undefined, "a save does not copy defaults or the other layer into the file");
  // The caller's copy is its own.
  const mine = loadConfig({ root });
  mine.projects.length = 0;
  same(loadConfig({ root }).projects.length, 4, "mutating a loaded config does not leak into the next load");
}

// ---------------------------------------------------------------------------
// 4. Secret references
// ---------------------------------------------------------------------------

function testSecrets(): void {
  const SECRET_ENV = "s3cr3t-from-env-0a1b2c";
  const SECRET_FILE = "s3cr3t-from-file-9z8y7x";
  const root = newRoot({ version: 6 }, { version: 6, secrets: { trackerToken: "env:TEST_TRACKER_TOKEN", ciToken: "file:secrets/ci-token", missing: "env:TEST_NOT_SET" } });
  fs.mkdirSync(path.join(root, "secrets"));
  fs.writeFileSync(path.join(root, "secrets", "ci-token"), `${SECRET_FILE}\n`);
  const env = { TEST_TRACKER_TOKEN: SECRET_ENV };

  same(resolveSecret("trackerToken", { root, env }), SECRET_ENV, "env: reference resolves");
  same(resolveSecret("ciToken", { root, env }), SECRET_FILE, "file: reference resolves (relative to the root, newline dropped)");
  assert.throws(() => resolveSecret("missing", { root, env }), /environment variable TEST_NOT_SET is not set/);
  assert.throws(() => resolveSecret("nope", { root, env }), /no secret named "nope"/);
  checks += 2;
  // Resolved at use time: a rotated secret is picked up, nothing is cached.
  same(resolveSecret("trackerToken", { root, env: { TEST_TRACKER_TOKEN: "rotated" } }), "rotated", "env secret read at use time");
  fs.writeFileSync(path.join(root, "secrets", "ci-token"), "rotated-file");
  same(resolveSecret("ciToken", { root, env }), "rotated-file", "file secret read at use time");
  fs.writeFileSync(path.join(root, "secrets", "ci-token"), `${SECRET_FILE}\n`);

  // Never returned.
  const cfg = loadConfig({ root });
  const pub = publicConfig(cfg, { root, env });
  same(
    pub.secrets,
    { trackerToken: { source: "env", available: true }, ciToken: { source: "file", available: true }, missing: { source: "env", available: false } },
    "public config shows status only",
  );
  const pubText = JSON.stringify(pub);
  for (const leak of [SECRET_ENV, SECRET_FILE, "TEST_TRACKER_TOKEN", "secrets/ci-token"]) ok(!pubText.includes(leak), `public config does not contain ${leak}`);

  // Never written back: saving anything leaves references as references.
  saveConfig((l) => void ((l.identity ??= {}).codeHostLogin = "octo"), { root, layer: "local" });
  saveConfig((p) => void ((p.prs ??= {}).notifyReady = false), { root });
  const onDisk = fs.readFileSync(configPaths(root).profile, "utf8") + fs.readFileSync(configPaths(root).local, "utf8");
  ok(!onDisk.includes(SECRET_ENV) && !onDisk.includes(SECRET_FILE), "no resolved secret in either file after saving");
  same(readJson(configPaths(root).local).secrets.trackerToken, "env:TEST_TRACKER_TOKEN", "the reference is still a reference");
  ok(!JSON.stringify(loadConfig({ root })).includes(SECRET_ENV), "the loaded config holds references, not values");

  // A literal secret is refused — and the message does not repeat it.
  const literal = configError(() => saveConfig((l) => void ((l.secrets ??= {}).slackBotToken = "xoxb-123-literal"), { root, layer: "local" }), "literal secret");
  hasProblem(literal, /^secrets\.slackBotToken: must be a secret reference, "env:NAME" or "file:path"/, "literal secret refused");
  ok(!literal.message.includes("xoxb-123-literal"), "the error does not echo the secret");
  const inline = configError(() => loadConfig({ root: newRoot({ version: 6, codeHost: { provider: "github", host: "github.com", apiToken: "ghp_abc" } }) }), "inline secret");
  hasProblem(inline, /^codeHost\.apiToken: looks like a secret/, "a secret-looking key outside `secrets` is refused");
  ok(!inline.message.includes("ghp_abc"), "and not echoed");
}

// ---------------------------------------------------------------------------
// 5. Concurrent saves
// ---------------------------------------------------------------------------

function runWorker(root: string, id: string, count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(REPO, "node_modules", ".bin", "tsx"), [path.join(HERE, "config-save-worker.ts"), root, id, String(count)], { cwd: REPO, stdio: ["ignore", "inherit", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${id} exited ${code}: ${stderr}`))));
  });
}

async function testConcurrentSaves(): Promise<void> {
  const root = newRoot({ version: 6, runs: { effort: { keep: "high" } } });
  const paths = configPaths(root);
  const WORKERS = 4;
  const PER_WORKER = 25;
  const LOCAL = 40;

  // Other processes hammer the profile while this one writes to it too, yielding between saves.
  const workers = Array.from({ length: WORKERS }, (_, w) => runWorker(root, `w${w}`, PER_WORKER));
  const inProcess = Array.from({ length: LOCAL }, async (_, i) => {
    await new Promise((r) => setTimeout(r, Math.random() * 400));
    saveConfig((l) => void (((l.runs ??= {}).budgetsUsd ??= {})[`p-${i}`] = i), { root });
  });
  await Promise.all([...workers, ...inProcess]);

  const budgets = readJson(paths.profile).runs.budgetsUsd;
  const want: Record<string, number> = {};
  for (let w = 0; w < WORKERS; w++) for (let i = 0; i < PER_WORKER; i++) want[`w${w}-${i}`] = i;
  for (let i = 0; i < LOCAL; i++) want[`p-${i}`] = i;
  same(Object.keys(budgets).length, WORKERS * PER_WORKER + LOCAL, "every save from every process is in the file");
  same(budgets, want, "with the value it wrote");
  same(readJson(paths.profile).runs.effort, { keep: "high" }, "what was there before is still there");
  same(loadConfig({ root }).runs?.budgetsUsd, want, "and the loader sees it");
  same(fs.readdirSync(paths.dir).filter((f) => f.endsWith(".tmp") || f === "config.lock"), [], "no temp or lock file left behind");

  // A lock left by a process that died is taken over.
  fs.writeFileSync(paths.lock, "999999999 0 dead");
  saveConfig((l) => void ((l.prs ??= {}).notifyReady = false), { root });
  same(loadConfig({ root }).prs.notifyReady, false, "a dead process's lock does not block a save");
  ok(!fs.existsSync(paths.lock), "and it is cleaned up");
}

// ---------------------------------------------------------------------------
// 6. Change notification
// ---------------------------------------------------------------------------

async function testChangeNotification(): Promise<void> {
  const root = newRoot({ version: 6 });
  const tickOf = (c: SwarmConfig | undefined): string | undefined => (c?.automation.rules.tick.trigger as { every?: string } | undefined)?.every;
  const tickFile = (every: string): string => JSON.stringify({ version: 6, automation: { rules: { tick: { trigger: { every } } } } });
  loadConfig({ root });
  const seen: string[] = [];
  const off = onConfigChange((cfg, prev) => seen.push(`${tickOf(prev)} → ${tickOf(cfg)}`), { root });

  saveConfig((c) => void ((c.automation ??= {}).rules = { tick: { trigger: { kind: "schedule", every: "5m" } } }), { root });
  same(seen, ["15m → 5m"], "a save notifies with the new and the previous config");
  saveConfig((c) => void ((c.automation ??= {}).rules = { tick: { trigger: { kind: "schedule", every: "5m" } } }), { root });
  same(seen.length, 1, "a save that changes nothing does not notify");

  // An edit by another process (or by hand) is picked up by the watcher.
  const errors: string[] = [];
  const stop = watchConfig({ root, intervalMs: 50, onError: (e) => errors.push(e.message) });
  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
  };
  await new Promise((r) => setTimeout(r, 120));
  fs.writeFileSync(configPaths(root).profile, tickFile("42m"));
  await waitFor(() => seen.length === 2);
  same(seen[1], "5m → 42m", "an external edit notifies");

  // A read between the edit and the watcher's poll (any request does one) must not swallow the notification.
  fs.writeFileSync(configPaths(root).profile, tickFile("43m"));
  same(tickOf(loadConfig({ root })), "43m", "a reader sees the edit before the watcher polls");
  await waitFor(() => seen.length === 3);
  same(seen[2], "42m → 43m", "an external edit notifies even when the config was read first");
  // … and neither must a save in this process that lands before the poll: one notification, with both changes.
  fs.writeFileSync(configPaths(root).profile, tickFile("44m"));
  saveConfig((c) => void ((c.prs ??= {}).notifyReady = false), { root });
  same(seen[3], "43m → 44m", "a save right after an external edit announces the edit too");
  await new Promise((r) => setTimeout(r, 300));
  same(seen.length, 4, "and the watcher does not announce it a second time");
  fs.writeFileSync(configPaths(root).profile, tickFile("42m"));
  await waitFor(() => seen.length === 5);
  seen.splice(2);

  // An external edit that breaks the file is reported and the last good config stays what listeners saw.
  fs.writeFileSync(configPaths(root).profile, tickFile("nope"));
  await waitFor(() => errors.length > 0);
  ok(errors.some((e) => /automation\.rules\.tick\.trigger\.every/.test(e)), "a broken external edit reaches onError");
  same(seen.length, 2, "and does not notify listeners");

  // A long-running process may keep the last good config while the file is broken; the strict loader still reports it.
  const strict = configError(() => loadConfig({ root }), "broken file, strict");
  hasProblem(strict, /automation\.rules\.tick\.trigger\.every/, "broken file, strict");
  useLastGoodConfig(true);
  same(tickOf(loadConfig({ root })), "42m", "with last-good on, loadConfig returns the last config that validated");
  configError(() => loadConfigDetailed({ root }), "loadConfigDetailed stays strict");
  configError(() => saveConfig((c) => void ((c.prs ??= {}).notifyReady = true), { root }), "saveConfig stays strict");
  const never = newRoot({ version: 6, server: { port: 0 } });
  configError(() => loadConfig({ root: never }), "with nothing good loaded yet, loadConfig still throws");
  useLastGoodConfig(false);
  configError(() => loadConfig({ root }), "and off again it throws");

  stop();
  off();
  fs.writeFileSync(configPaths(root).profile, JSON.stringify({ version: 6 }));
  saveConfig((c) => void ((c.prs ??= {}).notifyReady = false), { root });
  same(seen.length, 2, "no notification after unsubscribing");
}

async function main(): Promise<void> {
  testFreshInstall();
  testValidation();
  testLayering();
  testSecrets();
  await testConcurrentSaves();
  await testChangeNotification();
  console.log(`ok — ${checks} checks`);
}

main()
  .then(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  })
  .catch((err) => {
    console.error(err?.stack ?? err);
    console.error(`(sandbox kept at ${tmp})`);
    process.exit(1);
  });
