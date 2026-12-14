import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POSIX_MODES } from "./helpers.js";
import {
  formatUserSyncReport,
  parseKimiConfig,
  syncUserModels,
  type SyncDeps,
} from "../src/discovery/model-sync.js";
import { loadRoutingConfig, resolveModelsLocalPath, resolveRoutingConfigPath, setPin } from "../src/config/pins.js";
import { classifyModelOffline } from "../src/triage/model-classifier.js";

describe("user-scoped daily models sync", () => {
  test("parses both TOML section headers and inline Kimi model tables", () => {
    const toml = `
[models."kimi-code/k3.1-pro"]
max_context = 256000

[models.'kimi-code/kimi-for-coding']
max_context = 128000

[models]
"kimi-code/kimi-for-coding-highspeed" = { fast = true }
`;
    expect(parseKimiConfig(toml)).toEqual([
      "kimi-code/k3.1-pro",
      "kimi-code/kimi-for-coding",
      "kimi-code/kimi-for-coding-highspeed",
    ]);
  });

  test("writes 0600 models.local.json without touching repo files, caches classifications, and handles fallbacks", async () => {
    const root = mkdtempSync(join(tmpdir(), "jev-model-sync-user-"));
    try {
      const home = join(root, "home");
      const configDir = join(root, "config");
      const fakeRepoMatrix = join(root, "repo-models.json");
      const fakeHarnessRoot = join(root, "harness-repo");
      const fakeHarnessYaml = join(fakeHarnessRoot, "harness.yml");

      mkdirSync(join(home, ".codex"), { recursive: true });
      mkdirSync(join(home, ".kimi-code"), { recursive: true });
      mkdirSync(fakeHarnessRoot, { recursive: true });

      const originalMatrix = JSON.stringify({ updatedAt: "2026-01-01T00:00:00Z", clients: {} });
      const originalYaml = "clients:\n  codex: { enabled: true }\nmodels:\n  codex:\n    models: []\n";
      writeFileSync(fakeRepoMatrix, originalMatrix);
      writeFileSync(fakeHarnessYaml, originalYaml);

      // Codex cache + stale .codex/*.config.toml profile
      writeFileSync(
        join(home, ".codex", "models_cache.json"),
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.2-astra",
              visibility: "list",
              supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }],
            },
            {
              slug: "gpt-6.2-sol",
              visibility: "list",
              supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }],
            },
            {
              slug: "gpt-6.1-terra",
              visibility: "list",
              supported_reasoning_levels: [{ effort: "medium" }, { effort: "xhigh" }],
            },
            {
              slug: "gpt-6-luna",
              visibility: "list",
              supported_reasoning_levels: [{ effort: "xhigh" }],
            },
            { slug: "gpt-hidden", visibility: "hide" },
          ],
        }),
      );
      writeFileSync(join(home, ".codex", "work.config.toml"), 'model = "gpt-5.1-retired"\n');

      // Kimi config using section headers + inline table
      writeFileSync(
        join(home, ".kimi-code", "config.toml"),
        '[models."kimi-code/k3.1-pro"]\n"kimi-code/kimi-for-coding" = { active = true }\n"kimi-code/kimi-for-coding-highspeed" = { fast = true }\n',
      );

      let claudeProbed = false;
      const deps: Partial<SyncDeps> = {
        home,
        harnessRoot: fakeHarnessRoot,
        matrixPath: fakeRepoMatrix,
        overridesPath: join(configDir, "herdr-jev-models.json"),
        configDir,
        modelsLocalPath: resolveModelsLocalPath(configDir),
        listDir: (d) => (existsSync(d) ? ["models_cache.json", "work.config.toml"] : []),
        run: (cmd, args) => {
          if (cmd === "agy" && args[0] === "models") {
            return {
              ok: true,
              stdout: [
                "gemini-pro-orchestrator\tOrchestrator",
                "gemini-4-carbon-high\tCarbon High",
                "gemini-4-neon-xhigh\tNeon XHigh",
                "gemini-4-hydrogen-xhigh\tHydrogen XHigh",
              ].join("\n"),
              stderr: "",
            };
          }
          if (cmd === "opencode" && args[0] === "models") {
            // Simulate port conflict error; must fall back cleanly to ai-harness model-catalog
            return { ok: false, stdout: "", stderr: "Error: listen EADDRINUSE: address already in use" };
          }
          if (cmd === "ai-harness" && args[0] === "model-catalog") {
            const clientIdx = args.indexOf("--client");
            const client = clientIdx >= 0 ? args[clientIdx + 1] : "";
            if (client === "opencode") {
              return {
                ok: true,
                stdout: JSON.stringify({ models: [{ id: "opencode-go/gpt-6-luna" }, { id: "opencode-go/glm-5.3-flash" }] }),
                stderr: "",
              };
            }
            if (client === "claude") {
              return {
                ok: true,
                stdout: JSON.stringify({
                  models: [
                    { id: "claude-fable-5-2" },
                    { id: "claude-opus-5-5" },
                    { id: "claude-sonnet-5-5" },
                    { id: "claude-haiku-5-5" },
                  ],
                }),
                stderr: "",
              };
            }
          }
          if (cmd === "claude") {
            claudeProbed = true;
            return { ok: true, stdout: "ok", stderr: "" };
          }
          return { ok: false, stdout: "", stderr: "unavailable" };
        },
      };

      const classifiedCalls: string[] = [];
      const classify = async (client: string, modelId: string) => {
        classifiedCalls.push(`${client}/${modelId}`);
        return classifyModelOffline(client, modelId);
      };

      const first = await syncUserModels({ configDir, offline: true, classify }, deps);
      expect(first.applied).toBe(true);
      expect(first.status).toBe("synced");
      expect(claudeProbed).toBe(false);

      // Git repo files MUST remain untouched.
      expect(readFileSync(fakeRepoMatrix, "utf8")).toBe(originalMatrix);
      expect(readFileSync(fakeHarnessYaml, "utf8")).toBe(originalYaml);

      // models.local.json written with strict 0600 permissions inside 0700 dir.
      const localPath = resolveModelsLocalPath(configDir);
      expect(existsSync(localPath)).toBe(true);
      if (POSIX_MODES) expect(statSync(configDir).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(localPath).mode & 0o777).toBe(0o600);

      // OpenCode fell back cleanly without failing sync; Codex surfaced stale profile warning.
      const opencodeDisc = first.discoveries.find((d) => d.client === "opencode");
      expect(opencodeDisc?.ok).toBe(true);
      expect(opencodeDisc?.source).toBe("harness-catalog");
      expect(first.staleCodexProfiles).toEqual([{ file: "work.config.toml", model: "gpt-5.1-retired" }]);

      // 4-tier assignments populated cleanly.
      expect(first.catalog.clients.claude?.advisor?.model).toBe("claude-fable-5-2");
      expect(first.catalog.clients.claude?.advisor?.defaultEffort).toBe("max");
      expect(first.catalog.clients.claude?.reviewer?.model).toBe("claude-opus-5-5");
      expect(first.catalog.clients.claude?.implementer?.model).toBe("claude-sonnet-5-5");
      expect(first.catalog.clients.claude?.bulk?.model).toBe("claude-haiku-5-5");
      expect(first.catalog.clients.codex?.advisor?.model).toBe("gpt-6.2-astra");
      expect(first.catalog.clients.codex?.bulk?.model).toBe("gpt-6-luna");
      expect(first.catalog.clients.antigravity?.advisor?.model).toBe("gemini-pro-orchestrator");
      expect(first.catalog.clients.kimi?.advisor?.model).toBe("kimi-code/k3.1-pro");
      expect(classifiedCalls.length).toBeGreaterThan(0);

      // Second sync with identical live discovery MUST reuse cached classifications (0 new classify calls!).
      classifiedCalls.length = 0;
      const second = await syncUserModels({ configDir, offline: true, classify }, deps);
      expect(classifiedCalls).toEqual([]);
      expect(second.newlyClassified).toEqual([]);

      // If OpenCode catalog is ALSO unavailable later, cached models.local.json keeps it alive.
      const cachedRun = deps.run!;
      deps.run = (cmd, args, timeout) => {
        if (cmd === "ai-harness" && args.includes("opencode")) return { ok: false, stdout: "", stderr: "down" };
        return cachedRun(cmd, args, timeout);
      };
      const third = await syncUserModels({ configDir, offline: true, classify, clients: ["opencode"] }, deps);
      expect(third.discoveries[0]?.ok).toBe(true);
      expect(third.discoveries[0]?.source).toBe("cache");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stays strictly read-only toward routing.json and surfaces stalePins warnings", async () => {
    const root = mkdtempSync(join(tmpdir(), "jev-sync-pins-"));
    try {
      const home = join(root, "home");
      const configDir = join(root, "config");
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        join(home, ".codex", "models_cache.json"),
        JSON.stringify({
          models: [{ slug: "gpt-6-luna", visibility: "list", supported_reasoning_levels: [{ effort: "xhigh" }] }],
        }),
      );

      // User sets one live pin and one stale pin in routing.json.
      setPin("claude.implementer", { client: "codex", model: "gpt-6-luna", effort: "xhigh" }, configDir);
      setPin("claude.reviewer", { client: "codex", model: "gpt-5-retired", effort: "high", fallback: "strict" }, configDir);
      const routingPath = resolveRoutingConfigPath(configDir);
      const routingBefore = readFileSync(routingPath, "utf8");

      const deps: Partial<SyncDeps> = {
        home,
        harnessRoot: "",
        matrixPath: join(root, "unused-matrix.json"),
        overridesPath: join(configDir, "herdr-jev-models.json"),
        configDir,
        modelsLocalPath: resolveModelsLocalPath(configDir),
        run: () => ({ ok: false, stdout: "", stderr: "unused" }),
      };

      const report = await syncUserModels({ configDir, offline: true, clients: ["codex"] }, deps);

      // routing.json MUST be byte-for-byte unchanged!
      expect(readFileSync(routingPath, "utf8")).toBe(routingBefore);
      expect(loadRoutingConfig(configDir).pins["claude.reviewer"]?.model).toBe("gpt-5-retired");

      // Only the stale pin is reported in stalePins.
      expect(report.stalePins).toEqual([
        {
          key: "claude.reviewer",
          client: "codex",
          model: "gpt-5-retired",
          reason: "pin_not_in_live_discovery",
        },
      ]);
      const formatted = formatUserSyncReport(report);
      expect(formatted).toContain("stale pin claude.reviewer -> codex/gpt-5-retired");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not persist models.local.json when repo validation fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "jev-sync-repo-invalid-"));
    try {
      const home = join(root, "home");
      const configDir = join(root, "config");
      const harnessRoot = join(root, "harness");
      const matrixPath = join(root, "models.json");
      const localPath = join(configDir, "models.local.json");
      mkdirSync(join(home, ".codex"), { recursive: true });
      mkdirSync(harnessRoot, { recursive: true });
      mkdirSync(configDir, { recursive: true });

      const harnessYaml = "clients:\n  codex: { enabled: true }\nmodels:\n  codex:\n    models: []\n";
      writeFileSync(join(harnessRoot, "harness.yml"), harnessYaml);
      writeFileSync(matrixPath, JSON.stringify({ updatedAt: "2026-01-01T00:00:00Z", clients: {} }));
      writeFileSync(
        join(home, ".codex", "models_cache.json"),
        JSON.stringify({ models: [{ slug: "gpt-6-luna", visibility: "list", supported_reasoning_levels: [{ effort: "xhigh" }] }] }),
      );
      const localBefore = `${JSON.stringify({ schemaVersion: 1, updatedAt: "2026-01-01T00:00:00Z", clients: {}, discovered: {}, classified: {} }, null, 2)}\n`;
      writeFileSync(localPath, localBefore);

      const deps: Partial<SyncDeps> = {
        home,
        harnessRoot,
        matrixPath,
        overridesPath: join(configDir, "herdr-jev-models.json"),
        configDir,
        modelsLocalPath: localPath,
        read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
        write: (path, text) => writeFileSync(path, text),
        run: (cmd) =>
          cmd === "ai-harness"
            ? { ok: false, stdout: "", stderr: "invalid configuration" }
            : { ok: false, stdout: "", stderr: "unused" },
      };

      const report = await syncUserModels(
        { updateRepo: true, offline: true, clients: ["codex"], configDir, now: "2026-12-13T00:00:00.000Z" },
        deps,
      );

      expect(report.status).toBe("validation_failed");
      expect(readFileSync(localPath, "utf8")).toBe(localBefore);
      expect(report.applied).toBe(false);
      const formatted = formatUserSyncReport(report);
      expect(formatted).toContain("not updated (repo validation failed)");
      expect(formatted).not.toContain("dry run");
      expect(readFileSync(join(harnessRoot, "harness.yml"), "utf8")).toBe(harnessYaml);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
