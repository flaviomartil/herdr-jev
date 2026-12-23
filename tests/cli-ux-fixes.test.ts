import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_DIR = resolve(import.meta.dir, "..");

function isolatedEnv(root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    HERDR_JEV_CONFIG_DIR: join(root, "config"),
    HERDR_JEV_STATE_DIR: join(root, "state"),
    HERDR_JEV_TEST_GUARD: "1",
    AI_HARNESS_TEST_GUARD: "1",
    NO_COLOR: "1",
    ...extra,
  };
  delete env.HERDR_ENV;
  return env;
}

test("the isolated env points HOME and USERPROFILE at the same temp home", () => {
  const root = join(tmpdir(), "jev-ux-fixes-env-check");
  const env = isolatedEnv(root);
  expect(env.HOME).toBe(join(root, "home"));
  expect(env.USERPROFILE).toBe(env.HOME);
});

function runCli(args: string[], env: NodeJS.ProcessEnv, bin = false) {
  return spawnSync("bun", ["run", bin ? "bin/herdr-jev.js" : "src/cli.ts", ...args], { cwd: REPO_DIR, env, encoding: "utf8" });
}

function withRoot(fn: (root: string) => void | Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "jev-ux-fixes-"));
    mkdirSync(join(root, "home"), { recursive: true });
    try {
      await fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

describe("top-level error handler", () => {
  test("internal codes become sentences that keep the code", withRoot((root) => {
    const result = runCli(["runs", "retry", "not-a-run-id", "--from-failed"], isolatedEnv(root));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("error: run id is invalid (invalid_run_id)");
    expect(result.stderr).not.toMatch(/^\s+at /m);
  }));
});

describe("unknown preset errors list valid names", () => {
  test("delegation use", withRoot((root) => {
    const result = runCli(["delegation", "use", "bogus"], isolatedEnv(root));
    expect(result.stderr).toMatch(/Valid presets: .+/);
    expect(result.stderr).toContain("solo");
  }));

  test("presets", withRoot((root) => {
    const result = runCli(["presets", "bogus"], isolatedEnv(root));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Unknown preset: bogus\. Valid presets: .+/);
  }));
});

describe("numeric flags", () => {
  test("sessions search --limit 999 fails with a readable message", withRoot((root) => {
    const result = runCli(["sessions", "search", "x", "--limit", "999"], isolatedEnv(root));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("error: Limit must be 1–200");
    expect(result.stderr).not.toMatch(/^\s+at /m);
    expect(result.stderr).not.toContain("searchHistory");
  }));

  test("models sync-schedule rejects out-of-range hour and minute", withRoot((root) => {
    const hour = runCli(["models", "sync-schedule", "install", "--hour", "24"], isolatedEnv(root));
    expect(hour.status).toBe(1);
    expect(hour.stderr).toContain("--hour must be an integer from 0 to 23");
    const minute = runCli(["models", "sync-schedule", "install", "--minute", "60"], isolatedEnv(root));
    expect(minute.status).toBe(1);
    expect(minute.stderr).toContain("--minute must be an integer from 0 to 59");
  }));
});

describe("status", () => {
  test("outside Herdr the subagent mode is inline", withRoot((root) => {
    const result = runCli(["status"], isolatedEnv(root, { HERDR_JEV_SPLIT_SUBAGENTS: "1" }));
    expect(result.stdout).toContain("outside Herdr");
    expect(result.stdout).toMatch(/Subagent Mode\s+Inline Native/);
    expect(result.stdout).not.toContain("Split Pane");
  }));
});

describe("detect --auto-config", () => {
  test("writes to the config env file under HOME by default", withRoot((root) => {
    const cwd = join(root, "cwd");
    mkdirSync(cwd);
    const result = spawnSync("bun", ["run", join(REPO_DIR, "src/cli.ts"), "detect", "-a"], { cwd, env: isolatedEnv(root), encoding: "utf8" });
    const target = join(root, "home", ".config/herdr/.env");
    expect(result.stdout).toContain(`Successfully updated ${target}`);
    expect(readFileSync(target, "utf8")).toContain("HERDR_JEV_CROSS_HARNESS");
    expect(existsSync(join(cwd, ".env"))).toBe(false);
  }));
});

describe("subagent validates before side effects", () => {
  test("--tab --worktree outside Herdr errors before any worktree or triage call", withRoot(async (root) => {
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => spawnSync("/usr/bin/git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init");

    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    const proxy = `http://127.0.0.1:${port}`;
    const env = isolatedEnv(root, { TYPESAFE_API_KEY: "test-key", HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy });
    delete env.NO_PROXY;
    delete env.no_proxy;

    try {
      const child = spawn("bun", ["run", join(REPO_DIR, "src/cli.ts"), "subagent", "x", "--tab", "--worktree", "--cwd", repo], { cwd: repo, env });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const code = await new Promise<number | null>((done) => child.on("close", done));
      expect(code).toBe(1);
      expect(stderr).toContain("A peer tab requires Herdr");
      expect(connections).toBe(0);
      expect(git("worktree", "list").stdout.trim().split("\n")).toHaveLength(1);
      expect(git("branch", "--list").stdout.trim().split("\n")).toHaveLength(1);
    } finally {
      server.close();
    }
  }));
});

describe("sub-CLI help", () => {
  const cases: [string, string[], RegExp][] = [
    ["panes", ["panes", "--help"], /usage: herdr-jev .*panes <.*start.*>/],
    ["worker-run", ["worker-run", "-h"], /usage: herdr-jev worker-run/],
    ["health", ["health", "--help"], /usage: herdr-jev health <check\|lock\|clear\|gc>/],
    ["proxies", ["proxies", "-h"], /usage: herdr-jev proxies <status\|check>/],
  ];
  for (const [name, args, usage] of cases) {
    test(`${name} help exits 0 with usage`, withRoot((root) => {
      const result = runCli(args, isolatedEnv(root), true);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(usage);
    }));
  }

  test("unknown panes subcommand lists the valid ones", withRoot((root) => {
    const result = runCli(["panes", "bogus"], isolatedEnv(root), true);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('unknown panes subcommand "bogus"');
    expect(result.stdout).toContain("valid: start, watch-open");
  }));
});
