import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, join } from "node:path";

const MAX_REDACT_CHARS = 4096;
const MAX_TRACKED_KEYS = 2000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const KEEP_LOG_BYTES = 1024 * 1024;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_RETRY_MS = 2;
const LOCK_STALE_MS = 30000;
const DEFAULT_TOAST_DEBOUNCE_MS = 4000;
const TOAST_DEDUPE_WINDOW_MS = 60_000;
const TOAST_RATE_WINDOW_MS = 60_000;
const TOAST_RATE_CAP = 4;
const MAX_TOAST_CHARS = 140;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isStaleLock(lockPath) {
  let pid = 0;
  try {
    pid = Number(readFileSync(lockPath, "utf8").trim());
  } catch {}
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") return true;
    }
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function reclaimStaleLock(lockPath) {
  const guardPath = `${lockPath}.reclaim`;
  let guard;
  try {
    guard = openSync(guardPath, "wx", 0o600);
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
    try {
      if (Date.now() - statSync(guardPath).mtimeMs > LOCK_STALE_MS) unlinkSync(guardPath);
    } catch {}
    return;
  }
  try {
    if (isStaleLock(lockPath)) unlinkSync(lockPath);
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  } finally {
    try {
      closeSync(guard);
    } catch {}
    try {
      unlinkSync(guardPath);
    } catch {}
  }
}

export function acquireFileLock(lockPath, timeoutMs = LOCK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      let ino;
      try {
        writeSync(fd, String(process.pid));
        ino = fstatSync(fd).ino;
      } catch (err) {
        try {
          closeSync(fd);
        } catch {}
        try {
          unlinkSync(lockPath);
        } catch {}
        throw err;
      }
      const release = () => {
        try {
          if (statSync(lockPath).ino === ino) unlinkSync(lockPath);
        } catch {}
        try {
          closeSync(fd);
        } catch {}
      };
      release.renew = () => {
        try {
          const now = new Date();
          futimesSync(fd, now, now);
          return statSync(lockPath).ino === ino && readFileSync(lockPath, "utf8").trim() === String(process.pid);
        } catch {
          return false;
        }
      };
      return release;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      if (isStaleLock(lockPath)) reclaimStaleLock(lockPath);
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lockPath}`);
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

function safeUserHome(override) {
  if (typeof override === "string" && override.trim()) return override.trim();
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

function isIsolatedAccountDir(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  return /[\\/]ai-harness[\\/]accounts[\\/]/.test(value);
}

function expandHomePath(value, baseHome) {
  if (value === "~") return baseHome;
  if (value.startsWith("~/")) return join(baseHome, value.slice(2));
  return value;
}

function readToolEnvStateDir(filePath, baseHome) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const candidates = [parsed?.HERDR_JEV_STATE_DIR, parsed?.tools?.["herdr-jev"]?.stateDir];
    for (const raw of candidates) {
      if (typeof raw !== "string") continue;
      const expanded = expandHomePath(raw.trim(), baseHome);
      if (expanded && isAbsolute(expanded)) return expanded;
    }
  } catch {}
  return null;
}

function isTestGuardActive(env) {
  return env.HERDR_JEV_TEST_GUARD === "1" || env.AI_HARNESS_TEST_GUARD === "1";
}

export function resolveStateRoot(env = process.env, options = {}) {
  const explicit = env.HERDR_JEV_STATE_DIR?.trim();
  if (explicit) return explicit;

  const isForeignPlugin = Boolean(env.HERDR_PLUGIN_ID && env.HERDR_PLUGIN_ID !== "herdr-jev");
  const pluginState = isForeignPlugin ? "" : (env.HERDR_PLUGIN_STATE_DIR?.trim() || "");
  if (pluginState) return pluginState;

  const envHome = env.HOME?.trim() || "";
  const baseHome = envHome || homedir();
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || "";
  const configHome = xdgConfig && isAbsolute(xdgConfig) ? xdgConfig : join(baseHome, ".config");

  const configToolEnv = readToolEnvStateDir(join(configHome, "herdr-jev", "tool-env.json"), baseHome);
  if (configToolEnv) return configToolEnv;

  const explicitGenerated = env.AI_HARNESS_GENERATED_DIR?.trim() || "";
  if (explicitGenerated) {
    const generatedToolEnv = readToolEnvStateDir(join(explicitGenerated, "tool-env.json"), baseHome);
    if (generatedToolEnv) return generatedToolEnv;
  }

  const xdg = env.XDG_STATE_HOME?.trim() || "";
  if (xdg && !isIsolatedAccountDir(xdg)) return join(xdg, "herdr-jev");

  if (!xdg && !isIsolatedAccountDir(baseHome) && !isTestGuardActive(env)) {
    const generatedToolEnv = readToolEnvStateDir(
      join(baseHome, ".local", "share", "ai-harness", "generated", "tool-env.json"),
      baseHome,
    );
    if (generatedToolEnv) return generatedToolEnv;
  }

  if (isIsolatedAccountDir(xdg) || isIsolatedAccountDir(envHome)) {
    const realHome = safeUserHome(options.realHome);
    if (realHome && !isIsolatedAccountDir(realHome)) {
      const realConfigToolEnv = readToolEnvStateDir(join(realHome, ".config", "herdr-jev", "tool-env.json"), realHome);
      if (realConfigToolEnv) return realConfigToolEnv;
      if (!isTestGuardActive(env)) {
        const realGeneratedToolEnv = readToolEnvStateDir(
          join(realHome, ".local", "share", "ai-harness", "generated", "tool-env.json"),
          realHome,
        );
        if (realGeneratedToolEnv) return realGeneratedToolEnv;
      }
      const realState = join(realHome, ".local", "state", "herdr-jev");
      if (existsSync(realState)) return realState;
    }
  }

  if (xdg) return join(xdg, "herdr-jev");
  return join(baseHome, ".local", "state", "herdr-jev");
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
      /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/)([^\s:@/]{0,256}):([^\s@]{1,1024})@/g,
      (match, scheme, user, rest) => (looksLikeHostAndPort(user, rest) ? match : `${scheme}${user}:[REDACTED]@`),
    );
  }
  if (text.includes("@")) {
    text = text.replace(/(?<![a-zA-Z0-9_.~%-])([a-zA-Z0-9_.~%-]{1,128}):([^\s/@]{1,512})@/g, "$1:[REDACTED]@");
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

function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(ANSI_PATTERN, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function extractEnvContext(env = process.env) {
  const paneId = nonEmptyString(env?.HERDR_PANE_ID);
  const parent = nonEmptyString(env?.HERDR_JEV_PARENT);
  const parentRunId = nonEmptyString(env?.HERDR_JEV_PARENT_RUN_ID);
  return {
    ...(paneId ? { paneId } : {}),
    ...(parent ? { parent } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    pid: process.pid,
  };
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

function compactPathForSummary(rawPath, cwd) {
  const clean = nonEmptyString(rawPath);
  if (!clean) return null;
  if (cwd) {
    const normCwd = cwd.replace(/\/+$/, "");
    if (normCwd && clean.startsWith(`${normCwd}/`)) {
      return clean.slice(normCwd.length + 1);
    }
  }
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 2 && isAbsolute(clean)) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return basename(clean) || clean;
}

function extractPatchTargets(rawPatch, cwd) {
  if (typeof rawPatch !== "string" || !rawPatch) return null;
  const targets = [];
  for (const line of rawPatch.split(/\r?\n/)) {
    const match = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/);
    if (match) {
      const compact = compactPathForSummary(match[1], cwd);
      if (compact && !targets.includes(compact)) targets.push(compact);
    }
    if (targets.length >= 4) break;
  }
  return targets.length > 0 ? targets.join(", ") : null;
}

function extractToolSummary(toolName, args, rawCommand, cwd) {
  if (rawCommand) {
    return redactSecrets(rawCommand).replace(/\s+/g, " ").trim().slice(0, 160) || null;
  }
  const lower = String(toolName || "").toLowerCase();
  if (typeof args === "string") {
    if (lower.includes("patch")) {
      const targets = extractPatchTargets(args, cwd);
      return targets ? redactSecrets(targets).slice(0, 160) : null;
    }
    return null;
  }
  if (!args || typeof args !== "object") return null;
  if (lower.includes("patch")) {
    const patchText = args.patch ?? args.input ?? args.command ?? "";
    const targets = extractPatchTargets(typeof patchText === "string" ? patchText : "", cwd);
    if (targets) return redactSecrets(targets).slice(0, 160);
  }
  const pathKeys = [
    "file_path",
    "filePath",
    "path",
    "Path",
    "TargetFile",
    "AbsolutePath",
    "SearchPath",
    "DirectoryPath",
    "SearchDirectory",
    "directory",
    "dir",
  ];
  for (const key of pathKeys) {
    const compact = compactPathForSummary(args[key], cwd);
    if (compact) return redactSecrets(compact).replace(/\s+/g, " ").trim().slice(0, 160);
  }
  const valueKeys = ["pattern", "Pattern", "query", "Query", "url", "Url", "target", "glob"];
  for (const key of valueKeys) {
    const val = nonEmptyString(args[key]);
    if (val) return redactSecrets(val).replace(/\s+/g, " ").trim().slice(0, 160);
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
  const sessionModels = new Map();
  const seenUsageKeys = new Set();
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

  function isSafeDirOrMissing(target) {
    try {
      const st = lstatSync(target);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch (err) {
      return Boolean(err && err.code === "ENOENT");
    }
  }

  function isSafeFileOrMissing(target) {
    try {
      const st = lstatSync(target);
      return !st.isSymbolicLink() && st.isFile();
    } catch (err) {
      return Boolean(err && err.code === "ENOENT");
    }
  }

  function enqueueWrite(sessionId, payload) {
    if (!sessionId) return Promise.resolve();
    const rootId = rootSessionId(sessionId);
    const runId = sanitizeRunId(rootId);
    const stateRoot = resolveStateRoot(process.env);
    const runsRoot = join(stateRoot, "runs");
    const dir = join(runsRoot, runId);
    const file = join(dir, "events.jsonl");
    const line = `${JSON.stringify({ t: Date.now(), ...payload })}\n`;

    const prev = writeChains.get(runId) ?? Promise.resolve();
    const next = prev.then(() => {
      if (!isSafeDirOrMissing(runsRoot) || !isSafeDirOrMissing(dir)) return;
      if (!isSafeFileOrMissing(file)) return;
      mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const releaseLock = acquireFileLock(join(dir, "events.lock"));
      try {
        let existing = "";
        if (existsSync(file)) {
          const raw = readFileSync(file, "utf8");
          if (Buffer.byteLength(raw, "utf8") > MAX_LOG_BYTES) {
            const sliced = raw.slice(-KEEP_LOG_BYTES);
            const nl = sliced.indexOf("\n");
            existing = nl >= 0 ? sliced.slice(nl + 1) : sliced;
          } else {
            existing = raw;
          }
          if (existing && !existing.endsWith("\n")) existing += "\n";
        }
        const tmpPath = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        try {
          writeFileSync(tmpPath, existing + line, { mode: 0o600 });
          chmodSync(tmpPath, 0o600);
          if (!releaseLock.renew()) throw new Error("events lock was reclaimed");
          renameSync(tmpPath, file);
        } catch (err) {
          try {
            if (existsSync(tmpPath)) unlinkSync(tmpPath);
          } catch {}
          throw err;
        }
      } finally {
        releaseLock();
      }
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
      ...extractEnvContext(process.env),
    });
  }

  async function recordUsage(sessionId, source, dedupeTag, modelOverride = null) {
    if (!sessionId) return false;
    const usage = extractUsageFields(source);
    if (!usage) return false;
    const rootId = rootSessionId(sessionId);
    const subSessionId = childSubSessionId(sessionId, rootId);
    const model = modelOverride ?? sessionModels.get(rootId) ?? null;
    const key = `${rootId}:${dedupeTag}:${usage.inputTokens ?? ""}:${usage.outputTokens ?? ""}:${usage.cacheReadTokens ?? ""}:${usage.costUsd ?? ""}`;
    if (seenUsageKeys.has(key)) return false;
    seenUsageKeys.add(key);
    trimSet(seenUsageKeys);
    await ensureStarted(rootId, model);
    await enqueueWrite(rootId, {
      type: "usage",
      cli: "opencode",
      sessionId: rootId,
      ...(subSessionId ? { subSessionId } : {}),
      ...(model ? { model } : {}),
      ...usage,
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
    const command = extractCommand(resolvedTool, resolvedArgs);
    const redactedCommand = command ? redactSecrets(command).slice(0, 300) : undefined;
    const toolSummary = extractToolSummary(resolvedTool, resolvedArgs, command, cwd);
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
      await enqueueWrite(rootId, {
        type: "receipt",
        cli: "opencode",
        sessionId: rootId,
        ...(subSessionId ? { subSessionId } : {}),
        kind: receiptKind,
        ok: !failed,
        status: failed ? "fail" : "pass",
        tool: resolvedTool,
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
        const command = extractCommand(input?.tool, args);
        const toolSummary = extractToolSummary(input?.tool, args, command, cwd);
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
            `u:${info.id ?? ""}`,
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
              `u:${part.messageID ?? part.id ?? ""}`,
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
