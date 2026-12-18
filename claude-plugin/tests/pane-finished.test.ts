import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetActivity, tokensDown } from '../hooks/activity'
import { resetDelegation } from '../hooks/delegation'
import { resetModPane } from '../hooks/mod-pane'
import { finishedMeta } from '../hooks/pane-finished'
import { clampLines, compactElapsed } from '../hooks/pane-text'
import { CWD, PANE_PROPS, wire } from './support'

const TITLE = 'Audit billing routes and report every handler that skips the auth middleware on the export webhook and the legacy invoice endpoints'
const ANSWER =
  'Found three handlers without the auth middleware: the export route, the webhook route and the legacy invoice route, all of them reachable without a session and without any rate limit in front of them.'

const isMuted = (node: { props: Record<string, unknown> } | undefined): boolean =>
  node !== undefined && (node.props.dimColor === true || (typeof node.props.color === 'string' && node.props.color !== ''))

const jevUi = ($: Engine, props: Record<string, unknown> = {}) =>
  $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev', ...props },
  })

async function finishOne($: Engine, on: Parameters<typeof wire>[0], answer: string, runMs: number, limits: { kind: string; percentUsed: number }[] = []) {
  resetDelegation()
  resetModPane()
  resetActivity()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  seen.usage.rateLimits = limits
  on('turn.step', async function* (_$, e) {
    const usage = { model: 'sonnet', input_tokens: 1_700_000, output_tokens: 167_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'x', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  if (limits.length > 0) await $.session.measure({ context: { window: 200_000 }, rateLimits: limits, changed: ['rateLimits'] })
  await $.agent.spawn({ subagentType: 'herdr-jev:sonnet-xhigh', prompt: TITLE, description: TITLE } as never)
  const stepper = $.turn.step({ agentId: 'agent-1', turnId: 't-s', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })
  for (;;) {
    const r = await stepper.next()
    if (r.done) break
  }
  await seen.clock.advance(runMs)
  await $.turn.complete({ turnId: 't-1', reason: 'answer', answer, agentId: 'agent-1' } as never)
  await seen.clock.advance(300)
  return seen
}

test('clampLines wraps to the allowed lines and only adds an ellipsis when the text runs past them', () => {
  expect(clampLines('', 20, 2)).toEqual([])
  expect(clampLines('short title', 20, 2)).toEqual(['short title'])
  expect(clampLines('one two three four', 9, 2)).toEqual(['one two', 'three…'])
  expect(clampLines('one two three', 9, 2)).toEqual(['one two', 'three'])
  expect(clampLines('alpha beta gamma delta epsilon zeta', 12, 2)).toEqual(['alpha beta', 'gamma delta…'])
  expect(clampLines('alpha beta gamma delta epsilon zeta', 12, 3)).toEqual(['alpha beta', 'gamma delta', 'epsilon zeta'])
  expect(clampLines('supercalifragilisticexpialidocious', 10, 2)).toEqual(['supercalif', 'ragilisti…'])
  for (const width of [8, 20, 35]) {
    const lines = clampLines(TITLE, width, 2)
    expect(lines.length).toBeLessThanOrEqual(2)
    expect(lines.every(line => line.length <= width)).toBe(true)
    expect(lines[lines.length - 1]?.endsWith('…')).toBe(true)
  }
})

test('compactElapsed and tokensDown keep the pane numbers short', () => {
  expect(compactElapsed(5_400)).toBe('5s')
  expect(compactElapsed(2_438_000)).toBe('40m')
  expect(compactElapsed(3_600_000)).toBe('1h')
  expect(compactElapsed(3_720_000)).toBe('1h02m')
  expect(tokensDown(420)).toBe('↓420')
  expect(tokensDown(1_500)).toBe('↓1.5k')
  expect(tokensDown(337_000)).toBe('↓337k')
  expect(tokensDown(999_499)).toBe('↓999k')
  expect(tokensDown(1_000_000)).toBe('↓1.0M')
  expect(tokensDown(1_867_000)).toBe('↓1.9M')
  expect(tokensDown(12_400_000)).toBe('↓12M')
  expect(finishedMeta(['sonnet', '', '40m', '↓337k'], 40)).toBe('sonnet · 40m · ↓337k')
  expect(finishedMeta(['sonnet·xhigh', '40m', '↓337k'], 10)).toBe('sonnet·xh…')
})

test('a finished agent shows a bold two-line title, a muted two-line summary and a short right-aligned footer', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  await finishOne($, on, ANSWER, 40 * 60_000 + 38_000)
  const ui = await jevUi($, { bodyColumns: 40 })
  const textW = Math.max(18, 40 - 2 - 1) - 2
  const titleLines = clampLines(TITLE, textW, 2)
  const summaryLines = clampLines(ANSWER, textW, 2)
  expect(titleLines).toHaveLength(2)
  expect(summaryLines).toHaveLength(2)
  for (const line of titleLines) expect((await ui.find({ type: 'Text', text: line }))?.props.weight).toBe('semibold')
  for (const line of summaryLines) expect(isMuted(await ui.find({ type: 'Text', text: line }))).toBe(true)
  expect(titleLines[1]?.endsWith('…')).toBe(true)
  expect(summaryLines[1]?.endsWith('…')).toBe(true)
  expect(await ui.find({ type: 'Text', text: /^»/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^\[/ })).toBeUndefined()
  const footer = await ui.find({ type: 'Text', text: /^[a-z0-9.-]+(·[a-z]+)? · 40m · ↓1\.9M$/ })
  expect(footer).toBeDefined()
  expect(isMuted(footer)).toBe(true)
  expect(footer?.props.weight).toBeUndefined()
  const footerRow = await ui.find({ type: 'Box', key: 'ff-agent-1' })
  expect(footerRow?.props.justifyContent).toBe('flex-end')
  await ui.unmount()

  const wide = await jevUi($, { bodyColumns: 120 })
  expect((await wide.find({ type: 'Text', text: /^Audit billing routes and report every handler/ }))?.props.weight).toBe('semibold')
  expect(await wide.find({ type: 'Text', text: /^Found three handlers without the auth middleware/ })).toBeDefined()
  expect(await wide.findAll({ type: 'Text', text: /^(Found three|all of them)/ })).toHaveLength(2)
  await wide.unmount()
})

test('a 90% weekly quota is the only coloured figure in the pane header and the rest stays dim', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  await finishOne($, on, 'All good', 90_000, [{ kind: 'seven_day', percentUsed: 90 }])
  const ui = await jevUi($)
  expect((await ui.find({ type: 'Text', text: '1 done' }))?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: /active/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: '7d 90%' }))?.props.color).toBe('warning')
  expect((await ui.find({ type: 'Text', text: '↓1.9M' }))?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'Progress' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: '1/1' }))?.props.dimColor).toBe(true)
  await ui.press({ key: 'tab-tasks' })
  expect((await ui.find({ type: 'Text', text: 'week 90%' }))?.props.color).toBe('warning')
  await ui.unmount()
})

test('a 96% weekly quota turns red', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  await finishOne($, on, 'All good', 90_000, [{ kind: 'seven_day', percentUsed: 96 }])
  const ui = await jevUi($)
  expect((await ui.find({ type: 'Text', text: '7d 96%' }))?.props.color).toBe('error')
  await ui.press({ key: 'tab-tasks' })
  expect((await ui.find({ type: 'Text', text: 'week 96%' }))?.props.color).toBe('error')
  await ui.unmount()
})

test('a 60% weekly quota stays dim', { options: { delegation: true }, timeoutMs: 30_000 }, async ($, on) => {
  await finishOne($, on, 'All good', 90_000, [{ kind: 'seven_day', percentUsed: 60 }])
  const ui = await jevUi($)
  expect((await ui.find({ type: 'Text', text: '7d 60%' }))?.props.dimColor).toBe(true)
  expect((await ui.find({ type: 'Text', text: '7d 60%' }))?.props.color).toBeUndefined()
  await ui.unmount()
})
