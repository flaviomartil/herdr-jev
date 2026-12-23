#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  acquireFileLock,
  ANSI_PATTERN,
  appendLockedEvents,
  applyStartAndModel,
  buildReceiptEvent,
  classifyVerificationCommand,
  extractEnvContext,
  extractShellCommand,
  extractToolSummary,
  finiteNonNegative,
  hashShort,
  isAdapterDisabled,
  isEntrypoint,
  isPathInsideTmpdir,
  nonEmptyString,
  readBoundedStdin,
  readBoundedTail,
  redactSecrets,
  redactSummary,
  resolveStateRoot,
  safeRunId,
} from "../shared/events-runtime.js";

export {
  acquireFileLock,
  ANSI_PATTERN,
  classifyVerificationCommand,
  readBoundedStdin,
  redactSecrets,
  resolveStateRoot,
};

const MAX_TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const AGY_SHELL_TOOLS = ["run_command", "bash", "shell", "exec", "exec_command", "terminal"];
const AGY_PATH_KEYS = [
  "Path",
  "AbsolutePath",
  "TargetFile",
  "SearchPath",
  "SearchDirectory",
  "DirectoryPath",
  "file_path",
  "filePath",
  "path",
  "directory",
  "dir",
];
const AGY_VALUE_KEYS = ["Query", "query", "Pattern", "pattern", "Url", "url", "target"];

export function sanitizeRunId(conversationId, fallbackTranscriptPath = null) {
  const cleanId = nonEmptyString(conversationId);
  if (cleanId) {
    return safeRunId("agy", cleanId, { hashOnLossy: true });
  }
  const cleanTranscript = nonEmptyString(fallbackTranscriptPath);
  if (cleanTranscript) {
    return `agy-tx-${hashShort(cleanTranscript, 16)}`;
  }
  return null;
}

function extractExitCode(payload, errorText) {
  for (const key of ["exitCode", "exit_code", "code"]) {
    if (typeof payload?.[key] === "number" && Number.isFinite(payload[key])) {
      return payload[key];
    }
  }
  if (typeof errorText === "string" && errorText) {
    const match = errorText.match(/\b(?:exit(?:ed)?\s+(?:status|code|with\s+code)|status)\s+(-?\d+)\b/i);
    if (match) {
      const code = Number(match[1]);
      if (Number.isInteger(code)) return code;
    }
  }
  return null;
}

export function readLatestTranscriptUsage(transcriptPath) {
  const text = readBoundedTail(transcriptPath, MAX_TRANSCRIPT_TAIL_BYTES);
  if (!text) return null;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const inputTokens = finiteNonNegative(entry.input_tokens ?? entry.inputTokens);
    const outputTokens = finiteNonNegative(entry.output_tokens ?? entry.outputTokens);
    const cacheReadTokens = finiteNonNegative(entry.cache_read_tokens ?? entry.cacheReadTokens);
    const costUsd = finiteNonNegative(entry.cost_usd ?? entry.costUsd);
    const hasPositive = (inputTokens ?? 0) > 0
      || (outputTokens ?? 0) > 0
      || (cacheReadTokens ?? 0) > 0
      || (costUsd ?? 0) > 0;
    if (!hasPositive) continue;
    const stepIndex = typeof entry.step_index === "number" && Number.isInteger(entry.step_index)
      ? entry.step_index
      : null;
    const model = nonEmptyString(entry.model);
    return {
      ...(inputTokens !== null ? { inputTokens } : {}),
      ...(outputTokens !== null ? { outputTokens } : {}),
      ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
      ...(costUsd !== null ? { costUsd } : {}),
      ...(model ? { model: redactSecrets(model).slice(0, 160) } : {}),
      ...(stepIndex !== null ? { stepIndex } : {}),
    };
  }
  return null;
}

function findToolStartTimestamp(existing, callId) {
  if (!existing || !callId) return null;
  const lines = existing.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('"type":"tool"') || !line.includes(callId)) continue;
    try {
      const ev = JSON.parse(line);
      if (
        ev?.type === "tool"
        && (ev.phase === "start" || ev.status === "start")
        && ev.callId === callId
        && typeof ev.t === "number"
        && Number.isFinite(ev.t)
      ) {
        return ev.t;
      }
    } catch {}
  }
  return null;
}

function hasRecordedUsage(existing, usage) {
  if (!existing || !usage) return false;
  const lines = existing.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('"type":"usage"')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev?.type !== "usage") continue;
      if (typeof usage.stepIndex === "number" && ev.stepIndex === usage.stepIndex) return true;
      if (
        typeof usage.stepIndex !== "number"
        && ev.inputTokens === usage.inputTokens
        && ev.outputTokens === usage.outputTokens
        && ev.cacheReadTokens === usage.cacheReadTokens
        && ev.model === usage.model
      ) {
        return true;
      }
    } catch {}
  }
  return false;
}

function hasHerdrLinkageEnv(env) {
  return Boolean(
    nonEmptyString(env?.HERDR_PANE_ID)
    || nonEmptyString(env?.HERDR_JEV_PARENT)
    || nonEmptyString(env?.HERDR_JEV_RUN_ID)
    || nonEmptyString(env?.HERDR_JEV_PARENT_RUN_ID),
  );
}

function shouldSkipEphemeralTempRun(cwd, env, options = {}) {
  if (!cwd) return false;
  if (nonEmptyString(env?.HERDR_JEV_STATE_DIR)) return false;
  if (hasHerdrLinkageEnv(env)) return false;
  return isPathInsideTmpdir(cwd, options.tmpdir);
}

export function normalizeAgyHookEvent(payload, now = Date.now(), options = {}) {
  const env = options.env ?? process.env;
  if (isAdapterDisabled(env)) {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const hookEvent = nonEmptyString(payload.hookEventName);
  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : null;
  const toolName = nonEmptyString(toolCall?.name);
  if (!hookEvent && !toolName) return null;

  const rawConversationId = nonEmptyString(payload.conversationId);
  const transcriptPath = nonEmptyString(payload.transcriptPath);
  const runId = sanitizeRunId(rawConversationId, transcriptPath);
  if (!runId) return null;
  const sessionId = rawConversationId ?? runId.slice(4);

  const workspacePath = Array.isArray(payload.workspacePaths) ? nonEmptyString(payload.workspacePaths[0]) : null;
  const cwd = nonEmptyString(payload.cwd) ?? workspacePath;
  if (shouldSkipEphemeralTempRun(cwd, env, options)) {
    return null;
  }
  const model = nonEmptyString(payload.modelName);
  const safeCwd = cwd ? redactSecrets(cwd).slice(0, 300) : null;
  const safeModel = model ? redactSecrets(model).slice(0, 160) : null;
  const safeTool = toolName ? redactSecrets(toolName).slice(0, 120) : null;
  const callId = nonEmptyString(toolCall?.id)?.slice(0, 120) ?? null;
  const toolArgs = toolCall?.args ?? null;
  const rawCommand = extractShellCommand(safeTool, toolArgs, AGY_SHELL_TOOLS, ["CommandLine", "command", "cmd"]);
  const redactedCommand = rawCommand ? redactSecrets(rawCommand).slice(0, 300) : null;
  const toolSummary = extractToolSummary(safeTool, toolArgs, rawCommand, cwd, {
    allowPatch: false,
    pathKeys: AGY_PATH_KEYS,
    valueKeys: AGY_VALUE_KEYS,
  });
  const envCtx = extractEnvContext(env);
  const events = [];

  switch (hookEvent) {
    case "SessionStart": {
      events.push({
        t: now,
        type: "start",
        cli: "agy",
        sessionId,
        ...(safeModel ? { model: safeModel } : {}),
        ...(safeCwd ? { cwd: safeCwd } : {}),
        ...envCtx,
      });
      break;
    }

    case "PreInvocation":
    case "PostInvocation": {
      events.push({
        t: now,
        type: "status",
        cli: "agy",
        sessionId,
        state: "working",
        status: "working",
      });
      break;
    }

    case "PreToolUse": {
      events.push({
        t: now,
        type: "tool",
        cli: "agy",
        sessionId,
        ...(callId ? { callId } : {}),
        tool: safeTool || "unknown",
        phase: "start",
        status: "start",
        ...(toolSummary ? { summary: toolSummary } : {}),
        ...(redactedCommand ? { command: redactedCommand } : {}),
      });
      break;
    }

    case "PostToolUse": {
      const errorText = nonEmptyString(payload.error);
      const exitCode = extractExitCode(payload, errorText);
      const failed = Boolean(errorText || (typeof exitCode === "number" && exitCode !== 0));
      const phase = failed ? "error" : "done";
      events.push({
        t: now,
        type: "tool",
        cli: "agy",
        sessionId,
        ...(callId ? { callId } : {}),
        tool: safeTool || "unknown",
        phase,
        status: phase,
        exitCode,
        ...(toolSummary ? { summary: toolSummary } : {}),
        ...(redactedCommand ? { command: redactedCommand } : {}),
      });

      const receiptKind = rawCommand ? classifyVerificationCommand(rawCommand) : null;
      if (receiptKind) {
        const summary = errorText ? redactSummary(errorText, 240) : "";
        events.push(
          buildReceiptEvent({
            t: now,
            cli: "agy",
            sessionId,
            kind: receiptKind,
            failed,
            tool: safeTool,
            exitCode,
            command: redactedCommand,
            summary,
            cwd: safeCwd,
          }),
        );
      }
      break;
    }

    case "Stop": {
      const terminationReason = nonEmptyString(payload.terminationReason);
      const errorText = nonEmptyString(payload.error);
      const failed = terminationReason === "ERROR" || Boolean(errorText);
      const nextStatus = failed ? "error" : "idle";
      const reason = failed
        ? (terminationReason || "error")
        : (terminationReason === "USER_CANCELED" ? "canceled" : (terminationReason || "done"));
      const detail = errorText ? redactSummary(errorText, 240) : "";
      events.push({
        t: now,
        type: "status",
        cli: "agy",
        sessionId,
        state: nextStatus,
        status: nextStatus,
        reason,
        ...(detail ? { message: detail.slice(0, 160), tail: detail } : {}),
      });
      break;
    }

    default: {
      return null;
    }
  }

  return {
    runId,
    sessionId,
    hookEvent,
    cwd: safeCwd,
    model: safeModel,
    transcriptPath,
    events,
  };
}

export function appendNormalizedEvents(normalized, options = {}) {
  if (!normalized || !Array.isArray(normalized.events) || normalized.events.length === 0) {
    return null;
  }
  const env = options.env ?? process.env;
  if (isAdapterDisabled(env) || shouldSkipEphemeralTempRun(normalized.cwd, env, options)) {
    return null;
  }
  return appendLockedEvents(
    normalized.runId,
    ({ head, tail }) => {
      const outgoing = normalized.events.map((ev) => ({ ...ev }));
      for (const ev of outgoing) {
        if (ev.type === "tool" && (ev.phase === "done" || ev.phase === "error") && ev.callId && ev.durationMs === undefined) {
          const startedAt = findToolStartTimestamp(tail, ev.callId);
          if (startedAt !== null && typeof ev.t === "number" && ev.t >= startedAt) {
            ev.durationMs = Math.round(ev.t - startedAt);
          }
        }
      }

      applyStartAndModel(outgoing, {
        cli: "agy",
        sessionId: normalized.sessionId,
        model: normalized.model,
        cwd: normalized.cwd,
        head,
        tail,
        env,
        targetTypes: ["status", "tool"],
      });

      if (
        (normalized.hookEvent === "PostInvocation" || normalized.hookEvent === "Stop")
        && normalized.transcriptPath
      ) {
        const usage = readLatestTranscriptUsage(normalized.transcriptPath);
        if (usage && !hasRecordedUsage(tail, usage)) {
          const ts = typeof outgoing[outgoing.length - 1]?.t === "number"
            ? outgoing[outgoing.length - 1].t
            : Date.now();
          outgoing.push({
            t: ts,
            type: "usage",
            cli: "agy",
            sessionId: normalized.sessionId,
            ...usage,
            ...(!usage.model && normalized.model ? { model: normalized.model } : {}),
          });
        }
      }

      return outgoing;
    },
    { ...options, env, needContext: true },
  );
}

const QUOTA_FAILURE = /RESOURCE_EXHAUSTED|quota|usage limit|\b429\b/i;

function herdrJevBin() {
  return process.env.HERDR_JEV_BIN?.trim() || "herdr-jev";
}

function launchHerdrJev(args, run = spawn) {
  const child = run(herdrJevBin(), args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

export function observeQuotaFailure(payload, options = {}) {
  try {
    if (payload?.hookEventName !== "Stop") return false;
    const errorText = nonEmptyString(payload.error);
    const model = nonEmptyString(payload.modelName);
    if (!errorText || !model || !QUOTA_FAILURE.test(errorText)) return false;
    const launch = options.observe ?? ((args) => launchHerdrJev(args, options.spawn));
    launch([
      "health",
      "observe",
      "--cli",
      "agy",
      "--model",
      redactSecrets(model).slice(0, 160),
      "--text",
      redactSecrets(errorText).slice(-2000),
    ]);
    return true;
  } catch {
    return false;
  }
}

export function processAgyHookInput(rawStdin, options = {}) {
  if (isAdapterDisabled(options.env ?? process.env)) return null;
  if (typeof rawStdin !== "string" || !rawStdin.trim()) return null;
  let payload;
  try {
    payload = JSON.parse(rawStdin);
  } catch {
    return null;
  }
  observeQuotaFailure(payload, options);
  const normalized = normalizeAgyHookEvent(payload, options.now ?? Date.now(), options);
  if (!normalized) return null;
  return appendNormalizedEvents(normalized, options);
}

export async function main(options = {}) {
  try {
    const raw = await readBoundedStdin(options.stdin ?? process.stdin);
    processAgyHookInput(raw, options);
  } catch {
    // Fail open: never disrupt agy execution.
  }
  try {
    const stdout = options.stdout ?? process.stdout;
    stdout.write("{}\n");
  } catch {}
  return 0;
}

if (isEntrypoint(import.meta.url, import.meta.main)) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      try {
        process.stdout.write("{}\n");
      } catch {}
      process.exitCode = 0;
    });
}
