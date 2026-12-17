import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { POSIX_MODES, writeFakeBin } from "./helpers.js";

const CHILD = resolve(import.meta.dir, "fixtures/local-process-child.ts");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "local-process-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("local command timeout", () => {
  it.skipIf(!POSIX_MODES)("ends the whole process tree through taskkill where there are no process groups", async () => {
    const log = join(root, "taskkill.log");
    mkdirSync(join(root, "System32"));
    writeFakeBin(join(root, "System32", "taskkill.exe"), `#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
try { process.kill(Number(process.argv[3]), "SIGKILL"); } catch {}
`);
    const { HERDR_JEV_TEST_GUARD: _guard, AI_HARNESS_TEST_GUARD: _harnessGuard, ...environment } = process.env;
    const child = Bun.spawn([process.execPath, CHILD], { stdout: "pipe", stderr: "ignore", env: { ...environment, SystemRoot: root }, cwd: root });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const output = await new Response(child.stdout).text();
    await child.exited;
    clearTimeout(timer);
    expect(JSON.parse(output)).toEqual({ timedOut: true });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call[0]).toBe("/PID");
      expect(Number.isInteger(Number(call[1]))).toBe(true);
      expect(call.slice(2)).toEqual(["/T", "/F"]);
    }
  }, 40_000);
});
