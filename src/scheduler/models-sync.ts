import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export type SchedulerBackend = "systemd" | "launchd" | "crontab";

export interface SchedulerCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface SchedulerDeps {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  uid?: number;
  binaryPath?: string;
  exists: (path: string) => boolean;
  read: (path: string) => string | undefined;
  write: (path: string, content: string, mode?: number) => void;
  remove: (path: string) => void;
  mkdir: (dir: string, mode?: number) => void;
  run: (command: string, args: string[], input?: string) => SchedulerCommandResult;
  which: (binary: string) => string | null;
}

export interface ScheduleOptions {
  backend?: SchedulerBackend;
  binaryPath?: string;
  hour?: number;
  minute?: number;
}

export interface ScheduleActionResult {
  ok: boolean;
  backend: SchedulerBackend | "unsupported";
  installed: boolean;
  changed: boolean;
  paths: string[];
  message: string;
  command: string;
}

export interface ScheduleStatusResult {
  backend: SchedulerBackend;
  installed: boolean;
  active: boolean;
  schedule: string;
  paths: string[];
  detail: string;
}

export const SYSTEMD_SERVICE_NAME = "herdr-jev-models-sync.service";
export const SYSTEMD_TIMER_NAME = "herdr-jev-models-sync.timer";
export const LAUNCHD_LABEL = "com.herdr-jev.models-sync";
export const CRONTAB_BEGIN = "# BEGIN herdr-jev-models-sync";
export const CRONTAB_END = "# END herdr-jev-models-sync";
export const WINDOWS_SCHEDULE_UNSUPPORTED =
  "Daily sync scheduling is not supported on Windows; use Task Scheduler or WSL to run 'herdr-jev models sync --quiet' daily.";

export function defaultSchedulerDeps(env: NodeJS.ProcessEnv = process.env): SchedulerDeps {
  const home = env.HOME?.trim() || homedir();
  return {
    platform: process.platform,
    home,
    env,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    exists: (path) => existsSync(path),
    read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
    write: (path, content, mode = 0o600) => {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Ignore chmod errors on virtual or non-POSIX filesystems.
      }
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink() || stat.isDirectory()) {
          throw new Error(`Refusing unsafe scheduler file path: ${path}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, content, { encoding: "utf8", mode, flag: "wx" });
        try {
          chmodSync(tmp, mode);
        } catch {
          // Ignore chmod errors on virtual or non-POSIX filesystems.
        }
        renameSync(tmp, path);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          void 0;
        }
        throw err;
      }
    },
    remove: (path) => {
      if (existsSync(path)) rmSync(path, { force: true });
    },
    mkdir: (dir, mode = 0o700) => {
      mkdirSync(dir, { recursive: true, mode });
    },
    run: (command, args, input) => {
      const res = spawnSync(command, args, {
        encoding: "utf8",
        input,
        timeout: 15_000,
        env,
      });
      return {
        ok: res.status === 0,
        stdout: res.stdout ?? "",
        stderr: res.stderr || String(res.error ?? ""),
      };
    },
    which: (binary) => Bun.which(binary, { PATH: env.PATH ?? "" }),
  };
}

function resolveBinaryPath(deps: SchedulerDeps, explicit?: string): string {
  const candidate = (explicit ?? deps.binaryPath ?? deps.env.HERDR_JEV_BIN?.trim() ?? "").trim()
    || deps.which("herdr-jev")
    || join(deps.home, ".local", "bin", "herdr-jev");
  if (!candidate || /[\r\n\0]/.test(candidate) || candidate.startsWith("-")) {
    throw new Error("Invalid herdr-jev binary path for scheduler.");
  }
  return candidate;
}

function systemdQuote(arg: string): string {
  const escapedSpecifiers = arg.replace(/%/g, "%%");
  if (/^[A-Za-z0-9_./][A-Za-z0-9_./:-]*$/.test(escapedSpecifiers)) return escapedSpecifiers;
  return `"${escapedSpecifiers.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeTime(options: ScheduleOptions): { hour: number; minute: number } {
  const hour = typeof options.hour === "number" && Number.isInteger(options.hour) && options.hour >= 0 && options.hour <= 23
    ? options.hour
    : 9;
  const minute = typeof options.minute === "number" && Number.isInteger(options.minute) && options.minute >= 0 && options.minute <= 59
    ? options.minute
    : 17;
  return { hour, minute };
}

export function systemdUnitDir(deps: Pick<SchedulerDeps, "home" | "env">): string {
  const xdg = deps.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(deps.home, ".config");
  return join(base, "systemd", "user");
}

export function launchdPlistPath(deps: Pick<SchedulerDeps, "home">): string {
  return join(deps.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function detectSchedulerBackend(deps: SchedulerDeps): SchedulerBackend {
  if (deps.platform === "darwin" && deps.which("launchctl")) {
    return "launchd";
  }
  if (deps.platform === "linux" && deps.which("systemctl")) {
    const probe = deps.run("systemctl", ["--user", "show-environment"]);
    if (probe.ok) return "systemd";
  }
  return "crontab";
}

export function renderSystemdService(binaryPath: string): string {
  return [
    "[Unit]",
    "Description=Herdr-Jev daily model catalog sync",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${systemdQuote(binaryPath)} models sync --quiet`,
    "",
  ].join("\n");
}

export function renderSystemdTimer(): string {
  return [
    "[Unit]",
    "Description=Daily Herdr-Jev model catalog sync timer",
    "",
    "[Timer]",
    "OnCalendar=daily",
    "RandomizedDelaySec=30m",
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
}

export function renderLaunchdPlist(binaryPath: string, hour = 9, minute = 17): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(binaryPath)}</string>`,
    "    <string>models</string>",
    "    <string>sync</string>",
    "    <string>--quiet</string>",
    "  </array>",
    "  <key>StartCalendarInterval</key>",
    "  <dict>",
    "    <key>Hour</key>",
    `    <integer>${hour}</integer>`,
    "    <key>Minute</key>",
    `    <integer>${minute}</integer>`,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <false/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function renderCrontabBlock(binaryPath: string, hour = 9, minute = 17): string {
  return [
    CRONTAB_BEGIN,
    `${minute} ${hour} * * * ${shellQuote(binaryPath)} models sync --quiet`,
    CRONTAB_END,
  ].join("\n");
}

export function stripCrontabBlock(existing: string): { cleaned: string; found: boolean; unterminated: boolean } {
  const lines = existing.split(/\r?\n/);
  const kept: string[] = [];
  let inside = false;
  let found = false;
  for (const line of lines) {
    if (line.trim() === CRONTAB_BEGIN) {
      if (inside) return { cleaned: existing, found, unterminated: true };
      inside = true;
      found = true;
      continue;
    }
    if (inside) {
      if (line.trim() === CRONTAB_END) inside = false;
      continue;
    }
    kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  return { cleaned: kept.length ? `${kept.join("\n")}\n` : "", found, unterminated: inside };
}

function launchdDomain(deps: SchedulerDeps): string {
  const uid = deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
  return `gui/${uid}`;
}

export function installModelsSyncSchedule(
  options: ScheduleOptions = {},
  deps: SchedulerDeps = defaultSchedulerDeps(),
): ScheduleActionResult {
  if (!options.backend && deps.platform === "win32") {
    return { ok: false, backend: "unsupported", installed: false, changed: false, paths: [], command: "", message: WINDOWS_SCHEDULE_UNSUPPORTED };
  }
  const backend = options.backend ?? detectSchedulerBackend(deps);
  const bin = resolveBinaryPath(deps, options.binaryPath);
  const command = `${bin} models sync --quiet`;
  const { hour, minute } = normalizeTime(options);

  if (backend === "systemd") {
    const dir = systemdUnitDir(deps);
    const servicePath = join(dir, SYSTEMD_SERVICE_NAME);
    const timerPath = join(dir, SYSTEMD_TIMER_NAME);
    const serviceText = renderSystemdService(bin);
    const timerText = renderSystemdTimer();
    const changed = deps.read(servicePath) !== serviceText || deps.read(timerPath) !== timerText;

    deps.mkdir(dir, 0o700);
    deps.write(servicePath, serviceText, 0o600);
    deps.write(timerPath, timerText, 0o600);

    const reload = deps.run("systemctl", ["--user", "daemon-reload"]);
    const result = reload.ok ? deps.run("systemctl", ["--user", "enable", "--now", SYSTEMD_TIMER_NAME]) : reload;
    const ok = result.ok;
    return {
      ok,
      backend,
      installed: ok,
      changed,
      paths: [servicePath, timerPath],
      command,
      message: ok
        ? `Installed daily systemd user timer (${SYSTEMD_TIMER_NAME}).`
        : `Wrote systemd units, but systemctl failed: ${result.stderr.trim() || "unknown error"}`,
    };
  }

  if (backend === "launchd") {
    const plistPath = launchdPlistPath(deps);
    const plistText = renderLaunchdPlist(bin, hour, minute);
    const changed = deps.read(plistPath) !== plistText;

    deps.mkdir(dirname(plistPath), 0o700);
    deps.write(plistPath, plistText, 0o600);

    const domain = launchdDomain(deps);
    deps.run("launchctl", ["bootout", domain, plistPath]);
    let loaded = deps.run("launchctl", ["bootstrap", domain, plistPath]);
    if (!loaded.ok) {
      loaded = deps.run("launchctl", ["load", "-w", plistPath]);
    }
    return {
      ok: loaded.ok,
      backend,
      installed: loaded.ok,
      changed,
      paths: [plistPath],
      command,
      message: loaded.ok
        ? `Installed daily launchd agent (${LAUNCHD_LABEL}).`
        : `Wrote launchd plist, but launchctl failed: ${(loaded.stderr || "unknown error").trim()}`,
    };
  }

  // Fallback: managed block in user crontab
  const current = deps.run("crontab", ["-l"]);
  if (!current.ok && !/no crontab/i.test(current.stderr)) {
    return {
      ok: false,
      backend: "crontab",
      installed: false,
      changed: false,
      paths: [],
      command,
      message: `Failed to read crontab: ${(current.stderr || "crontab command failed").trim()}`,
    };
  }
  const existingText = current.ok ? current.stdout : "";
  const { cleaned, unterminated } = stripCrontabBlock(existingText);
  if (unterminated) {
    return {
      ok: false,
      backend: "crontab",
      installed: false,
      changed: false,
      paths: [],
      command,
      message: `Refusing to update crontab with unterminated managed block (${CRONTAB_BEGIN} without ${CRONTAB_END}); fix the crontab manually.`,
    };
  }
  const block = renderCrontabBlock(bin, hour, minute);
  const nextText = `${cleaned}${block}\n`;
  const normalizedPrev = existingText ? (existingText.endsWith("\n") ? existingText : `${existingText}\n`) : "";
  const changed = normalizedPrev !== nextText;

  const applied = deps.run("crontab", ["-"], nextText);
  return {
    ok: applied.ok,
    backend: "crontab",
    installed: applied.ok,
    changed,
    paths: [],
    command,
    message: applied.ok
      ? `Installed daily crontab entry (${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}).`
      : `Failed to update crontab: ${(applied.stderr || "crontab command failed").trim()}`,
  };
}

export function getModelsSyncScheduleStatus(
  options: Pick<ScheduleOptions, "backend"> = {},
  deps: SchedulerDeps = defaultSchedulerDeps(),
): ScheduleStatusResult {
  const backend = options.backend ?? detectSchedulerBackend(deps);

  if (backend === "systemd") {
    const dir = systemdUnitDir(deps);
    const servicePath = join(dir, SYSTEMD_SERVICE_NAME);
    const timerPath = join(dir, SYSTEMD_TIMER_NAME);
    const filesPresent = deps.exists(servicePath) && deps.exists(timerPath);
    if (!filesPresent) {
      return {
        backend,
        installed: false,
        active: false,
        schedule: "daily",
        paths: [servicePath, timerPath],
        detail: "not installed",
      };
    }
    const enabled = deps.run("systemctl", ["--user", "is-enabled", SYSTEMD_TIMER_NAME]);
    const active = deps.run("systemctl", ["--user", "is-active", SYSTEMD_TIMER_NAME]);
    const isActive = enabled.ok && active.ok;
    return {
      backend,
      installed: true,
      active: isActive,
      schedule: "daily (RandomizedDelaySec=30m)",
      paths: [servicePath, timerPath],
      detail: isActive
        ? "enabled and active"
        : `enabled=${enabled.stdout.trim() || "no"}, active=${active.stdout.trim() || "inactive"}`,
    };
  }

  if (backend === "launchd") {
    const plistPath = launchdPlistPath(deps);
    if (!deps.exists(plistPath)) {
      return {
        backend,
        installed: false,
        active: false,
        schedule: "daily",
        paths: [plistPath],
        detail: "not installed",
      };
    }
    const domain = launchdDomain(deps);
    const probe = deps.run("launchctl", ["print", `${domain}/${LAUNCHD_LABEL}`]);
    return {
      backend,
      installed: true,
      active: probe.ok,
      schedule: "daily (StartCalendarInterval)",
      paths: [plistPath],
      detail: probe.ok ? "loaded" : "plist present (not loaded)",
    };
  }

  const current = deps.run("crontab", ["-l"]);
  const text = current.ok ? current.stdout : "";
  const { found } = stripCrontabBlock(text);
  const line = found
    ? text.split(/\r?\n/).find((l) => l.includes("models sync --quiet") && !l.trim().startsWith("#")) ?? ""
    : "";
  return {
    backend: "crontab",
    installed: found,
    active: found,
    schedule: found ? "daily (crontab)" : "daily",
    paths: [],
    detail: found ? (line.trim() || "managed crontab block present") : "not installed",
  };
}

export function removeModelsSyncSchedule(
  options: Pick<ScheduleOptions, "backend"> = {},
  deps: SchedulerDeps = defaultSchedulerDeps(),
): ScheduleActionResult {
  const backend = options.backend ?? detectSchedulerBackend(deps);

  if (backend === "systemd") {
    const dir = systemdUnitDir(deps);
    const servicePath = join(dir, SYSTEMD_SERVICE_NAME);
    const timerPath = join(dir, SYSTEMD_TIMER_NAME);
    const hadFiles = deps.exists(servicePath) || deps.exists(timerPath);
    const disable = deps.run("systemctl", ["--user", "disable", "--now", SYSTEMD_TIMER_NAME]);
    if (!disable.ok && deps.exists(timerPath)) {
      return {
        ok: false, backend, installed: true, changed: false, paths: [servicePath, timerPath], command: "",
        message: `Failed to disable systemd timer: ${disable.stderr.trim() || "unknown error"}`,
      };
    }
    deps.remove(servicePath);
    deps.remove(timerPath);
    const reload = deps.run("systemctl", ["--user", "daemon-reload"]);
    if (!reload.ok) {
      return {
        ok: false, backend, installed: false, changed: hadFiles, paths: [servicePath, timerPath], command: "",
        message: `${hadFiles ? "Removed systemd units, but " : ""}daemon-reload failed: ${reload.stderr.trim() || "unknown error"}`,
      };
    }
    return {
      ok: true,
      backend,
      installed: false,
      changed: hadFiles,
      paths: [servicePath, timerPath],
      command: "",
      message: hadFiles ? `Removed systemd user timer (${SYSTEMD_TIMER_NAME}).` : "No systemd timer was installed.",
    };
  }

  if (backend === "launchd") {
    const plistPath = launchdPlistPath(deps);
    const hadFile = deps.exists(plistPath);
    const domain = launchdDomain(deps);
    const bootout = deps.run("launchctl", ["bootout", domain, plistPath]);
    if (!bootout.ok) {
      deps.run("launchctl", ["unload", plistPath]);
    }
    deps.remove(plistPath);
    return {
      ok: true,
      backend,
      installed: false,
      changed: hadFile,
      paths: [plistPath],
      command: "",
      message: hadFile ? `Removed launchd agent (${LAUNCHD_LABEL}).` : "No launchd agent was installed.",
    };
  }

  const current = deps.run("crontab", ["-l"]);
  if (!current.ok && !/no crontab/i.test(current.stderr)) {
    return {
      ok: false, backend, installed: false, changed: false, paths: [], command: "",
      message: `Failed to read crontab: ${(current.stderr || "crontab command failed").trim()}`,
    };
  }
  const existingText = current.ok ? current.stdout : "";
  const { cleaned, found, unterminated } = stripCrontabBlock(existingText);
  if (unterminated) {
    return {
      ok: false,
      backend: "crontab",
      installed: false,
      changed: false,
      paths: [],
      command: "",
      message: `Refusing to update crontab with unterminated managed block (${CRONTAB_BEGIN} without ${CRONTAB_END}); fix the crontab manually.`,
    };
  }
  if (!found) {
    return {
      ok: true,
      backend: "crontab",
      installed: false,
      changed: false,
      paths: [],
      command: "",
      message: "No managed crontab entry was installed.",
    };
  }
  const applied = deps.run("crontab", ["-"], cleaned);
  return {
    ok: applied.ok,
    backend: "crontab",
    installed: false,
    changed: applied.ok,
    paths: [],
    command: "",
    message: applied.ok
      ? "Removed managed crontab block."
      : `Failed to update crontab: ${(applied.stderr || "crontab command failed").trim()}`,
  };
}
