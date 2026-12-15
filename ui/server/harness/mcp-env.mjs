#!/usr/bin/env node
/**
 * Starts a stdio MCP server with its environment set from other variables.
 *
 *   node mcp-env.mjs NAME=CARRIER [NAME=CARRIER …] -- command [args …]
 *
 * For each pair the server gets NAME with the value of the variable CARRIER,
 * and CARRIER itself is not passed on. Used by the Codex adapter (./codex.ts):
 * a connector's environment values — credentials — travel to the CLI in
 * variables with names of their own instead of on its command line, and
 * become the names the server expects only here. Values are never printed.
 */
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
if (split < 0 || split === argv.length - 1) {
  console.error("mcp-env: usage: mcp-env.mjs NAME=CARRIER … -- command [args …]");
  process.exit(2);
}
const env = { ...process.env };
const carriers = [];
for (const pair of argv.slice(0, split)) {
  const at = pair.lastIndexOf("=");
  const name = pair.slice(0, at);
  const carrier = pair.slice(at + 1);
  if (at < 1 || !carrier) {
    console.error(`mcp-env: not a NAME=CARRIER pair: ${pair}`);
    process.exit(2);
  }
  if (process.env[carrier] === undefined) {
    console.error(`mcp-env: the variable ${carrier} (for ${name}) is not set`);
    process.exit(2);
  }
  env[name] = process.env[carrier];
  carriers.push(carrier);
}
for (const c of carriers) delete env[c];

const [command, ...args] = argv.slice(split + 1);
const child = spawn(command, args, { env, stdio: "inherit" });
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => child.kill(sig));
child.on("error", (err) => {
  console.error(`mcp-env: could not start ${command}: ${err.message}`);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
