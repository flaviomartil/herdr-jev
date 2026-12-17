import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SOURCE = resolve(import.meta.dir, "../src");
const ENTRIES = [
  "config/catalog.ts",
  "orchestration/mod.ts",
  "orchestration/pipeline.ts",
  "delegation/presets.ts",
  "delegation/cross-harness.ts",
  "harness/bridge.ts",
  "harness/review.ts",
  "harness/backend/select.ts",
  "harness/backend/local/index.ts",
  "herdr/launcher.ts",
  "pipelines/planner.ts",
];

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "module-load-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("module load order", () => {
  it.each(ENTRIES)("loads %s as the first import of a fresh process", (entry) => {
    const result = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(join(SOURCE, entry))});`], {
      env: { ...process.env, HERDR_JEV_STATE_DIR: join(scratch, "state"), HERDR_JEV_CONFIG_DIR: join(scratch, "config"), HERDR_JEV_TEST_GUARD: "1", HOME: scratch },
      stdout: "pipe", stderr: "pipe",
    });
    expect({ entry, code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ entry, code: 0, stderr: "" });
  });
});
