/**
 * The greeting module's CLI. The agent changes state only through it.
 *
 * Usage (cwd = the checkout):  npx tsx packs/hello-world/engine/greeting-cli.ts <cmd>
 *
 *   show                      the greeting, who it greets, and the saved note (JSON)
 *   note "<text>" [--by <id>]  save the agent's line
 */
import { composeGreeting } from "./greeting.js";
import { readNote, readSettings, saveNote } from "./greeting-store.js";

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

async function main(argv: string[]): Promise<void> {
  const [cmd, ...args] = argv;
  if (cmd === "show") {
    const settings = readSettings();
    console.log(JSON.stringify({ greeting: composeGreeting(settings), name: settings.name, note: await readNote() }, null, 2));
  } else if (cmd === "note") {
    const by = args.indexOf("--by");
    const author = by >= 0 ? args[by + 1] : "someone";
    const text = args.filter((_a, i) => by < 0 || (i !== by && i !== by + 1)).join(" ");
    if (!text.trim()) fail('usage: note "<text>" [--by <id>]');
    console.log(JSON.stringify(await saveNote(text, author || "someone"), null, 2));
  } else fail("usage: greeting-cli.ts show | note \"<text>\" [--by <id>]");
}

main(process.argv.slice(2)).catch((err) => fail(err?.message ?? String(err)));
