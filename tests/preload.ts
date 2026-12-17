import { setDefaultTimeout } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// On macOS os.tmpdir() is /var/..., a symlink to /private/var/.... Production code
// resolves paths with realpathSync, so pin tests to the same canonical temp root.
const configuredTmpdir = tmpdir();
const canonicalTmpdir = realpathSync(configuredTmpdir);
// NOSONAR: tests only use this as the mkdtempSync root; it is not a shared file destination.
if (canonicalTmpdir !== configuredTmpdir) process.env.TMPDIR = canonicalTmpdir;

const AMBIENT = new Set(["HERDR_PANE_ID", "HERDR_TERMINAL_ID", "HERDR_ENV", "HERDR_SOCKET_PATH"]);

for (const key of Object.keys(process.env)) {
  if (key.startsWith("HERDR_JEV_") || key.startsWith("HERDR_PLUGIN_") || AMBIENT.has(key)) delete process.env[key];
}
process.env.HERDR_JEV_STATE_DIR = mkdtempSync(join(tmpdir(), "herdr-jev-test-state-"));
process.env.HERDR_JEV_CONFIG_DIR = mkdtempSync(join(tmpdir(), "herdr-jev-test-config-"));
process.env.HERDR_JEV_TEST_GUARD = '1';
process.env.AI_HARNESS_TEST_GUARD = '1';

// Process start-up is several times slower on Windows (every fake CLI goes through cmd.exe
// and sh), so the 5 s default turns slow-but-passing tests into timeouts there.
if (process.platform === "win32") setDefaultTimeout(30_000);
