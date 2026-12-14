import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editedFilesFromHistory, readRadarActivity, readWorktreeEditedFiles } from "../src/herdr/radar-activity.js";

const subject = { pane: "p1", handle: "worker-1", session: "claude:s1", branch: "main" };
const old = "a".repeat(40);
const head = "b".repeat(40);
const runs = [{ id: "run1", timestampMs: 100, mtimeMs: 100, projection: { tasks: [
  { kind: "review", attempts: [
    { actor: "worker-1", state: "done", outcome: { evidence: "verified" }, head: old, ended_at: "2026-01-01T00:00:00Z" },
    { locator: { pane: "p1", agent: "worker-1" }, state: "settled_unverified", outcome: { evidence: "reported" } },
    { actor: "worker-1", locator: { pane: "p2" }, state: "failed" },
  ] },
  { kind: "test", attempts: [{ actor: "claude", state: "done", outcome: { evidence: "verified" } }] },
] } }];

test("attempts require a pane or unique handle, keep history and prove staleness", async () => {
  const entries = await readRadarActivity(subject, { runs, uniqueHandle: true, currentHead: head, history: async () => ({ messages: [] }), receipts: () => [] });
  const reviews = entries.filter(e => e.kind === "review");
  expect(reviews).toHaveLength(2);
  expect(reviews.find(e => e.sha === old)).toMatchObject({ state: "confirmed", stale: true });
  expect(reviews.find(e => !e.sha)).toMatchObject({ state: "reported", details: ["Versão indisponível para comparação"] });
  expect(reviews.find(e => !e.sha)?.stale).toBeUndefined();
  expect(entries.some(e => e.kind === "test")).toBe(false);
  expect(entries.find(e => e.id === "run-summary:run1")?.details).toContain("Histórico de turnos indisponível");
  const ambiguous = await readRadarActivity(subject, { runs, uniqueHandle: false, history: async () => ({ messages: [] }), receipts: () => [] });
  expect(ambiguous.filter(e => e.kind === "review")).toHaveLength(1);
  expect(ambiguous.find(e => e.kind === "review")?.stale).toBeUndefined();
});

test("turns count only recognizable tool calls and preserve reported versus verified", async () => {
  const privateText = "conteúdo privado de demonstração";
  const messages = [
    { event_id: "u1", role: "user", kind: "text", text: privateText, timestamp: "2026-01-01T00:00:00Z", meta: { messageId: "m1" } },
    { event_id: "u1b", role: "user", kind: "text", text: "more", meta: { messageId: "m1" } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Edit", arguments: { file_path: privateText } }), meta: { callId: "1" } },
    { kind: "tool_result", text: privateText, meta: { callId: "1", error: false } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Edit", arguments: { file_path: privateText } }), meta: { callId: "1b" } },
    { kind: "tool_result", text: privateText, meta: { callId: "1b", error: false } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Bash", arguments: { command: "bun test" } }), meta: { callId: "2" } },
    { kind: "tool_result", text: privateText, meta: { callId: "2", error: false } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Bash", arguments: { command: "git commit -m ignored" } }), meta: { callId: "3" } },
    { kind: "tool_result", meta: { callId: "3", exitCode: 0 } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Bash", arguments: { command: "bun test && git commit" } }), meta: { callId: "4" } },
    { event_id: "u2", role: "user", kind: "text", text: "next", timestamp: "2026-01-02T00:00:00Z" },
    { kind: "tool_call", text: JSON.stringify({ tool: "Write", arguments: {} }), meta: { callId: "5" } },
    { kind: "tool_result", meta: { callId: "5", error: true } },
  ];
  let args: string[] = [];
  const entries = await readRadarActivity(subject, { runs: [], uniqueHandle: false, receipts: () => [], history: async input => { args = input; return { session: { key: "canonical", client: "claude", native_id: "s1" }, messages }; } });
  expect(args).toContain("--no-index");
  expect(entries).toHaveLength(2);
  expect(entries[1]?.details).toEqual(["1 arquivo", "edições: 2 ok", "testes: 2 relatados", "commits: 1 ok, 1 relatados"]);
  expect(entries[0]?.details).toEqual(["edições: 1 falharam"]);
  expect(JSON.stringify(entries)).not.toContain(privateText);
});

test("reads existing index and ledger without creating files, and refuses ambiguous aliases", async () => {
  const root = mkdtempSync(join(tmpdir(), "radar-activity-"));
  try {
    const historyPath = join(root, "index.sqlite3");
    const db = new Database(historyPath);
    db.run("CREATE TABLE sessions (key TEXT, client TEXT, native_id TEXT)");
    db.run("CREATE TABLE messages (session_key TEXT, event_id TEXT, seq INTEGER, role TEXT, kind TEXT, timestamp TEXT, text TEXT, meta TEXT)");
    db.run("INSERT INTO sessions VALUES ('canonical', 'claude', 's1')");
    db.run("INSERT INTO messages VALUES ('canonical', 'u1', 1, 'user', 'text', '2026-01-01T00:00:00Z', 'private', '{}')");
    db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["canonical", "c1", 2, "assistant", "tool_call", "2026-01-01T00:00:01Z", JSON.stringify({ tool: "Edit", arguments: {} }), JSON.stringify({ callId: "c1" })]);
    db.close();
    const ledgerDir = join(root, "radar-receipts-v1");
    mkdirSync(ledgerDir);
    const ledger = new Database(join(ledgerDir, "ledger.sqlite"));
    ledger.run("CREATE TABLE receipts (id TEXT, session TEXT, alias TEXT, observed_at INTEGER, payload TEXT)");
    ledger.run("INSERT INTO receipts VALUES (?, ?, ?, ?, ?)", ["r1", "canonical", "claude:s1", 5, JSON.stringify({ id: "r1", session: "canonical", observedAt: 5, kind: "push", label: "Push", state: "confirmed" })]);
    ledger.run("INSERT INTO receipts VALUES (?, ?, ?, ?, ?)", ["r2", "other", "claude:s1", 6, JSON.stringify({ id: "r2", session: "other", observedAt: 6, kind: "push", label: "Push", state: "confirmed" })]);
    ledger.close();
    const entries = await readRadarActivity(subject, { stateDir: root, historyPath, runs: [], uniqueHandle: false });
    expect(entries.some(e => e.id === "r1")).toBe(true);
    expect(entries.some(e => e.id === "r2")).toBe(false);
    expect(entries.find(e => e.kind === "turn")?.details).toEqual(["edições: 1 relatados"]);
    expect(JSON.stringify(entries)).not.toContain("private");
    const update = new Database(historyPath);
    update.run("INSERT INTO sessions VALUES ('other', 'claude', 's1')");
    update.close();
    const ambiguous = await readRadarActivity(subject, { stateDir: root, historyPath, runs: [], uniqueHandle: false });
    expect(ambiguous.some(e => e.label.includes("indisponível"))).toBe(true);
    expect(ambiguous.some(e => e.id === "r1")).toBe(false);
    const missing = join(root, "missing");
    await readRadarActivity(subject, { stateDir: missing, historyPath: join(missing, "index.sqlite3"), runs: [], uniqueHandle: false });
    expect(require("node:fs").existsSync(missing)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("canonical session alone is sent to the ledger, even when another account uses the same alias", async () => {
  let seen: readonly string[] = [];
  const entries = await readRadarActivity(subject, { runs: [], uniqueHandle: false,
    history: async () => ({ session: { key: "claude:canonical", client: "claude", native_id: "s1" }, messages: [] }),
    receipts: keys => { seen = keys; return [
      { id: "own", session: "claude:canonical", observedAt: 1, kind: "push", label: "Push", state: "confirmed" },
      { id: "other", session: "claude:other", observedAt: 2, kind: "push", label: "Push", state: "confirmed" },
    ]; } });
  expect(seen).toEqual(["claude:canonical"]);
  expect(entries.some(entry => entry.id === "own")).toBe(true);
  expect(entries.some(entry => entry.id === "other")).toBe(false);
  const unresolved = await readRadarActivity(subject, { runs: [], uniqueHandle: false,
    history: async () => { throw new Error("history_unavailable"); },
    receipts: () => [
      { id: "own", session: "claude:canonical", observedAt: 1, kind: "push", label: "Push", state: "confirmed" },
      { id: "other", session: "claude:other", observedAt: 2, kind: "push", label: "Push", state: "confirmed" },
    ] });
  expect(unresolved.some(entry => entry.kind === "push")).toBe(false);
});

test("reads bound Harness evidence metadata and compares the snapshot without findings", async () => {
  const root = mkdtempSync(join(tmpdir(), "radar-evidence-"));
  try {
    const taskDb = new Database(join(root, "tasks.sqlite3"));
    taskDb.run("CREATE TABLE external_runs (id TEXT, body TEXT)");
    taskDb.run("INSERT INTO external_runs VALUES (?, ?)", ["run1", JSON.stringify({ kind: "pipeline", client: "codex", cwd: root })]);
    taskDb.close();
    const reviewKey = createHash("sha256").update(JSON.stringify(["codex", "run1", root])).digest("hex");
    const snapshot = "a".repeat(64);
    const common = { reviewKey, revision: 3, snapshot, passed: true, exitCode: 0, timedOut: false,
      commandDigest: "b".repeat(64), stdoutDigest: "c".repeat(64), stderrDigest: "d".repeat(64) };
    const evidenceDir = join(root, "review-evidence");
    mkdirSync(evidenceDir);
    const save = (value: Record<string, unknown>) => {
      const json = JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
      const digest = createHash("sha256").update(json).digest("hex");
      writeFileSync(join(evidenceDir, `${digest}.json`), json);
      return digest;
    };
    const verify = save({ ...common, kind: "verify" });
    const judge = save({ ...common, kind: "judge", verificationDigest: verify, verdict: "APPROVE" });
    const previous = save({ ...common, kind: "verify", revision: 2, snapshot: "9".repeat(64) });
    save({ ...common, kind: "verify", reviewKey: "f".repeat(64) });
    writeFileSync(join(evidenceDir, `${"e".repeat(64)}.json`), JSON.stringify({ ...common, kind: "verify" }));
    const db = new Database(join(root, "governance.sqlite3"));
    db.run("CREATE TABLE shared_reviews (key TEXT, revision INTEGER, verification_digest TEXT)");
    db.run("CREATE TABLE shared_review_scopes (key TEXT, verdict TEXT, digest TEXT)");
    db.run("INSERT INTO shared_reviews VALUES (?, ?, ?)", [reviewKey, 3, verify]);
    db.run("INSERT INTO shared_review_scopes VALUES (?, ?, ?)", [reviewKey, "APPROVE", judge]);
    db.close();
    const entries = await readRadarActivity({ ...subject, cwd: root }, { runs, stateDir: root, harnessStateDir: root,
      uniqueHandle: true, currentSnapshot: "f".repeat(64), history: async () => ({ messages: [] }), receipts: () => [] });
    const evidence = entries.filter(entry => entry.id.startsWith("evidence:"));
    expect(evidence).toHaveLength(3);
    expect(evidence.find(entry => entry.id === `evidence:${verify}`)).toMatchObject({ kind: "test", state: "confirmed", stale: true, snapshot, runId: "run1" });
    expect(evidence.find(entry => entry.id === `evidence:${previous}`)).toMatchObject({ state: "reported", stale: true });
    expect(evidence.find(entry => entry.kind === "review")).toMatchObject({ state: "confirmed", stale: true });
    expect(JSON.stringify(entries)).not.toContain("stdoutDigest");
    const unknown = await readRadarActivity({ ...subject, cwd: root }, { runs, stateDir: root, harnessStateDir: root,
      uniqueHandle: true, currentSnapshot: null, history: async () => ({ messages: [] }), receipts: () => [] });
    expect(unknown.find(entry => entry.id === `evidence:${verify}`)?.stale).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parses compound shell commands, ignores quoted text, and extracts patch paths", async () => {
  const messages = [
    { event_id: "u1", role: "user", kind: "text", text: "run checks", timestamp: "2026-01-01T00:00:00Z" },
    { kind: "tool_call", text: JSON.stringify({ tool: "Bash", arguments: { command: "bun run typecheck && bun test 2>&1 | tail -n 20" } }), meta: { callId: "c1" } },
    { kind: "tool_result", meta: { callId: "c1", exitCode: 0 } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Bash", arguments: { command: 'cd /repo && git -C /repo commit -m "fix"' } }), meta: { callId: "c2" } },
    { kind: "tool_result", meta: { callId: "c2", exitCode: 0 } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Bash", arguments: { command: 'CI=1 timeout 30s bun test | grep "a;b" || true' } }), meta: { callId: "c3" } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Bash", arguments: { command: 'echo "bun test && git commit"' } }), meta: { callId: "c4" } },
    { kind: "tool_result", meta: { callId: "c4", exitCode: 0 } },
    { kind: "tool_call", text: JSON.stringify({ tool: "apply_patch", arguments: { input: "*** Update File: src/a.ts\n*** Add File: src/b.ts\n" } }), meta: { callId: "c5" } },
    { kind: "tool_result", meta: { callId: "c5", error: false } },
    { kind: "tool_call", text: JSON.stringify({ tool: "apply_patch", arguments: "*** Update File: src/c.ts\n*** Move to: src/d.ts\n" }), meta: { callId: "c6" } },
    { kind: "tool_result", meta: { callId: "c6", error: false } },
  ];
  const entries = await readRadarActivity(subject, { runs: [], uniqueHandle: false, receipts: () => [], history: async () => ({ session: { key: "canonical", client: "claude", native_id: "s1" }, messages }) });
  expect(entries).toHaveLength(1);
  expect(entries[0]?.details).toEqual(["4 arquivos", "edições: 4 ok", "testes: 1 ok, 1 relatados", "commits: 1 ok"]);
});

test("editedFilesFromHistory and readWorktreeEditedFiles normalize subdir paths and drop failed or external edits", async () => {
  const messages = [
    { kind: "tool_call", text: JSON.stringify({ tool: "Edit", arguments: { file_path: "radar.ts" } }), meta: { callId: "e1" } },
    { kind: "tool_result", meta: { callId: "e1", error: false } },
    { kind: "tool_call", text: JSON.stringify({ tool: "edit_file", arguments: { Path: "/repo/one/sub/radar.ts" } }), meta: { callId: "e2" } },
    { kind: "tool_result", meta: { callId: "e2", error: false } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Write", arguments: { file_path: "broken.ts" } }), meta: { callId: "e3" } },
    { kind: "tool_result", meta: { callId: "e3", error: true } },
    { kind: "tool_call", text: JSON.stringify({ tool: "Write", arguments: { file_path: "/tmp/outside.txt" } }), meta: { callId: "e4" } },
    { kind: "tool_result", meta: { callId: "e4", error: false } },
  ];
  expect(editedFilesFromHistory({ messages }, "/repo/one", "/repo/one/sub")).toEqual(["sub/radar.ts"]);
  const map = await readWorktreeEditedFiles(
    [{ pane: "p1", session: "claude:s1", worktreePath: "/repo/one", cwd: "/repo/one/sub" }],
    { history: async () => ({ messages }) },
  );
  expect(map.get("p1")).toEqual(["sub/radar.ts"]);
});

test("readRadarActivity accepts agy refs against antigravity sessions and handles missing DB gracefully", async () => {
  const root = mkdtempSync(join(tmpdir(), "radar-activity-agy-"));
  try {
    const historyPath = join(root, "index.sqlite3");
    const db = new Database(historyPath);
    db.run("CREATE TABLE sessions (key TEXT, client TEXT, native_id TEXT)");
    db.run("CREATE TABLE messages (session_key TEXT, event_id TEXT, seq INTEGER, role TEXT, kind TEXT, timestamp TEXT, text TEXT, meta TEXT)");
    db.run("INSERT INTO sessions VALUES ('antigravity:conv-1', 'antigravity', 'conv-1')");
    db.run("INSERT INTO messages VALUES ('antigravity:conv-1', 'u1', 1, 'user', 'text', '2026-01-01T00:00:00Z', 'hi', '{}')");
    db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["antigravity:conv-1", "c1", 2, "assistant", "tool_call", "2026-01-01T00:00:01Z", JSON.stringify({ tool: "edit_file", arguments: { Path: "/repo/a.ts" } }), JSON.stringify({ callId: "c1" })]);
    db.close();

    const entries = await readRadarActivity(
      { pane: "p-agy", session: "agy:conv-1", cwd: "/repo" },
      { stateDir: root, historyPath, runs: [], uniqueHandle: false, receipts: () => [] },
    );
    expect(entries.some((e) => e.kind === "turn")).toBe(true);

    const missing = await readRadarActivity(
      { pane: "p-agy", session: "agy:missing", cwd: "/repo" },
      { stateDir: join(root, "none"), historyPath: join(root, "none.sqlite3"), runs: [], uniqueHandle: false, receipts: () => [] },
    );
    expect(missing.some((e) => e.id === "history-unavailable:agy:missing")).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
