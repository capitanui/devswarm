/**
 * The documented quick start on a clean clone.
 *
 * A clone of the committed tree (tests/clone.ts — its packs folder holds the
 * demo pack and no other, enabled nowhere, and it has no generated file), no
 * file edited by hand, then the README's steps:
 *
 *   npm start        scripts/start.sh: checks Node, validates the (absent)
 *                    config, takes both ports from the config or the
 *                    environment, starts the backend and the frontend
 *   → the data directory (`.swarm/`) and a private API token are created
 *   → the agents and commands are rendered for the harness
 *   → the backend answers /health, the API works with the token
 *   → the frontend serves the control panel and reaches the API through it
 *   Ctrl-C           everything stops, both ports are free again
 *
 * and the production build of the client. Also here: the ports come from the
 * config when the environment does not set them, and the shell scripts keep
 * to what bash on Linux and macOS both have.
 *
 * What this cannot do: `npm install` (the tests run without a package
 * registry), so the clone's three `node_modules` are links to this
 * checkout's, and the one script `npm install` runs at its end (postinstall:
 * the list of installed packs) is run by hand. The stand-in harness CLIs are first on PATH, so no real harness
 * can be started; the ports are free ones, never the defaults.
 *
 * Run: npm test (or npx tsx tests/fresh-clone.test.ts).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXAMPLE_PACK, freshClone, packDirs, packFilesBesidesDemo, treeFiles } from "./clone.ts";
import { dataDir } from "./data-dir.ts";
import { startFakeSlack } from "./fake-slack.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-fresh-")));
const app = path.join(tmp, "swarm");

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  if (!cond) throw new Error(`FAIL ${what}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => Promise<boolean> | boolean, what: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}
async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.on("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    if (port !== 7717 && port !== 5173) return port;
  }
}
const listening = (port: number, host = "127.0.0.1"): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.setTimeout(1000);
    s.on("connect", () => (s.destroy(), resolve(true)));
    s.on("error", () => resolve(false));
    s.on("timeout", () => (s.destroy(), resolve(false)));
  });

// ---------------------------------------------------------------------------
// 1. The scripts keep to what bash on Linux and macOS both have
// ---------------------------------------------------------------------------
const scripts = treeFiles(REPO).filter((f) => f.startsWith("scripts/") && (f.endsWith(".sh") || !path.basename(f).includes(".")) && !f.endsWith(".md"));
ok(scripts.includes("scripts/start.sh") && scripts.includes("scripts/install.sh") && scripts.includes("scripts/push-guard/bin/git") && scripts.includes("scripts/push-guard/hooks/pre-push"), "the shell scripts are found");
/** A utility that only one of the two systems has is fine behind a `command -v` check with another branch; otherwise not. */
const ONE_SYSTEM_ONLY: Array<[RegExp, string]> = [
  [/\blsof\b/, "lsof (not on a minimal Linux)"],
  [/\bpgrep\b/, "pgrep (procps: not everywhere)"],
  [/\bcurl\b/, "curl (not on a minimal Linux)"],
  [/\bjq\b/, "jq (not installed by default)"],
  [/\b(ss|fuser)\s+-?/, "ss/fuser (Linux only)"],
  [/\b(pbcopy|pbpaste|osascript|launchctl|open -a|sw_vers|defaults (read|write))\b/, "a macOS-only utility"],
  [/\b(xdg-open|systemctl|notify-send)\b/, "a Linux-only utility"],
  [/\breadlink -f\b|\brealpath\b/, "readlink -f / realpath (not on macOS's stock userland)"],
  [/\bsed -i\b/, "sed -i (GNU and BSD disagree on its argument)"],
  [/\bgrep -[a-zA-Z]*P/, "grep -P (GNU only)"],
  [/\bstat -[fc]\b/, "stat -f / -c (BSD and GNU disagree)"],
  [/\bdate -[vd]\b/, "date -v / -d (BSD and GNU disagree)"],
  [/\bmktemp -t\b/, "mktemp -t (BSD and GNU disagree)"],
  [/\b(declare|local) -[A-Z]*A\b|\bmapfile\b|\breadarray\b|\bwait -n\b|\$\{[A-Za-z_]+(\^\^|,,)\}/, "a bash 4+ feature (macOS ships bash 3.2)"],
];
for (const f of scripts) {
  const src = fs.readFileSync(path.join(REPO, f), "utf8");
  const lines = src.split("\n");
  ok(/^#!\/usr\/bin\/env (bash|sh)$|^#!\/bin\/sh$/.test(lines[0]), `${f}: starts from an interpreter found on PATH (${lines[0]})`);
  ok((fs.statSync(path.join(REPO, f)).mode & 0o111) !== 0, `${f}: is executable`);
  const syntax = spawnSync("bash", ["-n", path.join(REPO, f)], { encoding: "utf8" });
  ok(syntax.status === 0, `${f}: parses (${syntax.stderr.trim()})`);
  lines.forEach((line, i) => {
    const code = line.replace(/(^|\s)#.*$/, "").replace(/\becho\s+"[^"]*"|\becho\s+'[^']*'/g, "");
    for (const [re, what] of ONE_SYSTEM_ONLY) {
      const m = re.exec(code);
      if (!m) continue;
      const tool = m[0].trim().split(/\s+/)[0];
      // Allowed where the script first asks whether the tool is there (`command -v <tool>`), which implies another branch.
      const guarded = new RegExp(`command -v ${tool}\\b`).test(src);
      ok(guarded, `${f}:${i + 1}: uses ${what} without asking whether it is installed: ${line.trim()}`);
    }
  });
}

// ---------------------------------------------------------------------------
// 2. A clean clone
// ---------------------------------------------------------------------------
const files = freshClone(REPO, app);
ok(files.includes("README.md") && files.includes("scripts/start.sh") && files.includes("packs/README.md"), `the clone has the committed tree (${files.length} files)`);
same(packFilesBesidesDemo(files), ["packs/README.md"], "of packs/ the tree has the README and the demo pack: no other pack, and not the generated list of packs");
same([packDirs(app), files.includes(`packs/${EXAMPLE_PACK}/pack.ts`), !files.some((f) => f.startsWith("examples/")), fs.existsSync(path.join(app, "packs", "index.ts"))], [[EXAMPLE_PACK], true, true, false], "the demo pack is in the packs folder of the clone — the only pack there — and nothing is generated yet");
{
  // What `npm install` does when it has installed the dependencies.
  const post = spawnSync("npm", ["run", "--silent", "postinstall"], { cwd: app, encoding: "utf8" });
  same(post.status, 0, `the postinstall script runs (${post.stderr.trim()})`);
  ok(/INSTALLED_PACKS: PackDefinition\[\] = \[helloWorld\];/.test(fs.readFileSync(path.join(app, "packs", "index.ts"), "utf8")), "… and the list of packs it writes has the demo pack, found by itself");
}
for (const made of [".swarm", ".claude/agents", ".claude/commands", "ui/client/dist", "slack/.env"]) ok(!fs.existsSync(path.join(app, made)), `the clone has no ${made} yet`);

const bin = path.join(tmp, "bin");
fs.mkdirSync(bin, { recursive: true });
for (const cli of ["claude", "codex"]) fs.writeFileSync(path.join(bin, cli), `#!/bin/sh\nexec "${process.execPath}" "${path.join(HERE, "fixtures", "fake-harness.mjs")}" ${cli} "$@"\n`, { mode: 0o755 });
const home = path.join(tmp, "home");
fs.mkdirSync(path.join(home, "claude"), { recursive: true });

/** The environment of a new shell in the clone: nothing of a swarm set, the stand-in CLIs first on PATH. */
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [bin, process.env.PATH].join(path.delimiter), HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "claude"), CODEX_HOME: path.join(home, "codex") };
  for (const k of Object.keys(env)) if (/^SWARM_/.test(k) || ["PORT", "HOST", "TICK_INTERVAL_MS", "SLACK", "KILL_AGENTS"].includes(k)) delete env[k];
  return { ...env, ...extra };
}

// ---------------------------------------------------------------------------
// 3. The ports come from the config
// ---------------------------------------------------------------------------
// (Asked of a second data directory, so the clone itself stays without a config for the start below.)
{
  const cfgDir = path.join(tmp, "configured");
  fs.mkdirSync(path.join(cfgDir, ".swarm"), { recursive: true });
  const engine = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(path.join(app, "node_modules", ".bin", "tsx"), ["engine/cli.ts", ...args], { cwd: app, env, encoding: "utf8" });
  const blank = cleanEnv(dataDir(cfgDir));
  ok(engine(["config", "server.port"], blank).stdout.trim() === "7717", "without a config the backend port is the built-in default");
  {
    const unset = engine(["config", "server.clientPort"], blank);
    ok(unset.status === 0 && unset.stdout.trim() === "" && /is not set/.test(unset.stderr), "… and no frontend port is set: an optional setting nobody filled in prints nothing and is not a failure (the start script falls back to Vite's 5173)");
  }
  fs.writeFileSync(path.join(cfgDir, ".swarm", "config.local.json"), JSON.stringify({ server: { host: "127.0.0.1", port: 7901, clientPort: 5901 } }));
  ok(engine(["config-check"], blank).status === 0, "a config with server.port and server.clientPort is valid");
  ok(engine(["config", "server.port"], blank).stdout.trim() === "7901" && engine(["config", "server.clientPort"], blank).stdout.trim() === "5901", "both ports are read from the config");
  // (That the start script really starts on them is section 4b, where it is run with nothing but the config.)
  // The Vite config reads the same two values: the dev server's port and the address it proxies the API to.
  const probe = spawnSync(
    path.join(app, "node_modules", ".bin", "tsx"),
    ["-e", 'Promise.all([import("./engine/config.ts"), import("./engine/server-config.ts")]).then(([c, m]) => { const e = c.serverEnv(process.env, { root: process.env.SWARM_DATA_DIR }); console.log(JSON.stringify([m.serverUrl(e), m.devClientPort(e)])); })'],
    { cwd: app, env: blank, encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), ["http://127.0.0.1:7901", 5901], "the frontend reads the backend address and its own port from the config");
  checks++;
  const overridden = spawnSync(path.join(app, "node_modules", ".bin", "tsx"), ["-e", 'Promise.all([import("./engine/config.ts"), import("./engine/server-config.ts")]).then(([c, m]) => { const e = c.serverEnv(process.env, { root: process.env.SWARM_DATA_DIR }); console.log(JSON.stringify([m.serverUrl(e), m.devClientPort(e)])); })'], {
    cwd: app,
    env: { ...blank, PORT: "7902", SWARM_CLIENT_PORT: "5902" },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(overridden.stdout), ["http://127.0.0.1:7902", 5902], "the environment wins over the config");
  checks++;
}

// ---------------------------------------------------------------------------
// 4. npm start
// ---------------------------------------------------------------------------
const help = spawnSync("bash", [path.join(app, "scripts", "start.sh"), "--help"], { cwd: tmp, env: cleanEnv(), encoding: "utf8" });
ok(help.status === 0 && /Start every component/.test(help.stdout) && /SWARM_CLIENT_PORT/.test(help.stdout) && !/set -euo/.test(help.stdout), "start.sh --help prints its usage");

const port = await freePort();
let clientPort = await freePort();
while (clientPort === port) clientPort = await freePort();
let output = "";
// As the README says: `npm start` in the checkout. Its own process group, so Ctrl-C can be sent to all of it.
const started = spawn("npm", ["start"], { cwd: app, env: cleanEnv({ PORT: String(port), SWARM_CLIENT_PORT: String(clientPort) }), stdio: ["ignore", "pipe", "pipe"], detached: true });
started.stdout!.on("data", (d) => (output += d));
started.stderr!.on("data", (d) => (output += d));
const stop = (signal: NodeJS.Signals): void => {
  try {
    process.kill(-started.pid!, signal);
  } catch {
    /* already gone */
  }
};

try {
  const tokenFile = path.join(app, ".swarm", "server-token");
  await until(async () => {
    if (started.exitCode !== null) throw new Error(`npm start exited with ${started.exitCode}`);
    if (!fs.existsSync(tokenFile)) return false;
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`)).ok;
    } catch {
      return false;
    }
  }, "the backend to answer /health", 120_000);
  ok(true, "npm start brought the backend up, with no file edited");
  ok(/config\.json missing — starting on built-in defaults/.test(output), "… and said that there is no config yet and where to go");
  ok(!/Dependencies missing/.test(output), "the installed dependencies were found (no install was attempted)");
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  ok(token.length >= 32 && (fs.statSync(tokenFile).mode & 0o077) === 0, "the data directory and a private API token were created in the checkout");
  ok(!fs.existsSync(path.join(app, ".swarm", "config.json")), "no config was written behind the user's back");
  ok(fs.existsSync(path.join(app, ".claude", "agents", "feature-analyst.md")) && fs.existsSync(path.join(app, ".claude", "commands", "swarm-tick.md")), "the agents and commands were rendered");
  const auth = { authorization: `Bearer ${token}` };
  ok((await fetch(`http://127.0.0.1:${port}/api/onboarding`)).status === 401, "the API refuses a request without the token");
  const onboarding = (await (await fetch(`http://127.0.0.1:${port}/api/onboarding`, { headers: auth })).json()) as any;
  ok(onboarding.complete === false && onboarding.steps.length >= 6 && onboarding.steps.find((s: any) => s.id === "harness").done, "the API answers: onboarding is open, the harness CLI is found");
  // What the new screens read, on a swarm that has run nothing yet: no run, an empty inbox, no trace to send or export.
  {
    const get = async (p: string) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: auth });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    const runsNow = await get("/api/runs");
    same([runsNow.status, runsNow.body.running, runsNow.body.recent], [200, [], []], "a fresh clone has run nothing");
    const inbox = await get("/api/inbox");
    same([inbox.status, inbox.body.items.filter((i: any) => i.kind !== "connector"), inbox.body.counts.parked], [200, [], 0], "… and nothing waits on the person");
    same([(await get("/api/runs/nope0000/trace")).status, (await get("/api/runs/nope0000/trace/export")).status, (await fetch(`http://127.0.0.1:${port}/api/inbox`)).status], [404, 404, 401], "the trace and its export answer 404 for a run that does not exist; the inbox needs the token");
    const harnesses = await get("/api/harnesses");
    ok(harnesses.status === 200 && harnesses.body.harnesses.every((h: any) => typeof h.capabilities.resume === "boolean"), "the harnesses report the capability flags the run controls read");
    const config = await get("/api/config");
    const columns: string[] = (config.body.lifecycle?.board ?? []).map((c: any) => c.id);
    ok(config.status === 200 && columns[0] === "needs_you" && columns.includes("done") && config.body.lifecycle.stages.length > 5 && config.body.lifecycle.stages.every((st: any) => typeof st.label === "string"), "the config describes the workflow the board and the hand-off timeline are drawn from");
    same([(await get("/api/runs/nope0000/trace/last-step")).status, (await fetch(`http://127.0.0.1:${port}/api/runs/nope0000/trace/last-step`)).status], [404, 401], "a run's latest step answers 404 for a run that does not exist, and needs the token");
  }

  // The frontend: the control panel's page, and the API through its proxy.
  let page = "";
  let clientBase = "";
  await until(async () => {
    if (started.exitCode !== null) throw new Error(`npm start exited with ${started.exitCode}`);
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      try {
        const res = await fetch(`http://${host}:${clientPort}/`);
        if (res.ok) {
          page = await res.text();
          clientBase = `http://${host}:${clientPort}`;
          return true;
        }
      } catch {
        /* not up yet */
      }
    }
    return false;
  }, "the frontend to serve the control panel", 120_000);
  ok(/<div id="root">/.test(page) && /src\/main\.tsx/.test(page), `the frontend serves the control panel on the port it was given (${clientPort})`);
  const proxied = await fetch(`${clientBase}/api/onboarding`, { headers: auth });
  ok(proxied.ok && ((await proxied.json()) as any).complete === false, "the frontend reaches the backend on the port it was given");
  ok(new RegExp(`Frontend: http://localhost:${clientPort}`).test(output) && new RegExp(`Backend : http://127\\.0\\.0\\.1:${port}/health`).test(output), "the start script printed both addresses");

  // Settings → Server knows these ports were fixed by the environment.
  const envServer = (await (await fetch(`http://127.0.0.1:${port}/api/settings/server`, { headers: auth })).json()) as any;
  ok(envServer.meta.envOverrides.PORT === true && envServer.meta.envOverrides.SWARM_CLIENT_PORT === true, "the Server settings say that both ports come from the environment");

  // A second start of the same swarm is refused — it says where the running one is — without touching the first.
  const second = spawnSync("bash", [path.join(app, "scripts", "start.sh")], { cwd: app, env: cleanEnv({ PORT: String(port), SWARM_CLIENT_PORT: String(clientPort) }), encoding: "utf8" });
  ok(second.status === 1 && new RegExp(`this swarm is already running \\(pid \\d+\\) — open http://localhost:${clientPort}`).test(second.stderr), "a second start of the same swarm is refused, saying where it runs");
  // Another swarm (another data directory) on ports someone chose that are taken: refused, with a free port to use instead.
  const otherData = path.join(tmp, "other-data");
  const third = spawnSync("bash", [path.join(app, "scripts", "start.sh")], { cwd: app, env: cleanEnv({ PORT: String(port), SWARM_CLIENT_PORT: String(clientPort), SWARM_DATA_DIR: otherData }), encoding: "utf8" });
  ok(third.status === 1 && new RegExp(`port ${port} is in use[^\\n]*chosen \\(PORT or server\\.port\\)[^\\n]*e\\.g\\. PORT=\\d+ npm start`).test(third.stderr), "another swarm on a chosen port that is taken is refused, with a free port to use instead");
  ok((await fetch(`http://127.0.0.1:${port}/health`)).ok, "… and the first is still running");

  // Ctrl-C.
  stop("SIGINT");
  await until(() => started.exitCode !== null || started.signalCode !== null, "npm start to end after Ctrl-C", 30_000);
  await until(async () => !(await listening(port)) && !(await listening(clientPort)) && !(await listening(clientPort, "::1")), "both ports to be free again", 20_000);
  // The script's last lines can reach this process after its exit is reported, so wait for them.
  await until(() => /Shutting down the swarm/.test(output), "the start script's shutdown line to arrive", 10_000).catch(() => undefined);
  ok(/Shutting down the swarm/.test(output), "Ctrl-C stopped everything; both ports are free again");
} catch (err) {
  stop("SIGTERM");
  await sleep(1500);
  stop("SIGKILL");
  console.error(`${(err as Error).stack ?? err}\n--- output of npm start (tail):\n${output.slice(-5000)}\n(the directory is kept: ${tmp})`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 4b. The start script with both ports from the config, and nothing in the environment
// ---------------------------------------------------------------------------
{
  const cfgPort = await freePort();
  let cfgClientPort = await freePort();
  while (cfgClientPort === cfgPort || cfgClientPort === port || cfgClientPort === clientPort) cfgClientPort = await freePort();
  const localFile = path.join(app, ".swarm", "config.local.json");
  // Both on one port: refused before anything is started, with the reason.
  fs.writeFileSync(localFile, JSON.stringify({ version: 6, server: { host: "127.0.0.1", port: cfgPort, clientPort: cfgPort } }));
  const clash = spawnSync("bash", [path.join(app, "scripts", "start.sh")], { cwd: app, env: cleanEnv(), encoding: "utf8" });
  ok(clash.status === 1 && new RegExp(`both set to port ${cfgPort}`).test(clash.stderr) && !(await listening(cfgPort)), "a config that puts the server and the control panel on one port is refused by the start script");

  fs.writeFileSync(localFile, JSON.stringify({ version: 6, server: { host: "127.0.0.1", port: cfgPort, clientPort: cfgClientPort } }));
  let out = "";
  // A local stand-in for Slack (tests/fake-slack.ts), for the bot the start script supervises. The address is the
  // test-only override; nothing here reaches Slack.
  const fakeSlack = await startFakeSlack({ botTokens: ["xoxb-0000-fresh-clone-bot"], appTokens: ["xapp-0-fresh-clone-app"], users: { U0000TEST: { email: "me@example.test", name: "Test Person" } } });
  const run = spawn("bash", [path.join(app, "scripts", "start.sh")], { cwd: app, env: cleanEnv({ SWARM_SLACK_API_BASE: fakeSlack.apiBase, SWARM_SLACK_WATCH_MS: "300", SWARM_SLACK_HEARTBEAT_MS: "300" }), stdio: ["ignore", "pipe", "pipe"], detached: true });
  run.stdout!.on("data", (d) => (out += d));
  run.stderr!.on("data", (d) => (out += d));
  const end = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-run.pid!, signal);
    } catch {
      /* already gone */
    }
  };
  try {
    await until(async () => {
      if (run.exitCode !== null) throw new Error(`start.sh exited with ${run.exitCode}`);
      try {
        return (await fetch(`http://127.0.0.1:${cfgPort}/health`)).ok;
      } catch {
        return false;
      }
    }, "the backend to answer on the port from the config", 120_000);
    ok(true, `with no port in the environment, the backend listens on server.port from the config (${cfgPort})`);
    let base = "";
    await until(async () => {
      if (run.exitCode !== null) throw new Error(`start.sh exited with ${run.exitCode}`);
      for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
        try {
          if ((await fetch(`http://${host}:${cfgClientPort}/`)).ok) {
            base = `http://${host}:${cfgClientPort}`;
            return true;
          }
        } catch {
          /* not up yet */
        }
      }
      return false;
    }, "the frontend to answer on the port from the config", 120_000);
    ok(base !== "", `… and the frontend on server.clientPort (${cfgClientPort})`);
    ok(new RegExp(`Frontend: http://localhost:${cfgClientPort}`).test(out) && new RegExp(`Backend : http://127\\.0\\.0\\.1:${cfgPort}/health`).test(out), "… and the start script printed those addresses");
    const auth = { authorization: `Bearer ${fs.readFileSync(path.join(app, ".swarm", "server-token"), "utf8").trim()}` };
    const viaProxy = await fetch(`${base}/api/settings/server`, { headers: auth });
    const section = (await viaProxy.json()) as any;
    ok(viaProxy.ok && section.value.server.port === cfgPort && section.value.server.clientPort === cfgClientPort, "the control panel reaches the API through its proxy on those ports");
    same([section.meta.envOverrides.PORT, section.meta.envOverrides.SWARM_CLIENT_PORT, section.meta.bound.port], [false, false, cfgPort], "the Server settings say that neither port is fixed by the environment");
    // The browser origin of the configured client port is allowed; the default one is not.
    const origin = (o: string) => fetch(`http://127.0.0.1:${cfgPort}/api/settings/server`, { headers: { ...auth, origin: o } }).then((r) => r.status);
    same([await origin(`http://localhost:${cfgClientPort}`), await origin("http://localhost:5173")], [200, 403], "the server allows the origin of the configured client port only");
    // Settings: the two ports cannot be made the same; a changed client port waits for a restart.
    const put = async (server: unknown) => {
      const r = await fetch(`http://127.0.0.1:${cfgPort}/api/settings/server`, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ server }) });
      return { status: r.status, body: (await r.json()) as any };
    };
    const same1 = await put({ host: "127.0.0.1", port: cfgPort, clientPort: cfgPort });
    ok(same1.status === 400 && same1.body.errors.some((e: any) => e.path === "server.clientPort"), "Settings refuses to put the control panel on the server's port");
    let other = await freePort();
    while ([cfgPort, cfgClientPort, port, clientPort].includes(other)) other = await freePort();
    const changed = await put({ host: "127.0.0.1", port: cfgPort, clientPort: other });
    same([changed.status, changed.body.restartNeeded], [200, ["server.clientPort"]], "a changed client port is saved and reported as waiting for a restart");
    const back = await put({ host: "127.0.0.1", port: cfgPort, clientPort: cfgClientPort });
    same([back.status, back.body.restartNeeded], [200, []], "… and no longer once it is set back");
    // The Slack bot, switched on and set up from the control panel while everything runs: the start script starts
    // it by itself, and stops it when the module is switched off. No restart in between.
    const slack = async (method: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${cfgPort}/api/slack`, { method, headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return (await r.json()) as any;
    };
    const before = await slack("GET");
    same([before.module.enabled, before.process.supervised, before.status.running], [false, true, false], "under the start script the server knows its module processes are supervised");
    ok(!/Starting slack/.test(out), "with the Slack module off the start script starts no bot");
    await slack("PUT", { enabled: true });
    await until(() => /==> slack not started — missing: the bot token \(xoxb-…\); the app-level token \(xapp-…\); the Slack user who may use the bot \(member id or email\) — Settings → Slack, or see slack\/README\.md\. It starts by itself once that is set\./.test(out), "the start script to say what the bot is missing", 20_000);
    ok(true, "switched on without settings: the start script says in one line what is missing, and starts nothing");
    await slack("PUT", { botToken: "xoxb-0000-fresh-clone-bot", appToken: "xapp-0-fresh-clone-app", user: "U0000TEST" });
    await until(async () => (await slack("GET")).status.connected === true, "the bot to be started by the start script and to connect", 60_000);
    ok(/==> Starting slack \(slack\/index\.ts\)/.test(out) && fakeSlack.connections() === 1, "settings saved in the control panel: the start script starts the bot, with no restart of anything");
    ok(/\[slack\] .*signed in as @swarm-bot in Test Workspace/.test(out), "… and the bot signed in with the tokens from the secret store");
    // The bot's process dies (killed here, by its own pid): the start script starts it again by itself.
    const firstPid = (await slack("GET")).status.pid as number;
    ok(Number.isInteger(firstPid) && firstPid > 0 && firstPid !== process.pid, "the bot reports its own pid");
    process.kill(firstPid, "SIGKILL");
    await until(() => /==> slack exited \(see its lines above\)\. The UI keeps running; it is started again in 5 s if its module is still on\./.test(out), "the start script to notice that the bot died", 30_000);
    await until(async () => {
      const s = (await slack("GET")).status;
      return s.connected === true && s.pid !== firstPid;
    }, "the bot to be started again and to connect", 60_000);
    same([(out.match(/==> Starting slack \(slack\/index\.ts\)/g) ?? []).length, fakeSlack.connections()], [2, 1], "a bot that died is started again by the start script, with no change in Settings and no restart");
    await slack("PUT", { enabled: false });
    await until(async () => fakeSlack.connections() === 0 && (await slack("GET")).status.running === false, "the bot to stop once its module is off", 30_000);
    ok(true, "switched off: the bot stops");
    ok(!out.includes("xoxb-0000-fresh-clone-bot") && !out.includes("xapp-0-fresh-clone-app"), "no token in anything the start script printed");
    await slack("DELETE");
    end("SIGTERM");
    await fakeSlack.close();
    await until(() => run.exitCode !== null || run.signalCode !== null, "start.sh to end", 30_000);
    await until(async () => !(await listening(cfgPort)) && !(await listening(cfgClientPort)) && !(await listening(cfgClientPort, "::1")), "both configured ports to be free again", 20_000);
    ok(true, "stopped; both ports are free again");
  } catch (err) {
    end("SIGTERM");
    await sleep(1500);
    end("SIGKILL");
    await fakeSlack.close();
    console.error(`${(err as Error).stack ?? err}\n--- output of start.sh (tail):\n${out.slice(-5000)}\n(the directory is kept: ${tmp})`);
    process.exit(1);
  }
  fs.rmSync(localFile);
}

// ---------------------------------------------------------------------------
// 5. The production build of the client, and the documented checks
// ---------------------------------------------------------------------------
const build = spawnSync("npm", ["--prefix", path.join(app, "ui", "client"), "run", "build"], { cwd: app, env: cleanEnv(), encoding: "utf8" });
ok(build.status === 0 && fs.existsSync(path.join(app, "ui", "client", "dist", "index.html")), `the client builds in the clone${build.status === 0 ? "" : `: ${build.stdout.slice(-1500)}${build.stderr.slice(-1500)}`}`);
const cli = (args: string[]) => spawnSync(path.join(app, "node_modules", ".bin", "tsx"), ["engine/cli.ts", ...args], { cwd: app, env: cleanEnv(), encoding: "utf8" });
const terminal = cli(["onboarding"]);
ok(/tracker/i.test(terminal.stdout) && /code host/i.test(terminal.stdout), "the same checklist is there in a terminal (engine/cli.ts onboarding)");
const render = cli(["render"]);
ok(render.status === 0 && JSON.parse(render.stdout).problems.length === 0, "rendering the agents again reports no problem");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`fresh-clone: ok — ${checks} checks; a clean clone started with npm start on ports from its environment and again on ports from its config, served the API and the control panel, stopped cleanly, and built`);
