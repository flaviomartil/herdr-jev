type Pattern = readonly [name: string, pattern: RegExp, accept?: (match: string) => boolean];

const PATTERNS: ReadonlyArray<Pattern> = [
  ["authorization_header", /^[^\S\r\n]*(?:authorization|proxy-authorization)\s*:\s*[^\r\n]+$/gim],
  ["cookie_header", /^[^\S\r\n]*(?:cookie|set-cookie)\s*:\s*[^\r\n]+$/gim],
  ["private_key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|$)/g],
  ["secret_assignment", /^[^\S\r\n]*(?=[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY))[A-Z0-9_]+\s*[:=]\s*([^\r\n]+)$/gim],
  ["aws_access_key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["provider_token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g],
  ["openai_key", /\bsk-[A-Za-z0-9_-]{20,}\b/g, (match) => /\d/.test(match)],
  ["jwt", /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)([A-Za-z0-9_-]*?(?<![A-Za-z0-9_]))eyJ(?=[A-Za-z0-9_-]{8})[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ["credential_url", /[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@/gi],
  ["inline_secret", /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*[^"'\r\n]+/gi],
  ["query_secret", /([?&](?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key)=)[^&#\s"']+/gi],
  ["bearer_token", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g],
  ["gitlab_token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["npm_token", /\bnpm_[A-Za-z0-9]{36}\b/g],
];

const POSIX_PATH = /(?<=^|[\s"'`,;(])\/(?:home|Users|root|opt|srv|var|tmp|etc|workspace|mnt\/[A-Za-z])\/[^\s"'<>]+/g;
const WINDOWS_PATH = /\b[A-Za-z]:\\(?:[^\\\r\n"'<>]+\\)*[^\\\r\n"'<>]*/g;
const PLACEHOLDER_VALUES = new Set(["required", "optional", "example", "changeme", "placeholder", "true", "false", "null", "undefined", "none", "todo", "xxx"]);

export const MASK_MARKER = /<(?:ABSOLUTE_PATH|REDACTED:[a-z_]+)>/;

function placeholder(raw: string): boolean {
  const value = raw.trim().replace(/^["']|["']$/g, "").trim();
  if (!value) return true;
  if ((value.startsWith("${") && value.endsWith("}")) || value.startsWith("$") || (value.startsWith("<") && value.endsWith(">")) || (value.startsWith("{") && value.endsWith("}"))) return true;
  return PLACEHOLDER_VALUES.has(value.toLowerCase());
}

export const REDACTION_PATTERN_NAMES: readonly string[] = PATTERNS.map(([name]) => name);

const HANDOFF_PATTERNS: ReadonlySet<string> = new Set(["private_key", "aws_access_key", "provider_token", "openai_key", "jwt", "credential_url", "bearer_token", "gitlab_token", "google_api_key", "npm_token"]);
const AUTHORIZATION_SCHEME = /\b(?:proxy-)?authorization\s*:\s*(?:basic|bearer)\s+([A-Za-z0-9._~+/=-]{8,})/gi;

const COOKIE_PAIR = /\b(?:set-)?cookie\s*:\s*[^\s=;]{1,64}=([A-Za-z0-9%._~+/=-]{20,})/gi;

function credentialShaped(value: string): boolean {
  return /\d/.test(value) || /[A-Z]/.test(value.slice(1)) || value.length >= 24;
}

export function containsHandoffCredential(text: string): boolean {
  for (const [name, pattern, accept] of PATTERNS) {
    if (!HANDOFF_PATTERNS.has(name)) continue;
    for (const match of text.matchAll(pattern)) {
      if (!accept || accept(match[0])) return true;
    }
  }
  for (const pattern of [AUTHORIZATION_SCHEME, COOKIE_PAIR]) {
    for (const match of text.matchAll(pattern)) {
      if (credentialShaped(match[1]!)) return true;
    }
  }
  return false;
}

export const HANDOFF_FIELD_PATTERN = /-----BEGIN .*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})|(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*\S+/i;

const WITHHELD = "[withheld: the text still looked like a credential]";

export function maskForHandoff(text: string, limit: number): string {
  const clip = (value: string): string => value.length > limit ? `${value.slice(0, limit)}\n[truncated]` : value;
  const sanitized = clip(clip(maskSecrets(text)).replace(new RegExp(HANDOFF_FIELD_PATTERN.source, "gi"), "<REDACTED:handoff_field>"));
  return HANDOFF_FIELD_PATTERN.test(sanitized) || containsHandoffCredential(sanitized) ? WITHHELD : sanitized;
}

export function maskSecrets(text: string): string {
  let masked = text;
  for (const [name, pattern, accept] of PATTERNS) {
    masked = masked.replace(pattern, (match: string, group: string | undefined) => {
      if (accept && !accept(match)) return match;
      if (name === "secret_assignment" && typeof group === "string" && placeholder(group)) return match;
      if ((name === "query_secret" || name === "jwt") && typeof group === "string") return `${group}<REDACTED:${name}>`;
      return `<REDACTED:${name}>`;
    });
  }
  return masked.replace(POSIX_PATH, "<ABSOLUTE_PATH>").replace(WINDOWS_PATH, "<ABSOLUTE_PATH>");
}
