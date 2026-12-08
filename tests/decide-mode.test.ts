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

function fakeRun(options: { argv?: string[][]; groupId?: number; screen?: string; fail?: boolean }): { run: RunCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunCommand = async (argv) => {
    calls.push([...argv]);
    if (options.fail) return { ok: false, code: 1, stdout: "", stderr: "unavailable" };
    if (argv[1] === "pane" && argv[2] === "process-info") {
      const processes = (options.argv ?? []).map((item, index) => ({ argv: item, name: (item[0] ?? "").split("/").pop(), pid: 100 + index }));
      const info = { foreground_processes: processes, ...(options.groupId !== undefined ? { foreground_process_group_id: options.groupId } : {}) };
      return { ok: true, code: 0, stdout: JSON.stringify({ result: { process_info: info } }), stderr: "" };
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

  test("an unreadable parent is permission and the launch bypass env never turns it into yolo", async () => {
    const { run } = fakeRun({ fail: true });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: { HERDR_JEV_BYPASS: "1" } })).toEqual({ mode: "permission", source: "default" });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "permission", source: "default" });
    expect(await resolveDecideMode({ run, env: { HERDR_JEV_BYPASS: "1" } })).toEqual({ mode: "permission", source: "default" });
  });

  test("a bypass flag on a tool the parent ran through its shell does not make the parent yolo", async () => {
    const nested = ["codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "review this"];
    const leader = ["claude", "--model", "opus"];
    for (const argv of [[nested, leader], [leader, nested]]) {
      const withGroup = fakeRun({ argv, groupId: argv.indexOf(leader) + 100 });
      expect(await resolveDecideMode({ parentPane: "w1:p1", run: withGroup.run, env: {} })).toEqual({ mode: "permission", source: "default" });
      const withoutGroup = fakeRun({ argv });
      expect(await resolveDecideMode({ parentPane: "w1:p1", run: withoutGroup.run, env: {} })).toEqual({ mode: "permission", source: "default" });
    }
  });

  test("the bypass flag counts when it is on the client leader even with other clients beneath it", async () => {
    const { run } = fakeRun({ argv: [["codex", "exec", "task"], ["claude", "--dangerously-skip-permissions"]], groupId: 101 });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "yolo", source: "parent-argv" });
  });

  test("a readable footer wins over the launch flags", async () => {
    for (const screen of ["? for shortcuts", "  ⏵⏵ accept edits on (shift+tab to cycle)", "⏸ plan mode on (shift+tab to cycle)"]) {
      const { run } = fakeRun({ argv: [["claude", "--dangerously-skip-permissions"]], screen });
      expect(await resolveDecideMode({ parentPane: "w1:p1", run, env: {} })).toEqual({ mode: "permission", source: "default" });
    }
  });

  test("bypass text in the conversation is not a footer", async () => {
    const quoted = ["● The footer reads ⏵⏵ bypass permissions on when you enable it", "⏵⏵ bypass permissions on (shift+tab to cycle)", "● one", "● two", "● three", "● four", "● five", "● six", "? for shortcuts"].join("\n");
    expect(screenIndicatesBypass(quoted)).toBe(false);
    expect(screenIndicatesBypass("Claude said: bypass permissions on")).toBe(false);
    const prose = fakeRun({ argv: [["claude"]], screen: ["we discussed that bypass permissions on is risky", "❯ "].join("\n") });
    expect(await resolveDecideMode({ parentPane: "w1:p1", run: prose.run, env: {} })).toEqual({ mode: "permission", source: "default" });
    const real = ["● done", "╭──────────╮", "│ >        │", "╰──────────╯", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");
    expect(screenIndicatesBypass(real)).toBe(true);
  });
});
