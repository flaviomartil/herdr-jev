import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, SessionCompactInput, SessionCompactResult } from 'claude-code'
import type { Activity, DelegationRow, HarnessExternalRow, HarnessPlan, OddView } from '../types'
import {
  MAX_CARRY_BYTES,
  buildCompactCarryBlock,
  consumePostCompactCarry,
  handleSessionCompact,
  hasPendingCompactCarry,
  resetCompactState,
} from '../hooks/compact'
import {
  MAX_TOAST_CHARS,
  TOAST_RATE_CAP,
  TOAST_WINDOW_MS,
  configureToastPolicy,
  getToastSuppressedCount,
  normalizeToastMode,
  notifyToast,
  resetToastPolicy,
  setToastClock,
  washToastText,
} from '../hooks/toast'
import { toastFailureOnce, resetActivity } from '../hooks/activity'
import { resetDelegation } from '../hooks/delegation'
import { buildExternalPorts } from '../hooks/terminate'
import { decideWorkerTurn } from '../hooks/workers'
import { CWD, makePlan as makeEnginePlan, wire } from './support'

type MockToastCall = { text: string; options?: { timeoutMs?: number } }

function makeUiEngine(kind: 'toast' | 'none' | 'throw' | 'reject' = 'toast') {
  const calls: MockToastCall[] = []
  const sink = (text: string, options?: { timeoutMs?: number }) => {
    if (kind === 'throw') throw new Error('ui boom')
    if (kind === 'reject') return Promise.reject(new Error('async ui boom'))
    calls.push(options === undefined ? { text } : { text, options })
    return undefined
  }
  const ui = kind === 'none' ? {} : { toast: sink }
  const $ = { ui } as unknown as EngineInterface
  return { $, calls }
}

function makePlan(states: Array<'proposed' | 'running' | 'review' | 'done' | 'approved' | 'verified' | 'needs_you' | 'failed'>): HarnessPlan {
  return {
    objective: 'Ship 0.8.3 quick wins cleanly',
    advisorModel: 'claude-opus-5-5',
    roles: {},
    tasks: states.map((state, idx) => ({
      id: `T${idx + 1}`,
      title: `Task ${idx + 1} (${state})`,
      role: 'implementer',
      writes: true,
      model: 'claude-sonnet-5-5',
      effort: 'high',
      reason: 'work',
      deps: [],
      paths: [],
      checks: [],
      state,
      review: true,
      reviewModel: 'claude-opus-5-5',
      toolCount: 0,
      ...(state === 'needs_you' ? { note: 'Need confirmation on API shape' } : {}),
    })),
  }
}

// ---------------------------------------------------------------------------
// Quick Win #3: Centralized Toast Policy
// ---------------------------------------------------------------------------

test('toast: normalizeToastMode accepts all/important/off and defaults to all', () => {
  expect(normalizeToastMode('all')).toBe('all')
  expect(normalizeToastMode('IMPORTANT')).toBe('important')
  expect(normalizeToastMode('  off  ')).toBe('off')
  expect(normalizeToastMode('')).toBe('all')
  expect(normalizeToastMode('verbose')).toBe('all')
  expect(normalizeToastMode(undefined)).toBe('all')
  expect(normalizeToastMode(null)).toBe('all')
  expect(normalizeToastMode(42)).toBe('all')
})

test('toast: washToastText redacts secrets, strips ANSI/OSC/DCS/bidi, collapses home paths, and caps length <= 220', () => {
  const fakeAnthropic = ['s', 'k-ant-secretvalue12345678'].join('')
  const fakeGhp = ['g', 'hp_abcdef1234567890'].join('')
  const fakeBearer = `${['Bea', 'rer'].join('')} ${['e', 'yJhbGciOiJIUzI1NiJ9'].join('')}.eyJzdWIiOiIxMjM0NSJ9.sig987654321`
  const fakeUrl = ['https://dev', ':', 's3cr3tpw@db.internal/app'].join('')
  const raw = [
    '\x1b[31mError\x1b[0m',
    '\x1b]0;window-title\x07',
    '\x1bP1$rpayload\x1b\\',
    '\u202e\u200f\u2066in\ufeff',
    '/home/alice/projects/app/index.ts',
    'and /Users/bob/repo',
    'keep https://example.com/home/docs',
    `${fakeAnthropic} ${fakeGhp} ${fakeBearer} ${fakeUrl}`,
    'line\n\tbreak   spaces',
  ].join(' ')

  const washed = washToastText(raw)
  expect(washed).not.toContain('\x1b')
  expect(washed).not.toContain('window-title')
  expect(washed).not.toContain('payload')
  expect(washed).not.toContain('\u202e')
  expect(washed).not.toContain('\u200f')
  expect(washed).not.toContain('\ufeff')
  expect(washed).not.toContain('\n')
  expect(washed).not.toContain('\t')
  expect(washed).not.toContain('/home/alice')
  expect(washed).not.toContain('/Users/bob')
  expect(washed).toContain('~/projects/app/index.ts')
  expect(washed).toContain('~/repo')
  expect(washed).toContain('https://example.com/home/docs')
  expect(washed).not.toContain('secretvalue12345678')
  expect(washed).not.toContain('abcdef1234567890')
  expect(washed).not.toContain('s3cr3tpw')
  expect(washed).toContain('[REDACTED]')

  const longText = `Notice: ${'a'.repeat(400)}`
  const capped = washToastText(longText)
  expect(capped.length).toBeLessThanOrEqual(MAX_TOAST_CHARS)
  expect(capped.endsWith('…')).toBe(true)

  expect(washToastText('   \n\t\x1b[32m\x1b[0m  ')).toBe('')
})

test('toast: toastMode all, important, and off filter by severity and honor force override', () => {
  resetToastPolicy()
  const { $, calls } = makeUiEngine('toast')

  // Default mode 'all' emits every severity
  expect(notifyToast($, { source: 's1', text: 'info msg', severity: 'info' })).toBe(true)
  expect(notifyToast($, { source: 's1', text: 'success msg', severity: 'success' })).toBe(true)
  expect(notifyToast($, { source: 's1', text: 'warn msg', severity: 'warn' })).toBe(true)
  expect(notifyToast($, { source: 's1', text: 'error msg', severity: 'error' })).toBe(true)
  expect(calls).toHaveLength(4)

  // 'important' allows only warn and error
  resetToastPolicy()
  configureToastPolicy({ toastMode: 'important' })
  calls.length = 0
  expect(notifyToast($, { source: 's2', text: 'info quiet', severity: 'info' })).toBe(false)
  expect(notifyToast($, { source: 's2', text: 'success quiet', severity: 'success' })).toBe(false)
  expect(notifyToast($, { source: 's2', text: 'warn loud', severity: 'warn' })).toBe(true)
  expect(notifyToast($, { source: 's2', text: 'error loud', severity: 'error' })).toBe(true)
  expect(calls.map(c => c.text)).toEqual(['warn loud', 'error loud'])

  // 'off' suppresses everything unless force: true
  resetToastPolicy()
  calls.length = 0
  expect(notifyToast($, { source: 's3', text: 'hidden warn', severity: 'warn', mode: 'off' })).toBe(false)
  expect(notifyToast($, { source: 's3', text: 'hidden err', severity: 'error', mode: 'off' })).toBe(false)
  expect(notifyToast($, { source: 's3', text: 'forced /home/alice/x', severity: 'info', mode: 'off', force: true })).toBe(true)
  expect(calls.map(c => c.text)).toEqual(['forced ~/x'])

  // Reads toastMode from options object and configured policy
  resetToastPolicy()
  calls.length = 0
  expect(notifyToast($, { source: 's4', text: 'from opts', severity: 'info', options: { toastMode: 'important' } })).toBe(false)
  resetToastPolicy({ toastMode: 'off' })
  expect(notifyToast($, { source: 's4', text: 'from policy', severity: 'error' })).toBe(false)
  expect(calls).toHaveLength(0)
})

test('toast: 60s dedupe window suppresses duplicates per (source, dedupeKey ?? washedText) and expires at 60s', () => {
  resetToastPolicy()
  let now = 10_000
  setToastClock(() => now)
  const { $, calls } = makeUiEngine('toast')

  expect(notifyToast($, { source: 'proxies', text: 'proxy alpha restarted', ttlMs: 10_000 })).toBe(true)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toEqual({ text: 'proxy alpha restarted', options: { timeoutMs: 10_000 } })

  // Duplicate within 60s (even at +59_999ms) is suppressed
  now += TOAST_WINDOW_MS - 1
  expect(notifyToast($, { source: 'proxies', text: 'proxy alpha restarted' })).toBe(false)
  expect(calls).toHaveLength(1)

  // Different source with same text is NOT deduped
  expect(notifyToast($, { source: 'other', text: 'proxy alpha restarted' })).toBe(true)
  expect(calls).toHaveLength(2)

  // Same dedupeKey with different text is deduped within 60s
  expect(notifyToast($, { source: 'budget', text: 'Budget 50% a', dedupeKey: 'rung-50' })).toBe(true)
  expect(notifyToast($, { source: 'budget', text: 'Budget 50% b', dedupeKey: 'rung-50' })).toBe(false)
  expect(calls).toHaveLength(3)

  // At exact 60s mark from first emission, dedupe expires
  now = 10_000 + TOAST_WINDOW_MS
  expect(notifyToast($, { source: 'proxies', text: 'proxy alpha restarted' })).toBe(true)
  expect(calls).toHaveLength(4)

  // Monotonic guard: clock stepping backwards does not bypass active dedupe
  now -= 5_000
  expect(notifyToast($, { source: 'proxies', text: 'proxy alpha restarted' })).toBe(false)
  expect(calls).toHaveLength(4)
})

test('toast: per-source rate cap allows max 4 per 60s window, drops bursts cleanly, and recovers after 60s', () => {
  resetToastPolicy()
  let now = 1_000
  setToastClock(() => now)
  const { $, calls } = makeUiEngine('toast')

  // Repeating identical toast 5x only consumes 1 rate-cap slot (dedupe runs before rate cap)
  for (let i = 0; i < 5; i += 1) {
    notifyToast($, { source: 'burst', text: 'msg-1' })
  }
  expect(calls).toHaveLength(1)

  // Emit 3 more distinct messages -> reaches cap of 4
  expect(notifyToast($, { source: 'burst', text: 'msg-2' })).toBe(true)
  now += 1_000
  expect(notifyToast($, { source: 'burst', text: 'msg-3' })).toBe(true)
  now += 1_000
  expect(notifyToast($, { source: 'burst', text: 'msg-4' })).toBe(true)
  expect(calls).toHaveLength(TOAST_RATE_CAP)

  // 5th and 6th distinct messages within 60s are dropped cleanly and counted
  now += 1_000
  expect(notifyToast($, { source: 'burst', text: 'msg-5' })).toBe(false)
  expect(notifyToast($, { source: 'burst', text: 'msg-6' })).toBe(false)
  expect(calls).toHaveLength(TOAST_RATE_CAP)
  expect(getToastSuppressedCount('burst')).toBe(2)

  // Another source is completely unaffected
  expect(notifyToast($, { source: 'other-source', text: 'independent' })).toBe(true)
  expect(calls).toHaveLength(TOAST_RATE_CAP + 1)

  // Once oldest timestamp (1_000) ages past 60s, a new slot opens
  now = 1_000 + TOAST_WINDOW_MS
  expect(notifyToast($, { source: 'burst', text: 'msg-7' })).toBe(true)
  expect(calls).toHaveLength(TOAST_RATE_CAP + 2)
})

test('toast: fails open when $.ui is absent or throws/rejects', () => {
  resetToastPolicy()
  expect(notifyToast(null as unknown as EngineInterface, { source: 'x', text: 'hi' })).toBe(false)
  expect(notifyToast({} as unknown as EngineInterface, { source: 'x', text: 'hi' })).toBe(false)

  const { $: noUi } = makeUiEngine('none')
  expect(notifyToast(noUi, { source: 'x', text: 'hi' })).toBe(false)

  const { $: throwing } = makeUiEngine('throw')
  expect(notifyToast(throwing, { source: 'x', text: 'hi' })).toBe(false)

  const { $: rejecting } = makeUiEngine('reject')
  expect(notifyToast(rejecting, { source: 'x', text: 'hi' })).toBe(true)
})

test('toast: hook callers (activity, terminate, workers) route through centralized wash & policy', async () => {
  resetToastPolicy()
  resetActivity()

  const { $, calls } = makeUiEngine('toast')
  const store = new Map<string, unknown>()
  const fakeEngine = {
    ...$,
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => {
        store.set(k, v)
      },
    },
  } as unknown as EngineInterface

  // activity.toastFailureOnce washes home paths and honors toastMode 'off'
  await toastFailureOnce(fakeEngine, 'a-1', 'crashed at /home/alice/repo/app.ts')
  expect(calls).toHaveLength(1)
  expect(calls[0]!.text).toContain('Agent failed:')
  expect(calls[0]!.text).toContain('~/repo/app.ts')
  expect(calls[0]!.text).not.toContain('/home/alice')

  // terminate.buildExternalPorts().notify washes secrets + ANSI + bounds <= 220
  const fakeTok = ['s', 'k-ant-codexsecret987654321'].join('')
  const ports = buildExternalPorts(fakeEngine, 'sess-1')
  ports.notify(`\x1b[31mherdr-jev:codex stopped.\x1b[0m leaked ${fakeTok} at /Users/bob/src ${'z'.repeat(300)}`)
  expect(calls).toHaveLength(2)
  expect(calls[1]!.text).not.toContain('\x1b')
  expect(calls[1]!.text).not.toContain('codexsecret987654321')
  expect(calls[1]!.text).toContain('[REDACTED]')
  expect(calls[1]!.text).toContain('~/src')
  expect(calls[1]!.text.length).toBeLessThanOrEqual(MAX_TOAST_CHARS)

  // workers.decideWorkerTurn washes ANSI and home paths in Transition.toast
  const plan = makePlan(['running'])
  plan.tasks[0]!.title = '\x1b[33mfix /home/alice/mod\x1b[0m'
  const tr = decideWorkerTurn(plan.tasks[0]!, { answer: '', reason: 'error' })
  expect(tr.toast).toContain('fix ~/mod')
  expect(tr.toast).not.toContain('\x1b')
})

// ---------------------------------------------------------------------------
// Quick Win #2: session.compact Carry-Block + One-Shot Post-Compaction Reload
// ---------------------------------------------------------------------------

test('compact: buildCompactCarryBlock returns null for empty or all-terminal state', () => {
  expect(buildCompactCarryBlock({})).toBeNull()
  expect(
    buildCompactCarryBlock({
      plan: makePlan(['done', 'approved', 'verified']),
      delegations: [
        { id: 'd1', worker: 'codex', model: 'gpt-6-luna', effort: 'high', class: 'fix', state: 'done', task: 'finished' },
      ],
      activity: {
        a1: {
          id: 'a1',
          startedAt: 1,
          updatedAt: 2,
          endedAt: 3,
          steps: 1,
          toolCount: 1,
          tools: {},
          line: 'done',
          snippet: '',
          log: [],
          percent: 100,
          stepDone: 1,
          stepTotal: 1,
          tokens: 0,
          attempt: null,
          phase: 'done',
          end: 'done',
        },
      },
      external: {
        e1: { agentId: 'e1', client: 'codex', model: 'gpt-6-luna', status: 'done', startedAt: 1, lastLine: 'ok' },
      },
      odd: { repo: 'demo', current: null, features: [{ name: 'old', path: '/tmp/old.md', done: 3, total: 3, percent: 100 }], phase: null },
      routing: { pins: {}, overrides: {} },
    }),
  ).toBeNull()
})

test('compact: buildCompactCarryBlock summarizes active tasks, delegations/workers, ODD feature, and routing pins with secret/ANSI wash', () => {
  const fakeSk = ['s', 'k-ant-carrysecret12345678'].join('')
  const plan = makePlan(['done', 'running', 'needs_you'])
  plan.objective = `\x1b[32mDeploy\x1b[0m with ${fakeSk} in /home/alice/app`

  const delegations: DelegationRow[] = [
    {
      id: 'run-1',
      worker: 'codex',
      model: 'gpt-6-luna',
      effort: 'high',
      class: 'implement',
      state: 'running',
      task: 'Write parser tests in /Users/bob/app',
    },
    {
      id: 'run-done',
      worker: 'claude-subagent',
      model: 'haiku',
      effort: 'xhigh',
      class: 'explore',
      state: 'done',
      task: 'already finished',
    },
  ]

  const activity: Record<string, Activity> = {
    'run-1': {
      id: 'run-1',
      startedAt: 1,
      updatedAt: 2,
      endedAt: null,
      steps: 2,
      toolCount: 3,
      tools: {},
      line: 'Running bun test',
      snippet: '',
      log: [],
      percent: 50,
      stepDone: 1,
      stepTotal: 2,
      tokens: 100,
      attempt: 1,
      phase: 'running',
      end: null,
    },
    'sub-extra': {
      id: 'sub-extra',
      startedAt: 1,
      updatedAt: 2,
      endedAt: null,
      steps: 1,
      toolCount: 1,
      tools: {},
      line: 'Checking diff',
      snippet: '',
      log: [],
      percent: 75,
      stepDone: null,
      stepTotal: null,
      tokens: 0,
      attempt: null,
      phase: null,
      end: null,
      model: 'opus',
      title: 'Independent reviewer',
    },
  }

  const external: Record<string, HarnessExternalRow> = {
    'ext-1': {
      agentId: 'ext-1',
      client: 'codex',
      model: 'gpt-6.2-sol',
      status: 'running',
      startedAt: 1,
      lastLine: 'Applying patch',
    },
  }

  const odd: OddView = {
    repo: 'herdr-jev',
    current: 'toast-policy',
    features: [{ name: 'toast-policy', path: '/home/alice/.local/share/odd/toast-policy.md', done: 2, total: 5, percent: 40 }],
    phase: 'implement',
  }

  const carry = buildCompactCarryBlock({
    plan,
    delegations,
    activity,
    external,
    odd,
    pins: {
      'claude.reviewer': { client: 'codex', model: 'gpt-6.2-sol', effort: 'high', fallback: 'strict' },
    },
  })

  expect(carry).not.toBeNull()
  const text = carry!
  expect(text).toContain('Active /jev plan:')
  expect(text).toContain('(1/3 done)')
  expect(text).toContain('T2 [running]')
  expect(text).toContain('T3 [needs_you]')
  expect(text).not.toContain('T1 [done]')
  expect(text).toContain('run-1 [running] codex/gpt-6-luna (high)')
  expect(text).not.toContain('run-done')
  expect(text).toContain('ext-1 [running] codex/gpt-6.2-sol')
  expect(text).toContain('sub-extra [running] opus Independent reviewer')
  expect(text).toContain('Active ODD feature: toast-policy (2/5, 40%) [implement]')
  expect(text).toContain('~/.local/share/odd/toast-policy.md')
  expect(text).toContain('Routing pins: claude.reviewer=codex/gpt-6.2-sol(high)[strict]')
  expect(text).not.toContain('\x1b')
  expect(text).not.toContain('carrysecret12345678')
  expect(text).toContain('[REDACTED]')
  expect(text).not.toContain('/home/alice')
  expect(text).not.toContain('/Users/bob')
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_CARRY_BYTES)
})

test('compact: buildCompactCarryBlock strictly enforces <= 2048 UTF-8 bytes including multibyte/emoji text', () => {
  const plan = makePlan(['running', 'running', 'running', 'running', 'running', 'running', 'running', 'running', 'running', 'running'])
  plan.objective = `🔥ção ${'🚀é'.repeat(200)}`
  for (const t of plan.tasks) {
    t.title = `Implementar validação 🚀 ${'çãõé'.repeat(80)}`
    t.note = `Nota importante ${'🔥'.repeat(50)}`
  }
  const delegations: DelegationRow[] = Array.from({ length: 10 }, (_, i) => ({
    id: `del-${i}`,
    worker: 'codex',
    model: 'gpt-6.2-astra',
    effort: 'max',
    class: 'implement',
    state: 'running',
    task: `Tarefa longa com acentos e emoji 🎯 ${'áéíóú'.repeat(50)}`,
  }))
  const pins = Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [
      `role-${i}`,
      { client: 'codex' as const, model: `gpt-6-${i}-very-long-model-name`, effort: 'xhigh' as const, fallback: 'strict' as const },
    ]),
  )

  const carry = buildCompactCarryBlock({ plan, delegations, pins })
  expect(carry).not.toBeNull()
  const bytes = new TextEncoder().encode(carry!).length
  expect(bytes).toBeLessThanOrEqual(MAX_CARRY_BYTES)
  // Ensure no dangling lone UTF-16 high surrogate at truncation point
  expect(carry!).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
})

test('compact: handleSessionCompact passes through untouched on empty state and does not arm carry', async () => {
  resetCompactState()
  const stateMap = new Map<string, unknown>()
  const fakeEngine = {
    state: {
      get: async (ref: { plugin: string; key: string }) => {
        const val = stateMap.get(`${ref.plugin}.${ref.key}`)
        return val === undefined ? undefined : { value: val, version: 1 }
      },
    },
    env: { get: async () => undefined },
    fs: { read: async () => '' },
  } as unknown as EngineInterface

  const input: SessionCompactInput = { trigger: 'manual', instructions: 'keep decisions', messages: [] }
  let seenInput: SessionCompactInput | null = null
  const out = await handleSessionCompact(fakeEngine, input, async e => {
    seenInput = e
    return { messages: [] }
  })

  expect(out).toEqual({ messages: [] })
  expect(seenInput).toBe(input)
  expect(hasPendingCompactCarry()).toBe(false)
  expect(consumePostCompactCarry('continue the work')).toBeNull()
})

test('compact: handleSessionCompact rewrites instructions, respects skip/precompute/agentId, and consumePostCompactCarry is one-shot skipping slash commands', async () => {
  resetCompactState()
  const plan = makePlan(['running', 'proposed'])
  const stateMap = new Map<string, unknown>([
    ['herdr-jev.plan', plan],
    ['herdr-jev.odd', { shape: 'odd-1', value: { repo: 'demo', current: 'auth', features: [{ name: 'auth', path: '/tmp/auth.md', done: 1, total: 3, percent: 33 }], phase: 'implement' } }],
  ])
  const fakeEngine = {
    state: {
      get: async (ref: { plugin: string; key: string }) => {
        const val = stateMap.get(`${ref.plugin}.${ref.key}`)
        return val === undefined ? undefined : { value: val, version: 1 }
      },
    },
    env: { get: async () => undefined },
    fs: { read: async () => '' },
  } as unknown as EngineInterface

  // 1. Subagent compaction passes through untouched and does NOT arm
  let subSeen: SessionCompactInput | null = null
  await handleSessionCompact(
    fakeEngine,
    { trigger: 'auto', agentId: 'sub-42', instructions: 'sub', messages: [] },
    async e => {
      subSeen = e
      return { messages: [] }
    },
  )
  expect(subSeen!.instructions).toBe('sub')
  expect(hasPendingCompactCarry()).toBe(false)

  // 2. Vetoed compaction ({ skip }) rewrites instructions on way down, does NOT arm carry
  let skipSeen: SessionCompactInput | null = null
  const skippedRes = await handleSessionCompact(
    fakeEngine,
    { trigger: 'manual', instructions: 'focus on API', messages: [] },
    async (e): Promise<SessionCompactResult> => {
      skipSeen = e
      return { skip: 'user cancelled' }
    },
  )
  expect(skippedRes).toEqual({ skip: 'user cancelled' })
  expect(skipSeen!.instructions).toContain('focus on API')
  expect(skipSeen!.instructions).toContain('Active /jev plan:')
  expect(skipSeen!.instructions).toContain('Active ODD feature: auth')
  expect(hasPendingCompactCarry()).toBe(false)
  expect(consumePostCompactCarry('next prompt')).toBeNull()

  // 3. Precompute trigger rewrites instructions for summary prep, does NOT arm carry yet
  let preSeen: SessionCompactInput | null = null
  await handleSessionCompact(
    fakeEngine,
    { trigger: 'precompute', messages: [] },
    async e => {
      preSeen = e
      return { messages: [] }
    },
  )
  expect(preSeen!.instructions).toContain('Active /jev plan:')
  expect(hasPendingCompactCarry()).toBe(false)

  // 4. Real compaction ('auto') rewrites instructions and arms one-shot carry
  let autoSeen: SessionCompactInput | null = null
  const compacted = await handleSessionCompact(
    fakeEngine,
    { trigger: 'auto', instructions: 'keep tests', messages: [] },
    async e => {
      autoSeen = e
      return { messages: [], tokensBefore: 90_000, tokensAfter: 12_000 }
    },
  )
  expect(compacted.skip).toBeUndefined()
  expect(autoSeen!.trigger).toBe('auto')
  expect(autoSeen!.instructions).toContain('keep tests')
  expect(autoSeen!.instructions).toContain('T1 [running]')
  expect(hasPendingCompactCarry()).toBe(true)

  // Slash commands and blank prompts do NOT consume armed carry
  expect(consumePostCompactCarry('/jev')).toBeNull()
  expect(consumePostCompactCarry('   /compact again')).toBeNull()
  expect(consumePostCompactCarry('   ')).toBeNull()
  expect(hasPendingCompactCarry()).toBe(true)

  // First real user prompt consumes carry once wrapped in <jev_compact_carry>
  const injected = consumePostCompactCarry('continue implementing the tests')
  expect(injected).not.toBeNull()
  expect(injected!.startsWith('<jev_compact_carry>\n')).toBe(true)
  expect(injected!.endsWith('\n</jev_compact_carry>')).toBe(true)
  expect(injected).toContain('T1 [running]')
  expect(injected).toContain('Active ODD feature: auth')
  expect(hasPendingCompactCarry()).toBe(false)

  // Subsequent user prompt gets null (strictly one-shot)
  expect(consumePostCompactCarry('what is next?')).toBeNull()
})

test('compact: resetCompactState clears armed carry and handleSessionCompact fails open on state errors', async () => {
  resetCompactState()
  const throwingEngine = {
    state: {
      get: async () => {
        throw new Error('store offline')
      },
    },
    env: { get: async () => undefined },
    fs: { read: async () => '' },
  } as unknown as EngineInterface

  const input: SessionCompactInput = { trigger: 'manual', messages: [] }
  let passed: SessionCompactInput | null = null
  const res = await handleSessionCompact(throwingEngine, input, async e => {
    passed = e
    return { messages: [] }
  })
  expect(res).toEqual({ messages: [] })
  expect(passed).toBe(input)
  expect(hasPendingCompactCarry()).toBe(false)

  // Verify resetCompactState disarms armed carry
  const planEngine = {
    state: {
      get: async (ref: { plugin: string; key: string }) =>
        ref.key === 'plan' ? { value: makePlan(['running']), version: 1 } : undefined,
    },
    env: { get: async () => undefined },
    fs: { read: async () => '' },
  } as unknown as EngineInterface

  await handleSessionCompact(planEngine, { trigger: 'manual', messages: [] }, async () => ({ messages: [] }))
  expect(hasPendingCompactCarry()).toBe(true)
  resetCompactState()
  expect(hasPendingCompactCarry()).toBe(false)
  expect(consumePostCompactCarry('hello')).toBeNull()
})

test('integration: session.compact rewrites instructions and prompt.submit injects one-shot carry block skipping slash commands', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  const compactSeen: SessionCompactInput[] = []
  on('session.compact', (_$, e) => {
    compactSeen.push(e)
    return { messages: [{ role: 'assistant', text: 'compacted summary', toolUses: [] }] }
  })

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makeEnginePlan($, { objective: 'Build carry block', tasks: [{ title: 'Implement compact hook' }] })

  await $.session.compact({
    trigger: 'manual',
    instructions: 'keep decisions',
    messages: [{ role: 'user', text: 'working on compact hook', toolUses: [] }],
  })
  expect(compactSeen).toHaveLength(1)
  expect(compactSeen[0]!.instructions).toContain('keep decisions')
  expect(compactSeen[0]!.instructions).toContain('Active /jev plan: Build carry block')
  expect(compactSeen[0]!.instructions).toContain('Implement compact hook')

  // Slash command skips carry without consuming it
  await $.prompt.submit({ text: '/jev', origin: { kind: 'composer' } } as never)
  expect(seen.promptContext.at(-1)?.some(c => c.includes('<jev_compact_carry>'))).toBe(false)

  // First real user prompt receives <jev_compact_carry> once
  await $.prompt.submit({ text: 'continue the implementation', origin: { kind: 'composer' } } as never)
  const firstCtx = seen.promptContext.at(-1) ?? []
  expect(firstCtx.some(c => c.includes('<jev_compact_carry>') && c.includes('Implement compact hook'))).toBe(true)

  // Second real user prompt does NOT receive it again (strictly one-shot)
  await $.prompt.submit({ text: 'now check status', origin: { kind: 'composer' } } as never)
  expect(seen.promptContext.at(-1)?.some(c => c.includes('<jev_compact_carry>'))).toBe(false)
})

test('integration: delegation Haiku brief warning toast honors toastMode off', { options: { delegation: true, toastMode: 'off' } }, async ($, on) => {
  resetDelegation()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const warnBrief = `Passo 0: seguir skills aplicaveis.\n\nFind config: ${'d'.repeat(160_000)}`
  await $.agent.spawn({ subagentType: 'herdr-jev:haiku-xhigh', model: 'haiku', prompt: warnBrief, description: 'find config' } as never)
  expect(seen.toasts).toEqual([])
})
