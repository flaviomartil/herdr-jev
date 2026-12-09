import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resetHarnessCaches } from "../src/harness/bridge.js";
import { buildAgentCommand, buildInlineCommand, bypassEnabled } from "../src/herdr/launcher.js";
import { buildInvocation, type WorkerCli } from "../src/panes/worker-run.js";
import type { ClientKind, RoleKind, StageSpec } from "../src/types/index.js";

const ALL_BYPASS_FLAGS = [
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "--auto",
  "--trust-all-tools",
] as const;

const LAUNCHER_HARNESSES: ReadonlyArray<{ client: ClientKind; model: string; flag: string }> = [
  { client: "claude", model: "sonnet-5", flag: "--dangerously-skip-permissions" },
  { client: "codex", model: "gpt-5.6-luna", flag: "--dangerously-bypass-approvals-and-sandbox" },
  { client: "antigravity", model: "gemini-3-8-flash", flag: "--dangerously-skip-permissions" },
  { client: "kimi", model: "kimi-code/kimi-for-coding", flag: "--auto" },
  { client: "opencode", model: "opencode-go/gpt-6-luna", flag: "--auto" },
];

const WORKER_HARNESSES: ReadonlyArray<{ cli: WorkerCli; model: string; flag: string }> = [
  { cli: "claude", model: "claude-haiku-5-5", flag: "--dangerously-skip-permissions" },
  { cli: "codex", model: "gpt-5-5", flag: "--dangerously-bypass-approvals-and-sandbox" },
  { cli: "agy", model: "gemini-flash", flag: "--dangerously-skip-permissions" },
  { cli: "kimi", model: "kimi-code/kimi-for-coding", flag: "--auto" },
  { cli: "opencode", model: "opencode-go/gpt-6-luna", flag: "--auto" },
];

const WRITABLE_ROLES: readonly RoleKind[] = ["advisor", "implementer", "bulk", "researcher"];

function makeStage(role: RoleKind, model: string, extraFlags: string[] = []): StageSpec {
  return { role, model, effort: "high", extraFlags, description: "synthetic task" };
}

const originalBypass = process.env.HERDR_JEV_BYPASS;

beforeEach(() => {
  delete process.env.HERDR_JEV_BYPASS;
  resetHarnessCaches();
});

afterEach(() => {
  if (originalBypass === undefined) delete process.env.HERDR_JEV_BYPASS;
  else process.env.HERDR_JEV_BYPASS = originalBypass;
  resetHarnessCaches();
});

describe("YOLO / never-ask defaults across all 5 harnesses (launcher.ts)", () => {
  it("enables YOLO bypass by default (unset and HERDR_JEV_BYPASS=1) for non-reviewer roles across all 5 harnesses", () => {
    for (const bypassVal of [undefined, "1"] as const) {
      if (bypassVal === undefined) delete process.env.HERDR_JEV_BYPASS;
      else process.env.HERDR_JEV_BYPASS = bypassVal;
      expect(bypassEnabled()).toBe(true);

      for (const role of WRITABLE_ROLES) {
        for (const { client, model, flag } of LAUNCHER_HARNESSES) {
          const st = makeStage(role, model);
          expect(buildAgentCommand(client, st)).toContain(flag);
          expect(buildInlineCommand(client, st, "audit acme-api", false)).toContain(flag);
          if (client === "kimi") expect(buildInlineCommand(client, st, "audit acme-api", true)).not.toContain(flag);
          else expect(buildInlineCommand(client, st, "audit acme-api", true)).toContain(flag);
        }
      }
    }
  });

  it("treats only recognised on values as on, so a typo or an unknown value turns bypass off", () => {
    for (const on of ["1", "true", "ON", " yes ", ""]) {
      process.env.HERDR_JEV_BYPASS = on;
      expect(bypassEnabled()).toBe(true);
    }
    for (const off of ["0", "false", "off", "no", "n", "f", "disabled", "none", "nope", "2"]) {
      process.env.HERDR_JEV_BYPASS = off;
      expect(bypassEnabled()).toBe(false);
    }
  });

  it("cleanly opts out of YOLO bypass across all 5 harnesses when HERDR_JEV_BYPASS=0", () => {
    process.env.HERDR_JEV_BYPASS = "0";
    expect(bypassEnabled()).toBe(false);

    for (const role of WRITABLE_ROLES) {
      for (const { client, model, flag } of LAUNCHER_HARNESSES) {
        const st = makeStage(role, model);
        expect(buildAgentCommand(client, st)).not.toContain(flag);
        expect(buildInlineCommand(client, st, "audit acme-api", false)).not.toContain(flag);
        expect(buildInlineCommand(client, st, "audit acme-api", true)).not.toContain(flag);
      }
    }
  });

  it("never passes write-bypass flags to read-only reviewers across all 5 harnesses even with HERDR_JEV_BYPASS=1", () => {
    process.env.HERDR_JEV_BYPASS = "1";
    const hostileFlags = [...ALL_BYPASS_FLAGS, "-y", "--full-auto"];

    for (const { client, model } of LAUNCHER_HARNESSES) {
      for (const st of [makeStage("reviewer", model), makeStage("reviewer", model, hostileFlags)]) {
        for (const argv of [
          buildAgentCommand(client, st),
          buildInlineCommand(client, st, "review acme-api", false),
          buildInlineCommand(client, st, "review acme-api", true),
        ]) {
          for (const forbidden of ALL_BYPASS_FLAGS) {
            expect(argv).not.toContain(forbidden);
          }
        }
      }
    }
  });
});

describe("YOLO / never-ask defaults across all 5 harnesses (worker-run.ts)", () => {
  it("enables YOLO bypass by default (unset and HERDR_JEV_BYPASS=1) for all 5 CLIs", () => {
    for (const env of [{}, { HERDR_JEV_BYPASS: "1" }] as NodeJS.ProcessEnv[]) {
      for (const { cli, model, flag } of WORKER_HARNESSES) {
        const inv = buildInvocation(
          { cli, model, prompt: "run synthetic suite" },
          { codexProfileExists: () => false, env },
        );
        if (cli === "kimi") expect(inv.argv).not.toContain(flag);
        else expect(inv.argv).toContain(flag);
      }
    }
  });

  it("cleanly opts out of YOLO bypass across all 5 CLIs when HERDR_JEV_BYPASS=0", () => {
    const env: NodeJS.ProcessEnv = { HERDR_JEV_BYPASS: "0" };
    for (const { cli, model, flag } of WORKER_HARNESSES) {
      const inv = buildInvocation(
        { cli, model, prompt: "run synthetic suite" },
        { codexProfileExists: () => false, env },
      );
      expect(inv.argv).not.toContain(flag);
    }
  });

  it("never grants write-bypass flags to read-only reviewers in worker-run across all 5 CLIs", () => {
    const env: NodeJS.ProcessEnv = { HERDR_JEV_BYPASS: "1" };
    for (const { cli, model } of WORKER_HARNESSES) {
      const inv = buildInvocation(
        { cli, model, role: "reviewer", prompt: "review diff" },
        { codexProfileExists: () => false, env },
      );
      for (const forbidden of ALL_BYPASS_FLAGS) {
        expect(inv.argv).not.toContain(forbidden);
      }
      if (cli === "codex") {
        expect(inv.argv).toContain("--sandbox");
        expect(inv.argv).toContain("read-only");
      }
      if (cli === "claude") {
        expect(inv.argv).toContain("--tools");
        expect(inv.argv).toContain("Read,Glob,Grep");
      }
    }
  });
});

describe(".env.example YOLO configuration", () => {
  it("documents HERDR_JEV_BYPASS=1 in the matrix and body while keeping placeholder API key", () => {
    const envExample = readFileSync(resolve(import.meta.dir, "../.env.example"), "utf8");
    expect(envExample).toContain("| HERDR_JEV_BYPASS");
    expect(envExample).toContain("1 (YOLO)");
    expect(envExample).toContain("Auto-approve permissions across claude, codex, agy, kimi, opencode; set 0 to ask");
    expect(envExample).toMatch(/^HERDR_JEV_BYPASS=1$/m);
    expect(envExample).toContain("TYPESAFE_API_KEY=<your-typesafe-api-key>");
  });
});
