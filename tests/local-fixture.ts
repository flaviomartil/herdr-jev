import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeBin } from "./helpers.js";

export interface LocalFixture {
  repo: string;
  dir: string;
  command: (name: string) => string;
  commandOf: (name: string, argv: string[]) => string;
  script: (name: string, body: string) => string;
  commit: (file: string, content: string) => void;
  cleanup: () => void;
}

const GIT = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync(GIT, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
}

export const REVIEW_FINDING = `[{ file: "a.txt", line: 1, evidence: "one", severity: "high", confidence: "high" }]`;

export function reviewReportSource(findings: string): string {
  return `const context = JSON.parse(process.env.AI_HARNESS_REVIEW_CONTEXT || "null");
const reference = { file: "a.txt", line: 1, evidence: "one" };
const report = { schemaVersion: 1, context, coverage: { changedFiles: "complete", graph: "absent", impact: { source: "source-fallback", limitPerCategory: 50, truncated: false,
  searchFileLimit: 2000, searchByteLimit: 10000000, searches: [{ category: "callers", query: "one", matches: 1 }, { category: "dependents", query: "no-such-dependent-anywhere", matches: 0 },
  { category: "tests", query: "one", matches: 1 }], callers: [reference], dependents: [], tests: [reference] } }, findings: ${findings} };
console.log("REVIEW_GATE_REPORT: " + JSON.stringify(report));`;
}

export function createLocalFixture(): LocalFixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "local-fixture-")));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const script = (name: string, body: string) => writeFakeBin(join(dir, name), `#!${process.execPath}\n${body}\n`);
  const command = (name: string) => {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify([join(dir, name)]));
    return path;
  };
  script("verify-pass", "process.exit(0);");
  script("verify-fail", `console.log("check failed: a.txt"); process.exit(1);`);
  script("reviewer-approve", `console.log("looks good");\n${reviewReportSource("[]")}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-reject", `console.log("a.txt is wrong");\n${reviewReportSource(REVIEW_FINDING)}\nconsole.log("REVIEW_GATE_VERDICT: CHANGES_REQUIRED");`);
  script("reviewer-silent", `console.log("no verdict here");`);
  script("reviewer-no-report", `console.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-mutating", `const { appendFileSync } = require("node:fs"); appendFileSync(process.cwd() + "/a.txt", "changed while judging\\n");\n${reviewReportSource("[]")}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-context", `const { writeFileSync, readFileSync } = require("node:fs");
writeFileSync(process.env.CONTEXT_FILE, JSON.stringify({ env: process.env.AI_HARNESS_REVIEW_CONTEXT || null, digest: process.env.AI_HARNESS_REVIEW_CHANGED_FILES_DIGEST || null, stdin: readFileSync(0, "utf8") }));\n${reviewReportSource("[]")}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-wrong-head", `console.log("looks good");\n${reviewReportSource("[]").replace("const report =", 'context.head = "0".repeat(40); const report =')}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-bad-evidence", `console.log("looks good");\n${reviewReportSource("[]").replace('callers: [reference]', 'callers: [{ file: "a.txt", line: 1, evidence: "text that is not in the file" }]')}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-hidden-search", `console.log("looks good");\n${reviewReportSource("[]").replace('query: "no-such-dependent-anywhere", matches: 0', 'query: "one", matches: 0')}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-approve-with-findings", `console.log("looks good");\n${reviewReportSource(REVIEW_FINDING)}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-flood", `(async () => {
  const write = (text) => new Promise((resolve) => process.stdout.write(text, resolve));
  const filler = "x".repeat(1024 * 1024 - 1) + "\\n";
  for (let index = 0; index < 31; index++) await write(filler);
  await write("REVIEW_GATE_VERDICT: APPROVE\\n");
  for (let index = 0; index < 3; index++) await write(filler);
  await write("real findings: a.txt is wrong\\nREVIEW_GATE_VERDICT: CHANGES_REQUIRED\\n");
})();`);
  script("verify-noisy", `console.log("quiet-success-output-should-not-persist"); process.exit(0);`);
  script("verify-leaky", `console.log("fetching https://deploy:" + process.env.LEAK_PASSWORD + "@git.example.test/org/repo.git"); console.log("Authorization: " + "Bearer " + process.env.LEAK_TOKEN); process.exit(1);`);
  script("reviewer-hang", `const { spawn } = require("node:child_process"); const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.PID_FILE, JSON.stringify([process.pid, child.pid]));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);`);
  const commandOf = (name: string, argv: string[]) => {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify(argv));
    return path;
  };
  const commit = (file: string, content: string) => {
    writeFileSync(join(repo, file), content);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", `update ${file}`);
  };
  return { repo, dir, command, commandOf, script, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
