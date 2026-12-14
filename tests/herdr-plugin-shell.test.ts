import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

test("route.sh and triad.sh avoid bare empty-array expansion under set -u", () => {
  for (const name of ["route.sh", "triad.sh"]) {
    const script = readFileSync(join(import.meta.dir, "../herdr-plugin", name), "utf8");
    const withoutSafe = script.replaceAll('${args[@]+"${args[@]}"}', "");
    expect(withoutSafe, name).not.toContain('"${args[@]}"');
    expect(script, name).toContain('${args[@]+"${args[@]}"}');
  }
  const repoDir = join(import.meta.dir, "..");
  const dir = mkdtempSync(join(tmpdir(), "herdr-plugin-shell-"));
  const mock = join(dir, "jev-mock");
  const outFile = join(dir, "args.txt");
  writeFileSync(mock, `#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$JEV_MOCK_OUT"\n`, "utf8");
  chmodSync(mock, 0o755);
  const env = { ...process.env, HERDR_JEV_BIN: mock, HERDR_BIN_PATH: join(dir, "herdr"), JEV_MOCK_OUT: outFile };
  const run = (scriptName: string, input: string) => {
    const res = spawnSync("bash", [join(repoDir, "herdr-plugin", scriptName)], { env, cwd: repoDir, encoding: "utf8", input, timeout: 30000 });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    return readFileSync(outFile, "utf8").trim().split("\n");
  };
  try {
    expect(run("route.sh", "do the thing\n\n\n\n\n")).toEqual(["route", "do the thing"]);
    expect(run("route.sh", "do the thing\ncodex\nsome-model\ntab\n\n")).toEqual(["route", "do the thing", "--client", "codex", "--model", "some-model", "--tab"]);
    expect(run("triad.sh", "triad task\n\n\n\nchecks.json\n\n")).toEqual(["route", "triad task", "--triad", "--wait", "--verify-command-json", "checks.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
