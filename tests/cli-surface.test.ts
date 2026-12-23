import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveRoutingConfigPath } from "../src/config/pins.js";
import { POSIX_MODES } from "./helpers.js";

const REPO_DIR = resolve(import.meta.dir, "..");

function makeIsolatedEnv(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: join(root, "home"),
    HERDR_JEV_CONFIG_DIR: join(root, "config"),
    HERDR_JEV_STATE_DIR: join(root, "state"),
    HERDR_JEV_TEST_GUARD: "1",
    AI_HARNESS_TEST_GUARD: "1",
    NO_COLOR: "1",
  };
}

function runCli(args: string[], env: NodeJS.ProcessEnv, input?: string) {
  return spawnSync("bun", ["run", "src/cli.ts", ...args], {
    cwd: REPO_DIR,
    env,
    input,
    encoding: "utf8",
  });
}

function runBin(args: string[], env: NodeJS.ProcessEnv, input?: string) {
  return spawnSync("bun", ["run", "bin/herdr-jev.js", ...args], {
    cwd: REPO_DIR,
    env,
    input,
    encoding: "utf8",
  });
}

describe("simplified human CLI surface and herdr-plugin.toml", () => {
  test("--version prints the package.json version", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-cli-version-"));
    try {
      const env = makeIsolatedEnv(root);
      const result = runCli(["--version"], env);
      const { version } = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8"));

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(version);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a thrown error prints one clean line without a stack trace", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-cli-error-"));
    try {
      const result = runCli(["delegation", "use", "bogus"], makeIsolatedEnv(root));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("error: Unknown delegation preset: bogus");
      expect(result.stderr).not.toMatch(/^\s+at /m);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("herdr-jev --help shows only the 9 everyday commands while hidden plumbing commands still run", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-cli-surface-"));
    try {
      const env = makeIsolatedEnv(root);
      const help = runCli(["--help"], env);
      expect(help.status).toBe(0);

      for (const visible of ["setup", "radar", "status", "pin", "route", "routes", "daily", "review", "models"]) {
        expect(help.stdout).toMatch(new RegExp(`^\\s{2}${visible}\\b`, "m"));
      }
      for (const hidden of [
        "studio",
        "watch-events",
        "mod-route",
        "route-turn",
        "classify-pane",
        "overview",
        "detect",
        "triage",
        "statusline",
        "hud",
        "adapter",
        "theme",
        "filter-capabilities",
        "diff-gate",
      ]) {
        expect(help.stdout).not.toMatch(new RegExp(`^\\s{2}${hidden}\\b`, "m"));
      }
      expect(help.stdout).toContain('herdr-jev commands');

      // Inventory command lists both everyday and internal commands cleanly.
      const inventory = runCli(["commands", "--json"], env);
      expect(inventory.status).toBe(0);
      const parsedInv = JSON.parse(inventory.stdout) as {
        everyday: Array<{ name: string }>;
        internal: Array<{ name: string }>;
      };
      expect(parsedInv.everyday.map((c) => c.name).sort()).toEqual([
        "daily",
        "models",
        "pin",
        "radar",
        "review",
        "route",
        "routes",
        "setup",
        "status",
      ]);
      expect(parsedInv.internal.some((c) => c.name === "mod-route")).toBe(true);
      expect(parsedInv.internal.some((c) => c.name === "overview")).toBe(true);
      expect(parsedInv.internal.some((c) => c.name === "statusline")).toBe(true);

      // Hidden plumbing commands still execute identically when invoked directly.
      const hudRes = runCli(["hud", "--json"], env);
      expect(hudRes.status).toBe(0);
      expect(JSON.parse(hudRes.stdout)).toHaveProperty("agents");

      const statuslineRes = runCli(["statusline", "--width", "90"], env, JSON.stringify({ model: { display_name: "Sonnet 5" } }));
      expect(statuslineRes.status).toBe(0);
      expect(statuslineRes.stdout).toContain("Sonnet 5");

      const overviewHelp = runCli(["overview", "--help"], env);
      expect(overviewHelp.status).toBe(0);
      expect(overviewHelp.stdout).toContain("--interactive");

      const routeTurnRes = runCli(
        ["route-turn", "--client", "claude", "--cold", "refactor the auth module across 5 files", "--json"],
        env,
      );
      expect(routeTurnRes.status).toBe(0);
      const routeTurnJson = JSON.parse(routeTurnRes.stdout) as {
        decision: { delegation?: { mode: string; tier: string; target?: { client: string; model: string } } };
      };
      expect(routeTurnJson.decision.delegation).toBeDefined();
      expect(routeTurnJson.decision.delegation?.mode).toBe("delegate");
      expect(routeTurnJson.decision.delegation?.target?.model).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pin set/list/unset resolves aliases, persists 0600 routing.json, and surfaces in status --json", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-cli-pin-"));
    try {
      const env = makeIsolatedEnv(root);
      const setRes = runCli(["pin", "set", "claude.implementer", "codex/luna", "--effort", "xhigh", "--json"], env);
      expect(setRes.status).toBe(0);
      const setJson = JSON.parse(setRes.stdout) as { key: string; pin: { client: string; model: string; effort: string } };
      expect(setJson.key).toBe("claude.implementer");
      expect(setJson.pin).toMatchObject({ client: "codex", model: "gpt-6-luna", effort: "xhigh" });

      const routingPath = resolveRoutingConfigPath(env.HERDR_JEV_CONFIG_DIR);
      if (POSIX_MODES) expect(statSync(routingPath).mode & 0o777).toBe(0o600);

      const listRes = runCli(["pin", "list", "--json"], env);
      expect(listRes.status).toBe(0);
      expect(JSON.parse(listRes.stdout).pins).toHaveLength(1);

      const statusText = runCli(["status"], env);
      expect(statusText.status).toBe(0);
      expect(statusText.stdout).toContain("◈ Herdr-Jev Status");
      expect(statusText.stdout).toContain("─".repeat(64));
      expect(statusText.stdout).not.toContain("=== Herdr-Jev Status ===");
      expect(statusText.stdout).not.toContain("\x1b");
      expect(statusText.stdout).toMatch(/^Pinned Routes\s{13}claude\.implementer -> codex\/gpt-6-luna · xhigh$/m);

      const coloredEnv = { ...env, FORCE_COLOR: "1" };
      delete coloredEnv.NO_COLOR;
      const statusColored = runCli(["status"], coloredEnv);
      expect(statusColored.status).toBe(0);
      expect(statusColored.stdout).toContain("\x1b[1;38;5;80m◈ Herdr-Jev Status\x1b[0m");

      const statusRes = runCli(["status", "--json"], env);
      expect(statusRes.status).toBe(0);
      const statusJson = JSON.parse(statusRes.stdout);
      expect(statusJson.pins).toHaveLength(1);
      expect(statusJson.pins[0].pin.model).toBe("gpt-6-luna");
      expect(statusJson).toHaveProperty("dailySyncSchedule");

      const unsetRes = runCli(["pin", "unset", "claude.implementer", "--json"], env);
      expect(unsetRes.status).toBe(0);
      const listAfter = runCli(["pin", "list", "--json"], env);
      expect(JSON.parse(listAfter.stdout).pins).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("calibrate exits non-zero when calibration fails", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-cli-calibrate-"));
    try {
      const env = makeIsolatedEnv(root);
      env.TYPESAFE_API_KEY = "";
      env.TYPESAFE_VAULT_ENTRY = "";
      const res = runCli(["calibrate", "--samples", "1", "--spacing", "0"], env);
      expect(res.stderr).toContain("Calibration failed");
      expect(res.status).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("setup --dry-run --no-sync --json runs cleanly in isolated temp HOME", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-cli-setup-"));
    try {
      const env = makeIsolatedEnv(root);
      const res = runCli(["setup", "--dry-run", "--no-sync", "--json"], env);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.dryRun).toBe(true);
      expect(Array.isArray(parsed.harnesses)).toBe(true);
      expect(parsed).toHaveProperty("recommendation");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("herdr-plugin.toml keeps Jev Radar prominent and trims redundant routines/remote clutter", () => {
    const raw = readFileSync(join(REPO_DIR, "herdr-plugin.toml"), "utf8");
    const manifest = Bun.TOML.parse(raw) as {
      id: string;
      panes: Array<{ id: string; title: string }>;
      actions: Array<{ id: string; title: string }>;
    };
    expect(manifest.id).toBe("herdr-jev");
    expect(manifest.panes[0]?.id).toBe("overview");
    expect(manifest.panes[0]?.title).toBe("Jev Radar");
    expect(manifest.actions[0]?.id).toBe("overview");

    const actionIds = manifest.actions.map((a) => a.id);
    for (const essential of ["overview", "route", "status", "models", "sessions", "pending", "office", "studio"]) {
      expect(actionIds).toContain(essential);
    }
    for (const removed of ["routines-status", "routines-list", "remote-status", "remote-doctor", "remote-setup", "triad"]) {
      expect(actionIds).not.toContain(removed);
    }
  });

  test("bin/herdr-jev.js route-turn fast-path handles flags, JSON output, --skills, --cold/--prewarm, and errors cleanly", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-route-turn-fast-"));
    try {
      const env = makeIsolatedEnv(root);

      const help = runBin(["route-turn", "--help"], env);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Usage: herdr-jev route-turn");
      expect(help.stdout).toContain("--prewarm");
      expect(help.stdout).toContain("--skills");

      // Offline deterministic mode via fast-path (avoids importing full src/cli.ts)
      const offRes = runBin(
        [
          "route-turn",
          "--client",
          "claude",
          "--mode",
          "off",
          "--cold",
          "--skills",
          "auth-guide,sql-audit",
          "implement a new auth endpoint across 4 files",
          "--json",
        ],
        env,
      );
      expect(offRes.status).toBe(0);
      const offJson = JSON.parse(offRes.stdout) as {
        decision: { delegation?: { mode: string; tier: string; target?: { client: string; model: string } } };
        telemetry: { source: string };
        observation: { mode: string };
      };
      expect(offJson.observation.mode).toBe("off");
      expect(offJson.telemetry.source).toBe("fallback");
      expect(offJson.decision.delegation?.mode).toBe("delegate");
      expect(offJson.decision.delegation?.tier).toBe("implementer");
      expect(offJson.decision.delegation?.target?.model).toBeTruthy();

      // Supports -- separator for prompts beginning with '-'
      const dashRes = runBin(["route-turn", "--client=claude", "--mode=off", "--json", "--", "- fix auth validation"], env);
      expect(dashRes.status).toBe(0);
      const dashJson = JSON.parse(dashRes.stdout) as { decision: { delegation?: { mode: string } } };
      expect(dashJson.decision.delegation?.mode).toBe("delegate");

      // Invalid --mode and missing <turn> return non-zero cleanly
      const badMode = runBin(["route-turn", "--mode", "bogus", "hello"], env);
      expect(badMode.status).toBe(1);
      expect(badMode.stderr).toContain("--mode");

      const missingTurn = runBin(["route-turn", "--client", "claude", "--json"], env);
      expect(missingTurn.status).toBe(1);
      expect(missingTurn.stderr).toContain("missing required argument");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("route-turn --prompt (bin and src/cli.ts) includes the delegation route block only when delegating", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-route-turn-prompt-"));
    try {
      const env = makeIsolatedEnv(root);

      const delegated = runBin(
        ["route-turn", "--client", "claude", "--mode", "off", "--cold", "--prompt", "implement a new auth endpoint across 4 files"],
        env,
      );
      expect(delegated.status).toBe(0);
      expect(delegated.stdout).toContain("<delegation_route>");

      const delegatedCli = runCli(
        ["route-turn", "--client", "claude", "--mode", "off", "--cold", "--prompt", "implement a new auth endpoint across 4 files"],
        env,
      );
      expect(delegatedCli.status).toBe(0);
      expect(delegatedCli.stdout).toContain("<delegation_route>");

      const direct = runBin(["route-turn", "--client", "claude", "--mode", "off", "--cold", "--prompt", "continue"], env);
      expect(direct.status).toBe(0);
      expect(direct.stdout).not.toContain("<delegation_route>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("bin/herdr-jev.js statusline fast-path handles style/theme/caps/hud/ascii/plain/width, --help, and install", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-statusline-fast-"));
    try {
      const env = makeIsolatedEnv(root);
      const colorEnv: NodeJS.ProcessEnv = { ...env, FORCE_COLOR: "1" };
      delete colorEnv.NO_COLOR;

      const sampleStdin = JSON.stringify({
        model: { display_name: "Opus 5.5", effort: "high" },
        workspace: { current_dir: "/tmp/demo-app" },
        vcs: { branch: "main", dirty: 2 },
        context_window: { used_percentage: 33, total_input_tokens: 133000 },
        cost: { total_cost_usd: 1.72, total_duration_ms: 246000 },
      });

      const plainRes = runBin(
        ["statusline", "--style", "powerline", "--theme", "arc", "--plain", "--width", "120"],
        colorEnv,
        sampleStdin,
      );
      expect(plainRes.status).toBe(0);
      expect(plainRes.stdout).not.toContain("\x1b[");
      expect(plainRes.stdout).toContain("Opus 5.5");
      expect(plainRes.stdout).toContain("demo-app");
      expect(plainRes.stdout).toContain("33%");

      const colorRes = runBin(
        ["statusline", "--style=powerline", "--theme=tokyo-night", "--caps=round", "--hud=off", "--width=120"],
        colorEnv,
        sampleStdin,
      );
      expect(colorRes.status).toBe(0);
      expect(colorRes.stdout).toContain("\x1b[");

      const asciiRes = runBin(
        ["statusline", "--style", "arc", "--ascii", "--plain", "--width", "100"],
        colorEnv,
        sampleStdin,
      );
      expect(asciiRes.status).toBe(0);
      expect(asciiRes.stdout).not.toContain("\x1b[");
      expect(asciiRes.stdout).toMatch(/^[\x20-\x7e\r\n]+$/);

      const help = runBin(["statusline", "--help"], env);
      expect(help.status).toBe(0);
      for (const flag of ["--width", "--style", "--theme", "--caps", "--hud", "--ascii", "--plain"]) {
        expect(help.stdout).toContain(flag);
      }

      const installDryRun = runBin(
        [
          "statusline",
          "install",
          "--dry-run",
          "--target",
          "claude",
          "--style",
          "powerline",
          "--theme",
          "catppuccin",
          "--caps",
          "round",
          "--hud",
          "auto",
          "--ascii",
        ],
        env,
      );
      expect(installDryRun.status).toBe(0);
      expect(installDryRun.stdout).toContain("HERDR_JEV_STATUSLINE_STYLE=powerline");
      expect(installDryRun.stdout).toContain("HERDR_JEV_STATUSLINE_THEME=catppuccin");
      expect(installDryRun.stdout).toContain("HERDR_JEV_STATUSLINE_CAPS=round");
      expect(installDryRun.stdout).toContain("HERDR_JEV_STATUSLINE_HUD=auto");
      expect(installDryRun.stdout).toContain("HERDR_JEV_STATUSLINE_ASCII=1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
