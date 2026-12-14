import {
  acquireFileLock,
  ANSI_PATTERN,
  appendLockedEvent,
  buildReceiptEvent,
  classifyVerificationCommand,
  extractEnvContext,
  extractShellCommand,
  extractToolSummary,
  finiteNonNegative,
  nonEmptyString,
  redactSecrets,
  redactTailWindow,
  resolveStateRoot,
  safeRunId,
} from "../shared/events-runtime.js";

export {
  acquireFileLock,
  classifyVerificationCommand,
  redactSecrets,
  resolveStateRoot,
};

const MAX_TRACKED_KEYS = 2000;
const DEFAULT_TOAST_DEBOUNCE_MS = 4000;
const TOAST_DEDUPE_WINDOW_MS = 60_000;
const TOAST_RATE_WINDOW_MS = 60_000;
const TOAST_RATE_CAP = 4;
const MAX_TOAST_CHARS = 140;
const COST_EPSILON = 1e-12;
const OPENCODE_SHELL_TOOLS = ["bash", "shell", "exec", "terminal", "run_command"];

export function sanitizeRunId(sessionId) {
  return safeRunId("opencode", sessionId, { stripLeadingPunct: false });
}

function roundUsd(value) {
  return Math.round(value * 1e10) / 1e10;
}

function formatModelObj(obj) {
  if (!obj || typeof obj !== "object") return null;
  const provider = nonEmptyString(obj.providerID) ?? nonEmptyString(obj.providerId) ?? nonEmptyString(obj.provider);
  const modelId = nonEmptyString(obj.modelID) ?? nonEmptyString(obj.modelId) ?? nonEmptyString(obj.id);
  if (provider && modelId) {
    return modelId.startsWith(`${provider}/`) ? modelId : `${provider}/${modelId}`;
  }
  if (modelId) return modelId;
  return null;
}

function extractModelString(...sources) {
  for (const src of sources) {
    if (!src) continue;
    if (typeof src === "string") {
      const clean = nonEmptyString(src);
      if (clean) return redactSecrets(clean).slice(0, 160);
      continue;
    }
    if (typeof src !== "object") continue;

    for (const key of ["to", "nextModel", "newModel", "targetModel", "selectedModel", "model"]) {
      const val = src[key];
      if (typeof val === "string") {
        const clean = nonEmptyString(val);
        if (clean) return redactSecrets(clean).slice(0, 160);
      } else if (val && typeof val === "object") {
        const formatted = formatModelObj(val);
        if (formatted) return redactSecrets(formatted).slice(0, 160);
      }
    }

    const direct = formatModelObj({
      providerID: src.providerID ?? src.providerId ?? src.provider,
      modelID: src.modelID ?? src.modelId,
    });
    if (direct) return redactSecrets(direct).slice(0, 160);
  }
  return null;
}

function extractUsageFields(source) {
  if (!source || typeof source !== "object") return null;
  const tokens = source.tokens && typeof source.tokens === "object" ? source.tokens : source;
  const inputTokens = finiteNonNegative(tokens?.input ?? tokens?.inputTokens ?? tokens?.input_tokens);
  const outputTokens = finiteNonNegative(tokens?.output ?? tokens?.outputTokens ?? tokens?.output_tokens);
  const cacheReadTokens = finiteNonNegative(
    tokens?.cache?.read ?? tokens?.cacheRead ?? tokens?.cacheReadTokens ?? tokens?.cache_read_tokens,
  );
  const costUsd = finiteNonNegative(source.cost ?? source.costUsd ?? source.cost_usd);
  const hasPositive = (inputTokens ?? 0) > 0
    || (outputTokens ?? 0) > 0
    || (cacheReadTokens ?? 0) > 0
    || (costUsd ?? 0) > 0;
  if (!hasPositive) return null;
  return {
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
  };
}

function extractDurationMs(output, startedAt, currentMs) {
  if (output && typeof output === "object") {
    const meta = output.metadata;
    for (const candidate of [
      meta?.durationMs,
      meta?.duration_ms,
      meta?.duration,
      output.durationMs,
      output.duration_ms,
    ]) {
      const n = finiteNonNegative(candidate);
      if (n !== null) return Math.round(n);
    }
    const start = finiteNonNegative(output.time?.start ?? meta?.time?.start);
    const end = finiteNonNegative(output.time?.end ?? meta?.time?.end);
    if (start !== null && end !== null && end >= start) return Math.round(end - start);
  }
  if (typeof startedAt === "number" && Number.isFinite(startedAt) && currentMs >= startedAt) {
    return Math.round(currentMs - startedAt);
  }
  return null;
}

function extractInteractionMessage(props, fallbackKey) {
  const candidates = [
    props?.permission,
    props?.title,
    props?.message,
    props?.reply,
    props?.decision,
    Array.isArray(props?.questions) ? props.questions[0]?.header ?? props.questions[0]?.question : null,
    props?.[fallbackKey],
  ];
  for (const val of candidates) {
    if (typeof val === "string") {
      const clean = redactSecrets(val.replace(ANSI_PATTERN, "")).replace(/\s+/g, " ").trim();
      if (clean) return clean.slice(0, 160);
    }
  }
  return null;
}

function sessionIdFromEvent(event) {
  const props = event?.properties ?? {};
  return props.info?.sessionID
    ?? props.sessionID
    ?? props.sessionId
    ?? props.part?.sessionID
    ?? props.info?.id
    ?? null;
}

function extractExitCode(output) {
  if (!output || typeof output !== "object") return null;
  if (typeof output.metadata?.exit === "number") return output.metadata.exit;
  if (typeof output.exitCode === "number") return output.exitCode;
  if (typeof output.code === "number") return output.code;
  return null;
}

function extractRawOutput(output) {
  if (typeof output === "string") return output;
  if (!output || typeof output !== "object") return "";
  const raw = output.output ?? output.stdout ?? output.stderr ?? output.error ?? "";
  return typeof raw === "string" ? raw : "";
}

function redactOutputTail(output, tailChars = 500) {
  return redactTailWindow(extractRawOutput(output), tailChars, true);
}

function trimSet(set) {
  if (set.size <= MAX_TRACKED_KEYS) return;
  const oldest = set.values().next().value;
  if (oldest !== undefined) set.delete(oldest);
}

function trimMap(map) {
  if (map.size <= MAX_TRACKED_KEYS) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

const ANSI_EXT_PATTERN = new RegExp(
  [
    "\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)",
    "\\x1b[PX^_][^\\x1b]*(?:\\x1b\\\\)",
    "\\x1b\\][^\\x07\\x1b\\n]*(?:\\x07|\\x1b\\\\)?",
    "\\x1b[PX^_][^\\x1b\\n]*(?:\\x1b\\\\)?",
    "\\x1b\\[[0-?]*[ -/]*[@-~]",
    "\\x1b[ -/]*[0-~]",
    "\\x1b",
    "[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]",
  ].join("|"),
  "g",
);
const BIDI_INVISIBLE_PATTERN = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const HOME_PATH_PATTERN = /(?<![A-Za-z0-9._\-/])\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/|[^A-Za-z0-9._-]|$)/g;

export function washToastText(raw) {
  if (raw === null || raw === undefined) return "";
  const stripped = String(raw).replace(ANSI_EXT_PATTERN, "").replace(BIDI_INVISIBLE_PATTERN, "");
  const clean = redactSecrets(stripped)
    .replace(HOME_PATH_PATTERN, "~")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  if (clean.length <= MAX_TOAST_CHARS) return clean;
  let cut = MAX_TOAST_CHARS - 1;
  const code = clean.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${clean.slice(0, cut).trimEnd()}…`;
}

function formatToastMessage(raw) {
  return washToastText(raw);
}

export const HerdrJevPlugin = async ({
  directory,
  client,
  toastDebounceMs = DEFAULT_TOAST_DEBOUNCE_MS,
  toastDedupeWindowMs = TOAST_DEDUPE_WINDOW_MS,
  toastRateWindowMs = TOAST_RATE_WINDOW_MS,
  toastRateCap = TOAST_RATE_CAP,
  now = Date.now,
} = {}) => {
  const cwd = directory || process.cwd();
  const startedSessions = new Set();
  const childToParent = new Map();
  const sessionModels = new Map();
  const seenUsageKeys = new Set();
  const messageUsageState = new Map();
  const pendingCalls = new Map();
  const completedCalls = new Set();
  const writeChains = new Map();
  const lastToastAt = new Map();
  const toastDedupeAt = new Map();
  const toastRateBuckets = new Map();
  const sessionStats = new Map();
  let lastMonoTs = Number.NEGATIVE_INFINITY;

  function updateSessionModel(rootId, ...sources) {
    const model = extractModelString(...sources);
    if (!model) {
      return { model: sessionModels.get(rootId) ?? null, changed: false };
    }
    const prev = sessionModels.get(rootId) ?? null;
    const changed = prev !== model;
    sessionModels.set(rootId, model);
    trimMap(sessionModels);
    return { model, changed };
  }

  function childSubSessionId(sessionId, rootId) {
    return sessionId && sessionId !== rootId ? sessionId : undefined;
  }

  function readNow() {
    const raw = typeof now === "function" ? now() : Date.now();
    if (!Number.isFinite(raw)) return lastMonoTs === Number.NEGATIVE_INFINITY ? 0 : lastMonoTs;
    if (raw >= lastMonoTs) lastMonoTs = raw;
    return lastMonoTs;
  }

  function getSessionStats(rootId) {
    let stats = sessionStats.get(rootId);
    if (!stats) {
      stats = { hadWork: false, passCount: 0, failCount: 0, completionToasted: false };
      sessionStats.set(rootId, stats);
      trimMap(sessionStats);
    }
    return stats;
  }

  async function emitToast(sessionId, { variant, message, duration, dedupeKey }) {
    if (typeof client?.tui?.showToast !== "function") return false;
    const text = formatToastMessage(message);
    if (!text) return false;
    const rootId = sessionId ? rootSessionId(sessionId) : "global";
    const ts = readNow();
    const dedupeWin = typeof toastDedupeWindowMs === "number" && Number.isFinite(toastDedupeWindowMs)
      ? Math.max(0, toastDedupeWindowMs)
      : TOAST_DEDUPE_WINDOW_MS;
    const dedupeComposite = `${rootId}\0${dedupeKey || text}`;
    if (dedupeWin > 0) {
      for (const [k, seenAt] of toastDedupeAt) {
        if (ts - seenAt >= dedupeWin) toastDedupeAt.delete(k);
      }
      const prevSameTs = toastDedupeAt.get(dedupeComposite);
      if (typeof prevSameTs === "number" && ts - prevSameTs < dedupeWin) {
        return false;
      }
    }
    const debounce = typeof toastDebounceMs === "number" && Number.isFinite(toastDebounceMs)
      ? Math.max(0, toastDebounceMs)
      : DEFAULT_TOAST_DEBOUNCE_MS;
    const prevTs = lastToastAt.get(rootId);
    if (debounce > 0 && typeof prevTs === "number" && ts - prevTs < debounce) {
      return false;
    }
    const rateCap = typeof toastRateCap === "number" && Number.isFinite(toastRateCap)
      ? Math.max(0, Math.floor(toastRateCap))
      : TOAST_RATE_CAP;
    const rateWin = typeof toastRateWindowMs === "number" && Number.isFinite(toastRateWindowMs)
      ? Math.max(0, toastRateWindowMs)
      : TOAST_RATE_WINDOW_MS;
    let bucket = toastRateBuckets.get(rootId);
    if (!bucket) {
      bucket = [];
      toastRateBuckets.set(rootId, bucket);
      trimMap(toastRateBuckets);
    }
    if (rateWin > 0) {
      const cutoff = ts - rateWin;
      let keepFrom = 0;
      while (keepFrom < bucket.length && bucket[keepFrom] <= cutoff) keepFrom += 1;
      if (keepFrom > 0) bucket.splice(0, keepFrom);
    }
    if (rateCap > 0 && bucket.length >= rateCap) {
      return false;
    }
    lastToastAt.set(rootId, ts);
    trimMap(lastToastAt);
    toastDedupeAt.set(dedupeComposite, ts);
    trimMap(toastDedupeAt);
    bucket.push(ts);
    try {
      await Promise.resolve(
        client.tui.showToast({
          body: {
            message: text,
            variant,
            duration,
          },
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  async function emitCompletionToast(rootId, stats) {
    const passCount = stats?.passCount ?? 0;
    const suffix = passCount > 0 ? ` (${passCount} ${passCount === 1 ? "check" : "checks"} passed)` : "";
    await emitToast(rootId, {
      variant: "success",
      message: `Jev: run complete${suffix}`,
      duration: 3000,
    });
  }

  function rootSessionId(sessionId) {
    let current = sessionId;
    const seen = new Set();
    while (current && childToParent.has(current) && !seen.has(current)) {
      seen.add(current);
      current = childToParent.get(current);
    }
    return current;
  }

  function enqueueWrite(sessionId, payload) {
    if (!sessionId) return Promise.resolve();
    const rootId = rootSessionId(sessionId);
    const runId = sanitizeRunId(rootId);
    const eventRecord = { t: Date.now(), ...payload };

    const prev = writeChains.get(runId) ?? Promise.resolve();
    const next = prev.then(() => {
      appendLockedEvent(runId, eventRecord, { env: process.env, needContext: false });
    }).catch(() => {});
    writeChains.set(runId, next);
    trimMap(writeChains);
    return next;
  }

  async function ensureStarted(sessionId, modelOverride = null) {
    if (!sessionId) return;
    const rootId = rootSessionId(sessionId);
    const model = modelOverride ?? sessionModels.get(rootId) ?? null;
    if (startedSessions.has(rootId)) return;
    startedSessions.add(rootId);
    trimSet(startedSessions);
    await enqueueWrite(rootId, {
      type: "start",
      cli: "opencode",
      sessionId: rootId,
      ...(model ? { model } : {}),
      cwd,
      ...extractEnvContext(process.env, { useSelfPid: true }),
    });
  }

  function computeUsageDelta(rootId, sessionId, usage, { kind, messageId, stepId, fallbackTag }) {
    if (!messageId) {
      const key = `${rootId}:${fallbackTag}:${usage.inputTokens ?? ""}:${usage.outputTokens ?? ""}:${usage.cacheReadTokens ?? ""}:${usage.costUsd ?? ""}`;
      if (seenUsageKeys.has(key)) return null;
      seenUsageKeys.add(key);
      trimSet(seenUsageKeys);
      return usage;
    }

    const stateKey = `${rootId}\0${sessionId}\0${messageId}`;
    let state = messageUsageState.get(stateKey);
    if (!state) {
      state = {
        seenStepIds: new Set(),
        stepTotals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 },
        emittedTotals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 },
      };
      messageUsageState.set(stateKey, state);
      trimMap(messageUsageState);
    }

    let target;
    if (kind === "step-finish") {
      if (stepId) {
        if (state.seenStepIds.has(stepId)) return null;
        state.seenStepIds.add(stepId);
      }
      state.stepTotals.inputTokens += usage.inputTokens ?? 0;
      state.stepTotals.outputTokens += usage.outputTokens ?? 0;
      state.stepTotals.cacheReadTokens += usage.cacheReadTokens ?? 0;
      state.stepTotals.costUsd = roundUsd(state.stepTotals.costUsd + (usage.costUsd ?? 0));
      target = state.stepTotals;
    } else {
      target = {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        costUsd: usage.costUsd ?? 0,
      };
    }

    const dIn = Math.max(0, target.inputTokens - state.emittedTotals.inputTokens);
    const dOut = Math.max(0, target.outputTokens - state.emittedTotals.outputTokens);
    const dCache = Math.max(0, target.cacheReadTokens - state.emittedTotals.cacheReadTokens);
    const rawCostDelta = target.costUsd - state.emittedTotals.costUsd;
    const dCost = rawCostDelta > COST_EPSILON ? roundUsd(rawCostDelta) : 0;

    if (dIn === 0 && dOut === 0 && dCache === 0 && dCost === 0) {
      return null;
    }

    state.emittedTotals.inputTokens += dIn;
    state.emittedTotals.outputTokens += dOut;
    state.emittedTotals.cacheReadTokens += dCache;
    state.emittedTotals.costUsd = roundUsd(state.emittedTotals.costUsd + dCost);

    return {
      ...(usage.inputTokens !== undefined || dIn > 0 ? { inputTokens: dIn } : {}),
      ...(usage.outputTokens !== undefined || dOut > 0 ? { outputTokens: dOut } : {}),
      ...(usage.cacheReadTokens !== undefined || dCache > 0 ? { cacheReadTokens: dCache } : {}),
      ...(usage.costUsd !== undefined || dCost > 0 ? { costUsd: dCost } : {}),
    };
  }

  async function recordUsage(sessionId, source, meta, modelOverride = null) {
    if (!sessionId) return false;
    const usage = extractUsageFields(source);
    if (!usage) return false;
    const rootId = rootSessionId(sessionId);
    const subSessionId = childSubSessionId(sessionId, rootId);
    const model = modelOverride ?? sessionModels.get(rootId) ?? null;
    const delta = computeUsageDelta(rootId, sessionId, usage, meta);
    if (!delta) return false;
    await ensureStarted(rootId, model);
    await enqueueWrite(rootId, {
      type: "usage",
      cli: "opencode",
      sessionId: rootId,
      ...(subSessionId ? { subSessionId } : {}),
      ...(model ? { model } : {}),
      ...delta,
    });
    return true;
  }

  async function recordToolCompletion(sessionId, callId, toolName, args, output, isError) {
    if (!sessionId) return;
    const rootId = rootSessionId(sessionId);
    const subSessionId = childSubSessionId(sessionId, rootId);
    const key = callId ? `${rootId}:${callId}` : null;
    if (key && completedCalls.has(key)) return;
    if (key) {
      completedCalls.add(key);
      trimSet(completedCalls);
    }
    const prior = key ? pendingCalls.get(key) : null;
    if (key) pendingCalls.delete(key);

    const model = sessionModels.get(rootId) ?? null;
    await ensureStarted(rootId, model);
    const stats = getSessionStats(rootId);
    stats.hadWork = true;
    stats.completionToasted = false;
    const resolvedTool = toolName || prior?.tool || "unknown";
    const resolvedArgs = args ?? prior?.args;
    const command = extractShellCommand(resolvedTool, resolvedArgs, OPENCODE_SHELL_TOOLS);
    const redactedCommand = command ? redactSecrets(command).slice(0, 300) : undefined;
    const toolSummary = extractToolSummary(resolvedTool, resolvedArgs, command, cwd, { fromEnd: false });
    const durationMs = extractDurationMs(output, prior?.startedAt, readNow());
    const exitCode = extractExitCode(output);
    const failed = Boolean(
      isError
      || output?.isError === true
      || output?.error
      || (typeof exitCode === "number" && exitCode !== 0),
    );
    const phase = failed ? "error" : "done";

    await enqueueWrite(rootId, {
      type: "tool",
      cli: "opencode",
      sessionId: rootId,
      ...(subSessionId ? { subSessionId } : {}),
      callId: callId ?? null,
      tool: resolvedTool,
      phase,
      status: phase,
      exitCode,
      ...(durationMs !== null ? { durationMs } : {}),
      ...(toolSummary ? { summary: toolSummary } : {}),
      ...(redactedCommand ? { command: redactedCommand } : {}),
      ...(model ? { model } : {}),
    });

    const receiptKind = command ? classifyVerificationCommand(command) : null;
    if (receiptKind) {
      const summary = redactOutputTail(output, 500).trim().slice(0, 240);
      await enqueueWrite(
        rootId,
        buildReceiptEvent({
          t: Date.now(),
          cli: "opencode",
          sessionId: rootId,
          subSessionId,
          kind: receiptKind,
          failed,
          tool: resolvedTool,
          exitCode,
          command: redactedCommand,
          summary,
          cwd,
        }),
      );
      if (failed) {
        stats.failCount += 1;
        const detail = summary && summary.toLowerCase() !== `${receiptKind} failed` ? `: ${summary}` : "";
        await emitToast(rootId, {
          variant: "error",
          message: `Jev: ${receiptKind} failed${detail}`,
          duration: 5000,
        });
      } else {
        stats.passCount += 1;
      }
    }
  }

  return {
    "chat.message": async (input, output) => {
      try {
        const sid = input?.sessionID ?? input?.session_id;
        if (!sid) return;
        const rootId = rootSessionId(sid);
        const subSessionId = childSubSessionId(sid, rootId);
        const { model } = updateSessionModel(rootId, input, output?.message, output);
        await ensureStarted(rootId, model);
        if (!subSessionId) {
          const stats = getSessionStats(rootId);
          stats.hadWork = false;
          stats.passCount = 0;
          stats.failCount = 0;
          stats.completionToasted = false;
        }
        await enqueueWrite(rootId, {
          type: "status",
          cli: "opencode",
          sessionId: rootId,
          ...(subSessionId ? { subSessionId } : {}),
          state: "working",
          status: "working",
          ...(model ? { model } : {}),
        });
      } catch {}
    },

    "tool.execute.before": async (input, output) => {
      try {
        const sid = input?.sessionID ?? input?.session_id;
        if (!sid) return;
        const rootId = rootSessionId(sid);
        const subSessionId = childSubSessionId(sid, rootId);
        const model = sessionModels.get(rootId) ?? null;
        await ensureStarted(rootId, model);
        const stats = getSessionStats(rootId);
        stats.hadWork = true;
        stats.completionToasted = false;
        const args = output?.args ?? input?.args;
        if (input?.callID) {
          pendingCalls.set(`${rootId}:${input.callID}`, { tool: input.tool, args, startedAt: readNow() });
          trimMap(pendingCalls);
        }
        const command = extractShellCommand(input?.tool, args, OPENCODE_SHELL_TOOLS);
        const toolSummary = extractToolSummary(input?.tool, args, command, cwd, { fromEnd: false });
        await enqueueWrite(rootId, {
          type: "tool",
          cli: "opencode",
          sessionId: rootId,
          ...(subSessionId ? { subSessionId } : {}),
          callId: input?.callID ?? null,
          tool: input?.tool ?? "unknown",
          phase: "start",
          status: "start",
          ...(toolSummary ? { summary: toolSummary } : {}),
          ...(command ? { command: redactSecrets(command).slice(0, 300) } : {}),
          ...(model ? { model } : {}),
        });
      } catch {}
    },

    "tool.execute.after": async (input, output) => {
      try {
        const sid = input?.sessionID ?? input?.session_id;
        if (!sid) return;
        await recordToolCompletion(
          sid,
          input?.callID,
          input?.tool,
          input?.args ?? output?.args,
          output,
          Boolean(output?.isError || output?.error),
        );
      } catch {}
    },

    event: async ({ event } = {}) => {
      try {
        if (!event || typeof event !== "object") return;
        const props = event.properties ?? {};
        const parentId = props.info?.parentID ?? props.info?.parentId ?? props.parentID;
        if (props.info?.id && parentId) {
          childToParent.set(props.info.id, parentId);
          trimMap(childToParent);
        }

        const sid = sessionIdFromEvent(event);
        if (!sid) return;
        const rootId = rootSessionId(sid);
        const subSessionId = childSubSessionId(sid, rootId);

        if (event.type === "session.created") {
          const { model } = updateSessionModel(rootId, props.info, props);
          await ensureStarted(rootId, model);
          return;
        }

        if (event.type === "session.updated") {
          const { model, changed } = updateSessionModel(rootId, props.info, props);
          await ensureStarted(rootId, model);
          if (changed && model) {
            await enqueueWrite(rootId, {
              type: "status",
              cli: "opencode",
              sessionId: rootId,
              ...(subSessionId ? { subSessionId } : {}),
              state: "working",
              status: "working",
              reason: "model",
              model,
            });
          }
          return;
        }

        if (event.type === "message.updated") {
          const info = props.info ?? {};
          const { model, changed } = updateSessionModel(rootId, info, props);
          const emittedUsage = await recordUsage(
            sid,
            info,
            {
              kind: "message.updated",
              messageId: nonEmptyString(info.id),
              stepId: null,
              fallbackTag: `u:${info.id ?? ""}`,
            },
            model,
          );
          if (changed && model && !emittedUsage) {
            await ensureStarted(rootId, model);
            await enqueueWrite(rootId, {
              type: "status",
              cli: "opencode",
              sessionId: rootId,
              ...(subSessionId ? { subSessionId } : {}),
              state: "working",
              status: "working",
              reason: "model",
              model,
            });
          }
          return;
        }

        if (
          event.type === "permission.asked"
          || event.type === "permission.replied"
          || event.type === "question.asked"
          || event.type === "question.replied"
          || event.type === "question.rejected"
        ) {
          const model = sessionModels.get(rootId) ?? null;
          await ensureStarted(rootId, model);
          const isAsked = event.type.endsWith(".asked");
          const isPermission = event.type.startsWith("permission.");
          const status = isAsked ? "blocked" : "working";
          const reason = isPermission
            ? (isAsked ? "approval" : "approval_replied")
            : (isAsked ? "question" : (event.type === "question.rejected" ? "question_rejected" : "question_replied"));
          const message = extractInteractionMessage(props, isPermission ? "permission" : "question");
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            ...(subSessionId ? { subSessionId } : {}),
            state: status,
            status,
            reason,
            ...(message ? { message, tail: message } : {}),
            ...(model ? { model } : {}),
          });
          return;
        }

        if (event.type === "session.status") {
          const kind = typeof props.status === "string" ? props.status : props.status?.type;
          if (typeof kind === "string" && kind.trim()) {
            const lowerKind = kind.trim().toLowerCase();
            const isRetryOrFailover = lowerKind === "retry" || lowerKind === "retrying" || lowerKind === "failover";
            const isBlocked = lowerKind === "blocked" || lowerKind === "waiting" || lowerKind === "approval" || lowerKind === "permission";
            const isError = lowerKind === "error" || lowerKind === "failed";
            const normalizedState = lowerKind === "idle"
              ? "idle"
              : (isBlocked ? "blocked" : (isError ? "error" : "working"));
            const normalizedStatus = isRetryOrFailover ? "retry" : normalizedState;
            const { model } = updateSessionModel(rootId, props.status, props);
            const reasonRaw = props.status?.message ?? props.message ?? props.reason ?? "";
            const reason = reasonRaw ? redactSecrets(reasonRaw).slice(0, 300) : "";
            await ensureStarted(rootId, model);
            await enqueueWrite(rootId, {
              type: "status",
              cli: "opencode",
              sessionId: rootId,
              ...(subSessionId ? { subSessionId } : {}),
              state: normalizedState,
              status: normalizedStatus,
              ...(isRetryOrFailover ? { retry: true, reason: lowerKind === "failover" ? "failover" : "retry" } : {}),
              ...(reason ? { message: reason.slice(0, 160), tail: reason } : {}),
              ...(model ? { model } : {}),
            });
            if (isRetryOrFailover) {
              const attemptNum = typeof props.status?.attempt === "number"
                ? props.status.attempt
                : typeof props.attempt === "number"
                  ? props.attempt
                  : null;
              const attempt = attemptNum !== null ? ` #${attemptNum}` : "";
              const label = lowerKind === "failover" ? "failover" : "retry";
              await emitToast(rootId, {
                variant: "warning",
                message: reason ? `Jev: ${label}${attempt}: ${reason}` : `Jev: ${label}${attempt}`,
                duration: 4000,
              });
            } else if (normalizedState === "idle" && !subSessionId) {
              const stats = getSessionStats(rootId);
              if (stats.hadWork && !stats.completionToasted && stats.failCount === 0) {
                stats.completionToasted = true;
                await emitCompletionToast(rootId, stats);
              }
            }
          }
          return;
        }

        if (event.type === "session.retry" || event.type === "session.failover" || event.type === "model.failover") {
          const { model } = updateSessionModel(
            rootId,
            props.to,
            props.nextModel,
            props.newModel,
            props.targetModel,
            props.model,
            props,
          );
          await ensureStarted(rootId, model);
          const reasonRaw = props.message ?? props.reason ?? props.error?.message ?? "";
          const reason = reasonRaw ? redactSecrets(reasonRaw).slice(0, 300) : "";
          const label = event.type.includes("failover") ? "failover" : "retry";
          const attemptNum = typeof props.attempt === "number" ? props.attempt : null;
          const attempt = attemptNum !== null ? ` #${attemptNum}` : "";
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            ...(subSessionId ? { subSessionId } : {}),
            state: "working",
            status: "retry",
            reason: label,
            retry: true,
            ...(reason ? { message: reason.slice(0, 160), tail: reason } : {}),
            ...(model ? { model } : {}),
          });
          await emitToast(rootId, {
            variant: "warning",
            message: reason ? `Jev: ${label}${attempt}: ${reason}` : `Jev: ${label}${attempt}`,
            duration: 4000,
          });
          return;
        }

        if (event.type === "message.part.updated") {
          const part = props.part;
          const { model } = updateSessionModel(rootId, part, props.info, props);
          if (part?.type === "step-finish") {
            await recordUsage(
              sid,
              part,
              {
                kind: "step-finish",
                messageId: nonEmptyString(part.messageID),
                stepId: nonEmptyString(part.id),
                fallbackTag: `u:${part.messageID ?? part.id ?? ""}`,
              },
              model,
            );
            return;
          }
          if (part?.type === "tool" && ["completed", "error"].includes(part.state?.status)) {
            await recordToolCompletion(
              sid,
              part.callID,
              part.tool,
              part.state?.input,
              {
                output: part.state?.output,
                error: part.state?.error,
                metadata: part.state?.metadata,
                time: part.state?.time,
                isError: part.state?.status === "error" || part.state?.isError === true,
              },
              part.state?.status === "error" || part.state?.isError === true,
            );
          }
          return;
        }

        if (event.type === "session.idle") {
          const model = sessionModels.get(rootId) ?? null;
          await ensureStarted(rootId, model);
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            ...(subSessionId ? { subSessionId } : {}),
            state: "idle",
            status: "idle",
            ...(model ? { model } : {}),
          });
          if (!subSessionId) {
            const stats = getSessionStats(rootId);
            if (stats.hadWork && !stats.completionToasted && stats.failCount === 0) {
              stats.completionToasted = true;
              await emitCompletionToast(rootId, stats);
            }
          }
          return;
        }

        if (event.type === "session.error") {
          const model = sessionModels.get(rootId) ?? null;
          await ensureStarted(rootId, model);
          const stats = getSessionStats(rootId);
          stats.failCount += 1;
          const message = redactSecrets(props.error?.message ?? props.message ?? "session error").slice(0, 300);
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            ...(subSessionId ? { subSessionId } : {}),
            state: "error",
            status: "error",
            message: message.slice(0, 160),
            tail: message,
            ...(model ? { model } : {}),
          });
          await emitToast(rootId, {
            variant: "error",
            message: `Jev: ${message}`,
            duration: 5000,
          });
          return;
        }

        if (event.type === "session.deleted") {
          if (subSessionId) return;
          const runId = sanitizeRunId(rootId);
          const hadStarted = startedSessions.has(rootId);
          const stats = sessionStats.get(rootId);
          const model = sessionModels.get(rootId) ?? null;
          const flush = enqueueWrite(rootId, {
            type: "exit",
            cli: "opencode",
            sessionId: rootId,
            outcome: "done",
            code: 0,
            ...(model ? { model } : {}),
          });
          await flush;
          if ((hadStarted || stats?.hadWork) && !stats?.completionToasted && (stats?.failCount ?? 0) === 0) {
            await emitCompletionToast(rootId, stats);
          }
          if (writeChains.get(runId) === flush) writeChains.delete(runId);
          startedSessions.delete(rootId);
          sessionModels.delete(rootId);
          sessionStats.delete(rootId);
          lastToastAt.delete(rootId);
          toastRateBuckets.delete(rootId);
          for (const key of toastDedupeAt.keys()) {
            if (key.startsWith(`${rootId}\0`)) toastDedupeAt.delete(key);
          }
          for (const key of pendingCalls.keys()) {
            if (key.startsWith(`${rootId}:`)) pendingCalls.delete(key);
          }
          for (const key of completedCalls) {
            if (key.startsWith(`${rootId}:`)) completedCalls.delete(key);
          }
          for (const key of seenUsageKeys) {
            if (key.startsWith(`${rootId}:`)) seenUsageKeys.delete(key);
          }
          for (const key of messageUsageState.keys()) {
            if (key.startsWith(`${rootId}\0`)) messageUsageState.delete(key);
          }
          for (const [child, parent] of childToParent) {
            if (parent === rootId) childToParent.delete(child);
          }
        }
      } catch {}
    },
  };
};

export default {
  id: "herdr-jev",
  server: HerdrJevPlugin,
  setup() {},
};
