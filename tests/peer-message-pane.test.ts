import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createTempHome, homeEnv, writeFakeBin } from "./helpers";

function send(first: string, second: string) {
  const home = homeEnv(createTempHome());
  const log = join(home.HOME, "calls");
  const bin = writeFakeBin(join(home.HOME, "herdr"), `#!/usr/bin/env bun
const fs = require("node:fs");
const log = ${JSON.stringify(log)};
const [, action, target] = process.argv.slice(2);
const pane_id = fs.existsSync(log) ? ${JSON.stringify(second)} : ${JSON.stringify(first)};
fs.appendFileSync(log, action + " " + target + "\\n");
console.log(JSON.stringify({ result: { agent: { pane_id, agent_status: action === "prompt" ? "working" : "idle" } } }));
`);
  const cli = join(import.meta.dir, "../src/cli.ts");
  const result = spawnSync(process.execPath, [cli, "peer-message", "--expected-pane-id", "w1:p1", "--", "worker", "--fix"], {
    encoding: "utf8",
    env: { ...process.env, ...home, HERDR_BIN_PATH: bin, HERDR_JEV_STATE_DIR: home.HOME },
    timeout: 10000,
  });
  expect(existsSync(log), result.error?.message || result.stderr).toBe(true);
  return { ...result, calls: readFileSync(log, "utf8").trim().split("\n") };
}

it.skipIf(!Bun.which("flock"))("rejects a reassigned peer before sending, including during reservation", () => {
  const changed = send("w1:p2", "w1:p2");
  const raced = send("w1:p1", "w1:p2");
  for (const result of [changed, raced]) {
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({ error: "Peer pane identity changed" });
  }
  expect(changed.calls).toEqual(["get worker"]);
  expect(raced.calls).toEqual(["get worker", "get w1:p1"]);
});

it.skipIf(!Bun.which("flock"))("uses the original pane for status, draft checks and delivery", () => {
  const result = send("w1:p1", "w1:p1");
  expect(result.status, result.stderr).toBe(0);
  expect(result.calls).toEqual(["get worker", "get w1:p1", "read w1:p1", "get w1:p1", "prompt w1:p1"]);
});
