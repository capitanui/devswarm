/**
 * Restart from the control panel (ui/server/restart.ts, scripts/start.sh).
 *
 *   1. the routes, on a Fastify instance that binds no port: a server the
 *      start script did not start says why and writes nothing; one it did
 *      writes the request file — but not while the config would stop the
 *      script, or while the two ports would clash;
 *   2. which ports the script will use when it runs again: the config's where
 *      it took them from the config (SWARM_FROM_CONFIG), else the environment's;
 *   3. the start script, as far as it can be run without starting the swarm:
 *      it remembers what it was started with before setting anything, starts
 *      itself again with exactly that, acts on the request in its supervising
 *      loop, and never kills agent runs on the way.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Fastify from "../ui/server/node_modules/fastify/fastify.js";
import { BOOT_ID, NOT_SUPERVISED, portsAfterRestart, registerRestart, restartBlocker, type RestartDeps } from "../ui/server/restart.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "restart-test-"));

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
const ok = (cond: unknown, what: string) => same(!!cond, true, what);

// --- 1. the routes -----------------------------------------------------------------
async function routes(d: RestartDeps) {
  const app = Fastify({ logger: false });
  registerRestart(app as any, d);
  await app.ready();
  const boot = (await app.inject({ method: "GET", url: "/api/server/boot" })).json();
  const res = await app.inject({ method: "POST", url: "/api/server/restart", payload: {} });
  await app.close();
  return { boot, status: res.statusCode, body: res.json() };
}

const requestFile = path.join(tmp, ".swarm", "restart-requested");
const base: RestartDeps = {
  repoDir: REPO,
  restartFile: requestFile,
  env: { SWARM_FROM_CONFIG: "PORT SWARM_CLIENT_PORT" },
  configPorts: () => ({ port: 7801, clientPort: 5201 }),
  configCheck: () => null,
};

{
  const r = await routes({ ...base, restartFile: "" });
  same([r.boot.restartable, r.boot.reason, r.boot.bootId], [false, NOT_SUPERVISED, BOOT_ID], "not started by the start script: the boot answer says Restart cannot work, and why");
  same([r.status, r.body.error], [409, NOT_SUPERVISED], "… and the route refuses, saying why");
  ok(!fs.existsSync(requestFile), "… writing nothing");
}
{
  const r = await routes({ ...base, configCheck: () => "invalid swarm config: workflow: expected an object" });
  same(r.status, 409, "an invalid config: refused, since the start script would stop at once");
  ok(/would not start again[\s\S]*workflow: expected an object/.test(r.body.error), "… with what the config check said");
  ok(!fs.existsSync(requestFile), "… writing nothing");
}
{
  let portsRead = false;
  const r = await routes({ ...base, configCheck: () => "bad", configPorts: () => ((portsRead = true), { port: 1, clientPort: 1 }) });
  ok(/would not start again/.test(r.body.error) && !portsRead, "the config is checked before its ports are read (an invalid config's ports are the last valid one's)");
}
{
  const r = await routes({ ...base, configPorts: () => ({ port: 7801, clientPort: 7801 }) });
  same([r.status, /both start on port 7801/.test(r.body.error)], [409, true], "the two ports would clash: refused");
  ok(!fs.existsSync(requestFile), "… writing nothing");
}
{
  const r = await routes(base);
  same([r.boot.restartable, r.boot.reason], [true, undefined], "started by the start script: Restart can work");
  same([r.status, r.body.ok, r.body.bootId, r.body.port, r.body.clientPort], [200, true, BOOT_ID, 7801, 5201], "the request is accepted, with this process's boot id and the ports the swarm comes back on");
  ok(fs.existsSync(requestFile), "… and written where the start script looks");
  same(JSON.parse(fs.readFileSync(requestFile, "utf8")).bootId, BOOT_ID, "… naming the process that asked");
  same(fs.statSync(requestFile).mode & 0o777, 0o600, "… readable by this user only");
}

// --- 2. the ports after a restart ---------------------------------------------------
const cfg = () => ({ port: 7801, clientPort: 5201 });
same(portsAfterRestart({ env: { SWARM_FROM_CONFIG: "PORT SWARM_CLIENT_PORT", PORT: "7717", SWARM_CLIENT_PORT: "5173" }, configPorts: cfg }), { port: 7801, clientPort: 5201 }, "ports the script took from the config: read from the config again (a port saved since applies)");
same(portsAfterRestart({ env: { SWARM_FROM_CONFIG: "", PORT: "7727", SWARM_CLIENT_PORT: "5183" }, configPorts: cfg }), { port: 7727, clientPort: 5183 }, "ports the environment fixed: kept");
same(portsAfterRestart({ env: { SWARM_FROM_CONFIG: "SWARM_CLIENT_PORT", PORT: "7727" }, configPorts: () => ({ port: 7801 }) }), { port: 7727, clientPort: 5173 }, "one of each; no panel port in the config: 5173");

// --- 3. the start script --------------------------------------------------------------
const script = fs.readFileSync(path.join(REPO, "scripts", "start.sh"), "utf8");
const at = (needle: string) => script.indexOf(needle);
ok(at("START_ARGS=(\"$@\")") > 0 && at("START_ARGS=(\"$@\")") < at("export SWARM_DATA_DIR="), "the script remembers its options and environment before it exports anything");
for (const name of ["PORT", "SWARM_CLIENT_PORT", "SWARM_DATA_DIR", "SWARM_FROM_CONFIG", "SWARM_MODULE_SUPERVISOR", "SWARM_RESTART_FILE"]) {
  ok(new RegExp(`START_ENV_NAMES="[^"]*\\b${name}\\b`).test(script), `… including ${name}, which it sets itself`);
}
ok(/export SWARM_RESTART_FILE="\$\{DATA_DIR\}\/\.swarm\/restart-requested"\nrm -f "\$\{SWARM_RESTART_FILE\}"/.test(script), "it names the request file for the server, and drops one an earlier run left");
const loop = script.slice(at("while true; do\n  if [ -f \"${SWARM_RESTART_FILE}\" ]"));
ok(loop.length > 0 && /rm -f "\$\{SWARM_RESTART_FILE\}"\n\s+restart_swarm/.test(loop), "the supervising loop acts on a request (and removes it first, so it is acted on once)");
const fn = script.slice(at("restart_swarm() {"), at("restart_swarm() {") + 800);
ok(/KILL_AGENTS=0\n\s+cleanup/.test(fn), "a restart stops what the script started, never agent runs");
ok(/exec bash "\$\{ROOT\}\/scripts\/start\.sh" \$\{START_ARGS\[@\]\+"\$\{START_ARGS\[@\]\}"\}/.test(fn), "… and runs the script again, with its first options");

// The save-and-restore of the environment, run as the script runs it (bash 3.2 on macOS too).
const head = script.slice(at("START_ARGS=(\"$@\")"), script.indexOf("done\n", at("START_ENV_NAMES=")) + 5);
const restore = fn.slice(fn.indexOf("for v in ${START_ENV_NAMES}"), fn.indexOf("done\n", fn.indexOf("for v in ${START_ENV_NAMES}")) + 5);
const probe = path.join(tmp, "probe.sh");
fs.writeFileSync(
  probe,
  `set -euo pipefail\n${head}\nexport PORT=1 SWARM_CLIENT_PORT=2 SWARM_FROM_CONFIG="PORT" SWARM_RESTART_FILE=/x\n${restore}\nprintf '%s|%s|%s|%s|%s\\n' "\${PORT-unset}" "\${SWARM_CLIENT_PORT-unset}" "\${SWARM_FROM_CONFIG-unset}" "\${SWARM_RESTART_FILE-unset}" "\${#START_ARGS[@]}"\n`,
);
const run = (env: Record<string, string>, args: string[] = []) => {
  const clean: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, ...env };
  const r = spawnSync("bash", [probe, ...args], { env: clean, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
same(run({}), "unset|unset|unset|unset|0", "a restart unsets what the environment did not set: the ports are read from the config again");
same(run({ PORT: '7 $(touch x) "q"', SWARM_CLIENT_PORT: "5183" }, ["--no-slack", "a b"]), '7 $(touch x) "q"|5183|unset|unset|2', "… and puts back what it did set, as it was (nothing in it is run), with the options");
ok(!fs.existsSync(path.join(process.cwd(), "x")), "… a value is never evaluated");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`restart: ok — ${checks} checks`);
