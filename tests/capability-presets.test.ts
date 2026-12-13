import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  BUILTIN_PRESETS,
  DEFAULT_CAPABILITY_PRESET,
  type CapabilityPreset,
  capabilityPresetStage,
  listCapabilityPresetFiles,
  listCapabilityPresets,
  preflightCapabilityPreset,
  readCustomCapabilityPreset,
  resolveCapabilityPreset,
  writeCapabilityPreset,
} from "../src/routing/capability-presets.js";

const preset: CapabilityPreset = {
  name: "triage",
  role: "advisor",
  effort: "standard",
  permission: "ask",
  tools: ["Read", "Glob", "Grep"],
};

describe("capability presets", () => {
  test("default preset is triage and builtin has the expected names", () => {
    expect(DEFAULT_CAPABILITY_PRESET).toBe("triage");
    for (const name of ["triage", "implementer", "reviewer", "researcher", "fast"]) {
      expect(BUILTIN_PRESETS[name]).toBeTruthy();
    }
  });

  test("capabilityPresetStage returns a StageSpec with launch config", () => {
    const spec = capabilityPresetStage(preset, "claude", "advisor");
    expect(spec.role).toBe("advisor");
    expect(spec.effort).toBe("standard");
    expect(spec.capabilityLaunch).toBeTruthy();
    expect(Array.isArray(spec.capabilityLaunch!.flags)).toBe(true);
  });

  test("listCapabilityPresets merges builtin + custom", () => {
    writeCapabilityPreset(preset);
    try {
      const all = listCapabilityPresets();
      const names = new Set(all.map((p) => p.name));
      expect(names.has("triage")).toBe(true);
    } finally {
      listCapabilityPresetFiles().forEach((f) => rmSync(f, { force: true }));
    }
  });

  test("custom preset round-trips through disk", () => {
    writeCapabilityPreset(preset);
    try {
      const loaded = readCustomCapabilityPreset("triage");
      expect(loaded).toBeTruthy();
      expect(loaded?.model).toBe(preset.model);
      expect(loaded?.tools).toEqual(["Read", "Glob", "Grep"]);
    } finally {
      listCapabilityPresetFiles().forEach((f) => rmSync(f, { force: true }));
    }
  });

  test("resolveCapabilityPreset resolves builtin by name", () => {
    const resolved = resolveCapabilityPreset("triage");
    expect(resolved?.role).toBe("advisor");
  });

  test("preflight passes in the herdr-jev git repo for a git_root preset", () => {
    const res = preflightCapabilityPreset(
      { name: "t", role: "advisor", effort: "standard", permission: "ask", preflight: ["git_root"] },
      process.cwd(),
    );
    expect(res.ok).toBe(true);
    expect(res.problems).toEqual([]);
  });

  test("preflight flags git_root outside a repo", () => {
    const res = preflightCapabilityPreset(
      { name: "t", role: "advisor", effort: "standard", permission: "ask", preflight: ["git_root"] },
      "/tmp",
    );
    expect(res.problems.some((p) => p.startsWith("git_root"))).toBe(true);
  });

  test("preflight model_key uses env vars", () => {
    process.env.HERDR_JEV_TEST_MODEL_KEY = "x";
    try {
      const res = preflightCapabilityPreset(
        { name: "t", role: "advisor", effort: "standard", permission: "ask", model: "test-model", preflight: ["model_key"] },
      );
      expect(res.problems.some((p) => p.startsWith("model_key"))).toBe(false);
    } finally {
      delete process.env.HERDR_JEV_TEST_MODEL_KEY;
    }
  });
});
