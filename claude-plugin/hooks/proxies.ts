import type { EngineInterface, PluginOptions } from 'claude-code'
import { cliConfig, runJson } from './cli'
import { notifyToast } from './toast'

const CHECK_EVERY_MS = 30_000
const CHECK_TIMEOUT_MS = 90_000

type Row = { id: string; activeState?: string; healthy: boolean; action: string; restarted?: boolean; recovered?: boolean; command?: string }

let note = ''
let running = false
let timer: { cancel: () => void } | null = null

export const proxiesEnabled = (options: PluginOptions): boolean => options.proxies === true

export const proxyNote = (): string => note

export function resetProxies(): void {
  timer?.cancel()
  timer = null
  note = ''
  running = false
}

export function summarize(rows: readonly Row[]): { note: string; toasts: string[] } {
  const down = rows.filter(row => !row.healthy && row.recovered !== true && !(row.action === 'none' && row.activeState !== undefined && row.activeState !== 'active'))
  const toasts: string[] = []
  for (const row of rows) {
    if (row.restarted === true) toasts.push(`proxy ${row.id} restarted${row.recovered === true ? '' : ', still down'}`)
    else if (row.action === 'warn' && !row.healthy) toasts.push(row.command ? `proxy ${row.id} down, run: ${row.command}` : `proxy ${row.id} down`)
  }
  return { note: down.length === 0 ? '' : `proxy down: ${down.map(row => row.id).join(', ')}`, toasts }
}

export async function startProxies($: EngineInterface, options: PluginOptions, cwd: string, isInteractive: boolean): Promise<void> {
  if (!proxiesEnabled(options) || !isInteractive) return
  const config = cliConfig(options, cwd)
  const tick = async () => {
    if (running) return
    running = true
    try {
      const ran = await runJson(
        (argv, init) => $.process.run(argv, init),
        config,
        ['proxies', 'check', '--repair', '--json'],
        CHECK_TIMEOUT_MS,
      )
      const raw = ran.ok && typeof ran.value === 'object' && ran.value !== null ? (ran.value as { results?: unknown }).results : undefined
      if (!Array.isArray(raw)) return
      const out = summarize(raw as Row[])
      note = out.note
      for (const text of out.toasts) {
        notifyToast($, {
          source: 'proxies',
          text,
          severity: text.includes('down') ? 'warn' : 'info',
          ttlMs: 10000,
          options,
        })
      }
    } catch {
      return
    } finally {
      running = false
    }
  }
  void tick()
  timer?.cancel()
  timer = $.clock.every(CHECK_EVERY_MS, () => {
    void tick()
  })
}
