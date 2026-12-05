import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_REDACT_CHARS = 4096;
const MAX_TRACKED_KEYS = 2000;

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

export const HerdrJevPlugin = async ({ directory } = {}) => {
  const cwd = directory || process.cwd();
  const startedSessions = new Set();
  const childToParent = new Map();
  const pendingCalls = new Map();
  const completedCalls = new Set();
  const writeChains = new Map();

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
    const stateRoot = resolveStateRoot();
    const dir = join(stateRoot, "runs", runId);
    const file = join(dir, "events.jsonl");
    const line = `${JSON.stringify({ t: Date.now(), ...payload })}\n`;

    const prev = writeChains.get(runId) ?? Promise.resolve();
    const next = prev.then(async () => {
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
    }
  }

  return {
    "chat.message": async (input) => {
      try {
        const sid = input?.sessionID ?? input?.session_id;
        if (!sid) return;
        await ensureStarted(sid);
        await enqueueWrite(sid, {
          type: "status",
          cli: "opencode",
          sessionId: rootSessionId(sid),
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
            const normalized = kind.toLowerCase() === "idle" ? "idle" : "working";
            await ensureStarted(rootId);
            await enqueueWrite(rootId, {
              type: "status",
              cli: "opencode",
              sessionId: rootId,
              state: normalized,
            });
          }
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
          return;
        }

        if (event.type === "session.error") {
          await ensureStarted(rootId);
          const message = redactSecrets(props.error?.message ?? props.message ?? "session error").slice(0, 300);
          await enqueueWrite(rootId, {
            type: "status",
            cli: "opencode",
            sessionId: rootId,
            state: "error",
            tail: message,
          });
          return;
        }

        if (event.type === "session.deleted") {
          const runId = sanitizeRunId(rootId);
          const flush = enqueueWrite(rootId, {
            type: "exit",
            cli: "opencode",
            sessionId: rootId,
            outcome: "done",
            code: 0,
          });
          await flush;
          if (writeChains.get(runId) === flush) writeChains.delete(runId);
          startedSessions.delete(rootId);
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
