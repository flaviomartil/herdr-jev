import type { EvidenceEntry, EvidenceKind } from '../types'

export const EVIDENCE_KINDS: readonly EvidenceKind[] = ['test', 'lint', 'build', 'ci']

const MAX_OUTPUT_CHARS = 1000

const URL_USER_PASS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/g
const URL_TOKEN_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+)@/g
const AUTH_HEADER_RE = /\b(Authorization:\s*)(?!\[REDACTED\])(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;)}\]]+/gi
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Token)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi
const KNOWN_TOKEN_RE =
  /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g
const KV_SECRET_RE =
  /((?:"|')?(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|session[_-]?token|bot[_-]?token|token|password|passwd|pwd|secret|credential|aws_secret_access_key|database_url|db_password)(?:"|')?\s*(?:=|:)\s*)(?!\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;)}\]]+)/gi
const CLI_FLAG_SECRET_RE =
  /(--(?:token|api-key|apikey|password|passwd|secret|auth-token|access-token|client-secret)(?:=|\s+))(?!\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)/gi

export function redactSecrets(text: string): string {
  if (text === '') return ''
  return text
    .replace(URL_USER_PASS_RE, '$1***:***@')
    .replace(URL_TOKEN_RE, '$1***@')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]')
    .replace(CLI_FLAG_SECRET_RE, '$1[REDACTED]')
    .replace(KNOWN_TOKEN_RE, '[REDACTED]')
}

function flatClip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return max <= 1 ? '…' : `${flat.slice(0, max - 1)}…`
}

function compactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

function shortModelName(model: string | null | undefined): string {
  if (model === null || model === undefined || model === '' || model === '?') return ''
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '')
}

function firstNonEmptyLine(text: string): string {
  for (const raw of text.split('\n')) {
    const clean = raw.replace(/\s+/g, ' ').trim()
    if (clean !== '') return clean
  }
  return ''
}

export function recordEvidence(
  list: readonly EvidenceEntry[],
  entry: EvidenceEntry,
  max = 60,
): EvidenceEntry[] {
  if (max <= 0) return []
  const sanitized: EvidenceEntry = {
    ...entry,
    command: redactSecrets(entry.command),
    ...(entry.output === undefined ? {} : { output: redactSecrets(entry.output).slice(0, MAX_OUTPUT_CHARS) }),
  }
  return [...list, sanitized].slice(-Math.floor(max))
}

export function latestByKind(list: readonly EvidenceEntry[]): Partial<Record<EvidenceKind, EvidenceEntry>> {
  const out: Partial<Record<EvidenceKind, EvidenceEntry>> = {}
  for (const entry of list) {
    const kinds = entry.checks && entry.checks.length > 0 ? entry.checks : [entry.kind]
    for (const kind of kinds) {
      if (EVIDENCE_KINDS.includes(kind)) out[kind] = entry
    }
  }
  return out
}

export function evidenceSummaryBadges(list: readonly EvidenceEntry[]): string | null {
  const latest = latestByKind(list)
  const parts: string[] = []
  for (const kind of EVIDENCE_KINDS) {
    const entry = latest[kind]
    if (entry !== undefined) parts.push(`${kind} ${entry.ok ? '✓' : '✗'}`)
  }
  return parts.length === 0 ? null : parts.join(' · ')
}

export function formatBashReceipt(entry: EvidenceEntry): string {
  const kinds = (entry.checks && entry.checks.length > 0 ? entry.checks : [entry.kind]).join('+')
  const mark = entry.ok ? '✓' : '✗'
  const cmd = flatClip(redactSecrets(entry.command), 80)
  const suffix = entry.isInterrupted
    ? ' (interrupted)'
    : !entry.ok && typeof entry.exitCode === 'number'
      ? ` (exit ${entry.exitCode})`
      : typeof entry.durationMs === 'number' && entry.durationMs >= 1000
        ? ` (${formatDuration(entry.durationMs)})`
        : ''
  return `[${kinds}] ${mark} ${cmd}${suffix}`
}

export function formatAgentStartReceipt(
  name: string,
  cli: string,
  model: string | null | undefined,
  task: string,
): string {
  const short = shortModelName(model)
  const target = short === '' ? cli : `${cli}/${short}`
  const summary = flatClip(redactSecrets(task), 70)
  return summary === '' ? `▶ ${name} (${target})` : `▶ ${name} (${target}) · ${summary}`
}

export function formatAgentFinishReceipt(
  name: string,
  ok: boolean,
  durationMs: number | null | undefined,
  toolCount: number | null | undefined,
  tokens: number | null | undefined,
  firstLine: string,
): string {
  const head = `${ok ? '✓' : '✗'} ${name}`
  const parts: string[] = []
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    parts.push(formatDuration(durationMs))
  }
  if (typeof toolCount === 'number' && Number.isFinite(toolCount) && toolCount > 0) {
    parts.push(`${Math.round(toolCount)} ${Math.round(toolCount) === 1 ? 'tool' : 'tools'}`)
  }
  if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
    parts.push(`${compactTokens(tokens)} tok`)
  }
  const line = flatClip(redactSecrets(firstNonEmptyLine(firstLine)), 60)
  if (line !== '') parts.push(line)
  return parts.length === 0 ? head : `${head} · ${parts.join(' · ')}`
}
