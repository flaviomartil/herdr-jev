import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import * as realFs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const realFsExports = { ...realFs };
const realRenameSync = realFsExports.renameSync;
let blockedRenameTarget: string | null = null;
let installAdapter: typeof import("../src/adapters/install.js").installAdapter;

beforeAll(async () => {
  mock.module("node:fs", () => ({
    ...realFsExports,
    renameSync: (from: string, to: string) => {
      if (blockedRenameTarget !== null && to === blockedRenameTarget) {
        throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), {
          code: "EXDEV",
        });
      }
      return realRenameSync(from, to);
    },
  }));
  ({ installAdapter } = await import("../src/adapters/install.js"));
});

afterAll(() => {
  blockedRenameTarget = null;
  mock.module("node:fs", () => realFsExports);
});

test("finalizes the backup before replacing the plugin", () => {
  const dir = mkdtempSync(join(tmpdir(), "adapter-install-order-"));
  try {
    const destPath = join(dir, "plugins", "herdr-jev.js");
    const backupPath = join(dir, "backup", "herdr-jev.js.bak");

    installAdapter("opencode", { destPath, backupPath });
    const oldContent = readFileSync(destPath, "utf8");
    expect(oldContent).not.toContain("../shared/events-runtime.js");
    expect(oldContent).toContain("HerdrJevPlugin");

    const nextSource = join(dir, "next-plugin.js");
    writeFileSync(nextSource, "// next plugin\n");

    blockedRenameTarget = backupPath;
    expect(() => installAdapter("opencode", { destPath, backupPath, sourcePath: nextSource })).toThrow(/EXDEV/);
    expect(readFileSync(destPath, "utf8")).toBe(oldContent);

    const tmpFiles = (target: string) => readdirSync(dirname(target)).filter((entry) => entry.endsWith(".tmp"));
    expect(tmpFiles(destPath)).toEqual([]);
    expect(tmpFiles(backupPath)).toEqual([]);
  } finally {
    blockedRenameTarget = null;
    rmSync(dir, { recursive: true, force: true });
  }
});
