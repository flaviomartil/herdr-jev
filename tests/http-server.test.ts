import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApproval } from "../src/gate/approvals.js";
import { handleRequest, startHttpServer } from "../src/server/http-server.js";

const token = crypto.randomUUID();
const dir = () => mkdtempSync(join(tmpdir(), "http-"));
const plan = { id: "approval-1", sessionId: "session-1", operationId: "operation-1", tool: "bash", summary: "run build" };
const authorization = `Bearer ${token}`;

describe("HTTP server", () => {
  test("requires opt-in, a token and loopback", async () => {
    await expect(startHttpServer()).rejects.toThrow("http_server_disabled");
    await expect(startHttpServer({ enabled: true })).rejects.toThrow("http_server_token_required");
    await expect(startHttpServer({ enabled: true, token, host: "0.0.0.0" })).rejects.toThrow("http_server_loopback_required");
    expect((await handleRequest({ path: "/health" }, { token, stateDir: dir() })).status).toBe(401);
  });
  test("reads do not create approval state", async () => {
    const stateDir = dir();
    const result = await handleRequest({ path: "/approvals", authorization }, { token, stateDir });
    expect(result.body).toEqual([]);
    expect(existsSync(join(stateDir, "approvals"))).toBe(false);
  });
  test("exposes only authenticated reads and existing bound decisions", async () => {
    const stateDir = dir();
    createApproval(plan, stateDir);
    const runId = "12345678-1234-1234-1234-123456789abc";
    mkdirSync(join(stateDir, runId));
    writeFileSync(join(stateDir, runId, "run.json"), JSON.stringify({ tasks: [{ id: "build", state: "running" }] }));
    const app = await startHttpServer({ enabled: true, token, stateDir, prefix: "/api" });
    const auth = { authorization };
    try {
      expect((await fetch(`${app.url}/health`)).status).toBe(401);
      const health = await fetch(`${app.url}/health`, { headers: auth });
      expect(health.status).toBe(200);
      expect(health.headers.get("access-control-allow-origin")).toBeNull();
      expect((await fetch(`${app.url}/health`, { headers: { ...auth, origin: "https://example.com" } })).status).toBe(403);
      expect((await fetch(`${app.url}/health`, { headers: { ...auth, host: "attacker.example" } })).status).toBe(403);
      expect((await fetch(`${app.url}/search?q=secret`, { headers: auth })).status).toBe(404);
      const radar = await (await fetch(`${app.url}/radar`, { headers: auth })).json() as { graph: { id: string; status: string }[] };
      expect(radar.graph).toMatchObject([{ id: "build", status: "running" }]);
      for (const path of ["/radar", "/checkpoints", "/checkpoints/rollback"]) {
        expect((await fetch(`${app.url}${path}`, { method: "POST", headers: auth, body: "{}" })).status).toBe(405);
      }
      const decide = (id: string, body: unknown) => fetch(`${app.url}/approvals/${id}/decide`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
      const body = { decision: "approve", sessionId: plan.sessionId, operationId: plan.operationId };
      expect((await fetch(`${app.url}/approvals/${plan.id}/decide`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{" })).status).toBe(400);
      expect((await fetch(`${app.url}/approvals/${plan.id}/decide`, { method: "POST", headers: auth, body: "{}" })).status).toBe(415);
      expect((await fetch(`${app.url}/approvals/${plan.id}/decide`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "x".repeat(17000) })).status).toBe(413);
      expect((await decide("missing", body)).status).toBe(404);
      expect((await decide(plan.id, { ...body, sessionId: "other" })).status).toBe(409);
      expect((await decide(plan.id, { ...body, decision: "unknown" })).status).toBe(400);
      expect((await decide(plan.id, body)).status).toBe(200);
      expect((await decide(plan.id, body)).status).toBe(200);
      expect((await decide(plan.id, { ...body, decision: "reject" })).status).toBe(409);
      expect((await fetch(`http://127.0.0.1:${app.port}/health`, { headers: auth })).status).toBe(404);
    } finally { await app.close(); }
  });
});
