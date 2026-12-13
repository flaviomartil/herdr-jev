import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest, startHttpServer } from "../src/server/http-server.js";

describe("mobile HTTP server", () => {
  test("handleRequest routes health / approvals / checkpoints / radar / search", async () => {
    const health = await handleRequest({ method: "GET", path: "/health" });
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: "ok" });

    const decided = await handleRequest({ method: "POST", path: "/approvals/abc123", body: JSON.stringify({ decision: "approve", by: "mobile" }) });
    expect(decided.status).toBe(200);

    const checkpoints = await handleRequest({ method: "GET", path: "/checkpoints" });
    expect(checkpoints.status).toBe(200);

    const radar = await handleRequest({ method: "POST", path: "/radar", body: JSON.stringify([{ id: "a", agent: "r", task: "t", status: "queued", deps: [] }]) });
    expect(radar.status).toBe(200);

    const search = await handleRequest({ method: "GET", path: "/search", query: "q=hello" });
    expect(search.status).toBe(200);
  });

  test("unknown route returns 404", async () => {
    const res = await handleRequest({ method: "GET", path: "/nope" });
    expect(res.status).toBe(404);
  });

  test("startHttpServer serves real requests over the network", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mobile-"));
    process.env.HERDR_JEV_STATE_DIR = dir;
    try {
      const app = await startHttpServer();
      try {
        const res = await fetch(`${app.url}/health`);
        expect(res.status).toBe(200);
        const json = (await res.json()) as { status: string };
        expect(json.status).toBe("ok");

        const post = await fetch(`${app.url}/approvals/some-id/decide`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: "reject", by: "mobile" }),
        });
        expect(post.status).toBe(200);
      } finally {
        await app.close();
      }
    } finally {
      delete process.env.HERDR_JEV_STATE_DIR;
    }
  });
});
