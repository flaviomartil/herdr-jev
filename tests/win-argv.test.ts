import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { resolveWindowsCommand, safeSpawnArgv, UnsafeBatchArgvError, unwrapNpmShim } from "../src/herdr/win-argv.ts";

const NODE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*',
  "",
].join("\r\n");

const EXE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
  "",
].join("\r\n");

const NPM = "C:\\Users\\dev\\AppData\\Roaming\\npm";

function fakeFs(files: Record<string, string>) {
  const norm = (p: string) => win32.normalize(p).toLowerCase();
  const table = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return {
    isFile: (p: string) => table.has(norm(p)),
    readText: (p: string) => {
      const text = table.get(norm(p));
      if (text === undefined) throw new Error(`ENOENT ${p}`);
      return text;
    },
  };
}

const INJECTION = 'hello" & echo INJECTED_%USERNAME% & echo "x';

describe("safeSpawnArgv", () => {
  test("leaves argv alone off Windows", () => {
    const argv = ["opencode", "run", INJECTION];
    expect(safeSpawnArgv(argv, { platform: "linux" })).toEqual(argv);
  });

  test("unwraps an npm node shim to node + script, so cmd.exe never sees the prompt", () => {
    const fs = fakeFs({
      [`${NPM}\\opencode.cmd`]: NODE_SHIM,
      [`${NPM}\\node_modules\\opencode-ai\\bin\\opencode`]: "#!/usr/bin/env node",
    });
    const env = { PATH: `C:\\Windows\\System32;${NPM}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    expect(safeSpawnArgv(["opencode", "run", INJECTION], { platform: "win32", env, ...fs })).toEqual([
      "node",
      win32.join(NPM, "node_modules", "opencode-ai", "bin", "opencode"),
      "run",
      INJECTION,
    ]);
  });

  test("prefers the node.exe that sits next to the shim, as the shim itself does", () => {
    const fs = fakeFs({
      [`${NPM}\\opencode.cmd`]: NODE_SHIM,
      [`${NPM}\\node.exe`]: "",
      [`${NPM}\\node_modules\\opencode-ai\\bin\\opencode`]: "",
    });
    const out = safeSpawnArgv(["opencode", "x"], { platform: "win32", env: { Path: NPM }, ...fs });
    expect(out[0]).toBe(win32.join(NPM, "node.exe"));
  });

  test("unwraps an npm shim around a native exe to the exe", () => {
    const exe = win32.join(NPM, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    const fs = fakeFs({ [`${NPM}\\claude.cmd`]: EXE_SHIM, [exe]: "" });
    expect(safeSpawnArgv(["claude", "-p", INJECTION], { platform: "win32", env: { PATH: NPM }, ...fs })).toEqual([exe, "-p", INJECTION]);
  });

  test("does not touch a command that resolves to an .exe", () => {
    const fs = fakeFs({ [`${NPM}\\kimi.exe`]: "", [`${NPM}\\kimi.cmd`]: NODE_SHIM });
    const argv = ["kimi", "-p", INJECTION];
    expect(safeSpawnArgv(argv, { platform: "win32", env: { PATH: NPM, PATHEXT: ".EXE;.CMD" }, ...fs })).toEqual(argv);
  });

  test("refuses cmd.exe metacharacters for a batch file it cannot unwrap", () => {
    const fs = fakeFs({ [`${NPM}\\agy.cmd`]: "@echo off\r\nnode C:\\tools\\agy.js %*\r\n" });
    const opts = { platform: "win32" as const, env: { PATH: NPM }, ...fs };
    expect(() => safeSpawnArgv(["agy", `-p=${INJECTION}`], opts)).toThrow(UnsafeBatchArgvError);
    for (const ch of ['"', "%", "&", "|", "<", ">", "^", "!", "\n"]) {
      expect(() => safeSpawnArgv(["agy", `a${ch}b`], opts)).toThrow(UnsafeBatchArgvError);
    }
    expect(safeSpawnArgv(["agy", "-p=plain words, nothing special"], opts)).toEqual(["agy", "-p=plain words, nothing special"]);
  });

  test("an unknown command is left for spawn to report", () => {
    expect(safeSpawnArgv(["nope", "x"], { platform: "win32", env: { PATH: NPM }, ...fakeFs({}) })).toEqual(["nope", "x"]);
  });
});

describe("shim parsing", () => {
  test("a shim whose target is missing is not unwrapped", () => {
    expect(unwrapNpmShim(`${NPM}\\opencode.cmd`, fakeFs({ [`${NPM}\\opencode.cmd`]: NODE_SHIM }))).toBeNull();
  });

  test("a shim that chains to another batch file is not unwrapped", () => {
    const fs = fakeFs({ [`${NPM}\\a.cmd`]: '"%dp0%\\b.cmd" %*\r\n', [`${NPM}\\b.cmd`]: "" });
    expect(unwrapNpmShim(`${NPM}\\a.cmd`, fs)).toBeNull();
  });

  test("PATH lookup follows PATH order and PATHEXT order", () => {
    const fs = fakeFs({ "C:\\a\\tool.cmd": "", "C:\\b\\tool.exe": "", "C:\\a\\tool.bat": "" });
    expect(resolveWindowsCommand("tool", { env: { PATH: "C:\\a;C:\\b", PATHEXT: ".EXE;.BAT;.CMD" }, ...fs })).toBe("C:\\a\\tool.bat");
    expect(resolveWindowsCommand("C:\\b\\tool", { env: { PATHEXT: ".EXE" }, ...fs })).toBe("C:\\b\\tool.exe");
  });
});

// End to end on a real Windows host: a prompt that breaks out of cmd.exe quoting must reach the
// CLI as one literal argument and must not run anything.
describe.skipIf(process.platform !== "win32")("real npm-style shim on Windows", () => {
  test("the injected command does not run and the prompt arrives intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "win-argv-"));
    try {
      const script = join(dir, "node_modules", "fake-cli", "bin", "fake");
      mkdirSync(join(dir, "node_modules", "fake-cli", "bin"), { recursive: true });
      writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
      writeFileSync(join(dir, "fakecli.cmd"), NODE_SHIM.replace("opencode-ai\\bin\\opencode", "fake-cli\\bin\\fake"));
      const env = { ...process.env, PATH: `${dir};${process.env.PATH ?? process.env.Path ?? ""}` };
      const argv = safeSpawnArgv(["fakecli", "run", INJECTION], { env });
      expect(argv[0]).not.toMatch(/\.cmd$/i);
      const result = spawnSync(argv[0]!, argv.slice(1), { env, encoding: "utf8" });
      // Had cmd.exe re-parsed the line, the echo output would follow the JSON and break the parse.
      expect(JSON.parse(result.stdout)).toEqual(["run", INJECTION]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
