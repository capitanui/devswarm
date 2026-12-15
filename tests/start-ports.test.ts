/**
 * The ports the start script uses when some are taken (engine/start-ports.ts).
 *
 * No port is bound or probed here: which ports are taken is a stand-in, and
 * where the choice would be saved is recorded instead of written — except in
 * the last part, which saves a moved port into a config in a temporary data
 * directory as the start script does.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useDataDir } from "./data-dir.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "start-ports-test-"));
useDataDir(path.join(tmp, "import-root"));
const { choosePorts, instanceFile, nextFreePort, removeInstance, setInConfigFile, writeInstance } = await import("../engine/start-ports.ts");
const { loadConfig } = await import("../engine/config.ts");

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

const takenSet = (...ports: number[]) => async (p: number) => ports.includes(p);
const want = (port: number, clientPort: number, chosen: [boolean, boolean] = [false, false]) =>
  [
    { key: "server.port" as const, env: "PORT" as const, port, chosen: chosen[0] },
    { key: "server.clientPort" as const, env: "SWARM_CLIENT_PORT" as const, port: clientPort, chosen: chosen[1] },
  ] as [any, any];

const root = path.join(tmp, "data");
fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });

// --- free ports: nothing changes -------------------------------------------------
{
  const saved: string[] = [];
  const out = await choosePorts(root, want(7801, 5201), { taken: takenSet(), save: (k, p) => saved.push(`${k}=${p}`) });
  same(out, { ok: true, port: 7801, clientPort: 5201, moved: [] }, "both ports free: used as they are");
  same(saved, [], "… nothing saved");
}

// --- a default port that is taken moves --------------------------------------------
{
  const saved: string[] = [];
  const out = await choosePorts(root, want(7801, 5201), { taken: takenSet(7801, 7802, 5201), save: (k, p) => saved.push(`${k}=${p}`) });
  same(out, { ok: true, port: 7803, clientPort: 5202, moved: [{ key: "server.port", from: 7801, to: 7803 }, { key: "server.clientPort", from: 5201, to: 5202 }] }, "default ports that are taken move to the next free ones (7802 is taken too)");
  same(saved, ["server.port=7803", "server.clientPort=5202"], "… and the choice is saved, so the address stays");
}
{
  const out = await choosePorts(root, want(7801, 7802), { taken: takenSet(7801), save: () => undefined });
  ok(out.ok && out.port === 7803 && out.clientPort === 7802, "a moved port never lands on the other one");
}

// --- a chosen port that is taken stops the start ----------------------------------------
{
  const saved: string[] = [];
  const out = await choosePorts(root, want(7801, 5201, [true, false]), { taken: takenSet(7801), holder: () => "pid 42: node", save: (k, p) => saved.push(`${k}=${p}`) });
  ok(!out.ok, "a chosen port that is taken: not started");
  const text = !out.ok ? out.problems.join("\n") : "";
  ok(/port 7801 is in use \(pid 42: node\)\. It was chosen \(PORT or server\.port\), so it is not changed here\. Use a free one, e\.g\. PORT=7802 npm start, or set server\.port to 7802 in Settings → Server\./.test(text), "… saying what holds it, and a free one to use instead");
  same(saved, [], "… nothing saved");
}

// --- nextFreePort ----------------------------------------------------------------------
same(await nextFreePort(65534, [], takenSet(65535)), undefined, "no free port after the last one: none");
same(await nextFreePort(100, [101], takenSet(102)), 103, "skips what it must avoid and what is taken");

// --- the same swarm already running --------------------------------------------------------
{
  writeInstance(root, { pid: process.pid, port: 7801, clientPort: 5201 });
  ok(fs.existsSync(instanceFile(root)), "the server records where it runs");
  const out = await choosePorts(root, want(7801, 5201), { taken: takenSet(7801, 5201), save: () => undefined });
  ok(!out.ok && out.running?.pid === process.pid && /this swarm is already running \(pid \d+\) — open http:\/\/localhost:5201/.test(out.problems[0]), "this swarm running: not started again beside it, and told where it is");
  const gone = await choosePorts(root, want(7801, 5201), { taken: takenSet(), save: () => undefined });
  ok(gone.ok, "a record whose server no longer listens is not in the way");
  writeInstance(root, { pid: 999999, port: 7801 });
  const dead = await choosePorts(root, want(7801, 5201), { taken: takenSet(7801), save: () => undefined });
  ok(dead.ok && dead.port === 7802, "a record whose process is gone is not taken for a running swarm: the port is someone else's, and the default moves");
  removeInstance(root, 12345);
  ok(fs.existsSync(instanceFile(root)), "a server removes only its own record");
  removeInstance(root, 999999);
  ok(!fs.existsSync(instanceFile(root)), "… and its own when it stops");
}

// --- saved for real, into this machine's config layer ----------------------------------------
{
  ok(!setInConfigFile(root, "server.port"), "no config file sets server.port: it is the default");
  const out = await choosePorts(root, want(7801, 5201), { taken: takenSet(7801) });
  ok(out.ok && out.port === 7802, "a default port that is taken moves");
  const local = JSON.parse(fs.readFileSync(path.join(root, ".swarm", "config.local.json"), "utf8"));
  same(local.server, { port: 7802 }, "… saved in config.local.json, the machine's own layer (not the shareable profile)");
  ok(!fs.existsSync(path.join(root, ".swarm", "config.json")), "… the profile is not created for it");
  same(loadConfig({ root }).server.port, 7802, "… and the config reads it");
  ok(setInConfigFile(root, "server.port"), "… from then on it counts as chosen: a later clash stops the start instead of moving it again");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`start-ports: ok — ${checks} checks`);
