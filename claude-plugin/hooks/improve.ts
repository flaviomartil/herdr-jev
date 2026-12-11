import { atom, update } from 'claude-code'
import type { EngineInterface, PluginOptions } from 'claude-code'
import type { ProposalRow } from '../types'
import { approve, listProposals, mineAndSave, reject, visible, whereFor } from './improve-core'
import type { Ports, Where } from './improve-core'
import { judge } from './judge-core'
import { redactSecrets } from './receipts'
import { shadowEntry, shadowLine, trimShadow } from './shadow-core'

export const improveEnabled = (options: PluginOptions): boolean => options.improve === true
export const routerMode = (options: PluginOptions): 'external' | 'harness' => (options.router === 'harness' ? 'harness' : 'external')

export const proposalsAtom = atom({ plugin: 'herdr-jev', key: 'proposals' } as const, [], { shape: 'proposals-1' })
export const expandedAtom = atom({ plugin: 'herdr-jev', key: 'proposalExpanded' } as const, '')

const FAILED_LINES = 4000
const SECRET_PROP_RE =
  /^(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|session[_-]?token|bot[_-]?token|token|password|passwd|pwd|secret|credential|aws_secret_access_key|database_url|db_password)$/i

function redactJsonValue(value: unknown): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const next = redactSecrets(value)
    return { value: next, changed: next !== value }
  }
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map(item => {
      const res = redactJsonValue(item)
      if (res.changed) changed = true
      return res.value
    })
    return { value: out, changed }
  }
  if (typeof value === 'object' && value !== null) {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_PROP_RE.test(k) && typeof v === 'string' && v !== '' && v !== '[REDACTED]') {
        out[k] = '[REDACTED]'
        changed = true
        continue
      }
      const res = redactJsonValue(v)
      if (res.changed) changed = true
      out[k] = res.value
    }
    return { value: out, changed }
  }
  return { value, changed: false }
}

function redactJsonl(text: string): string {
  if (text === '') return ''
  return text
    .split('\n')
    .map(line => {
      if (line.trim() === '') return line
      try {
        const parsed: unknown = JSON.parse(line)
        const res = redactJsonValue(parsed)
        return res.changed ? JSON.stringify(res.value) : line
      } catch {
        return redactSecrets(line)
      }
    })
    .join('\n')
}

async function attempt<T>(run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run()
  } catch {
    return undefined
  }
}

function portsOf($: EngineInterface, stateDir?: string): Ports {
  return {
    read: async path => attempt(() => $.fs.read(path)),
    write: async (path, text) => {
      const dir = path.slice(0, path.lastIndexOf('/'))
      const isPrivate = stateDir !== undefined && (path === stateDir || path.startsWith(`${stateDir}/`))
      if (dir.length > 0) {
        if (isPrivate) {
          await $.process.run(['sh', '-c', 'umask 077 && mkdir -p "$1" && chmod 700 "$1"', 'sh', dir], { timeoutMs: 5000 })
        } else {
          await $.process.run(['mkdir', '-p', dir], { timeoutMs: 5000 })
        }
      }
      await $.fs.write(path, text)
      if (isPrivate) await attempt(() => $.process.run(['chmod', '600', path], { timeoutMs: 5000 }))
    },
    list: async dir => (await attempt(() => $.fs.list(dir)))?.map(entry => entry.name) ?? [],
    run: async argv => {
      const ran = await $.process.run(argv, { timeoutMs: 60000 })
      return { code: ran.exitCode, out: `${ran.stdout}${ran.stderr}` }
    },
  }
}

async function whereOf($: EngineInterface): Promise<Where | null> {
  const home = await attempt(() => $.env.get('HOME'))
  if (home === undefined) return null
  const env: Record<string, string | undefined> = {
    HERDR_JEV_STATE_DIR: await attempt(() => $.env.get('HERDR_JEV_STATE_DIR')),
    AI_HARNESS_CORE: await attempt(() => $.env.get('AI_HARNESS_CORE')),
    JEV_CONFIG_DIR: await attempt(() => $.env.get('JEV_CONFIG_DIR')),
  }
  return whereFor(env, home)
}

const rowOf = (p: Awaited<ReturnType<typeof listProposals>>[number]): ProposalRow => ({
  id: p.id,
  kind: p.kind,
  name: p.name,
  count: p.count,
  sessions: p.sessions,
  evidence: p.evidence,
  diff: p.diff,
})

export async function refreshProposals($: EngineInterface): Promise<void> {
  const w = await whereOf($)
  const rows = w === null ? [] : (await listProposals(portsOf($, w.state), w, 'pending')).map(rowOf)
  await update($, proposalsAtom, () => rows)
}

export async function improveStart($: EngineInterface, options: PluginOptions): Promise<void> {
  if (!improveEnabled(options)) return
  const w = await whereOf($)
  if (w === null) return
  const ports = portsOf($, w.state)
  const failedText = (await ports.read(`${w.home}/.claude/failed-attempts.jsonl`)) ?? ''
  const failed = redactJsonl(failedText.split('\n').slice(-FAILED_LINES).join('\n'))
  const events = redactJsonl((await ports.read(`${w.state}/events.jsonl`)) ?? '')
  const shadowFile = `${w.state}/route-shadow.jsonl`
  const shadowText = await ports.read(shadowFile)
  if (shadowText !== undefined) {
    const nextShadow = trimShadow(redactJsonl(shadowText))
    if (nextShadow !== shadowText) await ports.write(shadowFile, nextShadow)
  }
  await mineAndSave(ports, w, { failed, events }, Math.floor((await $.clock.now()) / 1000))
  await refreshProposals($)
}

export async function proposalAction($: EngineInterface, verb: 'approve' | 'reject', id: string): Promise<string> {
  const w = await whereOf($)
  if (w === null) return 'no HOME'
  const done = await (verb === 'approve' ? approve : reject)(portsOf($, w.state), w, id)
  await refreshProposals($)
  $.ui.toast(done.message.slice(0, 200))
  return done.message
}

export async function toggleDiff($: EngineInterface, id: string): Promise<void> {
  await update($, expandedAtom, current => (current === id ? '' : id))
}

export const visibleProposals = (rows: readonly ProposalRow[]) => visible(rows as never, 3) as unknown as { shown: ProposalRow[]; hidden: number }

export async function recordShadow($: EngineInterface, options: PluginOptions, e: Record<string, unknown>): Promise<void> {
  if (routerMode(options) !== 'external') return
  const kind = typeof e.subagent_type === 'string' ? e.subagent_type : undefined
  if (kind?.startsWith('herdr-jev:') === true) return
  const prompt = typeof e.prompt === 'string' ? e.prompt : ''
  if (prompt.length === 0) return
  const w = await whereOf($)
  if (w === null) return
  const description = typeof e.description === 'string' ? e.description : undefined
  const safePrompt = redactSecrets(prompt)
  const safeDescription = description === undefined ? undefined : redactSecrets(description)
  const decision = judge(`${safeDescription ?? ''}\n${safePrompt}`)
  const ts = Math.floor((await $.clock.now()) / 1000)
  const entry = shadowEntry(
    { subagentType: kind, model: typeof e.model === 'string' ? e.model : undefined, prompt: safePrompt, description: safeDescription },
    decision,
    ts,
  )
  const safeEntry = { ...entry, summary: redactSecrets(entry.summary) }
  const shadowPath = `${w.state}/route-shadow.jsonl`
  await $.process.run(
    ['sh', '-c', 'umask 077 && mkdir -p "$1" && chmod 700 "$1" && cat >> "$2" && chmod 600 "$2"', 'sh', w.state, shadowPath],
    { stdin: shadowLine(safeEntry), timeoutMs: 5000 },
  )
}
