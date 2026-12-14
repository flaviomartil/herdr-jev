import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgentCommand, buildInlineCommand, launchStageInHerdr, runAgentCaptured, runAgentInline } from "../src/herdr/launcher.js";
import { buildInvocation } from "../src/panes/worker-run.js";
import { BUILTIN_PRESETS, capabilityPresetStage, listCapabilityPresets, preflightCapabilityPreset, prepareCapabilityPresetLaunch, readCustomCapabilityPreset, resolveCapabilityPreset, writeCapabilityPreset, type CapabilityPreset } from "../src/routing/capability-presets.js";
import type { StageSpec } from "../src/types/index.js";

const preset: CapabilityPreset = { name: "custom", role: "advisor", effort: "high", permission: "ask", model: "test-model", tools: ["Read", "Grep"] };
const stage: StageSpec = { role: "advisor", model: "original-model", effort: "standard", extraFlags: [], description: "test" };
let dir: string;
let previous: string | undefined;
let previousState: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "capability-presets-"));
  previous = process.env.HERDR_JEV_CAPABILITY_PRESET;
  previousState = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = dir;
  delete process.env.HERDR_JEV_CAPABILITY_PRESET;
});

afterEach(() => {
  if (previous === undefined) delete process.env.HERDR_JEV_CAPABILITY_PRESET;
  else process.env.HERDR_JEV_CAPABILITY_PRESET = previous;
  if (previousState === undefined) delete process.env.HERDR_JEV_STATE_DIR;
  else process.env.HERDR_JEV_STATE_DIR = previousState;
  rmSync(dir, { recursive: true, force: true });
});

describe("capability presets", () => {
  test("round trips in requested state directory and ignores invalid files and builtin duplicates", () => {
    writeCapabilityPreset(preset, dir);
    const folder = join(dir, "capability-presets");
    writeFileSync(join(folder, "bad.json"), "{");
    writeFileSync(join(folder, "triage.json"), JSON.stringify({ ...preset, name: "triage" }));
    expect(readCustomCapabilityPreset("custom", dir)).toEqual(preset);
    expect(resolveCapabilityPreset("triage", dir)).toEqual(BUILTIN_PRESETS.triage);
    expect(listCapabilityPresets(dir).map((item) => item.name)).toEqual([...Object.keys(BUILTIN_PRESETS), "custom"]);
    expect(() => writeCapabilityPreset({ ...preset, name: "../escape" }, dir)).toThrow();
    expect(() => writeCapabilityPreset({ ...preset, name: "triage" }, dir)).toThrow();
    expect(readCustomCapabilityPreset("../escape", dir)).toBeNull();
  });

  test("write and read reject unsafe or unsupported stored presets", () => {
    for (const change of [{ permission: "auto" }, { env: { PATH: dir } }, { flags: ["--yolo"] }, { mcps: ["server"] }, { tools: ["Bash(*)"] }, { tools: new Array(2) }, { preflight: new Array(1) }, { client: "codex" }]) {
      expect(() => writeCapabilityPreset({ ...preset, ...change } as CapabilityPreset, dir)).toThrow();
    }
    writeCapabilityPreset(preset, dir);
    const folder = join(dir, "capability-presets");
    writeFileSync(join(folder, "planted.json"), JSON.stringify({ ...preset, name: "planted", permission: "auto" }));
    writeFileSync(join(folder, "planted-env.json"), JSON.stringify({ ...preset, name: "planted-env", env: { PATH: dir } }));
    writeFileSync(join(folder, "planted-codex.json"), JSON.stringify({ ...preset, name: "planted-codex", client: "codex" }));
    expect(readCustomCapabilityPreset("planted", dir)).toBeNull();
    expect(readCustomCapabilityPreset("planted-env", dir)).toBeNull();
    expect(readCustomCapabilityPreset("planted-codex", dir)).toBeNull();
    expect(resolveCapabilityPreset("planted", dir)).toBeNull();
    expect(listCapabilityPresets(dir).map((item) => item.name)).toEqual([...Object.keys(BUILTIN_PRESETS), "custom"]);
  });

  test("replaces a destination symlink without changing its target", () => {
    writeCapabilityPreset(preset, dir);
    const path = join(dir, "capability-presets", "custom.json");
    const target = join(dir, "target");
    writeFileSync(target, "unchanged");
    rmSync(path);
    symlinkSync(target, path);
    writeCapabilityPreset(preset, dir);
    expect(readFileSync(target, "utf8")).toBe("unchanged");
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readCustomCapabilityPreset("custom", dir)).toEqual(preset);
  });

  test("stage applies the same validation and model as launcher integration", () => {
    const result = capabilityPresetStage(preset, "claude");
    expect(result.model).toBe("test-model");
    expect(result.capabilityLaunch?.flags).toEqual(["--tools", "Read,Grep", "--permission-mode", "default", "--strict-mcp-config", "--disable-slash-commands"]);
    expect(() => capabilityPresetStage({ ...preset, flags: ["--example"] }, "claude")).toThrow();
  });

  test("preflight rejects missing executable, missing key and non-repository", () => {
    const original = process.env.PATH;
    process.env.PATH = dir;
    try {
      const outcome = preflightCapabilityPreset({ ...preset, client: "claude", model: "nonexistent-model-for-test", preflight: ["executable", "model_key", "git_root"] }, dir);
      expect(outcome.ok).toBe(false);
      expect(outcome.problems).toHaveLength(3);
    } finally { process.env.PATH = original; }
  });

  test("explicit preflight model key is checked", () => {
    process.env.HERDR_JEV_TEST_MODEL_KEY = "x";
    try { expect(preflightCapabilityPreset({ ...preset, preflight: ["model_key"] }).ok).toBe(true); }
    finally { delete process.env.HERDR_JEV_TEST_MODEL_KEY; }
  });

  test("model key does not fall back to implementer when model is absent", () => {
    const old = process.env.HERDR_JEV_IMPLEMENTER_KEY;
    process.env.HERDR_JEV_IMPLEMENTER_KEY = "x";
    try { expect(preflightCapabilityPreset({ ...preset, model: undefined, preflight: ["model_key"] }).ok).toBe(false); }
    finally { if (old === undefined) delete process.env.HERDR_JEV_IMPLEMENTER_KEY; else process.env.HERDR_JEV_IMPLEMENTER_KEY = old; }
  });

  test("all builtins run with Claude login, correct role, model and exact argv", () => {
    const bin = join(dir, "fake-claude");
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(bin, 0o700);
    const oldAlias = process.env.HERDR_JEV_ALLOW_ALIASES;
    const oldBin = process.env.HERDR_JEV_BIN_CLAUDE;
    const oldBypass = process.env.HERDR_JEV_BYPASS;
    process.env.HERDR_JEV_ALLOW_ALIASES = "1";
    process.env.HERDR_JEV_BIN_CLAUDE = bin;
    process.env.HERDR_JEV_BYPASS = "1";
    try {
      for (const item of Object.values(BUILTIN_PRESETS)) {
        expect(item.permission).toBe("ask");
        expect(item.preflight).toEqual(["git_root", "executable"]);
        const fromPreset = capabilityPresetStage(item, "claude");
        expect(fromPreset.role).toBe(item.role);
        expect(fromPreset.capabilityLaunch?.flags).toEqual(["--tools", item.tools!.join(","), "--permission-mode", "default", "--strict-mcp-config", "--disable-slash-commands"]);
        const source = { ...stage, role: item.role, model: "claude-opus-4-6[1m]" };
        const configured = prepareCapabilityPresetLaunch("claude", source, process.cwd(), item.name);
        const expected = ["-p", "task", "--model", source.model, "--effort", item.effort === "standard" ? "medium" : item.effort, "--tools", item.tools!.join(","), "--permission-mode", "default", "--strict-mcp-config", "--disable-slash-commands"];
        expect(buildInlineCommand("claude", configured, "task", true)).toEqual([bin, ...expected]);
        process.env.HERDR_JEV_CAPABILITY_PRESET = item.name;
        const result = runAgentCaptured({ client: "claude", stage: source, promptText: "task", cwd: process.cwd() });
        expect(result.ok).toBe(true);
        expect(result.output.trimEnd().split("\n")).toEqual(expected);
        delete process.env.HERDR_JEV_CAPABILITY_PRESET;
      }
      expect(capabilityPresetStage({ ...preset, model: "opus[1m]" }, "claude").model).toBe("opus[1m]");
    } finally {
      if (oldAlias === undefined) delete process.env.HERDR_JEV_ALLOW_ALIASES; else process.env.HERDR_JEV_ALLOW_ALIASES = oldAlias;
      if (oldBin === undefined) delete process.env.HERDR_JEV_BIN_CLAUDE; else process.env.HERDR_JEV_BIN_CLAUDE = oldBin;
      if (oldBypass === undefined) delete process.env.HERDR_JEV_BYPASS; else process.env.HERDR_JEV_BYPASS = oldBypass;
    }
  });

  test("opt-in applies model, effort and tools without bypass in interactive and captured commands", () => {
    writeCapabilityPreset(preset, dir);
    const configured = prepareCapabilityPresetLaunch("claude", stage, dir, "custom");
    for (const args of [buildAgentCommand("claude", configured), buildInlineCommand("claude", configured, "task", true)]) {
      expect(args).toContain("test-model");
      expect(args).toContain("high");
      expect(args).toContain("Read,Grep");
      expect(args).toContain("--permission-mode");
      expect(args).toContain("--strict-mcp-config");
      expect(args).toContain("--disable-slash-commands");
      expect(args).not.toContain("--mcp-config");
      expect(args).not.toContain("--dangerously-skip-permissions");
    }
    expect(prepareCapabilityPresetLaunch("claude", stage, dir)).toBe(stage);
  });

  test("captured launcher applies the environment preset to the spawned command", () => {
    const bin = join(dir, "fake-claude");
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(bin, 0o700);
    const oldAlias = process.env.HERDR_JEV_ALLOW_ALIASES;
    const oldBin = process.env.HERDR_JEV_BIN_CLAUDE;
    process.env.HERDR_JEV_ALLOW_ALIASES = "1";
    process.env.HERDR_JEV_BIN_CLAUDE = bin;
    process.env.HERDR_JEV_CAPABILITY_PRESET = "custom";
    try {
      writeCapabilityPreset({ ...preset, preflight: ["present", "executable"] }, dir);
      const result = runAgentCaptured({ client: "claude", stage, promptText: "task", cwd: dir });
      expect(result.ok).toBe(true);
      expect(result.output).toContain("test-model");
      expect(result.output).toContain("Read,Grep");
      expect(result.output).toContain("--permission-mode");
      expect(result.output).toContain("--strict-mcp-config");
      expect(result.output).toContain("--disable-slash-commands");
      expect(result.output).not.toContain("--mcp-config");
      expect(result.output).not.toContain("--dangerously-skip-permissions");
    } finally {
      if (oldAlias === undefined) delete process.env.HERDR_JEV_ALLOW_ALIASES; else process.env.HERDR_JEV_ALLOW_ALIASES = oldAlias;
      if (oldBin === undefined) delete process.env.HERDR_JEV_BIN_CLAUDE; else process.env.HERDR_JEV_BIN_CLAUDE = oldBin;
    }
  });

  test("rejects unsafe and unsupported requests before execution", () => {
    for (const change of [{ permission: "skip" }, { permission: "auto" }, { tools: ["Bash(*)"] }, { flags: ["--yolo"] }, { env: { PATH: dir } }, { mcps: [] }, { skills: [] }, { unknown: true }, { model: "--bad" }, { preflight: ["unknown"] }]) {
      expect(() => writeCapabilityPreset({ ...preset, ...change } as CapabilityPreset, dir)).toThrow();
      expect(() => capabilityPresetStage({ ...preset, ...change } as CapabilityPreset, "claude")).toThrow();
    }
    writeCapabilityPreset(preset, dir);
    expect(() => prepareCapabilityPresetLaunch("codex", stage, dir, "custom")).toThrow();
    expect(() => prepareCapabilityPresetLaunch("claude", { ...stage, role: "reviewer" }, dir, "custom")).toThrow();
    expect(() => prepareCapabilityPresetLaunch("claude", { ...stage, extraFlags: ["--dangerously-skip-permissions"] }, dir, "custom")).toThrow();
    expect(() => prepareCapabilityPresetLaunch("codex", { ...stage, client: "claude" }, dir, "custom")).toThrow("client");
    expect(() => capabilityPresetStage({ ...preset, client: "claude" }, "codex")).toThrow("client");
    expect(() => capabilityPresetStage(preset, "claude", "reviewer")).toThrow("role");
    for (const change of [{ flags: ["--yolo"] }, { env: { PATH: dir } }, { permission: "skip" }]) {
      expect(() => capabilityPresetStage({ ...preset, ...change } as CapabilityPreset, "claude")).toThrow();
    }
  });

  test("reviewer and reader reject write tools and retain read-only argv", () => {
    for (const role of ["reviewer", "reader"] as const) {
      for (const tool of ["Write", "Edit", "Bash"]) {
        expect(() => capabilityPresetStage({ ...preset, role, tools: ["Read", tool] }, "claude")).toThrow("Read-only");
      }
      const configured = capabilityPresetStage({ ...preset, role, tools: ["Read", "Glob", "Grep"] }, "claude");
      for (const args of [buildAgentCommand("claude", configured), buildInlineCommand("claude", configured, "task", true), buildInlineCommand("claude", configured, "task", false)]) {
        expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 6)).toEqual(["--tools", "Read,Glob,Grep", "--permission-mode", "default", "--strict-mcp-config", "--disable-slash-commands"]);
        expect(args).not.toContain("--mcp-config");
        expect(args).not.toContain("--dangerously-skip-permissions");
      }
    }
  });

  test("failed preflight blocks all launch paths before spawn", async () => {
    process.env.HERDR_JEV_CAPABILITY_PRESET = "custom";
    writeCapabilityPreset({ ...preset, preflight: ["present"] }, dir);
    const missing = join(dir, "missing");
    expect(runAgentCaptured({ client: "claude", stage, promptText: "task", cwd: missing }).error).toContain("preflight failed");
    const result = await launchStageInHerdr({ client: "claude", stage, handoffPrompt: "task", cwd: missing });
    expect(result.ok).toBe(false);
    expect(result.paneCreated).toBe(false);
    expect(result.error).toContain("preflight failed");
    process.env.HERDR_JEV_CAPABILITY_PRESET = "missing";
    expect(runAgentInline({ client: "claude", stage, promptText: "task" }).error).toContain("not found");
  });

  test("worker-run fails closed whenever a preset is set in its actual environment", () => {
    for (const cli of ["claude", "codex", "agy", "kimi", "opencode"] as const) {
      for (const name of ["custom", "", "missing"]) {
        expect(() => buildInvocation({ cli, model: "test-model", prompt: "task", bypass: true }, { env: { HERDR_JEV_CAPABILITY_PRESET: name } })).toThrow("unsupported in worker-run");
      }
    }
    process.env.HERDR_JEV_CAPABILITY_PRESET = "custom";
    expect(() => buildInvocation({ cli: "claude", model: "test-model", prompt: "task" })).toThrow("unsupported in worker-run");
    expect(buildInvocation({ cli: "claude", model: "test-model", prompt: "task", bypass: false }, { env: {} }).argv).toContain("claude");
  });
});
