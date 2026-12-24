import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetDelegation } from '../hooks/delegation'
import { resetModPane } from '../hooks/mod-pane'
import {
  HOSTED_CHECK_MS,
  HOSTED_TTL_MS,
  PLAN_BLOCK_MAX,
  PLAN_LINGER_MS,
  isOpenPlan,
  nextFadeAt,
  parsePlans,
  planBlockLayout,
  planLook,
  planMoreText,
  planProgress,
  planRowBudget,
  resetPlanHosting,
  schedulePlanFade,
  stageLine,
  visiblePlans,
} from '../hooks/pane-plans'
import type { PlanView } from '../hooks/pane-plans'
import { PROGRESS_BAR_MAX, PROGRESS_BAR_MIN, progressLayout } from '../hooks/pane-swarm-grid'
import { clampLines } from '../hooks/pane-text'
import { CWD, makePlan, mountJevPane, wire } from './support'

const NOW = 1_000_000

const step = (title: string, status: string, substeps: unknown[] = []) => ({ title, status, substeps })

const rawPlan = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Plan ${id}`,
  kind: 'plan',
  state: 'running',
  note: null,
  startedAt: NOW - 60_000,
  stages: [
    { name: 'Research', steps: [step('Read the code', 'done'), step('Map the callers', 'done')] },
    { name: 'Build', steps: [step('Write the module', 'active', [{ title: 'Types', status: 'done' }, { title: 'Render', status: 'active' }]), step('Wire the pane', 'pending')] },
    { name: 'Verify', steps: [step('Run the tests', 'pending')] },
  ],
  ...over,
})

const view = (over: Partial<PlanView> = {}): PlanView => ({
  id: 'p1',
  title: 'Plan',
  kind: 'plan',
  state: 'running',
  note: null,
  startedAt: NOW - 1000,
  endedAt: null,
  stages: [],
  ...over,
})

function setup(on: Parameters<typeof wire>[0], plans: { value: unknown }) {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  on('fs.read', () => ({ value: '' }))
  on('state.get', { plugin: 'plan-progress', key: 'plans' } as never, () => ({ value: { value: plans.value, version: 1 } }) as never)
  return seen
}

async function startPane($: Engine, on: Parameters<typeof wire>[0], plans: unknown[]) {
  const seen = setup(on, { value: plans })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  return seen
}

const runJev = ($: Engine, args: string) =>
  $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)

const jevUi = mountJevPane

test('parsePlans keeps only well-formed plans and normalises what is left', () => {
  expect(parsePlans(undefined)).toEqual([])
  expect(parsePlans(null)).toEqual([])
  expect(parsePlans('plans')).toEqual([])
  expect(parsePlans(42)).toEqual([])
  expect(parsePlans({ id: 'a' })).toEqual([])
  expect(parsePlans([])).toEqual([])
  expect(parsePlans([null, 7, 'x', [], true])).toEqual([])

  const parsed = parsePlans([
    rawPlan('a'),
    rawPlan('a', { title: 'duplicate id' }),
    {
      id: 'b',
      title: 'Odd one',
      state: 'weird',
      kind: 'other',
      note: 12,
      startedAt: 'now',
      endedAt: Number.NaN,
      stages: [
        null,
        { name: 5, steps: 'nope' },
        { name: 'S', steps: [null, { title: '' }, { title: 'ok', status: 'bogus', substeps: 'nope' }, { title: 'failed one', status: 'failed' }] },
      ],
    },
    { stages: [{ name: 'only stage', steps: [step('t', 'done')] }] },
  ])
  expect(parsed.map(plan => plan.id)).toEqual(['a', 'b', 'plan-3'])
  expect(parsed[0]?.title).toBe('Plan a')
  expect(parsed[1]).toMatchObject({ title: 'Odd one', state: 'running', kind: 'plan', note: null, startedAt: 0, endedAt: null })
  expect(parsed[1]?.stages.map(stage => stage.name)).toEqual(['Stage 1', 'S'])
  expect(parsed[1]?.stages[0]?.steps).toEqual([])
  expect(parsed[1]?.stages[1]?.steps).toEqual([
    { title: 'ok', status: 'pending', substeps: [] },
    { title: 'failed one', status: 'error', substeps: [] },
  ])
  expect(parsed[2]).toMatchObject({ id: 'plan-3', title: 'Untitled' })
})

test('parsePlans strips control sequences, redacts secrets and bounds sizes', () => {
  const secret = ['sk', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('-')
  const [plan] = parsePlans([
    rawPlan('x', {
      title: '\u001b[31mred\u001b[0m\u0007 title\u202e with  spaces\nand lines',
      note: `token ${secret} leaked`,
      stages: [{ name: 'S', steps: Array.from({ length: 200 }, (_, i) => step(`step ${i}`, 'pending')) }],
    }),
  ])
  expect(plan?.title).toBe('red title with spaces and lines')
  expect(plan?.note).not.toContain(secret)
  expect(plan?.stages[0]?.steps.length).toBeLessThanOrEqual(64)
  const many = parsePlans(Array.from({ length: 100 }, (_, i) => rawPlan(`p${i}`)))
  expect(many.length).toBeLessThanOrEqual(32)
  expect(parsePlans([rawPlan('long', { title: 'x'.repeat(500) })])[0]?.title.length).toBeLessThanOrEqual(120)
})

test('planProgress reports stage, active step and percentage from the steps', () => {
  const [plan] = parsePlans([rawPlan('a')])
  const progress = planProgress(plan as PlanView)
  expect(progress).toMatchObject({ total: 5, done: 2, percent: 40, stageIndex: 2, stageCount: 3, stageName: 'Build', active: 'Write the module › Render', activeStatus: 'active' })
  expect(stageLine(progress)).toBe('Stage 2/3 · Build')

  expect(planProgress(view())).toMatchObject({ total: 0, done: 0, percent: 0, stageIndex: 0, stageCount: 0, active: null })
  expect(stageLine(planProgress(view()))).toBeNull()

  const finished = parsePlans([rawPlan('d', { state: 'done', endedAt: NOW })])[0] as PlanView
  expect(planProgress(finished)).toMatchObject({ total: 5, done: 5, percent: 100 })

  const failing = parsePlans([rawPlan('e', { state: 'error', stages: [{ name: 'S', steps: [step('a', 'done'), step('broken', 'error'), step('c', 'pending')] }] })])[0] as PlanView
  expect(planProgress(failing)).toMatchObject({ total: 3, done: 1, percent: 33, stageIndex: 1, active: 'broken', activeStatus: 'error' })

  const skipped = parsePlans([rawPlan('f', { stages: [{ name: 'S', steps: [step('a', 'skipped'), step('b', 'done')] }] })])[0] as PlanView
  expect(planProgress(skipped)).toMatchObject({ total: 2, done: 2, percent: 100, stageIndex: 1 })
})

test('visiblePlans keeps open plans and drops finished ones after the linger window', () => {
  const open = view({ id: 'open' })
  const failed = view({ id: 'failed', state: 'error' })
  const justDone = view({ id: 'just', state: 'done', endedAt: NOW - 1000 })
  const oldDone = view({ id: 'old', state: 'done', endedAt: NOW - PLAN_LINGER_MS - 1 })
  const noEnd = view({ id: 'noend', state: 'done', startedAt: NOW - 90_000 })
  const plans = [open, failed, justDone, oldDone, noEnd]
  expect(visiblePlans(plans, NOW).map(plan => plan.id)).toEqual(['open', 'failed', 'just'])
  expect(plans.filter(isOpenPlan).map(plan => plan.id)).toEqual(['open', 'failed'])
  expect(nextFadeAt(plans, NOW)).toBe(NOW - 1000 + PLAN_LINGER_MS)
  expect(nextFadeAt([open, oldDone], NOW)).toBeNull()
  expect(PLAN_BLOCK_MAX).toBe(3)
})

test('agents tab shows a compact plan block with stage, active step and a progress bar', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  await startPane($, on, [rawPlan('a', { title: 'Ship the pane' })])

  const ui = await jevUi($)
  expect(await ui.find({ type: 'Box', key: 'plans-block' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Plan · Ship the pane' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Stage 2/3 · Build' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Write the module › Render' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Plan (2/5)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '40%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^━+$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^─+$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'needs you' })).toBeUndefined()
  await ui.unmount()
})

test('parsePlans keeps the stale mark only on a running plan', () => {
  const parsed = parsePlans([
    rawPlan('a', { stale: true }),
    rawPlan('b'),
    rawPlan('c', { stale: true, state: 'needs_input' }),
    rawPlan('d', { stale: 'yes' }),
    rawPlan('e', { stale: true, state: 'done' }),
    rawPlan('f', { stale: true, state: 'error' }),
  ])
  expect(parsed.map(plan => plan.stale)).toEqual([true, false, false, false, false, false])
  expect(parsed.map(plan => plan.state)).toEqual(['running', 'running', 'needs_input', 'running', 'done', 'error'])
  const looks = parsed.map(plan => planLook(plan, planProgress(plan)))
  expect(looks[0]).toMatchObject({ glyph: '○', color: 'inactive', tag: 'stale' })
  expect(looks[1]).toMatchObject({ glyph: '●', color: 'success', tag: null })
  expect(looks[2]).toMatchObject({ glyph: '!', color: 'warning', tag: 'needs you' })
})

test('agents tab draws a stale plan apart from a running one', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  await startPane($, on, [rawPlan('a', { title: 'Old', stale: true }), rawPlan('b', { title: 'Fresh' })])

  const ui = await jevUi($)
  expect(await ui.findAll({ type: 'Text', text: 'stale' })).toHaveLength(1)
  expect((await ui.find({ type: 'Text', text: 'stale' }))?.props.color).toBe('inactive')
  expect((await ui.findAll({ type: 'Text', text: /^○$/ })).map(node => node.props.color)).toEqual(['inactive'])
  const dots = (await ui.findAll({ type: 'Text', text: /^●$/ })).map(node => node.props.color)
  expect(dots.filter(color => color === 'inactive')).toHaveLength(1)
  expect(dots).toContain('success')
  await ui.unmount()
})

test('a stale plan keeps the failed step red', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const stages = [{ name: 'Build', steps: [step('Write the module', 'error'), step('Wire the pane', 'pending')] }]
  await startPane($, on, [rawPlan('a', { stale: true, stages })])

  const ui = await jevUi($)
  expect((await ui.findAll({ type: 'Text', text: /^✗$/ })).map(node => node.props.color)).toEqual(['error'])
  await ui.unmount()
})

test('agents tab limits the block to three plans and colours blocked plans with the alert tone', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  await startPane($, on, [
    rawPlan('a', { title: 'First' }),
    rawPlan('b', { title: 'Needs input', state: 'needs_input', note: 'Waiting for your approval' }),
    rawPlan('c', { title: 'Broken', state: 'error', note: 'Build failed' }),
    rawPlan('d', { title: 'Fourth' }),
  ])

  const ui = await jevUi($)
  expect(await ui.findAll({ type: 'Text', text: /^Plan · / })).toHaveLength(3)
  expect(await ui.find({ type: 'Text', text: 'Plan · Fourth' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: 'needs you' }))?.props.color).toBe('warning')
  expect((await ui.find({ type: 'Text', text: 'failed' }))?.props.color).toBe('error')
  await ui.unmount()
})

test('two plans keep their stage, active step and alert note in the full block', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  await startPane($, on, [
    rawPlan('a', { title: 'First' }),
    rawPlan('b', { title: 'Needs input', state: 'needs_input', note: 'Waiting for your approval' }),
  ])

  const ui = await jevUi($)
  expect(await ui.findAll({ type: 'Text', text: 'Stage 2/3 · Build' })).toHaveLength(2)
  expect((await ui.find({ type: 'Text', text: 'Waiting for your approval' }))?.props.color).toBe('warning')
  await ui.unmount()
})

test('agents tab marks a failed step with the failure glyph instead of the active one', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  await startPane($, on, [rawPlan('a', { stages: [{ name: 'Build', steps: [step('Read', 'done'), step('Compile', 'error')] }] })])

  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: 'Compile' })).toBeDefined()
  const glyphs = (await ui.findAll({ type: 'Text', text: /^[✓●○✗!–]$/ })).map(node => String(node.text))
  expect(glyphs.filter(glyph => glyph === '✗')).toHaveLength(1)
  expect(glyphs.filter(glyph => glyph === '●')).toHaveLength(1)
  await ui.unmount()
})

test('a finished plan fades from the pane a few seconds after it ends', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const allDone = [
    { name: 'Research', steps: [step('Read the code', 'done')] },
    { name: 'Verify', steps: [step('Run the tests', 'done')] },
  ]
  const plans = {
    value: [
      rawPlan('a', { title: 'Wrap up', state: 'done', endedAt: NOW - 1000, stages: allDone }),
      rawPlan('b', { title: 'Still going' }),
    ] as unknown,
  }
  const seen = setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: 'Plan · Wrap up' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'done' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Plan (2/2)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '100%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Stage 2/2 · Verify' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: ' · 1' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: ' · 2' })).toBeUndefined()

  await ui.unmount()

  await seen.clock.advance(PLAN_LINGER_MS + 500)
  const later = await jevUi($)
  expect(await later.find({ type: 'Text', text: 'Plan · Wrap up' })).toBeUndefined()
  expect(await later.find({ type: 'Text', text: 'done' })).toBeUndefined()
  expect(await later.find({ type: 'Text', text: 'Plan · Still going' })).toBeDefined()
  await later.unmount()
})

test('schedulePlanFade arms one timer for the next expiry, replaces it and clears it', () => {
  resetPlanHosting()
  const timers: { delay: number; run: () => void; isCancelled: boolean }[] = []
  const invalidated: string[] = []
  const fake = {
    clock: {
      after: (delay: number, run: () => void) => {
        const timer = { delay, run, isCancelled: false }
        timers.push(timer)
        return { cancel: () => { timer.isCancelled = true } }
      },
    },
    ui: { invalidate: (what: string) => { invalidated.push(what) } },
  } as unknown as EngineInterface
  const finished = (id: string, endedAt: number) => view({ id, state: 'done', endedAt })

  schedulePlanFade(fake, [view({ id: 'open' })], NOW)
  expect(timers).toHaveLength(0)

  schedulePlanFade(fake, [finished('a', NOW - 1000)], NOW)
  expect(timers).toHaveLength(1)
  expect(timers[0]?.delay).toBe(PLAN_LINGER_MS - 1000 + 1)

  schedulePlanFade(fake, [finished('a', NOW - 1000)], NOW + 100)
  schedulePlanFade(fake, [finished('a', NOW - 1000), finished('b', NOW - 200)], NOW + 100)
  expect(timers).toHaveLength(1)

  schedulePlanFade(fake, [finished('b', NOW - 200)], NOW)
  expect(timers).toHaveLength(2)
  expect(timers[0]?.isCancelled).toBe(true)
  expect(timers[1]?.delay).toBe(PLAN_LINGER_MS - 200 + 1)

  timers[1]?.run()
  expect(invalidated).toEqual(['ui.render'])
  schedulePlanFade(fake, [finished('b', NOW - 200)], NOW)
  expect(timers).toHaveLength(3)

  schedulePlanFade(fake, [view({ id: 'open' })], NOW)
  expect(timers[2]?.isCancelled).toBe(true)
  resetPlanHosting()
})

test('tasks tab lists every stage and step with status icons before the harness plan', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  await startPane($, on, [
      rawPlan('a', {
        title: 'Ship the pane',
        stages: [
          { name: 'Research', steps: [step('Read the code', 'done')] },
          { name: 'Build', steps: [step('Write the module', 'active', [{ title: 'Types', status: 'done' }, { title: 'Render', status: 'active' }]), step('Wire the pane', 'pending'), step('Broken step', 'error'), step('Skipped step', 'skipped')] },
        ],
      }),
    ])

  const ui = await jevUi($)
  await ui.press({ key: 'tab-tasks' })
  expect(await ui.find({ type: 'Box', key: 'plans-list' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Plan · Ship the pane' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Stage 1/2 · Research' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Stage 2/2 · Build' })).toBeDefined()
  for (const title of ['Read the code', 'Write the module', 'Wire the pane', 'Broken step', 'Skipped step', 'Types', 'Render']) {
    expect(await ui.find({ type: 'Text', text: title })).toBeDefined()
  }
  const glyphs = await ui.findAll({ type: 'Text', text: /^[✓●○✗–]$/ })
  const byGlyph = (glyph: string) => glyphs.filter(node => String(node.text) === glyph).length
  expect(byGlyph('✓')).toBe(2)
  expect(byGlyph('○')).toBe(1)
  expect(byGlyph('✗')).toBe(1)
  expect(byGlyph('–')).toBe(1)
  expect(byGlyph('●')).toBeGreaterThanOrEqual(2)
  expect((await ui.find({ type: 'Text', text: 'Read the code' }))?.props.dimColor).toBe(true)
  expect((await ui.find({ type: 'Text', text: 'Wire the pane' }))?.props.dimColor).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: 'No plan yet. Ask the advisor for one.' })).toBeUndefined()
  expect(await ui.find({ type: 'Box', key: 'plan-empty-card' })).toBeUndefined()
  expect(await ui.find({ key: 'run-ready' })).toBeDefined()
  expect(await ui.find({ key: 'refresh-review' })).toBeDefined()
  await ui.unmount()
})

test('tasks tab keeps its original content when plan-progress has nothing to show', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const plans = { value: 'not a list' as unknown }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const ui = await jevUi($)
  expect(await ui.find({ type: 'Box', key: 'plans-block' })).toBeUndefined()
  await ui.press({ key: 'tab-tasks' })
  expect(await ui.find({ type: 'Box', key: 'plans-list' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'No plan yet. Ask the advisor for one.' })).toBeDefined()
  await ui.unmount()

  plans.value = undefined
  const again = await jevUi($)
  expect(await again.find({ type: 'Box', key: 'plans-block' })).toBeUndefined()
  await again.unmount()
})

test('tasks tab badge counts open plans and ignores finished ones', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const plans = {
    value: [
      rawPlan('a'),
      rawPlan('b', { state: 'needs_input' }),
      rawPlan('c', { state: 'done', endedAt: NOW - 1000 }),
    ] as unknown,
  }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  let ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: ' · 2' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: ' · 2' }))?.props.color).toBe('success')
  await ui.press({ key: 'tab-tasks' })
  expect((await ui.find({ type: 'Text', text: ' · 2' }))?.props.color).toBe('claude')
  await ui.unmount()

  plans.value = [rawPlan('c', { state: 'done', endedAt: NOW - 1000 })]
  ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: / · \d$/ })).toBeUndefined()
  await ui.unmount()

  plans.value = []
  ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: / · \d$/ })).toBeUndefined()
  await ui.unmount()
})

type Drawn = { type?: string; key?: string; props?: Record<string, unknown>; children?: unknown[] }

const drawnChildren = (node: unknown): Drawn[] =>
  typeof node === 'object' && node !== null && Array.isArray((node as Drawn).children)
    ? ((node as Drawn).children as unknown[]).filter((child): child is Drawn => typeof child === 'object' && child !== null)
    : []

const drawnRows = (node: Drawn | undefined): number => {
  if (node === undefined) return 0
  if (node.type === 'Text') return 1
  const kids = drawnChildren(node)
  if (kids.length === 0) return node.type === 'Button' ? 1 : 0
  const rows = kids.map(drawnRows).filter(count => count > 0)
  if (node.props?.flexDirection === 'row') return Math.max(0, ...rows)
  const gap = typeof node.props?.rowGap === 'number' ? node.props.rowGap : 0
  return rows.reduce((sum, count) => sum + count, 0) + gap * Math.max(0, rows.length - 1)
}

const drawnTexts = (node: unknown): string[] =>
  drawnChildren(node).flatMap(child =>
    child.type === 'Text' ? [(child.children ?? []).filter(part => typeof part === 'string').join('')] : drawnTexts(child),
  )

function gatedPanes(on: Parameters<typeof wire>[0], gatedCall: number, answer: (call: number) => unknown[]) {
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const seen = { calls: 0, release: () => release() }
  on('ui.panes', async () => {
    seen.calls += 1
    const call = seen.calls
    if (call === gatedCall) await gate
    return { value: answer(call) as never }
  })
  return seen
}

const livePane = () => ({ id: 'jev', title: 'Jev', isPlaced: true, isShown: true, isFocused: false })

const hostedValue = (seen: ReturnType<typeof wire>) => seen.state.get('herdr-jev.plansHosted')

async function openHosted($: Engine, on: Parameters<typeof wire>[0], gatedCall: number, answer: (call: number) => unknown[] = () => [livePane()]) {
  const seen = setup(on, { value: [rawPlan('a')] })
  const panes = gatedPanes(on, gatedCall, answer)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const ui = await jevUi($)
  await seen.clock.advance(5)
  return { seen, panes, ui }
}

test('every tab shows the plan progress once: the pinned block on three tabs and the full list on Tasks', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  const plans = { value: [rawPlan('a', { title: 'Ship the pane' })] as unknown }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const ui = await jevUi($)
  for (const tab of ['agents', 'evidence', 'tasks', 'doctor']) {
    await ui.press({ key: `tab-${tab}` })
    expect(await ui.findAll({ type: 'Text', text: 'Plan (2/5)' }), tab).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: 'Plan · Ship the pane' }), tab).toHaveLength(1)
    expect(await ui.findAll({ type: 'Text', text: '40%' }), tab).toHaveLength(1)
    const header = await ui.find({ type: 'Box', key: 'pane-header' })
    const scroll = await ui.find({ type: 'Box', key: 'pane-scroll' })
    if (tab === 'tasks') {
      expect(await ui.find({ type: 'Box', key: 'pane-top' }), tab).toBeUndefined()
      expect(await ui.find({ type: 'Box', key: 'plans-block' }), tab).toBeUndefined()
      expect(await ui.find({ type: 'Box', key: 'plans-list' }), tab).toBeDefined()
      expect(drawnTexts(header), tab).not.toContain('Plan · Ship the pane')
      expect(drawnTexts(scroll), tab).toContain('Plan · Ship the pane')
      expect(drawnTexts(scroll), tab).toContain('Plan (2/5)')
    } else {
      expect(await ui.findAll({ type: 'Box', key: 'plans-block' }), tab).toHaveLength(1)
      expect(await ui.find({ type: 'Box', key: 'plans-list' }), tab).toBeUndefined()
      expect(drawnTexts(header), tab).toContain('Plan · Ship the pane')
      expect(drawnTexts(header), tab).toContain('Plan (2/5)')
      expect(drawnTexts(scroll), tab).not.toContain('Plan · Ship the pane')
    }
  }
  await ui.unmount()

  plans.value = []
  const empty = await jevUi($)
  for (const tab of ['agents', 'evidence', 'tasks', 'doctor']) {
    await empty.press({ key: `tab-${tab}` })
    expect(await empty.find({ type: 'Box', key: 'pane-top' }), tab).toBeUndefined()
    expect(await empty.find({ type: 'Box', key: 'plans-block' }), tab).toBeUndefined()
    expect(await empty.find({ type: 'Box', key: 'plans-list' }), tab).toBeUndefined()
  }
  await empty.unmount()
})

test('the plan block wraps long titles, stages, steps and notes into at most two lines inside the pane width', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  const longTitle = 'Ship the plan bars into the Jev pane without breaking layout'
  const longStep = 'Rewrite the progress line so it keeps fitting when the pane is only forty columns wide'
  const longNote = 'Waiting for your approval before the migration touches production data'
  const planA = rawPlan('a', {
    title: longTitle,
    stages: [{ name: 'Research and design of the compact block for narrow panes', steps: [step(longStep, 'active')] }],
  })
  const planB = rawPlan('b', { title: 'Needs input right now', state: 'needs_input', note: longNote, stages: [{ name: 'Only', steps: [step('Ask', 'active')] }] })
  const plans = { value: [planA] as unknown }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  let ui = await jevUi($, { bodyColumns: 40 })
  let texts = drawnTexts(await ui.find({ type: 'Box', key: 'pane-top' }))
  for (const text of texts) expect(text.length, text).toBeLessThanOrEqual(38)
  const titleLines = clampLines(`Plan · ${longTitle}`, 38, 2)
  expect(titleLines).toHaveLength(2)
  for (const line of titleLines) expect(texts, line).toContain(line)
  expect(titleLines[1]?.endsWith('…')).toBe(false)
  const stepLines = clampLines(longStep, 36, 2)
  expect(stepLines).toHaveLength(2)
  for (const line of stepLines) expect(texts, line).toContain(line)
  const stageLines = clampLines('Stage 1/1 · Research and design of the compact block for narrow panes', 38, 2)
  for (const line of stageLines) expect(texts, line).toContain(line)
  await ui.unmount()

  plans.value = [planB]
  ui = await jevUi($, { bodyColumns: 40 })
  texts = drawnTexts(await ui.find({ type: 'Box', key: 'pane-top' }))
  for (const text of texts) expect(text.length, text).toBeLessThanOrEqual(38)
  const noteLines = clampLines(longNote, 38, 2)
  expect(noteLines).toHaveLength(2)
  expect(noteLines[1]?.endsWith('…')).toBe(false)
  for (const line of noteLines) expect(texts, line).toContain(line)
  for (const line of clampLines('Plan · Needs input right now', 38 - ('needs you'.length + 1), 2)) expect(texts, line).toContain(line)
  await ui.unmount()

  plans.value = [planA, planB]
  ui = await jevUi($, { bodyColumns: 40 })
  await ui.press({ key: 'tab-tasks' })
  const listTexts = drawnTexts(await ui.find({ type: 'Box', key: 'plans-list' }))
  for (const text of listTexts) expect(text.length, text).toBeLessThanOrEqual(38)
  for (const line of [...titleLines, ...noteLines]) expect(listTexts, line).toContain(line)
  expect(await ui.findAll({ type: 'Text', text: 'Plan (0/1)' })).toHaveLength(2)
  await ui.unmount()
})

test('tab labels join their badges with a single space', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  const plans = { value: [rawPlan('a'), rawPlan('b')] as unknown }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  let ui = await jevUi($)
  expect(drawnTexts(await ui.find({ type: 'Button', key: 'tab-tasks' })).join('')).toBe('Tasks · 2')
  expect(drawnTexts(await ui.find({ type: 'Button', key: 'tab-agents' })).join('')).toBe('Agents')
  await ui.unmount()

  await makePlan($, { objective: 'Badge plan', tasks: [{ title: 'One', checks: ['bun test'] }, { title: 'Two', deps: ['One'], checks: ['bun test'] }] })
  ui = await jevUi($)
  expect(drawnTexts(await ui.find({ type: 'Button', key: 'tab-tasks' })).join('')).toBe('Tasks 0/2 · 2')
  await ui.unmount()

  plans.value = []
  ui = await jevUi($)
  expect(drawnTexts(await ui.find({ type: 'Button', key: 'tab-tasks' })).join('')).toBe('Tasks 0/2')
  await ui.unmount()
})

test('a fourth plan collapses into a single line that leads to the tasks tab', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const plans = { value: ['a', 'b', 'c', 'd', 'e'].map(id => rawPlan(id, { title: `Plan ${id}` })) as unknown }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  expect(planMoreText(1)).toBe('+1 plan · Tasks tab')
  expect(planMoreText(2)).toBe('+2 plans · Tasks tab')

  const ui = await jevUi($)
  expect(await ui.findAll({ type: 'Text', text: /^Plan · Plan [a-e]$/ })).toHaveLength(PLAN_BLOCK_MAX)
  expect(await ui.find({ type: 'Text', text: 'Plan · Plan d' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'plans-more' }))?.props.label).toBe('+2 plans · Tasks tab')
  await ui.press({ key: 'plans-more' })
  expect(await ui.find({ type: 'Box', key: 'plans-list' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Plan · Plan d' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Plan · Plan e' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'plans-more' })).toBeUndefined()
  await ui.unmount()
})

test('the progress line sheds its bar before it wraps and shortens the label when space runs out', () => {
  expect(progressLayout(50, 'Plan (2/5)', '2/5', '40%')).toEqual({ label: 'Plan (2/5)', barWidth: PROGRESS_BAR_MAX })
  expect(progressLayout(30, 'Plan (2/5)', '2/5', '40%')).toEqual({ label: 'Plan (2/5)', barWidth: 30 - (1 + 10 + 3 + 3) })
  expect(progressLayout(23, 'Plan (2/5)', '2/5', '40%')).toEqual({ label: 'Plan (2/5)', barWidth: PROGRESS_BAR_MIN })
  expect(progressLayout(22, 'Plan (2/5)', '2/5', '40%')).toEqual({ label: '2/5', barWidth: 12 })
  expect(progressLayout(16, 'Plan (2/5)', '2/5', '40%')).toEqual({ label: '2/5', barWidth: PROGRESS_BAR_MIN })
  expect(progressLayout(15, 'Plan (2/5)', '2/5', '40%')).toEqual({ label: '2/5', barWidth: 0 })
  expect(progressLayout(8, 'Plan (2/5)', '2/5', '40%')).toEqual({ label: '2/5', barWidth: 0 })
  expect(progressLayout(4, 'Working (6/8)', undefined, '75%')).toEqual({ label: 'Working (6/8)', barWidth: 0 })
  expect(progressLayout(20, 'Working (6/8)', '6/8', '75%')).toEqual({ label: '6/8', barWidth: 20 - (1 + 3 + 3 + 3) })
  for (let width = 1; width <= 60; width += 1) {
    const layout = progressLayout(width, 'Working (12/20)', '12/20', '100%')
    const used = 1 + layout.label.length + 4 + (layout.barWidth > 0 ? layout.barWidth + 3 : 2)
    expect(layout.barWidth === 0 || layout.barWidth >= PROGRESS_BAR_MIN, `bar at ${width}`).toBe(true)
    expect(layout.barWidth === 0 || used <= width, `fits at ${width}`).toBe(true)
  }
})

test('at the narrowest pane the plan bar line uses the short label and never overflows', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  await startPane($, on, [rawPlan('a', { title: 'Ship the pane' })])

  const ui = await jevUi($, { bodyColumns: 24 })
  expect(await ui.find({ type: 'Text', text: 'Plan (2/5)' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '2/5' })).toBeDefined()
  const row = await ui.find({ type: 'Box', key: 'plan-bar-a' })
  expect(row?.props.width).toBe(22)
  const texts = drawnTexts(row)
  expect(texts).toContain('2/5')
  const bars = texts.filter(text => /^[━─]+$/.test(text)).reduce((sum, text) => sum + text.length, 0)
  expect(bars).toBeGreaterThanOrEqual(PROGRESS_BAR_MIN)
  const used = 1 + '2/5'.length + bars + '40%'.length + 3
  expect(used).toBeLessThanOrEqual(22)
  await ui.unmount()
})

test('plansHosted turns true only once the pane list confirms the pane is visible, and false when it closes', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const plans = { value: [rawPlan('a')] as unknown }
  const seen = setup(on, plans)
  const pane = livePane()
  on('ui.panes', () => ({ value: [pane] as never }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect(seen.state.get('herdr-jev.plansHosted')).toBeUndefined()

  const ui = await jevUi($)
  await seen.clock.advance(5)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)
  await ui.unmount()

  expect(await runJev($, 'close')).toEqual({ text: 'Jev pane closed.' })
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(false)

  const again = await jevUi($)
  await seen.clock.advance(5)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)
  await again.unmount()

  const widget = await jevUi($, { placement: 'widget' })
  await seen.clock.advance(5)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(false)
  await widget.unmount()

  const docked = await jevUi($, { placement: 'dock' })
  await seen.clock.advance(5)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)
  await docked.unmount()

  await $.session.end({ sessionId: 'sess-1', reason: 'other' } as never)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(false)
})

test('a render alone never turns plansHosted on: no pane in the list, an unshown pane or no answer all stay off', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on, { value: [rawPlan('a')] })
  let listing: unknown[] = []
  on('ui.panes', () => ({ value: listing as never }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  for (const hidden of [[], [{ ...livePane(), isShown: false }], [{ ...livePane(), isPlaced: false }]]) {
    listing = hidden
    const ui = await jevUi($)
    await seen.clock.advance(5)
    await seen.clock.advance(HOSTED_CHECK_MS * 2)
    expect(hostedValue(seen)).not.toBe(true)
    await ui.unmount()
  }

  listing = [livePane()]
  const ui = await jevUi($)
  await seen.clock.advance(5)
  expect(hostedValue(seen)).toBe(true)
  await ui.unmount()
})

test('plansHosted stays off when nothing answers the pane list', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const plans = { value: [rawPlan('a')] as unknown }
  const seen = setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const ui = await jevUi($)
  await seen.clock.advance(5)
  await seen.clock.advance(HOSTED_CHECK_MS * 2)
  expect(seen.state.get('herdr-jev.plansHosted')).not.toBe(true)
  await ui.unmount()
})

test('plansHosted follows the pane when it is hidden behind another tab, unplaced or gone from the pane list', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on, { value: [rawPlan('a')] })
  const pane = livePane()
  let listing: unknown[] | 'throws' = [pane]
  on('ui.panes', () => {
    if (listing === 'throws') throw new Error('panes down')
    return { value: listing as never }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const breaks: Record<string, () => void> = {
    hidden: () => {
      pane.isShown = false
    },
    unplaced: () => {
      pane.isPlaced = false
    },
    gone: () => {
      listing = []
    },
    failing: () => {
      listing = 'throws'
    },
  }
  for (const [name, breakIt] of Object.entries(breaks)) {
    Object.assign(pane, livePane())
    listing = [pane]
    const ui = await jevUi($)
    await seen.clock.advance(5)
    expect(hostedValue(seen), name).toBe(true)
    await seen.clock.advance(HOSTED_CHECK_MS)
    expect(hostedValue(seen), name).toBe(true)
    breakIt()
    await seen.clock.advance(HOSTED_CHECK_MS)
    expect(hostedValue(seen), name).toBe(false)
    if (name === 'failing') {
      listing = [pane]
      await seen.clock.advance(HOSTED_CHECK_MS)
      expect(hostedValue(seen), name).toBe(true)
    }
    await ui.unmount()
  }
})

test('a late pane list answer never turns plansHosted back on after the pane closed', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const { seen, panes, ui } = await openHosted($, on, 1)
  expect(panes.calls).toBe(1)
  expect(hostedValue(seen)).toBeUndefined()
  await ui.unmount()

  expect(await runJev($, 'close')).toEqual({ text: 'Jev pane closed.' })
  panes.release()
  await seen.clock.advance(5)
  expect(hostedValue(seen)).not.toBe(true)
  await seen.clock.advance(HOSTED_CHECK_MS * 3)
  expect(hostedValue(seen)).not.toBe(true)
  expect(panes.calls).toBe(1)
})

test('an older pane list answer never overwrites the verdict of a newer one', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const { seen, panes, ui } = await openHosted($, on, 1, call => [call === 1 ? livePane() : { ...livePane(), isShown: false }])
  expect(panes.calls).toBe(1)
  await seen.clock.advance(HOSTED_CHECK_MS)
  expect(panes.calls).toBeGreaterThanOrEqual(2)
  expect(hostedValue(seen)).not.toBe(true)

  panes.release()
  await seen.clock.advance(5)
  expect(hostedValue(seen)).not.toBe(true)
  await ui.unmount()
})

test('a widget turns plansHosted off at once, without waiting for a check still in flight', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const { seen, panes, ui } = await openHosted($, on, 2)
  expect(hostedValue(seen)).toBe(true)
  await seen.clock.advance(HOSTED_CHECK_MS)
  expect(panes.calls).toBe(2)
  await ui.unmount()

  const widget = await jevUi($, { placement: 'widget' })
  await seen.clock.advance(1)
  expect(hostedValue(seen)).toBe(false)
  expect(panes.calls).toBe(2)
  panes.release()
  await seen.clock.advance(HOSTED_CHECK_MS * 3)
  expect(hostedValue(seen)).toBe(false)
  expect(panes.calls).toBe(2)
  await widget.unmount()
})

test('a confirmation expires: when the pane list stops answering plansHosted falls back to false and recovers', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  const plans = { value: [rawPlan('a')] as unknown }
  const seen = setup(on, plans)
  let mode: 'ok' | 'hang' = 'ok'
  on('ui.panes', async () => {
    if (mode === 'hang') return new Promise<never>(() => {})
    return { value: [livePane()] as never }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const ui = await jevUi($)
  await seen.clock.advance(5)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)
  await seen.clock.advance(HOSTED_CHECK_MS)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)

  mode = 'hang'
  await seen.clock.advance(HOSTED_CHECK_MS)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)
  await seen.clock.advance(HOSTED_TTL_MS)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(false)
  await seen.clock.advance(HOSTED_CHECK_MS * 3)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(false)

  mode = 'ok'
  await seen.clock.advance(HOSTED_CHECK_MS)
  expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)
  await ui.unmount()
})

test('a pane list that keeps answering keeps renewing the confirmation past the expiry window', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  const plans = { value: [rawPlan('a')] as unknown }
  const seen = setup(on, plans)
  on('ui.panes', () => ({ value: [livePane()] as never }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const ui = await jevUi($)
  await seen.clock.advance(5)
  for (let i = 0; i < 6; i += 1) {
    await seen.clock.advance(HOSTED_CHECK_MS)
    expect(seen.state.get('herdr-jev.plansHosted')).toBe(true)
  }
  await ui.unmount()
})

test('the row budget follows the pane height and never goes below four or above ten rows', () => {
  expect(planRowBudget(undefined)).toBe(10)
  expect(planRowBudget(Number.NaN)).toBe(10)
  expect(planRowBudget(0)).toBe(10)
  expect(planRowBudget(-5)).toBe(10)
  expect(planRowBudget(6)).toBe(4)
  expect(planRowBudget(18)).toBe(6)
  expect(planRowBudget(27)).toBe(9)
  expect(planRowBudget(40)).toBe(10)
  expect(planRowBudget(200)).toBe(10)
})

test('the pinned block shrinks to title and bar, then to one plan and a "+N plans" line, when the pane is short', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  const three = [
    rawPlan('a', { title: 'First' }),
    rawPlan('b', { title: 'Second', state: 'needs_input', note: 'Waiting for your approval' }),
    rawPlan('c', { title: 'Third', state: 'error', note: 'Build failed' }),
  ]
  const plans = { value: three.slice(0, 2) as unknown }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const rowsOf = async (ui: Awaited<ReturnType<typeof jevUi>>) => drawnRows((await ui.find({ type: 'Box', key: 'plans-block' })) as Drawn | undefined)
  const parsed = (list: unknown[]) => parsePlans(list)

  let ui = await jevUi($, { scroll: { offset: 0, bodyRows: 40 } })
  expect(planBlockLayout(parsed(three.slice(0, 2)), 98, planRowBudget(40))).toMatchObject({ detail: 'full', more: 0, rows: 10 })
  expect(await rowsOf(ui)).toBe(10)
  expect(await ui.findAll({ type: 'Text', text: 'Stage 2/3 · Build' })).toHaveLength(2)
  expect(await ui.find({ type: 'Text', text: 'Waiting for your approval' })).toBeDefined()
  await ui.unmount()

  plans.value = three
  ui = await jevUi($, { scroll: { offset: 0, bodyRows: 40 } })
  const compact = planBlockLayout(parsed(three), 98, planRowBudget(40))
  expect(compact).toMatchObject({ detail: 'title', more: 0, rows: 8 })
  expect(compact.shown.map(plan => plan.id)).toEqual(['a', 'b', 'c'])
  expect(await rowsOf(ui)).toBe(8)
  expect(await ui.findAll({ type: 'Text', text: /^Plan · (First|Second|Third)$/ })).toHaveLength(3)
  expect(await ui.findAll({ type: 'Text', text: /^Plan \(\d\/\d\)$/ })).toHaveLength(3)
  for (const hidden of [/^Stage /, 'Write the module › Render', 'Waiting for your approval', 'Build failed']) {
    expect(await ui.find({ type: 'Text', text: hidden })).toBeUndefined()
  }
  expect((await ui.find({ type: 'Text', text: 'needs you' }))?.props.color).toBe('warning')
  expect(await ui.find({ type: 'Button', key: 'plans-more' })).toBeUndefined()
  await ui.unmount()

  ui = await jevUi($, { scroll: { offset: 0, bodyRows: 18 } })
  const single = planBlockLayout(parsed(three), 98, planRowBudget(18))
  expect(single).toMatchObject({ detail: 'title', more: 2, rows: 4 })
  expect(single.shown.map(plan => plan.id)).toEqual(['a'])
  expect(await rowsOf(ui)).toBe(4)
  expect(await ui.findAll({ type: 'Text', text: /^Plan · / })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: 'Plan (2/5)' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'plans-more' }))?.props.label).toBe('+2 plans · Tasks tab')
  await ui.press({ key: 'plans-more' })
  expect(await ui.findAll({ type: 'Text', text: /^Plan · / })).toHaveLength(3)
  await ui.unmount()

  plans.value = [...three, rawPlan('d', { title: 'Fourth' })]
  ui = await jevUi($, { scroll: { offset: 0, bodyRows: 9 } })
  await ui.press({ key: 'tab-agents' })
  expect((await ui.find({ type: 'Button', key: 'plans-more' }))?.props.label).toBe('+3 plans · Tasks tab')
  expect(await rowsOf(ui)).toBe(4)
  await ui.unmount()
})

test('the measured rows of the block match what is drawn for every pane size and width', { options: { delegation: true }, timeoutMs: 40_000 }, async ($, on) => {
  const list = [
    rawPlan('a', { title: 'Ship the plan bars into the Jev pane without breaking layout' }),
    rawPlan('b', { title: 'Needs input right now', state: 'needs_input', note: 'Waiting for your approval before the migration touches production data' }),
    rawPlan('c', { title: 'Third', state: 'done', endedAt: NOW - 100, stages: [{ name: 'One', steps: [step('Only', 'done')] }] }),
  ]
  const plans = { value: list as unknown }
  setup(on, plans)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  for (const bodyRows of [9, 18, 27, 40]) {
    for (const bodyColumns of [24, 40, 100]) {
      const ui = await jevUi($, { scroll: { offset: 0, bodyRows }, bodyColumns })
      const width = Math.max(24, bodyColumns) - 2
      const layout = planBlockLayout(parsePlans(list), width, planRowBudget(bodyRows))
      const drawn = drawnRows((await ui.find({ type: 'Box', key: 'plans-block' })) as Drawn | undefined)
      expect(drawn, `rows ${bodyRows}x${bodyColumns}`).toBe(layout.rows)
      if (layout.shown.length > 1) expect(layout.rows, `budget ${bodyRows}x${bodyColumns}`).toBeLessThanOrEqual(planRowBudget(bodyRows))
      await ui.unmount()
    }
  }
})
