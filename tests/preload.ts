import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const configuredTmpdir = tmpdir();
const canonicalTmpdir = realpathSync(configuredTmpdir);
if (canonicalTmpdir !== configuredTmpdir) process.env.TMPDIR = canonicalTmpdir; // NOSONAR

const AMBIENT = new Set(["HERDR_PANE_ID", "HERDR_TERMINAL_ID", "HERDR_ENV", "HERDR_SOCKET_PATH", "HC_TERMINAL", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HC_SESSION"]);

for (const key of Object.keys(process.env)) {
  if (key.startsWith("HERDR_JEV_") || key.startsWith("HERDR_PLUGIN_") || AMBIENT.has(key)) delete process.env[key];
}
const testStateDir = mkdtempSync(join(tmpdir(), "herdr-jev-test-state-"));
const testConfigDir = mkdtempSync(join(tmpdir(), "herdr-jev-test-config-"));
process.env.HERDR_JEV_STATE_DIR = testStateDir;
process.env.HERDR_JEV_CONFIG_DIR = testConfigDir;
try {
  beforeAll(() => {
    mkdirSync(testStateDir, { recursive: true });
    mkdirSync(testConfigDir, { recursive: true });
  });
  afterAll(() => {
    rmSync(testStateDir, { recursive: true, force: true });
    rmSync(testConfigDir, { recursive: true, force: true });
  });
} catch {
  void 0;
}
process.env.HERDR_JEV_TEST_GUARD = '1';
process.env.AI_HARNESS_TEST_GUARD = '1';

// Process start-up is several times slower on Windows (every fake CLI goes through cmd.exe
// and sh), so the 5 s default turns slow-but-passing tests into timeouts there.
if (process.platform === "win32") setDefaultTimeout(30_000);
