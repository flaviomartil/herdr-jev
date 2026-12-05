import type { EvidenceEntry, EvidenceKind, VerifierTaint } from '../types'
import { computeVerifierTaints } from './claims'

export type { VerifierTaint }

export const EVIDENCE_KINDS: readonly EvidenceKind[] = ['test', 'lint', 'build', 'ci']

const TAINT_ORDER: readonly VerifierTaint[] = [
  'narrowed-verifier',
  'edited-tests',
  'edited-verifier-config',
]

const TAINT_LABELS: Record<VerifierTaint, string> = {
  'narrowed-verifier': '⚠ narrowed',
  'edited-tests': '⚠ edited-tests',
  'edited-verifier-config': '⚠ edited-config',
}

export function formatReceiptTaints(taints?: readonly VerifierTaint[]): string {
  if (taints === undefined || taints.length === 0) return ''
  const seen = new Set<VerifierTaint>(taints)
  const parts: string[] = []
  for (const taint of TAINT_ORDER) {
    if (seen.has(taint)) parts.push(TAINT_LABELS[taint])
  }
  return parts.join(' · ')
}

const MAX_OUTPUT_CHARS = 1000

const ANSI_PATTERN = new RegExp(
  [
    '\\x1b\\][^\\x07\\x1b\\n]*(?:\\x07|\\x1b\\\\)?',
    '\\x1b[PX^_][^\\x1b\\n]*(?:\\x1b\\\\)?',
    '\\x1b\\[[0-?]*[ -/]*[@-~]',
    '\\x1b[ -/]*[0-~]',
    '\\x1b',
    '[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]',
  ].join('|'),
  'g',
)

const PEM_PRIVATE_HEADER_RE = /-----BEGIN\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----/g
const PEM_WINDOW = 16_384
const PEM_TRUNCATED_BODY_RE =
  /^(?:(?:[ \t\r\n]|\\[rn])+(?:(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^\r\n"]*|(?=[A-Za-z0-9+/=]*(?:[+/=0-9]|[A-Z][a-z]|[a-z][A-Z]))[A-Za-z0-9+/=]{8,}))+(?:(?:[ \t\r\n]|\\[rn])+[A-Za-z0-9+/=]{1,64}(?=$|["']))?|^(?:[ \t\r\n]|\\[rn])+[A-Za-z0-9+/=]{1,64}(?=$|["'])/

const URL_USER_PASS_RE = /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/)([^:@/\s]*):([^@/\s]+)@/g
const URL_TOKEN_RE = /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/)([^:@/\s]+)@/g
const AUTH_HEADER_RE = /\b(Authorization:\s*)(?!\[REDACTED\])(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;)}\]]+/gi
const AUTH_SCHEME_RE = /\b(Bearer|Basic|Token)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi
const KNOWN_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.ey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/g
const QUOTED_OR_SCALAR =
  `(?:"(?:\\\\[\\s\\S]|[^"\\\\])*"|'(?:\\\\[\\s\\S]|[^'\\\\])*'|"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+|'(?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])+|[^\\s"',;)}\\]\\r\\n]+)`
const KV_SECRET_RE = new RegExp(
  `((?:"|')?(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|session[_-]?token|bot[_-]?token|token|password|passwd|pwd|secret|credential|aws_secret_access_key|database_url|db_password)(?:"|')?\\s*(?:=|:)\\s*)(?!["']?\\[REDACTED\\]["']?)${QUOTED_OR_SCALAR}`,
  'gi',
)
const CLI_FLAG_SECRET_RE = new RegExp(
  `(--(?:token|api-key|apikey|password|passwd|secret|auth-token|access-token|client-secret)(?:=|\\s+))(?!["']?\\[REDACTED\\]["']?)${QUOTED_OR_SCALAR}`,
  'gi',
)

function redactPem(text: string): string {
  if (!text.includes('PRIVATE KEY')) return text
  let out = ''
  let last = 0
  PEM_PRIVATE_HEADER_RE.lastIndex = 0
  let header: RegExpExecArray | null
  while ((header = PEM_PRIVATE_HEADER_RE.exec(text)) !== null) {
    const start = header.index
    if (start < last) continue
    const bodyStart = start + header[0].length
    const label = header[0].replace(/^-----BEGIN\s+/, '').replace(/-----$/, '')
    const endMark = `-----END ${label}-----`
    const window = text.slice(bodyStart, bodyStart + PEM_WINDOW)
    const endAt = window.indexOf(endMark)
    let stop = bodyStart
    if (endAt >= 0) {
      stop = bodyStart + endAt + endMark.length
    } else {
      const truncated = PEM_TRUNCATED_BODY_RE.exec(window)
      if (truncated) stop = bodyStart + truncated[0].length
    }
    out += `${text.slice(last, start)}[REDACTED]`
    last = stop
    PEM_PRIVATE_HEADER_RE.lastIndex = stop
  }
  return out + text.slice(last)
}

export function redactSecrets(text: string): string {
  if (text === '') return ''
  let out = redactPem(text.replace(ANSI_PATTERN, ''))
  if (out.includes('://')) {
    out = out.replace(URL_USER_PASS_RE, '$1***:***@').replace(URL_TOKEN_RE, '$1***@')
  }
  return out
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
  const taints = computeVerifierTaints(entry.command, entry.taints)
  const { taints: _prevTaints, ...rest } = entry
  const sanitized: EvidenceEntry = {
    ...rest,
    command: redactSecrets(entry.command),
    ...(entry.output === undefined ? {} : { output: redactSecrets(entry.output).slice(0, MAX_OUTPUT_CHARS) }),
    ...(taints.length > 0 ? { taints } : {}),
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
  const taintBadge = formatReceiptTaints(entry.taints)
  return `[${kinds}] ${mark} ${cmd}${suffix}${taintBadge !== '' ? ` · ${taintBadge}` : ''}`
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
  const line = flatClip(firstNonEmptyLine(redactSecrets(firstLine)), 60)
  if (line !== '') parts.push(line)
  return parts.length === 0 ? head : `${head} · ${parts.join(' · ')}`
}
