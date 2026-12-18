import { atom, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Timer } from 'claude-code'
import type { Activity, ActivityStep } from '../types'
import { normalizeCliName } from './identity-core'
import { redactSecrets } from './receipts'
import { notifyToast } from './toast'

export type ActivityReceipt = {
  kind: string
  ok: boolean
  tool: string
  summary?: string
  exitCode?: number
}

export type ActivityVerification = {
  ok: boolean
  kind?: string
  summary?: string
  exitCode?: number
}

export type ActivityMeta = {
  cli?: string
  cwd?: string
  paneId?: string
  sessionId?: string
  subSessionId?: string
  parent?: string
  parentRunId?: string
  pid?: number
  pidAlive?: boolean
  status?: string
  statusReason?: string
  statusMessage?: string
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  costUsd?: number
  lastTool?: string
  lastToolSummary?: string
  lastReceipt?: ActivityReceipt
  lastVerification?: ActivityVerification
  eventsFile?: string
  source?: 'delegation' | 'external-run'
}

export type RichActivity = Activity & ActivityMeta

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

const acts = new Map<string, RichActivity>()
const cursors = new Map<string, number>()
const blockedOwner = new Map<string, string | null>()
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
  /^(?:thinking[….]*|working[….]*|starting[….]*|running[….]*|idle[….]*)$/i.test((text ?? '').trim())

export function resetActivity(): void {
  acts.clear()
  cursors.clear()
  blockedOwner.clear()
  toasted.clear()
  stepSeq = 0
  lastFlush = Number.NEGATIVE_INFINITY
  lastFlushedJson = ''
  pending?.cancel()
  pending = null
  ticker?.cancel()
  ticker = null
}

function touch(id: string, now: number): RichActivity {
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
        blockedOwner.delete(victim.id)
      }
    }
  }
  act.updatedAt = now
  return act
}

const stripTrailingBracketTag = (text: string): string => {
  if (!text.endsWith(']')) return text
  const open = text.lastIndexOf('[')
  if (open < 0 || open >= text.length - 2) return text
  if (text.indexOf(']', open + 1) !== text.length - 1) return text
  return text.slice(0, open)
}

const cleanModel = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const collapsed = sanitizeRaw(raw).replace(/\s+/g, ' ').trim()
  const cleaned = stripTrailingBracketTag(collapsed).trim().slice(0, 160)
  if (cleaned === '' || cleaned === '?') return undefined
  return cleaned
}

const resolveCheckOk = (ev: TailEvent, exitCode: number | undefined): boolean => {
  if (typeof ev.ok === 'boolean') return ev.ok
  const status = typeof ev.status === 'string' ? ev.status.trim().toLowerCase() : ''
  return status === 'pass' || status === 'ok' || exitCode === 0
}

const isBlockedProtected = (id: string, act: RichActivity, subSessionId: string | undefined): boolean => {
  if (subSessionId === undefined || act.end !== null || act.status !== 'blocked') return false
  const owner = blockedOwner.get(id)
  return owner === undefined || owner === null || owner !== subSessionId
}

const eventTimeOf = (ev: TailEvent, fallback: number): number =>
  typeof ev.t === 'number' && Number.isFinite(ev.t) && ev.t > 0 ? Math.round(ev.t) : fallback

const finiteNonNeg = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined

function findTimelineStep(act: RichActivity, stepId: string | undefined, kind: string): ActivityStep | undefined {
  const list = act.timeline
  if (list === undefined || list.length === 0) return undefined
  if (stepId !== undefined && stepId !== '') {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.id === stepId) return list[i]
    }
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]!.endedAt === undefined && list[i]!.kind === kind) return list[i]
  }
  return undefined
}

export function noteActivityMeta(
  id: string,
  now: number,
  meta: ActivityMeta & { model?: string | null; effort?: string | null; title?: string | null },
  opts?: { fallbackOnly?: boolean },
): void {
  const act = touch(id, now)
  const fallbackOnly = opts?.fallbackOnly === true
  const setStr = <K extends keyof (ActivityMeta & { model?: string | null; effort?: string | null; title?: string | null })>(
    key: K,
    value: string | undefined,
  ) => {
    if (value === undefined || value === '') return
    const current = (act as Record<string, unknown>)[key as string]
    if (fallbackOnly && typeof current === 'string' && current !== '' && current !== '?') return
    ;(act as Record<string, unknown>)[key as string] = value
  }
  if (meta.cli !== undefined) setStr('cli', normalizeCliName(meta.cli) || undefined)
  if (meta.model !== undefined) setStr('model', cleanModel(meta.model))
  if (meta.effort !== undefined && typeof meta.effort === 'string' && meta.effort.trim() !== '') {
    setStr('effort', clip(meta.effort.trim().toLowerCase(), 32))
  }
  if (meta.title !== undefined && typeof meta.title === 'string' && meta.title.trim() !== '') {
    setStr('title', clip(meta.title, LINE))
  }
  if (typeof meta.cwd === 'string' && meta.cwd.trim() !== '') setStr('cwd', clip(meta.cwd, 200))
  if (typeof meta.paneId === 'string' && meta.paneId.trim() !== '') setStr('paneId', clip(meta.paneId, 80))
  if (typeof meta.sessionId === 'string' && meta.sessionId.trim() !== '') setStr('sessionId', clip(meta.sessionId, 120))
  if (typeof meta.subSessionId === 'string' && meta.subSessionId.trim() !== '') setStr('subSessionId', clip(meta.subSessionId, 120))
  if (typeof meta.parent === 'string' && meta.parent.trim() !== '') setStr('parent', clip(meta.parent, 80))
  if (typeof meta.parentRunId === 'string' && meta.parentRunId.trim() !== '') setStr('parentRunId', clip(meta.parentRunId, 120))
  if (typeof meta.eventsFile === 'string' && meta.eventsFile.trim() !== '') setStr('eventsFile', meta.eventsFile.trim())
  if (meta.source !== undefined && (!fallbackOnly || act.source === undefined)) act.source = meta.source
  if (typeof meta.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0 && (!fallbackOnly || act.pid === undefined)) {
    act.pid = meta.pid
  }
  if (typeof meta.pidAlive === 'boolean') act.pidAlive = meta.pidAlive
}

export function dropActivity(id: string): void {
  acts.delete(id)
  cursors.delete(id)
  blockedOwner.delete(id)
}

export function activityOf(id: string): RichActivity | undefined {
  return acts.get(id)
}

export const EXTERNAL_FRESH_MS = 10 * 60_000

export function isExternalActivityActive(act: RichActivity | undefined, now: number, freshMs = EXTERNAL_FRESH_MS): boolean {
  if (act === undefined || act.end !== null) return false
  const isExternal = act.source === 'external-run' || act.eventsFile !== undefined || (act.cli !== undefined && act.cli !== 'claude')
  if (!isExternal) return false
  if (act.pidAlive === false) return false
  if (act.status === 'idle' || act.status === 'error') return false
  if (act.pidAlive === true) return true
  return now - act.updatedAt <= freshMs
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
  const trimmed = stripTrailingBracketTag(raw.trim()).trim()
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
  blockedOwner.delete(id)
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
  const existing = acts.get(id)
  const hadExplicitTimes = events.some(ev => typeof ev.t === 'number' && Number.isFinite(ev.t) && ev.t > 0)
  const act = touch(id, existing !== undefined && hadExplicitTimes ? existing.updatedAt : now)
  let maxEventTime = existing !== undefined && hadExplicitTimes ? existing.updatedAt : 0
  let sawFirstEventTime = existing !== undefined && (existing.attempt !== null || existing.toolCount > 0 || existing.log.length > 0)

  for (const ev of events) {
    const evTime = eventTimeOf(ev, now)
    const hasEventTime = typeof ev.t === 'number' && Number.isFinite(ev.t) && ev.t > 0
    if (hasEventTime) {
      if (!sawFirstEventTime) {
        act.startedAt = evTime
        sawFirstEventTime = true
      } else if (evTime < act.startedAt) {
        act.startedAt = evTime
      }
      if (evTime > maxEventTime) maxEventTime = evTime
    }

    if (ev.type === 'queued') {
      act.phase = 'queued'
      if (act.end === null) act.status = 'queued'
    } else if (ev.type === 'start') {
      if (act.end === null) {
        act.phase = 'running'
        act.status = 'working'
        blockedOwner.delete(id)
      }
      act.attempt = typeof ev.attempt === 'number' ? ev.attempt : (act.attempt ?? 0) + 1
      const cli = normalizeCliName(typeof ev.cli === 'string' ? ev.cli : undefined)
      if (cli !== '') act.cli = cli
      const model = cleanModel(ev.model)
      if (model !== undefined) act.model = model
      if (typeof ev.effort === 'string' && ev.effort.trim() !== '') act.effort = clip(ev.effort.trim().toLowerCase(), 32)
      if (typeof ev.cwd === 'string' && ev.cwd.trim() !== '') act.cwd = clip(ev.cwd, 200)
      if (typeof ev.paneId === 'string' && ev.paneId.trim() !== '') act.paneId = clip(ev.paneId, 80)
      if (typeof ev.sessionId === 'string' && ev.sessionId.trim() !== '') act.sessionId = clip(ev.sessionId, 120)
      if (typeof ev.parent === 'string' && ev.parent.trim() !== '') act.parent = clip(ev.parent, 80)
      if (typeof ev.parentRunId === 'string' && ev.parentRunId.trim() !== '') act.parentRunId = clip(ev.parentRunId, 120)
      if (typeof ev.pid === 'number' && Number.isInteger(ev.pid) && ev.pid > 0) act.pid = ev.pid
      if (hasEventTime && (act.attempt === 1 || evTime < act.startedAt)) act.startedAt = evTime
    } else if (ev.type === 'status') {
      const nextStatus =
        typeof ev.status === 'string' && ev.status.trim() !== ''
          ? ev.status.trim().toLowerCase()
          : typeof ev.state === 'string' && ev.state.trim() !== ''
            ? ev.state.trim().toLowerCase()
            : ''
      const reason = typeof ev.reason === 'string' && ev.reason.trim() !== '' ? clip(ev.reason, 80) : undefined
      const message = typeof ev.message === 'string' && ev.message.trim() !== '' ? clip(ev.message, LINE) : undefined
      const model = cleanModel(ev.model)
      if (model !== undefined) act.model = model
      if (typeof ev.sessionId === 'string' && ev.sessionId.trim() !== '') act.sessionId = clip(ev.sessionId, 120)
      const subSessionId = typeof ev.subSessionId === 'string' && ev.subSessionId.trim() !== '' ? clip(ev.subSessionId, 120) : undefined
      if (subSessionId !== undefined) act.subSessionId = subSessionId
      if (!isBlockedProtected(id, act, subSessionId)) {
        if (nextStatus !== '') {
          act.status = nextStatus
          if (act.end === null) act.phase = nextStatus
          if (nextStatus === 'blocked') blockedOwner.set(id, subSessionId ?? null)
          else blockedOwner.delete(id)
        }
        if (reason !== undefined) act.statusReason = reason
        else if (nextStatus === 'working' || nextStatus === 'idle') delete act.statusReason
        if (message !== undefined) act.statusMessage = message
        else if (nextStatus === 'working' || nextStatus === 'idle') delete act.statusMessage
        if (nextStatus === 'blocked') {
          const text = message ?? (reason !== undefined ? `blocked: ${reason}` : 'blocked')
          push(act, text)
        } else if (nextStatus === 'retry') {
          const text = message ?? (reason !== undefined ? `retrying: ${reason}` : 'retrying…')
          push(act, text)
        } else if (nextStatus === 'error') {
          const text = message ?? reason ?? 'error'
          push(act, text)
          act.snippet = clip(text, SNIPPET)
        } else if (nextStatus === 'idle') {
          if (message !== undefined) push(act, message)
          else if (act.line === '') act.line = 'idle'
        } else if (nextStatus === 'working') {
          if (message !== undefined && !isGenericHeartbeat(message)) push(act, message)
          else if (act.line === '') act.line = 'working…'
        }
      }
    } else if (ev.type === 'tool') {
      const toolName =
        typeof ev.tool === 'string' && ev.tool.trim() !== ''
          ? clip(ev.tool.trim().replace(/^mcp__/, ''), 60)
          : 'tool'
      const phase =
        typeof ev.phase === 'string' && ev.phase.trim() !== ''
          ? ev.phase.trim().toLowerCase()
          : typeof ev.status === 'string' && ev.status.trim() !== ''
            ? ev.status.trim().toLowerCase()
            : 'start'
      const summary = typeof ev.summary === 'string' && ev.summary.trim() !== ''
      ? clip(ev.summary, LINE)
      : typeof ev.command === 'string' && ev.command.trim() !== ''
        ? clip(ev.command, LINE)
        : ''
      const label =
        summary !== ''
          ? clip(summary.toLowerCase().startsWith(toolName.toLowerCase()) ? summary : `${toolName}: ${summary}`, LINE)
          : toolName
      const callId = typeof ev.callId === 'string' && ev.callId.trim() !== '' ? ev.callId.trim() : undefined
      const durationMs = finiteNonNeg(ev.durationMs)
      const exitCode = typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode) ? Math.round(ev.exitCode) : undefined
      const model = cleanModel(ev.model)
      if (model !== undefined) act.model = model
      if (typeof ev.sessionId === 'string' && ev.sessionId.trim() !== '') act.sessionId = clip(ev.sessionId, 120)
      const toolSubSessionId = typeof ev.subSessionId === 'string' && ev.subSessionId.trim() !== '' ? clip(ev.subSessionId, 120) : undefined
      if (toolSubSessionId !== undefined) act.subSessionId = toolSubSessionId
      act.lastTool = toolName
      if (summary !== '') act.lastToolSummary = summary
      if (act.end === null && !isBlockedProtected(id, act, toolSubSessionId)) {
        act.phase = 'working'
        act.status = 'working'
        blockedOwner.delete(id)
      }
      if (phase === 'start') {
        act.toolCount += 1
        if (toolName in act.tools || Object.keys(act.tools).length < TOOL_KINDS) {
          act.tools[toolName] = (act.tools[toolName] ?? 0) + 1
        }
        push(act, label)
        const stepId = callId ?? `${id}-t-${++stepSeq}`
        pushTimeline(act, {
          id: stepId,
          label,
          kind: toolName,
          startedAt: evTime,
          ...(summary !== '' ? { detail: clipMultiline(summary, DETAIL_MAX) } : {}),
        })
      } else if (phase === 'done' || phase === 'error') {
        const ok = phase === 'done' && (exitCode === undefined || exitCode === 0)
        const detailParts = [summary, exitCode !== undefined ? `exit ${exitCode}` : ''].filter(Boolean).join(' ')
        const target = findTimelineStep(act, callId, toolName)
        if (target !== undefined) {
          target.endedAt = durationMs !== undefined ? target.startedAt + Math.round(durationMs) : Math.max(target.startedAt, evTime)
          target.ok = ok
          if (summary !== '') target.label = label
          if (detailParts !== '') target.detail = clipMultiline(detailParts, DETAIL_MAX)
          if (phase === 'error' || !ok) {
            push(act, label)
            act.snippet = clip(exitCode !== undefined ? `${label} (exit ${exitCode})` : label, SNIPPET)
          } else if (summary !== '' && (act.line === '' || isGenericHeartbeat(act.line) || act.line === toolName)) {
            push(act, label)
          }
        } else {
          act.toolCount += 1
          if (toolName in act.tools || Object.keys(act.tools).length < TOOL_KINDS) {
            act.tools[toolName] = (act.tools[toolName] ?? 0) + 1
          }
          push(act, label)
          const startedAt = durationMs !== undefined ? Math.max(0, evTime - Math.round(durationMs)) : evTime
          pushTimeline(act, {
            id: callId ?? `${id}-t-${++stepSeq}`,
            label,
            kind: toolName,
            startedAt,
            endedAt: evTime,
            ok,
            ...(detailParts !== '' ? { detail: clipMultiline(detailParts, DETAIL_MAX) } : {}),
          })
          if (phase === 'error' || !ok) {
            act.snippet = clip(exitCode !== undefined ? `${label} (exit ${exitCode})` : label, SNIPPET)
          }
        }
      }
    } else if (ev.type === 'receipt') {
      const kind = typeof ev.kind === 'string' && ev.kind.trim() !== '' ? clip(ev.kind.trim().toLowerCase(), 24) : 'check'
      const exitCode = typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode) ? Math.round(ev.exitCode) : undefined
      const ok = resolveCheckOk(ev, exitCode)
      const tool = typeof ev.tool === 'string' && ev.tool.trim() !== '' ? clip(ev.tool.trim(), 40) : kind
      const summary = typeof ev.summary === 'string' && ev.summary.trim() !== ''
      ? clip(ev.summary, LINE)
      : typeof ev.command === 'string' && ev.command.trim() !== ''
        ? clip(ev.command, LINE)
        : undefined
      act.lastReceipt = {
        kind,
        ok,
        tool,
        ...(summary !== undefined ? { summary } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
      const label = clip(`${kind} ${ok ? '✓' : '✗'}${summary !== undefined ? `: ${summary}` : ''}`, LINE)
      push(act, label)
      act.snippet = clip(label, SNIPPET)
      pushTimeline(act, {
        id: `${id}-r-${++stepSeq}`,
        label,
        kind: tool,
        startedAt: evTime,
        endedAt: evTime,
        ok,
        ...(summary !== undefined || exitCode !== undefined
          ? { detail: clipMultiline([summary ?? '', exitCode !== undefined ? `exit ${exitCode}` : ''].filter(Boolean).join(' '), DETAIL_MAX) }
          : {}),
      })
    } else if (ev.type === 'verification') {
      const exitCode = typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode) ? Math.round(ev.exitCode) : undefined
      const ok = resolveCheckOk(ev, exitCode)
      const kind = typeof ev.kind === 'string' && ev.kind.trim() !== '' ? clip(ev.kind.trim().toLowerCase(), 24) : undefined
      const summary = typeof ev.summary === 'string' && ev.summary.trim() !== ''
      ? clip(ev.summary, LINE)
      : typeof ev.command === 'string' && ev.command.trim() !== ''
        ? clip(ev.command, LINE)
        : undefined
      act.lastVerification = {
        ok,
        ...(kind !== undefined ? { kind } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
      const label = clip(`${kind ?? 'verify'} ${ok ? '✓' : '✗'}${summary !== undefined ? `: ${summary}` : ''}`, LINE)
      push(act, label)
      act.snippet = clip(label, SNIPPET)
      pushTimeline(act, {
        id: `${id}-v-${++stepSeq}`,
        label,
        kind: kind ?? 'verify',
        startedAt: evTime,
        endedAt: evTime,
        ok,
      })
    } else if (ev.type === 'usage') {
      const model = cleanModel(ev.model)
      if (model !== undefined) act.model = model
      const inTok = finiteNonNeg(ev.inputTokens)
      const outTok = finiteNonNeg(ev.outputTokens)
      const cacheTok = finiteNonNeg(ev.cacheReadTokens)
      const cost = finiteNonNeg(ev.costUsd)
      let touchedTokens = false
      if (inTok !== undefined) {
        act.inputTokens = (act.inputTokens ?? 0) + Math.round(inTok)
        touchedTokens = true
      }
      if (outTok !== undefined) {
        act.outputTokens = (act.outputTokens ?? 0) + Math.round(outTok)
        touchedTokens = true
      }
      if (cacheTok !== undefined) {
        act.cacheReadTokens = (act.cacheReadTokens ?? 0) + Math.round(cacheTok)
        touchedTokens = true
      }
      if (cost !== undefined) act.costUsd = (act.costUsd ?? 0) + cost
      if (touchedTokens) {
        act.tokens = (act.inputTokens ?? 0) + (act.outputTokens ?? 0) + (act.cacheReadTokens ?? 0)
      }
    } else if (ev.type === 'error') {
      const msg = clip(
        typeof ev.message === 'string' && ev.message.trim() !== ''
          ? ev.message
          : typeof ev.reason === 'string' && ev.reason.trim() !== ''
            ? ev.reason
            : 'error',
        LINE,
      )
      if (act.end === null) {
        act.status = 'error'
        act.phase = 'error'
        blockedOwner.delete(id)
        act.statusMessage = msg
        push(act, msg)
        act.snippet = clip(msg, SNIPPET)
      }
      pushTimeline(act, {
        id: `${id}-err-${++stepSeq}`,
        label: msg,
        kind: 'error',
        startedAt: evTime,
        endedAt: evTime,
        ok: false,
      })
    } else if (ev.type === 'out' && typeof ev.line === 'string') {
      closeOpenSteps(act, evTime, true)
      if (!isGenericHeartbeat(ev.line) || act.line === '') {
        push(act, ev.line)
      }
      pushTimeline(act, {
        id: `${id}-t-${++stepSeq}`,
        label: clip(ev.line, LINE),
        kind: 'Bash',
        startedAt: evTime,
      })
      if (!isGenericHeartbeat(ev.line) || act.snippet === '') {
        act.snippet = clip(ev.line, SNIPPET)
      }
      act.phase = 'running'
      if (act.end === null) act.status = 'working'
    } else if (ev.type === 'progress') {
      noteSelfReport(id, evTime, {
        done: ev.done,
        total: ev.total,
        note: ev.note,
        percent: ev.percent,
      })
    } else if (ev.type === 'detached') {
      act.phase = 'detached'
      if (act.end === null) act.status = 'detached'
    } else if (ev.type === 'timeout') {
      act.phase = 'timeout'
      if (act.end === null) act.status = 'timeout'
    } else if (ev.type === 'interrupted') {
      act.phase = 'interrupted'
      act.status = 'interrupted'
      act.end = 'failed'
      act.endedAt = evTime
      blockedOwner.delete(id)
      closeOpenSteps(act, evTime, false)
    } else if (ev.type === 'exit') {
      const ok = ev.outcome === 'done' || (ev.outcome === undefined && ev.code === 0)
      act.end = ok ? 'done' : 'failed'
      act.endedAt = evTime
      const outcome = ok ? 'done' : typeof ev.outcome === 'string' && ev.outcome.trim() !== '' ? ev.outcome.trim() : 'failed'
      act.phase = outcome
      act.status = outcome
      blockedOwner.delete(id)
      if (typeof ev.tail === 'string' && ev.tail.trim() !== '') {
        act.snippet = clip(ev.tail.split('\n').filter(l => l.trim() !== '').slice(-1)[0] ?? '', SNIPPET)
      } else if (typeof ev.result === 'string' && ev.result.trim() !== '') {
        act.snippet = clip(ev.result, SNIPPET)
      } else if (typeof ev.reason === 'string' && ev.reason.trim() !== '') {
        act.snippet = clip(ev.reason, SNIPPET)
      }
      closeOpenSteps(act, evTime, ok)
    }
  }

  if (hadExplicitTimes && maxEventTime > 0) act.updatedAt = maxEventTime
}

export const cursorOf = (id: string): number => cursors.get(id) ?? 0
export const setCursor = (id: string, at: number): void => {
  cursors.set(id, at)
}
export const dropCursor = (id: string): void => {
  cursors.delete(id)
}

export const hasRunning = (): boolean =>
  [...acts.values()].some(
    a => a.end === null && a.pidAlive !== false && a.status !== 'idle' && a.status !== 'error',
  )
export const snapshotActivity = (): Record<string, RichActivity> =>
  Object.fromEntries(
    [...acts.entries()].map(([id, a]) => [
      id,
      {
        ...a,
        tools: { ...a.tools },
        log: [...a.log],
        timeline: (a.timeline ?? []).map(s => ({ ...s })),
        ...(a.lastReceipt === undefined ? {} : { lastReceipt: { ...a.lastReceipt } }),
        ...(a.lastVerification === undefined ? {} : { lastVerification: { ...a.lastVerification } }),
      },
    ]),
  )

async function flush($: EngineInterface, now: number): Promise<void> {
  lastFlush = now
  const snap = snapshotActivity()
  const json = JSON.stringify(snap)
  if (json !== lastFlushedJson) {
    const published = await update($, activityAtom, () => snap).then(() => true, () => false)
    if (published) lastFlushedJson = json
  }
  if (hasRunning()) ensureTicker($)
  else if (ticker !== null) {
    ticker.cancel()
    ticker = null
  }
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

export const tokensDown = (n: number): string => {
  if (n < 1000) return `↓${n}`
  if (n >= 999_500) return `↓${(n / 1_000_000).toFixed(n >= 9_950_000 ? 0 : 1)}M`
  return `↓${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
}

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
