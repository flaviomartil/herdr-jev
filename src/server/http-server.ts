import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir } from "../herdr/state-dir.js";
import { radarJobs, validateRadar } from "../herdr/radar-deps.js";
import { listRunHistory } from "../orchestration/run-history.js";
import { ApprovalError, isApprovalDecision, listApprovals, recordApprovalDecision } from "../gate/approvals.js";

export interface HttpServerOptions {
  enabled?: boolean;
  token?: string;
  port?: number;
  host?: string;
  prefix?: string;
  stateDir?: string;
}
export interface StartedHttpServer {
  server: Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}
export interface HttpResponse { status: number; body: unknown }
export interface HttpRequest {
  method?: string;
  path?: string;
  query?: string;
  body?: string;
  authorization?: string;
  origin?: string;
  contentType?: string;
}

function authenticated(header: string | undefined, token: string): boolean {
  const supplied = createHash("sha256").update(header ?? "").digest();
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  return timingSafeEqual(supplied, expected);
}
function readStateFile(path: string, fallback: unknown): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}
export async function handleRequest(req: HttpRequest, opts: { token: string; stateDir?: string }): Promise<HttpResponse> {
  const fail = (message: string, status: number): HttpResponse => ({ status, body: { error: message } });
  const ok = (body: unknown): HttpResponse => ({ status: 200, body });
  if (typeof opts?.token !== "string" || opts.token.length < 32 || !authenticated(req.authorization, opts.token)) return fail("unauthorized", 401);
  if (req.origin !== undefined) return fail("origin not allowed", 403);
  const method = (req.method ?? "GET").toUpperCase();
  const path = req.path ?? "/";
  const stateDir = opts.stateDir ?? resolveStateDir();
  if (method === "GET") {
    if (path === "/" || path === "/health") return ok({ status: "ok" });
    if (path === "/approvals") return ok(listApprovals(stateDir));
    if (path === "/checkpoints") return ok(readStateFile(join(stateDir, "checkpoints", "index.json"), {}));
    if (path === "/radar") {
      const tasks = listRunHistory(stateDir, 1)[0]?.projection.tasks;
      const graph = radarJobs(Array.isArray(tasks) ? tasks : []);
      return ok({ graph, problems: validateRadar(graph) });
    }
  }
  const match = /^\/approvals\/([^/]+)\/decide$/.exec(path);
  if (method === "POST" && match) {
    if (!/^application\/json(?:\s*;|$)/i.test(req.contentType ?? "")) return fail("content type must be application/json", 415);
    if (Buffer.byteLength(req.body ?? "") > 16384) return fail("body too large", 413);
    let body: unknown;
    let id: string;
    try { body = JSON.parse(req.body ?? ""); id = decodeURIComponent(match[1]!); }
    catch { return fail("invalid request", 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail("invalid request", 400);
    const input = body as Record<string, unknown>;
    if (!isApprovalDecision(input.decision) || typeof input.sessionId !== "string" || typeof input.operationId !== "string"
      || Object.keys(input).some((key) => !["decision", "sessionId", "operationId"].includes(key))) return fail("invalid request", 400);
    try {
      return ok(recordApprovalDecision(id, input.decision, { sessionId: input.sessionId, operationId: input.operationId }, "http", stateDir));
    } catch (error) {
      if (error instanceof ApprovalError) return fail(error.message, error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400);
      throw error;
    }
  }
  if (["/approvals", "/checkpoints", "/radar", "/health", "/"].includes(path) || match || path.startsWith("/checkpoints/")) return fail("method not allowed", 405);
  return fail("not found", 404);
}
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > 16384) { cleanup(); reject(new Error("body_too_large")); return; }
      chunks.push(data);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks).toString("utf8")); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    timer = setTimeout(() => { cleanup(); reject(new Error("body_timeout")); }, 2000);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}
export function startHttpServer(opts: HttpServerOptions = {}): Promise<StartedHttpServer> {
  if (opts.enabled !== true) return Promise.reject(new Error("http_server_disabled"));
  if (typeof opts.token !== "string" || opts.token.length < 32 || /[\r\n]/.test(opts.token)) return Promise.reject(new Error("http_server_token_required"));
  if (opts.host !== undefined && opts.host !== "127.0.0.1") return Promise.reject(new Error("http_server_loopback_required"));
  const token = opts.token;
  const prefix = opts.prefix ?? "";
  if (prefix && !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) return Promise.reject(new Error("http_server_invalid_prefix"));
  const server = createServer(async (req, res) => {
    try {
      if (!authenticated(req.headers.authorization, token)) return json(res, 401, { error: "unauthorized" });
      if (req.headers.origin !== undefined) return json(res, 403, { error: "origin not allowed" });
      if (Number(req.headers["content-length"] ?? 0) > 16384) { req.resume(); return json(res, 413, { error: "body too large" }); }
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      if (req.headers.host !== `127.0.0.1:${port}`) return json(res, 403, { error: "invalid host" });
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (prefix && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return json(res, 404, { error: "not found" });
      const path = prefix ? url.pathname.slice(prefix.length) || "/" : url.pathname;
      const payload = await readBody(req);
      const result = await handleRequest({ method: req.method, path, query: url.search, body: payload, authorization: req.headers.authorization, origin: req.headers.origin, contentType: req.headers["content-type"] }, { token, stateDir: opts.stateDir });
      json(res, result.status, result.body);
    } catch (error) {
      if (error instanceof Error && (error.message === "body_too_large" || error.message === "body_timeout")) {
        res.once("finish", () => req.destroy());
        res.setHeader("connection", "close");
        return json(res, error.message === "body_too_large" ? 413 : 408, { error: "request failed" });
      }
      json(res, 500, { error: "request failed" });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}${prefix}`, port, close: () => new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done())) });
    });
  });
}
