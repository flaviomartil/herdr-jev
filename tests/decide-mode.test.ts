import { describe, expect, test } from "bun:test";
import type { RunCommand } from "../src/herdr/client.js";
import {
  argvIndicatesBypass,
  assertDecideMode,
  parseDecideMode,
  resolveDecideMode,
  screenIndicatesBypass,
  summarizeObjective,
} from "../src/herdr/decide-mode.js";

function fakeRun(options: { argv?: string[][]; screen?: string; fail?: boolean }): { run: RunCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunCommand = async (argv) => {
    calls.push([...argv]);
    if (options.fail) return { ok: false, code: 1, stdout: "", stderr: "unavailable" };
    if (argv[1] === "pane" && argv[2] === "process-info") {
      const processes = (options.argv ?? []).map((item, index) => ({ argv: item, pid: 100 + index }));
      return { ok: true, code: 0, stdout: JSON.stringify({ result: { process_info: { foreground_processes: processes } } }), stderr: "" };
    }
    if (argv[1] === "agent" && argv[2] === "read") return { ok: true, code: 0, stdout: options.screen ?? "", stderr: "" };
    return { ok: false, code: 1, stdout: "", stderr: "unexpected" };
  };
  return { run, calls };
}

describe("decide mode parsing", () => {
  test("accepts only yolo and permission", () => {
    expect(parseDecideMode("yolo")).toBe("yolo");
    expect(parseDecideMode(" Permission ")).toBe("permission");
    expect(parseDecideMode("auto")).toBeUndefined();
    expect(parseDecideMode(undefined)).toBeUndefined();
    expect(() => assertDecideMode("auto")).toThrow("Invalid --decide: yolo or permission required");
  });

  test("recognizes bypass flags and the bypass footer", () => {
    expect(argvIndicatesBypass(["claude", "--dangerously-skip-permissions"])).toBe(true);
    expect(argvIndicatesBypass(["codex", "--dangerously-bypass-approvals-and-sandbox"])).toBe(true);
    expect(argvIndicatesBypass(["claude", "--permission-mode", "bypassPermissions"])).toBe(true);
    expect(argvIndicatesBypass(["claude", "--permission-mode=bypassPermissions"])).toBe(true);
    expect(argvIndicatesBypass(["kimi", "--yolo"])).toBe(true);
    expect(argvIndicatesBypass(["claude", "--model", "opus", "--permission-mode", "plan"])).toBe(false);
    expect(screenIndicatesBypass("⏵⏵ bypass permissions on (shift+tab to cycle)")).toBe(true);
    expect(screenIndicatesBypass("? for shortcuts")).toBe(false);
  });

  test("objectives are collapsed, bounded and redacted", () => {
    expect(summarizeObjective("Fix   the\n\nbug  in\tparser")).toBe("Fix the bug in parser");
    expect(summarizeObjective("x".repeat(900)).length).toBe(500);
    const fakeKey = ["sk", "abcdef0123456789abcdef0123456789"].join("-");
    expect(summarizeObjective(`deploy with api_key=${fakeKey} now`)).not.toContain("sk-abcdef");
  });
});

describe("resolveDecideMode", () => {
  test("an explicit flag wins over everything and never probes the parent", async () => {
    const { run, calls } = fakeRun({ argv: [["claude", "--dangerously-skip-permissions"]] });
    expect(await resolveDecideMode({ explicit: "permission", parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "permission", source: "flag" });
    expect(calls).toEqual([]);
  });

  test("rejects an invalid explicit value and an invalid environment override", async () => {
    await expect(resolveDecideMode({ explicit: "maybe", env: {} })).rejects.toThrow("Invalid --decide");
    await expect(resolveDecideMode({ env: { HERDR_JEV_DECIDE: "maybe" } })).rejects.toThrow("Invalid HERDR_JEV_DECIDE");
  });

  test("the environment override applies when there is no flag", async () => {
    expect(await resolveDecideMode({ env: { HERDR_JEV_DECIDE: "yolo" } })).toEqual({ mode: "yolo", source: "env" });
  });

  test("inherits yolo from a parent launched with a bypass flag", async () => {
    const { run } = fakeRun({ argv: [["/usr/bin/claude", "--model", "opus", "--dangerously-skip-permissions"]] });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "yolo", source: "parent-argv" });
  });

  test("inherits yolo from a parent that toggled bypass on in its footer", async () => {
    const { run } = fakeRun({ argv: [["claude"]], screen: "⏵⏵ bypass permissions on (shift+tab to cycle)" });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "yolo", source: "parent-screen" });
  });

  test("inherits permission from a parent without bypass", async () => {
    const { run } = fakeRun({ argv: [["claude", "--model", "opus"]], screen: "? for shortcuts" });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "permission", source: "default" });
  });

  test("a parent proven not to bypass stays permission even when the launch bypass env is set", async () => {
    const { run } = fakeRun({ argv: [["claude"]], screen: "" });
    expect((await resolveDecideMode({ parentPane: "w1:p1", run, env: { HERDR_JEV_BYPASS: "1" } })).mode).toBe("permission");
  });

  test("an unreadable parent falls back to the explicit bypass env, else permission", async () => {
    const { run } = fakeRun({ fail: true });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: { HERDR_JEV_BYPASS: "1" } })).toEqual({ mode: "yolo", source: "bypass-env" });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "permission", source: "default" });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: { HERDR_JEV_BYPASS: "0" } })).toEqual({ mode: "permission", source: "default" });
  });
});
