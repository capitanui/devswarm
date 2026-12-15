/**
 * The greeting module's state: one file in the data directory,
 * `.swarm/greeting/note.json`, written by the agent through the CLI and read
 * by the server. Settings come from the swarm config (`greeting` block).
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { configBlock, loadConfig } from "../../../engine/config.js";
import { SWARM_DIR, nowIso } from "../../../engine/state.js";

import { cleanNote, greetingSettings, type GreetingConfig } from "./greeting.js";

export interface GreeterNote {
  text: string;
  by: string;
  at: string;
}

const FILE = path.join(SWARM_DIR, "greeting", "note.json");

/** The module's settings as the config has them now. */
export function readSettings(): GreetingConfig {
  return greetingSettings(configBlock<GreetingConfig>(loadConfig(), "greeting"));
}

export async function readNote(): Promise<GreeterNote | null> {
  try {
    return JSON.parse(await fs.readFile(FILE, "utf8")) as GreeterNote;
  } catch {
    return null;
  }
}

export async function saveNote(text: string, by: string): Promise<GreeterNote> {
  const note: GreeterNote = { text: cleanNote(text), by, at: nowIso() };
  if (!note.text) throw new Error("the note is empty");
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  // Written beside the file, then renamed: a reader never sees half a note.
  const tmp = `${FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(note, null, 2));
  await fs.rename(tmp, FILE);
  return note;
}
