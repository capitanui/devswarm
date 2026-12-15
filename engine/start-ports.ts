/**
 * The ports `scripts/start.sh` starts the swarm on, when some are taken.
 *
 * A port nobody chose (the built-in 7717 / 5173) that is taken by something
 * else moves to the next free one, and the choice is saved in the local
 * config layer (config.local.json, this machine's), so the swarm keeps its
 * address from then on and Settings → Server shows it. A port someone chose —
 * PORT / SWARM_CLIENT_PORT, or server.port / server.clientPort in a config
 * file — is never changed behind their back: the start stops, naming what
 * holds it and a free port to use instead.
 *
 * Before any of that: when the swarm of this same data directory is already
 * running (the server writes .swarm/server-instance.json while it listens),
 * a second one is not started on other ports beside it — the start stops and
 * says where the running one is.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { configPaths, saveConfig } from "./config.js";

export const DEFAULT_PORT = 7717;
export const DEFAULT_CLIENT_PORT = 5173;
/** How far past a taken default port to look for a free one. */
const SEARCH = 100;

export type PortKey = "server.port" | "server.clientPort";

export interface PortWant {
  key: PortKey;
  /** The environment variable that fixes it. */
  env: "PORT" | "SWARM_CLIENT_PORT";
  port: number;
  /** Someone chose it (environment or a config file): it is not moved. */
  chosen: boolean;
}

export type PortsOutcome =
  | { ok: true; port: number; clientPort: number; moved: Array<{ key: PortKey; from: number; to: number }> }
  | { ok: false; running?: { pid: number; port: number; clientPort?: number }; problems: string[] };

/** Whether anything accepts connections on the port, on IPv4 or IPv6 loopback ("localhost" may be either). */
export async function portTaken(port: number): Promise<boolean> {
  const on = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ host, port });
      const done = (v: boolean) => {
        s.destroy();
        resolve(v);
      };
      s.setTimeout(1000, () => done(false));
      s.once("connect", () => done(true));
      s.once("error", () => done(false));
    });
  const [v4, v6] = await Promise.all([on("127.0.0.1"), on("::1")]);
  return v4 || v6;
}

/** The first free port after `from`, not one of `avoid`; undefined when none within the search. */
export async function nextFreePort(from: number, avoid: number[], taken: (p: number) => Promise<boolean> = portTaken): Promise<number | undefined> {
  for (let p = from + 1; p <= Math.min(65535, from + SEARCH); p++) {
    if (avoid.includes(p)) continue;
    if (!(await taken(p))) return p;
  }
  return undefined;
}

/** Whether a config file of this data directory sets the key (as opposed to the built-in default). */
export function setInConfigFile(root: string, key: PortKey): boolean {
  const [section, name] = key.split(".");
  const paths = configPaths(root);
  for (const file of [paths.profile, paths.local]) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (data?.[section]?.[name] !== undefined) return true;
    } catch {
      /* missing or unreadable: the config check reports a broken file */
    }
  }
  return false;
}

/** Written by the server while it listens; removed when it stops. */
export function instanceFile(root: string): string {
  return path.join(configPaths(root).dir, "server-instance.json");
}

export interface Instance {
  pid: number;
  port: number;
  clientPort?: number;
}

export function writeInstance(root: string, inst: Instance): void {
  try {
    fs.writeFileSync(instanceFile(root), `${JSON.stringify({ ...inst, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch {
    /* only a hint for the next start */
  }
}

export function removeInstance(root: string, pid: number): void {
  try {
    const now = JSON.parse(fs.readFileSync(instanceFile(root), "utf8"));
    if (now?.pid === pid) fs.rmSync(instanceFile(root), { force: true });
  } catch {
    /* gone already */
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
};

/** The swarm of this data directory, when it is running now. */
export async function runningInstance(root: string, taken: (p: number) => Promise<boolean> = portTaken): Promise<Instance | undefined> {
  let inst: Instance;
  try {
    inst = JSON.parse(fs.readFileSync(instanceFile(root), "utf8"));
  } catch {
    return undefined;
  }
  if (!Number.isInteger(inst?.pid) || !Number.isInteger(inst?.port)) return undefined;
  return alive(inst.pid) && (await taken(inst.port)) ? inst : undefined;
}

/** Decide the ports. `holder` names what holds a port, for the message. */
export async function choosePorts(
  root: string,
  wants: [PortWant, PortWant],
  opts: { taken?: (p: number) => Promise<boolean>; holder?: (p: number) => string; save?: (key: PortKey, port: number) => void } = {},
): Promise<PortsOutcome> {
  const taken = opts.taken ?? portTaken;
  const running = await runningInstance(root, taken);
  if (running) {
    const at = running.clientPort ? `http://localhost:${running.clientPort}` : `http://127.0.0.1:${running.port}`;
    return { ok: false, running, problems: [`this swarm is already running (pid ${running.pid}) — open ${at}. To start it again, stop it first (Ctrl-C where it runs), or use Settings → Server → Restart.`] };
  }
  const result = wants.map((w) => w.port);
  const moved: Array<{ key: PortKey; from: number; to: number }> = [];
  const problems: string[] = [];
  for (let i = 0; i < wants.length; i++) {
    const w = wants[i];
    if (!(await taken(w.port))) continue;
    const by = opts.holder?.(w.port);
    const held = `port ${w.port} is in use${by ? ` (${by})` : ""}`;
    const free = await nextFreePort(w.port, result, taken);
    if (w.chosen) {
      problems.push(`${held}. It was chosen (${w.env} or ${w.key}), so it is not changed here.${free ? ` Use a free one, e.g. ${w.env}=${free} npm start, or set ${w.key} to ${free} in Settings → Server.` : ""}`);
      continue;
    }
    if (!free) {
      problems.push(`${held}, and no free port was found after it. Set ${w.env} or ${w.key}.`);
      continue;
    }
    result[i] = free;
    moved.push({ key: w.key, from: w.port, to: free });
  }
  if (problems.length) return { ok: false, problems };
  const save = opts.save ?? ((key: PortKey, port: number) => saveConfig((layer: any) => {
    const [section, name] = key.split(".");
    layer[section] = { ...(layer[section] ?? {}), [name]: port };
  }, { root, layer: "local" }));
  for (const m of moved) save(m.key, m.to);
  return { ok: true, port: result[0], clientPort: result[1], moved };
}
