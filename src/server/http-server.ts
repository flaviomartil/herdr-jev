import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import type { ApprovalDecision } from "../gate/approvals.js";
import {
  createCheckpoint,
  formatCheckpoints,
  listCheckpoints,
  rollbackTo,
} from "../orchestration/checkpoints.js";
import { findExactMessage, formatSearchHits } from "../orchestration/message-search.js";
import { formatRadar, readRadar, validateRadar, writeRadar } from "../herdr/radar-deps.js";
import { formatApprovals, listApprovals, recordApprovalDecision } from "../gate/approvals.js";

/**
 * Mobile client over HTTP = the terminal translation of cc-haha's mobile app +
 * H5. The mobile app talks to jev over the LAN/Cloudflare tunnel and approves
 * / dispatches / stops tasks; the actual work keeps running in jev. This server
 * exposes the approval + checkpoint + radar + search modules as a tiny REST API
 * (pure stdlib http, no express dependency).
 */

export interface HttpServerOptions {
  port?: number;
  host?: string;
  /** Optional path prefix to mount the API under. */
  prefix?: string;
}

export interface StartedHttpServer {
  server: Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
  });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Dispatches a request to a handler and returns { status, body } without binding a socket. */
export interface HttpResponse {
  status: number;
  body: unknown;
}

export async function handleRequest(req: {
  method?: string;
  path?: string;
  query?: string;
  body?: string;
}): Promise<HttpResponse> {
  const method = (req.method ?? "GET").toUpperCase();
  const path = (req.path ?? "/").replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = path.split("/").filter(Boolean);
  const qs = Object.fromEntries(new URLSearchParams(req.query ?? ""));

  const body = req.body ? JSON.parse(req.body) : {};
  const ok = <T>(data: T): HttpResponse => ({ status: 200, body: data });
  const fail = (message: string, status = 400): HttpResponse => ({ status, body: { error: message } });

  // /health
  if (segments.length === 0) {
    if (method === "GET") return ok({ status: "ok", service: "herdr-jev-mobile" });
    return fail("method not allowed", 405);
  }

  const [root, ...rest] = segments;
  switch (root) {
    case "health":
      if (method === "GET") return ok({ status: "ok" });
      return fail("method not allowed", 405);

    case "approvals": {
      if (method === "GET") return ok(formatApprovals(listApprovals()));
      if (method === "POST") return ok(recordApprovalDecision(rest[0] ?? "", body.decision as ApprovalDecision, body.by ?? "mobile"));
      return fail("method not allowed", 405);
    }

    case "checkpoints": {
      if (method === "GET") return ok(formatCheckpoints(listCheckpoints()));
      if (method === "POST") {
        const checkpoint = createCheckpoint(body as Parameters<typeof createCheckpoint>[0]);
        return ok(checkpoint);
      }
      if (rest[0] === "rollback") {
        const res = rollbackTo({ ...body } as any);
        return ok(res);
      }
      return fail("method not allowed", 405);
    }

    case "radar": {
      if (method === "GET") {
        const graph = readRadar();
        const problems = validateRadar(graph);
        return ok({ graph, problems });
      }
      if (method === "POST") {
        const graph = body as any;
        writeRadar(graph);
        return ok(formatRadar(graph));
      }
      return fail("method not allowed", 405);
    }

    case "search": {
      if (method !== "GET") return fail("method not allowed", 405);
      const hits = findExactMessage(qs.q ?? "", { limit: Number(qs.limit ?? 20) });
      return ok(formatSearchHits(hits));
    }

    default:
      return fail(`unknown route: /${segments.join("/")}`, 404);
  }
}

/** Starts a small HTTP server around handleRequest and returns a handle. */
export function startHttpServer(opts: HttpServerOptions = {}): Promise<StartedHttpServer> {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const full = url.pathname;
      const payload = await readBody(req);
      const { status, body } = await handleRequest({ method: req.method, path: full, query: url.search, body: payload });
      json(res, status, body);
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  return new Promise((resolve) => {
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : (opts.port ?? 0);
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        port,
        close: () =>
          new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
