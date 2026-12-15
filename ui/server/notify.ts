/**
 * Desktop notifications, where the machine has a way to show one.
 *
 *   macOS    terminal-notifier when installed (a click opens the link), else osascript
 *   Linux    notify-send when installed (libnotify)
 *   other    nothing — the control panel's own alerts (toasts and browser
 *            notifications) and the Slack module still report the event
 *
 * Best effort everywhere: a missing tool or a failed call is reported through
 * `log` once per reason and never thrown. Commands are started directly, with
 * an argument list — no shell.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface DesktopNote {
  /** The product name. */
  app: string;
  title: string;
  body: string;
  /** Opened when the notification is clicked, where the tool supports it. */
  url?: string;
  /** Notifications with the same group replace each other. */
  group?: string;
}

export interface NotifyCommand {
  command: string;
  args: string[];
}

/** Escape for an AppleScript string literal. */
function appleScriptLiteral(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function onPath(command: string, env: NodeJS.ProcessEnv): boolean {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK);
      return true;
    } catch {
      /* not here */
    }
  }
  return false;
}

/**
 * The command that shows `note` on `platform`, or null when this machine has
 * no supported way to show one. `has` says whether an executable is on PATH.
 */
export function notifyCommand(note: DesktopNote, platform: NodeJS.Platform, has: (command: string) => boolean): NotifyCommand | null {
  if (platform === "darwin") {
    if (has("terminal-notifier")) {
      return {
        command: "terminal-notifier",
        args: ["-title", note.app, "-subtitle", note.title, "-message", note.body, ...(note.url ? ["-open", note.url] : []), "-sound", "Glass", ...(note.group ? ["-group", note.group] : [])],
      };
    }
    if (!has("osascript")) return null;
    return { command: "osascript", args: ["-e", `display notification ${appleScriptLiteral(note.body)} with title ${appleScriptLiteral(note.app)} subtitle ${appleScriptLiteral(note.title)} sound name "Glass"`] };
  }
  if (platform === "linux") {
    if (!has("notify-send")) return null;
    // A leading "-" in the text must not be read as an option.
    return { command: "notify-send", args: ["--app-name", note.app, "--", note.title, note.url ? `${note.body}\n${note.url}` : note.body] };
  }
  return null;
}

const reported = new Set<string>();

/** Show a desktop notification if this machine can. Returns whether a command was started. */
export function desktopNotify(note: DesktopNote, log: (msg: string) => void = () => {}, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const once = (msg: string) => {
    if (reported.has(msg)) return;
    reported.add(msg);
    log(msg);
  };
  const cmd = notifyCommand(note, platform, (c) => onPath(c, env));
  if (!cmd) {
    once(`desktop notifications are not available on this machine (${platform}${platform === "linux" ? ": install notify-send" : ""}) — alerts stay in the control panel`);
    return false;
  }
  try {
    execFile(cmd.command, cmd.args, { env, timeout: 10_000 }, (err) => err && once(`desktop notification failed: ${err.message.split("\n")[0]}`));
    return true;
  } catch (err) {
    once(`desktop notification failed: ${(err as Error).message}`);
    return false;
  }
}
