import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiClient } from "../herdr-plugin/office/src/socket.mjs";

test("times out a queued request at its deadline without sending it", async () => {
  const sockDir = mkdtempSync(join(tmpdir(), "office-sock-test-"));
  const socketPath = join(sockDir, "herdr.sock");
  const received: string[] = [];
  const serverSockets = new Set<Socket>();
  let releaseFirst: (() => void) | null = null;
  let notifyFirstReceived: (() => void) | null = null;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstReceived = new Promise<void>((resolve) => {
    notifyFirstReceived = resolve;
  });
  const server = createServer((socket) => {
    serverSockets.add(socket);
    socket.on("close", () => serverSockets.delete(socket));
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: string; method: string };
        received.push(req.method);
        void (async () => {
          if (req.method === "first") {
            notifyFirstReceived?.();
            await firstGate;
          }
          if (!socket.destroyed) {
            socket.end(`${JSON.stringify({ id: req.id, result: { ok: true } })}\n`);
          }
        })();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  process.env.HERDR_SOCKET_PATH = socketPath;
  const realDateNow = Date.now;
  const realPerformanceNow = performance.now;
  let dateNowSpy: { mockRestore(): void } | null = null;
  let performanceNowSpy: { mockRestore(): void } | null = null;
  const client = new ApiClient();
  try {
    const firstOutcome = client.request("first", {}, 5000).then(
      (value: unknown) => ({ status: "resolved" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    await Promise.race([
      firstReceived,
      firstOutcome.then((outcome) => {
        throw new Error(`first request settled before the server received it: ${outcome.status}`);
      }),
    ]);
    let secondSettled = false;
    const secondOutcome = client.request("second", {}, 60).then(
      (value: unknown) => {
        secondSettled = true;
        return { status: "resolved" as const, value };
      },
      (error: unknown) => {
        secondSettled = true;
        return { status: "rejected" as const, error };
      },
    );
    const thirdOutcome = client.request("third", {}, 5000).then(
      (value: unknown) => ({ status: "resolved" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    const settledBeforeRelease = secondSettled;
    dateNowSpy = spyOn(Date, "now").mockImplementation(() => realDateNow() + 10000);
    performanceNowSpy = spyOn(performance, "now").mockImplementation(
      () => realPerformanceNow.call(performance) - 10000,
    );
    releaseFirst!();
    await expect(firstOutcome).resolves.toEqual({ status: "resolved", value: { ok: true } });
    const second = await secondOutcome;
    expect(second).toMatchObject({ status: "rejected" });
    if (second.status === "rejected") {
      const err = second.error as Error & { code?: string };
      expect(err.code).toBe("timeout");
      expect(err.message).toBe("timeout waiting for second");
    }
    expect(settledBeforeRelease).toBe(true);
    expect(await thirdOutcome).toEqual({ status: "resolved", value: { ok: true } });
    expect(received).toEqual(["first", "third"]);
  } finally {
    releaseFirst?.();
    dateNowSpy?.mockRestore();
    performanceNowSpy?.mockRestore();
    client.close();
    for (const socket of serverSockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.HERDR_SOCKET_PATH;
    rmSync(sockDir, { recursive: true, force: true });
  }
});
