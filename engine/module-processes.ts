/**
 * The separate processes of the optional modules: which are wanted now, and
 * whether each has what it needs to run.
 *
 * `scripts/start.sh` is their supervisor. It asks once at start
 * (`engine/cli.ts module-processes`) and, from then on, reads the same list
 * from a file the UI server keeps current (`.swarm/module-processes`,
 * rewritten at boot and whenever the config or a module's settings change).
 * A module switched on in Settings, or one whose missing settings were filled
 * in, is therefore started without restarting the swarm; one switched off is
 * stopped.
 *
 * One line per process of an enabled module:
 *
 *   <module id>|<entry>|ready|                 start it
 *   <module id>|<entry>|waiting|<what is missing>   do not start it; say why
 *
 * Lines that start with "#" are comments (the server stamps the time, so
 * every rewrite is seen as a change and a process that died is started again).
 *
 * Whether a process is ready is the module's own business: its definition
 * names a file that exports `processReadiness` (engine/modules.ts `ready`).
 * A line never holds a value of a setting — only what is missing, in words.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { configPaths, type Env, type SwarmConfig } from "./config.js";
import { moduleProcesses, type ProcessReadiness } from "./modules.js";

export interface ModuleProcessState {
  id: string;
  title: string;
  entry: string;
  ready: boolean;
  /** Why it is not started; empty when it is ready. */
  reason: string;
}

export interface ReadinessContext {
  /** The data directory (contains `.swarm/`). */
  root: string;
  /** The checkout (engine/, slack/, packs/). */
  appDir: string;
  env: Env;
  config: SwarmConfig;
}

export type ProcessReadinessFn = (ctx: ReadinessContext) => ProcessReadiness | Promise<ProcessReadiness>;

/** The processes of the modules that are on, each with whether it can be started now. */
export async function moduleProcessStates(ctx: ReadinessContext): Promise<ModuleProcessState[]> {
  const out: ModuleProcessState[] = [];
  for (const p of moduleProcesses(ctx.config)) {
    const state: ModuleProcessState = { id: p.id, title: p.title, entry: p.entry, ready: true, reason: "" };
    if (p.requires && !fs.existsSync(path.join(ctx.appDir, p.requires))) {
      state.ready = false;
      state.reason = `no ${p.requires}${p.hint ? ` — ${p.hint}` : ""}`;
    } else if (p.ready) {
      try {
        const mod = (await import(pathToFileURL(path.join(ctx.appDir, p.ready)).href)) as { processReadiness?: ProcessReadinessFn };
        if (typeof mod.processReadiness !== "function") throw new Error(`${p.ready} does not export processReadiness`);
        const r = await mod.processReadiness(ctx);
        state.ready = r.ready === true;
        if (!state.ready) state.reason = `${r.missing.length ? `missing: ${r.missing.join("; ")}` : "its settings are not complete"}${p.hint ? ` — ${p.hint}` : ""}`;
      } catch (err) {
        state.ready = false;
        state.reason = `its settings could not be checked (${(err as Error).message})`;
      }
    }
    out.push(state);
  }
  return out;
}

const clean = (v: string): string => v.replace(/[|\n\r]/g, " ");

/** The list as text, one line per process (see the top of this file). */
export function moduleProcessLines(states: ModuleProcessState[]): string {
  return states.map((s) => `${[s.id, s.entry, s.ready ? "ready" : "waiting", s.reason].map(clean).join("|")}\n`).join("");
}

/** The file the server keeps the list in, for the start script to follow. */
export function moduleProcessesFile(root: string): string {
  return path.join(configPaths(root).dir, "module-processes");
}

/** Write the list for the start script. The stamp makes every write a change. */
export function writeModuleProcesses(root: string, states: ModuleProcessState[], now: Date = new Date()): void {
  const file = moduleProcessesFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `# ${now.toISOString()}\n${moduleProcessLines(states)}`);
  fs.renameSync(tmp, file);
}
