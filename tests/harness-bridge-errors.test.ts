import { afterEach, beforeEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  createHarnessProcessScope, harnessCommand, harnessCommandAsync, harnessProbe, harnessProbeAsync, interruptHarnessProcesses,
} from "../src/harness/bridge.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { POSIX_SIGNALS, writeFakeBin } from "./helpers.js";

let harness: FakeHarness;

beforeEach(() => { harness = createFakeHarness(); });
afterEach(() => harness.restore());

function respond(value: unknown, exitCode = 0) {
  writeFakeBin(join(harness.bin, "ai-harness"), `#!${process.execPath}
console.log(JSON.stringify(${JSON.stringify(value)}));
process.exitCode = ${exitCode};
`);
}

it("rejects a structured command error even on exit zero", async () => {
  respond({ error: { code: "quota_exceeded" } });
  expect(() => harnessCommand(["quota-normalize"])).toThrow("quota_exceeded");
  await expect(harnessCommandAsync(["quota-normalize"])).rejects.toThrow("quota_exceeded");
});

it("classifies a structured probe error even on exit zero", async () => {
  respond({ error: { code: "unknown_command" } });
  const failure = { ok: false, error: "unknown_command", unsupported: true };
  expect(harnessProbe(["model-catalog"])).toEqual(failure);
  expect(await harnessProbeAsync(["model-catalog"])).toEqual(failure);
});

for (const error of [null, false]) {
  it(`accepts a successful response with error=${error}`, () => {
    const value = { status: "ready", error };
    respond(value);
    expect(harnessCommand(["model-catalog"])).toEqual(value);
    expect(harnessProbe(["model-catalog"])).toEqual({ ok: true, value });
  });
}

it("preserves nonzero status payloads only for review commands and opted-in probes", async () => {
  const value = { status: "changes_required", error: { code: "verification_failed" } };
  respond(value, 1);
  expect(harnessCommand(["review-verify"])).toEqual(value);
  expect(() => harnessCommand(["model-catalog"])).toThrow("verification_failed");
  expect(harnessProbe(["review-verify"])).toMatchObject({ ok: false, error: "verification_failed" });
  expect(await harnessProbeAsync(["review-verify"], { acceptNonZeroJson: true })).toEqual({ ok: true, value });
});

it.skipIf(!POSIX_SIGNALS)("settles the interrupted probe and restores the default scope for a late SIGINT listener", () => {
  respond({ status: "ready" });
  const script = `import { harnessProbeAsync } from ${JSON.stringify(join(import.meta.dir, "../src/harness/bridge.ts"))};
const pending = harnessProbeAsync(["model-catalog"]);
process.emit("SIGINT", "SIGINT");
const next = new Promise(resolve => process.once("SIGINT", () => resolve(harnessProbeAsync(["model-catalog"]))));
console.log(JSON.stringify(await Promise.all([pending, next])));`;
  const result = spawnSync(process.execPath, ["-e", script], {
    env: { PATH: harness.bin, AI_HARNESS_ROOT: harness.root },
    encoding: "utf8",
    timeout: 5000,
  });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    { ok: false, error: "harness_interrupted" },
    { ok: true, value: { status: "ready" } },
  ]);
});

for (const reason of ["harness_interrupted", "harness_output_overflow"]) {
  it(`preserves ${reason} when the child emits error before close`, async () => {
    const scope = createHarnessProcessScope();
    const pending = harnessProbeAsync(["model-catalog"], { scope });
    const child = scope.groups.values().next().value!;
    if (reason === "harness_interrupted") interruptHarnessProcesses(scope);
    else child.stdout!.emit("data", Buffer.alloc(4 * 1024 * 1024 + 1));
    child.emit("error", new Error("child error"));
    expect(await pending).toEqual({ ok: false, error: reason });
    expect(scope.groups.size).toBe(0);
  });
}
