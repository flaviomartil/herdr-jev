import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { EvidenceEntry } from '../types'
import {
  checkSessionBudget,
  evaluateBudgetTransition,
  getSessionBudgetRung,
  readSessionBudgetUsd,
  resetBudgetState,
  severityForRung,
} from '../hooks/budget'
import type { BudgetNotifyOpts } from '../hooks/budget'
import { notifyToast, resetToastPolicy } from '../hooks/toast'
import { CWD, makePlan, settle, wire } from './support'

const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

test('evaluateBudgetTransition climbs 0 -> 50 -> 75 -> 90 -> 100 with exact Arc-calm messages', () => {
  const below = evaluateBudgetTransition(2.49, 5, 0)
  expect(below).toEqual({
    rung: 0,
    level: 'ok',
    pct: 49.8,
    isRaised: false,
    message: null,
  })

  const r50 = evaluateBudgetTransition(2.5, 5, 0)
  expect(r50).toEqual({
    rung: 50,
    level: 'info',
    pct: 50,
    isRaised: true,
    message: 'Session budget 50%: $2.50 / $5.00',
  })

  const r75 = evaluateBudgetTransition(3.75, 5, 50)
  expect(r75).toEqual({
    rung: 75,
    level: 'warn',
    pct: 75,
    isRaised: true,
    message: 'Session budget 75% (warn): $3.75 / $5.00',
  })

  const r90 = evaluateBudgetTransition(4.5, 5, 75)
  expect(r90).toEqual({
    rung: 90,
    level: 'crit',
    pct: 90,
    isRaised: true,
    message: 'Session budget 90% (crit): $4.50 / $5.00',
  })

  const r100 = evaluateBudgetTransition(5.0, 5, 90)
  expect(r100).toEqual({
    rung: 100,
    level: 'stop',
    pct: 100,
    isRaised: true,
    message: 'Session budget 100% reached: $5.00 / $5.00 — consider wrapping up or raising sessionBudgetUsd',
  })
})

test('evaluateBudgetTransition handles jump transitions, same-rung silence, and invalid inputs fail-open', () => {
  // Jump 0 -> 90 emits once at 90 without back-filling 50 or 75
  const jump90 = evaluateBudgetTransition(4.6, 5, 0)
  expect(jump90.rung).toBe(90)
  expect(jump90.level).toBe('crit')
  expect(jump90.isRaised).toBe(true)
  expect(jump90.message).toBe('Session budget 90% (crit): $4.60 / $5.00')

  // Same rung or lower does not re-fire
  const same75 = evaluateBudgetTransition(4.49, 5, 75)
  expect(same75.rung).toBe(75)
  expect(same75.level).toBe('warn')
  expect(same75.isRaised).toBe(false)
  expect(same75.message).toBeNull()

  const over100Again = evaluateBudgetTransition(8.0, 5, 100)
  expect(over100Again.rung).toBe(100)
  expect(over100Again.level).toBe('stop')
  expect(over100Again.isRaised).toBe(false)
  expect(over100Again.message).toBeNull()

  // Invalid / disabled budgets and spends fail-open
  expect(evaluateBudgetTransition(10, 0, 0)).toEqual({ rung: 0, level: 'ok', pct: 0, isRaised: false, message: null })
  expect(evaluateBudgetTransition(10, -5, 0)).toEqual({ rung: 0, level: 'ok', pct: 0, isRaised: false, message: null })
  expect(evaluateBudgetTransition(10, Number.NaN, 0)).toEqual({ rung: 0, level: 'ok', pct: 0, isRaised: false, message: null })
  expect(evaluateBudgetTransition(Number.NaN, 5, 50)).toEqual({ rung: 50, level: 'ok', pct: 0, isRaised: false, message: null })
  expect(evaluateBudgetTransition(-1, 5, 0)).toEqual({ rung: 0, level: 'ok', pct: 0, isRaised: false, message: null })

  expect(readSessionBudgetUsd({ sessionBudgetUsd: 5 })).toBe(5)
  expect(readSessionBudgetUsd({ sessionBudgetUsd: '7.5' })).toBe(7.5)
  expect(readSessionBudgetUsd({ sessionBudgetUsd: 0 })).toBe(0)
  expect(readSessionBudgetUsd({ sessionBudgetUsd: -2 })).toBe(0)
  expect(readSessionBudgetUsd({ sessionBudgetUsd: Number.NaN })).toBe(0)
  expect(readSessionBudgetUsd(undefined)).toBe(0)

  expect(severityForRung(50)).toBe('info')
  expect(severityForRung(75)).toBe('warn')
  expect(severityForRung(90)).toBe('error')
  expect(severityForRung(100)).toBe('error')
})

test('checkSessionBudget tracks highest rung, never repeats, skips back-fill on jumps, and fails open', () => {
  resetBudgetState()
  const calls: BudgetNotifyOpts[] = []
  const fakeEngine = { ui: { toast: () => undefined } } as never
  const spy = (opts: BudgetNotifyOpts) => {
    calls.push(opts)
  }

  // Disabled budget (0) stays silent
  checkSessionBudget(fakeEngine, 10, 0, spy)
  expect(calls).toHaveLength(0)
  expect(getSessionBudgetRung()).toBe(0)

  // Step through 40% (silent) -> 50% -> 60% (silent) -> 75% -> 90% -> 95% (silent) -> 100% -> 120% (silent)
  checkSessionBudget(fakeEngine, 2.0, 5, spy)
  checkSessionBudget(fakeEngine, 2.5, 5, spy)
  checkSessionBudget(fakeEngine, 3.0, 5, spy)
  checkSessionBudget(fakeEngine, 3.75, 5, spy)
  checkSessionBudget(fakeEngine, 4.5, 5, spy)
  checkSessionBudget(fakeEngine, 4.75, 5, spy)
  checkSessionBudget(fakeEngine, 5.0, 5, spy)
  checkSessionBudget(fakeEngine, 6.0, 5, spy)

  expect(calls.map(c => ({ severity: c.severity, text: c.text }))).toEqual([
    { severity: 'info', text: 'Session budget 50%: $2.50 / $5.00' },
    { severity: 'warn', text: 'Session budget 75% (warn): $3.75 / $5.00' },
    { severity: 'error', text: 'Session budget 90% (crit): $4.50 / $5.00' },
    {
      severity: 'error',
      text: 'Session budget 100% reached: $5.00 / $5.00 — consider wrapping up or raising sessionBudgetUsd',
    },
  ])
  expect(getSessionBudgetRung()).toBe(100)

  // Reset allows fresh session jump 0 -> 90 (single emit, no 50/75 back-fill)
  resetBudgetState()
  calls.length = 0
  checkSessionBudget(fakeEngine, 4.5, 5, spy)
  expect(calls).toHaveLength(1)
  expect(calls[0]?.text).toBe('Session budget 90% (crit): $4.50 / $5.00')
  expect(calls[0]?.severity).toBe('error')

  // Throwing notifyFn never throws out of checkSessionBudget
  resetBudgetState()
  expect(() =>
    checkSessionBudget(fakeEngine, 2.5, 5, () => {
      throw new Error('toast sink down')
    }),
  ).not.toThrow()
  resetBudgetState()
})

test('checkSessionBudget keeps a rung pending for retry when delivery throws, rejects, or returns false', async () => {
  resetBudgetState()
  resetToastPolicy()
  const fakeEngine = { ui: { toast: () => undefined } } as never
  const delivered: string[] = []

  let syncAttempts = 0
  const flakySync = (opts: BudgetNotifyOpts) => {
    syncAttempts += 1
    if (syncAttempts === 1) throw new Error('toast sink down')
    delivered.push(opts.text)
  }
  checkSessionBudget(fakeEngine, 2.5, 5, flakySync)
  expect(getSessionBudgetRung()).toBe(0)
  checkSessionBudget(fakeEngine, 2.5, 5, flakySync)
  expect(delivered).toEqual(['Session budget 50%: $2.50 / $5.00'])
  expect(getSessionBudgetRung()).toBe(50)

  resetBudgetState()
  delivered.length = 0
  let asyncAttempts = 0
  const flakyAsync = async (opts: BudgetNotifyOpts) => {
    asyncAttempts += 1
    if (asyncAttempts === 1) throw new Error('toast sink down')
    delivered.push(opts.text)
  }
  checkSessionBudget(fakeEngine, 2.5, 5, flakyAsync)
  await settle()
  expect(getSessionBudgetRung()).toBe(0)
  checkSessionBudget(fakeEngine, 2.5, 5, flakyAsync)
  await settle()
  expect(delivered).toEqual(['Session budget 50%: $2.50 / $5.00'])
  expect(getSessionBudgetRung()).toBe(50)

  resetBudgetState()
  resetToastPolicy()
  delivered.length = 0
  let sinkAttempts = 0
  const flakyEngine = {
    ui: {
      toast: (text: string) => {
        sinkAttempts += 1
        if (sinkAttempts === 1) throw new Error('toast sink down')
        delivered.push(text)
      },
    },
  }
  const send = (opts: BudgetNotifyOpts) => notifyToast(flakyEngine as never, opts)
  checkSessionBudget(flakyEngine as never, 2.5, 5, send)
  expect(getSessionBudgetRung()).toBe(0)
  checkSessionBudget(flakyEngine as never, 2.5, 5, send)
  expect(delivered).toEqual(['Session budget 50%: $2.50 / $5.00'])
  expect(getSessionBudgetRung()).toBe(50)

  resetBudgetState()
  delivered.length = 0
  let refusals = 0
  const refusingAsync = async (opts: BudgetNotifyOpts) => {
    refusals += 1
    if (refusals === 1) return false
    delivered.push(opts.text)
    return true
  }
  checkSessionBudget(fakeEngine, 2.5, 5, refusingAsync)
  await settle()
  expect(getSessionBudgetRung()).toBe(0)
  checkSessionBudget(fakeEngine, 2.5, 5, refusingAsync)
  await settle()
  expect(delivered).toEqual(['Session budget 50%: $2.50 / $5.00'])
  expect(getSessionBudgetRung()).toBe(50)

  resetBudgetState()
  resetToastPolicy()
})

test('checkSessionBudget records a rung whose toast the policy suppresses', () => {
  const emitted: string[] = []
  const fakeEngine = { ui: { toast: (text: string) => { emitted.push(text) } } }
  for (const mode of ['off', 'important'] as const) {
    resetBudgetState()
    resetToastPolicy({ toastMode: mode })
    checkSessionBudget(fakeEngine as never, 2.5, 5, undefined, { mode })
    expect(getSessionBudgetRung()).toBe(50)
  }
  expect(emitted).toEqual([])
  resetBudgetState()
  resetToastPolicy()
})

test('checkSessionBudget + notifyToast respects toastMode all, important, and off', () => {
  const emitted: string[] = []
  const fakeEngine = {
    ui: {
      toast: (text: string) => {
        emitted.push(text)
      },
    },
  }

  // toastMode: 'important' suppresses 50% (info), fires 75% (warn), 90% (error), 100% (error)
  resetBudgetState()
  resetToastPolicy({ toastMode: 'important' })
  const send = (opts: BudgetNotifyOpts) => notifyToast(fakeEngine as never, opts)
  checkSessionBudget(fakeEngine as never, 2.5, 5, send, { mode: 'important' })
  checkSessionBudget(fakeEngine as never, 3.75, 5, send, { mode: 'important' })
  checkSessionBudget(fakeEngine as never, 4.5, 5, send, { mode: 'important' })
  checkSessionBudget(fakeEngine as never, 5.0, 5, send, { mode: 'important' })
  expect(emitted).toEqual([
    'Session budget 75% (warn): $3.75 / $5.00',
    'Session budget 90% (crit): $4.50 / $5.00',
    'Session budget 100% reached: $5.00 / $5.00 — consider wrapping up or raising sessionBudgetUsd',
  ])

  // toastMode: 'off' suppresses every rung
  emitted.length = 0
  resetBudgetState()
  resetToastPolicy({ toastMode: 'off' })
  checkSessionBudget(fakeEngine as never, 2.5, 5, send, { mode: 'off' })
  checkSessionBudget(fakeEngine as never, 3.75, 5, send, { mode: 'off' })
  checkSessionBudget(fakeEngine as never, 4.5, 5, send, { mode: 'off' })
  checkSessionBudget(fakeEngine as never, 5.0, 5, send, { mode: 'off' })
  expect(emitted).toEqual([])

  resetBudgetState()
  resetToastPolicy()
})

test('plugin integration: sessionBudgetUsd=0 stays silent and adds zero usage IPCs on turn.complete', { options: { sessionBudgetUsd: 0 } }, async ($, on) => {
  const seen = wire(on)
  await start($)
  const usageBefore = seen.usageCalls.length

  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 50 }, changed: ['cost'] } as never)
  await $.turn.complete({ answer: 'ok', durationMs: 10, isAborted: false, turnId: 't-1', reason: 'answer' } as never)

  expect(seen.toasts).toEqual([])
  expect(seen.usageCalls.length).toBe(usageBefore)
})

test('plugin integration: session.measure emits rising-rung budget alerts and resets across sessions', { options: { sessionBudgetUsd: 5 } }, async ($, on) => {
  const seen = wire(on)
  await start($)

  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 1.5 }, changed: ['cost'] } as never)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 2.5 }, changed: ['cost'] } as never)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 3.1 }, changed: ['cost'] } as never)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 4.5 }, changed: ['cost'] } as never)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 4.9 }, changed: ['cost'] } as never)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 5.25 }, changed: ['cost'] } as never)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 6.0 }, changed: ['cost'] } as never)

  expect(seen.toasts).toEqual([
    'Session budget 50%: $2.50 / $5.00',
    'Session budget 90% (crit): $4.50 / $5.00',
    'Session budget 100% reached: $5.25 / $5.00 — consider wrapping up or raising sessionBudgetUsd',
  ])

  // Ending and restarting session resets rung state cleanly
  await $.session.end({ reason: 'clear', sessionId: 'sess-1' } as never)
  seen.toasts.length = 0
  await start($)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 2.5 }, changed: ['cost'] } as never)
  expect(seen.toasts).toEqual(['Session budget 50%: $2.50 / $5.00'])
})

test('plugin integration: toastMode=important suppresses 50% budget toast and emits >=75% via turn.complete fallback', { options: { sessionBudgetUsd: 4, toastMode: 'important' } }, async ($, on) => {
  const seen = wire(((event: string, ...rest: unknown[]) => {
    if (event === 'session.usage') return
    return (on as (...args: unknown[]) => unknown)(event, ...rest)
  }) as typeof on)
  let currentCostUsd = 2.0
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: {},
      rateLimits: [],
      cost: { usd: currentCostUsd },
    },
  }) as never)

  await start($)

  // 50% -> info -> suppressed under toastMode: 'important'
  await $.turn.complete({ answer: 'a', durationMs: 10, isAborted: false, turnId: 't-1', reason: 'answer' } as never)
  expect(seen.toasts).toEqual([])

  // 75% -> warn -> emitted once (subsequent session.measure at same cost does not duplicate)
  currentCostUsd = 3.0
  await $.turn.complete({ answer: 'b', durationMs: 10, isAborted: false, turnId: 't-2', reason: 'answer' } as never)
  await $.session.measure({ context: {}, rateLimits: [], cost: { usd: 3.0 }, changed: ['cost'] } as never)
  expect(seen.toasts).toEqual(['Session budget 75% (warn): $3.00 / $4.00'])
})

test('plugin integration: register.tsx wires session.compact carry block and one-shot prompt.submit injection', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  let receivedInstructions: string | undefined
  on('session.compact', (_$, e) => {
    receivedInstructions = e.instructions
    return { messages: [{ role: 'user', text: 'summary', toolUses: [] }] }
  })

  await start($)
  await makePlan($, { objective: 'Harden budget alerts', tasks: [{ title: 'Verify compact carry' }] })

  await $.session.compact({
    trigger: 'manual',
    messages: [{ role: 'user', text: 'earlier turn', toolUses: [] }],
    instructions: 'Keep open work',
  })
  expect(receivedInstructions).toContain('Keep open work')
  expect(receivedInstructions).toContain('Harden budget alerts')

  // Slash command preserves armed carry without injecting or consuming it
  await $.prompt.submit({ text: '/harness wait', origin: { kind: 'composer' } } as never)
  expect(seen.promptContext[seen.promptContext.length - 1]!.join('\n')).not.toContain('<jev_compact_carry>')

  // First real prompt receives the one-shot carry block
  await $.prompt.submit({ text: 'continue the task', origin: { kind: 'composer' } } as never)
  const firstCtx = seen.promptContext[seen.promptContext.length - 1]!.join('\n')
  expect(firstCtx).toContain('<jev_compact_carry>')
  expect(firstCtx).toContain('Harden budget alerts')

  // Second real prompt does NOT repeat the carry block
  await $.prompt.submit({ text: 'another prompt', origin: { kind: 'composer' } } as never)
  const secondCtx = seen.promptContext[seen.promptContext.length - 1]!.join('\n')
  expect(secondCtx).not.toContain('<jev_compact_carry>')
})

test('plugin integration: register.tsx records Edit/Write taint paths on bash receipts and resets on turn.start', async ($, on) => {
  const seen = wire(on)
  await start($)
  await $.turn.start({ turnId: 'turn-taint-1', text: 'edit test and verify' } as never)

  await $.tool.call({ tool: 'Edit', file_path: `${CWD}/test/foo.test.ts`, old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'bun test' })

  const afterFirst = (seen.state.get('herdr-jev.evidence') as EvidenceEntry[] | undefined) ?? []
  expect(afterFirst).toHaveLength(1)
  expect(afterFirst[0]?.taints).toEqual(['edited-tests'])

  // Next main turn resets turn edit taints cleanly
  await $.turn.start({ turnId: 'turn-taint-2', text: 'clean verification' } as never)
  await $.tool.call({ tool: 'Bash', command: 'bun test' })

  const afterSecond = (seen.state.get('herdr-jev.evidence') as EvidenceEntry[] | undefined) ?? []
  expect(afterSecond).toHaveLength(2)
  expect(afterSecond[1]?.taints).toBeUndefined()
})
