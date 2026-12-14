import { expect, test } from "bun:test";
import { normalizePaneClassification, classifyPaneText } from "../src/triage/pane-classifier.ts";
import blockedRaw from "./fixtures/jev-classify-raw-blocked.json";
import workingRaw from "./fixtures/jev-classify-raw-working.json";
import type { ResilientJevClient } from "../src/triage/jev-client.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("classify-pane reports missing_key without leaking a stack trace", () => {
  const home = mkdtempSync(join(tmpdir(), "herdr-jev-classify-"));
  try {
    const cli = join(import.meta.dir, "../src/cli.ts");
    const env = { ...process.env, HOME: home, TYPESAFE_API_KEY: "", TYPESAFE_VAULT_ENTRY: "", HERDR_JEV_TEST_GUARD: "1" };
    delete (env as NodeJS.ProcessEnv).TYPESAFE_API_KEY;
    delete (env as NodeJS.ProcessEnv).TYPESAFE_VAULT_ENTRY;
    const result = spawnSync(process.execPath, [cli, "classify-pane", "--json"], {
      cwd: join(import.meta.dir, ".."), env, input: JSON.stringify({ paneText: "pane", agent: "codex", status: "working" }),
      encoding: "utf8", timeout: 30000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ status: "error", reason: "missing_key" });
    expect(result.stdout).not.toContain("    at ");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("classify-pane prints a readable classification without --json", () => {
  const home = mkdtempSync(join(tmpdir(), "herdr-jev-classify-human-"));
  try {
    const cli = join(import.meta.dir, "../src/cli.ts");
    const preload = join(import.meta.dir, "classify-fetch-preload.ts");
    const env = { ...process.env, HOME: home, TYPESAFE_API_KEY: "test-key", TYPESAFE_VAULT_ENTRY: "", HERDR_JEV_TEST_GUARD: "1" };
    const result = spawnSync(process.execPath, ["--preload", preload, cli, "classify-pane"], {
      cwd: join(import.meta.dir, ".."), env, input: JSON.stringify({ paneText: "pane", agent: "codex", status: "working" }),
      encoding: "utf8", timeout: 30000,
    });
    expect(result.status).toBe(0);
    const output = result.stdout.trim();
    expect(output).not.toBe("");
    for (const expected of ["state=blocked", "attention=now", "blockedReason=approval", "activity=unknown"]) {
      expect(output).toContain(expected);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("normalizePaneClassification correctly flattens Jev raw answers", () => {
  const blocked = normalizePaneClassification(blockedRaw);
  expect(blocked.state).toBe("blocked");
  expect(blocked.attention).toBe("now");
  expect(blocked.blockedReason).toBe("approval");

  const working = normalizePaneClassification(workingRaw);
  expect(working.state).toBe("working");
  expect(working.attention).toBe("none");
});

test("classifyPaneText asks Jev client and returns exactly the flat contract", async () => {
  const fakeClient = {
    ask: async () => blockedRaw
  } as unknown as ResilientJevClient;

  const result = await classifyPaneText({ paneText: "foo", agent: "codex", status: "working" }, fakeClient);
  
  expect(result).toEqual({
    state: "blocked",
    stateConfidence: 0.92,
    attention: "now",
    attentionScore: 1.87,
    attentionConfidence: 0.81,
    blockedReason: "approval",
    blockedReasonConfidence: 0.48,
    activity: "unknown",
    activityConfidence: 0,
    jevMs: 942.7938869999999,
    model: "jev-1.13.0"
  });
});
