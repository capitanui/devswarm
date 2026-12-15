/**
 * Ask the running swarm server for one pass of a server-side loop and print
 * the outcome. This is the command-line path of /swarm-tick and of the pass
 * commands of the optional modules: the loops live in the server
 * (ui/server/dispatch.ts), so there is one implementation whoever asks.
 *
 *   npm run tick                    one lifecycle tick
 *   npm run tick -- --no-discover   …without the discovery run
 *   npm run tick -- --status        the tick's state and last summary; starts nothing
 *   npm run tick -- <pass>          one pass of an installed module (its `passes`, engine/modules.ts)
 *   npm run tick -- --no-wait …     start it and return at once
 *
 * The server address comes from the config (env HOST/PORT/SWARM_API override)
 * and the token from `.swarm/server-token` (or SWARM_API_TOKEN). Only the local
 * swarm server is contacted.
 */
import { serverEnv, swarmRoot } from "../engine/config.js";
import { installedModules } from "../engine/modules.js";
import { clientToken, serverUrl } from "../engine/server-config.js";

const LOOPS: Record<string, { path: string; busy: (s: any) => boolean; what: string }> = {
  lifecycle: { path: "/api/tick", busy: (s) => s.ticking === true, what: "lifecycle tick" },
};
// The passes of the installed optional modules (the server answers 404 for one whose module is off).
for (const m of installedModules()) {
  for (const [name, pass] of Object.entries(m.passes ?? {})) LOOPS[name] ??= { ...pass, busy: (s) => s.running === true };
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const name = args.find((a) => !a.startsWith("--")) ?? "lifecycle";
const loop = LOOPS[name];
if (!loop) {
  console.error(`usage: tick [${Object.keys(LOOPS).join("|")}] [--status] [--no-wait] [--no-discover]`);
  process.exit(2);
}

const root = swarmRoot();
const base = serverUrl(serverEnv());
const token = clientToken(root);
if (!token) {
  console.error(`no API token: the swarm server has not run here yet (${root}/.swarm/server-token is missing). Start it with \`npm start\`.`);
  process.exit(1);
}

async function call(method: "GET" | "POST", body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(base + loop.path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err: any) {
    throw new Error(`the swarm server does not answer at ${base} (${err?.cause?.code ?? err?.message ?? err}). Start it with \`npm start\`.`);
  }
  const text = await res.text();
  if (res.status === 404) throw new Error(`${loop.path} is not served at ${base}: the ${loop.what} belongs to a module that is switched off (config modules.*), or the server is an older build`);
  if (!res.ok) throw new Error(`${method} ${loop.path} → ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  if (!flags.has("--status")) {
    const started = await call("POST", name === "lifecycle" && flags.has("--no-discover") ? { discover: false } : undefined);
    console.error(started.alreadyRunning ? `a ${loop.what} is already running — waiting for it` : `${loop.what} started`);
    if (!flags.has("--no-wait")) {
      // Poll rather than hold one long request: discovery alone can take minutes.
      const deadline = Date.now() + 30 * 60_000;
      await sleep(500);
      while (loop.busy(await call("GET"))) {
        if (Date.now() > deadline) throw new Error(`the ${loop.what} is still running after 30 minutes — see the Agents tab`);
        await sleep(2000);
      }
    }
  }
  console.log(JSON.stringify(await call("GET"), null, 2));
} catch (err: any) {
  console.error(err?.message ?? err);
  process.exit(1);
}
