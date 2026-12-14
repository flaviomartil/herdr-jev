import type { EngineInterface } from 'claude-code'
import { deliverToast } from './toast'

export type BudgetRung = 0 | 50 | 75 | 90 | 100
export type BudgetLevel = 'ok' | 'info' | 'warn' | 'crit' | 'stop'
export type BudgetToastSeverity = 'info' | 'warn' | 'error'
export type BudgetToastMode = 'all' | 'important' | 'off'

export type BudgetTransition = {
  rung: BudgetRung
  level: BudgetLevel
  pct: number
  isRaised: boolean
  message: string | null
}

export type BudgetNotifyOpts = {
  source: string
  text: string
  severity: BudgetToastSeverity
  dedupeKey: string
  ttlMs?: number
  mode?: BudgetToastMode
}

export type BudgetNotifyFn = (opts: BudgetNotifyOpts) => unknown

const MAX_TRACKED_SESSIONS = 64
const DEFAULT_SESSION_KEY = 'default'
const highestRungBySession = new Map<string, BudgetRung>()

function levelForRung(rung: BudgetRung): BudgetLevel {
  if (rung >= 100) return 'stop'
  if (rung >= 90) return 'crit'
  if (rung >= 75) return 'warn'
  if (rung >= 50) return 'info'
  return 'ok'
}

export function severityForRung(rung: BudgetRung): BudgetToastSeverity {
  if (rung >= 90) return 'error'
  if (rung >= 75) return 'warn'
  return 'info'
}

function formatBudgetMessage(rung: BudgetRung, spendUsd: number, budgetUsd: number): string | null {
  const spent = `$${spendUsd.toFixed(2)}`
  const cap = `$${budgetUsd.toFixed(2)}`
  if (rung === 100) {
    return `Session budget 100% reached: ${spent} / ${cap} — consider wrapping up or raising sessionBudgetUsd`
  }
  if (rung === 90) {
    return `Session budget 90% (crit): ${spent} / ${cap}`
  }
  if (rung === 75) {
    return `Session budget 75% (warn): ${spent} / ${cap}`
  }
  if (rung === 50) {
    return `Session budget 50%: ${spent} / ${cap}`
  }
  return null
}

export function readSessionBudgetUsd(options?: Readonly<Record<string, unknown>> | null): number {
  const raw = options?.sessionBudgetUsd
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : 0
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return 0
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

export function evaluateBudgetTransition(
  spendUsd: number,
  budgetUsd: number,
  prevRung: BudgetRung,
): BudgetTransition {
  if (
    typeof budgetUsd !== 'number' ||
    !Number.isFinite(budgetUsd) ||
    budgetUsd <= 0 ||
    typeof spendUsd !== 'number' ||
    !Number.isFinite(spendUsd) ||
    spendUsd < 0
  ) {
    return {
      rung: prevRung,
      level: 'ok',
      pct: 0,
      isRaised: false,
      message: null,
    }
  }

  const rawPct = (spendUsd / budgetUsd) * 100
  const pct = Math.round(rawPct * 100) / 100
  const currentRung: BudgetRung =
    rawPct >= 100 ? 100 : rawPct >= 90 ? 90 : rawPct >= 75 ? 75 : rawPct >= 50 ? 50 : 0
  const isRaised = currentRung > prevRung
  const rung: BudgetRung = isRaised ? currentRung : prevRung

  return {
    rung,
    level: levelForRung(rung),
    pct,
    isRaised,
    message: isRaised ? formatBudgetMessage(rung, spendUsd, budgetUsd) : null,
  }
}

export function getSessionBudgetRung(sessionKey = DEFAULT_SESSION_KEY): BudgetRung {
  return highestRungBySession.get(sessionKey) ?? 0
}

export function resetBudgetState(sessionKey?: string): void {
  if (sessionKey === undefined) {
    highestRungBySession.clear()
    return
  }
  highestRungBySession.delete(sessionKey)
}

function setSessionBudgetRung(sessionKey: string, rung: BudgetRung): void {
  if (!highestRungBySession.has(sessionKey) && highestRungBySession.size >= MAX_TRACKED_SESSIONS) {
    const oldestKey = highestRungBySession.keys().next().value
    if (oldestKey !== undefined) highestRungBySession.delete(oldestKey)
  }
  highestRungBySession.set(sessionKey, rung)
}

export function checkSessionBudget(
  $: EngineInterface | null | undefined,
  spendUsd: number,
  budgetUsd: number,
  notifyFn?: BudgetNotifyFn,
  opts?: { mode?: BudgetToastMode; sessionKey?: string },
): BudgetTransition {
  const sessionKey = opts?.sessionKey?.trim() || DEFAULT_SESSION_KEY
  const prevRung = getSessionBudgetRung(sessionKey)
  const transition = evaluateBudgetTransition(spendUsd, budgetUsd, prevRung)

  if (!transition.isRaised || transition.message === null) {
    return transition
  }

  const severity = severityForRung(transition.rung)
  const ttlMs = transition.rung >= 90 ? 12_000 : transition.rung >= 75 ? 9_000 : 7_000
  const payload: BudgetNotifyOpts = {
    source: 'budget',
    text: transition.message,
    severity,
    dedupeKey: `budget:${sessionKey}:${transition.rung}`,
    ttlMs,
    ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
  }

  const commit = (): void => setSessionBudgetRung(sessionKey, transition.rung)
  const rollback = (): void => {
    if (getSessionBudgetRung(sessionKey) === transition.rung) setSessionBudgetRung(sessionKey, prevRung)
  }

  try {
    if (notifyFn !== undefined) {
      const res = notifyFn(payload)
      if (res === false) return transition
      commit()
      if (res !== null && typeof res === 'object' && 'then' in res && typeof (res as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(res).then(value => {
          if (value === false) rollback()
        }, rollback)
      }
    } else if (deliverToast($ as EngineInterface, payload) !== 'failed') {
      commit()
    }
  } catch {
    // Fail-open: budget alert notifications must never interrupt the session.
  }

  return transition
}
