import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canRunModel, capableClients, listsModelExactly, modelFit, namedAfterFamily } from "../src/config/model-owner.js";

let configDir: string;
let savedConfigDir: string | undefined;

function discover(ids: Record<string, string[]>): void {
  const discovered = Object.fromEntries(Object.entries(ids).map(([client, list]) => [client, { ids: list }]));
  writeFileSync(join(configDir, "models.local.json"), JSON.stringify({ schemaVersion: 1, updatedAt: "2026-12-23T00:00:00.000Z", clients: {}, discovered }));
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "jev-model-owner-"));
  savedConfigDir = process.env.HERDR_JEV_CONFIG_DIR;
  process.env.HERDR_JEV_CONFIG_DIR = configDir;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.HERDR_JEV_CONFIG_DIR;
  else process.env.HERDR_JEV_CONFIG_DIR = savedConfigDir;
  rmSync(configDir, { recursive: true, force: true });
});

describe("modelFit by listed id", () => {
  it("a CLI runs the ids its catalog lists, shared ids included", () => {
    expect(modelFit("codex", "gpt-6.2-sol")).toBe("yes");
    expect(modelFit("claude", "gpt-6.2-sol")).toBe("no");
    expect(modelFit("claude", "claude-opus-5-5")).toBe("yes");
    expect(modelFit("antigravity", "claude-opus-5-5")).toBe("yes");
    expect(modelFit("codex", "claude-opus-5-5")).toBe("no");
    expect(modelFit("opencode", "opencode-go/gpt-6-luna")).toBe("yes");
    expect(modelFit("kimi", "kimi-code/k3")).toBe("yes");
  });

  it("a family alias counts as the id it stands for", () => {
    expect(modelFit("claude", "opus")).toBe("yes");
    expect(modelFit("codex", "opus")).toBe("no");
    expect(modelFit("codex", "luna")).toBe("yes");
    expect(modelFit("antigravity", "neon")).toBe("yes");
  });

  it("a discovered id is run by the CLI that discovered it", () => {
    discover({ kimi: ["kimi-code/k4-preview"] });
    expect(modelFit("kimi", "kimi-code/k4-preview")).toBe("yes");
    expect(modelFit("opencode", "kimi-code/k4-preview")).toBe("no");
  });

  it("surrounding whitespace is ignored", () => {
    expect(modelFit("codex", "  gpt-6.2-sol  ")).toBe("yes");
  });
});

describe("modelFit by family", () => {
  it("an id of a family a CLI lists is run by that CLI", () => {
    expect(modelFit("claude", "claude-opus-5-6")).toBe("yes");
    expect(modelFit("antigravity", "claude-opus-5-6")).toBe("unknown");
    expect(modelFit("antigravity", "claude-sonnet-5-5")).toBe("unknown");
    expect(canRunModel("antigravity", "claude-opus-5-6")).toBe(true);
    expect(modelFit("codex", "claude-opus-5-6")).toBe("no");
    expect(modelFit("codex", "gpt-9-nova")).toBe("yes");
    expect(modelFit("claude", "gpt-9-nova")).toBe("no");
    expect(modelFit("antigravity", "gemini-5-neon")).toBe("yes");
    expect(modelFit("kimi", "kimi-code/k9")).toBe("yes");
    expect(modelFit("opencode", "opencode-go/zeta")).toBe("yes");
    expect(modelFit("opencode", "gpt-6.2-sol")).toBe("no");
  });

  it("an id of no listed family is run by none of the cataloged CLIs", () => {
    for (const client of ["claude", "codex", "antigravity", "opencode", "kimi"]) {
      expect(modelFit(client, "exact-agy-model")).toBe("no");
      expect(modelFit(client, "mystery")).toBe("no");
    }
  });

  it("gpt-oss ids a CLI discovered never widen its families", () => {
    discover({ antigravity: ["gpt-oss-120b-medium"] });
    expect(modelFit("antigravity", "gpt-oss-120b-medium")).toBe("yes");
    expect(modelFit("antigravity", "gpt-6.3-sol")).toBe("no");
    expect(modelFit("codex", "gpt-6.3-sol")).toBe("yes");
  });

  it("a gpt-oss id is only ever matched by its exact listing", () => {
    expect(modelFit("codex", "gpt-oss-120b")).toBe("no");
    expect(modelFit("antigravity", "gpt-oss-120b")).toBe("no");
    expect(modelFit("antigravity", "GPT-OSS-20B")).toBe("no");
  });

  it("an id only another CLI discovered is still run by the CLI of its family", () => {
    discover({ antigravity: ["claude-sonnet-4-6"] });
    expect(modelFit("claude", "claude-sonnet-4-6")).toBe("yes");
    expect(modelFit("antigravity", "claude-sonnet-4-6")).toBe("yes");
  });

  it("a source alias counts as its base CLI", () => {
    process.env.HERDR_JEV_ALLOW_ALIASES = "1";
    process.env.HERDR_JEV_ALIAS_STUDIO = "claude";
    try {
      expect(modelFit("studio", "claude-opus-5-6")).toBe("yes");
      expect(modelFit("studio", "gpt-6.2-sol")).toBe("no");
    } finally {
      delete process.env.HERDR_JEV_ALLOW_ALIASES;
      delete process.env.HERDR_JEV_ALIAS_STUDIO;
    }
  });
});

describe("modelFit for CLIs the catalog cannot speak for", () => {
  it("Kiro and Cursor are unknown for any id", () => {
    for (const client of ["kiro", "cursor"]) {
      for (const model of ["gpt-5", "claude-sonnet-4.5", "exact-agy-model", "gpt-oss-120b"]) {
        expect(modelFit(client, model)).toBe("unknown");
        expect(canRunModel(client, model)).toBe(true);
      }
    }
  });

  it("canRunModel is false only when the fit is no", () => {
    expect(canRunModel("claude", "gpt-6.2-sol")).toBe(false);
    expect(canRunModel("codex", "gpt-6.2-sol")).toBe(true);
  });
});

describe("capableClients", () => {
  it("lists the cataloged CLIs that list the id or its family, in catalog order", () => {
    expect(capableClients("gpt-6.2-sol")).toEqual(["codex"]);
    expect(capableClients("claude-opus-5-5")).toEqual(["claude", "antigravity"]);
    expect(capableClients("claude-opus-5-6")).toEqual(["claude", "antigravity"]);
    expect(capableClients("gemini-4-neon")).toEqual(["antigravity"]);
    expect(capableClients("opencode-go/gpt-6-luna")).toEqual(["opencode"]);
    expect(capableClients("kimi-code/k9")).toEqual(["kimi"]);
    expect(capableClients("luna")).toEqual(["codex"]);
    expect(capableClients("pro")).toEqual(["antigravity", "opencode", "kimi"]);
  });

  it("never lists Kiro or Cursor", () => {
    discover({ kiro: ["claude-sonnet-4.5", "kiro-auto"], cursor: ["gpt-5"] });
    expect(capableClients("claude-sonnet-4.5")).toEqual(["claude", "antigravity"]);
    expect(capableClients("kiro-auto")).toEqual([]);
    expect(capableClients("cursor-fast")).toEqual([]);
    expect(capableClients("gpt-5")).toEqual(["codex"]);
  });

  it("an exact listing and a family match are both counted", () => {
    discover({ kimi: ["claude-kimi-bridge"] });
    expect(capableClients("claude-kimi-bridge")).toEqual(["claude", "antigravity", "kimi"]);
  });

  it("an id of no family, a blank id and a gpt-oss id have no capable CLI", () => {
    expect(capableClients("exact-agy-model")).toEqual([]);
    expect(capableClients("gpt-oss-120b")).toEqual([]);
    expect(capableClients("")).toEqual([]);
    expect(capableClients("   ")).toEqual([]);
  });

  it("gpt-oss ids a CLI discovered do not make it capable of the gpt family", () => {
    discover({ antigravity: ["gpt-oss-120b-medium"] });
    expect(capableClients("gpt-6.3-sol")).toEqual(["codex"]);
    expect(capableClients("gpt-oss-120b-medium")).toEqual(["antigravity"]);
  });
});

describe("listsModelExactly", () => {
  it("is true only for an id the CLI lists, never for a family match", () => {
    expect(listsModelExactly("antigravity", "claude-opus-5-5")).toBe(true);
    expect(listsModelExactly("antigravity", "claude-opus-5-6")).toBe(false);
    expect(listsModelExactly("claude", "claude-opus-5-6")).toBe(false);
    expect(listsModelExactly("codex", "gpt-6.2-sol")).toBe(true);
    expect(listsModelExactly("codex", "gpt-6.3-sol")).toBe(false);
  });

  it("resolves aliases and ignores surrounding whitespace", () => {
    expect(listsModelExactly("claude", "opus")).toBe(true);
    expect(listsModelExactly("codex", "opus")).toBe(false);
    expect(listsModelExactly("codex", "  gpt-6.2-sol ")).toBe(true);
  });

  it("counts discovered and overridden ids, and is false for a blank id", () => {
    discover({ antigravity: ["claude-opus-5-6"] });
    writeFileSync(join(configDir, "routing.json"), JSON.stringify({ pins: {}, overrides: { "codex.reviewer": "gpt-6.3-sol" } }));
    expect(listsModelExactly("antigravity", "claude-opus-5-6")).toBe(true);
    expect(listsModelExactly("codex", "gpt-6.3-sol")).toBe(true);
    expect(listsModelExactly("codex", "  ")).toBe(false);
  });

  it("answers for Kiro and Cursor from their own listing, which may be empty", () => {
    expect(listsModelExactly("cursor", "cursor-fast")).toBe(true);
    expect(listsModelExactly("cursor", "gpt-5")).toBe(false);
    expect(listsModelExactly("kiro", "claude-sonnet-4.5")).toBe(false);
  });
});

describe("a family several CLIs list is only a definite fit for the CLI named after it", () => {
  it("exact listings stay definite for every CLI that has them", () => {
    expect(modelFit("antigravity", "claude-opus-5-5")).toBe("yes");
    expect(modelFit("claude", "claude-opus-5-5")).toBe("yes");
    discover({ antigravity: ["claude-opus-5-6"] });
    expect(modelFit("antigravity", "claude-opus-5-6")).toBe("yes");
  });

  it("a family only one CLI lists is definite for that CLI", () => {
    expect(modelFit("codex", "gpt-9-nova")).toBe("yes");
    expect(modelFit("kimi", "kimi-code/k9")).toBe("yes");
    expect(modelFit("antigravity", "gemini-5-neon")).toBe("yes");
  });

  it("a family-only match for a CLI that is not named after the family is unknown, and no for the rest", () => {
    expect(modelFit("claude", "claude-opus-5-6")).toBe("yes");
    expect(modelFit("antigravity", "claude-opus-5-6")).toBe("unknown");
    expect(modelFit("codex", "claude-opus-5-6")).toBe("no");
  });

  it("namedAfterFamily compares the CLI with the family of the id as that CLI resolves it", () => {
    expect(namedAfterFamily("claude", "claude-opus-5-6")).toBe(true);
    expect(namedAfterFamily("antigravity", "claude-opus-5-6")).toBe(false);
    expect(namedAfterFamily("claude", "opus")).toBe(true);
    expect(namedAfterFamily("codex", "gpt-9-nova")).toBe(false);
    expect(namedAfterFamily("codex", "gpt-oss-120b")).toBe(false);
    expect(namedAfterFamily("kimi", "kimi-code/k9")).toBe(true);
    discover({ antigravity: ["claude-opus-4-6-thinking"] });
    expect(namedAfterFamily("antigravity", "opus")).toBe(false);
    expect(namedAfterFamily("claude", "opus")).toBe(true);
  });
});

describe("a multi-vendor host only owns the ids it lists as typed", () => {
  const hostIds = ["bynara/gpt-6.2-sol", "amazon-bedrock/global.openai.gpt-6.2-sol", "bynara/claude-opus-5-6", "amazon-bedrock/us.anthropic.claude-opus-5-6"];

  it("a bare vendor id is not listed by the provider-qualified ids that end with it", () => {
    discover({ opencode: hostIds });
    expect(modelFit("opencode", "gpt-6.2-sol")).toBe("no");
    expect(modelFit("opencode", "claude-opus-5-6")).toBe("no");
    expect(listsModelExactly("opencode", "gpt-6.2-sol")).toBe(false);
    expect(listsModelExactly("opencode", "claude-opus-5-6")).toBe(false);
    expect(canRunModel("opencode", "gpt-6.2-sol")).toBe(false);
  });

  it("the provider-qualified id as typed is still listed", () => {
    discover({ opencode: hostIds });
    expect(modelFit("opencode", "bynara/gpt-6.2-sol")).toBe("yes");
    expect(listsModelExactly("opencode", "bynara/gpt-6.2-sol")).toBe(true);
    expect(capableClients("bynara/gpt-6.2-sol")).toEqual(["opencode"]);
    expect(modelFit("opencode", "opencode-go/zeta")).toBe("yes");
  });

  it("a declared alias of the host still counts", () => {
    discover({ opencode: hostIds });
    expect(modelFit("opencode", "fast")).toBe("yes");
    expect(listsModelExactly("opencode", "pro")).toBe(true);
    expect(capableClients("fast")).toContain("opencode");
  });

  it("the host is not a capable CLI for the ids its providers only wrap", () => {
    discover({ opencode: hostIds });
    expect(capableClients("gpt-6.2-sol")).toEqual(["codex"]);
    expect(capableClients("claude-opus-5-6")).toEqual(["claude", "antigravity"]);
  });

  it("a bare id the host lists is not a family the host holds, so it cannot make another CLI's fit unknown", () => {
    discover({ opencode: ["gpt-6.1-sol"] });
    expect(modelFit("opencode", "gpt-9-nova")).toBe("no");
    expect(modelFit("codex", "gpt-9-nova")).toBe("yes");
    expect(capableClients("gpt-9-nova")).toEqual(["codex"]);
  });

  it("a bare id the host lists exactly is still its own", () => {
    discover({ opencode: ["gpt-6.1-sol"] });
    expect(modelFit("opencode", "gpt-6.1-sol")).toBe("yes");
    expect(listsModelExactly("opencode", "gpt-6.1-sol")).toBe(true);
  });

  it("an id no single-vendor CLI can run still belongs to the host that lists it behind a provider", () => {
    discover({ opencode: ["opencode-go/glm-5.3-flash", "foo-1"] });
    expect(capableClients("glm-5.3-flash")).toEqual(["opencode"]);
    expect(modelFit("opencode", "glm-5.3-flash")).toBe("yes");
    expect(listsModelExactly("opencode", "glm-5.3-flash")).toBe(true);
    expect(capableClients("foo-2")).toEqual(["opencode"]);
    expect(modelFit("opencode", "foo-2")).toBe("yes");
    expect(capableClients("gpt-6.2-sol")).toEqual(["codex"]);
  });
});
