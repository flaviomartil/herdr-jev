import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHttpServer } from "../src/server/http-server.js";

const root = mkdtempSync(join(tmpdir(), "jev-review-cli-"));
const stateDir = join(root, "state");
const env = { ...process.env, HOME: join(root, "home"), HERDR_JEV_STATE_DIR: stateDir, HERDR_JEV_CONFIG_DIR: join(root, "config"), HERDR_JEV_TEST_GUARD: "1", AI_HARNESS_TEST_GUARD: "1" };
const cwd = resolve(import.meta.dir, "..");
const run = (...args: string[]) => spawnSync(process.execPath, ["run", "src/cli.ts", ...args], { cwd, env, encoding: "utf8" });
const planArgs = ["--session-id", "session-1", "--operation-id", "operation-1", "--tool", "bash", "--summary", "build", "--model", "model-1", "--cwd", root, "--prompt", `touch ${join(root, "executed")}`, "--danger", "high"];
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("approval commands", () => {
  test("registers internal descriptions and preserves approvals --json", () => {
    const inventory = run("commands", "--json");
    expect(inventory.status).toBe(0);
    const internal = JSON.parse(inventory.stdout).internal as { name: string; description: string }[];
    for (const name of ["trace", "turn-diff", "radar-deps", "presets", "mobile", "approvals", "checkpoint"]) {
      expect(internal.find(item => item.name === name)?.description).toBeTruthy();
    }
    expect(JSON.parse(run("approvals", "--json").stdout)).toEqual([]);
  });

  test("requires bindings and recovers only the exact decided plan", () => {
    expect(run("approvals", "request", "cli-1", "--tool", "bash", "--summary", "build").status).not.toBe(0);
    const request = run("approvals", "request", "cli-1", ...planArgs);
    expect(request.status).toBe(0);
    expect(JSON.parse(request.stdout).plan).toMatchObject({ id: "cli-1", sessionId: "session-1", operationId: "operation-1" });
    expect(JSON.parse(run("approvals", "recover", "cli-1", ...planArgs).stdout)).toBeNull();
    expect(JSON.parse(run("approvals", "list", "--json").stdout)).toHaveLength(1);
    expect(JSON.parse(run("approvals", "--json", "list").stdout)).toHaveLength(1);
    expect(run("approvals", "decide", "cli-1", "approve").status).not.toBe(0);
    expect(run("approvals", "decide", "cli-1", "approve", "--session-id", "wrong", "--operation-id", "operation-1").status).not.toBe(0);
    expect(run("approvals", "decide", "cli-1", "unknown", "--session-id", "session-1", "--operation-id", "operation-1").status).not.toBe(0);
    const decision = run("approvals", "decide", "cli-1", "reject", "--session-id", "session-1", "--operation-id", "operation-1", "--by", "reviewer");
    expect(decision.status).toBe(0);
    expect(JSON.parse(decision.stdout)).toMatchObject({ decision: "reject", decisionBy: "reviewer" });
    expect(JSON.parse(run("approvals", "recover", "cli-1", ...planArgs).stdout).decision).toBe("reject");
    expect(run("approvals", "recover", "cli-1", ...planArgs, "--summary", "changed").status).not.toBe(0);
    expect(run("approvals", "decide", "cli-1", "approve", "--session-id", "session-1", "--operation-id", "operation-1").status).not.toBe(0);
    expect(existsSync(join(root, "executed"))).toBe(false);
  });

  test("a CLI request can be approved through the mobile API and recovered locally", async () => {
    const request = run("approvals", "request", "mobile-1", ...planArgs);
    expect(request.status).toBe(0);
    const token = randomUUID();
    const app = await startHttpServer({ enabled: true, token, stateDir, port: 0 });
    try {
      const response = await fetch(`${app.url}/approvals/mobile-1/decide`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", sessionId: "session-1", operationId: "operation-1" }),
      });
      expect(response.status).toBe(200);
      const recovered = run("approvals", "recover", "mobile-1", ...planArgs);
      expect(recovered.status).toBe(0);
      expect(JSON.parse(recovered.stdout).decision).toBe("approve");
      expect(existsSync(join(root, "executed"))).toBe(false);
    } finally {
      await app.close();
    }
  });
});
