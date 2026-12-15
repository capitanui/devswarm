/**
 * The greeting module's routes. Loaded by the server only while the module is
 * on (modules.greeting.enabled, and the pack in `packs`); while it is off
 * these addresses answer 404 and this file is not even imported.
 *
 *   GET  /api/greeting       → { greeting, name, note, running }
 *   POST /api/greeting/ask   → { ok, launched }   start the greeter agent
 */
import type { FastifyInstance, ModuleContext, ServerModule } from "../../../ui/server/modules.ts";

import { composeGreeting } from "../engine/greeting.ts";
import { readNote, readSettings } from "../engine/greeting-store.ts";

/** The name of the job, and of its run in the Runs view. */
const JOB = "greeter";

const PROMPT = [
  "Run the greeter of the example pack once. cwd is the repo root.",
  "Follow your agent file exactly: show, write one line, save it with the CLI, stop.",
].join(" ");

async function register(app: FastifyInstance, ctx: ModuleContext): Promise<void> {
  app.get("/api/greeting", async () => {
    const settings = readSettings();
    return { greeting: composeGreeting(settings), name: settings.name, note: await readNote(), running: ctx.isJobRunning(JOB) };
  });

  app.post("/api/greeting/ask", async () => {
    if (ctx.isJobRunning(JOB)) return { ok: true, launched: false, alreadyRunning: true };
    // spawnJob puts the run through the launch policy, the capability gate, the push guard and the run registry,
    // like every other run. It answers false when the run was refused (the server log says why).
    const launched = ctx.spawnJob(JOB, PROMPT, { agent: "greeter", label: "Write Greeting", target: { type: "global", key: "greeting" } });
    if (launched) ctx.log("greeter launched");
    return { ok: true, launched };
  });
}

/** The module's server entry (ui/server/modules.ts): `id` is the module id of pack.ts. */
export const serverModule: ServerModule = {
  id: "greeting",
  register,
};
