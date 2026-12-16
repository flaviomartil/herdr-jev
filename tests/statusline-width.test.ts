import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderStatusLine, sanitizeStatusLineText } from "../src/statusline/render.js";

test("statusline clips wide model names to terminal cells in every style", () => {
  for (const style of ["minimal", "powerline", "arc"] as const) {
    for (const noColor of [true, false]) {
      const output = renderStatusLine({ model: "界".repeat(35) }, { activeRuns: 0, lockouts: [] }, 17, { style, noColor });
      expect(output.split("\n").every(line => Bun.stringWidth(line) <= 17)).toBe(true);
    }
  }
  expect(sanitizeStatusLineText("a😀xyz", 3)).toBe("a…");
  expect(sanitizeStatusLineText("e\u0301xy", 3)).toBe("e\u0301xy");
});

test("one path with staged and unstaged edits counts once in the dirty total", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-git-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const options = { cwd: dir, env };
  try {
    execFileSync("git", ["init", "-q"], options);
    writeFileSync(join(dir, "example"), "first");
    execFileSync("git", ["add", "example"], options);
    writeFileSync(join(dir, "example"), "second");
    const render = new URL("../src/statusline/render.ts", import.meta.url).href;
    const script = `import { readGitStatus } from ${JSON.stringify(render)}; console.log(JSON.stringify(readGitStatus(process.cwd())));`;
    const status = execFileSync(process.execPath, ["-e", script], { ...options, encoding: "utf8" });
    expect(JSON.parse(status)).toMatchObject({ dirty: 1, staged: 1, unstaged: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
