import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import * as crypto from "node:crypto";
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
  test("rejects chunked body over limit without waiting for stream end", async () => {
    const stateDir = dir();
    const app = await startHttpServer({ enabled: true, token, stateDir });
    const socket = connect(app.port, "127.0.0.1");
    try {
      const payload = "x".repeat(17000);
      const outcome = await new Promise<string>((resolve) => {
        let data = "";
        const timer = setTimeout(() => resolve("timeout"), 3000);
        const done = (value: string) => { clearTimeout(timer); resolve(value); };
        socket.on("data", (chunk) => { data += chunk.toString(); if (data.includes("413")) done(data); });
        socket.on("error", () => done(data || "aborted"));
        socket.on("close", () => done(data || "closed"));
        socket.on("end", () => done(data || "closed"));
        socket.write(`POST /approvals/approval-1/decide HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nAuthorization: ${authorization}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${payload.length.toString(16)}\r\n${payload}\r\n`);
      });
      expect(outcome).not.toBe("timeout");
      expect(outcome === "closed" || outcome === "aborted" || outcome.includes("413")).toBe(true);
    } finally {
      socket.destroy();
      await app.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
  test("aborts chunked body kept open without end after read timeout", async () => {
    const stateDir = dir();
    const app = await startHttpServer({ enabled: true, token, stateDir });
    const socket = connect(app.port, "127.0.0.1");
    try {
      const outcome = await new Promise<string>((resolve) => {
        let data = "";
        const timer = setTimeout(() => resolve("timeout"), 15000);
        const done = (value: string) => { clearTimeout(timer); resolve(value); };
        socket.on("data", (chunk) => { data += chunk.toString(); if (data.includes("408")) done(data); });
        socket.on("error", () => done(data || "aborted"));
        socket.on("close", () => done(data || "closed"));
        socket.on("end", () => done(data || "closed"));
        socket.write(`POST /approvals/approval-1/decide HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nAuthorization: ${authorization}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n1\r\nx\r\n`);
      });
      expect(outcome).not.toBe("timeout");
      expect(outcome === "closed" || outcome === "aborted" || outcome.includes("408")).toBe(true);
    } finally {
      socket.destroy();
      await app.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
  test("replies 413 to a terminated chunked body over limit", async () => {
    const stateDir = dir();
    const app = await startHttpServer({ enabled: true, token, stateDir });
    const socket = connect(app.port, "127.0.0.1");
    try {
      const payload = "x".repeat(17000);
      const response = await new Promise<string>((resolve) => {
        let data = "";
        const timer = setTimeout(() => resolve(data || "timeout"), 3000);
        const done = () => { clearTimeout(timer); resolve(data); };
        socket.on("data", (chunk) => { data += chunk.toString(); });
        socket.on("error", done);
        socket.on("close", done);
        socket.on("end", done);
        socket.write(`POST /approvals/approval-1/decide HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nAuthorization: ${authorization}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${payload.length.toString(16)}\r\n${payload}\r\n0\r\n\r\n`);
      });
      expect(response).toContain(" 413 ");
    } finally {
      socket.destroy();
      await app.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
  test("compares authorization hashes with fixed length for any supplied length", async () => {
    const spy = spyOn(crypto, "timingSafeEqual");
    const stateDir = dir();
    try {
      const cases: Array<{ supplied: string; status: number }> = [
        { supplied: "Bearer short", status: 401 },
        { supplied: `Bearer ${token}extra`, status: 401 },
        { supplied: `Bearer ${"0".repeat(token.length)}`, status: 401 },
        { supplied: authorization, status: 200 },
      ];
      for (const { supplied, status } of cases) {
        spy.mockClear();
        const result = await handleRequest({ path: "/health", authorization: supplied }, { token, stateDir });
        expect(result.status).toBe(status);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]?.[0]).toHaveLength(32);
        expect(spy.mock.calls[0]?.[1]).toHaveLength(32);
      }
    } finally {
      spy.mockRestore();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
