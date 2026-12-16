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

const MAX_REDACT_INPUT = 8192;
const TRUNCATION_MARK = " [TRUNCATED]";
const WHOLE_INPUT_REDACTED = "[REDACTED]";

const CHROME_LINE_PATTERNS: readonly RegExp[] = [
  /^[\s─━│┃╭╮╯╰┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬▀▄█░▒▓▪▫•·◦∙◐◑◒◓✳✶✻*_=~+\-./\\]+$/,
  /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◑◒◓]\s*/,
  /\?\s*for\s+shortcuts/i,
  /\b\d+\s+warnings?\b/i,
  /f2\s+to\s+view/i,
  /esc\s+to\s+interrupt/i,
  /^[›>»$❯]\s*Ask\b.*to do anything/i,
  /ask\s+\w+\s+to\s+do\s+anything/i,
  /^[›>»$❯\s]*$/,
  /\b(?:gpt|claude|gemini|sonnet|opus|haiku|codex|fable|luna|astra|sol)\b.*·/i,
  /·.*·.*·/,
  /·\s*~?\//,
  /^pane title:\s*/i,
  /^\s*│\s*spinner\s*│\s*$/i,
  /\bto (?:confirm|cancel|exit|quit|interrupt|toggle|select|submit|expand|collapse)\b/i,
  /\b(?:esc|enter|ctrl|cmd|opt|alt|shift|tab)\b[^.]{0,24}\bto\b/i,
  /\bctrl\+[a-z]\b/i,
  /\btype to (?:steer|reply)\b/i,
  /tokens?\s*(?:used|left)/i,
  /^\s*[└─│├┌┐┘┴┬┼═]?\s*Tip:\s*/i,
  /\bTip:\s*Use\s+/i,
  /^[⏵▶]\s*bypass permissions/i,
  /\bbypass permissions\b/i,
  /\b\d+\s*shells\s*-\s*←\s*\d+\s*agents/i,
  /^\s*[\u2800-\u28FF]+\s*Running command/i,
  /\bRunning command\.\.\./i,
  /^\s*⏱/i,
  /\b\d+d\s*[↑↓]?\d+%/i,
  /\bUpdate installed\b/i,
  /\bRestart to update\b/i,
  /^\s*Worked for\s+\d+/i,
  /^[\s\u2800-\u28FF]+$/,
  /[\u2800-\u28FF]/,
  /[⏱⏵▶⚡⚙↑↓▲▼←→]/,
  /\bexpand\)/i,
  /\(ctrl\+o to expand\)/i,
  /ctrl\+o to expand/i,
  /^\s*Sem atividade:\s*/i,
  /^Sem atividade\b/i,
  /^Resumo do dia\b/i,
];

export function isChromeLine(line: string): boolean {
  return CHROME_LINE_PATTERNS.some((pattern) => pattern.test(line));
}

const SPINNER_PREFIX = /^[✳✶✻✢✽✺✹✸✷·∙•◦*⠀-⣿◐◑◒◓⏺●]+\s+(?=\S)/;
const ELAPSED_DURATION = /\b\d+(?:\.\d+)?\s?(?:ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/gi;
const ELAPSED_CLOCK = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;

export function stableTextForHash(text: string): string {
  if (!text) return "";
  return text
    .replace(ANSI_PATTERN, "")
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line && !isChromeLine(line))
    .map((line) => line.replace(SPINNER_PREFIX, "").replace(ELAPSED_CLOCK, "<t>").replace(ELAPSED_DURATION, "<t>"))
    .join("\n");
}

function unboxLine(line: string): string {
  return line.trim().replace(/^[│┃|]\s*/, "").replace(/\s*[│┃|]$/, "").trim();
}

const JOIN_SEPARATORS = ["", " "] as const;

const WRAP_CONTEXT_LINES = 6;
const WRAP_CONTEXT_CHARS = 4096;

const LIKELY_CHUNK = /^\S*[^A-Za-z\s]/;

function precedingLines(lines: string[], from: number): string[] {
  const found: string[] = [];
  let size = 0;
  for (let i = from - 1; i >= 0 && found.length < WRAP_CONTEXT_LINES; i--) {
    const candidate = unboxLine(lines[i]);
    if (!candidate) continue;
    size += candidate.length;
    if (size > WRAP_CONTEXT_CHARS) break;
    found.push(candidate);
  }
  return found;
}

function followingLine(lines: string[], from: number): string {
  for (let i = from + 1; i < lines.length; i++) {
    const candidate = unboxLine(lines[i]);
    if (candidate) return candidate;
  }
  return "";
}

type PrevVerdict = { drop: true } | { current: string };

type Redactor = (text: string) => string;

function memoizedRedactor(): Redactor {
  const cache = new Map<string, string>();
  return (text) => {
    let value = cache.get(text);
    if (value === undefined) {
      value = redactSecrets(text);
      cache.set(text, value);
    }
    return value;
  };
}

function checkPrevJoin(prevLine: string, current: string, sep: string, redact: Redactor): PrevVerdict {
  const redactedPrev = redact(prevLine);
  const redactedCurrent = redact(current);
  const redactedJoin = redact(prevLine + sep + current);
  if (redactedJoin === redactedPrev + sep + redactedCurrent) return { current };
  if (redactedPrev === prevLine) return { drop: true };
  if (!redactedJoin.startsWith(redactedPrev)) return { drop: true };
  const remainder = redactedJoin.slice(redactedPrev.length).trim();
  return remainder ? { current: remainder } : { drop: true };
}

function leaksIntoNext(current: string, following: string, sep: string, redact: Redactor): boolean {
  const redacted = redact(current);
  const joined = redact(current + sep + following);
  if (joined === redacted + sep + redact(following)) return false;
  if (redacted === current) return true;
  if (!joined.startsWith(redacted)) return true;
  return joined.slice(redacted.length).trimStart().startsWith("[REDACTED]");
}

function wrapRun(lines: string[], index: number, redact: Redactor): { run: string[]; at: number } | null {
  const plain = (chunk: string) => !/\s/.test(chunk) && redact(chunk) === chunk && !SENSITIVE_LINE.test(chunk);
  const current = unboxLine(lines[index]);
  if (!current || !plain(current)) return null;
  const before: string[] = [];
  let size = current.length;
  for (let i = index - 1; i >= 0 && before.length < WRAP_CONTEXT_LINES; i--) {
    const candidate = unboxLine(lines[i]);
    if (!candidate) continue;
    if (!plain(candidate)) break;
    size += candidate.length;
    if (size > WRAP_CONTEXT_CHARS) break;
    before.unshift(candidate);
  }
  const after: string[] = [];
  for (let i = index + 1; i < lines.length && after.length < WRAP_CONTEXT_LINES; i++) {
    const candidate = unboxLine(lines[i]);
    if (!candidate) continue;
    if (!plain(candidate)) break;
    size += candidate.length;
    if (size > WRAP_CONTEXT_CHARS) break;
    after.push(candidate);
  }
  return { run: [...before, current, ...after], at: before.length };
}

function leaksAcrossRun(lines: string[], index: number, redact: Redactor): boolean {
  const found = wrapRun(lines, index, redact);
  if (!found || found.run.length < 3) return false;
  const { run, at } = found;
  for (let from = 0; from <= at; from++) {
    for (let to = Math.max(at, from + 2); to < run.length; to++) {
      const parts = run.slice(from, to + 1);
      const joined = parts.join("");
      if (redact(joined) !== parts.map(redact).join("")) return true;
    }
  }
  return false;
}

export function lastMeaningfulLine(text: string): string {
  if (!text) return "";
  const cleaned = text.replace(ANSI_PATTERN, "");
  const lines = cleaned.split(/\r\n|\r|\n/);

  const redact = memoizedRedactor();
  let lastActionLine: string | null = null;
  let lastFallbackLine: string | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    let line = lines[i].trim();
    if (!line) continue;
    if (CHROME_LINE_PATTERNS.some((pattern) => pattern.test(line))) continue;
    if (!isSafeToShow(unboxLine(line))) continue;

    const before = precedingLines(lines, i);
    const nextLine = followingLine(lines, i);
    let current = unboxLine(line);
    let dropped = false;
    for (const sep of JOIN_SEPARATORS) {
      for (let k = 1; k <= before.length && !dropped; k++) {
        if (k > 1 && (/\s/.test(before[k - 2]) || !LIKELY_CHUNK.test(current))) break;
        const verdict = checkPrevJoin(before.slice(0, k).reverse().join(sep), current, sep, redact);
        if ("drop" in verdict) {
          dropped = true;
        } else if (verdict.current !== current) {
          current = verdict.current;
          line = verdict.current;
        }
      }
      if (dropped) break;
    }
    if (dropped) continue;
    if (leaksAcrossRun(lines, i, redact)) continue;
    if (nextLine && JOIN_SEPARATORS.some((sep) => leaksIntoNext(current, nextLine, sep, redact))) continue;

    const isAction = /^[•●]/.test(line);
    const stripped = line.replace(/^[•●·│┃|>»⏵]\s*/, "").replace(/\s*[│┃|]$/, "").trim();
    if (!stripped) continue;
    if (CHROME_LINE_PATTERNS.some((pattern) => pattern.test(stripped))) continue;
    if (!isSafeToShow(stripped)) continue;

    if (isAction && !lastActionLine) {
      lastActionLine = stripped;
      break;
    }
    if (!lastFallbackLine) {
      lastFallbackLine = stripped;
    }
  }

  const chosen = lastActionLine ?? lastFallbackLine ?? "";
  if (!isSafeToShow(chosen)) return "";
  return chosen.length > 100 ? chosen.slice(0, 100) : chosen;
}

const KEY_CHAR = "[a-zA-Z0-9_.-]";
const SECRET_WORD = "(?:pass(?:word|wd|wrd|phrase)|secret|token|(?:api|private)[_-]?key|bearer|credential)";
const SEPARATOR = "(?:===|==(?!=)|=>|:=|!==|!=(?!=)|=(?![=>])|:(?!=))";
const KEY_PART = `(?:(?=${KEY_CHAR}*?${SECRET_WORD})${KEY_CHAR}+|${KEY_CHAR}*?api[ ]key)`;
const KEY_PREFIX = `(?<!${KEY_CHAR})${KEY_PART}["']?\\]?\\s*${SEPARATOR}`;
const QUOTED_OR_OPEN = "(?<q>[\"'])(?:(?:\\\\.|(?!\\k<q>)[^\\\\])*(?<c>\\k<q>)|[^\\r\\n]*)";

const QUOTED_KEY_VALUE = new RegExp(`(?<p>${KEY_PREFIX}\\s*)${QUOTED_OR_OPEN}`, "gi");
const SPACED_KEY_VALUE = new RegExp(`(?<p>${KEY_PREFIX}[ \\t]+)(?=[^\\s"'])[^\\r\\n]+`, "gi");
const VALUE_CHAR = `[^\\s"';&,}]`;
const PLAIN_VALUE = `(?:(?:bearer|basic)\\s+)?${VALUE_CHAR}(?:${VALUE_CHAR}|[}"']+(?=${VALUE_CHAR}))*(?:[;&,](?=(?<seg>[^\\s"';&,}=:]+))\\k<seg>(?![=:]))*`;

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
const SENSITIVE_LINE = new RegExp(
  `(?:pass(?:word|wd|wrd|phrase)|secret|token|api[ _-]?key|authorization|credential|bearer)${KEY_CHAR}*["']?\\]?\\s*${SEPARATOR}|\\bbearer\\s+\\S|-----BEGIN\\s+(?:[A-Z0-9-]+\\s+)*PRIVATE KEY`,
  "i",
);

function isSafeToShow(text: string): boolean {
  return redactSecrets(text) === text && !SENSITIVE_LINE.test(text) && !text.includes("[REDACTED]");
}

function looksLikeBasicCredential(token: string): boolean {
  return /[0-9+=]/.test(token) || /[A-Z]/.test(token.slice(1));
}

function looksLikeHostAndPort(user: string, rest: string): boolean {
  return /^\d{1,5}\//.test(rest) && (user === "localhost" || user.includes("."));
}

function boundRedactionInput(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_REDACT_INPUT) return { text, truncated: false };
  const limit = MAX_REDACT_INPUT - TRUNCATION_MARK.length;
  let end = limit;
  if (!/\s/.test(text[end]) && !/\s/.test(text[end - 1])) {
    while (end > 0 && !/\s/.test(text[end - 1])) end--;
  }
  return { text: text.slice(0, end), truncated: true };
}

export function redactSecrets(text: string): string {
  if (!text) return "";
  const stripped = text.replace(ANSI_PATTERN, "");
  const bounded = boundRedactionInput(stripped);
  if (bounded.truncated && bounded.text === "") return WHOLE_INPUT_REDACTED;
  let result = bounded.text;
  result = result.replace(QUOTED_KEY_VALUE, "$<p>$<q>[REDACTED]$<c>");
  result = result.replace(SPACED_KEY_VALUE, "$<p>[REDACTED]");
  result = result.replace(PLAIN_KEY_VALUE, "$<p>[REDACTED]");
  result = result.replace(QUOTED_FLAG_VALUE, "$<p>$<q>[REDACTED]$<c>");
  result = result.replace(PLAIN_FLAG_VALUE, "$<p>[REDACTED]");
  if (result.includes("-----BEGIN")) {
    result = result.replace(PEM_PRIVATE_KEY, "[REDACTED]");
  }
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/g, "Bearer [REDACTED]");
  result = result.replace(/\b(bearer)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "$1 [REDACTED]");
  result = result.replace(/(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)[A-Za-z0-9+/_-]+={0,2}/gi, "$1[REDACTED]");
  result = result.replace(/\bBasic\s+([A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/g, (match, token: string) =>
    looksLikeBasicCredential(token) ? "Basic [REDACTED]" : match,
  );
  result = result.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
  result = result.replace(
    /\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9_-]+|glpat-[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,})\b/g,
    "[REDACTED]",
  );
  result = result.replace(/\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, "[REDACTED]");
  if (result.includes("://")) {
    result = result.replace(
      /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/)([^\s:@/]*):([^\s]{1,2048})@/g,
      (match, scheme: string, user: string, rest: string) =>
        looksLikeHostAndPort(user, rest) ? match : `${scheme}${user}:[REDACTED]@`,
    );
  }
  if (result.includes("@")) {
    result = result.replace(
      /(?<![a-zA-Z0-9_.~%-])([a-zA-Z0-9_.~%-]+):([^\s/]{1,512})@/g,
      "$1:[REDACTED]@",
    );
  }
  result = result.replace(/\b(?=[0-9a-fA-F]{0,128}[0-9])[0-9a-fA-F]{32,}\b/g, "[REDACTED]");
  result = result.replace(
    /\b(?=[A-Za-z0-9_+=~-]{0,128}[0-9])(?=[A-Za-z0-9_+=~-]{0,128}[a-zA-Z])[A-Za-z0-9_+=~-]{32,}={0,2}(?![A-Za-z0-9_+=~-])/g,
    "[REDACTED]",
  );
  result = result.replace(
    /(?<![/A-Za-z0-9_.+-])(?=[A-Za-z0-9+/]{0,128}[0-9])(?=[A-Za-z0-9+/]{0,128}[a-zA-Z])[A-Za-z0-9+/]{32,}={0,2}(?![/A-Za-z0-9_.=-])/g,
    "[REDACTED]",
  );
  return bounded.truncated ? result + TRUNCATION_MARK : result;
}

const SGR_SEQUENCE = /\x1b\[([0-9;:]*)m/g;
const COMPOSER_PROMPT_LINE = /^\s*[›❯]/;
const VIM_DOUBLE_DASH_NORMAL = /--\s*NORMAL\s*--/i;
const VIM_BADGE_NORMAL = /(?:^\s*(?:[│┃|]\s*)?NORMAL(?:\s*[·•│┃|]|\s*$)|(?:^|[·•│┃|[\(])\s*NORMAL\s*(?:$|[·•│┃|\]\)]))/i;
const VIM_NON_PIPE_BADGE_NORMAL = /(?:^\s*NORMAL(?:\s*[·•]|\s*$)|(?:^|[·•[\(])\s*NORMAL\s*(?:$|[·•\]\)]))/i;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripDimAndAnsi(rawLine: string): string {
  let out = "";
  let dim = false;
  let gray = false;
  let lastIndex = 0;

  for (const match of rawLine.matchAll(SGR_SEQUENCE)) {
    const idx = match.index ?? 0;
    if (!dim && !gray && idx > lastIndex) {
      out += rawLine.slice(lastIndex, idx);
    }
    lastIndex = idx + match[0].length;

    const rawParams = match[1];
    if (!rawParams) {
      dim = false;
      gray = false;
      continue;
    }
    const tokens = rawParams.split(";");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(":")) {
        const lead = Number(token.split(":")[0]);
        if (lead === 38) gray = false;
        continue;
      }
      const code = token === "" ? 0 : Number(token);
      if (code === 0) {
        dim = false;
        gray = false;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        dim = false;
      } else if (code === 90) {
        gray = true;
      } else if (code === 39 || (code >= 30 && code <= 37) || (code >= 91 && code <= 97)) {
        gray = false;
      } else if (code === 38 || code === 48 || code === 58) {
        if (code === 38) gray = false;
        const mode = Number(tokens[i + 1]);
        if (mode === 5) i += 2;
        else if (mode === 2) i += 4;
      }
    }
  }

  if (!dim && !gray && lastIndex < rawLine.length) {
    out += rawLine.slice(lastIndex);
  }
  return out.replace(ANSI_PATTERN, "");
}

export function inputLineText(rawAnsi: string, marker: string | RegExp = COMPOSER_PROMPT_LINE): string {
  if (!rawAnsi) return "";
  const lines = rawAnsi.replace(/\r\n/g, "\n").replace(/\r/g, "").split("\n");
  const markerPattern =
    typeof marker === "string"
      ? new RegExp(`^\\s*${escapeRegExp(marker)}`)
      : new RegExp(marker.source, marker.flags.replace(/g/g, ""));

  let targetIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const plain = lines[i]!.replace(ANSI_PATTERN, "");
    if (markerPattern.test(plain)) {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex < 0) return "";

  const normalText = stripDimAndAnsi(lines[targetIndex]!);
  return normalText.replace(markerPattern, "").trim();
}

export function isVimNormalMode(rawAnsi: string): boolean {
  if (!rawAnsi) return false;
  const lines = rawAnsi.replace(ANSI_PATTERN, "").replace(/\r\n/g, "\n").replace(/\r/g, "").split("\n");
  let promptIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (COMPOSER_PROMPT_LINE.test(lines[i]!)) {
      promptIndex = i;
      break;
    }
  }
  if (promptIndex >= 0) {
    const footerLines = lines.slice(promptIndex + 1).filter((line) => line.trim() !== "");
    return footerLines.some((line) => VIM_DOUBLE_DASH_NORMAL.test(line) || VIM_BADGE_NORMAL.test(line));
  }

  const tailLines = lines.filter((line) => line.trim() !== "").slice(-5);
  return tailLines.some((line) => VIM_DOUBLE_DASH_NORMAL.test(line) || VIM_NON_PIPE_BADGE_NORMAL.test(line));
}
