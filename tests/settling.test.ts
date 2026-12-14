import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSettlingPhase } from "../src/orchestration/settling.js";

describe("runSettlingPhase", () => {
  test("returns immediately when handoff already exists without extra prompt turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-settle-exists-"));
    try {
      const handoffPath = join(dir, "implementer.md");
      writeFileSync(handoffPath, "already written\n");
      let prompted = 0;
      const result = await runSettlingPhase({
        herdr: {
          prompt: async () => { prompted += 1; return { ok: true, code: 0, stdout: "", stderr: "" }; },
          waitFor: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        },
        agent: "impl-1",
        handoffPath,
      });
      expect(result).toEqual({ settled: true, turnsUsed: 0, source: "settling_turn" });
      expect(prompted).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prompts up to 2 settling turns and settles once worker writes handoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-settle-2turns-"));
    try {
      const handoffPath = join(dir, "implementer.md");
      const prompts: string[] = [];
      const result = await runSettlingPhase({
        herdr: {
          prompt: async ({ text }) => {
            prompts.push(text);
            if (prompts.length === 2) writeFileSync(handoffPath, "settled on turn 2\n");
            return { ok: true, code: 0, stdout: "", stderr: "" };
          },
          waitFor: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        },
        agent: "impl-2",
        handoffPath,
        budgetMs: 10_000,
        maxTurns: 2,
      });
      expect(result).toEqual({ settled: true, turnsUsed: 2, source: "settling_turn" });
      expect(prompts).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps settling after a failed prompt while turns remain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-settle-failed-prompt-"));
    try {
      const handoffPath = join(dir, "implementer.md");
      let prompted = 0;
      const result = await runSettlingPhase({
        herdr: {
          prompt: async () => {
            prompted += 1;
            if (prompted === 2) writeFileSync(handoffPath, "settled after retry\n");
            return prompted === 1
              ? { ok: false, code: 1, stdout: "", stderr: "command timed out" }
              : { ok: true, code: 0, stdout: "", stderr: "" };
          },
          waitFor: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        },
        agent: "impl-4",
        handoffPath,
        budgetMs: 10_000,
        maxTurns: 2,
      });
      expect(result).toEqual({ settled: true, turnsUsed: 2, source: "settling_turn" });
      expect(prompted).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("times out cleanly after maxTurns when handoff is still missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-settle-timeout-"));
    try {
      const handoffPath = join(dir, "missing.md");
      const result = await runSettlingPhase({
        herdr: {
          prompt: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
          waitFor: async () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
        },
        agent: "impl-3",
        handoffPath,
        budgetMs: 5_000,
        maxTurns: 2,
      });
      expect(result).toEqual({ settled: false, turnsUsed: 2, source: "timeout" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
