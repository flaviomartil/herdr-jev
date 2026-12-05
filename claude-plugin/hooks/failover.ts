import type { EngineInterface, PluginOptions, TurnStepChunk, TurnStepInput, TurnStepResult } from 'claude-code'
import { cliConfig, runJson } from './cli'
import {
  PEER_TIER_DEFAULTS,
  lookupPin,
  readRoutingConfig,
  roleForClaudeFamily,
} from './routing-config'
import type { RoutingClient, RoutingConfig, WorkerTarget } from './routing-config'
import { clearPreservedLockout, family, isWaiting, startWait } from './wait'

export const failoverEnabled = (options: PluginOptions): boolean => options.failover === true

const DIAGNOSE_EVERY_MS = 300_000
const DIAGNOSE_TIMEOUT_MS = 15_000
const HEALTH_TIMEOUT_MS = 10_000
const TIER_BELOW: Record<string, string> = { fable: 'opus', opus: 'sonnet', sonnet: 'haiku' }

const swapped = new Set<string>()
const turnModels = new Map<string, string>()
const answeredModels = new Map<string, string>()
const diagnosedAt = new Map<string, number>()

type StepNext = ((input: TurnStepInput) => AsyncGenerator<TurnStepChunk, TurnStepResult>) & {
  budget: { remainingMs: number }
  signal: AbortSignal
}

export function resetFailover(): void {
  swapped.clear()
  turnModels.clear()
  answeredModels.clear()
  diagnosedAt.clear()
}

export function tierBelow(model: string): string | null {
  return TIER_BELOW[family(model)] ?? null
}

export function crossHarnessFallbackFor(
  cfg: RoutingConfig,
  model: string,
  available?: Partial<Record<RoutingClient, boolean>>,
): WorkerTarget | null {
  if (cfg.crossHarness?.mode === 'disabled') return null
  const role = roleForClaudeFamily(family(model))
  if (role === null) return null

  const pinned = lookupPin(cfg, role, 'claude')
  if (pinned !== null && pinned.pin.client !== 'claude') {
    if (available?.[pinned.pin.client] !== false) {
      const worker = pinned.pin.client === 'antigravity' ? 'agy' : pinned.pin.client
      return {
        client: pinned.pin.client,
        worker,
        model: pinned.pin.model,
        effort: pinned.pin.effort ?? (role === 'advisor' ? 'max' : role === 'reviewer' ? 'high' : 'xhigh'),
      }
    }
    if (pinned.pin.fallback === 'strict') return null
  }

  const allowedPeers = cfg.crossHarness?.peers
  for (const candidate of PEER_TIER_DEFAULTS[role]) {
    if (allowedPeers !== undefined && allowedPeers.length > 0 && !allowedPeers.includes(candidate.client)) continue
    if (available?.[candidate.client] === false) continue
    return candidate
  }
  return null
}

export async function crossHarnessFallback(
  $: EngineInterface,
  options: PluginOptions,
  model: string,
): Promise<WorkerTarget | null> {
  const cfg = await readRoutingConfig($)
  if (cfg.crossHarness?.mode === 'disabled') return null
  const role = roleForClaudeFamily(family(model))
  if (role === null) return null

  const candidates: WorkerTarget[] = []
  const pinned = lookupPin(cfg, role, 'claude')
  if (pinned !== null && pinned.pin.client !== 'claude') {
    const worker = pinned.pin.client === 'antigravity' ? 'agy' : pinned.pin.client
    candidates.push({
      client: pinned.pin.client,
      worker,
      model: pinned.pin.model,
      effort: pinned.pin.effort ?? (role === 'advisor' ? 'max' : role === 'reviewer' ? 'high' : 'xhigh'),
    })
    if (pinned.pin.fallback === 'strict') {
      const state = await lockState($, options, `${candidates[0]!.client}/${candidates[0]!.model}`)
      return state.locked ? null : candidates[0]!
    }
  }
  const allowedPeers = cfg.crossHarness?.peers
  for (const peer of PEER_TIER_DEFAULTS[role]) {
    if (allowedPeers !== undefined && allowedPeers.length > 0 && !allowedPeers.includes(peer.client)) continue
    if (candidates.some(c => c.client === peer.client && c.model === peer.model)) continue
    candidates.push(peer)
  }
  for (const candidate of candidates) {
    const state = await lockState($, options, `${candidate.client}/${candidate.model}`)
    if (!state.locked) return candidate
  }
  return null
}

export function isEmptyStep(result: TurnStepResult): boolean {
  return result.answer === '' && result.toolUses.length === 0 && result.stopReason === null
}

export async function* failoverStep(options: PluginOptions, e: TurnStepInput, next: StepNext): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  const first = yield* next(e)
  if (!failoverEnabled(options)) return first
  if (!turnModels.has(e.turnId)) turnModels.set(e.turnId, e.model)
  if (!isEmptyStep(first)) {
    answeredModels.set(e.turnId, e.model)
    return first
  }
  if (swapped.has(e.turnId) || next.signal.aborted || next.budget.remainingMs <= 0) return first
  const to = tierBelow(e.model)
  if (to === null) return first
  swapped.add(e.turnId)
  const second = yield* next({ ...e, model: to })
  if (!isEmptyStep(second)) answeredModels.set(e.turnId, to)
  return second
}

type Diagnosis = { kind: 'ok' } | { kind: 'quota' | 'overload' | 'auth'; status: number | null }

export function classifyStatus(status: number | null): 'quota' | 'overload' | 'auth' {
  if (status === 429) return 'quota'
  if (status === 401 || status === 403) return 'auth'
  return 'overload'
}

async function lockState($: EngineInterface, options: PluginOptions, key: string): Promise<{ locked: boolean; until: number | null; reason: string | null }> {
  const cwd = await $.session.cwd()
  const ran = await runJson((a, init) => $.process.run(a, init), cliConfig(options, cwd), ['health', 'check', '--key', key], HEALTH_TIMEOUT_MS)
  const value = ran.ok && typeof ran.value === 'object' && ran.value !== null ? (ran.value as { locked?: unknown; until?: unknown; reason?: unknown }) : {}
  return { locked: value.locked === true, until: typeof value.until === 'number' ? value.until : null, reason: typeof value.reason === 'string' ? value.reason : null }
}

const LOCK_MS: Record<string, number> = { quota: 1_800_000, overload: 300_000, auth: 0 }

async function lock($: EngineInterface, options: PluginOptions, key: string, reason: string): Promise<void> {
  const cwd = await $.session.cwd()
  const span = LOCK_MS[reason] ?? 0
  const until = span > 0 ? [`--until`, String((await $.clock.now()) + span)] : []
  await runJson((a, init) => $.process.run(a, init), cliConfig(options, cwd), ['health', 'lock', '--key', key, '--reason', reason, ...until], HEALTH_TIMEOUT_MS)
}

export async function diagnose($: EngineInterface, options: PluginOptions, model: string): Promise<Diagnosis | 'skipped'> {
  const now = await $.clock.now()
  const last = diagnosedAt.get(family(model))
  if (last !== undefined && now - last < DIAGNOSE_EVERY_MS) return 'skipped'
  const key = `claude/${family(model)}`
  const existing = await lockState($, options, key)
  if (existing.locked) return 'skipped'
  diagnosedAt.set(family(model), now)
  const r = await $.model.complete({ model, prompt: 'ping', maxTokens: 1, effort: 'low', timeoutMs: DIAGNOSE_TIMEOUT_MS })
  if (r.isAnswered || r.reason === 'empty-reply') return { kind: 'ok' }
  if (r.reason !== 'api-error') return { kind: 'ok' }
  const kind = classifyStatus(r.status)
  await lock($, options, key, kind).catch(() => undefined)
  return { kind, status: r.status }
}

export async function onTurnComplete($: EngineInterface, options: PluginOptions, turnId: string, reason: string): Promise<void> {
  const model = turnModels.get(turnId)
  const answered = answeredModels.get(turnId)
  turnModels.delete(turnId)
  answeredModels.delete(turnId)
  swapped.delete(turnId)
  if (!failoverEnabled(options)) return
  if (reason !== 'error') {
    if (answered !== undefined && (await clearPreservedLockout($, options, answered).catch(() => false))) {
      diagnosedAt.delete(family(answered))
    }
    return
  }
  if (model === undefined || isWaiting()) return
  try {
    const state = await lockState($, options, `claude/${family(model)}`)
    if (state.locked) {
      await maybeNotifyCrossHarness($, options, model)
      return await startWait($, options, { model, reason: state.reason === 'overload' ? 'overload' : 'quota', until: state.until })
    }
    const out = await diagnose($, options, model)
    if (out === 'skipped' || out.kind === 'ok') return
    if (out.kind === 'auth') {
      $.ui.toast(`Claude login failed for ${family(model)}. Run /login.`, { timeoutMs: 15000 })
      return
    }
    await maybeNotifyCrossHarness($, options, model)
    await startWait($, options, { model, reason: out.kind, until: null })
  } catch {
    return
  }
}

async function maybeNotifyCrossHarness($: EngineInterface, options: PluginOptions, model: string): Promise<void> {
  const cfg = await readRoutingConfig($)
  const hasExplicitCross =
    (cfg.crossHarness !== undefined && cfg.crossHarness.mode !== 'disabled') ||
    Object.values(cfg.pins).some(pin => pin.client !== 'claude')
  if (!hasExplicitCross) return
  const peer = await crossHarnessFallback($, options, model)
  if (peer === null) return
  $.ui.toast(`Claude ${family(model)} exhausted. Cross-harness fallback ready: ${peer.client}/${peer.model} (${peer.effort}).`, { timeoutMs: 12000 })
}
