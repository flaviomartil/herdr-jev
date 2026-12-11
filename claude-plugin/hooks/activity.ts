import { atom, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Timer } from 'claude-code'
import type { Activity, ActivityStep } from '../types'
import { redactSecrets } from './receipts'
import { notifyToast } from './toast'

export const STEP_TOOL = /^mcp__herdr-jev__harness_step$/
export const STEP_BRIEF =
  '\n\nProgress: right after reading this brief call the harness_step tool with total (your plan in 3 to 8 steps) and done 0, then call it again as each step finishes, with a short note. It is silent and only feeds the Jev pane.'
export const RING = 12
export const TIMELINE_CAP = 24
export const MAX_AGENTS = 200
export const REDRAW_MS = 250
const LINE = 80
const SNIPPET = 160
const DETAIL_MAX = 500
const DIFF_MAX = 4000
const TOOL_KINDS = 24

export const activityAtom = atom({ plugin: 'herdr-jev', key: 'activity' } as const, {}, { shape: 'activity-1' })
export const jevHintAtom = atom({ plugin: 'herdr-jev', key: 'jevHint' } as const, '')
export const expandedAtom = atom({ plugin: 'herdr-jev', key: 'expandedAgents' } as const, {})

const acts = new Map<string, Activity>()
const cursors = new Map<string, number>()
let lastFlush = Number.NEGATIVE_INFINITY
let lastFlushedJson = ''
let pending: Timer | null = null
let ticker: Timer | null = null
let stepSeq = 0
const toasted = new Set<string>()

export const liveEnabled = (options: PluginOptions): boolean => options.delegation === true || options.panes === true
export const autoOpenEnabled = (options: PluginOptions): boolean => options.autoOpenPane !== false && liveEnabled(options)

const BIDI_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

const sanitizeRaw = (text: string): string =>
  redactSecrets(text.replace(/\r\n?/g, '\n')).replace(BIDI_RE, '')

const clip = (text: string, max: number): string => {
  const flat = sanitizeRaw(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const clipMultiline = (text: string, max: number): string => {
  const clean = sanitizeRaw(text).trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export const isGenericHeartbeat = (text: string | null | undefined): boolean =>
  /^(?:thinking[….]*|working[….]*|starting[….]*|running[….]*)$/i.test((text ?? '').trim())

export function resetActivity(): void {
  acts.clear()
  cursors.clear()
  toasted.clear()
  stepSeq = 0
  lastFlush = Number.NEGATIVE_INFINITY
  lastFlushedJson = ''
  pending?.cancel()
  pending = null
  ticker?.cancel()
  ticker = null
}

function touch(id: string, now: number): Activity {
  let act = acts.get(id)
  if (act === undefined) {
    act = {
      id, startedAt: now, updatedAt: now, endedAt: null, steps: 0, toolCount: 0, tools: {}, line: '', snippet: '', log: [],
      percent: null, stepDone: null, stepTotal: null, tokens: 0, attempt: null, phase: null, end: null, timeline: [],
    }
    acts.set(id, act)
    if (acts.size > MAX_AGENTS) {
      const victim = [...acts.values()].find(a => a.end !== null) ?? acts.values().next().value
      if (victim !== undefined && victim.id !== id) {
        acts.delete(victim.id)
        cursors.delete(victim.id)
      }
    }
  }
  act.updatedAt = now
  return act
}

function push(act: Activity, line: string): void {
  act.line = clip(line, LINE)
  act.log.push(act.line)
  if (act.log.length > RING) act.log.splice(0, act.log.length - RING)
}

function pushTimeline(act: Activity, step: ActivityStep): void {
  const list = (act.timeline ??= [])
  list.push(step)
  if (list.length > TIMELINE_CAP) list.splice(0, list.length - TIMELINE_CAP)
}

function closeOpenSteps(act: Activity, now: number, ok: boolean): void {
  const list = act.timeline
  if (list === undefined) return
  for (const step of list) {
    if (step.endedAt === undefined) {
      step.endedAt = Math.max(step.startedAt, now)
      step.ok ??= ok
    }
  }
}

export function compactModelName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\[[^\]]+\]$/, '')
  if (trimmed === '' || trimmed === '?') return null
  const noPrefix = trimmed.replace(/^claude-/i, '').replace(/-\d{8}$/, '')
  return noPrefix.replace(/-(\d+)-(\d+)$/, '-$1.$2')
}

export function parseSpawnMeta(input: {
  subagentType?: string | null
  model?: string | null
  resolvedModel?: string | null
  effort?: string | null
  description?: string | null
}): { model: string | null; effort: string | null; title: string | null } {
  const desc = typeof input.description === 'string' ? clip(input.description, LINE) : ''
  const title = desc !== '' ? desc : null
  const rawType = typeof input.subagentType === 'string' ? input.subagentType.trim() : ''
  const harnessMatch = /^herdr-jev:(haiku|sonnet|opus|fable)(?:-(low|medium|high|xhigh|max|standard))?$/i.exec(rawType)
  if (harnessMatch !== null) {
    const rawEffort = harnessMatch[2]?.toLowerCase() ?? (typeof input.effort === 'string' && input.effort.trim() !== '' ? input.effort.trim().toLowerCase() : null)
    return {
      model: harnessMatch[1]!.toLowerCase(),
      effort: rawEffort,
      title,
    }
  }
  const model = compactModelName(input.resolvedModel) ?? compactModelName(input.model)
  const effort = typeof input.effort === 'string' && input.effort.trim() !== '' ? input.effort.trim().toLowerCase() : null
  return { model, effort, title }
}

export function noteSpawnMeta(
  id: string,
  now: number,
  meta: { model?: string | null; effort?: string | null; title?: string | null },
): void {
  const existing = acts.get(id)
  const nextModel = meta.model !== undefined && meta.model !== null && meta.model !== '' ? meta.model : undefined
  const nextEffort = meta.effort !== undefined && meta.effort !== null && meta.effort !== '' ? meta.effort : undefined
  const nextTitle = meta.title !== undefined && meta.title !== null && meta.title !== '' ? clip(meta.title, LINE) : undefined
  if (
    existing !== undefined &&
    (nextModel === undefined || existing.model === nextModel) &&
    (nextEffort === undefined || existing.effort === nextEffort) &&
    (nextTitle === undefined || existing.title === nextTitle)
  ) {
    return
  }
  const act = touch(id, now)
  if (nextModel !== undefined) act.model = nextModel
  if (nextEffort !== undefined) act.effort = nextEffort
  if (nextTitle !== undefined) act.title = nextTitle
}

export function noteStep(id: string, now: number): void {
  const act = touch(id, now)
  act.steps += 1
  if (act.end === null && act.line === '') act.line = 'thinking…'
}

export function noteTool(
  id: string,
  now: number,
  tool: string,
  summary: string,
  opts?: { stepId?: string; detail?: string },
): string {
  const act = touch(id, now)
  act.toolCount += 1
  const key = tool.replace(/^mcp__/, '')
  if (key in act.tools || Object.keys(act.tools).length < TOOL_KINDS) act.tools[key] = (act.tools[key] ?? 0) + 1
  push(act, summary)
  const stepId = opts?.stepId !== undefined && opts.stepId !== '' ? opts.stepId : `${id}-s-${++stepSeq}`
  const detail = opts?.detail !== undefined && opts.detail.trim() !== '' ? clipMultiline(opts.detail, DETAIL_MAX) : undefined
  pushTimeline(act, {
    id: stepId,
    label: clip(summary, LINE),
    kind: key,
    startedAt: now,
    ...(detail !== undefined ? { detail } : {}),
  })
  return stepId
}

export function noteToolEnd(
  id: string,
  stepId: string,
  now: number,
  outcome: { ok: boolean; detail?: string; diff?: string },
): void {
  const act = acts.get(id)
  if (act === undefined) return
  act.updatedAt = Math.max(act.updatedAt, now)
  const list = act.timeline
  if (list === undefined || list.length === 0) return
  let target: ActivityStep | undefined
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]!.id === stepId) {
      target = list[i]
      break
    }
  }
  if (target === undefined) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.endedAt === undefined) {
        target = list[i]
        break
      }
    }
  }
  if (target === undefined) return
  target.endedAt = Math.max(target.startedAt, now)
  target.ok = outcome.ok
  if (outcome.detail !== undefined && outcome.detail.trim() !== '') {
    target.detail = clipMultiline(outcome.detail, DETAIL_MAX)
  }
  if (outcome.diff !== undefined && outcome.diff.trim() !== '') {
    const safeDiff = sanitizeRaw(outcome.diff).slice(0, DIFF_MAX)
    if (safeDiff.trim() !== '') target.diff = safeDiff
  }
}

export function noteSnippet(id: string, now: number, text: string): void {
  const flat = clip(text, SNIPPET)
  if (flat === '') return
  const existing = acts.get(id)
  if (existing !== undefined && existing.snippet === flat) return
  touch(id, now).snippet = flat
}

export function noteUsage(id: string, now: number, tokens: number): void {
  const rounded = Math.max(0, Math.round(tokens))
  const existing = acts.get(id)
  if (existing !== undefined && existing.tokens === rounded) return
  touch(id, now).tokens = rounded
}

export function noteSelfReport(id: string, now: number, input: { done?: unknown; total?: unknown; note?: unknown; percent?: unknown }): void {
  const act = touch(id, now)
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null)
  const total = num(input.total) ?? act.stepTotal
  const done = num(input.done) ?? act.stepDone
  if (total !== null && total > 0 && done !== null) {
    act.stepTotal = total
    act.stepDone = Math.min(done, total)
    act.percent = Math.round((act.stepDone / total) * 100)
  } else if (num(input.percent) !== null && (num(input.percent) as number) <= 100) {
    act.percent = num(input.percent)
  }
  if (typeof input.note === 'string' && input.note.trim() !== '') {
    push(act, input.note)
    pushTimeline(act, {
      id: `${id}-p-${++stepSeq}`,
      label: clip(input.note, LINE),
      kind: 'plan',
      startedAt: now,
      endedAt: now,
      ok: true,
    })
  }
}

export function noteEnd(id: string, now: number, ok: boolean, text: string): void {
  const end = ok ? 'done' : 'failed'
  const line = ok ? 'done' : 'failed'
  const snippet = clip(text, SNIPPET)
  const existing = acts.get(id)
  if (existing !== undefined && existing.end === end && existing.line === line && (snippet === '' || existing.snippet === snippet)) {
    closeOpenSteps(existing, now, ok)
    return
  }
  const act = touch(id, now)
  act.end = end
  act.endedAt = now
  if (snippet !== '') act.snippet = snippet
  act.line = line
  closeOpenSteps(act, now, ok)
}

export type TailEvent = { type: string; [key: string]: unknown }

export function parseTail(text: string): TailEvent[] {
  const out: TailEvent[] = []
  for (const row of text.split('\n')) {
    if (row.trim() === '') continue
    try {
      const parsed = JSON.parse(row) as unknown
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as TailEvent).type === 'string') out.push(parsed as TailEvent)
    } catch {
      continue
    }
  }
  return out
}

export function applyTail(id: string, now: number, events: TailEvent[]): void {
  if (events.length === 0) return
  const act = touch(id, now)
  for (const ev of events) {
    if (ev.type === 'queued') act.phase = 'queued'
    else if (ev.type === 'start') {
      act.phase = 'running'
      act.attempt = typeof ev.attempt === 'number' ? ev.attempt : (act.attempt ?? 0) + 1
    } else if (ev.type === 'out' && typeof ev.line === 'string') {
      closeOpenSteps(act, now, true)
      push(act, ev.line)
      pushTimeline(act, {
        id: `${id}-t-${++stepSeq}`,
        label: clip(ev.line, LINE),
        kind: 'Bash',
        startedAt: now,
      })
      act.snippet = clip(ev.line, SNIPPET)
      act.phase = 'running'
    } else if (ev.type === 'progress') {
      noteSelfReport(id, now, {
        done: ev.done,
        total: ev.total,
        note: ev.note,
        percent: ev.percent,
      })
    } else if (ev.type === 'detached') act.phase = 'detached'
    else if (ev.type === 'timeout') act.phase = 'timeout'
    else if (ev.type === 'interrupted') {
      act.phase = 'interrupted'
      act.end = 'failed'
      act.endedAt = now
      closeOpenSteps(act, now, false)
    } else if (ev.type === 'exit') {
      const ok = ev.outcome === 'done' || (ev.outcome === undefined && ev.code === 0)
      act.end = ok ? 'done' : 'failed'
      act.endedAt = now
      act.phase = ok ? 'done' : typeof ev.outcome === 'string' ? ev.outcome : 'failed'
      if (typeof ev.tail === 'string' && ev.tail.trim() !== '') act.snippet = clip(ev.tail.split('\n').filter(l => l.trim() !== '').slice(-1)[0] ?? '', SNIPPET)
      closeOpenSteps(act, now, ok)
    }
  }
}

export const cursorOf = (id: string): number => cursors.get(id) ?? 0
export const setCursor = (id: string, at: number): void => {
  cursors.set(id, at)
}
export const dropCursor = (id: string): void => {
  cursors.delete(id)
}

export const hasRunning = (): boolean => [...acts.values()].some(a => a.end === null)
export const snapshotActivity = (): Record<string, Activity> =>
  Object.fromEntries(
    [...acts.entries()].map(([id, a]) => [
      id,
      {
        ...a,
        tools: { ...a.tools },
        log: [...a.log],
        timeline: (a.timeline ?? []).map(s => ({ ...s })),
      },
    ]),
  )

async function flush($: EngineInterface, now: number): Promise<void> {
  lastFlush = now
  const snap = snapshotActivity()
  const json = JSON.stringify(snap)
  if (json !== lastFlushedJson) {
    lastFlushedJson = json
    await update($, activityAtom, () => snap).catch(() => undefined)
  }
  if (hasRunning()) ensureTicker($)
}

export async function publishActivity($: EngineInterface): Promise<void> {
  let now: number
  try {
    now = await $.clock.now()
  } catch {
    now = Date.now()
  }
  const wait = REDRAW_MS - (now - lastFlush)
  if (wait <= 0) {
    pending?.cancel()
    pending = null
    return flush($, now)
  }
  pending ??= $.clock.after(wait, () => {
    pending = null
    void (async () => {
      let at = lastFlush + REDRAW_MS
      try {
        at = await $.clock.now()
      } catch {
        at = Date.now()
      }
      await flush($, at)
    })()
  })
}

function ensureTicker($: EngineInterface): void {
  if (ticker !== null) return
  ticker = $.clock.every(1000, () => {
    if (!hasRunning()) {
      ticker?.cancel()
      ticker = null
      return
    }
    try {
      $.ui.invalidate('ui.render')
    } catch {
      return
    }
  })
}

export async function toastFailureOnce($: EngineInterface, id: string, label: string): Promise<void> {
  const key = `jev.failed.${id}`
  if (toasted.has(key)) return
  toasted.add(key)
  try {
    if (await $.store.get(key)) return
    await $.store.set(key, true)
  } catch {
    return
  }
  notifyToast($, {
    source: 'activity',
    text: `Agent failed: ${clip(label, 60)}`,
    severity: 'error',
    dedupeKey: key,
  })
}

export function percentOf(act: Activity | undefined): number | null {
  if (act === undefined) return null
  return act.percent !== null && act.percent >= 0 && act.percent <= 100 ? act.percent : null
}

const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
export const spinnerFrame = (now: number): string => FRAMES[Math.floor(now / 250) % FRAMES.length] as string

export function elapsedWord(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

export const tokensDown = (n: number): string => `↓${n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : n}`

export const tokenWord = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k ctx` : `${n} ctx`)

export const isEnded = (id: string): boolean => acts.get(id)?.end != null

export type Signal = 'running' | 'slow' | 'quiet' | 'done' | 'failed'
export function signalOf(act: Activity, now: number): Signal {
  if (act.end !== null) return act.end
  const idle = now - act.updatedAt
  if (idle > 120_000) return 'quiet'
  if (idle > 30_000) return 'slow'
  return 'running'
}
