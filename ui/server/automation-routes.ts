/**
 * Routes of the automation model (./automation.ts, engine/automation.ts).
 *
 *   GET    /api/automation                      everything the Workflow editor draws: catalog, rules in effect, hooks, state
 *   PUT    /api/automation/settings             the shared schedule, how long "Done automatically" keeps, failures before a pause
 *   POST   /api/automation/pause                { paused } — the global switch
 *   POST   /api/automation/validate             { id, rule } — problems, the rule in words, what it will do without a person
 *   PUT    /api/automation/rules/:id            save one rule ({ rule, confirmOutward }). The rule goes to the profile; that it may act outside
 *                                               the swarm is noted in the local file, as the fingerprint of the rule that was confirmed
 *                                               (`automation.consent`) — never in the profile, so it does not travel with it
 *   DELETE /api/automation/rules/:id            remove a rule of the config (a declared default is back in effect)
 *   POST   /api/automation/rules/:id/pause      pause one rule;  …/resume  resume it (also after it paused itself)
 *   GET    /api/automation/rules/:id/explain    why did / didn't it run (?item=KEY for one item of a decision)
 *   GET    /api/automation/log                  what automation did (?rule=&outcome=dry-run&limit=) — the dry-run report
 *   POST   /api/automation/records/:id/undo     take back an automatic decision
 *   POST   /api/automation/records/:id/settle   { how: "run" | "dismissed" } — an "ask first" item
 *   POST   /api/automation/hooks                create a webhook ({ id, auth, map }); answers its secret, once
 *   POST   /api/automation/hooks/:id/rotate     a new secret, once
 *   DELETE /api/automation/hooks/:id
 *   POST   /api/automation/slack                a message the Slack bot saw ({ user, channel, text, command })
 *   POST   /api/hooks/:id                       receive a webhook call — no server token: the hook's own secret
 *
 * A webhook's secret is generated here, stored like any secret (a file under
 * `.swarm/secrets/`, 0600; the config holds `${secret:NAME}`) and returned by
 * the create and rotate calls only. No other answer, log line or record
 * carries it.
 */
import { randomBytes } from "node:crypto";

import type { FastifyInstance } from "fastify";

import {
  EVENTS,
  HOOK_DELIVERY_HEADER,
  HOOK_ID_RE,
  HOOK_SIGNATURE_HEADER,
  HOOK_TIMESTAMP_HEADER,
  RULE_ID_RE,
  TRIGGER_KINDS,
  TRIGGER_KIND_TEXT,
  guardWords,
  isAutomatic,
  isTimeZone,
  outwardStatement,
  policyWords,
  ruleConsent,
  ruleProblems,
  slackScopeNeeded,
  triggerBadge,
  triggerWords,
  durationMs,
  DAYS,
  type AutomationConfig,
  type Catalog,
  type EffectiveRule,
  type Rule,
} from "../../engine/automation.ts";
import { ConfigError, loadConfig, mergeConfigLayers, saveConfig, saveConfigLayers, validateConfig, type SwarmConfig } from "../../engine/config.ts";
import { deleteSecret, setSecret } from "./connectors.ts";
import type { AutomationRuntime } from "./automation.ts";

export interface AutomationRouteDeps {
  root: string;
  runtime: AutomationRuntime;
  catalog(): Catalog;
  stageIds(): string[];
  /** The address webhooks are received at, as this server knows itself. */
  baseUrl(): string;
  log(msg: string): void;
  slackScopes?(): string[] | undefined;
  /** Titles of the modules, for grouping. */
  moduleTitle?(id: string): string;
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const hookSecretName = (id: string): string => `HOOK_${id.toUpperCase().replace(/-/g, "_")}`;

export { outwardStatement };

/** One rule as the client draws it: the rule, in words, with what the runtime remembers. */
function ruleView(r: EffectiveRule, cfg: AutomationConfig, d: AutomationRouteDeps) {
  const catalog = d.catalog();
  const point = catalog.decisions.find((p) => p.id === r.target);
  const title = (id: string) => catalog.startables.find((s) => s.id === id)?.title ?? id;
  const st = d.runtime.viewState(r.id);
  const statement = outwardStatement(r, catalog);
  const scope = r.trigger?.kind === "slack" ? slackScopeNeeded(r.trigger, d.slackScopes?.()) : undefined;
  return {
    ...r,
    badge: r.does === "decide" ? (r.enabled ? (r.dryRun ? "dry run" : "policy") : "person") : r.enabled || r.trigger?.kind === "manual" || r.trigger?.kind === "stage" ? triggerBadge(r.trigger) : "off",
    words: r.does === "decide" ? (point ? policyWords(point, r) : "") : r.enabled || !isAutomatic(r.trigger) ? triggerWords(r.trigger, cfg.schedule, title) : `Switched off (${triggerWords(r.trigger, cfg.schedule, title).toLowerCase()})`,
    guardWords: guardWords(r.guards),
    ...(statement ? { outwardStatement: statement } : {}),
    ...(scope ? { warning: scope } : {}),
    state: { failures: st.failures, pausedAt: st.pausedAt, pauseReason: st.pauseReason, lastFiredAt: st.lastFiredAt, lastSkip: st.lastSkip },
  };
}

export function automationView(d: AutomationRouteDeps): Record<string, unknown> {
  const cfg = d.runtime.config();
  if (!cfg) return { ok: false, error: "the config cannot be read" };
  const catalog = d.catalog();
  const base = d.baseUrl();
  return {
    ok: true,
    paused: cfg.paused,
    schedule: cfg.schedule,
    keepDone: cfg.keepDone,
    failuresToPause: cfg.failuresToPause,
    kinds: TRIGGER_KINDS.map((k) => ({ id: k, text: TRIGGER_KIND_TEXT[k] })),
    events: Object.entries(EVENTS).map(([id, text]) => ({ id, text })),
    days: DAYS,
    startables: catalog.startables.map((s) => ({ ...s, ...(s.module ? { moduleTitle: d.moduleTitle?.(s.module) ?? s.module } : {}), startable: d.runtime.hasStarter(s.id) })),
    decisions: catalog.decisions.map((p) => ({ ...p, ...(p.module ? { moduleTitle: d.moduleTitle?.(p.module) ?? p.module } : {}) })),
    rules: d.runtime.rules().map((r) => ruleView(r, cfg, d)),
    // A hook is listed with where to call it and how it authenticates: never with its secret.
    hooks: Object.entries(cfg.hooks).map(([id, h]) => ({ id, auth: h.auth, map: h.map ?? {}, url: `${base}/api/hooks/${id}`, usedBy: d.runtime.rules().filter((r) => r.trigger?.kind === "webhook" && r.trigger.hook === id).map((r) => r.id) })),
    hookHeaders: { signature: HOOK_SIGNATURE_HEADER, timestamp: HOOK_TIMESTAMP_HEADER, delivery: HOOK_DELIVERY_HEADER },
    slack: { scopes: d.slackScopes?.() ?? null },
  };
}

/** Check one rule as it would be saved. */
export function validateRule(id: unknown, rule: unknown, d: AutomationRouteDeps): { ok: boolean; problems: string[]; words?: string; outwardStatement?: string; needsConfirm?: boolean } {
  if (typeof id !== "string" || !RULE_ID_RE.test(id)) return { ok: false, problems: ["the rule's id must be a lowercase letter, then letters, digits and . _ : -"] };
  if (!isObject(rule)) return { ok: false, problems: ["send the rule as an object"] };
  const cfg = d.runtime.config();
  if (!cfg) return { ok: false, problems: ["the config cannot be read"] };
  const catalog = d.catalog();
  const candidate = { enabled: rule.enabled !== false, ...rule } as Rule;
  // Outward consent is checked apart, so the answer can say "confirm this" rather than "invalid".
  const problems = ruleProblems(id, { ...candidate, outward: true }, catalog, cfg, d.stageIds());
  // The whole config with this rule in it must still be valid (types, durations, patterns).
  try {
    const merged = { ...loadConfig({ root: d.root }) } as SwarmConfig;
    const next = { ...merged, automation: { ...merged.automation, rules: { ...merged.automation.rules, [id]: candidate } } };
    for (const p of validateConfig(next).problems) if (p.startsWith(`automation.rules.${id}`)) problems.push(p.slice(`automation.rules.${id}.`.length));
  } catch (err: any) {
    problems.push(String(err?.message ?? err));
  }
  const statement = outwardStatement(candidate, catalog);
  const point = catalog.decisions.find((p) => p.id === candidate.target);
  const title = (x: string) => catalog.startables.find((s) => s.id === x)?.title ?? x;
  return {
    ok: problems.length === 0,
    problems,
    words: point ? policyWords(point, candidate) : triggerWords(candidate.trigger, cfg.schedule, title),
    ...(statement ? { outwardStatement: statement, needsConfirm: candidate.enabled && !candidate.dryRun } : {}),
  };
}

const configFailure = (err: unknown): { status: number; body: Record<string, unknown> } =>
  err instanceof ConfigError ? { status: 400, body: { ok: false, error: err.problems.join("; "), problems: err.problems } } : { status: 500, body: { ok: false, error: String((err as any)?.message ?? err) } };

export function registerAutomationRoutes(app: FastifyInstance, d: AutomationRouteDeps): void {
  const rt = d.runtime;

  app.get("/api/automation", async () => automationView(d));

  app.put("/api/automation/settings", async (req, reply) => {
    const b = isObject(req.body) ? req.body : {};
    const problems: string[] = [];
    if (b.schedule !== undefined) {
      if (!isObject(b.schedule)) problems.push("schedule: send { every, days, timezone }");
      else {
        if (!(durationMs(b.schedule.every) > 0)) problems.push('schedule.every must be an interval such as "1h"');
        if (!Array.isArray(b.schedule.days) || !b.schedule.days.length || b.schedule.days.some((x: unknown) => !(DAYS as readonly unknown[]).includes(x))) problems.push("schedule.days must list at least one day (mon … sun)");
        if (b.schedule.timezone !== undefined && b.schedule.timezone !== "" && !isTimeZone(b.schedule.timezone)) problems.push(`schedule.timezone: '${b.schedule.timezone}' is not a time zone (e.g. "Europe/Oslo")`);
      }
    }
    if (b.keepDone !== undefined && !(durationMs(b.keepDone) > 0)) problems.push('keepDone must be a span of time such as "24h"');
    if (b.failuresToPause !== undefined && !(Number.isInteger(b.failuresToPause) && b.failuresToPause >= 1)) problems.push("failuresToPause must be a whole number of at least 1");
    if (problems.length) return reply.code(400).send({ ok: false, error: problems.join("; "), problems });
    try {
      saveConfig(
        (layer) => {
          const a = ((layer as any).automation ??= {});
          if (b.schedule !== undefined) a.schedule = { every: b.schedule.every, days: b.schedule.days, ...(b.schedule.timezone ? { timezone: b.schedule.timezone } : {}) };
          if (b.keepDone !== undefined) a.keepDone = b.keepDone;
          if (b.failuresToPause !== undefined) a.failuresToPause = b.failuresToPause;
        },
        { root: d.root },
      );
    } catch (err) {
      const f = configFailure(err);
      return reply.code(f.status).send(f.body);
    }
    return automationView(d);
  });

  app.post("/api/automation/pause", async (req, reply) => {
    const paused = isObject(req.body) ? req.body.paused : undefined;
    if (typeof paused !== "boolean") return reply.code(400).send({ ok: false, error: "send { paused: true | false }" });
    try {
      saveConfig((layer) => void (((layer as any).automation ??= {}).paused = paused), { root: d.root });
    } catch (err) {
      const f = configFailure(err);
      return reply.code(f.status).send(f.body);
    }
    d.log(`automation ${paused ? "paused" : "resumed"}`);
    return { ok: true, paused };
  });

  app.post("/api/automation/validate", async (req) => {
    const b = isObject(req.body) ? req.body : {};
    return validateRule(b.id, b.rule, d);
  });

  app.put("/api/automation/rules/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = isObject(req.body) ? req.body : {};
    const check = validateRule(id, b.rule, d);
    if (!check.ok) return reply.code(400).send({ ok: false, error: check.problems.join("; "), problems: check.problems });
    // An action outside the swarm without a person is never switched on by a save that does not say so.
    if (check.needsConfirm && b.confirmOutward !== true) return reply.code(409).send({ ok: false, needsConfirm: true, outwardStatement: check.outwardStatement, error: `confirm first: ${check.outwardStatement}` });
    const rule = b.rule as Rule;
    const stored: Record<string, unknown> = {
      enabled: rule.enabled !== false,
      target: rule.target,
      ...(rule.trigger ? { trigger: rule.trigger } : {}),
      ...(rule.policy ? { policy: rule.policy } : {}),
      ...(rule.guards && Object.keys(rule.guards).length ? { guards: rule.guards } : {}),
      ...(rule.dryRun ? { dryRun: true } : {}),
      ...(rule.ask ? { ask: true } : {}),
    };
    const confirmed = !!check.outwardStatement && !!check.needsConfirm;
    try {
      saveConfigLayers(
        (profile, local) => {
          // The rule is written whole: nothing of an earlier version of it is left behind in the file.
          (((profile as any).automation ??= {}).rules ??= {})[id] = stored;
          // What the person just confirmed — this rule, as it takes effect with the defaults and this machine's own file — is noted on this machine only.
          const consent = (local as any).automation?.consent;
          if (isObject(consent)) delete consent[id];
          if (confirmed) {
            const inEffect = mergeConfigLayers(profile as Record<string, any>, local as Record<string, any>).automation.rules[id];
            (((local as any).automation ??= {}).consent ??= {})[id] = ruleConsent(id, inEffect);
          }
        },
        { root: d.root },
      );
    } catch (err) {
      const f = configFailure(err);
      return reply.code(f.status).send(f.body);
    }
    rt.invalidate();
    rt.start();
    const cfg = rt.config();
    const saved = rt.rule(id);
    return { ok: true, rule: saved && cfg ? ruleView(saved, cfg, d) : null };
  });

  app.delete("/api/automation/rules/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      for (const layer of ["local", "profile"] as const) {
        saveConfig(
          (l) => {
            const rules = (l as any).automation?.rules;
            if (isObject(rules) && Object.prototype.hasOwnProperty.call(rules, id)) delete rules[id];
            const consent = (l as any).automation?.consent;
            if (isObject(consent) && Object.prototype.hasOwnProperty.call(consent, id)) delete consent[id];
          },
          { root: d.root, layer },
        );
      }
    } catch (err) {
      const f = configFailure(err);
      return reply.code(f.status).send(f.body);
    }
    rt.invalidate();
    rt.start();
    return { ok: true, inEffect: rt.rule(id) ? "the declared default" : "removed" };
  });

  app.post("/api/automation/rules/:id/pause", async (req, reply) => {
    const { id } = req.params as { id: string };
    return rt.pauseRule(id) ? { ok: true } : reply.code(404).send({ ok: false, error: `there is no rule '${id}'` });
  });

  app.post("/api/automation/rules/:id/resume", async (req, reply) => {
    const { id } = req.params as { id: string };
    return rt.resumeRule(id) ? { ok: true } : reply.code(404).send({ ok: false, error: `there is no rule '${id}'` });
  });

  app.get("/api/automation/rules/:id/explain", async (req, reply) => {
    const { id } = req.params as { id: string };
    const item = (req.query as { item?: string }).item;
    const ex = await rt.explain(id, item);
    return ex ? { ok: true, ...ex } : reply.code(404).send({ ok: false, error: `there is no rule '${id}'` });
  });

  app.get("/api/automation/log", async (req) => {
    const q = req.query as { rule?: string; outcome?: string; limit?: string };
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
    return { ok: true, records: rt.records({ ...(q.rule ? { rule: q.rule } : {}), ...(q.outcome ? { outcome: q.outcome } : {}), limit }).reverse() };
  });

  app.post("/api/automation/records/:id/undo", async (req, reply) => {
    const res = await rt.undo((req.params as { id: string }).id);
    return res.ok ? res : reply.code(409).send(res);
  });

  app.post("/api/automation/records/:id/settle", async (req, reply) => {
    const how = isObject(req.body) ? req.body.how : undefined;
    if (how !== "run" && how !== "dismissed") return reply.code(400).send({ ok: false, error: 'send { how: "run" | "dismissed" }' });
    const res = await rt.settle((req.params as { id: string }).id, how);
    return res.ok ? res : reply.code(409).send(res);
  });

  // --- hooks ----------------------------------------------------------------

  const newSecret = (id: string): { ok: true; secret: string } | { ok: false; status: number; error: string } => {
    const secret = randomBytes(32).toString("base64url");
    const res = setSecret({ root: d.root }, hookSecretName(id), { value: secret });
    return res.status === 200 ? { ok: true, secret } : { ok: false, status: res.status, error: String(res.body.error ?? "the secret could not be stored") };
  };

  app.post("/api/automation/hooks", async (req, reply) => {
    const b = isObject(req.body) ? req.body : {};
    const id = b.id;
    if (typeof id !== "string" || !HOOK_ID_RE.test(id)) return reply.code(400).send({ ok: false, error: 'a webhook id is lowercase letters, digits and "-", starting with a letter' });
    if (b.auth !== "hmac" && b.auth !== "bearer") return reply.code(400).send({ ok: false, error: 'auth must be "hmac" or "bearer"' });
    const cfg = loadConfig({ root: d.root });
    if (Object.prototype.hasOwnProperty.call(cfg.automation.hooks, id)) return reply.code(409).send({ ok: false, error: `there is already a webhook '${id}' — rotate its secret, or delete it first` });
    const map: Record<string, string> = {};
    for (const k of ["key", "repo", "pr"]) if (isObject(b.map) && typeof b.map[k] === "string" && b.map[k].trim()) map[k] = b.map[k].trim();
    const made = newSecret(id);
    if (!made.ok) return reply.code(made.status).send({ ok: false, error: made.error });
    try {
      saveConfig((layer) => void ((((layer as any).automation ??= {}).hooks ??= {})[id] = { secret: `\${secret:${hookSecretName(id)}}`, auth: b.auth, ...(Object.keys(map).length ? { map } : {}) }), { root: d.root });
    } catch (err) {
      deleteSecret({ root: d.root }, hookSecretName(id));
      const f = configFailure(err);
      return reply.code(f.status).send(f.body);
    }
    rt.invalidate();
    d.log(`webhook '${id}' created`);
    // The one answer that carries the secret.
    return { ok: true, id, url: `${d.baseUrl()}/api/hooks/${id}`, auth: b.auth, secret: made.secret, shownOnce: true };
  });

  app.post("/api/automation/hooks/:id/rotate", async (req, reply) => {
    const { id } = req.params as { id: string };
    const cfg = loadConfig({ root: d.root });
    if (!Object.prototype.hasOwnProperty.call(cfg.automation.hooks, id)) return reply.code(404).send({ ok: false, error: `there is no webhook '${id}'` });
    const made = newSecret(id);
    if (!made.ok) return reply.code(made.status).send({ ok: false, error: made.error });
    d.log(`webhook '${id}': secret rotated`);
    return { ok: true, id, secret: made.secret, shownOnce: true };
  });

  app.delete("/api/automation/hooks/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const cfg = loadConfig({ root: d.root });
    if (!Object.prototype.hasOwnProperty.call(cfg.automation.hooks, id)) return reply.code(404).send({ ok: false, error: `there is no webhook '${id}'` });
    const users = rt.rules().filter((r) => r.source === "config" && r.trigger?.kind === "webhook" && r.trigger.hook === id).map((r) => r.id);
    if (users.length) return reply.code(409).send({ ok: false, error: `the webhook is the trigger of ${users.join(", ")} — change or remove ${users.length === 1 ? "that rule" : "those rules"} first` });
    try {
      for (const layer of ["local", "profile"] as const) {
        saveConfig(
          (l) => {
            const hooks = (l as any).automation?.hooks;
            if (isObject(hooks) && Object.prototype.hasOwnProperty.call(hooks, id)) delete hooks[id];
          },
          { root: d.root, layer },
        );
      }
    } catch (err) {
      const f = configFailure(err);
      return reply.code(f.status).send(f.body);
    }
    deleteSecret({ root: d.root }, hookSecretName(id));
    rt.invalidate();
    d.log(`webhook '${id}' deleted`);
    return { ok: true };
  });

  app.post("/api/automation/slack", async (req, reply) => {
    const b = isObject(req.body) ? req.body : {};
    if (typeof b.user !== "string" || typeof b.text !== "string") return reply.code(400).send({ ok: false, error: "send { user, channel, text }" });
    const results = await rt.slackMessage({ user: b.user, channel: typeof b.channel === "string" ? b.channel : "dm", text: b.text.slice(0, 2000), ...(b.command === true ? { command: true } : {}) });
    return { ok: true, results };
  });

  // Receiving a call. The body is kept as it was sent: the signature is over those bytes.
  void app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));
    scope.post("/api/hooks/:id", async (req, reply) => {
      const { id } = req.params as { id: string };
      const res = await rt.receiveHook(id, req.headers, typeof req.body === "string" ? req.body : "");
      return reply.code(res.status).send(res.body);
    });
  });
}

/** The route a webhook is received at: the one mutation that is answered without the server token (it has its own secret). */
export const HOOK_ROUTE = "/api/hooks/:id";
