/**
 * Config migration: version 4 → version 5.
 *
 * Up to version 4 the core itself brought an optional module that is now a
 * pack of its own (a repository outside this one, installed under `packs/`
 * like any other). Version 5 is the first shape in which the core knows
 * neither that module's switch nor its settings block.
 *
 * Nothing of the file is dropped or rewritten: the switch (`modules.<id>`)
 * and the block stay exactly as they are, so that installing the pack and
 * listing it in `packs` brings the module back with the settings it had. Until
 * then the loader reports the module as configured but not installed, and
 * ignores it — a file that has it switched on still loads.
 *
 * The migration does not name the module: it is given what is installed in
 * this checkout and reports every switch and every settings block of the file
 * that nothing installed owns — a block that has a switch in `modules`, or
 * that is the block of a module the core brought up to version 4
 * (`formerModuleBlock`: known by a digest of its key, not by its name). Any
 * other top-level key the schema does not know is not a module's: it is left
 * to the loader's "unknown key" warning.
 *
 * Pure, Node built-ins only, no imports from the rest of the engine.
 */
import { createHash } from "node:crypto";

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The settings blocks of the modules the core brought up to version 4 and no
 * longer does: the length of the top-level key and the start of its SHA-256.
 * Such a block is a module's settings even in a file that has no switch for
 * it (the module was off, its settings were kept).
 */
const FORMER_MODULE_BLOCKS: Array<{ len: number; sha: string }> = [{ len: 5, sha: "ff2e963ff6d0c33aae94a7f823b6e2bf" }];

/** Whether a top-level key is the settings block of a module that was part of the core up to version 4. */
export function formerModuleBlock(key: string): boolean {
  const candidates = FORMER_MODULE_BLOCKS.filter((b) => b.len === key.length);
  if (!candidates.length) return false;
  const sha = createHash("sha256").update(key).digest("hex");
  return candidates.some((b) => sha.startsWith(b.sha));
}

export interface V4MigrationOptions {
  /** The layer is the profile (the description of the install): what is left without an owner is noted. */
  profile?: boolean;
  /** The module ids left without an owner in this layer, as the loader finds them (engine/config.ts `uninstalledModules`). */
  orphans?: (layer: Record<string, any>) => string[];
  notes?: string[];
}

/** One version-4 file (profile or local layer) in the version-5 shape. Returns a new object. */
export function migrateV4Layer(v4: Record<string, any>, opts: V4MigrationOptions = {}): Record<string, any> {
  const out: Record<string, any> = JSON.parse(JSON.stringify(v4));
  if (out.version !== undefined) out.version = 5;
  if (!opts.profile || !opts.orphans) return out;
  for (const id of opts.orphans(out)) {
    const on = isObject(out.modules) && isObject(out.modules[id]) && out.modules[id].enabled === true;
    const what = [isObject(out.modules) && out.modules[id] !== undefined ? `its switch (modules.${id}${on ? ", on" : ""})` : "", isObject(out[id]) ? `its settings ("${id}")` : ""].filter(Boolean).join(" and ");
    opts.notes?.push(`the module '${id}' is not part of the core any more — it comes from a pack now. ${what.charAt(0).toUpperCase()}${what.slice(1)} ${what.includes(" and ") ? "are" : "is"} kept as ${what.includes(" and ") ? "they are" : "it is"}: install its pack and list it in "packs" to go on using it, or remove ${what.includes(" and ") ? "them" : "it"}`);
  }
  return out;
}
