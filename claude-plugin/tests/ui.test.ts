import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { BAND_PROPS, BESIDE_PROPS, CWD, finish, makePlan, PANE_PROPS, pendingReport, planState, runTask, STATUS_PROPS, wire } from './support'

const SURFACES = ['terminal', 'desktop'] as const

const THREE = {
  objective: 'Ship the parser',
  tasks: [
    { title: 'Add parser' },
    { title: 'Design the data model' },
    { title: 'Read the logs', deps: ['Add parser'] },
  ],
}

const bandUi = ($: Engine, surface: 'terminal' | 'desktop', props: typeof BAND_PROPS = BAND_PROPS) =>
  $.ui.mount({ plugin: 'herdr-jev', surface, component: 'AbovePrompt', props })

const besideUi = ($: Engine, surface: 'terminal' | 'desktop', props: typeof BESIDE_PROPS = BESIDE_PROPS) =>
  $.ui.mount({ plugin: 'herdr-jev', surface, component: 'BesidePrompt', props })

const statusUi = ($: Engine, props: typeof STATUS_PROPS = STATUS_PROPS) =>
  $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'StatusLine', props })

const paneUi = async ($: Engine, surface: 'terminal' | 'desktop' = 'terminal', props: typeof PANE_PROPS = PANE_PROPS) => {
  const ui = await $.ui.mount({ plugin: 'herdr-jev', surface, component: 'Pane', requestId: 'jev', props })
  await ui.press({ key: 'tab-tasks' })
  return ui
}

const FILL = /^━+$/
const FREE = /^─+$/

test('AbovePrompt, BesidePrompt and StatusLine fall through while there is no plan', { options: { autoRun: false } }, async ($, on) => {
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (const surface of SURFACES) {
    const ui = await bandUi($, surface)
    expect(await ui.find({ type: 'engine' })).toBeDefined()
    await ui.unmount()

    const beside = await besideUi($, surface)
    expect(await beside.find({ type: 'engine' })).toBeDefined()
    await beside.unmount()
  }
  const status = await statusUi($)
  expect(await status.find({ type: 'engine' })).toBeDefined()
  await status.unmount()
})

test('normal plan keeps AbovePrompt clear while StatusLine and BesidePrompt show live ambient status', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, THREE)

  for (const surface of SURFACES) {
    const above = await bandUi($, surface)
    expect(await above.find({ type: 'engine' })).toBeDefined()
    expect(await above.find({ type: 'Text', text: 'Add parser' })).toBeUndefined()
    await above.unmount()

    const beside = await besideUi($, surface)
    expect(await beside.find({ type: 'Text', text: '○ 0/3 0%' })).toBeDefined()
    expect(await beside.findAll({ type: 'Button' })).toHaveLength(0)
    await beside.unmount()
  }

  const queuedStatus = await statusUi($)
  expect((await queuedStatus.findAll({ type: 'Box' })).some(box => box.props.borderStyle !== undefined)).toBe(false)
  expect((await queuedStatus.find({ type: 'Text', text: '○' }))?.props.color).toBe('inactive')
  expect(await queuedStatus.find({ type: 'Text', text: 'Add parser' })).toBeDefined()
  expect((await queuedStatus.find({ type: 'Text', text: FREE }))?.props.dimColor).toBe(true)
  expect(await queuedStatus.find({ type: 'Text', text: FILL })).toBeUndefined()
  expect(await queuedStatus.find({ type: 'Text', text: '0/3' })).toBeDefined()
  const percent = await queuedStatus.find({ type: 'Text', text: '0%' })
  expect(percent?.props.weight === 'semibold' || percent?.props.bold === true).toBe(true)
  expect(percent?.props.color).toBeUndefined()
  expect(await queuedStatus.findAll({ type: 'Button' })).toHaveLength(0)
  await queuedStatus.unmount()

  await runTask($)
  const runningStatus = await statusUi($)
  expect((await runningStatus.find({ type: 'Text', text: '●' }))?.props.color).toBe('claude')
  expect(await runningStatus.find({ type: 'Text', text: 'Add parser' })).toBeDefined()
  expect(await runningStatus.find({ type: 'Text', text: '0s' })).toBeDefined()
  await runningStatus.unmount()

  for (const surface of SURFACES) {
    const beside = await besideUi($, surface)
    expect(await beside.find({ type: 'Text', text: '● 0/3 0%' })).toBeDefined()
    await beside.unmount()
  }
  expect(planState(seen)?.tasks[0]?.state).toBe('running')
})

test('StatusLine bar fills proportionally and preserves existing status text', async ($, on) => {
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'Reading', tasks: [{ title: 'Read the logs' }, { title: 'Read the config', deps: ['Read the logs'] }] })
  await finish($, 'agent-1', 'Found it.')

  const ui = await statusUi($)
  expect((await ui.find({ type: 'Text', text: FILL }))?.props.color).toBe('claude')
  expect((await ui.find({ type: 'Text', text: FREE }))?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: '1/2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '50%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Read the config' })).toBeDefined()
  await ui.unmount()

  // Stacks below user status line when maxRows >= 2
  const stacked = await statusUi($, { ...STATUS_PROPS, text: 'branch main', maxRows: 2 })
  expect(await stacked.find({ type: 'engine' })).toBeDefined()
  expect(await stacked.find({ type: 'Box', key: 'jev-status-line' })).toBeDefined()
  await stacked.unmount()
})

test('urgent failed and needs-you states surface in AbovePrompt, open Tasks, hide cleanly and yield to survey', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, THREE)
  await runTask($)
  await finish($, 'agent-1', 'done')

  // In review: AbovePrompt stays clear while StatusLine shows review
  const reviewingAbove = await bandUi($, 'terminal')
  expect(await reviewingAbove.find({ type: 'engine' })).toBeDefined()
  expect(await reviewingAbove.find({ type: 'Box', key: 'urgent-plan' })).toBeUndefined()
  await reviewingAbove.unmount()

  const reviewingStatus = await statusUi($)
  expect((await reviewingStatus.find({ type: 'Text', text: '●' }))?.props.color).toBe('claude')
  expect(await reviewingStatus.find({ type: 'Text', text: 'review' })).toBeDefined()
  await reviewingStatus.unmount()

  // Failure surfaces in AbovePrompt, BesidePrompt and StatusLine
  await finish($, 'agent-2', 'Bad.\nREVIEW_GATE_VERDICT: CHANGES_REQUIRED')
  for (const surface of SURFACES) {
    const ui = await bandUi($, surface)
    expect((await ui.find({ type: 'Text', text: '!' }))?.props.color).toBe('error')
    expect((await ui.find({ type: 'Text', text: /Failed: Add parser/ }))?.props.color).toBe('error')
    expect((await ui.find({ type: 'Button', key: 'open-tasks' }))?.props.label).toBe('Open Tasks')
    expect((await ui.find({ type: 'Button', key: 'hide' }))?.props.label).toBe('×')
    await ui.press({ key: 'open-tasks' })
    expect(seen.opened).toContain('jev')
    expect(seen.state.get('herdr-jev.jevTab')).toBe('tasks')
    await ui.unmount()

    const beside = await besideUi($, surface)
    expect(await beside.find({ type: 'Text', text: '! failed' })).toBeDefined()
    await beside.unmount()

    const survey = await bandUi($, surface, { ...BAND_PROPS, hasSurvey: true })
    expect(await survey.find({ type: 'engine' })).toBeDefined()
    expect(await survey.find({ type: 'Box', key: 'urgent-plan' })).toBeUndefined()
    await survey.unmount()
  }

  const failStatus = await statusUi($)
  expect((await failStatus.find({ type: 'Text', text: '!' }))?.props.color).toBe('error')
  expect((await failStatus.find({ type: 'Text', text: 'failed' }))?.props.color).toBe('error')
  expect((await failStatus.find({ type: 'Text', text: '0%' }))?.props.color).toBe('error')
  await failStatus.unmount()

  // Needs you surfaces in AbovePrompt, BesidePrompt and StatusLine, and Hide dismisses it
  await runTask($, planState(seen)?.tasks[0]?.id)
  await finish($, 'agent-3', 'Blocked.\nNEEDS_YOU: which library?')
  for (const surface of SURFACES) {
    const ui = await bandUi($, surface)
    expect((await ui.find({ type: 'Text', text: '?' }))?.props.color).toBe('warning')
    expect((await ui.find({ type: 'Text', text: /Needs you \(1\): which library\?/ }))?.props.color).toBe('warning')
    await ui.unmount()

    const beside = await besideUi($, surface)
    expect(await beside.find({ type: 'Text', text: '? 1 needs you' })).toBeDefined()
    await beside.unmount()
  }

  const needsStatus = await statusUi($)
  expect((await needsStatus.find({ type: 'Text', text: '?' }))?.props.color).toBe('warning')
  expect((await needsStatus.find({ type: 'Text', text: 'needs you' }))?.props.color).toBe('warning')
  expect((await needsStatus.find({ type: 'Text', text: '0%' }))?.props.color).toBe('warning')
  await needsStatus.unmount()

  const dismiss = await bandUi($, 'terminal')
  await dismiss.press({ key: 'hide' })
  expect(await dismiss.find({ type: 'engine' })).toBeDefined()
  await dismiss.unmount()
})

test('StatusLine names the failed task while another one runs', async ($, on) => {
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'Two', tasks: [{ title: 'Add a' }, { title: 'Add b' }] })
  await finish($, 'agent-1', 'x', 'error')

  const ui = await statusUi($)
  expect((await ui.find({ type: 'Text', text: '!' }))?.props.color).toBe('error')
  expect(await ui.find({ type: 'Text', text: 'Add b' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: 'failed: Add a' }))?.props.color).toBe('error')
  await ui.unmount()
})

test('StatusLine shows approved with harness review pending, then Done and auto-hides after 20s', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'One thing', tasks: [{ title: 'Add parser' }] })
  await runTask($)
  await finish($, 'agent-1', 'done')
  await finish($, 'agent-2', 'Clean.\nREVIEW_GATE_VERDICT: APPROVE')

  const ui = await statusUi($)
  expect((await ui.find({ type: 'Text', text: '◆' }))?.props.color).toBe('warning')
  expect((await ui.find({ type: 'Text', text: 'review pending' }))?.props.color).toBe('warning')
  expect((await ui.find({ type: 'Text', text: 'approved 1' }))?.props.dimColor).toBe(true)
  await ui.unmount()

  const pane = await paneUi($)
  await pane.press({ key: 'refresh-review' })
  await pane.unmount()
  expect(planState(seen)?.tasks[0]?.state).toBe('verified')

  const doneStatus = await statusUi($)
  expect((await doneStatus.find({ type: 'Text', text: '✓' }))?.props.color).toBe('success')
  expect(await doneStatus.find({ type: 'Text', text: 'Done' })).toBeDefined()
  expect(await doneStatus.find({ type: 'Text', text: '1/1' })).toBeDefined()
  const percent = await doneStatus.find({ type: 'Text', text: '100%' })
  expect(percent?.props.color).toBe('success')
  expect(percent?.props.weight === 'semibold' || percent?.props.bold === true).toBe(true)
  expect((await doneStatus.find({ type: 'Text', text: FILL }))?.props.color).toBe('success')
  await seen.clock.advance(19000)
  expect(await doneStatus.find({ type: 'Text', text: 'Done' })).toBeDefined()
  await seen.clock.advance(2000)
  expect(await doneStatus.find({ type: 'engine' })).toBeDefined()
  await doneStatus.unmount()
})

test('a pending review keeps tasks approved and a failed refresh is reported', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'One thing', tasks: [{ title: 'Add parser' }] })
  await runTask($)
  await finish($, 'agent-1', 'done')
  await finish($, 'agent-2', 'Clean.\nREVIEW_GATE_VERDICT: APPROVE')

  seen.reviewExit = 1
  seen.reviewBody = pendingReport()
  const pane = await paneUi($)
  await pane.press({ key: 'refresh-review' })
  expect(planState(seen)?.tasks[0]?.state).toBe('approved')
  expect(await pane.find({ type: 'Text', text: /Review: pending_judge · verify ready, auto pending_judge/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /1 approved, harness review: pending_judge/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /harness review pending/ })).toBeUndefined()

  const status = await statusUi($)
  expect(await status.find({ type: 'Text', text: 'review: pending_judge' })).toBeDefined()
  await status.unmount()

  seen.failCli = true
  seen.reviewBody = {}
  await pane.press({ key: 'refresh-review' })
  expect(planState(seen)?.tasks[0]?.state).toBe('approved')
  await pane.unmount()
})

test('review running shows in StatusLine and the pane, and a second refresh never runs a second review', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'One thing', tasks: [{ title: 'Add parser' }] })
  await runTask($)
  await finish($, 'agent-1', 'done')
  await finish($, 'agent-2', 'Clean.\nREVIEW_GATE_VERDICT: APPROVE')

  let release: () => void = () => undefined
  seen.reviewGate = new Promise<void>(resolve => {
    release = resolve
  })

  const pane = await paneUi($)
  const first = pane.press({ key: 'refresh-review' })
  await seen.clock.advance(1)
  expect(seen.state.get('herdr-jev.isReviewRunning')).toBe(true)

  const status = await statusUi($)
  expect(await status.find({ type: 'Text', text: 'review running' })).toBeDefined()
  await status.unmount()

  await pane.press({ key: 'refresh-review' })
  expect(seen.runs.filter(argv => argv[1] === 'review')).toHaveLength(1)

  release()
  await first
  expect(seen.runs.filter(argv => argv[1] === 'review')).toHaveLength(1)
  expect(seen.state.get('herdr-jev.isReviewRunning')).toBe(false)
  expect(planState(seen)?.tasks[0]?.state).toBe('verified')
  await pane.unmount()
})

test('the Tasks tab header, bar, sections, footer and buttons on every surface', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, THREE)
  const plan = planState(seen)

  for (const surface of SURFACES) {
    const ui = await paneUi($, surface)
    const obj = await ui.find({ type: 'Text', text: 'Ship the parser' })
    expect(obj?.props.weight === 'semibold' || obj?.props.bold === true).toBe(true)
    expect((await ui.find({ type: 'Text', text: 'planned now' }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Text', text: '0%' })).toBeDefined()
    expect((await ui.find({ type: 'Box', key: 'bar' }))?.props.flexGrow).toBe(1)
    expect((await ui.find({ type: 'Text', text: FREE }))?.props.dimColor).toBe(true)
    expect((await ui.find({ type: 'Button', key: 'run-ready' }))?.props.label).toBe('Run ready')
    expect((await ui.find({ type: 'Button', key: 'refresh-review' }))?.props.label).toBe('Refresh review')
    expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'Needs you' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: '☐' })).toBeUndefined()

    expect(await ui.find({ type: 'Button', key: 'section-queued' })).toBeDefined()
    for (const task of plan?.tasks ?? []) {
      expect(await ui.find({ type: 'Text', text: task.id.slice(0, 7) })).toBeDefined()
      expect((await ui.find({ type: 'Button', key: `fold-${task.id}` }))?.props.label).toBe('▸')
    }
    expect(await ui.find({ type: 'Text', text: 'implementer · sonnet-5 · high' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'reader · haiku-4-5 · medium' })).toBeDefined()
    expect((await ui.findAll({ type: 'Text', text: '●' })).some(one => one.props.dimColor === true)).toBe(true)
    const footer = await ui.find({ type: 'Text', text: 'demo · advisor fable-5-1 · review not run · auto-run off · auto-review off' })
    expect(footer?.props.dimColor).toBe(true)
    await ui.unmount()
  }
})

test('the Done section starts folded and its heading unfolds it, on both surfaces', async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'Reading', tasks: [{ title: 'Read the logs' }, { title: 'Read the config', deps: ['Read the logs'] }] })
  await finish($, 'agent-1', 'Found it.')
  const logs = planState(seen)?.tasks[0]?.id ?? ''

  for (const surface of SURFACES) {
    const ui = await paneUi($, surface)
    expect(await ui.find({ type: 'Button', key: 'section-working' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: `fold-${logs}` })).toBeUndefined()
    expect((await ui.find({ type: 'Button', key: 'section-done' }))?.props.label).toBe('Done …')
    await ui.press({ key: 'section-done' })
    expect(await ui.find({ type: 'Button', key: `fold-${logs}` })).toBeDefined()
    await ui.press({ key: 'section-done' })
    expect(await ui.find({ type: 'Button', key: `fold-${logs}` })).toBeUndefined()
    await ui.unmount()
  }
})

test('native ui.close and /jev close close the unified Jev pane without a duplicate TabBar close button', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, THREE)
  const ui = await paneUi($)
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  await $.command.run({ command: 'jev', args: 'close', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
  expect(seen.closed).toContain('jev')
  await ui.unmount()
})

test('the Tasks footer reports the auto settings', async ($, on) => {
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'One', tasks: [{ title: 'Read the logs' }] })
  const ui = await paneUi($)
  expect(await ui.find({ type: 'Text', text: /auto-run on · auto-review off/ })).toBeDefined()
  await ui.unmount()
})

test('the Tasks tab unfolds the running task with its key and value block and colours rows by state', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, THREE)
  await runTask($)
  await seen.clock.advance(12000)
  const first = planState(seen)?.tasks[0]?.id ?? ''

  for (const surface of SURFACES) {
    const ui = await paneUi($, surface)
    expect((await ui.find({ type: 'Button', key: `fold-${first}` }))?.props.label).toBe('▾')
    expect((await ui.find({ type: 'Text', text: '◐' }))?.props.color).toBe('claude')
    expect(await ui.find({ type: 'Text', text: /agent-1 · starting · 12s/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: 'worker' }))?.props.dimColor).toBe(true)
    expect((await ui.find({ type: 'Text', text: 'review' }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Text', text: 'by opus-5' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: `rerun-${first}` })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: '12s' })).toBeDefined()
    await ui.unmount()
  }

  await finish($, 'agent-1', 'done')
  const reviewing = await paneUi($)
  expect((await reviewing.find({ type: 'Text', text: '◐' }))?.props.dimColor).toBe(true)
  expect((await reviewing.find({ type: 'Button', key: `fold-${first}` }))?.props.label).toBe('▸')
  expect(await reviewing.find({ type: 'Text', text: 'reviewer · opus-5' })).toBeDefined()
  await reviewing.unmount()

  await finish($, 'agent-2', 'Clean.\nREVIEW_GATE_VERDICT: APPROVE')
  const approved = await paneUi($)
  expect(await approved.find({ type: 'Button', key: 'section-approved' })).toBeDefined()
  expect((await approved.find({ type: 'Text', text: '●' }))?.props.color).toBe('warning')
  await approved.unmount()
})

test('the fold button reveals deps, reason and review, clicking the row title folds again', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, THREE)
  const first = planState(seen)?.tasks[0]?.id ?? ''
  const logs = planState(seen)?.tasks[2]?.id ?? ''

  for (const surface of SURFACES) {
    const ui = await paneUi($, surface)
    expect(await ui.find({ type: 'Text', text: `after ${first}` })).toBeUndefined()
    await ui.press({ key: `fold-${logs}` })
    expect((await ui.find({ type: 'Button', key: `fold-${logs}` }))?.props.label).toBe('▾')
    expect((await ui.find({ type: 'Text', text: 'deps' }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Text', text: `after ${first}` })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /reader because/ })).toBeDefined()
    await ui.press({ key: `title-${logs}` })
    expect(await ui.find({ type: 'Text', text: `after ${first}` })).toBeUndefined()
    await ui.unmount()
  }
})

test('the Tasks tab keeps the stale note and the advisor mismatch on one warning line', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on, { model: 'claude-sonnet-5-5' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  seen.failModels = true
  await makePlan($, THREE)

  for (const surface of SURFACES) {
    const ui = await paneUi($, surface)
    const line = await ui.find({ type: 'Text', text: /advisor model is sonnet-5-5, expected Fable · Herdr-Jev data is stale/ })
    expect(line?.props.color).toBe('warning')
    await ui.unmount()
  }
})

test('open questions render as a round warning box, and failed or needs-you rows offer Rerun', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, { objective: 'Ship', tasks: [{ title: 'Add parser', checks: ['pnpm test'] }] })
  await runTask($)
  await finish($, 'agent-1', 'Blocked.\nNEEDS_YOU: which library?')
  const first = planState(seen)?.tasks[0]?.id ?? ''

  for (const surface of SURFACES) {
    const ui = await paneUi($, surface)
    const box = (await ui.findAll({ type: 'Box' })).find(one => one.props.borderStyle === 'round' && one.props.borderColor === 'warning')
    expect(box).toBeDefined()
    const heading = await ui.find({ type: 'Text', text: 'Needs you · 1 task' })
    expect(heading?.props.weight === 'semibold' || heading?.props.bold === true).toBe(true)
    expect(heading?.props.color).toBe('warning')
    const ask = await ui.find({ type: 'Text', text: '☐ #1 Add parser' })
    expect(ask?.props.weight === 'semibold' || ask?.props.bold === true).toBe(true)
    expect(ask?.props.color).toBe('warning')
    expect(await ui.find({ type: 'Text', text: 'which library?' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: 'Done when: pnpm test' }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Button', key: 'section-needs' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: '●' }))?.props.color).toBe('warning')
    expect(await ui.find({ type: 'Button', key: `rerun-${first}` })).toBeUndefined()
    await ui.press({ key: `fold-${first}` })
    expect((await ui.find({ type: 'Text', text: 'note' }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Button', key: `rerun-${first}` })).toBeDefined()
    await ui.press({ key: `fold-${first}` })
    await ui.unmount()
  }

  const ui = await paneUi($)
  await ui.press({ key: `fold-${first}` })
  await ui.press({ key: `rerun-${first}` })
  expect(seen.spawns).toHaveLength(2)
  await ui.unmount()
})

test('the Tasks tab without a plan shows one dim line and the buttons', async ($, on) => {
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (const surface of SURFACES) {
    const ui = await paneUi($, surface)
    const line = await ui.find({ type: 'Text', text: 'No plan yet. Ask the advisor for one.' })
    expect(line?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Button', key: 'run-ready' })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'refresh-review' })).toBeDefined()
    await ui.unmount()
  }
})

test('Run ready in the Tasks tab starts the ready task, Refresh review runs herdr-jev review', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await makePlan($, THREE)

  const ui = await paneUi($)
  await ui.press({ key: 'run-ready' })
  expect(seen.spawns).toHaveLength(1)
  expect(seen.spawns[0]?.subagentType).toBe('herdr-jev:implementer')
  expect(await ui.find({ type: 'Text', text: /agent-1 · starting/ })).toBeDefined()

  await ui.press({ key: 'run-ready' })
  expect(seen.spawns).toHaveLength(1)

  await ui.press({ key: 'refresh-review' })
  expect(seen.runs).toContainEqual(['herdr-jev', 'review', '--json', '--timeout-ms', '540000'])
  expect(await ui.find({ type: 'Text', text: /Review: ready · verify ready, auto ready/ })).toBeDefined()
  await ui.unmount()
})

test('/harness opens the unified Jev pane on the Tasks tab', { options: { autoRun: false } }, async ($, on) => {
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ command: 'harness', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect(ran.text).toContain('Jev pane opened (tasks)')
  expect(seen.opened).toContain('jev')
  expect(seen.state.get('herdr-jev.jevTab')).toBe('tasks')
})
