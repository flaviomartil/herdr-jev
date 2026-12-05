import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetActivity } from '../hooks/activity'
import { resetDelegation, swarmConcurrency } from '../hooks/delegation'
import { resetModPane } from '../hooks/mod-pane'
import {
  aggregateProgressLabel,
  brailleBar,
  formatSwarmIndex,
  gridColumnsForWidth,
  statusGlyphFor,
} from '../hooks/pane-swarm-grid'
import { CWD, PANE_PROPS, finish, wire } from './support'

const delegating = { options: { delegation: true, failover: false } }
const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
const delegate = ($: Engine, tasks: unknown[], extra: Record<string, unknown> = {}) =>
  $.tool.call({ tool: 'mcp__harness__harness_delegate', tool_use_id: 't-swarm', tasks, ...extra } as never)
const runJev = ($: Engine, args: string) =>
  $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
const jevUi = ($: Engine, bodyColumns = PANE_PROPS.bodyColumns) =>
  $.ui.mount({
    plugin: 'harness',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev', bodyColumns, isFocused: true },
  })

function setup(on: Parameters<typeof wire>[0]) {
  resetDelegation()
  resetModPane()
  resetActivity()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  return seen
}

const DEMO_MODULES = [
  'acme-api',
  'auth-audit',
  'billing-web',
  'checkout-svc',
  'docs-index',
  'events-bus',
  'feature-flags',
  'gateway-edge',
  'health-check',
  'ingest-pipe',
  'jobs-runner',
  'ledger-sync',
  'metrics-hub',
  'notify-mail',
  'orders-core',
  'payments-sdk',
  'quota-guard',
  'reports-pdf',
  'search-rank',
  'webhooks-io',
] as const

test('swarm grid helpers: responsive column breakpoints, braille bars, glyphs and aggregate labels', () => {
  expect(gridColumnsForWidth(44)).toBe(1)
  expect(gridColumnsForWidth(65)).toBe(1)
  expect(gridColumnsForWidth(66)).toBe(2)
  expect(gridColumnsForWidth(99)).toBe(2)
  expect(gridColumnsForWidth(100)).toBe(3)
  expect(gridColumnsForWidth(139)).toBe(3)
  expect(gridColumnsForWidth(140)).toBe(4)
  expect(gridColumnsForWidth(180)).toBe(4)

  expect(formatSwarmIndex(0)).toBe('001')
  expect(formatSwarmIndex(11)).toBe('012')
  expect(formatSwarmIndex(19)).toBe('020')

  const doneBar = brailleBar({ state: 'done', signal: 'done', percent: 100, slots: 6, tick: 0, seed: 0, steps: 2, reducedMotion: false })
  expect(doneBar).toEqual({ chars: '⣿⣿⣿⣿⣿⣿', color: 'success', dimColor: false })

  const pctBar = brailleBar({ state: 'working', signal: 'running', percent: 50, slots: 6, tick: 0, seed: 0, steps: 2, reducedMotion: false })
  expect(pctBar.color).toBe('success')
  expect(pctBar.chars).toBe('⣿⣿⣿⠀⠀⠀')

  const warnBar = brailleBar({ state: 'working', signal: 'waiting', percent: null, slots: 6, tick: 1, seed: 0, steps: 1, reducedMotion: false })
  expect(warnBar.color).toBe('warning')
  expect(warnBar.chars).toMatch(/^[⣿⣷⣶⣦⣤⣄⣀⠀]{6}$/)

  const failBar = brailleBar({ state: 'failed', signal: 'failed', percent: null, slots: 6, tick: 0, seed: 0, steps: 0, reducedMotion: false })
  expect(failBar.color).toBe('error')

  const shimmerA = brailleBar({ state: 'working', signal: 'running', percent: null, slots: 6, tick: 0, seed: 0, steps: 0, reducedMotion: false })
  const shimmerB = brailleBar({ state: 'working', signal: 'running', percent: null, slots: 6, tick: 2, seed: 0, steps: 0, reducedMotion: false })
  expect(shimmerA.chars).not.toBe(shimmerB.chars)

  const reducedA = brailleBar({ state: 'working', signal: 'running', percent: null, slots: 6, tick: 0, seed: 0, steps: 1, reducedMotion: true })
  const reducedB = brailleBar({ state: 'working', signal: 'running', percent: null, slots: 6, tick: 9, seed: 0, steps: 1, reducedMotion: true })
  expect(reducedA.chars).toBe(reducedB.chars)

  expect(statusGlyphFor('done', 'done')).toEqual({ glyph: '✓', color: 'success' })
  expect(statusGlyphFor('failed', 'failed')).toEqual({ glyph: '✗', color: 'error' })
  expect(statusGlyphFor('working', 'waiting')).toEqual({ glyph: '!', color: 'warning' })
  expect(statusGlyphFor('working', 'running')).toEqual({ glyph: '●', color: 'success' })
  expect(statusGlyphFor('working', 'quiet')).toEqual({ glyph: '●', color: 'inactive', dimColor: true })

  expect(aggregateProgressLabel(8, 12, 0, 20)).toEqual({ glyph: '●', color: 'success', label: 'Working (12/20)', percent: 60 })
  expect(aggregateProgressLabel(0, 20, 0, 20)).toEqual({ glyph: '✓', color: 'success', label: 'Complete (20/20)', percent: 100 })
  expect(aggregateProgressLabel(0, 18, 2, 20)).toEqual({ glyph: '✗', color: 'warning', label: 'Complete (18/20 · 2 failed)', percent: 90 })

  expect(swarmConcurrency({})).toBe(20)
  expect(swarmConcurrency({ swarmConcurrency: 10 })).toBe(10)
  expect(swarmConcurrency({ swarmConcurrency: 10 }, 6)).toBe(6)
  expect(swarmConcurrency({ swarmConcurrency: 99 })).toBe(32)
})

test('swarm pane: <= 6 agents stay in 2-line Arc cards and g toggles cleanly between Grid and Cards', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  setup(on)
  await start($)
  const sixTasks = DEMO_MODULES.slice(0, 6).map(m => ({ task: `Find routes in ${m}`, class: 'explore' }))
  const out = await delegate($, sixTasks)
  const started = JSON.parse(String(out.result)) as { runs: { runId: string; state: string }[] }
  expect(started.runs).toHaveLength(6)
  expect(started.runs.every(r => r.state === 'running')).toBe(true)

  const ui = await jevUi($, 80)
  expect(await ui.find({ type: 'Box', key: 'swarm-grid' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Working (6)' })).toBeDefined()
  const toggleBtn = await ui.find({ type: 'Button', key: 'view-toggle' })
  expect(toggleBtn?.props.hotkey).toBe('g')
  expect(toggleBtn?.props.label).toBe('Grid')

  // Toggle to Grid via hotkey button
  await ui.press({ key: 'view-toggle' })
  expect(await ui.find({ type: 'Box', key: 'swarm-grid' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Agent Swarm · 6 working · 0/6 done' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '001' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '006' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'view-toggle' }))?.props.label).toBe('Cards')

  // Toggle back to Cards
  await ui.press({ key: 'view-toggle' })
  expect(await ui.find({ type: 'Box', key: 'swarm-grid' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Working (6)' })).toBeDefined()

  // /jev grid and /jev cards commands also switch view cleanly
  expect(await runJev($, 'grid')).toMatchObject({ text: 'Jev agents view: grid.' })
  expect(await ui.find({ type: 'Box', key: 'swarm-grid' })).toBeDefined()
  expect(await runJev($, 'cards')).toMatchObject({ text: 'Jev agents view: cards.' })
  expect(await ui.find({ type: 'Box', key: 'swarm-grid' })).toBeUndefined()
  await ui.unmount()
})

test('swarm pane: 12-agent batch launches all 12 in parallel, auto-renders Dense Braille Swarm Grid across widths, and opens detail drawer on click', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on)
  await start($)
  const tasks = DEMO_MODULES.slice(0, 12).map(m => ({ task: `Search config in ${m}`, class: 'explore' }))
  const out = await delegate($, tasks)
  const started = JSON.parse(String(out.result)) as { runs: { runId: string; state: string }[] }
  expect(started.runs).toHaveLength(12)
  expect(started.runs.every(r => r.state === 'running')).toBe(true)
  expect(seen.spawns).toHaveLength(12)

  // Wide pane (144 cols -> innerW 142 -> 4 columns => 3 rows of 4)
  const wide = await jevUi($, 144)
  expect(await wide.find({ type: 'Box', key: 'swarm-grid' })).toBeDefined()
  expect(await wide.find({ type: 'Text', text: 'Agent Swarm · 12 working · 0/12 done' })).toBeDefined()
  expect(await wide.find({ type: 'Text', text: '001' })).toBeDefined()
  expect(await wide.find({ type: 'Text', text: '012' })).toBeDefined()
  expect(await wide.find({ type: 'Box', key: 'swarm-row-2' })).toBeDefined()
  expect(await wide.find({ type: 'Box', key: 'swarm-row-3' })).toBeUndefined()
  expect(await wide.find({ type: 'Text', text: /^\[[⣿⣷⣶⣦⣤⣄⣀⠀]{6,8}\]$/ })).toBeDefined()
  expect(await wide.find({ type: 'Text', text: 'Working (0/12)' })).toBeDefined()

  // Click cell 001 to open the full detail drawer below the grid
  await $.tool.call({ tool: 'Read', tool_use_id: 'r-sw-1', file_path: '/src/acme-api/routes.ts', agentId: 'agent-1' } as never)
  await seen.clock.advance(300)
  const firstBtn = (await wide.findAll({ type: 'Button' })).find(b => String(b.props.label ?? '').startsWith('001 '))
  expect(firstBtn).toBeDefined()
  await wide.press({ key: String(firstBtn!.key) })
  expect(await wide.find({ type: 'Box', key: 'swarm-drawers' })).toBeDefined()
  expect(await wide.find({ type: 'Text', text: /now: Read routes\.ts/ })).toBeDefined()
  const drawerButtons = (await wide.findAll({ type: 'Button' })).map(b => String(b.props.label ?? ''))
  expect(drawerButtons).toContain('Open transcript')
  expect(drawerButtons).toContain('Stop')
  await wide.unmount()

  // Narrow side pane (44 cols -> innerW 42 -> 1 column => 12 rows of 1)
  const narrow = await jevUi($, 44)
  expect(await narrow.find({ type: 'Box', key: 'swarm-grid' })).toBeDefined()
  expect(await narrow.find({ type: 'Box', key: 'swarm-row-11' })).toBeDefined()
  expect(await narrow.find({ type: 'Text', text: '001' })).toBeDefined()
  expect(await narrow.find({ type: 'Text', text: '012' })).toBeDefined()
  await narrow.unmount()
})

test('swarm pane: 20-agent swarm renders 001..020, tracks partial completion and shows Complete (20/20) when finished', { ...delegating, timeoutMs: 25_000 }, async ($, on) => {
  const seen = setup(on)
  await start($)
  const tasks = DEMO_MODULES.map(m => ({ task: `Audit endpoints in ${m}`, class: 'explore' }))
  const out = await delegate($, tasks)
  const started = JSON.parse(String(out.result)) as { runs: { runId: string; state: string }[] }
  expect(started.runs).toHaveLength(20)
  expect(started.runs.every(r => r.state === 'running')).toBe(true)
  expect(seen.spawns).toHaveLength(20)

  const ui = await jevUi($, 144)
  expect(await ui.find({ type: 'Text', text: 'Agent Swarm · 20 working · 0/20 done' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '001' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '020' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working (0/20)' })).toBeDefined()

  // Complete 12 workers -> 60% progress
  for (let i = 1; i <= 12; i += 1) {
    await finish($, `agent-${i}`, `Audited ${DEMO_MODULES[i - 1]} cleanly`)
  }
  await seen.clock.advance(300)
  expect(await ui.find({ type: 'Text', text: 'Agent Swarm · 8 working · 12/20 done' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working (12/20)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '60%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '✓' })).toBeDefined()

  // Complete remaining 8 workers -> Complete (20/20)
  for (let i = 13; i <= 20; i += 1) {
    await finish($, `agent-${i}`, `Audited ${DEMO_MODULES[i - 1]} cleanly`)
  }
  await seen.clock.advance(300)
  expect(await ui.find({ type: 'Text', text: 'Agent Swarm · 0 working · 20/20 done' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Complete (20/20)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '100%' })).toBeDefined()
  await ui.unmount()
})

test('delegation: configurable swarmConcurrency and per-call maxConcurrency throttle and drain cleanly', { options: { delegation: true, failover: false, swarmConcurrency: 8 }, timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on)
  await start($)
  const tasks = DEMO_MODULES.slice(0, 12).map(m => ({ task: `Find handlers in ${m}`, class: 'explore' }))
  const out = await delegate($, tasks)
  const started = JSON.parse(String(out.result)) as { runs: { runId: string; state: string }[] }
  expect(started.runs).toHaveLength(12)
  expect(started.runs.filter(r => r.state === 'running')).toHaveLength(8)
  expect(started.runs.filter(r => r.state === 'queued')).toHaveLength(4)
  expect(seen.spawns).toHaveLength(8)

  // Finishing 4 workers drains the remaining 4 queued tasks
  for (let i = 1; i <= 4; i += 1) {
    await finish($, `agent-${i}`, `Found handlers ${i}`)
  }
  expect(seen.spawns).toHaveLength(12)

  // Per-call maxConcurrency further caps below swarmConcurrency
  for (let i = 5; i <= 12; i += 1) {
    await finish($, `agent-${i}`, `Found handlers ${i}`)
  }
  const capped = await delegate($, DEMO_MODULES.slice(0, 6).map(m => ({ task: `Inspect ${m}`, class: 'explore' })), { maxConcurrency: 3 })
  const cappedRuns = JSON.parse(String(capped.result)) as { runs: { state: string }[] }
  expect(cappedRuns.runs.filter(r => r.state === 'running')).toHaveLength(3)
  expect(cappedRuns.runs.filter(r => r.state === 'queued')).toHaveLength(3)
})

test('swarm & cards polish: working glyph alignment, waiting/failed header counts, KPI separators, calm Recent rows, and narrow-pane chip drop', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on)
  on('tool.check', { tool: 'Write' }, () => ({ decision: 'ask' }) as never)
  await start($)
  await $.session.measure({
    context: { window: 200_000 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 42 },
      { kind: 'seven_day', percentUsed: 18 },
    ],
    changed: ['rateLimits'],
  })

  // Launch 8 workers -> Swarm Grid auto-mode with 1 waiting, 1 failed, 1 done, 5 working
  const tasks = DEMO_MODULES.slice(0, 8).map(m => ({ task: `Audit ${m}`, class: 'explore' }))
  await delegate($, tasks)
  await finish($, 'agent-1', 'All checks passed')
  await $.turn.complete({ turnId: 't-fail-2', reason: 'error', answer: 'lint error in billing-web', agentId: 'agent-2' } as never)
  // Trigger waiting approval state on agent-3 via tool.check asking
  await $.tool.check({ tool: 'Write', tool_use_id: 'w-wait', file_path: '/src/billing-web/schema.ts', agentId: 'agent-3' } as never)
  await seen.clock.advance(100)

  const gridUi = await jevUi($, 100)
  expect(await gridUi.find({ type: 'Text', text: 'Agent Swarm · 5 working · 1/8 done' })).toBeDefined()
  expect((await gridUi.find({ type: 'Text', text: '· 1 waiting' }))?.props.color).toBe('warning')
  expect((await gridUi.find({ type: 'Text', text: '· 1 failed' }))?.props.color).toBe('error')
  // Active working rows render emerald ● aligned vertically with ✓/!/✗
  const workingGlyphs = (await gridUi.findAll({ type: 'Text', text: '●' })).filter(t => t.props.color === 'success')
  expect(workingGlyphs.length).toBeGreaterThanOrEqual(5)
  await gridUi.unmount()

  // Switch to Cards mode -> check KPI separators, calm Recent row (no redundant green 'done'), and narrow-pane chip drop
  await runJev($, 'cards')
  const wideCards = await jevUi($, 100)
  expect(await wideCards.find({ type: 'Text', text: '5h 42%' })).toBeDefined()
  expect(await wideCards.find({ type: 'Text', text: '7d 18%' })).toBeDefined()
  const dots = await wideCards.findAll({ type: 'Text', text: '·' })
  expect(dots.length).toBeGreaterThanOrEqual(2)
  // Recent done row omits redundant 'done' badge while keeping red 'failed'
  expect(await wideCards.find({ type: 'Text', text: /^done$/ })).toBeUndefined()
  expect((await wideCards.find({ type: 'Text', text: /^failed$/ }))?.props.color).toBe('error')
  // Wide card shows [chip]
  expect(await wideCards.find({ type: 'Text', text: '[claude-haiku-5-5·xhigh]' })).toBeDefined()
  await wideCards.unmount()

  // Narrow 48-col docked side pane drops [chip] on row 1 so elapsed/tokens never clip
  const narrowCards = await jevUi($, 48)
  expect(await narrowCards.find({ type: 'Text', text: '[claude-haiku-5-5·xhigh]' })).toBeUndefined()
  await narrowCards.unmount()
})
