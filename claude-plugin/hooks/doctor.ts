import type { PluginOptions } from 'claude-code'
import type { DoctorCheck } from '../types'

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
}

const VALID_SCOPE_MODES = new Set(['off', 'report', 'enforce'])
const PASSTHROUGH_RE = /^\s*(?:set(?:-option)?\s+(?:-[gqswu]+\s+)*)?allow-passthrough\s+(on|all)\b/im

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
      return { id, label, ok: false, detail: `${bin} nao encontrado no PATH`, fix }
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
      detail: `scopeMode invalido: ${scope}`,
      fix: 'Use scopeMode off, report ou enforce',
    }
  }
  if (options.maxWorkers !== undefined && (typeof options.maxWorkers !== 'number' || !Number.isFinite(options.maxWorkers) || options.maxWorkers < 1)) {
    return {
      id: 'plugin-options',
      label: 'Plugin options',
      ok: false,
      detail: `maxWorkers invalido: ${String(options.maxWorkers)}`,
      fix: 'Defina maxWorkers >= 1',
    }
  }
  if (options.panes === true && options.delegation !== true) {
    return {
      id: 'plugin-options',
      label: 'Plugin options',
      ok: false,
      detail: 'panes ativo com delegation desligada',
      fix: 'Ative delegation para usar panes de workers externos',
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
        detail: 'sessao tmux ativa sem ~/.tmux.conf',
        fix: 'Adicione "set -g allow-passthrough on" em ~/.tmux.conf',
      }
    }
    return {
      id: 'tmux-passthrough',
      label: '~/.tmux.conf passthrough',
      ok: true,
      detail: '~/.tmux.conf ausente (fora do tmux)',
    }
  }
  if (PASSTHROUGH_RE.test(text)) {
    return {
      id: 'tmux-passthrough',
      label: '~/.tmux.conf passthrough',
      ok: true,
      detail: 'allow-passthrough ativo em ~/.tmux.conf',
    }
  }
  return {
    id: 'tmux-passthrough',
    label: '~/.tmux.conf passthrough',
    ok: false,
    detail: 'allow-passthrough ausente em ~/.tmux.conf',
    fix: 'Adicione "set -g allow-passthrough on" em ~/.tmux.conf',
  }
}

export async function runDoctorChecks(ports: DoctorPorts): Promise<DoctorCheck[]> {
  const jevBin =
    typeof ports.options.herdrJevBin === 'string' && ports.options.herdrJevBin.trim() !== ''
      ? ports.options.herdrJevBin.trim()
      : 'herdr-jev'
  const home = await ports.env('HOME').catch(() => undefined)
  const tmuxEnv = await ports.env('TMUX').catch(() => undefined)

  const [claude, bun, herdrJev, aiHarness, rsvgConvert, wlCopy, tmuxText] = await Promise.all([
    checkBinary(ports, 'claude', 'claude', 'claude', '--version', 'Instale o Claude Code CLI e adicione ao PATH'),
    checkBinary(ports, 'bun', 'bun', 'bun', '--version', 'Instale o Bun (https://bun.sh)'),
    checkBinary(ports, 'herdr-jev', 'herdr-jev', jevBin, null, 'Instale herdr-jev no PATH ou configure herdrJevBin'),
    checkBinary(ports, 'ai-harness', 'ai-harness', 'ai-harness', null, 'Instale ai-harness no PATH'),
    checkBinary(ports, 'rsvg-convert', 'rsvg-convert', 'rsvg-convert', null, 'Instale librsvg para rasterizar SVG (ex: pacman -S librsvg)'),
    checkBinary(ports, 'wl-copy', 'wl-copy', 'wl-copy', null, 'Instale wl-clipboard para clipboard Wayland (ex: pacman -S wl-clipboard)'),
    home === undefined ? Promise.resolve(undefined) : ports.readFile(`${home}/.tmux.conf`).catch(() => undefined),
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

export function formatDoctorCheck(check: DoctorCheck): string {
  const head = `${check.ok ? '✓' : '✗'} ${check.label}: ${check.detail}`
  return !check.ok && check.fix ? `${head} -> ${check.fix}` : head
}

export function formatDoctorSummary(checks: readonly DoctorCheck[]): string {
  if (checks.length === 0) return 'doctor: nenhum check executado'
  const passing = checks.filter(c => c.ok).length
  const failing = checks.length - passing
  return failing === 0
    ? `doctor: ${passing}/${checks.length} ok`
    : `doctor: ${failing} falha(s), ${passing}/${checks.length} ok`
}

export function formatDoctorText(checks: readonly DoctorCheck[]): string {
  if (checks.length === 0) return 'doctor: nenhum check executado'
  return [formatDoctorSummary(checks), ...checks.map(formatDoctorCheck)].join('\n')
}
