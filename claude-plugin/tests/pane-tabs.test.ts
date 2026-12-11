import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetDelegation } from '../hooks/delegation'
import { resetModPane } from '../hooks/mod-pane'
import { CWD, PANE_PROPS, makePlan, wire } from './support'

const jevUi = ($: Engine) =>
  $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })

const runJev = ($: Engine, args: string) =>
  $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)

function setup(on: Parameters<typeof wire>[0]) {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  return seen
}

test('jev pane renders 4 Arc tabs with live badges, filters evidence with Select, renders Code output, copies, and switches to Tasks', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  on('tool.call', { tool: 'Bash' }, (_$, e) => {
    const cmd = String((e as { command?: unknown }).command ?? '')
    if (cmd.includes('FAIL')) return { result: { exitCode: 1, stderr: 'type error on line 4', interrupted: false }, isError: true }
    return { result: { exitCode: 0, stdout: 'all green', interrupted: false } }
  })
  const seen = setup(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'Bash', command: 'bun test' })
  await $.tool.call({ tool: 'Bash', command: 'bun run typecheck FAIL' })
  await makePlan($, {
    objective: 'Build tabbed pane',
    tasks: [
      { title: 'Add receipts module', checks: ['bun test'] },
      { title: 'Wire tabs UI', deps: ['Add receipts module'], checks: ['bun run typecheck'] },
    ],
  })

  const ui = await jevUi($)
  for (const [id, label] of [['agents', 'Agents'], ['evidence', 'Evidence'], ['tasks', 'Tasks'], ['doctor', 'Doctor']] as const) {
    expect((await ui.find({ type: 'Button', key: `tab-${id}` }))?.props.label).toBe(label)
  }
  // Native Pane frame draws the close button; TabBar never renders a duplicate × button
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  // TabBar live badges + divider (no redundant ── Section eyebrows)
  expect(await ui.find({ type: 'Text', text: ' ✗' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: ' 0/2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^─+$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^── / })).toBeUndefined()

  await ui.press({ key: 'tab-evidence' })
  expect(await ui.find({ type: 'Box', key: 'ev-summary-card' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'test ✓' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'lint ✗' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'build -' })).toBeDefined()
  const evButtonsBefore = (await ui.findAll({ type: 'Button' })).map(b => String(b.props.label ?? ''))
  expect(evButtonsBefore.some(l => /\[test\] bun test/.test(l))).toBe(true)
  expect(evButtonsBefore.some(l => /\[lint\] bun run typecheck FAIL/.test(l))).toBe(true)

  // Filter evidence via SDK Select
  expect(await ui.find({ type: 'Select', key: 'ev-filter' })).toBeDefined()
  await $.ui.select({ plugin: 'herdr-jev', key: 'ev-filter', value: 'fail' })
  const evButtonsFail = (await ui.findAll({ type: 'Button' })).map(b => String(b.props.label ?? ''))
  expect(evButtonsFail.some(l => /\[test\] bun test/.test(l))).toBe(false)
  expect(evButtonsFail.some(l => /\[lint\] bun run typecheck FAIL/.test(l))).toBe(true)
  await $.ui.select({ plugin: 'herdr-jev', key: 'ev-filter', value: 'all' })

  const evidence = seen.state.get('herdr-jev.evidence') as { id: string }[]
  await ui.press({ key: `ev-btn-${evidence[1]?.id}` })
  expect(await ui.find({ type: 'Text', text: /command: bun run typecheck FAIL/ })).toBeDefined()
  const outCode = await ui.find({ type: 'Code' })
  expect(outCode).toBeDefined()
  expect(String(outCode?.props.source)).toContain('type error on line 4')

  await ui.press({ key: 'ev-copy' })
  expect(seen.copied).toHaveLength(1)
  expect(seen.copied[0]?.text).toContain('bun run typecheck FAIL')
  expect(seen.copied[0]?.text).toContain('type error on line 4')

  await ui.press({ key: 'ev-close' })
  expect(await ui.find({ type: 'Text', text: /command: bun run typecheck FAIL/ })).toBeUndefined()

  await ui.press({ key: 'tab-tasks' })
  expect(await ui.find({ type: 'Text', text: 'Build tabbed pane' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Add receipts module' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Wire tabs UI' })).toBeDefined()
  await ui.press({ key: `fold-${(seen.state.get('herdr-jev.plan') as { tasks: { id: string }[] }).tasks[1]?.id}` })
  expect(await ui.find({ type: 'Text', text: /after hp-/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /bun run typecheck/ })).toBeDefined()
  await ui.unmount()
})

test('/jev subcommands switch tabs and return fallback text when unplaced', { timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'bun test' })
  await makePlan($, {
    objective: 'Tab CLI',
    tasks: [{ title: 'Add receipts module', checks: ['bun test'] }],
  })

  expect(await runJev($, 'evidence')).toMatchObject({ text: 'Jev pane opened (evidence).' })
  expect(seen.state.get('herdr-jev.jevTab')).toBe('evidence')
  expect(await runJev($, 'tasks')).toMatchObject({ text: 'Jev pane opened (tasks).' })
  expect(seen.state.get('herdr-jev.jevTab')).toBe('tasks')
  expect(await runJev($, 'agents')).toMatchObject({ text: 'Jev pane opened (agents).' })
  expect(seen.state.get('herdr-jev.jevTab')).toBe('agents')

  seen.unplaced = true
  const evText = await runJev($, 'evidence')
  expect(evText.text).toContain('test:✓')
  const taskText = await runJev($, 'tasks')
  expect(taskText.text).toContain('Add receipts module')
})

test('agents tab expanded details display per-agent token and cost summary', { options: { delegation: true }, timeoutMs: 20_000 }, async ($, on) => {
  const seen = setup(on)
  on('turn.step', async function* (_$, e) {
    const usage = { model: 'haiku', input_tokens: 1500, output_tokens: 250, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'done', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Read', tool_use_id: 'r-cost', file_path: '/src/a.ts', agentId: 'sub-1' } as never)
  const stream = $.turn.step({ agentId: 'sub-1', turnId: 't-sub', index: 0, model: 'claude-haiku-4-5', messageCount: 1 })
  for (;;) {
    const step = await stream.next()
    if (step.done) break
  }
  await seen.clock.advance(300)

  const ui = await jevUi($)
  await ui.press({ key: 'tg-sub-1' })
  expect(await ui.find({ type: 'Text', text: /tokens: in 1\.5k out 250 cache 2k/ })).toBeDefined()
})
