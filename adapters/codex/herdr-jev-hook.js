#!/usr/bin/env node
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
  isAdapterDisabled,
  isEntrypoint,
  nonEmptyString,
  readBoundedStdin,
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

const CODEX_SHELL_TOOLS = ["bash", "shell", "exec", "exec_command", "local_shell", "terminal", "run_command"];

export function sanitizeRunId(sessionId) {
  return safeRunId("codex", sessionId);
}

function extractCallId(payload) {
  const candidates = [
    payload?.tool_use_id,
    payload?.toolUseId,
    payload?.call_id,
    payload?.callID,
    payload?.callId,
    payload?.tool_call_id,
  ];
  for (const val of candidates) {
    const s = nonEmptyString(val);
    if (s) return s.slice(0, 120);
  }
  return null;
}

function extractDurationMs(payload, toolResponse) {
  const sources = [toolResponse, toolResponse?.metadata, payload];
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const key of ["durationMs", "duration_ms", "elapsedMs", "elapsed_ms"]) {
      const n = finiteNonNegative(src[key]);
      if (n !== null) return Math.round(n);
    }
  }
  return null;
}

function extractUsage(payload, toolResponse) {
  const candidates = [payload?.usage, toolResponse?.usage, toolResponse?.metadata?.usage];
  for (const src of candidates) {
    if (!src || typeof src !== "object") continue;
    const inputTokens = finiteNonNegative(src.inputTokens ?? src.input_tokens);
    const outputTokens = finiteNonNegative(src.outputTokens ?? src.output_tokens);
    const cacheReadTokens = finiteNonNegative(
      src.cacheReadTokens ?? src.cache_read_tokens ?? src.cache_read_input_tokens ?? src.cache?.read,
    );
    const costUsd = finiteNonNegative(src.costUsd ?? src.cost_usd ?? src.cost);
    const hasPositive = (inputTokens ?? 0) > 0
      || (outputTokens ?? 0) > 0
      || (cacheReadTokens ?? 0) > 0
      || (costUsd ?? 0) > 0;
    if (!hasPositive) continue;
    return {
      ...(inputTokens !== null ? { inputTokens } : {}),
      ...(outputTokens !== null ? { outputTokens } : {}),
      ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
      ...(costUsd !== null ? { costUsd } : {}),
    };
  }
  return null;
}

function extractExitCode(payload, toolResponse) {
  const sources = [toolResponse, toolResponse?.metadata, payload];
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    for (const key of ["exit_code", "exitCode", "exit", "code"]) {
      if (typeof src[key] === "number" && Number.isFinite(src[key])) {
        return src[key];
      }
    }
  }
  return null;
}

function extractOutputText(payload, toolResponse) {
  if (typeof toolResponse === "string") return toolResponse;
  const candidates = [
    toolResponse?.output,
    toolResponse?.stdout,
    toolResponse?.stderr,
    toolResponse?.error,
    toolResponse?.text,
    payload?.error,
    payload?.message,
  ];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) return item;
    if (item && typeof item === "object" && typeof item.message === "string" && item.message.trim()) {
      return item.message;
    }
  }
  return "";
}

export function normalizeCodexHookEvent(payload, now = Date.now(), options = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const hookEvent = nonEmptyString(payload.hook_event_name)
    ?? nonEmptyString(payload.event)
    ?? nonEmptyString(payload.type);
  const toolName = nonEmptyString(payload.tool_name) ?? nonEmptyString(payload.tool);
  if (!hookEvent && !toolName) return null;

  const sessionId = nonEmptyString(payload.session_id)
    ?? nonEmptyString(payload.sessionId)
    ?? nonEmptyString(payload.thread_id)
    ?? nonEmptyString(payload.turn_id)
    ?? "default";
  const runId = sanitizeRunId(sessionId);
  const cwd = nonEmptyString(payload.cwd) ?? nonEmptyString(payload.workspace_dir);
  const model = nonEmptyString(payload.model);
  const turnId = nonEmptyString(payload.turn_id) ?? nonEmptyString(payload.turnId);
  const callId = extractCallId(payload);
  const toolInput = payload.tool_input ?? payload.input ?? null;
  const toolResponse = payload.tool_response ?? payload.tool_output ?? payload.output ?? null;
  const safeCwd = cwd ? redactSecrets(cwd).slice(0, 300) : null;
  const safeModel = model ? redactSecrets(model).slice(0, 160) : null;
  const safeTool = toolName ? redactSecrets(toolName).slice(0, 120) : null;
  const envCtx = extractEnvContext(options.env ?? process.env);

  const rawCommand = extractShellCommand(safeTool, toolInput, CODEX_SHELL_TOOLS);
  const redactedCommand = rawCommand ? redactSecrets(rawCommand).slice(0, 300) : null;
  const toolSummary = extractToolSummary(safeTool, toolInput, rawCommand, cwd);
  const durationMs = extractDurationMs(payload, toolResponse);
  const usage = extractUsage(payload, toolResponse);
  const events = [];

  const kind = (hookEvent || "").trim();
  switch (kind) {
    case "SessionStart": {
      events.push({
        t: now,
        type: "start",
        cli: "codex",
        sessionId,
        ...(safeModel ? { model: safeModel } : {}),
        ...(safeCwd ? { cwd: safeCwd } : {}),
        ...envCtx,
      });
      break;
    }

    case "UserPromptSubmit": {
      events.push({
        t: now,
        type: "status",
        cli: "codex",
        sessionId,
        state: "working",
        status: "working",
        ...(turnId ? { turnId } : {}),
      });
      break;
    }

    case "PreToolUse": {
      events.push({
        t: now,
        type: "tool",
        cli: "codex",
        sessionId,
        ...(turnId ? { turnId } : {}),
        ...(callId ? { callId } : {}),
        tool: safeTool || "unknown",
        phase: "start",
        status: "start",
        ...(toolSummary ? { summary: toolSummary } : {}),
        ...(redactedCommand ? { command: redactedCommand } : {}),
      });
      break;
    }

    case "PermissionRequest": {
      const detail = toolSummary || redactedCommand;
      events.push({
        t: now,
        type: "status",
        cli: "codex",
        sessionId,
        state: "blocked",
        status: "blocked",
        reason: "approval",
        ...(safeTool ? { tool: safeTool } : {}),
        ...(detail ? { message: detail, tail: redactedCommand || detail } : {}),
      });
      break;
    }

    case "PostToolUse":
    case "PostToolUseFailure": {
      const exitCode = extractExitCode(payload, toolResponse);
      const failed = kind === "PostToolUseFailure"
        || Boolean(
          payload.is_error
          || payload.isError
          || payload.error
          || toolResponse?.is_error
          || toolResponse?.isError
          || toolResponse?.error
          || (typeof exitCode === "number" && exitCode !== 0),
        );
      events.push({
        t: now,
        type: "tool",
        cli: "codex",
        sessionId,
        ...(turnId ? { turnId } : {}),
        ...(callId ? { callId } : {}),
        tool: safeTool || "unknown",
        phase: failed ? "error" : "done",
        status: failed ? "error" : "done",
        exitCode,
        ...(durationMs !== null ? { durationMs } : {}),
        ...(toolSummary ? { summary: toolSummary } : {}),
        ...(redactedCommand ? { command: redactedCommand } : {}),
      });

      const receiptKind = rawCommand ? classifyVerificationCommand(rawCommand) : null;
      if (receiptKind) {
        const summary = redactSummary(extractOutputText(payload, toolResponse), 240);
        events.push(
          buildReceiptEvent({
            t: now,
            cli: "codex",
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

    case "Stop":
    case "TurnComplete":
    case "SubagentStop": {
      const failed = Boolean(
        payload.error
        || payload.is_error
        || payload.status === "failed"
        || payload.stop_reason === "error",
      );
      const tail = redactSummary(extractOutputText(payload, toolResponse), 240);
      events.push({
        t: now,
        type: "status",
        cli: "codex",
        sessionId,
        state: failed ? "error" : "idle",
        status: failed ? "error" : "idle",
        ...(turnId ? { turnId } : {}),
        ...(tail ? { message: tail, tail } : {}),
      });
      break;
    }

    case "SessionEnd": {
      const exitCode = extractExitCode(payload, toolResponse);
      const failed = Boolean(
        payload.error
        || payload.is_error
        || payload.status === "failed"
        || (typeof exitCode === "number" && exitCode !== 0),
      );
      const tail = redactSummary(extractOutputText(payload, toolResponse), 240);
      const reason = nonEmptyString(payload.reason) ?? nonEmptyString(payload.stop_reason);
      events.push({
        t: now,
        type: "exit",
        cli: "codex",
        sessionId,
        outcome: failed ? "failed" : "done",
        code: exitCode ?? (failed ? 1 : 0),
        ...(reason ? { reason: redactSecrets(reason).slice(0, 120) } : {}),
        ...(tail ? { tail } : {}),
      });
      break;
    }

    default: {
      events.push({
        t: now,
        type: "status",
        cli: "codex",
        sessionId,
        state: "working",
        status: "working",
        ...(kind ? { hookEvent: redactSecrets(kind).slice(0, 64) } : {}),
        ...(safeTool ? { tool: safeTool } : {}),
      });
      break;
    }
  }

  if (usage) {
    events.push({
      t: now,
      type: "usage",
      cli: "codex",
      sessionId,
      ...usage,
      ...(safeModel ? { model: safeModel } : {}),
    });
  }

  return {
    runId,
    sessionId,
    cwd: safeCwd,
    model: safeModel,
    events,
  };
}

export function appendNormalizedEvents(normalized, options = {}) {
  if (!normalized || !Array.isArray(normalized.events) || normalized.events.length === 0) {
    return null;
  }
  const env = options.env ?? process.env;
  return appendLockedEvents(
    normalized.runId,
    ({ head, tail }) => {
      const outgoing = normalized.events.map((ev) => ({ ...ev }));
      applyStartAndModel(outgoing, {
        cli: "codex",
        sessionId: normalized.sessionId,
        model: normalized.model,
        cwd: normalized.cwd,
        head,
        tail,
        env,
        targetTypes: ["status", "tool", "exit"],
      });
      return outgoing;
    },
    { ...options, env, needContext: true },
  );
}

export function processCodexHookInput(rawStdin, options = {}) {
  if (isAdapterDisabled(options.env ?? process.env)) return null;
  if (typeof rawStdin !== "string" || !rawStdin.trim()) return null;
  let payload;
  try {
    payload = JSON.parse(rawStdin);
  } catch {
    return null;
  }
  const normalized = normalizeCodexHookEvent(payload, options.now ?? Date.now(), options);
  if (!normalized) return null;
  return appendNormalizedEvents(normalized, options);
}

export async function main(options = {}) {
  try {
    const raw = await readBoundedStdin(options.stdin ?? process.stdin);
    processCodexHookInput(raw, options);
  } catch {
    // Fail open: never disrupt Codex execution.
  }
  return 0;
}

if (isEntrypoint(import.meta.url, import.meta.main)) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.exitCode = 0;
    });
}
