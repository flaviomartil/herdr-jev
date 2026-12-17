import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeBin } from "./helpers.js";

export interface LocalFixture {
  repo: string;
  dir: string;
  command: (name: string) => string;
  script: (name: string, body: string) => string;
  commit: (file: string, content: string) => void;
  cleanup: () => void;
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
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
  script("reviewer-approve", `console.log("looks good\\nREVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-reject", `console.log("a.txt is wrong\\nREVIEW_GATE_VERDICT: CHANGES_REQUIRED");`);
  script("reviewer-silent", `console.log("no verdict here");`);
  script("reviewer-mutating", `const { appendFileSync } = require("node:fs"); appendFileSync(process.cwd() + "/a.txt", "changed while judging\\n"); console.log("REVIEW_GATE_VERDICT: APPROVE");`);
  script("reviewer-hang", `const { spawn } = require("node:child_process"); const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.PID_FILE, JSON.stringify([process.pid, child.pid]));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);`);
  const commit = (file: string, content: string) => {
    writeFileSync(join(repo, file), content);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", `update ${file}`);
  };
  return { repo, dir, command, script, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
