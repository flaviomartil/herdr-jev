import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRadarReceipts, recordPush, receiptId, writeRadarReceipts, type RadarReceipt } from "../src/herdr/radar-receipts.js";

const roots: string[] = [];
const sha = "a".repeat(40);
const input = { session: "native-id", repository: "Owner/Repo", branch: "feature/test", sha, event: "attempt-1" };
const history = async () => ({ session: { key: "codex:indexed" } });
const root = () => { const path = mkdtempSync(join(tmpdir(), "radar-receipts-")); roots.push(path); return path; };
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });

test("reconciles exact remote branch and SHA without duplicating an occurrence", async () => {
  const stateDir = root();
  let output = `${"b".repeat(40)}\trefs/heads/feature/test\n`;
  const run = async (args: readonly string[]) => {
    expect(args).toEqual(["git", "ls-remote", "--exit-code", "--", "https://github.com/owner/repo.git", "refs/heads/feature/test"]);
    return { ok: true, code: 0, stdout: output, stderr: "secret ignored" };
  };
  const first = await recordPush(input, { stateDir, history, run });
  expect(first.state).toBe("reconciling");
  output = `${sha}\trefs/heads/feature/test-extra\n`;
  expect((await recordPush(input, { stateDir, history, run })).state).toBe("reconciling");
  output = `${sha}\trefs/heads/feature/test\n`;
  expect(await recordPush(input, { stateDir, history, run })).toMatchObject({ state: "confirmed", evidence: `https://github.com/owner/repo/commit/${sha}`, branch: "feature/test" });
  output = "";
  expect((await recordPush(input, { stateDir, history, run })).state).toBe("confirmed");
  expect(readRadarReceipts(["native-id"], stateDir)).toHaveLength(1);
  expect(JSON.stringify(readRadarReceipts(["codex:indexed"], stateDir))).not.toContain("secret");
  expect(readRadarReceipts(["native"], stateDir)).toEqual([]);
});

test("leaves unavailable confirmation reconciling and rejects unsafe input before execution", async () => {
  const stateDir = root();
  const run = async () => { throw new Error("credential output"); };
  expect((await recordPush(input, { stateDir, history, run })).state).toBe("reconciling");
  for (const branch of ["-bad", "a..b", "foo\nrefs/heads/main", "a/.hidden", "a.lock", "a//b"]) {
    await expect(recordPush({ ...input, branch }, { stateDir, history, run })).rejects.toThrow("Invalid push receipt input");
  }
  await expect(recordPush({ ...input, repository: "user:password@github.com/repo" }, { stateDir, history, run })).rejects.toThrow("Invalid push receipt input");
});

test("bounds the ledger and preserves distinct concurrent occurrences", async () => {
  const stateDir = root();
  const receipts: RadarReceipt[] = Array.from({ length: 510 }, (_, i) => ({ id: receiptId([i]), observedAt: i, session: "codex:indexed", kind: "pr", label: "PR", state: "reported" }));
  writeRadarReceipts(receipts, "native-id", stateDir);
  expect(readRadarReceipts(["native-id"], stateDir)).toHaveLength(500);
  const attempts = Array.from({ length: 12 }, (_, i) => recordPush({ ...input, event: `event-${i}` }, {
    stateDir, history, run: async () => ({ ok: true, code: 0, stdout: `${sha}\trefs/heads/feature/test\n`, stderr: "" }),
  }));
  const results = await Promise.all(attempts);
  expect(new Set(results.map(result => result.id)).size).toBe(12);
  const stored = readRadarReceipts(["native-id"], stateDir);
  expect(stored).toHaveLength(500);
  expect(stored.filter(item => item.kind === "push" && item.state === "confirmed")).toHaveLength(12);
});

test("separate processes write receipts without losing events", async () => {
  const stateDir = root();
  const code = `import { receiptId, writeRadarReceipts } from './src/herdr/radar-receipts.ts';
    const n = process.env.TEST_RADAR_I;
    writeRadarReceipts([{ id: receiptId([n]), observedAt: Date.now(), session: 'codex:indexed', kind: 'pr', label: 'PR', state: 'reported' }], 'native-id', process.env.TEST_RADAR_ROOT);`;
  const children = Array.from({ length: 8 }, (_, i) => Bun.spawn([process.execPath, "-e", code], {
    cwd: process.cwd(), env: { ...process.env, TEST_RADAR_ROOT: stateDir, TEST_RADAR_I: String(i) }, stdout: "ignore", stderr: "pipe",
  }));
  const results = await Promise.all(children.map(async child => ({ code: await child.exited, error: await new Response(child.stderr).text() })));
  expect(results).toEqual(results.map(() => ({ code: 0, error: "" })));
  expect(readRadarReceipts(["native-id"], stateDir)).toHaveLength(8);
});


test("reading an empty state never creates a ledger or a table", () => {
  const stateDir = root();
  const dir = join(stateDir, "radar-receipts-v1");
  expect(readRadarReceipts(["native-id"], stateDir)).toEqual([]);
  expect(existsSync(dir)).toBe(false);
  mkdirSync(dir);
  const db = new Database(join(dir, "ledger.sqlite"), { create: true });
  db.close();
  expect(readRadarReceipts(["native-id"], stateDir)).toEqual([]);
  const check = new Database(join(dir, "ledger.sqlite"), { readonly: true });
  expect(check.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
  check.close();
});
