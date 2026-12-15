/**
 * Restart the swarm from the control panel.
 *
 *   GET  /api/server/boot     → { bootId, restartable, reason? }
 *   POST /api/server/restart  → { ok, bootId, port, clientPort } | 409 { error }
 *
 * The server cannot restart itself and everything around it (the control
 * panel's dev server, the module processes, the pack list that is written
 * before the server starts). The start script can: when this route writes the
 * request file the script named in SWARM_RESTART_FILE, the script's
 * supervising loop stops what it started — never agent runs, which keep
 * running and are adopted by the next server — and runs itself again with the
 * options and environment it was first given. A port, a module or a pack saved
 * since the start then takes effect.
 *
 * Without the start script (the server run on its own) there is nothing to
 * start it again, and the route says so instead of stopping the server.
 *
 * Before asking, the route checks what would stop the start script at once —
 * an invalid config, or the server and the control panel set to one port — so
 * a restart never ends with the swarm down.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { FastifyInstance } from "fastify";

export interface RestartDeps {
  /** The checkout (engine/cli.ts and node_modules live here). */
  repoDir: string;
  /** The file the start script watches (SWARM_RESTART_FILE); empty when the server was not started by it. */
  restartFile: string;
  /** This process's environment: which ports the start script took from the config (SWARM_FROM_CONFIG). */
  env: NodeJS.ProcessEnv;
  /** The server and control-panel ports in the config now. */
  configPorts: () => { port: number; clientPort?: number };
  /** The config check the start script runs first; null when it passes, else what it printed. */
  configCheck?: () => string | null;
}

/** Changes on every start of the server, so the control panel can tell the new process from the old one. */
export const BOOT_ID = `${process.pid}-${Date.now().toString(36)}`;

export const NOT_SUPERVISED =
  "This server was not started by the start script (npm start / scripts/start.sh), so nothing would start it again. Stop it and start it the way you started it.";

/** The ports the start script will use when it runs again: the environment's where it fixed them, else the config's. */
export function portsAfterRestart(d: Pick<RestartDeps, "env" | "configPorts">): { port: number; clientPort: number } {
  const fromConfig = new Set((d.env.SWARM_FROM_CONFIG ?? "").split(/\s+/).filter(Boolean));
  const cfg = d.configPorts();
  const envNumber = (name: string): number | undefined => {
    const n = Number(d.env[name]);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const port = fromConfig.has("PORT") ? cfg.port : (envNumber("PORT") ?? cfg.port);
  const clientPort = fromConfig.has("SWARM_CLIENT_PORT") ? (cfg.clientPort ?? 5173) : (envNumber("SWARM_CLIENT_PORT") ?? cfg.clientPort ?? 5173);
  return { port, clientPort };
}

/** The start script's own config check (engine/cli.ts config-check), run as it runs it. */
export function cliConfigCheck(repoDir: string, env: NodeJS.ProcessEnv): string | null {
  const tsx = path.join(repoDir, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
  const r = spawnSync(tsx, [path.join(repoDir, "engine", "cli.ts"), "config-check"], { cwd: repoDir, env, encoding: "utf8", timeout: 60_000 });
  if (r.status === 0) return null;
  const said = `${r.stderr ?? ""}${r.stdout ?? ""}`.trim();
  return said ? said.slice(0, 2000) : `the config check did not pass (${r.error?.message ?? `exit ${r.status}`})`;
}

/** Why a restart would leave the swarm down, or null. */
export function restartBlocker(d: RestartDeps): string | null {
  if (!d.restartFile) return NOT_SUPERVISED;
  // The config first: while it is invalid, the ports below would be read from the last valid one.
  const problem = (d.configCheck ?? (() => cliConfigCheck(d.repoDir, d.env)))();
  if (problem) return `The swarm would not start again with the config as it is:\n${problem}`;
  const { port, clientPort } = portsAfterRestart(d);
  if (port === clientPort) return `The server and the control panel would both start on port ${port}. Give them different ports in Settings → Server first.`;
  return null;
}

export function registerRestart(app: FastifyInstance, d: RestartDeps): void {
  app.get("/api/server/boot", async () => ({
    bootId: BOOT_ID,
    restartable: !!d.restartFile,
    ...(d.restartFile ? {} : { reason: NOT_SUPERVISED }),
  }));

  app.post("/api/server/restart", async (_req, reply) => {
    const blocker = restartBlocker(d);
    if (blocker) return reply.code(409).send({ error: blocker });
    const { port, clientPort } = portsAfterRestart(d);
    fs.mkdirSync(path.dirname(d.restartFile), { recursive: true });
    fs.writeFileSync(d.restartFile, `${JSON.stringify({ at: new Date().toISOString(), bootId: BOOT_ID })}\n`, { mode: 0o600 });
    return { ok: true, bootId: BOOT_ID, port, clientPort };
  });
}
