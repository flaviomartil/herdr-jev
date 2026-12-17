import { existsSync, realpathSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { isTestSafeBinary } from "../herdr/client.js";
import { isTestGuardActive } from "../herdr/state-dir.js";

export interface HarnessBridgeStatus {
  available: boolean;
  harnessPath: string;
}

export function resolveHarnessRoot(): string {
  if (process.env.AI_HARNESS_ROOT && existsSync(process.env.AI_HARNESS_ROOT)) {
    return process.env.AI_HARNESS_ROOT;
  }
  if (process.env.AI_HARNESS_CORE_PATH && existsSync(process.env.AI_HARNESS_CORE_PATH)) {
    return process.env.AI_HARNESS_CORE_PATH;
  }

  // 1. Resolve from ai-harness-hook or ai-harness binary realpath
  try {
    const hookBin = Bun.which("ai-harness-hook") || Bun.which("ai-harness");
    if (hookBin) {
      const real = realpathSync(hookBin);
      const root = resolve(dirname(real), "..");
      if (existsSync(join(root, "package.json"))) {
        return root;
      }
    }
  } catch {
    // Ignore resolution errors
  }

  // 2. Search standard workspace and home directories
  const home = process.env.HOME || homedir();
  const candidates = [
    join(home, "projects/ai-harness-core"),
    join(home, ".ai-harness"),
    join(home, ".local/share/ai-harness"),
  ];

  for (const cand of candidates) {
    if (cand && existsSync(cand) && existsSync(join(cand, "package.json"))) {
      return cand;
    }
  }

  return "";
}

export function checkHarnessStatus(): HarnessBridgeStatus {
  const root = resolveHarnessRoot();
  return {
    available: root.length > 0 && existsSync(join(root, "package.json")),
    harnessPath: root,
  };
}

export function resolveHarnessBinary(): string | undefined {
  const binary = Bun.which("ai-harness", { PATH: process.env.PATH ?? "" });
  if (!binary) return undefined;
  if (isTestGuardActive() && !isTestSafeBinary(binary)) return undefined;
  return binary;
}

export const LOCAL_PLAN_NEEDS_HARNESS = "local_plan_requires_ai_harness";

export const DELEGATION_INACTIVE = "delegation_inactive";

let delegationInactiveObserved = false;

export function isDelegationInactive(error: unknown): boolean {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : undefined;
  return message === DELEGATION_INACTIVE;
}

export function noteDelegationInactive(error: unknown): boolean {
  if (!isDelegationInactive(error)) return false;
  delegationInactiveObserved = true;
  return true;
}

export function harnessDelegationInactive(): boolean {
  return delegationInactiveObserved;
}

export function resetDelegationInactive(): void {
  delegationInactiveObserved = false;
}

export function isHarnessAvailable(): boolean {
  return Boolean(resolveHarnessBinary() && resolveHarnessRoot());
}

function parseHarnessResult<T>(args: string[], status: number | null, stdout: string, stderr: string): T {
  let parsed: any;
  let parseable = false;
  try { parsed = JSON.parse(stdout); parseable = true; } catch {}
  if (status !== 0) {
    if (parseable && args[0]?.startsWith("review-") && typeof parsed?.status === "string") return parsed;
    throw new Error(errorCode(stdout, stderr));
  }
  if (!parseable) throw new Error("invalid_harness_output");
  const code = resultErrorCode(parsed);
  if (code !== undefined) throw new Error(code || "harness_command_failed");
  return parsed;
}

export function harnessCommand<T = any>(args: string[], timeout = 15_000): T {
  const root = resolveHarnessRoot();
  const binary = resolveHarnessBinary();
  if (!binary || !root) throw new Error("harness_unavailable");
  const result = spawnSync(binary, [...args, "--root", root], { encoding: "utf8", timeout, maxBuffer: 1024 * 1024, env: process.env });
  if (result.error) throw new Error((result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "harness_command_timeout" : "harness_command_failed");
  return parseHarnessResult<T>(args, result.status, result.stdout ?? "", result.stderr ?? "");
}

export function harnessCommandAsync<T = any>(args: string[], timeout = 15_000): Promise<T> {
  const root = resolveHarnessRoot();
  const binary = resolveHarnessBinary();
  if (!binary || !root) return Promise.reject(new Error("harness_unavailable"));
  return new Promise<T>((resolvePromise, reject) => {
    const child = spawn(binary, [...args, "--root", root], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let errSize = 0;
    let failure: string | undefined;
    const stop = (reason: string) => {
      failure ??= reason;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("harness_command_timeout"), timeout);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) stop("harness_command_failed");
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errSize += chunk.length;
      if (errSize > 1024 * 1024) stop("harness_command_failed");
      else err.push(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error(failure ?? "harness_command_failed"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failure) return reject(new Error(failure));
      try {
        resolvePromise(parseHarnessResult<T>(args, code, Buffer.concat(out).toString("utf8"), Buffer.concat(err).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
  });
}

export const UNSUPPORTED_ERROR = /^(?:unknown_command|invalid_external_action|unknown_option)/;

const ERROR_MULTILINE_ATTEMPTS = 8;

export function resultErrorCode(value: any): string | undefined {
  const error = value?.error;
  return typeof error === "string" ? error : typeof error?.code === "string" ? error.code : undefined;
}

function jsonErrorCode(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try { const code = resultErrorCode(JSON.parse(trimmed)); if (code) return code; } catch {}
  const lines = trimmed.split(/\r?\n/);
  let multiline = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!.trim();
    if (!line.startsWith("{")) continue;
    const candidates = line === "{" && multiline++ < ERROR_MULTILINE_ATTEMPTS ? [lines.slice(index).join("\n"), line] : [line];
    for (const candidate of candidates) {
      try { const code = resultErrorCode(JSON.parse(candidate)); if (code) return code; } catch {}
    }
  }
  return undefined;
}

export function errorCode(stdout: string, stderr: string): string {
  for (const text of [stderr, stdout]) {
    const code = jsonErrorCode(text);
    if (code) return code;
  }
  for (const text of [stderr, stdout]) {
    const first = text.trim().split(/\r?\n/)[0];
    if (first && !/^[{[]/.test(first)) return first.slice(0, 200);
  }
  return "harness_command_failed";
}


export function externalRun<T = any>(action: string, request: Record<string, unknown>): T {
  return harnessCommand<T>(["external-run", "--action", action, "--request-json", JSON.stringify(request)]);
}
