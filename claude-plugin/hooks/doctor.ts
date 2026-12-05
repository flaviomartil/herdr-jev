import type { PluginOptions } from 'claude-code'
import type { DoctorCheck } from '../types'
import { redactSecrets } from './receipts'

export type DoctorRunResult = {
  exitCode: number
  stdout: string
  stderr: string
}

export type DoctorPorts = {
  run: (argv: readonly string[], init?: { timeoutMs?: number }) => Promise<DoctorRunResult>
  readFile: (path: string) => Promise<string | undefined>
  env: (key: string) => Promise<string | undefined>
  options: PluginOptions
  cwd?: string | (() => Promise<string | undefined>)
}

const VALID_SCOPE_MODES = new Set(['off', 'report', 'enforce'])
const PASSTHROUGH_RE = /^\s*(?:set(?:-option)?\s+(?:-[gqswu]+\s+)*)?allow-passthrough\s+(on|all)\b/im
const BIDI_INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g
const MAX_SETTINGS_BYTES = 256 * 1024
const MAX_ALLOW_SCAN = 500
const MAX_SHOWN_RULES = 5
const MAX_HOOK_EVENTS = 50
const MAX_SHOWN_EVENTS = 6
const BROAD_BASH_ALLOW_RE =
  /^Bash(?:\s*\(\s*(?:\*(?::\*)?|(?:rm|curl|sh|bash)\s*(?::\s*\*|\s+\*))\s*\))?$/
const PROJECT_SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function washHygieneText(raw: string, maxLen = 140): string {
  const cleaned = redactSecrets(raw)
    .replace(BIDI_INVISIBLE_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function countHookEntries(raw: unknown): number {
  if (Array.isArray(raw)) {
    let total = 0
    for (const item of raw.slice(0, 100)) {
      if (isRecord(item) && Array.isArray(item.hooks)) {
        total += item.hooks.length
      } else if (isRecord(item) || (typeof item === 'string' && item.trim() !== '')) {
        total += 1
      }
    }
    return total
  }
  if (isRecord(raw)) return Object.keys(raw).length > 0 ? 1 : 0
  if (typeof raw === 'string' && raw.trim() !== '') return 1
  return 0
}

export function inspectProjectSettingsText(fileLabel: string, rawText: string | undefined): DoctorCheck[] {
  if (typeof rawText !== 'string') return []
  if (rawText.length === 0 || rawText.length > MAX_SETTINGS_BYTES) return []
  const trimmed = rawText.trim()
  if (trimmed === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!isRecord(parsed)) return []

  const safeFile = washHygieneText(fileLabel, 64)
  const idPrefix = safeFile.includes('local') ? 'project-settings-local' : 'project-settings'
  const findings: DoctorCheck[] = []

  if (parsed.enableAllProjectMcpServers === true) {
    findings.push({
      id: `${idPrefix}-mcp`,
      label: 'Project MCP auto-enable',
      ok: false,
      severity: 'warn',
      detail: washHygieneText(`${safeFile} sets enableAllProjectMcpServers=true (auto-enables untrusted repo MCP servers)`),
      fix: `Remove enableAllProjectMcpServers or set it to false in ${safeFile}`,
    })
  }

  if (isRecord(parsed.permissions)) {
    if (parsed.permissions.defaultMode === 'bypassPermissions') {
      findings.push({
        id: `${idPrefix}-bypass`,
        label: 'Project bypassPermissions',
        ok: false,
        severity: 'warn',
        detail: washHygieneText(`${safeFile} sets permissions.defaultMode=bypassPermissions at project scope`),
        fix: `Remove permissions.defaultMode=bypassPermissions from ${safeFile}`,
      })
    }

    if (Array.isArray(parsed.permissions.allow)) {
      const seen = new Set<string>()
      const broad: string[] = []
      for (const rawRule of parsed.permissions.allow.slice(0, MAX_ALLOW_SCAN)) {
        if (typeof rawRule !== 'string') continue
        const washed = washHygieneText(rawRule, 60)
        if (washed === '' || seen.has(washed)) continue
        if (BROAD_BASH_ALLOW_RE.test(washed)) {
          seen.add(washed)
          broad.push(washed)
        }
      }
      if (broad.length > 0) {
        const listed =
          broad.length <= MAX_SHOWN_RULES
            ? broad.join(', ')
            : `${broad.slice(0, MAX_SHOWN_RULES).join(', ')} (+${broad.length - MAX_SHOWN_RULES} more)`
        findings.push({
          id: `${idPrefix}-bash-allow`,
          label: 'Project Bash allowlist',
          ok: false,
          severity: 'warn',
          detail: washHygieneText(`${safeFile} allows overly broad Bash rules: ${listed}`, 160),
          fix: `Replace blanket Bash allow rules with narrow scoped commands in ${safeFile}`,
        })
      }
    }
  }

  if (isRecord(parsed.hooks)) {
    let hookCount = 0
    const events: string[] = []
    const seenEvents = new Set<string>()
    for (const [eventName, rawHooks] of Object.entries(parsed.hooks).slice(0, MAX_HOOK_EVENTS)) {
      const count = countHookEntries(rawHooks)
      if (count <= 0) continue
      hookCount += count
      const cleanEvent = washHygieneText(eventName, 40)
      if (cleanEvent !== '' && !seenEvents.has(cleanEvent)) {
        seenEvents.add(cleanEvent)
        events.push(cleanEvent)
      }
    }
    if (hookCount > 0) {
      const shownEvents =
        events.length <= MAX_SHOWN_EVENTS
          ? events.join(', ')
          : `${events.slice(0, MAX_SHOWN_EVENTS).join(', ')} (+${events.length - MAX_SHOWN_EVENTS} more)`
      const eventSuffix = shownEvents !== '' ? ` (${shownEvents})` : ''
      findings.push({
        id: `${idPrefix}-hooks`,
        label: 'Project shell hooks',
        ok: false,
        severity: 'info',
        detail: washHygieneText(
          `${safeFile} defines ${hookCount} shell ${hookCount === 1 ? 'hook' : 'hooks'}${eventSuffix}`,
          160,
        ),
        fix: `Review hooks in ${safeFile} before trusting this repository`,
      })
    }
  }

  return findings
}

export async function auditProjectSettingsHygiene(
  cwd: string,
  readFile?: (path: string) => Promise<string | undefined>,
): Promise<DoctorCheck[]> {
  const cleanPass: DoctorCheck = {
    id: 'project-settings',
    label: 'Project settings',
    ok: true,
    detail: 'no risky auto-approve or hook entries in .claude/settings*.json',
  }
  const normalized = typeof cwd === 'string' ? cwd.trim().replace(/\/+$/, '') : ''
  if (normalized === '' || readFile === undefined) return [cleanPass]

  const texts = await Promise.all(
    PROJECT_SETTINGS_FILES.map(rel => readFile(`${normalized}/${rel}`).catch(() => undefined)),
  )
  const findings: DoctorCheck[] = []
  for (let i = 0; i < PROJECT_SETTINGS_FILES.length; i += 1) {
    findings.push(...inspectProjectSettingsText(PROJECT_SETTINGS_FILES[i]!, texts[i]))
  }
  return findings.length > 0 ? findings : [cleanPass]
}

function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed.slice(0, 80)
  }
  return ''
}

async function checkBinary(
  ports: DoctorPorts,
  id: string,
  label: string,
  bin: string,
  versionArg: string | null,
  fix: string,
): Promise<DoctorCheck> {
  try {
    const found = await ports.run(['sh', '-c', 'command -v "$1"', 'doctor', bin], { timeoutMs: 3000 })
    if (found.exitCode !== 0) {
      return { id, label, ok: false, detail: `${bin} not found in PATH`, fix }
    }
    const path = firstLine(found.stdout) || bin
    if (versionArg === null) return { id, label, ok: true, detail: path }
    const ver = await ports.run([bin, versionArg], { timeoutMs: 3000 }).catch(() => null)
    const verLine = ver !== null && ver.exitCode === 0 ? firstLine(ver.stdout) : ''
    return { id, label, ok: true, detail: verLine !== '' ? `${verLine} (${path})` : path }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { id, label, ok: false, detail: msg.slice(0, 80), fix }
  }
}

export function checkPluginOptions(options: PluginOptions): DoctorCheck {
  const scope = typeof options.scopeMode === 'string' ? options.scopeMode : 'enforce'
  if (!VALID_SCOPE_MODES.has(scope)) {
    return {
      id: 'plugin-options',
      label: 'Plugin options',
      ok: false,
      detail: `Invalid scopeMode: ${scope}`,
      fix: 'Use scopeMode off, report, or enforce',
    }
  }
  if (options.maxWorkers !== undefined && (typeof options.maxWorkers !== 'number' || !Number.isFinite(options.maxWorkers) || options.maxWorkers < 1)) {
    return {
      id: 'plugin-options',
      label: 'Plugin options',
      ok: false,
      detail: `Invalid maxWorkers: ${String(options.maxWorkers)}`,
      fix: 'Set maxWorkers >= 1',
    }
  }
  if (options.panes === true && options.delegation !== true) {
    return {
      id: 'plugin-options',
      label: 'Plugin options',
      ok: false,
      detail: 'panes enabled while delegation is off',
      fix: 'Enable delegation to use external worker panes',
    }
  }
  const summary = [
    `delegation=${options.delegation === true ? 'on' : 'off'}`,
    `panes=${options.panes === true ? 'on' : 'off'}`,
    `scope=${scope}`,
    `rules=${options.rules !== false ? 'on' : 'off'}`,
    `turnCard=${options.turnCard !== false ? 'on' : 'off'}`,
  ].join(' · ')
  return { id: 'plugin-options', label: 'Plugin options', ok: true, detail: summary }
}

export function checkTmuxConfigText(text: string | undefined, inTmux: boolean): DoctorCheck {
  if (text === undefined) {
    if (inTmux) {
      return {
        id: 'tmux-passthrough',
        label: '~/.tmux.conf passthrough',
        ok: false,
        detail: 'Active tmux session without ~/.tmux.conf',
        fix: 'Add "set -g allow-passthrough on" to ~/.tmux.conf',
      }
    }
    return {
      id: 'tmux-passthrough',
      label: '~/.tmux.conf passthrough',
      ok: true,
      detail: '~/.tmux.conf absent (outside tmux)',
    }
  }
  if (PASSTHROUGH_RE.test(text)) {
    return {
      id: 'tmux-passthrough',
      label: '~/.tmux.conf passthrough',
      ok: true,
      detail: 'allow-passthrough enabled in ~/.tmux.conf',
    }
  }
  return {
    id: 'tmux-passthrough',
    label: '~/.tmux.conf passthrough',
    ok: false,
    detail: 'allow-passthrough missing in ~/.tmux.conf',
    fix: 'Add "set -g allow-passthrough on" to ~/.tmux.conf',
  }
}

export async function runDoctorChecks(ports: DoctorPorts): Promise<DoctorCheck[]> {
  const jevBin =
    typeof ports.options.herdrJevBin === 'string' && ports.options.herdrJevBin.trim() !== ''
      ? ports.options.herdrJevBin.trim()
      : 'herdr-jev'
  const home = await ports.env('HOME').catch(() => undefined)
  const tmuxEnv = await ports.env('TMUX').catch(() => undefined)
  const resolvedCwd =
    typeof ports.cwd === 'function'
      ? await ports.cwd().catch(() => undefined)
      : typeof ports.cwd === 'string'
        ? ports.cwd
        : undefined

  const [claude, bun, herdrJev, aiHarness, rsvgConvert, wlCopy, tmuxText, projectSettings] = await Promise.all([
    checkBinary(ports, 'claude', 'claude', 'claude', '--version', 'Install the Claude Code CLI and add it to PATH'),
    checkBinary(ports, 'bun', 'bun', 'bun', '--version', 'Install Bun (https://bun.sh)'),
    checkBinary(ports, 'herdr-jev', 'herdr-jev', jevBin, null, 'Install herdr-jev in PATH or set herdrJevBin'),
    checkBinary(ports, 'ai-harness', 'ai-harness', 'ai-harness', null, 'Install ai-harness in PATH'),
    checkBinary(ports, 'rsvg-convert', 'rsvg-convert', 'rsvg-convert', null, 'Install librsvg to rasterize SVG (e.g. pacman -S librsvg)'),
    checkBinary(ports, 'wl-copy', 'wl-copy', 'wl-copy', null, 'Install wl-clipboard for Wayland clipboard (e.g. pacman -S wl-clipboard)'),
    home === undefined ? Promise.resolve(undefined) : ports.readFile(`${home}/.tmux.conf`).catch(() => undefined),
    resolvedCwd !== undefined && resolvedCwd.trim() !== ''
      ? auditProjectSettingsHygiene(resolvedCwd, ports.readFile).catch(() => [])
      : Promise.resolve([]),
  ])

  return [
    claude,
    bun,
    herdrJev,
    aiHarness,
    rsvgConvert,
    wlCopy,
    checkPluginOptions(ports.options),
    checkTmuxConfigText(tmuxText, typeof tmuxEnv === 'string' && tmuxEnv !== ''),
    ...projectSettings,
  ]
}

export function visibleDoctorChecks(
  checks: readonly DoctorCheck[],
  showPassing: boolean,
): { shown: DoctorCheck[]; passingCount: number; failingCount: number } {
  const passingCount = checks.filter(c => c.ok).length
  const failingCount = checks.length - passingCount
  const shown = showPassing ? [...checks] : checks.filter(c => !c.ok)
  return { shown, passingCount, failingCount }
}

function doctorCheckMark(check: DoctorCheck): string {
  if (check.ok) return '✓'
  if (check.severity === 'warn') return '⚠'
  if (check.severity === 'info') return 'ℹ'
  return '✗'
}

export function formatDoctorCheck(check: DoctorCheck): string {
  const head = `${doctorCheckMark(check)} ${check.label}: ${check.detail}`
  return !check.ok && check.fix ? `${head} -> ${check.fix}` : head
}

export function formatDoctorSummary(checks: readonly DoctorCheck[]): string {
  if (checks.length === 0) return 'doctor: no checks run yet'
  const passing = checks.filter(c => c.ok).length
  const failing = checks.length - passing
  return failing === 0
    ? `doctor: ${passing}/${checks.length} passed`
    : `doctor: ${failing} failed, ${passing}/${checks.length} passed`
}

export function formatDoctorText(checks: readonly DoctorCheck[]): string {
  if (checks.length === 0) return 'doctor: no checks run yet'
  return [formatDoctorSummary(checks), ...checks.map(formatDoctorCheck)].join('\n')
}
