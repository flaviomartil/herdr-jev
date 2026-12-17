import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { resetHarnessCaches } from "../src/harness/bridge.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { createTestStateDir } from "./helpers.js";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const RUN_ID = "00000000-0000-4000-8000-0000000000aa";

let state: ReturnType<typeof createTestStateDir>;
let harness: FakeHarness | undefined;

beforeEach(() => {
  state = createTestStateDir();
  resetHarnessCaches();
});

afterEach(() => {
  harness?.restore();
  harness = undefined;
  state.cleanup();
  resetHarnessCaches();
});

describe("run commands when ai-harness reports delegation inactive", () => {
  it("ends mod-collect with a blocked run and a reason instead of an exception", () => {
    harness = createFakeHarness("contract", { FAKE_INACTIVE: "1" });
    for (const command of [["mod-collect", RUN_ID, "--cwd", process.cwd()], ["mod-collect", RUN_ID, "--cwd", process.cwd(), "--wait"]]) {
      const result = spawnSync(process.execPath, [CLI, ...command], { encoding: "utf8", env: { ...process.env, HOME: state.stateDir, HERDR_JEV_TEST_GUARD: "1" }, timeout: 60_000 });
      expect({ command: command[0], status: result.status, stderr: result.stderr.includes("delegation_inactive") }).toEqual({ command: command[0], status: 0, stderr: false });
      expect(JSON.parse(result.stdout)).toMatchObject({ error: "delegation_inactive", run: { id: RUN_ID, backend: "ai-harness", state: "blocked", reason: "delegation_inactive" } });
    }
  });

  it("answers mod-status with a direct decision and the reason instead of an exception", () => {
    harness = createFakeHarness("contract", { FAKE_INACTIVE: "1" });
    const result = spawnSync(process.execPath, [CLI, "mod-status", "--session", "s1", "--turn", "t1"], { encoding: "utf8", env: { ...process.env, HOME: state.stateDir, HERDR_JEV_TEST_GUARD: "1" }, timeout: 60_000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ mode: "direct", reason: "delegation_inactive" });
  });
});
