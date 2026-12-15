/**
 * Start the swarm automatically at login, on whatever the machine uses for that.
 *
 *   npm run autostart -- install     install and start now; started at every login, restarted if it dies
 *   npm run autostart -- uninstall   stop and remove
 *   npm run autostart -- restart     restart the running instance
 *   npm run autostart -- status      is it installed / running?
 *   npm run autostart -- logs        where the log is (and, where the OS has a tool for it, follow it)
 *   npm run autostart -- print       show what `install` would write, and change nothing
 *
 *   macOS    a LaunchAgent in ~/Library/LaunchAgents (launchctl)
 *   Linux    a systemd user unit in ~/.config/systemd/user (systemctl --user)
 *   Windows  no installer: the manual step is printed (Task Scheduler, or WSL with the systemd unit)
 *
 * The service runs scripts/start.sh with the PATH captured at install time,
 * so node and the harness CLI resolve the way they do in your shell — re-run
 * `install` after switching Node versions. SWARM_DATA_DIR, PORT, HOST and
 * SWARM_CLIENT_PORT are carried over when they are set at install time.
 *
 * The unit and plist texts come from pure functions (tests/settings.test.ts);
 * the OS tools are started directly, without a shell.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface AutostartOptions {
  /** The checkout (scripts/start.sh lives under it). */
  appDir: string;
  /** Service name: reverse-DNS on macOS, the unit's base name on Linux. */
  label: string;
  /** PATH the service runs with. */
  pathEnv: string;
  /** Further environment for the service (SWARM_DATA_DIR, PORT, …). */
  env: Record<string, string>;
  home: string;
}

export interface AutostartPlan {
  kind: "launchd" | "systemd" | "manual";
  /** The file `install` writes (undefined for `manual`). */
  file?: string;
  content?: string;
  logFile?: string;
  /** Commands per action, each an argv started without a shell. */
  commands: Record<"install" | "uninstall" | "restart" | "status" | "logs", string[][]>;
  /** What to do by hand, when there is no installer for this OS. */
  manual?: string;
}

/** Variables carried from the installing shell into the service. */
export const CARRIED_ENV = ["SWARM_DATA_DIR", "PORT", "HOST", "SWARM_CLIENT_PORT", "SWARM_CLIENT_URL", "SWARM_ALLOWED_HOSTS"] as const;

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The LaunchAgent property list. */
export function launchdPlist(o: AutostartOptions, logFile: string): string {
  const env = { PATH: o.pathEnv, ...o.env };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${xml(o.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    "    <string>/bin/bash</string>",
    `    <string>${xml(path.join(o.appDir, "scripts", "start.sh"))}</string>`,
    "  </array>",
    `  <key>WorkingDirectory</key><string>${xml(o.appDir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`),
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>ThrottleInterval</key><integer>30</integer>",
    `  <key>StandardOutPath</key><string>${xml(logFile)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** A value for a systemd `Environment=` line: quoted, with `"`, `\` and `%` escaped. */
const unitValue = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/** The systemd user unit. */
export function systemdUnit(o: AutostartOptions): string {
  const env = { PATH: o.pathEnv, ...o.env };
  return [
    "[Unit]",
    "Description=Development agent swarm (UI server, client and module processes)",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${o.appDir}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${unitValue(`${k}=${v}`)}`),
    `ExecStart=/usr/bin/env bash ${unitValue(path.join(o.appDir, "scripts", "start.sh"))}`,
    "Restart=on-failure",
    "RestartSec=30",
    // Agent runs are detached on purpose: stopping the service leaves them to finish (the next start adopts them).
    "KillMode=process",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** What autostart means on `platform`: the file, its content and the commands of each action. */
export function autostartPlan(platform: NodeJS.Platform, o: AutostartOptions, uid = 0): AutostartPlan {
  if (platform === "darwin") {
    const file = path.join(o.home, "Library", "LaunchAgents", `${o.label}.plist`);
    const logFile = path.join(o.home, "Library", "Logs", "Swarm", "swarm.log");
    const domain = `gui/${uid}`;
    return {
      kind: "launchd",
      file,
      content: launchdPlist(o, logFile),
      logFile,
      commands: {
        install: [["launchctl", "bootout", `${domain}/${o.label}`], ["launchctl", "bootstrap", domain, file]],
        uninstall: [["launchctl", "bootout", `${domain}/${o.label}`]],
        restart: [["launchctl", "kickstart", "-k", `${domain}/${o.label}`]],
        status: [["launchctl", "print", `${domain}/${o.label}`]],
        logs: [["tail", "-f", logFile]],
      },
    };
  }
  if (platform === "linux") {
    const unit = `${o.label}.service`;
    const file = path.join(o.home, ".config", "systemd", "user", unit);
    return {
      kind: "systemd",
      file,
      content: systemdUnit(o),
      commands: {
        install: [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", unit]],
        uninstall: [["systemctl", "--user", "disable", "--now", unit], ["systemctl", "--user", "daemon-reload"]],
        restart: [["systemctl", "--user", "restart", unit]],
        status: [["systemctl", "--user", "status", "--no-pager", unit]],
        logs: [["journalctl", "--user", "-u", unit, "-f"]],
      },
    };
  }
  return {
    kind: "manual",
    commands: { install: [], uninstall: [], restart: [], status: [], logs: [] },
    manual: [
      `There is no autostart installer for ${platform}. Set it up by hand:`,
      "",
      "  Windows, natively: scripts/start.sh needs a POSIX shell, so run the two processes yourself at logon.",
      "    Task Scheduler → Create Task → Trigger: At log on → Action: Start a program",
      `      Program:   cmd.exe`,
      `      Arguments: /c "cd /d ${o.appDir} && npm run ui:server"`,
      `    and a second task with:  /c "cd /d ${o.appDir} && npm run ui:client"`,
      "",
      "  Windows with WSL: run the swarm inside WSL and use the Linux path there —",
      "    npm run autostart -- install     (a systemd user unit; needs systemd enabled in /etc/wsl.conf)",
      "",
      "  Any other system: start `npm start` in the checkout from your session manager at login.",
    ].join("\n"),
  };
}

function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): AutostartOptions {
  const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const carried: Record<string, string> = {};
  for (const k of CARRIED_ENV) if (env[k]?.trim()) carried[k] = k === "SWARM_DATA_DIR" ? path.resolve(env[k]!.replace(/^~(?=\/|$)/, os.homedir())) : env[k]!;
  const fallback = process.platform === "darwin" ? "com.swarm.start" : "swarm";
  return { appDir, label: env.SWARM_AUTOSTART_LABEL?.trim() || fallback, pathEnv: env.PATH ?? "", env: carried, home: os.homedir() };
}

/** Run an OS command, without a shell. `tolerate` = a failure is expected in some states (nothing loaded yet). */
function run(argv: string[], tolerate = false): boolean {
  const r = spawnSync(argv[0], argv.slice(1), { stdio: tolerate ? "ignore" : "inherit" });
  if (r.error && !tolerate) process.stderr.write(`✗ ${argv[0]}: ${r.error.message}\n`);
  return r.status === 0;
}

function main(): void {
  const action = process.argv[2] ?? "";
  const o = optionsFromEnv();
  const plan = autostartPlan(process.platform, o, typeof process.getuid === "function" ? process.getuid() : 0);
  if (!["install", "uninstall", "restart", "status", "logs", "print"].includes(action)) {
    process.stdout.write("usage: npm run autostart -- install | uninstall | restart | status | logs | print\n");
    process.exit(2);
  }
  if (plan.kind === "manual") {
    process.stdout.write(`${plan.manual}\n`);
    process.exit(action === "print" ? 0 : 1);
  }
  const file = plan.file!;
  switch (action) {
    case "print":
      process.stdout.write(`# ${file}\n${plan.content}`);
      for (const c of plan.commands.install) process.stdout.write(`# then: ${c.join(" ")}\n`);
      return;
    case "install": {
      try {
        execFileSync("node", ["--version"], { stdio: "ignore" });
      } catch {
        process.stderr.write("✗ node is not on PATH\n");
        process.exit(1);
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (plan.logFile) fs.mkdirSync(path.dirname(plan.logFile), { recursive: true });
      fs.writeFileSync(file, plan.content!);
      // The first command of each list clears an earlier install; it fails when there is none.
      plan.commands.install.forEach((c, i) => run(c, plan.kind === "launchd" && i === 0));
      process.stdout.write(`✓ Installed ${file}\n  The swarm starts now and at every login.${plan.logFile ? ` Log: ${plan.logFile}` : " Log: npm run autostart -- logs"}\n`);
      if (plan.kind === "systemd") process.stdout.write("  To keep it running while you are logged out: loginctl enable-linger\n");
      return;
    }
    case "uninstall":
      plan.commands.uninstall.forEach((c) => run(c, true));
      fs.rmSync(file, { force: true });
      process.stdout.write(`✓ Removed ${o.label}${plan.logFile ? ` (log kept at ${plan.logFile})` : ""}\n`);
      return;
    case "restart":
      process.exit(plan.commands.restart.every((c) => run(c)) ? 0 : 1);
      return;
    case "status":
      if (!fs.existsSync(file)) {
        process.stdout.write("not installed\n");
        return;
      }
      plan.commands.status.forEach((c) => run(c));
      return;
    case "logs":
      plan.commands.logs.forEach((c) => run(c));
      return;
  }
}

// Run only as a script; the functions above are imported by the tests.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
