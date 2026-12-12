import { expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { killChildTree, killProcessTree } from "../src/herdr/process-tree.js";

function recorder() {
  const posix: Array<[number, string]> = [];
  const taskkill: number[] = [];
  return {
    posix,
    taskkill,
    deps: (platform: NodeJS.Platform) => ({
      platform,
      kill: (pid: number, signal: NodeJS.Signals) => void posix.push([pid, signal]),
      taskkill: (pid: number) => (taskkill.push(pid), true),
    }),
  };
}

test("killProcessTree force-kills the PID tree with taskkill on Windows", () => {
  const r = recorder();
  expect(killProcessTree(4321, "SIGTERM", r.deps("win32"))).toBe(true);
  expect(r.taskkill).toEqual([4321]);
  expect(r.posix).toEqual([]);
});

test("killProcessTree signals the process group on POSIX", () => {
  for (const platform of ["linux", "darwin"] as const) {
    const r = recorder();
    expect(killProcessTree(4321, "SIGTERM", r.deps(platform))).toBe(true);
    expect(r.posix).toEqual([[-4321, "SIGTERM"]]);
    expect(r.taskkill).toEqual([]);
  }
});

test("killProcessTree never signals pid 0 or 1 (our own group, or every process)", () => {
  for (const platform of ["linux", "win32"] as const) {
    const r = recorder();
    for (const pid of [0, 1, -5, Number.NaN]) expect(killProcessTree(pid, "SIGKILL", r.deps(platform))).toBe(false);
    expect([r.posix, r.taskkill]).toEqual([[], []]);
  }
});

test("killProcessTree reports a failed group kill", () => {
  const failing = { platform: "linux" as const, kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); } };
  expect(killProcessTree(4321, "SIGTERM", failing)).toBe(false);
});

function fakeChild(exitCode: number | null): { child: ChildProcess; direct: string[] } {
  const direct: string[] = [];
  const child = { pid: 77, exitCode, signalCode: null, kill: (signal: string) => (direct.push(signal), true) };
  return { child: child as unknown as ChildProcess, direct };
}

test("killChildTree never signals an exited child on Windows, where its PID may be reused", () => {
  const tree: number[] = [];
  const { child, direct } = fakeChild(0);
  expect(killChildTree(child, "SIGKILL", { platform: "win32", killTree: (pid) => (tree.push(pid), true) })).toBe(false);
  expect([tree, direct]).toEqual([[], []]);
});

test("killChildTree kills a live child's tree, and falls back to the direct child", () => {
  const tree: number[] = [];
  const live = fakeChild(null);
  expect(killChildTree(live.child, "SIGTERM", { platform: "win32", killTree: (pid) => (tree.push(pid), true) })).toBe(true);
  expect([tree, live.direct]).toEqual([[77], []]);
  const fallback = fakeChild(null);
  expect(killChildTree(fallback.child, "SIGTERM", { platform: "linux", killTree: () => false })).toBe(true);
  expect(fallback.direct).toEqual(["SIGTERM"]);
});
