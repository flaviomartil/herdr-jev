import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolSpan, finishToolSpan, filterTraceSpans, findStuckSpans, recordTraceSpan, traceIndexPath } from "../src/orchestration/trace";
import { searchHistory } from "../src/orchestration/message-search";
import { findBlocked, radarJobs } from "../src/herdr/radar-deps";
import { makeDiff, formatDiff, paginate, readDiffFile } from "../src/orchestration/turn-diff";

const dir = mkdtempSync(join(tmpdir(), "jev-review-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("trace keeps start time, ignores partial records and closes pending spans by ID", () => {
  const input = { tool: "same", startMs: Date.now() - 5000 };
  const a = createToolSpan(input);
  const b = createToolSpan(input);
  expect(a.id).not.toBe(b.id);
  recordTraceSpan(a, dir);
  recordTraceSpan(b, dir);
  appendFileSync(traceIndexPath(dir), "{\n");
  recordTraceSpan(finishToolSpan(a, { status: "ok" }), dir);
  expect(a.startMs).toBe(input.startMs);
  expect(a.ms).toBeGreaterThanOrEqual(5000);
  expect(filterTraceSpans({}, dir)).toHaveLength(2);
  expect(findStuckSpans({ slowMs: 1, statuses: ["pending"] }, dir).filter(s => s.reason === "pending").map(s => s.span.id)).toEqual([b.id]);
  expect(findStuckSpans({}, dir)).toEqual([]);
});

test("search finds literal matching message outside the preview tail and limits to project", () => {
  const path = join(dir, "index.sqlite3");
  const db = new Database(path);
  db.exec("CREATE TABLE sessions(key, cwd, project_key); CREATE TABLE messages(session_key,event_id,seq,kind,timestamp,text)");
  db.exec("INSERT INTO sessions VALUES ('s','/work','x'),('t','/else','y')");
  const insert = db.prepare("INSERT INTO messages VALUES (?, ?, ?, 'text', '2026-12-13', ?)");
  insert.run("s", "original", 1, "match [a]%");
  insert.run("t", "other", 1, "match [a]%");
  for (let i = 2; i < 25; i++) insert.run("s", "new" + i, i, "other text");
  db.close();
  expect(searchHistory("[a]%", { path, project: "/work" }).map(h => h.messageId)).toEqual(["original"]);
  expect(searchHistory("[a]%", { path, session: "s" })[0].snippet).toContain("match");
  expect(() => searchHistory("x", { path, limit: 0 })).toThrow();
});

test("Unicode history search scans in order and respects filters and limits", () => {
  const path = join(dir, "unicode.sqlite3");
  const db = new Database(path);
  db.exec("CREATE TABLE sessions(key, cwd, project_key); CREATE TABLE messages(session_key,event_id,seq,kind,timestamp,text)");
  db.exec("INSERT INTO sessions VALUES ('s','/work','x'),('t','/else','y')");
  const insert = db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)");
  insert.run("s", "old", 1, "message", "2026-12-13", "Começa amanhã cedo");
  insert.run("s", "new", 2, "text", "2026-12-13", "Amanhã tem reunião");
  insert.run("t", "other", 3, "text", "2026-12-13", "amanhã");
  insert.run("s", "ignored", 4, "tool", "2026-12-13", "amanhã");
  for (let i = 5; i < 270; i++) insert.run("s", `noise${i}`, i, "text", "2026-12-13", "sem resultado");
  db.close();
  const hits = searchHistory("AMANHÃ", { path, project: "/work", limit: 2 });
  expect(hits.map(hit => hit.messageId)).toEqual(["new", "old"]);
  expect(hits[0].snippet).toContain("Amanhã");
  expect(searchHistory("AMANHÃ", { path, session: "s", limit: 1 }).map(hit => hit.messageId)).toEqual(["new"]);
  expect(searchHistory("AMANHÃ", { path, session: "t" }).map(hit => hit.messageId)).toEqual(["other"]);
});

test("radar retains failed upstream dependencies until verified", () => {
  const stages = [{ id: "build", state: "failed" }, { id: "review", state: "queued", deps: ["build"] }];
  expect(findBlocked(radarJobs(stages))[0].reason).toBe("blocked");
  stages[0].state = "done";
  expect(findBlocked(radarJobs(stages))[0].reason).toBe("idle");
});

test("turn diff preserves indentation, ignores git metadata and refuses non-advancing pages", () => {
  const file = join(dir, "turn.diff");
  const diff = makeDiff({ before: "  old", after: " new" });
  writeFileSync(file, formatDiff(diff));
  expect(readDiffFile(file).unified).toBe(diff.unified);
  expect(readDiffFile(file).lines.map(l => l.content)).toEqual(diff.lines.map(l => l.content));
  for (const pageSize of [0, -1, NaN, 0.5]) expect(() => paginate(diff, { pageSize })).toThrow();
  const patch = "diff --git a/f b/f\nindex aa..bb\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n";
  writeFileSync(file, patch + patch);
  expect(readDiffFile(file)).toMatchObject({ added: 2, removed: 2 });
});
