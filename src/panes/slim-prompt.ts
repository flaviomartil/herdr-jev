import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type WorkerProfile = "default" | "slim";

export const MAX_BRIEF_BYTES = 64 * 1024;

export const SLIM_PROMPT = [
  "You are a coding agent working in the current directory, a git repository.",
  "You have three tools: Bash, Read and Edit. Use Bash for everything else: search with rg or grep, list files, run tests, create files with heredocs.",
  "Work until the task is done and verified. Run the relevant tests yourself and read their output; do not stop at a plan.",
  "Keep tool output small: filter with grep, head or tail instead of printing whole files or logs.",
  "Change only what the task requires. Do not commit unless asked.",
  "If something fails, find the root cause before changing code. Prefer the simplest fix that works.",
  "When done, reply with a short summary of what you changed and how you verified it.",
].join("\n");

const BRIEF_INTRO = "The orchestrator who knows this project wrote the brief below. Follow it; it takes precedence over your defaults.";

export function resolveWorkerProfile(explicit?: string, env: NodeJS.ProcessEnv = process.env): WorkerProfile {
  const value = explicit ?? env.HERDR_JEV_WORKER_PROFILE;
  if (value === undefined || value === "") return "default";
  if (value === "slim" || value === "default") return value;
  throw new Error(`invalid worker profile: ${value}`);
}

export function readBrief(file: string): string {
  const text = readFileSync(file);
  if (text.length > MAX_BRIEF_BYTES) throw new Error(`brief file too large: ${text.length} bytes (max ${MAX_BRIEF_BYTES})`);
  return text.toString("utf8");
}

export function buildSlimSystemPrompt(brief?: string): string {
  return brief === undefined ? SLIM_PROMPT : `${SLIM_PROMPT}\n\n${BRIEF_INTRO}\n\n${brief}`;
}

export function readAccountSettings(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    return readFileSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"), "utf8");
  } catch {
    return undefined;
  }
}

export function guardSettingsJson(raw: string | undefined, extra: Record<string, unknown> = {}): string {
  let preToolUse: unknown;
  try {
    preToolUse = raw ? (JSON.parse(raw) as { hooks?: { PreToolUse?: unknown } }).hooks?.PreToolUse : undefined;
  } catch {
    preToolUse = undefined;
  }
  const settings = { ...(preToolUse ? { hooks: { PreToolUse: preToolUse } } : {}), ...extra };
  return JSON.stringify(settings);
}

let warnedNoBrief = false;

export interface SlimFlagsInput {
  briefFile?: string;
  readOnly: boolean;
  env?: NodeJS.ProcessEnv;
  readSettings?: () => string | undefined;
  withTools?: boolean;
  settingsExtra?: Record<string, unknown>;
}

export function slimClaudeFlags(input: SlimFlagsInput): string[] {
  const env = input.env ?? process.env;
  const brief = input.briefFile ? readBrief(input.briefFile) : undefined;
  if (brief === undefined && !warnedNoBrief) {
    warnedNoBrief = true;
    process.stderr.write("herdr-jev: slim worker profile running without --brief-file; it has no memory, skills or CLAUDE.md\n");
  }
  const raw = (input.readSettings ?? (() => readAccountSettings(env)))();
  return [
    ...(input.withTools === false ? [] : ["--tools", input.readOnly ? "Read,Glob,Grep" : "Bash,Read,Edit"]),
    "--system-prompt", buildSlimSystemPrompt(brief),
    "--strict-mcp-config",
    "--setting-sources", "",
    "--settings", guardSettingsJson(raw, input.settingsExtra),
  ];
}
