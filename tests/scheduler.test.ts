import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { POSIX_MODES } from "./helpers.js";
import {
  CRONTAB_BEGIN,
  CRONTAB_END,
  defaultSchedulerDeps,
  detectSchedulerBackend,
  getModelsSyncScheduleStatus,
  installModelsSyncSchedule,
  LAUNCHD_LABEL,
  removeModelsSyncSchedule,
  SYSTEMD_SERVICE_NAME,
  SYSTEMD_TIMER_NAME,
  type SchedulerDeps,
  WINDOWS_SCHEDULE_UNSUPPORTED,
} from "../src/scheduler/models-sync.js";

function createFakeDeps(
  rootDir: string,
  overrides: Partial<SchedulerDeps> = {},
): { deps: SchedulerDeps; calls: Array<{ command: string; args: string[]; input?: string }> } {
  const calls: Array<{ command: string; args: string[]; input?: string }> = [];
  const deps: SchedulerDeps = {
    platform: "linux",
    home: rootDir,
    env: { HOME: rootDir },
    uid: 1000,
    binaryPath: "/usr/local/bin/herdr-jev",
    exists: (p) => existsSync(p),
    read: (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
    write: (p, content, mode = 0o600) => {
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      writeFileSync(p, content, { encoding: "utf8", mode });
    },
    remove: (p) => {
      if (existsSync(p)) rmSync(p, { force: true });
    },
    mkdir: (d, mode = 0o700) => {
      mkdirSync(d, { recursive: true, mode });
    },
    run: (command, args, input) => {
      calls.push({ command, args, input });
      return { ok: true, stdout: "enabled\n", stderr: "" };
    },
    which: (bin) => (bin === "systemctl" ? "/usr/bin/systemctl" : null),
    ...overrides,
  };
  return { deps, calls };
}

function createCrontabDeps(dir: string, initial: string): { deps: SchedulerDeps; read: () => string } {
  let crontabContent = initial;
  const { deps } = createFakeDeps(dir, {
    platform: "linux",
    which: () => null,
    run: (command, args, input) => {
      if (command === "crontab" && args[0] === "-l") {
        return { ok: true, stdout: crontabContent, stderr: "" };
      }
      if (command === "crontab" && args[0] === "-") {
        crontabContent = input ?? "";
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "unexpected" };
    },
  });
  return { deps, read: () => crontabContent };
}

describe("daily models sync scheduler", () => {
  test("installs, checks status, stays idempotent, and removes systemd --user timer on Linux", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-systemd-"));
    try {
      const { deps, calls } = createFakeDeps(dir, {
        platform: "linux",
        which: (bin) => (bin === "systemctl" ? "/usr/bin/systemctl" : null),
      });

      expect(detectSchedulerBackend(deps)).toBe("systemd");

      const first = installModelsSyncSchedule({}, deps);
      expect(first.ok).toBe(true);
      expect(first.backend).toBe("systemd");
      expect(first.installed).toBe(true);
      expect(first.changed).toBe(true);
      expect(first.paths).toHaveLength(2);

      const servicePath = join(dir, ".config", "systemd", "user", SYSTEMD_SERVICE_NAME);
      const timerPath = join(dir, ".config", "systemd", "user", SYSTEMD_TIMER_NAME);
      expect(existsSync(servicePath)).toBe(true);
      expect(existsSync(timerPath)).toBe(true);
      if (POSIX_MODES) expect(statSync(servicePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(servicePath, "utf8")).toContain("ExecStart=/usr/local/bin/herdr-jev models sync --quiet");
      expect(readFileSync(timerPath, "utf8")).toContain("OnCalendar=daily");
      expect(readFileSync(timerPath, "utf8")).toContain("RandomizedDelaySec=30m");
      expect(readFileSync(timerPath, "utf8")).toContain("Persistent=true");

      // Re-installing is idempotent (changed=false).
      const second = installModelsSyncSchedule({}, deps);
      expect(second.ok).toBe(true);
      expect(second.changed).toBe(false);

      const status = getModelsSyncScheduleStatus({}, deps);
      expect(status.backend).toBe("systemd");
      expect(status.installed).toBe(true);
      expect(status.active).toBe(true);

      const removed = removeModelsSyncSchedule({}, deps);
      expect(removed.ok).toBe(true);
      expect(removed.installed).toBe(false);
      expect(removed.changed).toBe(true);
      expect(existsSync(servicePath)).toBe(false);
      expect(existsSync(timerPath)).toBe(false);

      const afterStatus = getModelsSyncScheduleStatus({}, deps);
      expect(afterStatus.installed).toBe(false);
      expect(calls.some((c) => c.command === "systemctl" && c.args.includes("enable"))).toBe(true);
      expect(calls.some((c) => c.command === "systemctl" && c.args.includes("disable"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("systemd stops at the failed step and keeps a timer that could not be disabled", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-errors-"));
    try {
      const steps: string[] = [];
      const { deps } = createFakeDeps(dir, {
        run: (_, args) => {
          steps.push(args[1]);
          return { ok: false, stdout: "", stderr: args[1] + " failed" };
        },
      });
      const install = installModelsSyncSchedule({ backend: "systemd" }, deps);
      expect(install.ok).toBe(false);
      expect(install.message).toContain("daemon-reload failed");
      expect(steps).toEqual(["daemon-reload"]);
      const remove = removeModelsSyncSchedule({ backend: "systemd" }, deps);
      expect(remove.ok).toBe(false);
      expect(remove.message).toContain("disable failed");
      expect(remove.changed).toBe(false);
      expect(install.paths.every(p => existsSync(p))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("systemd removal keeps reporting daemon-reload failure on retry", () => {
    const units = new Set([SYSTEMD_SERVICE_NAME, SYSTEMD_TIMER_NAME].map(name => join("/fake", ".config", "systemd", "user", name)));
    const { deps } = createFakeDeps("/fake", {
      exists: path => units.has(path),
      remove: path => { units.delete(path); },
      run: (_, args) => ({ ok: args[1] !== "daemon-reload", stdout: "", stderr: "offline" }),
    });
    for (const changed of [true, false]) {
      const result = removeModelsSyncSchedule({ backend: "systemd" }, deps);
      expect(result).toMatchObject({ ok: false, installed: false, changed });
      expect(units.size).toBe(0);
      expect(result.message).toContain("daemon-reload failed: offline");
    }
  });

  test("installs, checks status, and removes launchd plist on macOS", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-launchd-"));
    try {
      const { deps, calls } = createFakeDeps(dir, {
        platform: "darwin",
        uid: 501,
        which: (bin) => (bin === "launchctl" ? "/bin/launchctl" : null),
      });

      expect(detectSchedulerBackend(deps)).toBe("launchd");

      const installed = installModelsSyncSchedule({ hour: 8, minute: 30 }, deps);
      expect(installed.ok).toBe(true);
      expect(installed.backend).toBe("launchd");
      expect(installed.installed).toBe(true);

      const plistPath = join(dir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
      expect(existsSync(plistPath)).toBe(true);
      const xml = readFileSync(plistPath, "utf8");
      expect(xml).toContain(`<string>${LAUNCHD_LABEL}</string>`);
      expect(xml).toContain("<string>/usr/local/bin/herdr-jev</string>");
      expect(xml).toContain("<key>StartCalendarInterval</key>");
      expect(xml).toContain("<integer>8</integer>");
      expect(xml).toContain("<integer>30</integer>");

      const status = getModelsSyncScheduleStatus({}, deps);
      expect(status.backend).toBe("launchd");
      expect(status.installed).toBe(true);
      expect(status.active).toBe(true);

      const removed = removeModelsSyncSchedule({}, deps);
      expect(removed.ok).toBe(true);
      expect(removed.changed).toBe(true);
      expect(existsSync(plistPath)).toBe(false);
      expect(calls.some((c) => c.command === "launchctl" && c.args[0] === "bootstrap")).toBe(true);
      expect(calls.some((c) => c.command === "launchctl" && c.args[0] === "bootout")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back to idempotent managed crontab block while preserving existing entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-cron-"));
    try {
      const { deps, read: readCrontab } = createCrontabDeps(dir, "0 6 * * * /usr/local/bin/other-job\n");

      expect(detectSchedulerBackend(deps)).toBe("crontab");

      const first = installModelsSyncSchedule({}, deps);
      expect(first.ok).toBe(true);
      expect(first.backend).toBe("crontab");
      expect(first.changed).toBe(true);
      expect(readCrontab()).toContain("0 6 * * * /usr/local/bin/other-job");
      expect(readCrontab()).toContain(CRONTAB_BEGIN);
      expect(readCrontab()).toContain(CRONTAB_END);

      // Idempotent second install does not duplicate the managed block.
      const second = installModelsSyncSchedule({}, deps);
      expect(second.ok).toBe(true);
      expect(second.changed).toBe(false);
      expect(readCrontab().split(CRONTAB_BEGIN)).toHaveLength(2);

      const status = getModelsSyncScheduleStatus({}, deps);
      expect(status.installed).toBe(true);
      expect(status.active).toBe(true);

      const removed = removeModelsSyncSchedule({}, deps);
      expect(removed.ok).toBe(true);
      expect(removed.changed).toBe(true);
      expect(readCrontab()).toBe("0 6 * * * /usr/local/bin/other-job\n");

      const statusAfter = getModelsSyncScheduleStatus({}, deps);
      expect(statusAfter.installed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("aborts crontab install without overwriting when crontab -l fails with a real error", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-cron-read-fail-"));
    try {
      let writeCalls = 0;
      const { deps } = createFakeDeps(dir, {
        platform: "linux",
        which: () => null,
        run: (command, args) => {
          if (command === "crontab" && args[0] === "-l") {
            return { ok: false, stdout: "", stderr: "permission denied" };
          }
          if (command === "crontab" && args[0] === "-") {
            writeCalls += 1;
            return { ok: true, stdout: "", stderr: "" };
          }
          return { ok: false, stdout: "", stderr: "unexpected" };
        },
      });
      const result = installModelsSyncSchedule({ backend: "crontab" }, deps);
      expect(result.ok).toBe(false);
      expect(result.installed).toBe(false);
      expect(writeCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("installs crontab when crontab -l reports no crontab for a first-time install", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-cron-no-crontab-"));
    try {
      const writes: string[] = [];
      const { deps } = createFakeDeps(dir, {
        platform: "linux",
        which: () => null,
        run: (command, args, input) => {
          if (command === "crontab" && args[0] === "-l") {
            return { ok: false, stdout: "", stderr: "no crontab for tester" };
          }
          if (command === "crontab" && args[0] === "-") {
            writes.push(input ?? "");
            return { ok: true, stdout: "", stderr: "" };
          }
          return { ok: false, stdout: "", stderr: "unexpected" };
        },
      });
      const result = installModelsSyncSchedule({ backend: "crontab" }, deps);
      expect(result.ok).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toContain(CRONTAB_BEGIN);
      expect(writes[0]).toContain(CRONTAB_END);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not overwrite crontab with unterminated managed block on install or remove", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-cron-unterminated-"));
    try {
      const original = `${CRONTAB_BEGIN}\n17 9 * * * /usr/local/bin/herdr-jev models sync --quiet\n0 6 * * * /usr/local/bin/other-job\n`;
      const { deps, read: readCrontab } = createCrontabDeps(dir, original);
      const installed = installModelsSyncSchedule({ backend: "crontab" }, deps);
      expect(installed.ok).toBe(false);
      expect(installed.installed).toBe(false);
      expect(readCrontab()).toBe(original);
      const removed = removeModelsSyncSchedule({ backend: "crontab" }, deps);
      expect(removed.ok).toBe(false);
      expect(readCrontab()).toBe(original);
      expect(readCrontab()).toContain("0 6 * * * /usr/local/bin/other-job");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses to install on Windows instead of falling back to crontab", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-win-"));
    try {
      const { deps, calls } = createFakeDeps(dir, { platform: "win32", which: () => null });
      const res = installModelsSyncSchedule({}, deps);
      expect(res.ok).toBe(false);
      expect(res.installed).toBe(false);
      expect(res.backend).toBe("unsupported");
      expect(res.message).toBe(WINDOWS_SCHEDULE_UNSUPPORTED);
      expect(res.message).toContain("Task Scheduler or WSL");
      expect(calls).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defaultSchedulerDeps.write writes 0600 atomically inside 0700 dir and refuses symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-sched-atomic-"));
    try {
      const deps = defaultSchedulerDeps({ HOME: dir });
      const unitDir = join(dir, "units");
      const targetFile = join(unitDir, "test.service");
      deps.write(targetFile, "[Unit]\n", 0o600);
      if (POSIX_MODES) expect(statSync(unitDir).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(targetFile).mode & 0o777).toBe(0o600);
      expect(readFileSync(targetFile, "utf8")).toBe("[Unit]\n");

      const outside = join(dir, "outside.txt");
      writeFileSync(outside, "original");
      const symTarget = join(unitDir, "symlink.service");
      symlinkSync(outside, symTarget);
      expect(() => deps.write(symTarget, "overwrite", 0o600)).toThrow("Refusing unsafe scheduler file path");
      expect(readFileSync(outside, "utf8")).toBe("original");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("refuses nested crontab markers before removing an unrelated job", () => {
  const original = [CRONTAB_BEGIN, "0 6 * * * /other-job", CRONTAB_BEGIN, "17 9 * * * /sync", CRONTAB_END, ""].join("\n");
  const { deps, read } = createCrontabDeps("/unused", original);
  for (const action of [installModelsSyncSchedule, removeModelsSyncSchedule]) {
    expect(action({ backend: "crontab" }, deps).ok).toBe(false);
    expect(read()).toBe(original);
  }
});

test("reports a read error when removing a crontab entry", () => {
  const { deps } = createFakeDeps("/unused", {
    run: () => ({ ok: false, stdout: "", stderr: "permission denied" }),
  });
  expect(removeModelsSyncSchedule({ backend: "crontab" }, deps)).toMatchObject({
    ok: false, changed: false, message: expect.stringContaining("permission denied"),
  });
});
