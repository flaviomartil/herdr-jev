import { readFileSync } from "node:fs";

export const NATIVE_CLIS = ["codex", "agy", "claude", "kimi", "opencode"] as const;
export const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const ID = /^[a-z0-9-]{1,32}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_PATTERN = 200;

export interface CliSpec {
  id: string;
  command: string;
  args: string[];
  prompt: { mode: "stdin" | "arg" | "flag"; flag?: string; separator?: string };
  resume?: { args: string[]; sessionPattern?: string };
  env?: Record<string, string>;
}

export interface DeclaredInvocation {
  argv: string[];
  stdin?: string;
  env?: Record<string, string>;
  resume?: "always" | "session";
  capture?: RegExp;
  sessionId?: string;
}

export class CliSpecError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
function fail(field: string, message: string): never {
  throw new CliSpecError(`${field}: ${message}`);
}

function captureGroups(pattern: string): number {
  return new RegExp(`${pattern}|`).exec("")!.length - 1;
}

export function parseCliSpec(value: unknown): CliSpec {
  if (!isRecord(value)) fail("spec", "must be a JSON object");
  const { id, command, args, prompt, resume, env } = value;
  if (typeof id !== "string" || !ID.test(id)) fail("id", "must match [a-z0-9-]{1,32}");
  if ((NATIVE_CLIS as readonly string[]).includes(id)) fail("id", `cannot be a native CLI (${NATIVE_CLIS.join(", ")})`);
  if (typeof command !== "string" || command.trim() === "" || command.includes("\0")) fail("command", "must be a non-empty string");
  if (!isStringArray(args)) fail("args", "must be an array of strings");
  if (!isRecord(prompt)) fail("prompt", "must be an object with a mode");
  if (prompt.mode !== "stdin" && prompt.mode !== "arg" && prompt.mode !== "flag") fail("prompt.mode", "must be stdin, arg or flag");
  if (prompt.mode === "flag" && (typeof prompt.flag !== "string" || prompt.flag === "")) fail("prompt.flag", "is required when prompt.mode is flag");
  const separator = prompt.separator;
  if (separator !== undefined && (prompt.mode === "stdin" || typeof separator !== "string" || separator === "" || separator.includes("\0"))) {
    fail("prompt.separator", "must be a non-empty string and applies only to the arg and flag modes");
  }
  const spec: CliSpec = {
    id,
    command,
    args: [...args],
    prompt: { mode: prompt.mode, ...(prompt.mode === "flag" ? { flag: prompt.flag as string } : {}), ...(separator !== undefined ? { separator: separator as string } : {}) },
  };
  if (resume !== undefined) {
    if (!isRecord(resume) || !isStringArray(resume.args)) fail("resume.args", "must be an array of strings");
    const pattern = resume.sessionPattern;
    if (pattern !== undefined) {
      if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_PATTERN) fail("resume.sessionPattern", `must be a regex of 1 to ${MAX_PATTERN} characters`);
      let groups = -1;
      try {
        groups = captureGroups(pattern);
      } catch (error) {
        fail("resume.sessionPattern", `is not a valid regex (${error instanceof Error ? error.message : String(error)})`);
      }
      if (groups !== 1) fail("resume.sessionPattern", `must have exactly one capture group, found ${groups}`);
    }
    if (resume.args.some((arg) => arg.includes("{session}")) && pattern === undefined) fail("resume.sessionPattern", "is required when resume.args uses {session}");
    spec.resume = { args: [...resume.args], ...(pattern !== undefined ? { sessionPattern: pattern } : {}) };
  }
  if (env !== undefined) {
    if (!isRecord(env)) fail("env", "must be an object of strings");
    for (const [key, item] of Object.entries(env)) {
      if (!ENV_KEY.test(key)) fail(`env.${key}`, "is not a valid variable name");
      if (typeof item !== "string") fail(`env.${key}`, "must be a string");
    }
    spec.env = { ...(env as Record<string, string>) };
  }
  return spec;
}

export function loadCliSpec(arg: string): CliSpec {
  let text = arg;
  if (arg.startsWith("@")) {
    try {
      text = readFileSync(arg.slice(1), "utf8");
    } catch (error) {
      fail("cli-spec", `cannot read ${arg.slice(1)} (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("cli-spec", "is not valid JSON");
  }
  return parseCliSpec(parsed);
}

export function checkSpecModel(spec: CliSpec, model: string | undefined): void {
  if (model) return;
  const at = spec.args.findIndex((arg) => arg.includes("{model}"));
  if (at >= 0) fail(`args[${at}]`, "uses {model} but no --model was given");
}

export function buildDeclaredInvocation(spec: CliSpec, input: { model?: string; prompt: string; resume?: { sessionId?: string } }): DeclaredInvocation {
  checkSpecModel(spec, input.model);
  const argv = [spec.command, ...spec.args.map((arg) => (input.model ? arg.replaceAll("{model}", input.model) : arg))];
  let sessionId: string | undefined;
  if (input.resume) {
    if (!spec.resume) fail("resume", "is not declared by this CLI spec");
    const needsSession = spec.resume.args.some((arg) => arg.includes("{session}"));
    sessionId = input.resume.sessionId;
    if (needsSession && (sessionId === undefined || !SAFE_SESSION.test(sessionId))) fail("resume", "needs a valid captured session id");
    argv.push(...spec.resume.args.map((arg) => arg.replaceAll("{session}", sessionId ?? "")));
  }
  const usesSession = spec.resume?.args.some((arg) => arg.includes("{session}")) ?? false;
  const base: DeclaredInvocation = {
    argv,
    ...(spec.env ? { env: spec.env } : {}),
    ...(spec.resume ? { resume: usesSession ? "session" : "always" } : {}),
    ...(spec.resume?.sessionPattern ? { capture: new RegExp(spec.resume.sessionPattern) } : {}),
    ...(sessionId && SAFE_SESSION.test(sessionId) ? { sessionId } : {}),
  };
  if (spec.prompt.mode === "stdin") return { ...base, stdin: input.prompt };
  if (spec.prompt.mode === "flag") argv.push(spec.prompt.flag!);
  if (spec.prompt.separator !== undefined) argv.push(spec.prompt.separator);
  argv.push(input.prompt);
  return base;
}
