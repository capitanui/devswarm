/**
 * Installing and removing packs — the HTTP side of engine/pack-install.ts
 * (Settings → Modules → Install pack).
 *
 *   GET    /api/packs                 → the packs under packs/, found by themselves: enabled?, shipped with the
 *                                       swarm or installed on this machine?, a git clone?, what each brings
 *   POST   /api/packs/preview         ← { source, name? }   fetch the source into a temporary directory and
 *                                       say what it is → { id, name, kind, contents, problems, notes }
 *   DELETE /api/packs/preview/:id     → forget a preview (its temporary copy is deleted)
 *   POST   /api/packs/install         ← { id }              install exactly what that preview looked at
 *                                       → { ok, name, path, typecheck, next, restartNeeded: true }
 *   DELETE /api/packs/:name[?force=1] → delete packs/<name>; 409 while the config lists the pack, unless forced
 *
 * A pack is code that runs inside this server with the person's credentials.
 * So a source is only ever what a request names — there is no catalogue, and
 * nothing is fetched or updated by itself — an install happens in two
 * requests (look, then confirm), and what is installed is the copy the
 * preview looked at, not a second fetch. Previewing runs nothing of the
 * pack: its declaration is read as text. Installing switches nothing on,
 * but from then on the pack's declaration file (pack.ts) is loaded by the
 * swarm's own processes — the next engine command and the next server start
 * — whether or not the pack is enabled.
 *
 * Like every /api route these need the server token and are refused from
 * another origin (index.ts); every mutation is written to the audit log with
 * the source (without credentials) and the pack's name (./audit.ts).
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";

import {
  CHECKOUT,
  describePack,
  discardStaged,
  installStaged,
  listInstalled,
  nextSteps,
  packEnabledInConfig,
  sweepStaleStaging,
  removePack,
  stagePack,
  typecheckPack,
  validPackName,
  type StagedPack,
} from "../../engine/pack-install.ts";
import { auditNote } from "./audit.ts";

export const TRUST_NOTICE = "A pack is code that runs inside the swarm with your credentials, from the moment it is installed (its declaration file is loaded even while the pack is switched off). Install it only from a source you trust; to read one first, clone it somewhere outside packs/.";
export const RESTART_NOTICE = "Restart the swarm to load it: pack code is loaded when the server starts. A built deployment also needs its client built again (npm start does both).";

/** How long a preview is kept for its confirmation. */
const PREVIEW_TTL_MS = 15 * 60_000;
/** Previews held at once: the oldest is dropped. */
const PREVIEW_MAX = 4;
const SOURCE_MAX = 2000;

export interface PackRouteDeps {
  /** The checkout packs are installed into (default: this one). */
  checkout?: string;
  /** The data directory: its config says which packs are enabled. */
  root: string;
  /** Compile an installed pack against the core (replaced in tests, where it would take most of the time). */
  typecheck?: typeof typecheckPack;
  log?: (msg: string) => void;
}

interface Held {
  staged: StagedPack;
  at: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function registerPackRoutes(app: FastifyInstance, d: PackRouteDeps): void {
  const checkout = d.checkout ?? CHECKOUT;
  const typecheck = d.typecheck ?? typecheckPack;
  const log = d.log ?? (() => undefined);
  const previews = new Map<string, Held>();
  let busy = false;

  const drop = (id: string): void => {
    const held = previews.get(id);
    if (!held) return;
    previews.delete(id);
    discardStaged(held.staged);
  };
  const sweep = (): void => {
    const now = Date.now();
    for (const [id, held] of previews) if (now - held.at > PREVIEW_TTL_MS) drop(id);
    while (previews.size > PREVIEW_MAX) drop(previews.keys().next().value as string);
  };
  // What an earlier server left when it was stopped with a preview open.
  sweepStaleStaging(4 * PREVIEW_TTL_MS);
  const timer = setInterval(sweep, 60_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    for (const id of [...previews.keys()]) drop(id);
  });

  const view = (id: string, s: StagedPack) => ({
    id,
    source: s.shownSource,
    kind: s.kind,
    name: s.name,
    contents: s.contents,
    problems: s.problems,
    notes: s.notes,
    canInstall: s.problems.length === 0,
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
    trust: TRUST_NOTICE,
  });

  app.get("/api/packs", async () => ({
    packs: listInstalled(checkout).map((p) => ({ ...p, enabled: packEnabledInConfig(p.name, d.root), contents: describePack(path.join(checkout, "packs", p.name)).contents })),
    trust: TRUST_NOTICE,
  }));

  app.post("/api/packs/preview", async (req, reply) => {
    const body = isObject(req.body) ? req.body : {};
    const source = typeof body.source === "string" ? body.source.trim() : "";
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
    if (!source) return reply.code(400).send({ error: "source: a git URL or a local folder" });
    if (source.length > SOURCE_MAX) return reply.code(400).send({ error: "source: too long" });
    if (busy) return reply.code(409).send({ error: "another pack is being fetched or installed — wait for it" });
    busy = true;
    try {
      sweep();
      // A folder is resolved from the data directory's point of view only when it is relative; a person types a full path.
      const staged = await stagePack(source, { checkout, name, cwd: d.root });
      const id = randomBytes(12).toString("hex");
      previews.set(id, { staged, at: Date.now() });
      auditNote(req, { preview: id, ...(staged.name ? { name: staged.name } : {}), kind: staged.kind });
      sweep();
      log(`pack preview: ${staged.shownSource} → ${staged.name || "(no name)"}${staged.problems.length ? ` — ${staged.problems.length} problem(s)` : ""}`);
      return view(id, staged);
    } finally {
      busy = false;
    }
  });

  app.delete<{ Params: { id: string } }>("/api/packs/preview/:id", async (req) => {
    drop(req.params.id);
    return { ok: true };
  });

  app.post("/api/packs/install", async (req, reply) => {
    const body = isObject(req.body) ? req.body : {};
    const id = typeof body.id === "string" ? body.id : "";
    sweep();
    const held = previews.get(id);
    // Only what a preview looked at is installed: a request cannot name a source here.
    if (!held) return reply.code(404).send({ error: "no such preview (it may have expired) — look at the source again, then confirm" });
    if (held.staged.problems.length) return reply.code(400).send({ error: "this source cannot be installed", problems: held.staged.problems });
    if (busy) return reply.code(409).send({ error: "another pack is being fetched or installed — wait for it" });
    busy = true;
    try {
      previews.delete(id);
      const { contents, shownSource, kind } = held.staged;
      auditNote(req, { name: held.staged.name, source: shownSource, kind });
      const done = installStaged(held.staged, checkout);
      if (!done.ok) return reply.code(400).send({ error: "the pack was not installed", problems: done.problems });
      const checked = await typecheck(done.name, checkout);
      log(`pack installed: ${done.path} (${kind === "git" ? "cloned" : "copied"} from ${shownSource})${checked.ok ? "" : ` — typecheck: ${checked.problems.length} problem(s)`}`);
      return {
        ok: true,
        name: done.name,
        path: done.path,
        source: shownSource,
        kind,
        contents,
        warnings: done.problems,
        typecheck: checked,
        enabled: false,
        next: nextSteps(done.name, contents),
        restartNeeded: true,
        restart: RESTART_NOTICE,
      };
    } finally {
      busy = false;
    }
  });

  app.delete<{ Params: { name: string }; Querystring: { force?: string } }>("/api/packs/:name", async (req, reply) => {
    const name = req.params.name;
    if (!validPackName(name)) return reply.code(400).send({ error: `'${name}' is not a pack name` });
    const force = req.query.force === "1" || req.query.force === "true";
    auditNote(req, { force: String(force) });
    const removed = removePack(name, { checkout, dataRoot: d.root, force });
    if (!removed.ok) {
      const listed = removed.wasEnabled && !force;
      return reply.code(listed ? 409 : /no pack named/.test(removed.problems[0] ?? "") ? 404 : 400).send({ error: removed.problems[0] ?? "the pack was not removed", problems: removed.problems, enabled: removed.wasEnabled });
    }
    log(`pack removed: packs/${removed.name}${removed.wasEnabled ? " (it was still listed in the config)" : ""}`);
    return { ok: true, name: removed.name, wasEnabled: removed.wasEnabled, warnings: removed.problems, restartNeeded: true, restart: "Restart the swarm: what the pack brought is loaded until then." };
  });
}
