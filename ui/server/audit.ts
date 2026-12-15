/**
 * Audit log of settings changes, the HTTP side: every settings mutation the
 * server answers becomes one entry of `.swarm/audit.log` (engine/audit.ts) —
 * who, when, what, never a secret value.
 *
 * "What" is the route that was called, the item it named and the config
 * paths that differ afterwards. The item comes from the URL, and — for the
 * routes that name it in the body (create a connector, test a draft, import a
 * profile) — from a few named fields of the body: the connector id, the
 * preset, the transport, and the command line a stdio connector starts. The
 * body itself is never written, so neither a secret nor a prompt can end up
 * here; a refused request is logged with the same detail as one that went
 * through.
 *
 * `registerAudit` covers every non-GET route under the settings prefixes with
 * one pair of hooks, so a route added later is logged without being listed.
 */
import type { FastifyInstance } from "fastify";

import { appendAudit, auditActor, auditCommand, auditCommands, type AuditCommand } from "../../engine/audit.ts";
import { connectorFromPreset, loadConfig, readConnectorPreset } from "../../engine/config.ts";
import { shownSource } from "../../engine/pack-install.ts";
import { changedPaths } from "../../engine/settings.ts";

export { appendAudit, auditActor, auditFile, readAudit, type AuditCommand, type AuditEntry } from "../../engine/audit.ts";

/** Routes whose mutations are settings changes. */
export const AUDITED_PREFIXES = ["/api/settings", "/api/connectors", "/api/secrets", "/api/agent-settings", "/api/repos", "/api/profile", "/api/onboarding", "/api/schedules", "/api/slack", "/api/automation", "/api/packs", "/api/server"];
/** Not a settings change: the Slack bot's own report of how it is doing, every few seconds. */
const NOT_AUDITED = new Set(["/api/slack/heartbeat", "/api/automation/validate", "/api/automation/slack"]);

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/** Whether a request to this route pattern is a settings mutation. */
export function isAudited(method: string, routeUrl: string | undefined): boolean {
  if (SAFE.has(method) || !routeUrl || NOT_AUDITED.has(routeUrl)) return false;
  return AUDITED_PREFIXES.some((p) => routeUrl === p || routeUrl.startsWith(`${p}/`));
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (v: unknown): string => String(v).slice(0, 200);

/**
 * What a request named beyond its URL. Only these fields of the body are
 * read: a connector's id, preset and transport, the command line of a stdio
 * connector (references stay references, a pasted credential is masked, the
 * environment by name only), for a profile import whether it was a dry
 * run, and for the Slack bot's settings which of them the request carried
 * (their names, and the module's switch — never a token or the user). `was` / `now` are the config before and after: a route that names a
 * stored connector by id (update, test, delete) is logged with that
 * connector's command line, and one made from a preset with the preset's.
 * A connector the harness provides (`source: "harness"`) has neither: it is
 * logged with the harness and the server name it is bound to, and nothing of
 * a preset's entry, which it does not use.
 */
export function bodyDetail(routeUrl: string, body: unknown, params: Record<string, string> = {}, was?: unknown, now?: unknown): { target: Record<string, string>; commands: AuditCommand[] } {
  const target: Record<string, string> = {};
  const commands: AuditCommand[] = [];
  const b = isObject(body) ? body : {};
  if (routeUrl === "/api/connectors" || routeUrl.startsWith("/api/connectors/")) {
    if (typeof b.id === "string") target.id = short(b.id);
    if (typeof b.preset === "string") target.preset = short(b.preset);
    const id = params.id ?? target.id;
    const storedConnector = (cfg: unknown): unknown => (isObject(cfg) && isObject(cfg.connectors) && id !== undefined && Object.prototype.hasOwnProperty.call(cfg.connectors, id) ? cfg.connectors[id] : undefined);
    const stored = (cfg: unknown): unknown => (isObject(storedConnector(cfg)) ? (storedConnector(cfg) as Record<string, any>).mcp : undefined);
    // A connector the harness provides: the request's when it carries one, else the stored one (as it is now, else as it was).
    const sentConnector = isObject(b.connector) ? b.connector : undefined;
    const about = sentConnector ?? storedConnector(now) ?? storedConnector(was);
    if (isObject(about) && about.source === "harness") {
      // It has no address, no command and no secret here — a preset's are not used. What it is bound to is the record.
      target.source = "harness";
      if (typeof about.harness === "string") target.harness = short(about.harness);
      if (typeof about.server === "string") target.server = short(about.server);
      return { target, commands };
    }
    // The entry in the request; without one, the stored entry the request is about (as it is now, else as it was).
    const sent = sentConnector && isObject(sentConnector.mcp) ? sentConnector.mcp : undefined;
    let preset: unknown;
    if (target.preset !== undefined) {
      try {
        preset = connectorFromPreset(readConnectorPreset(target.preset)).mcp;
      } catch {
        /* no such preset: the request is refused, and logged with the name it gave */
      }
    }
    const mcp = isObject(preset) ? { ...preset, ...(sent ?? {}) } : (sent ?? stored(now) ?? stored(was));
    if (isObject(mcp) && typeof mcp.transport === "string") target.transport = short(mcp.transport);
    const cmd = auditCommand(mcp, id);
    if (cmd) commands.push(cmd);
  } else if (routeUrl === "/api/slack" || routeUrl === "/api/slack/test") {
    // Which of the Slack bot's settings the request carried — their names. A token replaced by another leaves the
    // config as it was (it is a reference), so without this the entry would not say that anything was set.
    const sent = ["botToken", "appToken", "user", "enabled"].filter((k) => b[k] !== undefined && b[k] !== null && b[k] !== "");
    if (sent.length) target.fields = sent.join(",");
    if (typeof b.enabled === "boolean") target.enabled = String(b.enabled);
  } else if (routeUrl === "/api/packs/preview") {
    // Where a pack was looked at from — a URL without its user and password — and the name asked for.
    if (typeof b.source === "string") target.source = shownSource(b.source.trim());
    if (typeof b.name === "string" && b.name.trim()) target.name = short(b.name.trim());
  } else if (routeUrl === "/api/packs/install") {
    // The preview that was confirmed. What it installed, and from where, is in `installed` (see `packDetail`).
    if (typeof b.id === "string") target.preview = short(b.id);
  } else if (routeUrl === "/api/profile/import") {
    target.dryRun = String(b.dryRun === true);
    const profile = isObject(b.profile) && isObject(b.profile.profile) ? b.profile.profile : b.profile;
    if (isObject(profile)) commands.push(...auditCommands(profile.connectors));
  }
  return { target, commands };
}

const snapshot = (root: string): unknown => {
  try {
    return loadConfig({ root });
  } catch {
    return undefined;
  }
};

const auditNotes = new WeakMap<object, Record<string, string>>();
/**
 * Add to the audit entry of the request being answered: named facts only the
 * route knows (never a value of a setting, never a secret). No effect on a
 * request that is not audited.
 */
export function auditNote(req: object, facts: Record<string, string>): void {
  auditNotes.set(req, { ...(auditNotes.get(req) ?? {}), ...Object.fromEntries(Object.entries(facts).map(([k, v]) => [k, short(v)])) });
}

/** Log every settings mutation the server answers. Call before the routes are registered. */
export function registerAudit(app: FastifyInstance, d: { root: string }): void {
  const before = new WeakMap<object, unknown>();
  app.addHook("preHandler", async (req) => {
    if (isAudited(req.method, req.routeOptions.url)) before.set(req, snapshot(d.root));
  });
  app.addHook("onResponse", async (req, reply) => {
    if (!before.has(req)) return;
    const was = before.get(req);
    const now = snapshot(d.root);
    const params = (req.params ?? {}) as Record<string, unknown>;
    const routeUrl = req.routeOptions.url ?? "";
    const target = Object.fromEntries(Object.entries(params).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v).slice(0, 200)]));
    const named = bodyDetail(routeUrl, req.body, target, was, now);
    // What a route found out itself and wants on record (a pack install: the name and the source of what it installed).
    const noted = auditNotes.get(req) ?? {};
    appendAudit(d.root, {
      at: new Date().toISOString(),
      actor: auditActor(d.root),
      via: typeof req.headers.authorization === "string" ? "bearer" : "session",
      from: req.socket.remoteAddress,
      action: `${req.method} ${req.routeOptions.url}`,
      target: { ...named.target, ...noted, ...target },
      ...(named.commands.length ? { commands: named.commands } : {}),
      status: reply.statusCode,
      ok: reply.statusCode < 400,
      changed: was !== undefined && now !== undefined ? changedPaths(was, now) : [],
    });
  });
}
