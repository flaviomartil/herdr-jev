import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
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
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_STDIN_BYTES = 256 * 1024;
export const STDIN_TIMEOUT_MS = 2000;
export const MAX_REDACT_CHARS = 4096;
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
export const KEEP_LOG_BYTES = 1024 * 1024;
export const DEFAULT_TAIL_READ_BYTES = 64 * 1024;
export const DEFAULT_HEAD_READ_BYTES = 16 * 1024;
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
const SECRET_WORD = "(?:pass(?:word|wd|wrd|phrase)|secret|token|(?:api|private)[_-]?key|bearer|credential)";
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

const BARE_USERINFO_RE = /(?<![a-zA-Z0-9_.~%-])([a-zA-Z0-9_.~%-]{1,128}):([^\s/@]{1,512})@/g;

function looksLikeBasicCredential(token) {
  return /[0-9+=]/.test(token) || /[A-Z]/.test(token.slice(1));
}

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(code) {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

function isAuthorityStopChar(code) {
  return (
    code <= 32
    || code === 34 // "
    || code === 35 // #
    || code === 39 // '
    || code === 47 // /
    || code === 60 // <
    || code === 62 // >
    || code === 63 // ?
    || code === 96 // `
  );
}

// Linear O(n) RFC 3986 authority scanner: redacts password up to the LAST '@' in the
// authority segment (before '/', '?', '#', whitespace, or quotes) without backtracking.
export function redactUrlUserinfo(text) {
  if (!text || !text.includes("://")) return text;
  let out = "";
  let cursor = 0;
  let searchPos = 0;

  while (searchPos < text.length) {
    const sep = text.indexOf("://", searchPos);
    if (sep === -1) break;

    // Walk backward across maximal scheme run [a-zA-Z0-9+.-]
    let schemeStart = sep;
    while (schemeStart > 0 && isSchemeChar(text.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    const schemeLen = sep - schemeStart;
    const validScheme = schemeLen >= 2 && schemeLen <= 21 && isAsciiLetter(text.charCodeAt(schemeStart));
    const authStart = sep + 3;

    if (!validScheme) {
      searchPos = authStart;
      continue;
    }

    let authEnd = authStart;
    while (authEnd < text.length && !isAuthorityStopChar(text.charCodeAt(authEnd))) {
      authEnd += 1;
    }

    if (authEnd > authStart) {
      const lastAt = text.lastIndexOf("@", authEnd - 1);
      if (lastAt >= authStart) {
        const colonIdx = text.indexOf(":", authStart);
        if (colonIdx !== -1 && colonIdx < lastAt && colonIdx + 1 < lastAt) {
          out += text.slice(cursor, colonIdx + 1);
          out += "[REDACTED]@";
          cursor = lastAt + 1;
        }
      }
    }

    searchPos = Math.max(authEnd, authStart);
  }

  if (cursor === 0) return text;
  return out + text.slice(cursor);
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
    text = redactUrlUserinfo(text);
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

export function isAdapterDisabled(env = process.env) {
  return env?.HERDR_JEV_DISABLE === "1";
}

function isInsideDir(targetPath, baseDir) {
  const normBase = resolve(baseDir);
  const normTarget = resolve(targetPath);
  const rel = relative(normBase, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel));
}

export function isPathInsideTmpdir(targetPath, tmpRoot = tmpdir()) {
  const cleanTarget = nonEmptyString(targetPath);
  if (!cleanTarget || !isAbsolute(cleanTarget)) return false;
  const cleanTmp = nonEmptyString(tmpRoot);
  if (!cleanTmp) return false;
  if (isInsideDir(cleanTarget, cleanTmp)) return true;
  try {
    const realTmp = realpathSync(cleanTmp);
    if (realTmp !== cleanTmp && isInsideDir(cleanTarget, realTmp)) return true;
  } catch {}
  return false;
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

export function hashShort(value, length = 8) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, length);
}

export function safeRunId(prefix, rawId, options = {}) {
  const { stripLeadingPunct = true, hashOnLossy = false, fallback = "session", maxLen = 64 } = options;
  const source = rawId === null || rawId === undefined || String(rawId) === "" ? fallback : String(rawId);
  let clean = source.replace(/[^A-Za-z0-9_.-]+/g, "_");
  if (stripLeadingPunct) clean = clean.replace(/^[._-]+/, "");
  const full = `${prefix}-${clean || fallback}`;

  if (hashOnLossy) {
    const isLossless = clean === source && clean.length > 0 && full.length <= maxLen;
    if (isLossless) return full;
    const suffix = hashShort(source, 8);
    const maxStem = Math.max(1, maxLen - prefix.length - 1 - 1 - suffix.length);
    const stem = (clean || "id").slice(0, maxStem);
    return `${prefix}-${stem}-${suffix}`;
  }

  return full.slice(0, maxLen);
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

export const classifyReceipt = classifyVerificationCommand;

export function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(ANSI_PATTERN, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function stripTrailingSlashes(value) {
  if (typeof value !== "string" || !value) return "";
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function compactPathForSummary(rawPath, cwd) {
  const clean = nonEmptyString(rawPath);
  if (!clean) return null;
  if (cwd) {
    const normCwd = stripTrailingSlashes(cwd);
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

function parseApplyPatchTargetLine(line) {
  if (typeof line !== "string" || !line.startsWith("***")) return null;
  const afterStars = line.slice(3);
  const trimmed = afterStars.trimStart();
  if (trimmed.length === afterStars.length) return null;
  let afterFile = null;
  for (const verb of ["Update", "Add", "Delete"]) {
    if (trimmed.startsWith(verb)) {
      const afterVerb = trimmed.slice(verb.length);
      const afterVerbSpace = afterVerb.trimStart();
      if (afterVerbSpace.length < afterVerb.length && afterVerbSpace.startsWith("File:")) {
        afterFile = afterVerbSpace.slice(5);
        break;
      }
    }
  }
  if (afterFile === null) return null;
  const afterColon = afterFile.trimStart();
  if (afterColon.length === afterFile.length) return null;
  const target = afterColon.trimEnd();
  return target.length > 0 ? target : null;
}

export function parseApplyPatchTargets(rawPatch, cwd) {
  if (typeof rawPatch !== "string" || !rawPatch) return null;
  const targets = [];
  let offset = 0;
  while (offset <= rawPatch.length) {
    const nl = rawPatch.indexOf("\n", offset);
    const end = nl === -1 ? rawPatch.length : nl;
    const line = end > offset && rawPatch.charCodeAt(end - 1) === 13
      ? rawPatch.slice(offset, end - 1)
      : rawPatch.slice(offset, end);
    const parsed = parseApplyPatchTargetLine(line);
    if (parsed) {
      const compact = compactPathForSummary(parsed, cwd);
      if (compact && !targets.includes(compact)) targets.push(compact);
      if (targets.length >= 4) break;
    }
    if (nl === -1) break;
    offset = nl + 1;
  }
  return targets.length > 0 ? targets.join(", ") : null;
}

export function extractOutputText(response, failed, payload) {
  const output = [typeof response === "string" ? response : response?.output, response?.stdout];
  const errors = [response?.stderr, response?.error, payload?.error];
  const candidates = failed ? [...errors, ...output] : [...output, ...errors];
  for (const item of [...candidates, response?.text, payload?.message]) {
    const text = nonEmptyString(item) ?? nonEmptyString(item?.message);
    if (text) return text;
  }
  return "";
}

export function redactTailWindow(raw, tailChars = 500, alignWhitespace = true) {
  if (!raw) return "";
  const clean = String(raw).replace(ANSI_PATTERN, "");
  if (!clean) return "";
  let window = clean;
  if (window.length > MAX_REDACT_CHARS) {
    window = window.slice(-MAX_REDACT_CHARS);
    const nl = window.indexOf("\n");
    if (nl !== -1 && nl < window.length - tailChars) {
      window = window.slice(nl + 1);
    } else if (alignWhitespace) {
      const ws = window.search(/\s/);
      if (ws !== -1 && ws < window.length - tailChars) {
        window = window.slice(ws + 1);
      }
    }
  }
  const redacted = redactSecrets(window);
  return redacted.length > tailChars ? redacted.slice(-tailChars) : redacted;
}

export function truncateSummary(raw, maxChars = 240, options = {}) {
  if (!raw) return "";
  const fromEnd = options.fromEnd !== false;
  const clean = String(raw).replace(ANSI_PATTERN, "");
  if (!clean) return "";
  let window = clean;
  if (window.length > MAX_REDACT_CHARS) {
    window = fromEnd ? window.slice(-MAX_REDACT_CHARS) : window.slice(0, MAX_REDACT_CHARS);
    if (fromEnd) {
      const nl = window.indexOf("\n");
      if (nl !== -1 && nl < window.length - maxChars) {
        window = window.slice(nl + 1);
      }
    }
  }
  const redacted = redactSecrets(window).replace(/\s+/g, " ").trim();
  if (redacted.length <= maxChars) return redacted;
  return fromEnd ? redacted.slice(-maxChars) : redacted.slice(0, maxChars);
}

export const redactSummary = truncateSummary;

export function extractEnvContext(env = process.env, options = {}) {
  const paneId = nonEmptyString(env?.HERDR_PANE_ID);
  const parent = nonEmptyString(env?.HERDR_JEV_PARENT);
  const parentRunId = nonEmptyString(env?.HERDR_JEV_PARENT_RUN_ID)
    ?? nonEmptyString(env?.HERDR_JEV_RUN_ID);
  const pid = options.useSelfPid
    ? process.pid
    : (Number.isInteger(process.ppid) && process.ppid > 1 ? process.ppid : process.pid);
  return {
    ...(paneId ? { paneId } : {}),
    ...(parent ? { parent } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}),
  };
}

export function extractShellCommand(toolName, toolInput, allowedTools, commandKeys = ["command", "cmd", "CommandLine"]) {
  const lower = String(toolName || "").toLowerCase();
  if (!allowedTools.includes(lower)) return null;
  if (!toolInput || typeof toolInput !== "object") return null;
  let raw;
  for (const key of commandKeys) {
    if (toolInput[key] !== undefined && toolInput[key] !== null) {
      raw = toolInput[key];
      break;
    }
  }
  if (Array.isArray(raw)) {
    const joined = raw.map((part) => String(part ?? "")).join(" ").trim();
    return joined || null;
  }
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

const DEFAULT_PATH_KEYS = [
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
const DEFAULT_VALUE_KEYS = ["pattern", "Pattern", "query", "Query", "url", "Url", "target", "glob"];

export function extractToolSummary(toolName, toolInput, rawCommand, cwd, options = {}) {
  const fromEnd = options.fromEnd !== false;
  const allowPatch = options.allowPatch !== false;
  const pathKeys = options.pathKeys ?? DEFAULT_PATH_KEYS;
  const valueKeys = options.valueKeys ?? DEFAULT_VALUE_KEYS;

  if (rawCommand) {
    return truncateSummary(rawCommand, 160, { fromEnd }) || null;
  }
  const lower = String(toolName || "").toLowerCase();
  if (typeof toolInput === "string") {
    if (allowPatch && lower.includes("patch")) {
      const targets = parseApplyPatchTargets(toolInput, cwd);
      return targets ? truncateSummary(targets, 160, { fromEnd }) : null;
    }
    return null;
  }
  if (!toolInput || typeof toolInput !== "object") return null;
  if (allowPatch && lower.includes("patch")) {
    const patchText = toolInput.patch ?? toolInput.input ?? toolInput.command ?? "";
    const targets = parseApplyPatchTargets(typeof patchText === "string" ? patchText : "", cwd);
    if (targets) return truncateSummary(targets, 160, { fromEnd });
  }
  for (const key of pathKeys) {
    const compact = compactPathForSummary(toolInput[key], cwd);
    if (compact) return truncateSummary(compact, 160, { fromEnd }) || null;
  }
  for (const key of valueKeys) {
    const val = nonEmptyString(toolInput[key]);
    if (val) return truncateSummary(val, 160, { fromEnd }) || null;
  }
  return null;
}

export function buildReceiptEvent({
  t,
  cli,
  sessionId,
  subSessionId,
  kind,
  failed,
  tool,
  exitCode,
  command,
  summary,
  cwd,
}) {
  const code = exitCode || (failed ? 1 : 0);
  const ok = code === 0;
  return {
    t,
    type: "receipt",
    cli,
    sessionId,
    ...(subSessionId ? { subSessionId } : {}),
    kind,
    ok,
    status: ok ? "pass" : "fail",
    tool: tool || "unknown",
    exitCode: code,
    command,
    summary: summary || `${kind} ${ok ? "passed" : "failed"}`,
    ...(cwd ? { cwd } : {}),
  };
}

export function isSafeRegularOrMissing(targetPath) {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return true;
    return false;
  }
  return !stat.isSymbolicLink() && stat.isFile();
}

export function isSafeRegularFile(targetPath) {
  try {
    const stat = lstatSync(targetPath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

export function isSafeDirectoryOrMissing(targetPath) {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return true;
    return false;
  }
  return !stat.isSymbolicLink() && stat.isDirectory();
}

export function readBoundedTail(filePath, maxBytes = DEFAULT_TAIL_READ_BYTES) {
  const cleanPath = nonEmptyString(filePath);
  if (!cleanPath || !isAbsolute(cleanPath) || !isSafeRegularFile(cleanPath)) return null;
  let fd = null;
  try {
    fd = openSync(cleanPath, "r");
    const size = fstatSync(fd).size;
    if (!Number.isFinite(size) || size <= 0) return null;
    const startOffset = Math.max(0, size - maxBytes);
    const length = size - startOffset;
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(fd, buffer, 0, length, startOffset);
    if (bytesRead <= 0) return null;
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (startOffset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function readBoundedHeadAndTail(
  filePath,
  fileSize,
  headBytes = DEFAULT_HEAD_READ_BYTES,
  tailBytes = DEFAULT_TAIL_READ_BYTES,
) {
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    return { head: "", tail: "", endsWithNewline: true };
  }
  let fd = null;
  try {
    fd = openSync(filePath, "r");
    if (fileSize <= headBytes + tailBytes) {
      const buf = Buffer.alloc(fileSize);
      const read = readSync(fd, buf, 0, fileSize, 0);
      const slice = buf.subarray(0, read);
      const text = slice.toString("utf8");
      return {
        head: text,
        tail: text,
        endsWithNewline: read === 0 || slice[read - 1] === 0x0a,
      };
    }

    const headBuf = Buffer.alloc(headBytes);
    const headRead = readSync(fd, headBuf, 0, headBytes, 0);
    let head = headBuf.subarray(0, headRead).toString("utf8");
    const lastHeadNl = head.lastIndexOf("\n");
    if (lastHeadNl >= 0) head = head.slice(0, lastHeadNl + 1);

    const tailOffset = fileSize - tailBytes;
    const tailBuf = Buffer.alloc(tailBytes);
    const tailRead = readSync(fd, tailBuf, 0, tailBytes, tailOffset);
    const tailSlice = tailBuf.subarray(0, tailRead);
    const endsWithNewline = tailRead === 0 || tailSlice[tailRead - 1] === 0x0a;
    const firstTailNl = tailSlice.indexOf(0x0a);
    const tail = firstTailNl >= 0 ? tailSlice.subarray(firstTailNl + 1).toString("utf8") : "";

    return { head, tail, endsWithNewline };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function fileEndsWithNewline(filePath, fileSize) {
  if (!Number.isFinite(fileSize) || fileSize <= 0) return true;
  let fd = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(1);
    const read = readSync(fd, buf, 0, 1, fileSize - 1);
    return read === 0 || buf[0] === 0x0a;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function findLastModel(existing) {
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

export function applyStartAndModel(outgoing, { cli, sessionId, model, cwd, head, tail, env, targetTypes }) {
  const hasStart = head.includes('"type":"start"')
    || tail.includes('"type":"start"')
    || outgoing.some((ev) => ev.type === "start");
  if (!hasStart) {
    const firstTs = typeof outgoing[0]?.t === "number" ? outgoing[0].t : Date.now();
    outgoing.unshift({
      t: firstTs,
      type: "start",
      cli,
      sessionId,
      ...(model ? { model } : {}),
      ...(cwd ? { cwd } : {}),
      ...extractEnvContext(env),
    });
  } else if (model) {
    const lastModel = findLastModel(tail) ?? findLastModel(head);
    const alreadyHasModel = outgoing.some((ev) => ev.model === model);
    if (model !== lastModel && !alreadyHasModel) {
      const target = outgoing.find((ev) => targetTypes.includes(ev.type)) ?? outgoing[0];
      if (target) target.model = model;
    }
  }
}

function extractFirstStartLine(buf) {
  const firstNl = buf.indexOf(0x0a);
  const firstEnd = firstNl === -1 ? buf.length : firstNl;
  if (firstEnd > 0 && firstEnd <= 16384) {
    const firstLine = buf.subarray(0, firstEnd).toString("utf8").trim();
    if (firstLine.includes('"start"')) {
      try {
        const parsed = JSON.parse(firstLine);
        if (parsed && typeof parsed === "object" && parsed.type === "start") {
          return { line: `${firstLine}\n`, startOffset: 0, endOffset: firstEnd };
        }
      } catch {}
    }
  }

  let searchFrom = 0;
  while (searchFrom < buf.length) {
    const hit = buf.indexOf('"type":"start"', searchFrom);
    if (hit === -1) return null;
    const lineStart = buf.lastIndexOf(0x0a, hit) + 1;
    const nextNl = buf.indexOf(0x0a, hit);
    const lineEnd = nextNl === -1 ? buf.length : nextNl;
    if (lineEnd - lineStart <= 16384) {
      const line = buf.subarray(lineStart, lineEnd).toString("utf8").trim();
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && parsed.type === "start") {
          return { line: `${line}\n`, startOffset: lineStart, endOffset: lineEnd };
        }
      } catch {}
    }
    searchFrom = lineEnd + 1;
  }
  return null;
}

export function rotateLogBuffer(rawBuf, keepLogBytes = KEEP_LOG_BYTES) {
  const headStart = extractFirstStartLine(rawBuf);
  const headBytes = headStart ? Buffer.byteLength(headStart.line, "utf8") : 0;
  const tailBudget = Math.max(0, keepLogBytes - headBytes);
  const sliceStart = Math.max(0, rawBuf.length - tailBudget);

  let tailBuf = rawBuf.subarray(sliceStart);
  let drop = 0;
  if (sliceStart > 0) {
    const firstNl = tailBuf.indexOf(0x0a);
    drop = firstNl >= 0 ? firstNl + 1 : tailBuf.length;
    tailBuf = tailBuf.subarray(drop);
  }
  const effectiveTailStart = sliceStart + drop;

  if (!headStart) {
    const tailText = tailBuf.toString("utf8");
    return tailText && !tailText.endsWith("\n") ? `${tailText}\n` : tailText;
  }

  if (headStart.startOffset < effectiveTailStart) {
    const tailText = tailBuf.toString("utf8");
    const normTail = tailText && !tailText.endsWith("\n") ? `${tailText}\n` : tailText;
    return headStart.line + normTail;
  }

  const relStart = headStart.startOffset - effectiveTailStart;
  const relEnd = Math.min(tailBuf.length, headStart.endOffset - effectiveTailStart + 1);
  const withoutStart = Buffer.concat([tailBuf.subarray(0, relStart), tailBuf.subarray(relEnd)]).toString("utf8");
  const normRest = withoutStart && !withoutStart.endsWith("\n") ? `${withoutStart}\n` : withoutStart;
  return headStart.line + normRest;
}

export function resolveRunEventsPaths(runId, options = {}) {
  const env = options.env ?? process.env;
  const stateRoot = resolveStateRoot(env, options);
  const runsRoot = join(stateRoot, "runs");
  const runDir = join(runsRoot, runId);
  const filePath = join(runDir, "events.jsonl");
  return { stateRoot, runsRoot, runDir, filePath, lockPath: join(runDir, "events.lock") };
}

export function appendLockedEvents(runId, eventsOrBuilder, options = {}) {
  const env = options.env ?? process.env;
  if (isAdapterDisabled(env)) {
    return null;
  }
  const maxLogBytes = options.maxLogBytes ?? MAX_LOG_BYTES;
  const keepLogBytes = options.keepLogBytes ?? KEEP_LOG_BYTES;
  const needContext = Boolean(options.needContext);
  const { runsRoot, runDir, filePath, lockPath } = resolveRunEventsPaths(runId, { ...options, env });

  if (!isSafeDirectoryOrMissing(runsRoot) || !isSafeDirectoryOrMissing(runDir)) {
    return null;
  }
  if (!isSafeRegularOrMissing(filePath) || !isSafeRegularOrMissing(lockPath)) {
    return null;
  }

  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);

  const releaseLock = acquireFileLock(lockPath);
  try {
    let existed = false;
    let fileSize = 0;
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      existed = true;
      fileSize = st.size;
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }

    if (existed && fileSize > maxLogBytes) {
      const rawBuf = readFileSync(filePath);
      const rotated = rotateLogBuffer(rawBuf, keepLogBytes);
      const events = typeof eventsOrBuilder === "function"
        ? eventsOrBuilder({
          head: rotated.slice(0, DEFAULT_HEAD_READ_BYTES),
          tail: rotated.length > DEFAULT_TAIL_READ_BYTES ? rotated.slice(-DEFAULT_TAIL_READ_BYTES) : rotated,
          existed: true,
          rotated: true,
        })
        : eventsOrBuilder;
      if (!Array.isArray(events) || events.length === 0) return null;

      const addition = `${events.map((ev) => JSON.stringify(ev)).join("\n")}\n`;
      const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        writeFileSync(tmpPath, rotated + addition, { mode: 0o600 });
        chmodSync(tmpPath, 0o600);
        if (!releaseLock.renew()) throw new Error("events lock was reclaimed");
        renameSync(tmpPath, filePath);
      } catch (err) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {}
        throw err;
      }
      return filePath;
    }

    // Fast append-only path when file <= maxLogBytes.
    let head = "";
    let tail = "";
    let endsWithNewline = true;
    if (needContext && existed && fileSize > 0) {
      ({ head, tail, endsWithNewline } = readBoundedHeadAndTail(filePath, fileSize));
    } else if (!needContext && existed && fileSize > 0) {
      endsWithNewline = fileEndsWithNewline(filePath, fileSize);
    }

    const events = typeof eventsOrBuilder === "function"
      ? eventsOrBuilder({ head, tail, existed, rotated: false })
      : eventsOrBuilder;
    if (!Array.isArray(events) || events.length === 0) return null;

    const prefix = existed && fileSize > 0 && !endsWithNewline ? "\n" : "";
    const addition = `${prefix}${events.map((ev) => JSON.stringify(ev)).join("\n")}\n`;
    if (!releaseLock.renew()) throw new Error("events lock was reclaimed");
    appendFileSync(filePath, addition, { mode: 0o600 });
    if (!existed) {
      try {
        chmodSync(filePath, 0o600);
      } catch {}
    }
    return filePath;
  } finally {
    releaseLock();
  }
}

export function appendLockedEvent(runId, event, options = {}) {
  return appendLockedEvents(runId, [event], options);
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

export function isEntrypoint(metaUrl, importMetaMain) {
  try {
    if (typeof importMetaMain === "boolean") return importMetaMain;
    if (!process.argv[1]) return false;
    return resolve(process.argv[1]) === resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
