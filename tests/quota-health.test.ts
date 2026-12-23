import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPin } from "../src/config/pins.js";
import {
  clientTierHealth,
  clientTierHealthDetail,
  defaultInstalledClients,
  INSTALLED_CLIENTS_CACHE_TTL_MS,
  setInstalledClientsScanner,
  readClaudeUsageQuota,
  readCodexUsageHealth,
  resolveTierTarget,
} from "../src/config/quota-health.js";
import { availableDelegationClients, parseCrossHarnessConfig, resolveDelegatedClient } from "../src/delegation/cross-harness.js";
import { Health } from "../src/failover/health.js";
import { parseChain } from "../src/failover/failover.js";
import { classify } from "../src/failover/outcome/index.js";

let configDir: string;
let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "herdr-jev-qh-cfg-"));
  stateDir = mkdtempSync(join(tmpdir(), "herdr-jev-qh-state-"));
  setEnv("HERDR_JEV_CONFIG_DIR", configDir);
  setEnv("HERDR_JEV_STATE_DIR", stateDir);
  setEnv("HERDR_JEV_HEALTH_DIR", stateDir);
  setEnv("HERDR_JEV_CROSS_HARNESS", undefined);
  setEnv("HERDR_JEV_EXCLUDE_CLIENTS", undefined);
  setEnv("HERDR_JEV_ENABLE_OPENCODE", undefined);
});

afterEach(() => {
  setInstalledClientsScanner(null);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  rmSync(configDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("unified quota-health & equivalent-tier cross-harness failover", () => {
  it("reads live Claude usage-claude.json as healthy, tight (>=90%), exhausted (100%), and ignores stale data", () => {
    const now = 1_760_000_000_000;
    const claudeFile = join(stateDir, "usage-claude.json");

    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 10_000, limits: [{ kind: "five_hour", percentUsed: 45 }] }),
    );
    expect(readClaudeUsageQuota({ claudeUsagePath: claudeFile, now: () => now }).status).toBe("healthy");

    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 10_000, limits: [{ kind: "five_hour", percentUsed: 92 }] }),
    );
    expect(readClaudeUsageQuota({ claudeUsagePath: claudeFile, now: () => now }).status).toBe("tight");

    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 10_000, limits: [{ kind: "five_hour", percentUsed: 100 }] }),
    );
    expect(readClaudeUsageQuota({ claudeUsagePath: claudeFile, now: () => now }).status).toBe("exhausted");

    // Stale (>15m old) resets to healthy
    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 20 * 60_000, limits: [{ kind: "five_hour", percentUsed: 100 }] }),
    );
    expect(readClaudeUsageQuota({ claudeUsagePath: claudeFile, now: () => now }).status).toBe("healthy");
  });

  it("reads live Codex codex-app-server.json for tight and exhausted account windows", () => {
    const now = 1_760_000_000_000;
    const codexFile = join(stateDir, "codex-app-server.json");

    writeFileSync(
      codexFile,
      JSON.stringify({
        account_id: "acct-1",
        fetched_at_unix: Math.floor((now - 5_000) / 1000),
        windows: [{ remaining_percent: 8, resets_at: Math.floor((now + 3_600_000) / 1000) }],
      }),
    );
    expect(readCodexUsageHealth({ codexUsagePath: codexFile, now: () => now }).status).toBe("tight");

    writeFileSync(
      codexFile,
      JSON.stringify({
        account_id: "acct-1",
        fetched_at_unix: Math.floor((now - 5_000) / 1000),
        windows: [{ remaining_percent: 0, resets_at: Math.floor((now + 3_600_000) / 1000) }],
      }),
    );
    expect(readCodexUsageHealth({ codexUsagePath: codexFile, now: () => now }).status).toBe("exhausted");
  });

  it("keeps a stale exhausted reading until its reset time, and only then lets staleness win", () => {
    const now = 1_760_000_000_000;
    const codexFile = join(stateDir, "codex-app-server.json");
    const writeCodex = (ageMs: number, remaining: number, resetInMs?: number) =>
      writeFileSync(
        codexFile,
        JSON.stringify({
          account_id: "acct-1",
          fetched_at_unix: Math.floor((now - ageMs) / 1000),
          windows: [
            {
              remaining_percent: remaining,
              ...(resetInMs === undefined ? {} : { resets_at: Math.floor((now + resetInMs) / 1000) }),
            },
          ],
        }),
      );
    const codex = () => readCodexUsageHealth({ codexUsagePath: codexFile, now: () => now });

    writeCodex(10 * 60_000, 0, 3 * 3_600_000);
    expect(codex().status).toBe("exhausted");
    expect(codex().resetAt).toBe(Math.floor((now + 3 * 3_600_000) / 1000) * 1000);

    writeCodex(10 * 60_000, 0, -60_000);
    expect(codex().status).toBe("healthy");

    writeCodex(10 * 60_000, 0);
    expect(codex().status).toBe("healthy");

    writeCodex(10 * 60_000, 5, 3 * 3_600_000);
    expect(codex().status).toBe("healthy");

    const claudeFile = join(stateDir, "usage-claude.json");
    const claude = () => readClaudeUsageQuota({ claudeUsagePath: claudeFile, now: () => now });
    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 60 * 60_000, limits: [{ kind: "seven_day", percentUsed: 100, resetsAt: now + 86_400_000 }] }),
    );
    expect(claude().status).toBe("exhausted");

    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 60 * 60_000, limits: [{ kind: "seven_day", percentUsed: 100, resetsAt: now - 1_000 }] }),
    );
    expect(claude().status).toBe("healthy");

    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 60 * 60_000, limits: [{ kind: "seven_day", percentUsed: 95, resetsAt: now + 86_400_000 }] }),
    );
    expect(claude().status).toBe("healthy");
  });

  it("treats a missing usage file as healthy", () => {
    const missing = join(stateDir, "does-not-exist.json");
    expect(readClaudeUsageQuota({ claudeUsagePath: missing }).status).toBe("healthy");
    expect(readCodexUsageHealth({ codexUsagePath: missing }).status).toBe("healthy");
  });

  it("fails over claude implementer to equivalent codex implementer when Claude quota is exhausted", () => {
    const now = 1_760_000_000_000;
    const claudeFile = join(stateDir, "usage-claude.json");
    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 5_000, limits: [{ kind: "five_hour", percentUsed: 100 }] }),
    );

    const target = resolveTierTarget("claude", "implementer", {
      configDir,
      stateDir,
      claudeUsagePath: claudeFile,
      now: () => now,
      installedClients: ["claude", "codex", "antigravity"],
    });
    expect(target.client).toBe("codex");
    expect(target.model).toBe("gpt-6.1-terra");
    expect(target.effort).toBe("xhigh");
    expect(target.delegated).toBe(true);
    expect(target.fallbackReason).toContain("claude_exhausted");
  });

  it("overflows tight Claude bulk tier (>=90%) to healthy Codex bulk tier (gpt-6-luna xhigh)", () => {
    const now = 1_760_000_000_000;
    const claudeFile = join(stateDir, "usage-claude.json");
    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 5_000, limits: [{ kind: "seven_day", percentUsed: 94 }] }),
    );

    const target = resolveTierTarget("claude", "bulk", {
      configDir,
      stateDir,
      claudeUsagePath: claudeFile,
      now: () => now,
      installedClients: ["claude", "codex", "antigravity"],
    });
    expect(target.client).toBe("codex");
    expect(target.model).toBe("gpt-6-luna");
    expect(target.effort).toBe("xhigh");
    expect(target.fallbackReason).toContain("claude_tight");
  });

  it("keeps an implementer on claude at 95% usage when only claude is installed", () => {
    const now = 1_760_000_000_000;
    const claudeFile = join(stateDir, "usage-claude.json");
    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 5_000, limits: [{ kind: "seven_day", percentUsed: 95 }] }),
    );
    setInstalledClientsScanner(() => ["claude"]);

    const target = resolveTierTarget("claude", "implementer", {
      configDir,
      stateDir,
      claudeUsagePath: claudeFile,
      now: () => now,
    });
    expect(target.client).toBe("claude");
    expect(target.delegated).toBe(false);
    expect(target.fallbackReason).toContain("no_healthy_peer_available");

    setInstalledClientsScanner(() => ["claude", "codex"]);
    const withCodex = resolveTierTarget("claude", "implementer", {
      configDir,
      stateDir,
      claudeUsagePath: claudeFile,
      now: () => now,
    });
    expect(withCodex.client).toBe("codex");
    expect(withCodex.delegated).toBe(true);
  });

  it("treats an empty or throwing installed scan as unknown for peer selection", () => {
    const now = 1_760_000_000_000;
    const claudeFile = join(stateDir, "usage-claude.json");
    writeFileSync(
      claudeFile,
      JSON.stringify({ updatedAt: now - 5_000, limits: [{ kind: "seven_day", percentUsed: 95 }] }),
    );
    for (const scanner of [() => [] as const, () => { throw new Error("scan failed"); }]) {
      setInstalledClientsScanner(scanner);
      expect(defaultInstalledClients()).toBeUndefined();
      const target = resolveTierTarget("claude", "implementer", {
        configDir,
        stateDir,
        claudeUsagePath: claudeFile,
        now: () => now,
      });
      expect(target.client).toBe("codex");
    }
  });

  it("rescans installed clients after the cache lifetime", () => {
    let clock = 1_000;
    let calls = 0;
    setInstalledClientsScanner(() => {
      calls++;
      return ["claude"];
    }, () => clock);
    defaultInstalledClients();
    defaultInstalledClients();
    expect(calls).toBe(1);
    clock += INSTALLED_CLIENTS_CACHE_TTL_MS - 1;
    defaultInstalledClients();
    expect(calls).toBe(1);
    clock += 1;
    defaultInstalledClients();
    expect(calls).toBe(2);
  });

  it("respects health.json lockouts per tier without blocking healthy tiers on the same harness", () => {
    const now = Date.now();
    const health = new Health({ env: { ...process.env, HERDR_JEV_HEALTH_DIR: stateDir }, now: () => now });
    // Lock all codex reviewer models only
    health.lock("codex/gpt-6.2-sol", "quota", now + 3_600_000);
    health.lock("codex/gpt-6.1-sol", "quota", now + 3_600_000);

    expect(clientTierHealth("codex", "reviewer", { configDir, stateDir, health, now: () => now })).toBe("exhausted");
    expect(clientTierHealth("codex", "implementer", { configDir, stateDir, health, now: () => now })).toBe("healthy");

    // Per-tier availableDelegationClients keeps codex for implementer even when reviewer is locked
    const cfg = parseCrossHarnessConfig("claude:codex,antigravity");
    expect(availableDelegationClients("claude", cfg, "implementer")).toContain("codex");
    expect(availableDelegationClients("claude", cfg, "reviewer")).not.toContain("codex");
  });

  it("cascades auto-fallback pin when pinned model is locked in health.json, and holds strict pin", () => {
    const now = 1_760_000_000_000;
    const health = new Health({ env: { ...process.env, HERDR_JEV_HEALTH_DIR: stateDir }, now: () => now });
    health.lock("codex/*", "quota", now + 3_600_000);

    setPin("claude.implementer", { client: "codex", model: "luna", effort: "xhigh", fallback: "auto" }, configDir);
    const autoTarget = resolveTierTarget("claude", "implementer", {
      configDir,
      stateDir,
      health,
      now: () => now,
      installedClients: ["claude", "codex", "antigravity"],
    });
    expect(autoTarget.client).toBe("claude");
    expect(autoTarget.model).toBe("claude-sonnet-5-5");
    expect(autoTarget.fallbackReason).toContain("pin_exhausted");

    setPin("claude.implementer", { client: "codex", model: "luna", effort: "xhigh", fallback: "strict" }, configDir);
    const strictTarget = resolveTierTarget("claude", "implementer", {
      configDir,
      stateDir,
      health,
      now: () => now,
      installedClients: ["claude", "codex", "antigravity"],
    });
    expect(strictTarget.client).toBe("codex");
    expect(strictTarget.model).toBe("gpt-6-luna");
    expect(strictTarget.allExhausted).toBe(true);
    expect(strictTarget.fallbackReason).toContain("strict_pin_exhausted");
  });

  it("honors manual quota circuit breakers from the provided configDir", () => {
    const envConfigDir = mkdtempSync(join(tmpdir(), "herdr-jev-qh-envcfg-"));
    setEnv("HERDR_JEV_CONFIG_DIR", envConfigDir);
    try {
      setPin("claude.implementer", { client: "claude", model: "claude-sonnet-5-5", effort: "high", fallback: "strict" }, configDir);
      writeFileSync(
        join(configDir, "herdr-jev-quotas.json"),
        JSON.stringify([
          {
            client: "claude",
            model: "claude-sonnet-5-5",
            exhaustedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ]),
      );

      const target = resolveTierTarget("claude", "implementer", { configDir, stateDir });
      expect(target.health).toBe("exhausted");
      expect(target.allExhausted).toBe(true);
    } finally {
      rmSync(envConfigDir, { recursive: true, force: true });
    }
  });

  it("falls back to the next model when the primary has a circuit breaker in the provided configDir", () => {
    const envConfigDir = mkdtempSync(join(tmpdir(), "herdr-jev-qh-envcfg-"));
    setEnv("HERDR_JEV_CONFIG_DIR", envConfigDir);
    try {
      writeFileSync(
        join(configDir, "herdr-jev-quotas.json"),
        JSON.stringify([
          {
            client: "claude",
            model: "claude-sonnet-5-5",
            exhaustedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ]),
      );

      const target = resolveTierTarget("claude", "implementer", {
        configDir,
        stateDir,
        crossHarnessMode: "disabled",
      });
      expect(target.model).toBe("claude-haiku-5-5");
      expect(target.fallbackReason).toContain("same_client_fallback");
    } finally {
      rmSync(envConfigDir, { recursive: true, force: true });
    }
  });

  it("supports kimi and opencode in failover parseChain and outcome classifiers", () => {
    const chain = parseChain("codex/gpt-6-luna,kimi/kimi-code/kimi-for-coding,opencode/opencode-go/gpt-6-luna");
    expect(chain).toEqual([
      { cli: "codex", model: "gpt-6-luna" },
      { cli: "kimi", model: "kimi-code/kimi-for-coding" },
      { cli: "opencode", model: "opencode-go/gpt-6-luna" },
    ]);

    expect(classify("kimi", { code: 1, output: "HTTP 429 rate limit exceeded", now: 1000 }).kind).toBe("Transient");
    expect(classify("kimi", { code: 1, output: "insufficient_quota on account", now: 1000 }).kind).toBe("Quota");
    expect(classify("opencode", { code: 1, output: "401 unauthorized invalid api key", now: 1000 }).kind).toBe("Auth");
    expect(classify("opencode", { code: 0, output: "ok", now: 1000 }).kind).toBe("Success");
    expect(clientTierHealthDetail("kimi", "implementer", { configDir, stateDir }).status).toBe("healthy");
  });
});

it("uses the same mapped peers for implicit and explicit routes from an alias", () => {
  setEnv("HERDR_JEV_ALLOW_ALIASES", "1");
  setEnv("HERDR_JEV_ALIASES", JSON.stringify({ studio: "claude" }));
  const config = parseCrossHarnessConfig("claude:kimi");
  expect(resolveDelegatedClient("studio", "implementer", { config, configDir }).client).toBe("kimi");
  expect(resolveDelegatedClient("studio", "implementer", { config, configDir, explicitTarget: "kimi" }).client).toBe("kimi");
  expect(availableDelegationClients("studio", config)).toEqual(["kimi"]);
  const override = parseCrossHarnessConfig("claude:kimi;studio:codex");
  expect(availableDelegationClients("studio", override)).toEqual(["codex"]);
});

for (const mapping of ["claude:kimi;codex:studio", '{"claude":["kimi"],"codex":["studio"]}']) {
  it(`inherits peers when an alias is only a destination in ${mapping}`, () => {
    setEnv("HERDR_JEV_ALLOW_ALIASES", "1");
    setEnv("HERDR_JEV_ALIASES", JSON.stringify({ studio: "claude" }));
    const config = parseCrossHarnessConfig(mapping);
    expect(availableDelegationClients("studio", config)).toEqual(["kimi"]);
    expect(resolveDelegatedClient("studio", "implementer", { config, configDir }).client).toBe("kimi");
    expect(resolveDelegatedClient("studio", "implementer", { config, configDir, explicitTarget: "kimi" }).client).toBe("kimi");
    expect(resolveDelegatedClient("codex", "implementer", { config, configDir, explicitTarget: "studio" }).client).toBe("studio");
  });
}

it("honors explicit self-only alias mappings", () => {
  setEnv("HERDR_JEV_ALLOW_ALIASES", "1");
  setEnv("HERDR_JEV_ALIASES", JSON.stringify({ studio: "claude" }));
  for (const mapping of ["claude:kimi;codex:studio;studio:studio", '{"claude":["kimi"],"codex":["studio"],"studio":[]}']) {
    const config = parseCrossHarnessConfig(mapping);
    expect(availableDelegationClients("studio", config)).toEqual([]);
    expect(resolveDelegatedClient("studio", "implementer", { config, configDir, explicitTarget: "kimi" }).client).toBe("studio");
  }
});
