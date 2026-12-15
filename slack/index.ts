/**
 * Slack bot of the swarm — Socket Mode, no dependencies.
 *
 *   npm run slack        (from the repo root; `npm start` runs it for you)
 *
 * Its settings — two tokens and the one user who may use it — come from the
 * control panel (Settings → Slack; the tokens are in the swarm's secret
 * store), from the environment, or from a legacy slack/.env (./settings.ts).
 * The bot reads them again every few seconds: a token changed in Settings
 * makes it sign in again with the new one, settings that were missing and
 * are filled in make it connect, and switching the module off makes it stop.
 * It never needs a restart for a settings change.
 *
 * It tells the swarm's server how it is doing (POST /api/slack/heartbeat:
 * connected or not, since when, the last error), which is what Settings and
 * the module list show.
 *
 * Outbound connections only (Slack's WebSocket + the swarm's local API); no
 * public URL, no listening port. Talks to the code host and the tracker only indirectly through
 * the swarm's UI server routes, and never spawns agents itself.
 */
import { swarmApi } from "./api.js";
import { createCtx } from "./bot.js";
import { loadConfig, moduleEnabled } from "../engine/config.js";
import { SWARM_ROOT, apiBaseOfSlack, readSettings, redact, swarmServer } from "./env.js";
import { createRouter } from "./handlers.js";
import { createHome } from "./home.js";
import { createNotifier, POLL_MS } from "./notifier.js";
import { explainSlackError } from "./probe.js";
import { sameSettings, type SlackSettings } from "./settings.js";
import { SlackError, slackWeb } from "./slackApi.js";
import { SocketModeClient, type WsLike } from "./socket.js";

/** How often the settings are read again. */
const WATCH_MS = Number(process.env.SWARM_SLACK_WATCH_MS) > 0 ? Number(process.env.SWARM_SLACK_WATCH_MS) : 5_000;
/** How often the server is told the bot is alive. */
const HEARTBEAT_MS = Number(process.env.SWARM_SLACK_HEARTBEAT_MS) > 0 ? Number(process.env.SWARM_SLACK_HEARTBEAT_MS) : 10_000;
/** After a sign-in that failed for a reason other than the settings (network, Slack down): try again this often. */
const RETRY_MS = 60_000;

function log(msg: string): void {
  process.stdout.write(`${new Date().toISOString()} [slack] ${redact(msg)}\n`);
}

/** One signed-in connection: the socket, the poller, and who it is. */
interface Session {
  socket: SocketModeClient;
  /** The scopes Slack reported for the bot token. */
  scopes(): string[] | undefined;
  bot: string;
  workspace: string;
  userId: string;
  stop(): void;
}

/** A failed sign-in, with whether other settings would help (false = worth trying again as it is). */
class SignInError extends Error {
  constructor(
    message: string,
    public settings: boolean,
  ) {
    super(message);
  }
}

function signInFailure(what: string, step: "botToken" | "user", err: unknown): SignInError {
  if (err instanceof SlackError) {
    const why = explainSlackError(err.code, step, err.needed);
    return new SignInError(`${what}: ${err.code}${why ? ` — ${why}` : ""}`, true);
  }
  return new SignInError(`${what}: Slack could not be reached (${redact(String((err as Error)?.message ?? err))})`, false);
}

async function startSession(s: SlackSettings, server: { apiBase: string; apiToken: () => string | undefined }): Promise<Session> {
  const WS = (globalThis as any).WebSocket;
  const web = slackWeb({ bot: s.botToken!, app: s.appToken! }, fetch, apiBaseOfSlack());
  const auth = await web.call<{ user: string; team: string }>("auth.test", {}).catch((e) => {
    throw signInFailure("Bot token rejected by Slack", "botToken", e);
  });
  const userId =
    s.userId ??
    (await web.lookupByEmail(s.userEmail!).catch((e) => {
      throw signInFailure("Couldn't resolve the user's email", "user", e);
    }));
  log(`signed in as @${auth.user} in ${auth.team}; only user ${userId} may use the bot; swarm API ${server.apiBase}`);

  const ctx = createCtx({ web, api: swarmApi(server.apiBase, fetch, server.apiToken), userId, log });
  ctx.home = createHome(ctx, { panelUrl: server.apiBase });
  const socket = new SocketModeClient({
    openUrl: () => web.openConnection(),
    createSocket: (url) => new WS(url) as WsLike,
    handler: createRouter(ctx),
    log,
  });
  socket.start();

  const notifier = createNotifier(ctx);
  const poll = () => void notifier.tick().then((r) => r.sent && log(`sent ${r.sent} DM(s)`));
  const timer = setInterval(poll, POLL_MS);
  poll();
  void ctx.home.publish(); // fresh App Home on start
  return {
    socket,
    scopes: () => web.scopes(),
    bot: String(auth.user ?? ""),
    workspace: String(auth.team ?? ""),
    userId,
    stop() {
      clearInterval(timer);
      socket.stop();
    },
  };
}

async function main(): Promise<void> {
  if (!moduleEnabled(loadConfig({ root: SWARM_ROOT }), "slack")) {
    process.stderr.write("The Slack bot is switched off. Switch it on in the control panel (Settings → Modules, or Settings → Slack) — or set modules.slack.enabled to true in .swarm/config.json — and set it up under Settings → Slack.\n");
    process.exit(1);
  }
  if (typeof (globalThis as any).WebSocket !== "function") {
    process.stderr.write("This Node has no global WebSocket — use Node 22+ (Node 24 recommended).\n");
    process.exit(1);
  }
  const server = swarmServer();
  const api = swarmApi(server.apiBase, fetch, server.apiToken);
  const startedAt = new Date().toISOString();

  let session: Session | null = null;
  let current: SlackSettings | null = null;
  /** Why there is no session although the settings are complete. */
  let problem = "";
  let retryAt = 0;
  let stopped = false;

  /** What the server is told. Names, times and words — never a token. */
  const status = () => ({
    pid: process.pid,
    startedAt,
    state: stopped ? "stopped" : session ? (session.socket.connected ? "connected" : "connecting") : problem ? "error" : current && !current.complete ? "waiting" : "starting",
    connected: session?.socket.connected === true,
    helloAt: session?.socket.helloAt ? new Date(session.socket.helloAt).toISOString() : null,
    lastEventAt: session?.socket.lastEventAt ? new Date(session.socket.lastEventAt).toISOString() : null,
    lastError: redact(problem || session?.socket.lastError || ""),
    bot: session?.bot ?? null,
    workspace: session?.workspace ?? null,
    userId: session?.userId ?? null,
    sources: current?.sources ?? null,
    missing: current?.missing ?? [],
    // What the bot may do in the workspace: a Slack trigger of the automation rules says which scope it lacks.
    ...(session?.scopes() ? { scopes: session.scopes() } : {}),
  });
  const beat = (): Promise<void> => api.post("/api/slack/heartbeat", status()).then(() => undefined, () => undefined);

  const shutdown = async (why: string, code: number): Promise<never> => {
    log(why);
    stopped = true;
    session?.stop();
    session = null;
    await Promise.race([beat(), new Promise((r) => setTimeout(r, 1500))]);
    process.exit(code);
  };

  let applying = false;
  /** Bring the connection in line with the settings as they are now. */
  const apply = async (): Promise<void> => {
    if (applying || stopped) return;
    applying = true;
    try {
      let on = true;
      try {
        on = moduleEnabled(loadConfig({ root: SWARM_ROOT }), "slack");
      } catch {
        return; // a config that cannot be read right now (being edited): keep what is running
      }
      if (!on) await shutdown("the Slack module was switched off — stopping", 0);
      const next = readSettings();
      const retry = !session && !!problem && retryAt > 0 && Date.now() >= retryAt;
      if (current && sameSettings(current, next) && !retry) return;
      if (current && session) log("the settings changed — signing in again");
      current = next;
      session?.stop();
      session = null;
      problem = "";
      retryAt = 0;
      if (!next.complete) {
        log(`waiting for settings — ${next.missing.join("; ")}. Set them in the control panel (Settings → Slack); the bot connects by itself.`);
        return;
      }
      try {
        session = await startSession(next, server);
      } catch (err) {
        const e = err as SignInError;
        problem = redact(String(e?.message ?? err));
        retryAt = e instanceof SignInError && e.settings ? 0 : Date.now() + RETRY_MS;
        log(`${problem}${retryAt ? " — trying again in a minute" : " — waiting for the settings to change (Settings → Slack)"}`);
      }
    } finally {
      applying = false;
      void beat();
    }
  };

  process.on("SIGINT", () => void shutdown("shutting down", 0));
  process.on("SIGTERM", () => void shutdown("shutting down", 0));

  await apply();
  setInterval(() => void apply(), WATCH_MS);
  setInterval(() => void beat(), HEARTBEAT_MS);
}

main().catch((err) => {
  process.stderr.write(`slack bot crashed: ${redact(String(err?.stack ?? err))}\n`);
  process.exit(1);
});
