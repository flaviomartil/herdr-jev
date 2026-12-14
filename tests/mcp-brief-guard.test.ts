import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deniedByReadRules, validateMcpBriefFile } from "../src/mcp/brief-guard";
import { readBrief } from "../src/panes/slim-prompt";

let root = "";
let cwd = "";
let state = "";
let outside = "";
let fakeTmp = "";
let home = "";
let account = "";
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-brief-")));
  for (const name of ["repo", "state", "outside", "tmp", "home", "account"]) mkdirSync(join(root, name));
  [cwd, state, outside, fakeTmp, home, account] = ["repo", "state", "outside", "tmp", "home", "account"].map((n) => join(root, n));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const opts = (extra: Record<string, unknown> = {}) => ({ cwd, stateDir: state, tmpDir: fakeTmp, home, env: { CLAUDE_CONFIG_DIR: account }, ...extra });
const write = (path: string, text = "brief\n") => {
  writeFileSync(path, text);
  return path;
};

test("MCP briefFile is accepted inside cwd, the state dir or the temp dir, and resolved to its real path", () => {
  expect(validateMcpBriefFile(write(join(cwd, "a.md")), opts())).toBe(join(cwd, "a.md"));
  expect(validateMcpBriefFile("a.md", opts())).toBe(join(cwd, "a.md"));
  expect(validateMcpBriefFile(write(join(state, "b.md")), opts())).toBe(join(state, "b.md"));
  expect(validateMcpBriefFile(write(join(fakeTmp, "c.md")), opts())).toBe(join(fakeTmp, "c.md"));
});

test("MCP briefFile accepts a file named ..brief.md inside cwd", () => {
  expect(validateMcpBriefFile(write(join(cwd, "..brief.md")), opts())).toBe(join(cwd, "..brief.md"));
});

test("MCP briefFile outside the allowed roots, through .. or via a symlinked directory is rejected", () => {
  const secret = write(join(outside, "secret.md"));
  expect(() => validateMcpBriefFile(secret, opts())).toThrow("must be inside");
  expect(() => validateMcpBriefFile("../outside/secret.md", opts())).toThrow("must be inside");
  symlinkSync(outside, join(cwd, "linked-dir"));
  expect(() => validateMcpBriefFile(join(cwd, "linked-dir", "secret.md"), opts())).toThrow("must be inside");
});

test("MCP briefFile rejects symlinks, non-regular files, missing files and bad input", () => {
  const target = write(join(cwd, "real.md"));
  symlinkSync(target, join(cwd, "link.md"));
  expect(() => validateMcpBriefFile(join(cwd, "link.md"), opts())).toThrow("must not be a symlink");
  expect(() => validateMcpBriefFile(cwd, opts())).toThrow("not a regular file");
  expect(() => validateMcpBriefFile(join(cwd, "missing.md"), opts())).toThrow("unreadable");
  expect(() => validateMcpBriefFile("", opts())).toThrow("non-empty path");
  expect(() => validateMcpBriefFile(42, opts())).toThrow("non-empty path");
});

test("MCP briefFile respects Read deny rules from the account and the project", () => {
  write(join(cwd, "secrets.md"));
  write(join(cwd, "notes.md"));
  mkdirSync(join(cwd, "private"));
  write(join(cwd, "private", "x.md"));
  writeFileSync(join(account, "settings.json"), JSON.stringify({ permissions: { deny: ["Read(./secrets.md)", "Bash(rm:*)"] } }));
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(/private/**)"] } }));
  expect(() => validateMcpBriefFile(join(cwd, "secrets.md"), opts())).toThrow("denied by the permission rule Read(./secrets.md)");
  expect(() => validateMcpBriefFile(join(cwd, "private", "x.md"), opts())).toThrow("Read(/private/**)");
  expect(validateMcpBriefFile(join(cwd, "notes.md"), opts())).toBe(join(cwd, "notes.md"));
  writeFileSync(join(account, "settings.json"), JSON.stringify({ permissions: { deny: ["Read"] } }));
  expect(() => validateMcpBriefFile(join(cwd, "notes.md"), opts())).toThrow("denied");
  rmSync(join(account, "settings.json"));
});

test("Read deny rule forms: //absolute, ~/home and globs", () => {
  writeFileSync(join(account, "settings.json"), JSON.stringify({ permissions: { deny: [`Read(/${state}/**)`, "Read(~/.ssh/**)", "Read(**/*.key)"] } }));
  const o = { cwd, env: { CLAUDE_CONFIG_DIR: account }, home };
  expect(deniedByReadRules([join(state, "deep", "a.md")], o)).toBe(`Read(/${state}/**)`);
  expect(deniedByReadRules([join(home, ".ssh", "id")], o)).toBe("Read(~/.ssh/**)");
  expect(deniedByReadRules([join(cwd, "a", "b.key")], o)).toBe("Read(**/*.key)");
  expect(deniedByReadRules([join(cwd, "ok.md")], o)).toBeUndefined();
  rmSync(join(account, "settings.json"));
});

test("Read deny globs: * stays in a segment, ? is one character, ** crosses directories", () => {
  mkdirSync(join(cwd, "nested", "deep"), { recursive: true });
  mkdirSync(join(cwd, "nested", "x"), { recursive: true });
  mkdirSync(join(cwd, "sub", "deep"), { recursive: true });
  mkdirSync(join(cwd, "subdir"), { recursive: true });
  for (const path of [
    join(cwd, "a.md"), join(cwd, "abc.md"), join(cwd, "ac.md"), join(cwd, "abbc.md"),
    join(cwd, "file.txt"), join(cwd, "a+b.md"), join(cwd, "nested", "a.md"),
    join(cwd, "nested", "deep", "a.md"), join(cwd, "nested", "x", "a.md"),
    join(cwd, "sub", "a.md"), join(cwd, "sub", "deep", "a.md"), join(cwd, "subdir", "a.md"),
  ]) write(path);
  const o = { cwd, env: { CLAUDE_CONFIG_DIR: account }, home };
  const deny = (rules: string[], path: string) => {
    writeFileSync(join(account, "settings.json"), JSON.stringify({ permissions: { deny: rules } }));
    return deniedByReadRules([path], o);
  };
  expect(deny(["Read(*.md)"], join(cwd, "a.md"))).toBe("Read(*.md)");
  expect(deny(["Read(*.md)"], join(cwd, "file.txt"))).toBeUndefined();
  expect(deny(["Read(*.md)"], join(cwd, "nested", "a.md"))).toBeUndefined();
  expect(deny(["Read(**/*.md)"], join(cwd, "a.md"))).toBe("Read(**/*.md)");
  expect(deny(["Read(**/*.md)"], join(cwd, "nested", "deep", "a.md"))).toBe("Read(**/*.md)");
  expect(deny(["Read(**/*.md)"], join(cwd, "file.txt"))).toBeUndefined();
  expect(deny(["Read(a?c.md)"], join(cwd, "abc.md"))).toBe("Read(a?c.md)");
  expect(deny(["Read(a?c.md)"], join(cwd, "ac.md"))).toBeUndefined();
  expect(deny(["Read(a?c.md)"], join(cwd, "abbc.md"))).toBeUndefined();
  expect(deny(["Read(a?c.md)"], join(cwd, "a", "c.md"))).toBeUndefined();
  expect(deny(["Read(nested/*/a.md)"], join(cwd, "nested", "x", "a.md"))).toBe("Read(nested/*/a.md)");
  expect(deny(["Read(nested/*/a.md)"], join(cwd, "nested", "deep", "a.md"))).toBe("Read(nested/*/a.md)");
  expect(deny(["Read(nested/*/a.md)"], join(cwd, "nested", "a.md"))).toBeUndefined();
  expect(deny(["Read(nested/*/a.md)"], join(cwd, "nested", "deep", "x", "a.md"))).toBeUndefined();
  expect(deny(["Read(nested/**/a.md)"], join(cwd, "nested", "a.md"))).toBe("Read(nested/**/a.md)");
  expect(deny(["Read(nested/**/a.md)"], join(cwd, "nested", "deep", "a.md"))).toBe("Read(nested/**/a.md)");
  expect(deny(["Read(nested/**/a.md)"], join(cwd, "nested", "deep", "x", "a.md"))).toBe("Read(nested/**/a.md)");
  expect(deny(["Read(sub/**)"], join(cwd, "sub", "a.md"))).toBe("Read(sub/**)");
  expect(deny(["Read(sub/**)"], join(cwd, "sub", "deep", "a.md"))).toBe("Read(sub/**)");
  expect(deny(["Read(sub/**)"], join(cwd, "sub"))).toBeUndefined();
  expect(deny(["Read(sub/**)"], join(cwd, "subdir", "a.md"))).toBeUndefined();
  expect(deny(["Read(file.txt)"], join(cwd, "file.txt"))).toBe("Read(file.txt)");
  expect(deny(["Read(file.txt)"], join(cwd, "fileXtxt"))).toBeUndefined();
  expect(deny(["Read(a+b.md)"], join(cwd, "a+b.md"))).toBe("Read(a+b.md)");
  expect(deny(["Read(a+b.md)"], join(cwd, "ab.md"))).toBeUndefined();
  expect(deny(["Read(  *.md  )"], join(cwd, "a.md"))).toBe("Read(  *.md  )");
  expect(deny(["Read(*)"], join(cwd, "nested", "deep", "a.md"))).toBe("Read(*)");
  expect(deny(["Read(**)"], join(cwd, "file.txt"))).toBe("Read(**)");
  expect(deny(["Read"], join(cwd, "outside-the-glob.md"))).toBe("Read");
  expect(deny(["Read(foo"], join(cwd, "a.md"))).toBeUndefined();
  expect(deny(["Read(\n)"], join(cwd, "a.md"))).toBeUndefined();
  expect(deny(["Read(a.md) extra"], join(cwd, "a.md"))).toBeUndefined();
  expect(deny(["Bash(rm:*)"], join(cwd, "a.md"))).toBeUndefined();
  rmSync(join(account, "settings.json"));
});

test("the local CLI path stays permissive: readBrief still reads a symlinked brief outside cwd", () => {
  const target = write(join(outside, "cli.md"), "cli brief\n");
  const link = join(outside, "cli-link.md");
  symlinkSync(target, link);
  expect(readBrief(link)).toBe("cli brief\n");
});
