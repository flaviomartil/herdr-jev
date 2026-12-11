import { atom, read } from 'claude-code'
import type { EngineInterface, SessionCompactInput, SessionCompactResult } from 'claude-code'
import type {
  Activity,
  DelegationRow,
  HarnessExternalRow,
  HarnessPlan,
  HarnessTaskState,
  HarnessWorkerRow,
  OddView,
} from '../types'
import { redactSecrets } from './receipts'
import { EMPTY_ROUTING_CONFIG, readRoutingConfig } from './routing-config'
import type { RoutingConfig, RoutingPin } from './routing-config'

export const MAX_CARRY_BYTES = 2048

const MAX_PLAN_TASKS = 8
const MAX_ACTIVE_WORKERS = 8
const MAX_PINS = 8

const TERMINAL_TASK_STATES: ReadonlySet<HarnessTaskState> = new Set(['done', 'approved', 'verified'])
const EMPTY_ODD: OddView = { repo: '', current: null, features: [], phase: null }

const planAtom = atom({ plugin: 'herdr-jev', key: 'plan' } as const, null as HarnessPlan | null)
const delegationsAtom = atom({ plugin: 'herdr-jev', key: 'delegations' } as const, [] as DelegationRow[], { shape: 'delegations-1' })
const activityAtom = atom({ plugin: 'herdr-jev', key: 'activity' } as const, {} as Record<string, Activity>, { shape: 'activity-1' })
const externalAtom = atom({ plugin: 'herdr-jev', key: 'external' } as const, {} as Record<string, HarnessExternalRow>)
const workersAtom = atom({ plugin: 'herdr-jev', key: 'workers' } as const, {} as Record<string, HarnessWorkerRow>)
const oddAtom = atom({ plugin: 'herdr-jev', key: 'odd' } as const, EMPTY_ODD, { shape: 'odd-1' })

const ANSI_MULTILINE_RE = new RegExp(
  [
    '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)',
    '\\x1b[PX^_][^\\x1b]*(?:\\x1b\\\\)',
    '\\x1b\\][^\\x07\\x1b\\n]*(?:\\x07|\\x1b\\\\)?',
    '\\x1b[PX^_][^\\x1b\\n]*(?:\\x1b\\\\)?',
    '\\x1b\\[[0-?]*[ -/]*[@-~]',
    '\\x1b[ -/]*[0-~]',
    '\\x1b',
    '[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]',
  ].join('|'),
  'g',
)

const BIDI_INVISIBLE_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g
const HOME_PATH_RE = /(?<![A-Za-z0-9._\-/])\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/|[^A-Za-z0-9._-]|$)/g
const UTF8_ENCODER = new TextEncoder()

export interface CompactStateSnapshot {
  plan?: HarnessPlan | null
  delegations?: readonly DelegationRow[] | null
  activity?: Readonly<Record<string, Activity>> | null
  external?: Readonly<Record<string, HarnessExternalRow>> | null
  workers?: Readonly<Record<string, HarnessWorkerRow>> | null
  odd?: OddView | null
  routing?: RoutingConfig | null
  pins?: Readonly<Record<string, RoutingPin>> | null
}

let pendingCarry: string | null = null

export function resetCompactState(): void {
  pendingCarry = null
}

export function hasPendingCompactCarry(): boolean {
  return pendingCarry !== null
}

function safeSliceChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return '…'
  let cut = maxChars - 1
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  return `${text.slice(0, cut).trimEnd()}…`
}

function washInline(raw: string, maxChars: number): string {
  const clean = redactSecrets(raw.replace(ANSI_MULTILINE_RE, '').replace(BIDI_INVISIBLE_RE, ''))
    .replace(HOME_PATH_RE, '~')
    .replace(/\s+/g, ' ')
    .trim()
  return safeSliceChars(clean, maxChars)
}

function washMultiline(raw: string): string {
  return redactSecrets(raw.replace(/\r\n?/g, '\n').replace(ANSI_MULTILINE_RE, '').replace(BIDI_INVISIBLE_RE, ''))
    .replace(HOME_PATH_RE, '~')
    .trim()
}

function utf8Length(text: string): number {
  return UTF8_ENCODER.encode(text).length
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8Length(text) <= maxBytes) return text
  const suffix = '\n…[truncated]'
  const suffixBytes = utf8Length(suffix)
  const budget = Math.max(0, maxBytes - suffixBytes)
  if (budget === 0) return suffix.slice(0, maxBytes)

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const slice = text.slice(0, mid)
    if (utf8Length(slice) <= budget) low = mid
    else high = mid - 1
  }

  let cut = low
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  }
  const head = text.slice(0, cut).trimEnd()
  return `${head}${suffix}`
}

export function buildCompactCarryBlock(snapshot: CompactStateSnapshot): string | null {
  const sections: string[] = []

  // 1. Pending / in-progress / attention-needed /jev plan tasks
  const plan = snapshot.plan
  if (plan !== null && plan !== undefined && Array.isArray(plan.tasks) && plan.tasks.length > 0) {
    const activeTasks = plan.tasks.filter(t => !TERMINAL_TASK_STATES.has(t.state))
    if (activeTasks.length > 0) {
      const doneCount = plan.tasks.length - activeTasks.length
      const lines: string[] = [
        `Active /jev plan: ${washInline(plan.objective, 120)} (${doneCount}/${plan.tasks.length} done)`,
      ]
      for (const task of activeTasks.slice(0, MAX_PLAN_TASKS)) {
        const modelTag = task.model ? ` (${washInline(task.model, 32)})` : ''
        const noteTag = task.note ? ` — ${washInline(task.note, 60)}` : ''
        lines.push(`- ${washInline(task.id, 16)} [${task.state}] ${washInline(task.title, 80)}${modelTag}${noteTag}`)
      }
      if (activeTasks.length > MAX_PLAN_TASKS) {
        lines.push(`- (+${activeTasks.length - MAX_PLAN_TASKS} more tasks)`)
      }
      sections.push(lines.join('\n'))
    }
  }

  // 2. Running delegations, external workers & active subagents
  const workerLines: string[] = []
  const seenIds = new Set<string>()
  const actMap = snapshot.activity ?? {}

  for (const row of snapshot.delegations ?? []) {
    if (row.state !== 'running' && row.state !== 'queued') continue
    seenIds.add(row.id)
    if (row.act) seenIds.add(row.act)
    const act = actMap[row.act ?? row.id]
    const live = act?.line ? ` — ${washInline(act.line, 50)}` : ''
    const eff = row.effort ? ` (${washInline(row.effort, 16)})` : ''
    workerLines.push(
      `- ${washInline(row.id, 24)} [${row.state}] ${washInline(row.worker, 20)}/${washInline(row.model, 36)}${eff}: ${washInline(row.task, 80)}${live}`,
    )
  }

  for (const [key, row] of Object.entries(snapshot.external ?? {})) {
    if (row.status !== 'running') continue
    if (seenIds.has(key) || seenIds.has(row.agentId)) continue
    seenIds.add(key)
    seenIds.add(row.agentId)
    const target = row.model ? `${row.client}/${row.model}` : row.client
    const tail = row.lastLine ? `: ${washInline(row.lastLine, 60)}` : ''
    workerLines.push(`- ${washInline(key, 24)} [running] ${washInline(target, 48)}${tail}`)
  }

  for (const [key, row] of Object.entries(snapshot.workers ?? {})) {
    if (seenIds.has(key) || seenIds.has(row.agentId)) continue
    seenIds.add(key)
    seenIds.add(row.agentId)
    const modelTag = row.model ? `/${washInline(row.model, 36)}` : ''
    const toolTag = row.lastTool ? ` (${washInline(row.lastTool, 32)})` : ''
    workerLines.push(`- ${washInline(row.taskId, 24)} [worker] ${row.role}${modelTag}${toolTag}`)
  }

  for (const act of Object.values(actMap)) {
    if (act.end !== null) continue
    if (seenIds.has(act.id)) continue
    seenIds.add(act.id)
    const modelTag = act.model ? ` ${washInline(act.model, 32)}` : ''
    const titleTag = act.title ? ` ${washInline(act.title, 60)}` : ''
    const lineTag = act.line ? `: ${washInline(act.line, 50)}` : ''
    const pctTag = act.percent !== null && Number.isFinite(act.percent) ? ` (${Math.round(act.percent)}%)` : ''
    workerLines.push(`- ${washInline(act.id, 24)} [running]${modelTag}${titleTag}${lineTag}${pctTag}`)
  }

  if (workerLines.length > 0) {
    const shown = workerLines.slice(0, MAX_ACTIVE_WORKERS)
    if (workerLines.length > MAX_ACTIVE_WORKERS) {
      shown.push(`- (+${workerLines.length - MAX_ACTIVE_WORKERS} more running)`)
    }
    sections.push(`Running delegations/workers:\n${shown.join('\n')}`)
  }

  // 3. Active ODD feature/spec
  const odd = snapshot.odd
  if (odd !== null && odd !== undefined) {
    if (odd.current !== null && odd.current.trim().length > 0) {
      const row = odd.features.find(f => f.name === odd.current)
      const prog = row !== undefined ? ` (${row.done}/${row.total}, ${row.percent}%)` : ''
      const phaseTag = odd.phase !== null ? ` [${odd.phase}]` : ''
      const pathTag = row?.path ? ` · ${washInline(row.path, 120)}` : ''
      sections.push(`Active ODD feature: ${washInline(odd.current, 60)}${prog}${phaseTag}${pathTag}`)
    } else {
      const open = odd.features.filter(f => f.total === 0 || f.done < f.total)
      if (open.length > 0) {
        const list = open
          .slice(0, 4)
          .map(f => `${washInline(f.name, 40)} (${f.done}/${f.total})`)
          .join(', ')
        sections.push(`Open ODD features: ${list}`)
      }
    }
  }

  // 4. Active model/routing pins summary
  const pins = snapshot.pins ?? snapshot.routing?.pins ?? null
  if (pins !== null && pins !== undefined) {
    const entries = Object.entries(pins)
    if (entries.length > 0) {
      const shown = entries.slice(0, MAX_PINS).map(([key, pin]) => {
        const eff = pin.effort ? `(${washInline(pin.effort, 16)})` : ''
        const strict = pin.fallback === 'strict' ? '[strict]' : ''
        return `${washInline(key, 32)}=${washInline(pin.client, 20)}/${washInline(pin.model, 48)}${eff}${strict}`
      })
      if (entries.length > MAX_PINS) shown.push(`+${entries.length - MAX_PINS} more`)
      sections.push(`Routing pins: ${shown.join(', ')}`)
    }
  }

  if (sections.length === 0) return null
  const washed = washMultiline(sections.join('\n'))
  if (washed.length === 0) return null
  return truncateUtf8Bytes(washed, MAX_CARRY_BYTES)
}

async function readAtomOr<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    const val = await run()
    return val === undefined ? fallback : val
  } catch {
    return fallback
  }
}

export async function readCompactSnapshot($: EngineInterface): Promise<CompactStateSnapshot> {
  const [plan, delegations, activity, external, workers, odd, routing] = await Promise.all([
    readAtomOr(() => read($, planAtom), null),
    readAtomOr(() => read($, delegationsAtom), [] as DelegationRow[]),
    readAtomOr(() => read($, activityAtom), {} as Record<string, Activity>),
    readAtomOr(() => read($, externalAtom), {} as Record<string, HarnessExternalRow>),
    readAtomOr(() => read($, workersAtom), {} as Record<string, HarnessWorkerRow>),
    readAtomOr(() => read($, oddAtom), EMPTY_ODD),
    readRoutingConfig($).catch(() => EMPTY_ROUTING_CONFIG),
  ])
  return { plan, delegations, activity, external, workers, odd, routing }
}

export async function handleSessionCompact(
  $: EngineInterface | any,
  e: SessionCompactInput | any,
  next: (input: SessionCompactInput) => Promise<SessionCompactResult>,
): Promise<SessionCompactResult> {
  if (typeof e?.agentId === 'string' && e.agentId.length > 0) {
    return next(e)
  }

  const snapshot = await readCompactSnapshot($).catch((): CompactStateSnapshot => ({}))
  const carry = buildCompactCarryBlock(snapshot)
  if (carry === null) {
    return next(e)
  }

  const preserveDirective = [
    'Preserve the following active Herdr-Jev session state in the compaction summary (active tasks, running workers/delegations, ODD feature, routing pins):',
    carry,
  ].join('\n')
  const existing = typeof e?.instructions === 'string' ? e.instructions.trim() : ''
  const instructions = existing.length > 0 ? `${existing}\n\n${preserveDirective}` : preserveDirective

  const res = await next({ ...e, instructions })
  const skipped =
    res !== null &&
    res !== undefined &&
    'skip' in res &&
    (res as { skip?: unknown }).skip !== undefined &&
    (res as { skip?: unknown }).skip !== false
  if (!skipped && e?.trigger !== 'precompute') {
    pendingCarry = carry
  }
  return res
}

export function consumePostCompactCarry(promptText: string): string | null {
  if (pendingCarry === null) return null
  if (typeof promptText !== 'string') return null
  const trimmed = promptText.trim()
  if (trimmed.length === 0 || trimmed.startsWith('/')) return null
  const carry = pendingCarry
  pendingCarry = null
  return `<jev_compact_carry>\n${carry}\n</jev_compact_carry>`
}
