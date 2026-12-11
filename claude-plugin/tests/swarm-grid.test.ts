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
  partitionSwarmItems,
  sanitizeSwarmText,
  statusGlyphFor,
} from '../hooks/pane-swarm-grid'
import type { SwarmGridItem } from '../hooks/pane-swarm-grid'
import { CWD, PANE_PROPS, finish, wire } from './support'

const delegating = { options: { delegation: true, failover: false } }
const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
const delegate = ($: Engine, tasks: unknown[], extra: Record<string, unknown> = {}) =>
  $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 't-swarm', tasks, ...extra } as never)
const runJev = ($: Engine, args: string) =>
  $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
const jevUi = ($: Engine, bodyColumns = PANE_PROPS.bodyColumns) =>
  $.ui.mount({
    plugin: 'herdr-jev',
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

  // sanitizeSwarmText collapses /home/<user> and /Users/<user> -> ~, strips ANSI/bidi, redacts secrets, preserves URLs
  expect(sanitizeSwarmText('Bash: ls -ld /home/alice/projects/app')).toBe('Bash: ls -ld ~/projects/app')
  expect(sanitizeSwarmText('Bash: cat /Users/bob.smith/repo/a.ts')).toBe('Bash: cat ~/repo/a.ts')
  expect(sanitizeSwarmText('curl https://example.com/home/docs')).toBe('curl https://example.com/home/docs')
  expect(sanitizeSwarmText('\x1b[31mBash:\x1b[0m \u202e/home/dev/x --token=sk-ant-1234567890abcdef')).toBe(
    'Bash: ~/x --token=[REDACTED]',
  )

  // partitionSwarmItems sorts waiting -> working -> queued -> gone -> failed above done without mutating input
  const mk = (id: string, state: SwarmGridItem['state'], signal: SwarmGridItem['signal'], isGone = false): SwarmGridItem => ({
    id,
    name: id,
    cli: 'claude',
    model: 'haiku',
    effort: null,
    state,
    signal,
    statusWord: state,
    percent: null,
    steps: 0,
    snippet: '',
    title: `Task ${id}`,
    isGone,
  })
  const rawList: SwarmGridItem[] = [
    mk('d1', 'done', 'done'),
    mk('f1', 'failed', 'failed'),
    mk('q1', 'queued', 'running'),
    mk('w1', 'working', 'running'),
    mk('d2', 'done', 'done'),
    mk('g1', 'working', 'gone', true),
    mk('wait1', 'working', 'waiting'),
    mk('w2', 'working', 'running'),
    mk('wait2', 'working', 'waiting'),
  ]
  const snapshotIds = rawList.map(i => i.id)
  const part = partitionSwarmItems(rawList)
  expect(rawList.map(i => i.id)).toEqual(snapshotIds)
  expect(part.live.map(i => i.id)).toEqual(['wait1', 'wait2', 'w1', 'w2', 'q1', 'g1', 'f1'])
  expect(part.done.map(i => i.id)).toEqual(['d1', 'd2'])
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
  expect(await wide.find({ type: 'Text', text: /^[⣿⣷⣶⣦⣤⣄⣀⠀]{5}$/ })).toBeDefined()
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

  // Narrow side pane (44 cols -> innerW 42 -> 1 column => 12 rows of 1, no 001 index clutter eating columns)
  const narrow = await jevUi($, 44)
  expect(await narrow.find({ type: 'Box', key: 'swarm-grid' })).toBeDefined()
  expect(await narrow.find({ type: 'Box', key: 'swarm-row-11' })).toBeDefined()
  expect(await narrow.find({ type: 'Text', text: /^001$/ })).toBeUndefined()
  expect(await narrow.find({ type: 'Text', text: /Search config in acme-api/ })).toBeDefined()
  expect(await narrow.find({ type: 'Text', text: /Search config in ledger-sync/ })).toBeDefined()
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

test('0.8.4 decluttered 1-col grid: renders task title without fake roster name or [model] chip, clamps columns, uses 5-slot bracket-free braille bar, and collapses home paths on live line 2', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on)
  on('turn.step', async function* (_$, e) {
    const usage = { model: 'haiku', input_tokens: 90_000, output_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  await start($)
  await delegate($, [{ task: 'Audit auth middleware', class: 'explore' }])
  // Emit a turn.step so activity.noteStep sets generic heartbeat 'thinking…' + 99k tokens
  const step = $.turn.step({ agentId: 'agent-1', turnId: 't-g1', index: 0, model: 'claude-haiku-4-5', messageCount: 1 })
  for (;;) {
    const r = await step.next()
    if (r.done) break
  }
  await seen.clock.advance(65_000)
  await runJev($, 'grid')

  // Wide 120-col pane with 1 agent clamps cols to 1 (not 3), using full innerW (118)
  const wideSingle = await jevUi($, 120)
  expect(await wideSingle.find({ type: 'Box', key: 'swarm-grid' })).toBeDefined()
  const cell = await wideSingle.find({ type: 'Box', key: 'swarm-cell-' + String((seen.state.get('herdr-jev.delegations') as { value?: { id: string }[] })?.value?.[0]?.id ?? '') })
  expect(cell?.props.width).toBe(118)
  // Real task title is rendered semibold WITHOUT fake roster name 'Ada' prefix
  const titleNode = await wideSingle.find({ type: 'Text', text: /Audit auth middleware/ })
  expect(titleNode).toBeDefined()
  expect(titleNode?.props.weight).toBe('semibold')
  expect(await wideSingle.find({ type: 'Text', text: 'Ada' })).toBeUndefined()
  // Never shadowed by generic 'thinking…' and never prints a noisy [model] chip as a fake 2nd line
  expect(await wideSingle.find({ type: 'Text', text: 'thinking…' })).toBeUndefined()
  expect(await wideSingle.find({ type: 'Text', text: /^\[.*haiku.*\]$/ })).toBeUndefined()
  // Compact 5-slot braille bar without brackets
  expect(await wideSingle.find({ type: 'Text', text: /^[⣿⣷⣶⣦⣤⣄⣀⠀]{5}$/ })).toBeDefined()
  expect(await wideSingle.find({ type: 'Text', text: /^\[[⣿⣷⣶⣦⣤⣄⣀⠀]+\]$/ })).toBeUndefined()
  // Right-aligned elapsed + tokens metric in 1-col mode
  expect(await wideSingle.find({ type: 'Text', text: '1m05s · ↓99k' })).toBeDefined()
  await wideSingle.unmount()

  // Running a real tool adds a 2nd muted detail line below the task title at cols === 1
  await $.tool.call({ tool: 'Read', tool_use_id: 'r-g1', file_path: '/src/auth/middleware.ts', agentId: 'agent-1' } as never)
  await seen.clock.advance(300)
  const narrowSingle = await jevUi($, 48)
  expect(await narrowSingle.find({ type: 'Text', text: 'Ada' })).toBeUndefined()
  expect(await narrowSingle.find({ type: 'Text', text: /Audit auth/ })).toBeDefined()
  expect(await narrowSingle.find({ type: 'Text', text: 'Read middleware.ts' })).toBeDefined()
  expect(await narrowSingle.find({ type: 'Text', text: '1m05s · ↓99k' })).toBeDefined()
  await narrowSingle.unmount()

  // Live Bash activity preview collapses /home/<user> -> ~ without leaking local username
  await $.tool.call({
    tool: 'Bash',
    tool_use_id: 'b-g1',
    command: 'ls -ld /home/alice/projects/acme',
    agentId: 'agent-1',
  } as never)
  await seen.clock.advance(300)
  const bashUi = await jevUi($, 58)
  expect(await bashUi.find({ type: 'Text', text: /~\/projects\/acme/ })).toBeDefined()
  expect(await bashUi.find({ type: 'Text', text: /\/home\/alice/ })).toBeUndefined()
  await bashUi.unmount()
})

test('0.8.4 swarm declutter: active/waiting sort above done, done collapses to 3 most recent with Show all/Collapse toggle, 1-line done drops fake names & subtitles, and drawer still opens', { ...delegating, timeoutMs: 25_000 }, async ($, on) => {
  const seen = setup(on)
  on('tool.check', { tool: 'Write' }, () => ({ decision: 'ask' }) as never)
  await start($)

  // Launch 12 agents in a narrow 58-col docked pane
  const tasks = DEMO_MODULES.slice(0, 12).map(m => ({ task: `Audit ${m}`, class: 'explore' }))
  await delegate($, tasks)

  // Complete agents 1..7 at distinct advancing times with noisy multi-part summaries
  for (let i = 1; i <= 7; i += 1) {
    await seen.clock.advance(1000)
    await finish($, `agent-${i}`, `plan--${DEMO_MODULES[i - 1]}--1 | changeSets=60 | deferred=7`)
  }
  // Agent 9 fails, Agent 10 waits for approval, Agents 8, 11, 12 stay working (agent-8 runs Bash with /Users/<user>)
  await $.turn.complete({ turnId: 't-fail-9', reason: 'error', answer: 'lint error in health-check', agentId: 'agent-9' } as never)
  await $.tool.check({ tool: 'Write', tool_use_id: 'w-wait-10', file_path: '/src/ingest-pipe/schema.ts', agentId: 'agent-10' } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'b-work-8', command: 'ls -ld /Users/bob/work/gateway', agentId: 'agent-8' } as never)
  await seen.clock.advance(300)

  const ui = await jevUi($, 58)
  expect(await ui.find({ type: 'Text', text: 'Agent Swarm · 3 working · 7/12 done' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: '· 1 waiting' }))?.props.color).toBe('warning')
  expect((await ui.find({ type: 'Text', text: '· 1 failed' }))?.props.color).toBe('error')

  // Live section sits ABOVE completed section: 5 live rows (waiting -> 3 working -> failed)
  expect(await ui.find({ type: 'Box', key: 'swarm-row-0' })).toBeDefined()
  expect(await ui.find({ type: 'Box', key: 'swarm-row-4' })).toBeDefined()
  expect(await ui.find({ type: 'Box', key: 'swarm-row-5' })).toBeUndefined()

  // Verify waiting agent (agent-10: ingest-pipe) is first, followed by working (gateway-edge, jobs-runner, ledger-sync), then failed (health-check), ALL before Completed divider
  const allTexts = (await ui.findAll({ type: 'Text' })).map(t => String(t.text ?? ''))
  const posWaiting = allTexts.findIndex(t => t.includes('Audit ingest-pipe'))
  const posWorking = allTexts.findIndex(t => t.includes('Audit gateway-edge'))
  const posFailed = allTexts.findIndex(t => t.includes('Audit health-check'))
  const posCompletedHeader = allTexts.findIndex(t => t === 'Completed · 7')
  const posRecentDone = allTexts.findIndex(t => t.includes('Audit feature-flags'))
  expect(posWaiting).toBeGreaterThan(-1)
  expect(posWorking).toBeGreaterThan(posWaiting)
  expect(posFailed).toBeGreaterThan(posWorking)
  expect(posCompletedHeader).toBeGreaterThan(posFailed)
  expect(posRecentDone).toBeGreaterThan(posCompletedHeader)

  // Live Bash preview collapses /Users/<user> -> ~
  expect(await ui.find({ type: 'Text', text: /~\/work\/gateway/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\/Users\/bob/ })).toBeUndefined()

  // Completed section collapses to 3 most recent (agents 7, 6, 5: feature-flags, events-bus, docs-index)
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-0' })).toBeDefined()
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-2' })).toBeDefined()
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-3' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Audit feature-flags/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Audit events-bus/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Audit docs-index/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Audit acme-api/ })).toBeUndefined()

  // Completed rows render strictly 1 dimmed line: NO 2nd subtitle summary, NO fake roster names, NO full braille blocks
  expect(await ui.find({ type: 'Text', text: /changeSets=60/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Ada' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Gus' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '⣿⣿⣿⣿⣿' })).toBeUndefined()
  const doneChecks = await ui.findAll({ type: 'Text', text: '✓' })
  expect(doneChecks).toHaveLength(3)
  expect(doneChecks.every(n => n.props.color === 'success' && n.props.dimColor === true)).toBe(true)

  // Bottom aggregate progress bar remains clean and visible
  expect(await ui.find({ type: 'Box', key: 'swarm-footer' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working (7/12)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '58%' })).toBeDefined()

  // Toggle Show all (7) reveals all 7 completed rows and flips label to Collapse
  const toggleBtn = await ui.find({ type: 'Button', key: 'swarm-done-toggle' })
  expect(toggleBtn?.props.label).toBe('Show all (7)')
  await ui.press({ key: 'swarm-done-toggle' })
  expect((await ui.find({ type: 'Button', key: 'swarm-done-toggle' }))?.props.label).toBe('Collapse')
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-6' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Audit acme-api/ })).toBeDefined()

  // Clicking a completed row STILL opens its full drawer with the completed summary
  const doneRowBtn = (await ui.findAll({ type: 'Button' })).find(b => String(b.props.label ?? '').endsWith(' done'))
  expect(doneRowBtn).toBeDefined()
  await ui.press({ key: String(doneRowBtn!.key) })
  expect(await ui.find({ type: 'Box', key: 'swarm-drawers' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /changeSets=60/ })).toBeDefined()

  // Clicking Collapse returns to 3 most recent completed rows
  await ui.press({ key: 'swarm-done-toggle' })
  expect((await ui.find({ type: 'Button', key: 'swarm-done-toggle' }))?.props.label).toBe('Show all (7)')
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-3' })).toBeUndefined()
  await ui.unmount()
})

test('0.8.4 completed swarm cap & untitled fallback: finished swarm >12 collapses to 12 with toggle, and missing title displays roster name', { ...delegating, timeoutMs: 25_000 }, async ($, on) => {
  const seen = setup(on)
  await start($)
  const tasks = DEMO_MODULES.slice(0, 15).map(m => ({ task: `Check ${m}`, class: 'explore' }))
  await delegate($, tasks)
  for (let i = 1; i <= 15; i += 1) {
    await seen.clock.advance(500)
    await finish($, `agent-${i}`, `Checked ${DEMO_MODULES[i - 1]}`)
  }
  await seen.clock.advance(300)

  const ui = await jevUi($, 58)
  expect(await ui.find({ type: 'Text', text: 'Agent Swarm · 0 working · 15/15 done' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Completed · 15' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'swarm-done-toggle' }))?.props.label).toBe('Show all (15)')
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-11' })).toBeDefined()
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-12' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Complete (15/15)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '100%' })).toBeDefined()

  await ui.press({ key: 'swarm-done-toggle' })
  expect((await ui.find({ type: 'Button', key: 'swarm-done-toggle' }))?.props.label).toBe('Collapse')
  expect(await ui.find({ type: 'Box', key: 'swarm-done-row-14' })).toBeDefined()
  await ui.unmount()

  // Untitled subagent (no title) still displays its roster name so the row is never blank
  await $.tool.call({ tool: 'Read', tool_use_id: 'r-untitled', file_path: '/src/fallback.ts', agentId: 'untitled-sub' } as never)
  await seen.clock.advance(300)
  const untitledUi = await jevUi($, 58)
  expect(await untitledUi.find({ type: 'Box', key: 'swarm-row-0' })).toBeDefined()
  expect(await untitledUi.find({ type: 'Text', text: 'Read fallback.ts' })).toBeDefined()
  const row0Texts = (await untitledUi.findAll({ type: 'Text' })).map(t => String(t.text ?? ''))
  // Must have a non-empty semibold fallback roster name on the live row
  const semiboldTexts = (await untitledUi.findAll({ type: 'Text' })).filter(t => t.props.weight === 'semibold').map(t => String(t.text ?? ''))
  expect(semiboldTexts.some(t => /^[A-Z][a-z]+$/.test(t))).toBe(true)
  expect(row0Texts.some(t => t.includes('Read fallback.ts'))).toBe(true)
  await untitledUi.unmount()
})
