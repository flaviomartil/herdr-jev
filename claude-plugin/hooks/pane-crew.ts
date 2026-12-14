import { atom, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Timer } from 'claude-code'
import { isExternalActivityActive, noteEnd, publishActivity, snapshotActivity } from './activity'
import type { RichActivity } from './activity'
import { cachedArt, frameFor } from './art-core'
import type { ArtSpec } from './art-core'
import { SIGNAL_VIEW } from './pane-signal'
import { terminateAgent } from './terminate'
import type { CrewState, FlowProgressState } from '../types'

export const FRAME_MS = 125
export const RECONCILE_MS = 2000
export const MISSES_TO_GONE = 2
export const GONE_REAP_MS = 30_000
export const ACTIVE_AGENT_STATUS = new Set(['pending', 'running', 'waiting', 'idle'])

const crewAtom = atom({ plugin: 'herdr-jev', key: 'crew' } as const, { parents: {}, gone: {}, waiting: {}, listed: [] } as CrewState)
const progressAtom = atom({ plugin: 'herdr-jev', key: 'flowProgress' } as const, null)

export const emptyCrew = (): CrewState => ({ parents: {}, gone: {}, waiting: {}, listed: [] })

export type Listed = { id: string; parentId?: string; status?: string }

let crew: CrewState = emptyCrew()
let lastPublishedCrew: CrewState | null = null
let lastProgress: FlowProgressState | null = null
let misses = new Map<string, number>()
let goneSince = new Map<string, number>()
let known = new Set<string>()
let crewOptions: PluginOptions = {}
let tick = 0
let frameTimer: Timer | null = null
let reconcileTimer: Timer | null = null
const toasted = new Set<string>()
const reaped = new Set<string>()

export const crewNow = (): CrewState => crew
export const currentTick = (): number => tick

export function resetCrew(): void {
  crew = emptyCrew()
  lastPublishedCrew = null
  lastProgress = null
  misses = new Map()
  goneSince = new Map()
  known = new Set()
  crewOptions = {}
  tick = 0
  drawn = []
  frameTimer?.cancel()
  frameTimer = null
  reconcileTimer?.cancel()
  reconcileTimer = null
  toasted.clear()
  reaped.clear()
}

export async function clearCrewMember($: EngineInterface, id: string): Promise<void> {
  misses.delete(id)
  goneSince.delete(id)
  known.delete(id)
  toasted.delete(`gone.${id}`)
  reaped.delete(id)
  if (crew.gone[id] === undefined && crew.waiting[id] === undefined) return
  const gone = { ...crew.gone }
  const waiting = { ...crew.waiting }
  delete gone[id]
  delete waiting[id]
  crew = { ...crew, gone, waiting }
  await publish($)
}

export const reducedMotion = (options: PluginOptions): boolean => options.reducedMotion === true

export function reconcileCrew(
  state: CrewState,
  missCounts: ReadonlyMap<string, number>,
  listed: readonly Listed[],
  tracked: readonly string[],
  knownIds: ReadonlySet<string> = new Set(),
): { crew: CrewState; misses: Map<string, number>; newlyGone: string[]; known: Set<string> } {
  const ids = new Set(listed.map(l => l.id))
  const nextMisses = new Map<string, number>()
  const gone = { ...state.gone }
  const parents = { ...state.parents }
  const newlyGone: string[] = []
  for (const item of listed) if (item.parentId !== undefined && parents[item.id] === undefined) parents[item.id] = item.parentId
  for (const id of tracked) {
    if (ids.has(id)) {
      delete gone[id]
      continue
    }
    if (!knownIds.has(id)) {
      delete gone[id]
      continue
    }
    const count = (missCounts.get(id) ?? 0) + 1
    nextMisses.set(id, count)
    if (count >= MISSES_TO_GONE && gone[id] === undefined) {
      gone[id] = true
      newlyGone.push(id)
    }
  }
  return { crew: { ...state, parents, gone, listed: [...ids].sort() }, misses: nextMisses, newlyGone, known: new Set([...knownIds, ...ids]) }
}

const sameCrew = (a: CrewState, b: CrewState): boolean => JSON.stringify(a) === JSON.stringify(b)

async function publish($: EngineInterface): Promise<void> {
  const next = crew
  if (lastPublishedCrew !== null && sameCrew(lastPublishedCrew, next)) return
  lastPublishedCrew = next
  await update($, crewAtom, () => next).catch(() => undefined)
}

export async function setProgress($: EngineInterface, value: FlowProgressState): Promise<void> {
  if (lastProgress !== null && JSON.stringify(lastProgress) === JSON.stringify(value)) return
  lastProgress = value
  await update($, progressAtom, () => value).catch(() => undefined)
}

export async function recordParent($: EngineInterface, id: string, parentId: string | undefined): Promise<void> {
  if (parentId === undefined || crew.parents[id] === parentId) return
  crew = { ...crew, parents: { ...crew.parents, [id]: parentId } }
  await publish($)
}

export async function setWaiting($: EngineInterface, id: string, waiting: boolean): Promise<void> {
  if ((crew.waiting[id] === true) === waiting) return
  const next = { ...crew.waiting }
  if (waiting) next[id] = true
  else delete next[id]
  crew = { ...crew, waiting: next }
  await publish($)
  if (waiting) $.ui.toast(SIGNAL_VIEW.waiting.toast?.(id) ?? '')
}

const isExternalAct = (a: RichActivity | undefined): boolean =>
  a !== undefined &&
  (a.source === 'external-run' || a.eventsFile !== undefined || (a.cli !== undefined && a.cli !== 'claude'))

const trackedIds = (): string[] =>
  Object.values(snapshotActivity())
    .filter(a => a.end === null && !isExternalAct(a))
    .map(a => a.id)

export async function reconcileNow($: EngineInterface): Promise<void> {
  let raw: { id: string; parentId?: string; status?: string }[]
  try {
    raw = (await $.agent.list()).map(a => ({
      id: a.id,
      status: a.status,
      ...(a.parentId === undefined ? {} : { parentId: a.parentId }),
    }))
  } catch {
    return
  }
  const now = await $.clock.now().catch(() => Date.now())
  const trackedBefore = new Set(trackedIds())
  let endedAny = false
  let crewPatched = false
  const nextWaiting = { ...crew.waiting }
  const nextGone = { ...crew.gone }
  for (const item of raw) {
    if (item.status !== undefined && !ACTIVE_AGENT_STATUS.has(item.status) && trackedBefore.has(item.id)) {
      noteEnd(item.id, now, item.status === 'completed', `status: ${item.status}`)
      misses.delete(item.id)
      goneSince.delete(item.id)
      known.delete(item.id)
      reaped.delete(item.id)
      if (nextWaiting[item.id] !== undefined) {
        delete nextWaiting[item.id]
        crewPatched = true
      }
      if (nextGone[item.id] !== undefined) {
        delete nextGone[item.id]
        crewPatched = true
      }
      endedAny = true
    }
  }
  if (crewPatched) crew = { ...crew, waiting: nextWaiting, gone: nextGone }
  if (endedAny) await publishActivity($)

  const snap = snapshotActivity()
  const listed: Listed[] = raw
    .filter(a => a.status === undefined || ACTIVE_AGENT_STATUS.has(a.status))
    .map(a => ({ id: a.id, status: a.status, ...(a.parentId === undefined ? {} : { parentId: a.parentId }) }))
  const listedIds = new Set(listed.map(l => l.id))
  const tracked = trackedIds()
  // Protect active external runs (live PID or fresh events) from missing-agent reaping.
  for (const id of tracked) {
    if (!listedIds.has(id) && isExternalActivityActive(snap[id], now)) {
      listed.push({ id, status: 'running' })
      listedIds.add(id)
    }
  }
  const result = reconcileCrew(crew, misses, listed, tracked, known)
  misses = result.misses
  known = result.known

  const toReap: string[] = []
  for (const id of tracked) {
    if (result.crew.gone[id] === true) {
      const since = goneSince.get(id)
      if (since === undefined) {
        goneSince.set(id, now)
      } else if (now - since >= GONE_REAP_MS && !reaped.has(id)) {
        toReap.push(id)
      }
    } else {
      goneSince.delete(id)
    }
  }

  const changed = crewPatched || !sameCrew(crew, result.crew)
  crew = result.crew
  if (changed) await publish($)
  for (const id of result.newlyGone) {
    const key = `gone.${id}`
    if (toasted.has(key)) continue
    toasted.add(key)
    $.ui.toast(SIGNAL_VIEW.gone.toast?.(id) ?? '')
  }

  for (const id of toReap) {
    reaped.add(id)
    await clearCrewMember($, id)
    await terminateAgent($, crewOptions, id, 'missing (reaped)').catch(() => undefined)
  }
}

export type DrawnArt = { key: string; spec: ArtSpec }

let drawn: DrawnArt[] = []
let drawnPane = ''

const animated = (): DrawnArt[] => drawn.filter(d => d.spec.state === 'running' && d.spec.animate === true)

export function syncFrames($: EngineInterface, options: PluginOptions, paneId: string, entries: DrawnArt[]): void {
  drawn = entries
  drawnPane = paneId
  if (reducedMotion(options) || animated().length === 0) {
    frameTimer?.cancel()
    frameTimer = null
    return
  }
  if (frameTimer !== null) return
  frameTimer = $.clock.every(FRAME_MS, () => {
    const running = animated()
    if (running.length === 0) {
      frameTimer?.cancel()
      frameTimer = null
      return
    }
    tick += 1
    for (const entry of running) {
      const art = cachedArt({ ...entry.spec, frame: frameFor(tick, false) })
      void $.ui.blit({ requestId: drawnPane, key: entry.key, cells: art.packed, columns: art.columns, rows: art.rows }).catch(() => undefined)
    }
  })
}

export function ensureCrewTimers($: EngineInterface, options: PluginOptions): void {
  crewOptions = options
  if (reconcileTimer !== null) return
  reconcileTimer = $.clock.every(RECONCILE_MS, () => {
    if (trackedIds().length === 0) {
      reconcileTimer?.cancel()
      reconcileTimer = null
      return
    }
    void reconcileNow($)
  })
}
