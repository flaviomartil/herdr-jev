import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setInstalledClientsScanner } from "../src/config/quota-health.js";
import { parseCrossHarnessConfig, resolveDelegatedClient } from "../src/delegation/cross-harness.js";

let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "herdr-jev-installed-cfg-"));
});

afterEach(() => {
  setInstalledClientsScanner(null);
  rmSync(configDir, { recursive: true, force: true });
});

describe("resolveDelegatedClient honors installed clients", () => {
  const config = parseCrossHarnessConfig("auto");

  it("auto mode with only claude installed returns claude and is not delegated", () => {
    setInstalledClientsScanner(() => ["claude"]);
    for (const role of ["implementer", "reviewer", "researcher"] as const) {
      const target = resolveDelegatedClient("claude", role, { config, configDir });
      expect(target.client).toBe("claude");
      expect(target.delegated).toBe(false);
    }
  });

  it("auto mode with claude and codex installed still sends implementer to codex", () => {
    setInstalledClientsScanner(() => ["claude", "codex"]);
    const target = resolveDelegatedClient("claude", "implementer", { config, configDir });
    expect(target.client).toBe("codex");
    expect(target.delegated).toBe(true);
  });

  it("cascades only over installed clients when the recommended one is missing", () => {
    const target = resolveDelegatedClient("claude", "reviewer", {
      config,
      configDir,
      installedClients: ["claude", "codex"],
    });
    expect(target.client).toBe("codex");
    expect(target.delegated).toBe(true);
  });

  it("an explicit installedClients option overrides the scanner", () => {
    setInstalledClientsScanner(() => ["claude", "codex"]);
    const target = resolveDelegatedClient("claude", "implementer", {
      config,
      configDir,
      installedClients: ["claude"],
    });
    expect(target.client).toBe("claude");
    expect(target.delegated).toBe(false);
  });

  it("treats an empty scan as unknown and keeps unfiltered routing", () => {
    setInstalledClientsScanner(() => []);
    const target = resolveDelegatedClient("claude", "implementer", { config, configDir });
    expect(target.client).toBe("codex");
    expect(target.delegated).toBe(true);
  });

  it("treats a throwing scan as unknown and keeps unfiltered routing", () => {
    setInstalledClientsScanner(() => {
      throw new Error("scan failed");
    });
    const target = resolveDelegatedClient("claude", "implementer", { config, configDir });
    expect(target.client).toBe("codex");
    expect(target.delegated).toBe(true);
  });
});
