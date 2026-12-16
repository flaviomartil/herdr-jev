import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { basename, delimiter, extname, join } from "node:path";
import { expect } from "bun:test";

/** NTFS has no POSIX permission bits: 0600/0700 checks only mean something elsewhere. */
export const POSIX_MODES = process.platform !== "win32";
// Windows cannot deliver a catchable signal to another process: kill() ends it at once, so signal handlers never run.
export const POSIX_SIGNALS = process.platform !== "win32";

/**
 * Prepend a directory of fake binaries to a PATH value, with the platform's separator. On
 * Windows, the shebang scripts already in it get their `.cmd` shims (see windowsShim).
 */
export function prependPath(dir: string, path: string | undefined = process.env.PATH): string {
  shimDir(dir);
  return path ? `${dir}${delimiter}${path}` : dir;
}

/** Write Windows shims for every extensionless shebang script in `dir`. No-op elsewhere. */
export function shimDir(dir: string): void {
  if (process.platform !== "win32" || !existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (extname(name) || !statSync(file).isFile()) continue;
    if (readFileSync(file, "utf8").startsWith("#!")) windowsShim(file);
  }
}

/**
 * Windows neither runs an extensionless shebang script nor finds one on PATH. There, write a
 * `<file>.cmd` next to the script that runs it with its interpreter, and return that path.
 * Elsewhere return the script itself.
 */
export function windowsShim(file: string): string {
  if (process.platform !== "win32" || !existsSync(file) || file.endsWith(".cmd")) return file;
  const shebang = /^#!\s*(\S+)(?:[ \t]+(\S+))?/.exec(readFileSync(file, "utf8"));
  const prog = shebang ? (basename(shebang[1]!) === "env" && shebang[2] ? shebang[2] : shebang[1]!) : "sh";
  const name = basename(prog).replace(/\.exe$/i, "");
  const runner = name === "sh" || name === "bash" ? name : name === "node" || name === "bun" ? `"${process.execPath}"` : `"${prog}"`;
  writeFileSync(`${file}.cmd`, `@${runner} "%~dp0${basename(file)}" %*\r\n`);
  return `${file}.cmd`;
}

/** Write an executable fake binary (with its Windows shim) and return the path to run it by. */
export function writeFakeBin(file: string, body: string): string {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return windowsShim(file);
}

/** HOME for POSIX code, USERPROFILE for os.homedir() on Windows. */
export function homeEnv(home: string): { HOME: string; USERPROFILE: string } {
  return { HOME: home, USERPROFILE: home };
}

/** A fresh temporary home directory, as both HOME and USERPROFILE. */
export function tempHomeEnv(): { HOME: string; USERPROFILE: string } {
  return homeEnv(createTempHome());
}

export function isolateTestEnv(...keys: string[]): () => void {
  const saved = keys.map(key => [key, process.env[key]] as const);
  for (const [key] of saved) delete process.env[key];
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export function createTestStateDir(): { stateDir: string; cleanup: () => void } {
  const stateDir = mkdtempSync(join(tmpdir(), "herdr-jev-test-state-"));
  const prev = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = stateDir;
  return {
    stateDir,
    cleanup: () => {
      if (prev === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prev;
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

const tempHomes: string[] = [];

export function createTempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "herdr-jev-test-home-"));
  tempHomes.push(home);
  return home;
}

process.on("exit", () => {
  for (const home of tempHomes) rmSync(home, { recursive: true, force: true });
});

export function assertNoRealHomeStateLeaks(): void {
  const realHome = homedir();
  const realGridDir = join(realHome, ".local/state/herdr-jev/grid");
  const leakedFiles = ["parent-1.json", "pane-42.json", "agy-pane-1.json", "caller-pane.json", "caller-1.json"];
  for (const file of leakedFiles) {
    expect(existsSync(join(realGridDir, file))).toBe(false);
  }
}

import { writeFileSync, chmodSync } from "node:fs";
export function createFakeHerdr(dir: string, options?: { defaultAgentStatus?: string; logFile?: string }): string {
  const fakeHerdr = join(dir, "herdr");
  const script = `#!${process.execPath}
const args = process.argv.slice(2);
${options?.logFile ? `require("node:fs").appendFileSync(${JSON.stringify(options.logFile)}, JSON.stringify(args) + "\\n");` : ""}
let afterDashDash = false;
for (const arg of args) {
  if (arg === "--") {
    afterDashDash = true;
    continue;
  }
  if (afterDashDash && !arg.startsWith("--")) {
    console.error("usage error: unexpected -- before positional");
    process.exit(2);
  }
  if (!afterDashDash && arg.startsWith("-") && args[0] === "agent" && args[1] === "prompt" && arg === args[args.length - 1]) {
    console.error("usage error: text looks like a flag");
    process.exit(2);
  }
}
if (args[0] === "pane" && (args[1] === "report-agent" || args[1] === "release-agent")) {
  if (args[2] && args[2].startsWith("-")) {
    console.error("unknown option: " + (args[3] || args[2]));
    process.exit(1);
  }
}
if (args[0] === "pane" && args[1] === "get") {
  const paneId = args[args.length - 1];
  if (paneId === "missing:pane" || paneId === "unknown:pane" || paneId === "w1:missing" || paneId === "wZZ:missing" || paneId === "w1:stale") {
    console.log(JSON.stringify({ error: "pane_not_found" }));
    process.exit(1);
  }
}
if (args[0] === "agent" && args[1] === "get") {
  const paneId = args[2] || args[args.length - 1];
  const status = process.env.FAKE_HERDR_AGENT_STATUS || "${options?.defaultAgentStatus || 'idle'}";
  console.log(JSON.stringify({ result: { agent: { pane_id: paneId, agent_status: status } } }));
  process.exit(0);
}
process.exit(0);
`;
  writeFileSync(fakeHerdr, script, "utf8");
  chmodSync(fakeHerdr, 0o755);
  return windowsShim(fakeHerdr);
}
