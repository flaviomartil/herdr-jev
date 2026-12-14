#!/usr/bin/env node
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
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_STDIN_BYTES = 256 * 1024;
const STDIN_TIMEOUT_MS = 2000;
const MAX_REDACT_CHARS = 4096;
const MAX_TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const KEEP_LOG_BYTES = 1024 * 1024;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_RETRY_MS = 2;
const LOCK_STALE_MS = 30000;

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

export const ANSI_PATTERN = new RegExp(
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
const PEM_PRIVATE_KEY =
  /-----BEGIN\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----(?:[\s\S]*?-----END\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----|(?:[\r\n \t]+[A-Za-z0-9+/=]{8,})+)?/g;
const ORPHAN_PEM_TAIL =
  /(?:^|[\r\n])(?:[A-Za-z0-9+/=]{16,}[\r\n \t]+)*-----END\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----/g;

// Bounded quantifiers + negated '@' prevent catastrophic backtracking (ReDoS).
const URL_USERINFO_RE =
  /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/)([^\s:@/]{0,256}):([^\s@]{1,1024})@/g;
const BARE_USERINFO_RE =
  /(?<![a-zA-Z0-9_.~%-])([a-zA-Z0-9_.~%-]{1,128}):([^\s/@]{1,512})@/g;

function looksLikeBasicCredential(token) {
  return /[0-9+=]/.test(token) || /[A-Z]/.test(token.slice(1));
}

function looksLikeHostAndPort(user, rest) {
  return /^\d{1,5}\//.test(rest) && (user === "localhost" || user.includes("."));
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

export function sanitizeRunId(conversationId) {
  const clean = String(conversationId || "session")
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .replace(/^[._-]+/, "");
  const suffix = clean || "session";
  return `agy-${suffix}`.slice(0, 64);
}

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
    text = text.replace(URL_USERINFO_RE, (match, scheme, user, rest) =>
      looksLikeHostAndPort(user, rest) ? match : `${scheme}${user}:[REDACTED]@`,
    );
  }
  if (text.includes("@")) {
    text = text.replace(BARE_USERINFO_RE, "$1:[REDACTED]@");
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

function redactSummary(raw, maxChars = 160) {
  if (!raw) return "";
  const clean = String(raw).replace(ANSI_PATTERN, "");
  let window = clean;
  if (window.length > MAX_REDACT_CHARS) {
    window = window.slice(-MAX_REDACT_CHARS);
    const nl = window.indexOf("\n");
    if (nl !== -1 && nl < window.length - maxChars) {
      window = window.slice(nl + 1);
    }
  }
  const redacted = redactSecrets(window).replace(/\s+/g, " ").trim();
  return redacted.length > maxChars ? redacted.slice(-maxChars) : redacted;
}

function extractEnvContext(env = process.env) {
  const paneId = nonEmptyString(env?.HERDR_PANE_ID);
  const parent = nonEmptyString(env?.HERDR_JEV_PARENT);
  const parentRunId = nonEmptyString(env?.HERDR_JEV_PARENT_RUN_ID);
  const pid = Number.isInteger(process.ppid) && process.ppid > 1 ? process.ppid : process.pid;
  return {
    ...(paneId ? { paneId } : {}),
    ...(parent ? { parent } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}),
  };
}

function extractShellCommand(toolName, args) {
  const lower = String(toolName || "").toLowerCase();
  if (!["run_command", "bash", "shell", "exec", "exec_command", "terminal"].includes(lower)) {
    return null;
  }
  if (!args || typeof args !== "object") return null;
  const raw = args.CommandLine ?? args.command ?? args.cmd;
  if (Array.isArray(raw)) {
    const joined = raw.map((part) => String(part ?? "")).join(" ").trim();
    return joined || null;
  }
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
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

function extractToolSummary(args, rawCommand, cwd) {
  if (rawCommand) return redactSummary(rawCommand, 160) || null;
  if (!args || typeof args !== "object") return null;
  const pathKeys = [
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
  for (const key of pathKeys) {
    const compact = compactPathForSummary(args[key], cwd);
    if (compact) return redactSummary(compact, 160) || null;
  }
  const valueKeys = ["Query", "query", "Pattern", "pattern", "Url", "url", "target"];
  for (const key of valueKeys) {
    const val = nonEmptyString(args[key]);
    if (val) return redactSummary(val, 160) || null;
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

function isSafeRegularOrMissing(targetPath) {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return true;
    return false;
  }
  return !stat.isSymbolicLink() && stat.isFile();
}

function isSafeRegularFile(targetPath) {
  try {
    const stat = lstatSync(targetPath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function isSafeDirectoryOrMissing(targetPath) {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return true;
    return false;
  }
  return !stat.isSymbolicLink() && stat.isDirectory();
}

export function readLatestTranscriptUsage(transcriptPath) {
  const cleanPath = nonEmptyString(transcriptPath);
  if (!cleanPath || !isAbsolute(cleanPath) || !isSafeRegularFile(cleanPath)) return null;
  let fd = null;
  try {
    fd = openSync(cleanPath, "r");
    const size = fstatSync(fd).size;
    if (!Number.isFinite(size) || size <= 0) return null;
    const startOffset = Math.max(0, size - MAX_TRANSCRIPT_TAIL_BYTES);
    const length = size - startOffset;
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(fd, buffer, 0, length, startOffset);
    if (bytesRead <= 0) return null;
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (startOffset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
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
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  return null;
}

function findLastModel(existing) {
  if (!existing) return null;
  const lines = existing.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('"model"')) continue;
    try {
      const ev = JSON.parse(line);
      if (typeof ev?.model === "string" && ev.model.trim()) return ev.model.trim();
    } catch {}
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

export function normalizeAgyHookEvent(payload, now = Date.now(), options = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const hookEvent = nonEmptyString(payload.hookEventName);
  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : null;
  const toolName = nonEmptyString(toolCall?.name);
  if (!hookEvent && !toolName) return null;

  const sessionId = nonEmptyString(payload.conversationId) ?? "default";
  const runId = sanitizeRunId(sessionId);
  const workspacePath = Array.isArray(payload.workspacePaths) ? nonEmptyString(payload.workspacePaths[0]) : null;
  const cwd = nonEmptyString(payload.cwd) ?? workspacePath;
  const model = nonEmptyString(payload.modelName);
  const safeCwd = cwd ? redactSecrets(cwd).slice(0, 300) : null;
  const safeModel = model ? redactSecrets(model).slice(0, 160) : null;
  const safeTool = toolName ? redactSecrets(toolName).slice(0, 120) : null;
  const callId = nonEmptyString(toolCall?.id)?.slice(0, 120) ?? null;
  const toolArgs = toolCall?.args ?? null;
  const rawCommand = extractShellCommand(safeTool, toolArgs);
  const redactedCommand = rawCommand ? redactSecrets(rawCommand).slice(0, 300) : null;
  const toolSummary = extractToolSummary(toolArgs, rawCommand, cwd);
  const transcriptPath = nonEmptyString(payload.transcriptPath);
  const envCtx = extractEnvContext(options.env ?? process.env);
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
        events.push({
          t: now,
          type: "receipt",
          cli: "agy",
          sessionId,
          kind: receiptKind,
          ok: !failed,
          status: failed ? "fail" : "pass",
          tool: safeTool || "unknown",
          exitCode: exitCode ?? (failed ? 1 : 0),
          command: redactedCommand,
          summary: summary || `${receiptKind} ${failed ? "failed" : "passed"}`,
          ...(safeCwd ? { cwd: safeCwd } : {}),
        });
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
  const stateRoot = resolveStateRoot(env, options);
  const runsRoot = join(stateRoot, "runs");
  const runDir = join(runsRoot, normalized.runId);
  const filePath = join(runDir, "events.jsonl");

  if (!isSafeDirectoryOrMissing(runsRoot) || !isSafeDirectoryOrMissing(runDir)) {
    return null;
  }
  if (!isSafeRegularOrMissing(filePath)) {
    return null;
  }

  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);

  const releaseLock = acquireFileLock(join(runDir, "events.lock"));
  try {
    let existing = "";
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, "utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_LOG_BYTES) {
        const sliced = raw.slice(-KEEP_LOG_BYTES);
        const nl = sliced.indexOf("\n");
        existing = nl >= 0 ? sliced.slice(nl + 1) : sliced;
      } else {
        existing = raw;
      }
      if (existing && !existing.endsWith("\n")) existing += "\n";
    }

    const outgoing = normalized.events.map((ev) => ({ ...ev }));
    for (const ev of outgoing) {
      if (ev.type === "tool" && (ev.phase === "done" || ev.phase === "error") && ev.callId && ev.durationMs === undefined) {
        const startedAt = findToolStartTimestamp(existing, ev.callId);
        if (startedAt !== null && typeof ev.t === "number" && ev.t >= startedAt) {
          ev.durationMs = Math.round(ev.t - startedAt);
        }
      }
    }

    const hasStart = existing.includes('"type":"start"') || outgoing.some((ev) => ev.type === "start");
    if (!hasStart) {
      const firstTs = typeof outgoing[0]?.t === "number" ? outgoing[0].t : Date.now();
      outgoing.unshift({
        t: firstTs,
        type: "start",
        cli: "agy",
        sessionId: normalized.sessionId,
        ...(normalized.model ? { model: normalized.model } : {}),
        ...(normalized.cwd ? { cwd: normalized.cwd } : {}),
        ...extractEnvContext(env),
      });
    } else if (normalized.model) {
      const lastModel = findLastModel(existing);
      const alreadyHasModel = outgoing.some((ev) => ev.model === normalized.model);
      if (normalized.model !== lastModel && !alreadyHasModel) {
        const target = outgoing.find((ev) => ev.type === "status" || ev.type === "tool") ?? outgoing[0];
        if (target) target.model = normalized.model;
      }
    }

    if (
      (normalized.hookEvent === "PostInvocation" || normalized.hookEvent === "Stop")
      && normalized.transcriptPath
    ) {
      const usage = readLatestTranscriptUsage(normalized.transcriptPath);
      if (usage && !hasRecordedUsage(existing, usage)) {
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

    const addition = `${outgoing.map((ev) => JSON.stringify(ev)).join("\n")}\n`;
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmpPath, existing + addition, { mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      if (!releaseLock.renew()) throw new Error("events lock was reclaimed");
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  } finally {
    releaseLock();
  }

  return filePath;
}

export function processAgyHookInput(rawStdin, options = {}) {
  if (typeof rawStdin !== "string" || !rawStdin.trim()) return null;
  let payload;
  try {
    payload = JSON.parse(rawStdin);
  } catch {
    return null;
  }
  const normalized = normalizeAgyHookEvent(payload, options.now ?? Date.now(), options);
  if (!normalized) return null;
  return appendNormalizedEvents(normalized, options);
}

export async function readBoundedStdin(
  stdin = process.stdin,
  maxBytes = MAX_STDIN_BYTES,
  timeoutMs = STDIN_TIMEOUT_MS,
) {
  if (!stdin || stdin.isTTY) return "";
  return new Promise((resolvePromise) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stdin.removeListener("data", onData);
      stdin.removeListener("end", finish);
      stdin.removeListener("error", finish);
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    };

    const onData = (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
        total += Math.min(buf.length, remaining);
      }
      if (total >= maxBytes) finish();
    };

    timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    stdin.on("data", onData);
    stdin.once("end", finish);
    stdin.once("error", finish);
    if (typeof stdin.resume === "function") stdin.resume();
  });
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

const isMain = (() => {
  try {
    if (typeof import.meta.main === "boolean") return import.meta.main;
    if (!process.argv[1]) return false;
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().then((code) => {
    process.exitCode = code;
  });
}
