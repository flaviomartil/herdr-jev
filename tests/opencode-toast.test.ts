import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrJevPlugin, washToastText } from "../adapters/opencode/herdr-jev.js";

describe("opencode adapter toast policy", () => {
  test("washToastText strips ANSI/OSC/DCS/bidi, redacts secrets, collapses home paths, and bounds length", () => {
    const fakeSk = ["s", "k-opencode1234567890abcd"].join("");
    const fakeGhp = ["g", "hp_opencode9876543210"].join("");
    const raw = [
      "\x1b[31mError\x1b[0m",
      "\x1b]0;term-title\x07",
      "\x1bP1$rdcs-body\x1b\\",
      "\u202e\u200f\u2066at\ufeff",
      "/home/alice/work/app.ts",
      "and /Users/bob/src",
      "keep https://example.com/home/guide",
      `key=${fakeSk} ${fakeGhp}\nnext\tline`,
    ].join(" ");

    const washed = washToastText(raw);
    expect(washed).not.toContain("\x1b");
    expect(washed).not.toContain("term-title");
    expect(washed).not.toContain("dcs-body");
    expect(washed).not.toContain("\u202e");
    expect(washed).not.toContain("\u200f");
    expect(washed).not.toContain("\ufeff");
    expect(washed).not.toContain("\n");
    expect(washed).not.toContain("\t");
    expect(washed).not.toContain("/home/alice");
    expect(washed).not.toContain("/Users/bob");
    expect(washed).toContain("~/work/app.ts");
    expect(washed).toContain("~/src");
    expect(washed).not.toContain("opencode1234567890abcd");
    expect(washed).not.toContain("opencode9876543210");
    expect(washed).toContain("[REDACTED]");
    expect(washed.length).toBeLessThanOrEqual(220);

    const longWashed = washToastText(`Failure: ${"x".repeat(300)}`);
    expect(longWashed.length).toBeLessThanOrEqual(140);
    expect(longWashed.endsWith("…")).toBe(true);
    expect(washToastText("  \x1b[32m\x1b[0m \n\t ")).toBe("");
  });

  test("dedupes identical toasts within 60s window and re-allows after 60s", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "opencode-toast-dedupe-"));
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = stateDir;

    try {
      let currentMs = 50_000;
      const toasts: Array<{ message: string; variant: string; duration?: number }> = [];
      const client = {
        tui: {
          showToast: async ({ body }: { body: { message: string; variant: string; duration?: number } }) => {
            toasts.push(body);
          },
        },
      };

      const hooks = await HerdrJevPlugin({
        directory: "/tmp/demo-app",
        client,
        toastDebounceMs: 0,
        now: () => currentMs,
      });

      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_dedupe", message: "provider timeout" } },
      });
      expect(toasts).toHaveLength(1);

      // Same message at +10s and +59.999s is deduped even with debounce = 0
      currentMs += 10_000;
      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_dedupe", message: "provider timeout" } },
      });
      currentMs = 50_000 + 59_999;
      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_dedupe", message: "provider timeout" } },
      });
      expect(toasts).toHaveLength(1);

      // Different session with same text is NOT blocked
      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_other", message: "provider timeout" } },
      });
      expect(toasts).toHaveLength(2);

      // At exact 60s mark, ses_dedupe can emit again
      currentMs = 50_000 + 60_000;
      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_dedupe", message: "provider timeout" } },
      });
      expect(toasts).toHaveLength(3);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("enforces 4/min rate cap per session, washes ANSI/secret/home end-to-end, and resets on session.deleted", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "opencode-toast-cap-"));
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = stateDir;

    try {
      let currentMs = 100_000;
      const toasts: Array<{ message: string; variant: string; duration?: number }> = [];
      const client = {
        tui: {
          showToast: async ({ body }: { body: { message: string; variant: string; duration?: number } }) => {
            toasts.push(body);
          },
        },
      };

      const hooks = await HerdrJevPlugin({
        directory: "/tmp/demo-app",
        client,
        toastDebounceMs: 0,
        now: () => currentMs,
      });

      const fakeSk = ["s", "k-burstsecret1234567890"].join("");
      for (let i = 1; i <= 6; i += 1) {
        currentMs += 1_000;
        await hooks.event({
          event: {
            type: "session.error",
            properties: {
              sessionID: "ses_cap",
              message: `\x1b[31merr-${i}\x1b[0m at /home/alice/f${i}.ts ${fakeSk}`,
            },
          },
        });
      }

      // Capped strictly at 4 within 60s window
      expect(toasts).toHaveLength(4);
      for (const t of toasts) {
        expect(t.message).not.toContain("\x1b");
        expect(t.message).not.toContain("/home/alice");
        expect(t.message).toContain("~/f");
        expect(t.message).not.toContain("burstsecret1234567890");
        expect(t.message).toContain("[REDACTED]");
      }

      // Separate session still emits immediately
      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_b", message: "separate session err" } },
      });
      expect(toasts).toHaveLength(5);

      // Sliding window: advance past 60s from first burst emission (101_000 + 60_000 = 161_000)
      currentMs = 161_000;
      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_cap", message: "err-after-window" } },
      });
      expect(toasts).toHaveLength(6);

      // Deleting session clears its dedupe/rate buckets
      await hooks.event({
        event: { type: "session.deleted", properties: { sessionID: "ses_cap" } },
      });
      await hooks.event({
        event: { type: "session.error", properties: { sessionID: "ses_cap", message: "err-after-window" } },
      });
      expect(toasts).toHaveLength(7);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
