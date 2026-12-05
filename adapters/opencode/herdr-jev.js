import { appendFile, lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_REDACT_CHARS = 4096;
const MAX_TRACKED_KEYS = 2000;
const DEFAULT_TOAST_DEBOUNCE_MS = 4000;
const TOAST_DEDUPE_WINDOW_MS = 60_000;
const TOAST_RATE_WINDOW_MS = 60_000;
const TOAST_RATE_CAP = 4;
const MAX_TOAST_CHARS = 140;

function resolveStateRoot() {
  const explicit = process.env.HERDR_JEV_STATE_DIR?.trim();
  if (explicit) return explicit;
  const xdg = process.env.XDG_STATE_HOME?.trim();
  if (xdg) return join(xdg, "herdr-jev");
  const home = process.env.HOME?.trim() || homedir();
  return join(home, ".local", "state", "herdr-jev");
}

export function sanitizeRunId(sessionId) {
  const clean = String(sessionId || "session").replace(/[^A-Za-z0-9_.-]+/g, "_");
  return `opencode-${clean}`.slice(0, 64);
}

const KEY_CHAR = "[a-zA-Z0-9_.-]";
const SECRET_WORD = "(?:pass(?:word|wd|wrd|phrase)|secret|token|api[_-]?key|bearer|credential)";
const SEPARATOR = "(?:===|==(?!=)|=>|:=|!==|!=(?!=)|=(?![=>])|:(?!=))";
const KEY_PART = `(?:(?=${KEY_CHAR}*?${SECRET_WORD})${KEY_CHAR}+|${KEY_CHAR}*?api[ ]key)`;
const KEY_PREFIX = `(?<!${KEY_CHAR})${KEY_PART}["']?\\]?\\s*${SEPARATOR}`;
const QUOTED_OR_OPEN = "(?<q>[\"'])(?:(?:\\\\.|(?!\\k<q>)[^\\\\])*(?<c>\\k<q>)|[^\\r\\n]*)";
const VALUE_CHAR = `[^\\s"';&,}]`;
const PLAIN_VALUE = `(?:(?:bearer|basic)\\s+)?${VALUE_CHAR}(?:${VALUE_CHAR}|[}"']+(?=${VALUE_CHAR}))*(?:[;&,](?=(?<seg>[^\\s"';&,}=:]+))\\k<seg>(?![=:]))*`;

const QUOTED_KEY_VALUE = new RegExp(`(?<p>${KEY_PREFIX}\\s*)${QUOTED_OR_OPEN}`, "gi");
const SPACED_KEY_VALUE = new RegExp(`(?<p>${KEY_PREFIX}[ \\t]+)(?=[^\\s"'])[^\\r\\n]+`, "gi");
const PLAIN_KEY_VALUE = new RegExp(`(?<p>${KEY_PREFIX}\\s*)${PLAIN_VALUE}`, "gi");
const QUOTED_FLAG_VALUE = new RegExp(
  `(?<![a-z0-9_-])(?<p>--[a-z0-9_-]*${SECRET_WORD}\\b["']?\\s+)${QUOTED_OR_OPEN}`,
  "gi",
);
const PLAIN_FLAG_VALUE = new RegExp(
  `(?<![a-z0-9_-])(?<p>--[a-z0-9_-]*${SECRET_WORD}\\b["']?\\s+)${PLAIN_VALUE}`,
  "gi",
);

function looksLikeBasicCredential(token) {
  return /[0-9+=]/.test(token) || /[A-Z]/.test(token.slice(1));
}

function looksLikeHostAndPort(user, rest) {
  return /^\d{1,5}\//.test(rest) && (user === "localhost" || user.includes("."));
}

const ANSI_PATTERN = new RegExp(
  [
    "\\x1b\\][^\\x07\\x1b\\n]*(?:\\x07|\\x1b\\\\)?",
    "\\x1b[PX^_][^\\x1b\\n]*(?:\\x1b\\\\)?",
    "\\x1b\\[[0-?]*[ -/]*[@-~]",
    "\\x1b[ -/]*[0-~]",
    "\\x1b",
    "[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]",
  ].join("|"),
  "g",
);
const PEM_PRIVATE_KEY =
  /-----BEGIN\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----(?:[\s\S]*?-----END\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----|(?:[\r\n \t]+[A-Za-z0-9+/=]{8,})+)?/g;
const ORPHAN_PEM_TAIL =
  /(?:^|[\r\n])(?:[A-Za-z0-9+/=]{16,}[\r\n \t]+)*-----END\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----/g;

export function redactSecrets(input) {
  if (!input) return "";
  let text = String(input).replace(ANSI_PATTERN, "");
  if (text.length > MAX_REDACT_CHARS) {
    text = text.slice(0, MAX_REDACT_CHARS - 12) + " [TRUNCATED]";
  }
  text = text.replace(QUOTED_KEY_VALUE, "$<p>$<q>[REDACTED]$<c>");
  text = text.replace(SPACED_KEY_VALUE, "$<p>[REDACTED]");
  text = text.replace(PLAIN_KEY_VALUE, "$<p>[REDACTED]");
  text = text.replace(QUOTED_FLAG_VALUE, "$<p>$<q>[REDACTED]$<c>");
  text = text.replace(PLAIN_FLAG_VALUE, "$<p>[REDACTED]");
  if (text.includes("-----BEGIN")) {
    text = text.replace(PEM_PRIVATE_KEY, "[REDACTED]");
  }
  if (text.includes("-----END")) {
    text = text.replace(ORPHAN_PEM_TAIL, "\n[REDACTED]");
  }
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/g, "Bearer [REDACTED]");
  text = text.replace(/\b(bearer)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "$1 [REDACTED]");
  text = text.replace(/(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)[A-Za-z0-9+/_-]+={0,2}/gi, "$1[REDACTED]");
  text = text.replace(/\bBasic\s+([A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/g, (match, token) =>
    looksLikeBasicCredential(token) ? "Basic [REDACTED]" : match,
  );
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{6,})?\b/g, "[REDACTED]");
  text = text.replace(
    /\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9_-]+|glpat-[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,})\b/g,
    "[REDACTED]",
  );
  text = text.replace(/\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, "[REDACTED]");
  if (text.includes("://")) {
    text = text.replace(
      /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/)([^\s:@/]*):([^\s]{1,2048})@/g,
      (match, scheme, user, rest) => (looksLikeHostAndPort(user, rest) ? match : `${scheme}${user}:[REDACTED]@`),
    );
  }
  if (text.includes("@")) {
    text = text.replace(/(?<![a-zA-Z0-9_.~%-])([a-zA-Z0-9_.~%-]+):([^\s/]{1,512})@/g, "$1:[REDACTED]@");
  }
  text = text.replace(/\b(?=[0-9a-fA-F]{0,128}[0-9])[0-9a-fA-F]{32,}\b/g, "[REDACTED]");
  text = text.replace(
    /\b(?=[A-Za-z0-9_+=~-]{0,128}[0-9])(?=[A-Za-z0-9_+=~-]{0,128}[a-zA-Z])[A-Za-z0-9_+=~-]{32,}={0,2}(?![A-Za-z0-9_+=~-])/g,
    "[REDACTED]",
  );
  text = text.replace(
    /(?<![/A-Za-z0-9_.+-])(?=[A-Za-z0-9+/]{0,128}[0-9])(?=[A-Za-z0-9+/]{0,128}[a-zA-Z])[A-Za-z0-9+/]{32,}={0,2}(?![/A-Za-z0-9_.=-])/g,
    "[REDACTED]",
  );
  return text;
}

export function classifyVerificationCommand(command) {
  if (!command || typeof command !== "string") return null;
  const normalized = command.trim();
  if (!normalized) return null;

  if (
    /\b(?:bun|npm|pnpm|yarn|deno|cargo|go|mix|dotnet|gradle|mvn)\s+(?:run\s+)?test\b/i.test(normalized)
    || /\b(?:vitest|jest|pytest|playwright|mocha|rspec|phpunit|ctest|ava|tap)\b/i.test(normalized)
    || /\bnode\s+--test\b/i.test(normalized)
  ) {
    return "test";
  }

  if (
    /\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:lint|typecheck|check|format:check)\b/i.test(normalized)
    || /\b(?:eslint|biome|oxlint|ruff|flake8|pylint|clippy|stylelint|prettier|mypy|pyright|golangci-lint)\b/i.test(normalized)
    || /\btsc\b[^\n]*--noEmit\b/i.test(normalized)
  ) {
    return "lint";
  }

  if (
    /\b(?:bun|npm|pnpm|yarn|cargo|go|docker|gradle|mvn|dotnet)\s+(?:run\s+)?build\b/i.test(normalized)
    || /\b(?:tsc|webpack|vite\s+build|next\s+build|esbuild|rollup|tsup|cmake|make)\b/i.test(normalized)
  ) {
    return "build";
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

function extractCommand(toolName, args) {
  const lower = String(toolName || "").toLowerCase();
  if (!["bash", "shell", "exec", "terminal", "run_command"].includes(lower)) return null;
  const cmd = args?.command ?? args?.cmd ?? args?.CommandLine;
  return typeof cmd === "string" && cmd.trim() ? cmd.trim() : null;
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
  const clean = extractRawOutput(output).replace(ANSI_PATTERN, "");
  if (!clean) return "";
  let window = clean;
  if (window.length > MAX_REDACT_CHARS) {
    window = window.slice(-MAX_REDACT_CHARS);
    const nl = window.indexOf("\n");
    if (nl !== -1 && nl < window.length - tailChars) {
      window = window.slice(nl + 1);
    } else {
      const ws = window.search(/\s/);
      if (ws !== -1 && ws < window.length - tailChars) {
        window = window.slice(ws + 1);
      }
    }
  }
  const redacted = redactSecrets(window);
  return redacted.length > tailChars ? redacted.slice(-tailChars) : redacted;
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
  const pendingCalls = new Map();
  const completedCalls = new Set();
  const writeChains = new Map();
  const lastToastAt = new Map();
  const toastDedupeAt = new Map();
  const toastRateBuckets = new Map();
  const sessionStats = new Map();
  let lastMonoTs = Number.NEGATIVE_INFINITY;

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

  async function isSafeDirOrMissing(target) {
    try {
      const st = await lstat(target);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch (err) {
      return Boolean(err && err.code === "ENOENT");
    }
  }

  async function isSafeFileOrMissing(target) {
    try {
      const st = await lstat(target);
      return !st.isSymbolicLink() && st.isFile();
    } catch (err) {
      return Boolean(err && err.code === "ENOENT");
    }
  }

  function enqueueWrite(sessionId, payload) {
    if (!sessionId) return Promise.resolve();
    const rootId = rootSessionId(sessionId);
    const runId = sanitizeRunId(rootId);
    const stateRoot = resolveStateRoot();
    const runsRoot = join(stateRoot, "runs");
    const dir = join(runsRoot, runId);
    const file = join(dir, "events.jsonl");
    const line = `${JSON.stringify({ t: Date.now(), ...payload })}\n`;

    const prev = writeChains.get(runId) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (!(await isSafeDirOrMissing(runsRoot)) || !(await isSafeDirOrMissing(dir))) return;
      if (!(await isSafeFileOrMissing(file))) return;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await appendFile(file, line, { mode: 0o600 });
    }).catch(() => {});
    writeChains.set(runId, next);
    trimMap(writeChains);
    return next;
  }

  async function ensureStarted(sessionId) {
    if (!sessionId) return;
    const rootId = rootSessionId(sessionId);
    if (startedSessions.has(rootId)) return;
    startedSessions.add(rootId);
    trimSet(startedSessions);
    await enqueueWrite(rootId, {
      type: "start",
      cli: "opencode",
      sessionId: rootId,
      cwd,
    });
  }

  async function recordToolCompletion(sessionId, callId, toolName, args, output, isError) {
    if (!sessionId) return;
    const rootId = rootSessionId(sessionId);
    const key = callId ? `${rootId}:${callId}` : null;
    if (key && completedCalls.has(key)) return;
    if (key) {
      completedCalls.add(key);
      trimSet(completedCalls);
    }
    const prior = key ? pendingCalls.get(key) : null;
    if (key) pendingCalls.delete(key);

    await ensureStarted(rootId);
    const stats = getSessionStats(rootId);
    stats.hadWork = true;
    stats.completionToasted = false;
    const resolvedTool = toolName || prior?.tool || "unknown";
    const resolvedArgs = args ?? prior?.args;
    const command = extractCommand(resolvedTool, resolvedArgs);
    const redactedCommand = command ? redactSecrets(command).slice(0, 300) : undefined;
    const exitCode = extractExitCode(output);
    const failed = Boolean(
      isError
      || output?.isError === true
      || output?.error
      || (typeof exitCode === "number" && exitCode !== 0),
    );

    await enqueueWrite(rootId, {
      type: "tool",
      cli: "opencode",
      sessionId: rootId,
      callId: callId ?? null,
      tool: resolvedTool,
      status: failed ? "error" : "done",
      exitCode,
      ...(redactedCommand ? { command: redactedCommand } : {}),
    });

    const receiptKind = command ? classifyVerificationCommand(command) : null;
    if (receiptKind) {
      const summary = redactOutputTail(output, 500).trim().slice(0, 240);
      await enqueueWrite(rootId, {
        type: "receipt",
        cli: "opencode",
        sessionId: rootId,
        kind: receiptKind,
        status: failed ? "fail" : "pass",
        exitCode: exitCode ?? (failed ? 1 : 0),
        command: redactedCommand,
        summary: summary || `${receiptKind} ${failed ? "failed" : "passed"}`,
        cwd,
      });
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
    "chat.message": async (input) => {
      try {
        const sid = input?.sessionID ?? input?.session_id;
        if (!sid) return;
        const rootId = rootSessionId(sid);
        await ensureStarted(rootId);
        const stats = getSessionStats(rootId);
        stats.hadWork = false;
        stats.passCount = 0;
        stats.failCount = 0;
        stats.completionToasted = false;
        await enqueueWrite(rootId, {
          type: "status",
          cli: "opencode",
          sessionId: rootId,
          state: "working",
        });
      } catch {}
    },

    "tool.execute.before": async (input, output) => {
      try {
        const sid = input?.sessionID ?? input?.session_id;
        if (!sid) return;
        const rootId = rootSessionId(sid);
        await ensureStarted(rootId);
        const stats = getSessionStats(rootId);
        stats.hadWork = true;
        stats.completionToasted = false;
        const args = output?.args ?? input?.args;
        if (input?.callID) {
          pendingCalls.set(`${rootId}:${input.callID}`, { tool: input.tool, args });
          trimMap(pendingCalls);
        }
        const command = extractCommand(input?.tool, args);
        await enqueueWrite(rootId, {
          type: "tool",
          cli: "opencode",
          sessionId: rootId,
          callId: input?.callID ?? null,
          tool: input?.tool ?? "unknown",
          status: "start",
          ...(command ? { command: redactSecrets(command).slice(0, 300) } : {}),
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
        if (props.info?.id && props.info?.parentID) {
          childToParent.set(props.info.id, props.info.parentID);
          trimMap(childToParent);
        }

        const sid = sessionIdFromEvent(event);
        if (!sid) return;
        const rootId = rootSessionId(sid);

        if (event.type === "session.created") {
          await ensureStarted(rootId);
          return;
        }

        if (event.type === "session.status") {
          const kind = typeof props.status === "string" ? props.status : props.status?.type;
          if (typeof kind === "string" && kind.trim()) {
            const lowerKind = kind.trim().toLowerCase();
            const normalized = lowerKind === "idle" ? "idle" : "working";
            const isRetryOrFailover = lowerKind === "retry" || lowerKind === "retrying" || lowerKind === "failover";
            const reasonRaw = props.status?.message ?? props.message ?? props.reason ?? "";
            const reason = reasonRaw ? redactSecrets(reasonRaw).slice(0, 300) : "";
            await ensureStarted(rootId);
            await enqueueWrite(rootId, {
              type: "status",
              cli: "opencode",
              sessionId: rootId,
              state: normalized,
              ...(isRetryOrFailover ? { retry: true } : {}),
              ...(reason ? { tail: reason } : {}),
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
            } else if (normalized === "idle") {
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
          await ensureStarted(rootId);
          const reasonRaw = props.message ?? props.reason ?? props.error?.message ?? "";
          const reason = reasonRaw ? redactSecrets(reasonRaw).slice(0, 300) : "";
          const label = event.type.includes("failover") ? "failover" : "retry";
          const attemptNum = typeof props.attempt === "number" ? props.attempt : null;
          const attempt = attemptNum !== null ? ` #${attemptNum}` : "";
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            state: "working",
            retry: true,
            ...(reason ? { tail: reason } : {}),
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
          if (part?.type === "tool" && ["completed", "error"].includes(part.state?.status)) {
            await recordToolCompletion(
              rootId,
              part.callID,
              part.tool,
              part.state?.input,
              {
                output: part.state?.output,
                error: part.state?.error,
                metadata: part.state?.metadata,
                isError: part.state?.status === "error" || part.state?.isError === true,
              },
              part.state?.status === "error" || part.state?.isError === true,
            );
          }
          return;
        }

        if (event.type === "session.idle") {
          await ensureStarted(rootId);
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            state: "idle",
          });
          const stats = getSessionStats(rootId);
          if (stats.hadWork && !stats.completionToasted && stats.failCount === 0) {
            stats.completionToasted = true;
            await emitCompletionToast(rootId, stats);
          }
          return;
        }

        if (event.type === "session.error") {
          await ensureStarted(rootId);
          const stats = getSessionStats(rootId);
          stats.failCount += 1;
          const message = redactSecrets(props.error?.message ?? props.message ?? "session error").slice(0, 300);
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            state: "error",
            tail: message,
          });
          await emitToast(rootId, {
            variant: "error",
            message: `Jev: ${message}`,
            duration: 5000,
          });
          return;
        }

        if (event.type === "session.deleted") {
          const runId = sanitizeRunId(rootId);
          const hadStarted = startedSessions.has(rootId);
          const stats = sessionStats.get(rootId);
          const flush = enqueueWrite(rootId, {
            type: "exit",
            cli: "opencode",
            sessionId: rootId,
            outcome: "done",
            code: 0,
          });
          await flush;
          if ((hadStarted || stats?.hadWork) && !stats?.completionToasted && (stats?.failCount ?? 0) === 0) {
            await emitCompletionToast(rootId, stats);
          }
          if (writeChains.get(runId) === flush) writeChains.delete(runId);
          startedSessions.delete(rootId);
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
