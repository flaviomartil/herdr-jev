import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetDelegation } from '../hooks/delegation'
import { resetModPane, agentRows, cleanSnippet, formatClaudeModelDisplay } from '../hooks/mod-pane'
import { resetActivity } from '../hooks/activity'
import { avatar, avatarSignature } from '../hooks/identity-core'
import { BAND_PROPS, CWD, PANE_PROPS, wire } from './support'

const row = (agentId: string, client: string, model: string | null, status: string, lastLine: string) => ({
  agentId,
  client,
  model,
  status,
  startedAt: 1,
  lastLine,
})
const THREE = {
  'agent-a': row('agent-a', 'codex', 'luna', 'running', 'editing parser'),
  'agent-b': row('agent-b', 'agy', 'flash', 'failed', 'quota'),
  'agent-c': row('agent-c', 'claude', 'haiku', 'done', 'finished'),
}
const jevUi = ($: Engine) => $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })

function assertNoNestedButtons(buttons: readonly { key?: string; children?: unknown[] }[]) {
  const walk = (nodes: unknown[], parentKey: string) => {
    for (const child of nodes) {
      if (typeof child !== 'object' || child === null) continue
      const el = child as { type?: string; key?: string; children?: unknown[] }
      expect(el.type, `nested Button (${el.key ?? 'unnamed'}) inside Button (${parentKey})`).not.toBe('Button')
      if (Array.isArray(el.children)) walk(el.children, parentKey)
    }
  }
  for (const btn of buttons) {
    if (Array.isArray(btn.children)) walk(btn.children, String(btn.key ?? 'unnamed'))
  }
}

test('mod pane: 3 agents of distinct CLIs render Hero Arc Cards with real titles, distinct CLI badges, and stable roster', { options: { delegation: true } }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 't1', tasks: [{ task: 'Find the config' }, { task: 'Find a', prefer: 'codex' }, { task: 'Find b', prefer: 'agy' }] } as never)
  const ui = await jevUi($)
  // Real task titles take the headline (never Ada/Bo/Cass stealing the title when real titles exist)
  for (const text of ['Find the config', 'Find a', 'Find b']) {
    expect(await ui.find({ type: 'Text', text })).toBeDefined()
  }
  expect(await ui.find({ type: 'Text', text: /^(Ada|Bo|Cass)$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /\d+%/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'codex' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'agy' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^claude$/ })).toBeUndefined()
  // Single KPI strip with no redundant Working (3) or ◆ lead header
  expect(await ui.find({ type: 'Text', text: /^Working \(/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^◆ lead/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Needs you' })).toBeDefined()
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  for (const section of ['Proposals', 'Lockouts', 'Working · ATIVOS']) {
    expect(await ui.find({ type: 'Text', text: new RegExp(section) })).toBeUndefined()
  }
  assertNoNestedButtons(await ui.findAll({ type: 'Button' }))
  const first = (await ui.findAll({ type: 'Text', text: /^(Find the config|Find a|Find b)$/ })).map(t => t.text)
  expect(first).toEqual(['Find the config', 'Find a', 'Find b'])
  await ui.unmount()
  const again = await jevUi($)
  expect((await again.findAll({ type: 'Text', text: /^(Find the config|Find a|Find b)$/ })).map(t => t.text)).toEqual(first)
  const rows = agentRows({ delegations: [], roster: {}, plan: null, asks: [], workers: {}, usage: null, external: THREE as never })
  expect(new Set(rows.map(r => r.kind))).toEqual(new Set(['codex', 'agy', 'haiku']))
  expect(new Set(rows.map(r => avatarSignature(avatar(r.kind, r.id)))).size).toBe(3)
  expect(rows.map(r => r.state)).toEqual(['working', 'failed', 'done'])
})

test('mod pane: empty state and no herdr needed', async ($, on) => {
  resetDelegation()
  resetModPane()
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /No active agents/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Needs you/ })).toBeUndefined()
})

const delegate = ($: Engine, tasks: unknown[]) =>
  $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 't9', tasks } as never)
const NAME = /^(Ada|Bo|Cass|Dev|Ede|Fen)$/
const delegating = { options: { delegation: true } }

test('mod pane: a delegation started after the pane is mounted redraws it', delegating, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /No active agents/ })).toBeDefined()
  await delegate($, [{ task: 'Find the config' }])
  expect(await ui.find({ type: 'Text', text: 'Find the config' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /No active agents/ })).toBeUndefined()
})

test('mod pane: names survive a reload through the stored roster', delegating, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  seen.saved.set('jev.roster', { stored: 5 })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await delegate($, [{ task: 'Find the config' }])
  // Hero Card and Grid both display the real task title while roster stores the reloaded index ('Gus') for drawer/button/commands
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: 'Find the config' })).toBeDefined()
  await ui.press({ key: 'view-toggle' })
  const rowBtn = (await ui.findAll({ type: 'Button' })).find(b => String(b.props.label ?? '').includes('Gus'))
  expect(rowBtn).toBeDefined()
  await ui.press({ key: String(rowBtn!.key) })
  expect(await ui.find({ type: 'Text', text: /001 · Gus/ })).toBeDefined()
  expect(seen.saved.get('jev.roster')).toMatchObject({ stored: 5 })
  await ui.unmount()
})

test('mod pane: text uses theme tokens, avatars carry a background, runs are merged', { options: { delegation: true, pixelCrew: true } }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await delegate($, [{ task: 'Find the config' }])
  const ui = await jevUi($)
  const texts = await ui.findAll({ type: 'Text' })
  for (const t of texts) if (typeof t.props.color === 'string' && t.props.color.startsWith('#')) expect(t.props.backgroundColor).toBeDefined()
  expect((await ui.find({ type: 'Text', text: 'Ada' }))?.props.color).toBe('remember')
  const cells = texts.filter(t => typeof t.props.color === 'string' && t.props.color.startsWith('#'))
  expect(cells.length).toBeLessThan(12)
})

test('mod pane: a narrow pane drops the avatar', { options: { delegation: true, pixelCrew: true } }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await delegate($, [{ task: 'Find the config' }])
  const ui = await $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev', bodyColumns: 30 } })
  expect((await ui.findAll({ type: 'Text' })).some(t => typeof t.props.color === 'string' && t.props.color.startsWith('#'))).toBe(false)
  expect(await ui.find({ type: 'Text', text: 'Ada' })).toBeDefined()
})

test("mod pane: run ids are unique across sessions so stored names never collide", delegating, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: "/home/user" })
  on("fs.read", () => ({ value: "" }))
  seen.runHook = async () => ({ exitCode: 0, stdout: "/bin/x", stderr: "" })
  await $.session.start({ cwd: CWD, surface: "terminal", isInteractive: true })
  await delegate($, [{ task: "Find the config" }, { task: "Find a" }])
  await jevUi($)
  const ids = Object.keys(seen.saved.get("jev.roster") as Record<string, number>)
  expect(ids).toHaveLength(2)
  for (const id of ids) expect(id).toMatch(/^[0-9a-z]{6,}-run-\d+$/)
})

test('mod pane: Hero Arc cards open directly for 1..3 active agents with single KPI strip, horizontal Progress row, sticky scroll, and widget glance', delegating, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  seen.usage.rateLimits = [{ kind: 'seven_day', percentUsed: 53 }]
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 53 }], changed: ['rateLimits'] })
  await delegate($, [{ task: 'Working task' }, { task: 'Finished task with a very long description that should truncate nicely' }])
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', file_path: '/src/a.ts', agentId: 'sub-done' } as never)
  await $.turn.complete({ turnId: 't-done', reason: 'answer', answer: 'Login passed validation on the first screen', agentId: 'sub-done' } as never)
  await seen.clock.advance(300)
  const ui = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev', isFocused: true },
  })
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  expect(await ui.find({ type: 'Box', key: 'pane-header' })).toBeDefined()
  const scroll = await ui.find({ type: 'Box', key: 'pane-scroll' })
  expect(scroll?.props.overflowY).toBe('scroll')
  expect(await ui.find({ type: 'Box', key: 'pane-footer' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /1-4 tabs · Enter expand · Esc close/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '2 active' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '· 1 done' })).toBeDefined()
  // No triple-stacked headers: Working (2) and ◆ lead are omitted when 1..3 Hero Arc Cards are shown
  expect(await ui.find({ type: 'Text', text: /^Working \(/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^◆ lead/ })).toBeUndefined()
  // overall-progress renders the bar and the count as direct horizontal row siblings (no JSX Fragment wrapper!)
  const overallProgress = await ui.find({ type: 'Box', key: 'overall-progress' })
  expect(overallProgress?.props.flexDirection).toBe('row')
  expect(overallProgress?.children).toHaveLength(2)
  expect(await ui.find({ type: 'Text', text: 'Progress' })).toBeUndefined()
  const quota = await ui.find({ type: 'Text', text: '7d 53%' })
  expect(quota?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: /━/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /─/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Needs you/ })).toBeUndefined()
  // 2 active agents render directly as rounded Arc Agent Cards (#27272a border)
  const boxes = await ui.findAll({ type: 'Box' })
  const heroCards = boxes.filter(b => typeof b.key === 'string' && b.key.startsWith('hero-card-'))
  expect(heroCards).toHaveLength(2)
  expect(heroCards.every(b => b.props.borderStyle === 'round' && b.props.borderColor === '#27272a')).toBe(true)
  // Expanding a finished agent opens its bordered Arc detail drawer
  await ui.press({ key: 'tg-sub-done' })
  expect(await ui.find({ type: 'Box', key: 'log-sub-done' })).toBeDefined()
  assertNoNestedButtons(await ui.findAll({ type: 'Button' }))
  await ui.unmount()

  // Widget placement renders compact 2-3 line glance layout
  const widget = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'desktop',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev', placement: 'widget' as const, bodyColumns: 32 },
  })
  expect(await widget.find({ type: 'Box', key: 'jev-widget' })).toBeDefined()
  expect(await widget.find({ type: 'Text', text: /● 2 active/ })).toBeDefined()
  expect(await widget.find({ type: 'Box', key: 'pane-scroll' })).toBeUndefined()
  await widget.unmount()
})

test('mod pane: kill-gone and per-card Stop buttons terminate missing agents, call TaskStop, and drop active count', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const stopped: string[] = []
  on('tool.call', { tool: 'TaskStop' }, (_$, e) => {
    stopped.push(String((e as unknown as Record<string, unknown>).task_id ?? ''))
    return { result: 'stopped' }
  })
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  seen.alive.push({ id: 'sub-a', status: 'running' }, { id: 'sub-b', status: 'running' })
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', file_path: '/a', agentId: 'sub-a' } as never)
  await $.tool.call({ tool: 'Read', tool_use_id: 'r2', file_path: '/b', agentId: 'sub-b' } as never)
  await seen.clock.advance(2000)
  seen.alive.splice(0, 2)
  await seen.clock.advance(2000)
  await seen.clock.advance(2000)

  let ui = await jevUi($)
  expect((await ui.find({ type: 'Button', key: 'kill-gone' }))?.props.label).toBe('Stop missing (2)')
  expect((await ui.find({ type: 'Button', key: 'kill-sub-a' }))?.props.label).toBe('× Stop')
  expect(await ui.find({ type: 'Text', text: '0 active' })).toBeDefined()

  await ui.press({ key: 'kill-sub-a' })
  expect(stopped).toContain('sub-a')
  await ui.unmount()

  ui = await jevUi($)
  expect((await ui.find({ type: 'Button', key: 'kill-gone' }))?.props.label).toBe('Stop missing (1)')
  await ui.press({ key: 'kill-gone' })
  expect(stopped).toContain('sub-b')
  await ui.unmount()

  ui = await jevUi($)
  expect(await ui.find({ type: 'Button', key: 'kill-gone' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /missing/ })).toBeUndefined()
  await ui.unmount()
})

test('mod pane: /jev clean and /jev kill terminate missing or named agents', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const stopped: string[] = []
  on('tool.call', { tool: 'TaskStop' }, (_$, e) => {
    stopped.push(String((e as unknown as Record<string, unknown>).task_id ?? ''))
    return { result: 'stopped' }
  })
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  seen.alive.push({ id: 'sub-1', status: 'running' }, { id: 'sub-2', status: 'running' })
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', file_path: '/a', agentId: 'sub-1' } as never)
  await $.tool.call({ tool: 'Read', tool_use_id: 'r2', file_path: '/b', agentId: 'sub-2' } as never)
  await seen.clock.advance(2000)
  seen.alive.pop()
  await seen.clock.advance(2000)
  await seen.clock.advance(2000)

  const run = (args: string) => $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
  expect(await run('clean')).toEqual({ text: 'Stopped 1 missing agent.' })
  expect(stopped).toContain('sub-2')
  expect(await run('clean')).toEqual({ text: 'No missing agents to stop.' })

  expect(await run('kill Ada')).toMatchObject({ text: 'Stopped agent Ada (sub-1).' })
  expect(stopped).toContain('sub-1')
  expect(await run('kill nope')).toEqual({ text: 'Agent not found: nope' })
  expect(await run('kill')).toEqual({ text: 'Usage: /jev kill <name|id>' })
})

test('cleanSnippet strips markdown formatting from agent summaries', () => {
  expect(cleanSnippet('**APROVADO.** Os sete achados')).toBe('APROVADO. Os sete achados')
  expect(cleanSnippet('Skill usada: `acme-f3a0`')).toBe('Skill usada: acme-f3a0')
  expect(cleanSnippet('## Titulo\n- **BLOQUEANTE**, por um achado')).toBe('Titulo BLOQUEANTE, por um achado')
  expect(cleanSnippet('> citacao simples')).toBe('citacao simples')
})

test('mod pane separates recent history and reaped agents cleanly and hides band when pane is placed', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  on('ui.panes', () => ({ value: [{ id: 'jev', title: 'Jev', isPlaced: true, isShown: true, isFocused: false }] }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  for (let i = 0; i < 7; i += 1) {
    const id = `done-${i}`
    await $.tool.call({ tool: 'Read', tool_use_id: `r-d-${i}`, file_path: `/src/d${i}.ts`, agentId: id } as never)
    await $.turn.complete({
      turnId: `t-d-${i}`,
      reason: 'answer',
      answer: i === 6 ? '**APROVADO.** Skill usada: `acme-f3a0`' : `Concluido item ${i}`,
      agentId: id,
    } as never)
    await seen.clock.advance(5)
  }
  for (let i = 0; i < 5; i += 1) {
    const id = `reaped-${i}`
    await $.tool.call({ tool: 'Read', tool_use_id: `r-p-${i}`, file_path: `/src/p${i}.ts`, agentId: id } as never)
    await $.turn.complete({ turnId: `t-p-${i}`, reason: 'error', answer: 'sumiu (reaped)', agentId: id } as never)
    await seen.clock.advance(5)
  }
  await seen.clock.advance(300)

  const band = await $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  expect((await band.findAll({ type: 'Button' })).some(b => /failed|active|done/.test(String(b.props.label ?? '')))).toBe(false)
  await band.unmount()

  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /Working/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Recent \(7\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /7\/7/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /failed/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /5 reaped/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /APROVADO\. Skill usada: acme-f3a0/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\*\*APROVADO\.\*\*/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Concluido item 0' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'hist-toggle' }))?.props.label).toBe('▸ Show all (7)')
  expect((await ui.find({ type: 'Button', key: 'reaped-toggle' }))?.props.label).toBe('▸ 5 stopped (reaped)')
  expect(await ui.find({ type: 'Text', text: /sumiu \(reaped\)/ })).toBeUndefined()

  await ui.press({ key: 'hist-toggle' })
  expect(await ui.find({ type: 'Text', text: 'Concluido item 0' })).toBeDefined()
  await ui.press({ key: 'reaped-toggle' })
  expect(await ui.find({ type: 'Text', text: /sumiu \(reaped\)/ })).toBeDefined()
  await ui.unmount()
})

test('mod pane shows warm model badges and task titles on active Hero cards and [model·effort] chips on recent/reaped cards with deduplication', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await $.agent.spawn({ subagentType: 'herdr-jev:haiku-xhigh', prompt: 'Fix auth parser', description: 'Fix auth parser' } as never)
  await $.tool.call({ tool: 'Read', tool_use_id: 'r-auth', file_path: '/src/auth.ts', agentId: 'agent-1' } as never)
  await $.agent.spawn({ subagentType: 'Explore', model: 'claude-opus-5-5', prompt: 'Audit routes', description: 'Audit routes' } as never)
  await seen.clock.advance(300)

  let ui = await jevUi($)
  // Active 1..3 Hero Arc Cards render real bold titles + warm ✳ model badges + inline step timeline
  expect(await ui.find({ type: 'Text', text: 'Fix auth parser' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Sonnet · xhigh' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Read auth.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Opus 5.5' })).toBeDefined()
  expect(await ui.findAll({ type: 'Text', text: 'Audit routes' })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: '✳' })).toBeDefined()
  await ui.unmount()

  await $.turn.complete({ turnId: 't-1', reason: 'answer', answer: 'Found 2 bugs in parser', agentId: 'agent-1' } as never)
  await $.turn.complete({ turnId: 't-2', reason: 'answer', answer: 'Audit routes', agentId: 'agent-2' } as never)
  await $.agent.spawn({ subagentType: 'herdr-jev:haiku-xhigh', prompt: 'Find stale job', description: 'Stale job' } as never)
  await $.turn.complete({ turnId: 't-3', reason: 'error', answer: 'sumiu (reaped)', agentId: 'agent-3' } as never)
  await seen.clock.advance(300)

  ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /^sonnet·xhigh · \d+s$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^opus-5\.5 · \d+s$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\[/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Fix auth parser' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Found 2 bugs in parser' })).toBeDefined()
  expect(await ui.findAll({ type: 'Text', text: 'Audit routes' })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: /^»/ })).toBeUndefined()
  await ui.press({ key: 'reaped-toggle' })
  expect(await ui.find({ type: 'Text', text: /haiku·xhigh/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Stale job' })).toBeDefined()
  await ui.unmount()

  const rows = agentRows({
    delegations: [{ id: 'del-1', worker: 'claude-subagent', model: 'claude-haiku-5-5', effort: 'xhigh', class: 'fix', state: 'running', task: 'Fix bug', act: 'a-del' }],
    workers: { 'a-wrk': { taskId: 't-1', agentId: 'a-wrk', role: 'reviewer', writes: false, model: 'opus-5', lastTool: null, toolCount: 0, startedAt: 1 } },
    plan: { objective: 'Obj', advisorModel: 'fable', roles: {}, tasks: [{ id: 't-1', title: 'Review PR', role: 'reviewer', writes: false, model: 'opus-5', effort: 'high', reason: '', deps: [], paths: [], checks: [], state: 'running', review: false, reviewModel: null, toolCount: 0 }] },
    external: { 'a-ext': { agentId: 'a-ext', client: 'codex', model: 'luna', status: 'running', startedAt: 1, lastLine: 'scanning' } },
    activity: {
      'a-del': { id: 'a-del', startedAt: 1, updatedAt: 2, endedAt: null, steps: 0, toolCount: 0, tools: {}, line: '', snippet: '', log: [], percent: null, stepDone: null, stepTotal: null, tokens: 0, attempt: null, phase: null, end: null, model: 'haiku', effort: 'low', title: 'Custom act title' },
      'a-act': { id: 'a-act', startedAt: 1, updatedAt: 2, endedAt: null, steps: 0, toolCount: 0, tools: {}, line: 'Read a.ts', snippet: '', log: [], percent: null, stepDone: null, stepTotal: null, tokens: 0, attempt: null, phase: null, end: null, model: 'haiku', effort: 'xhigh', title: 'Native task' },
    },
    roster: {},
    asks: [],
    usage: null,
  })
  expect(rows.find(r => r.id === 'del-1')).toMatchObject({ model: 'claude-haiku-5-5', effort: 'xhigh', title: 'Custom act title' })
  expect(rows.find(r => r.id === 'a-wrk')).toMatchObject({ model: 'opus-5', effort: 'high', title: 'Review PR' })
  expect(rows.find(r => r.id === 'a-ext')).toMatchObject({ model: 'luna', effort: null, title: null })
  expect(rows.find(r => r.id === 'a-act')).toMatchObject({ kind: 'haiku', model: 'haiku', effort: 'xhigh', title: 'Native task' })
})

test('waiting and unchanged activity flushes are suppressed cleanly', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  resetActivity()
  on('tool.check', { tool: 'Write' }, () => ({ decision: 'ask' }) as never)
  const seen = wire(on)
  let body = `${JSON.stringify({ type: 'start' })}\n`
  seen.runHook = async (argv) => {
    if (argv[0] === 'tail') return { exitCode: 0, stdout: body.slice(Number(argv[2]?.slice(1)) - 1), stderr: '' }
    if (argv.includes('panes')) return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: '/state/runs/x/events.jsonl', host: 'background' }), stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  on('fs.stat', () => ({ value: { kind: 'file', size: new TextEncoder().encode(body).length, mtimeMs: 0, isLink: false } }))
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'Read', tool_use_id: 'r-w', file_path: '/src/w.ts', agentId: 'sub-w' } as never)
  await $.tool.check({ tool: 'Write', tool_use_id: 'w1', file_path: '/src/w.ts', agentId: 'sub-w' } as never)
  const crewSetsAfterFirst = seen.sets['herdr-jev.crew'] ?? 0
  const toastsAfterFirst = seen.toasts.length
  await $.tool.check({ tool: 'Write', tool_use_id: 'w2', file_path: '/src/w.ts', agentId: 'sub-w' } as never)
  expect(seen.sets['herdr-jev.crew']).toBe(crewSetsAfterFirst)
  expect(seen.toasts).toHaveLength(toastsAfterFirst)

  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd-dup', tasks: [{ task: 'Find a', prefer: 'codex' }] } as never)
  await seen.clock.advance(1100)
  await seen.clock.advance(300)
  const actSetsAfterStart = seen.sets['herdr-jev.activity'] ?? 0
  body += 'not-json-ignored-line\n'
  await seen.clock.advance(1100)
  await seen.clock.advance(300)
  expect(seen.sets['herdr-jev.activity']).toBe(actSetsAfterStart)
})

test('0.8.2 regression: no duplicate close button and 48-col pane shows unclipped timer + ↓99k on Hero Arc Card and a compact 1m · ↓99k footer on recent rows', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  resetActivity()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  on('turn.step', async function* (_$, e) {
    const usage = { model: 'haiku', input_tokens: 90_000, output_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'working', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await $.agent.spawn({ subagentType: 'herdr-jev:haiku-xhigh', prompt: 'Audit billing routes', description: 'Audit billing routes' } as never)
  const stepA = $.turn.step({ agentId: 'agent-1', turnId: 't-a1', index: 0, model: 'claude-haiku-4-5', messageCount: 1 })
  for (;;) {
    const r = await stepA.next()
    if (r.done) break
  }
  await $.tool.call({ tool: 'Read', tool_use_id: 'r-99k', file_path: '/src/billing/routes.ts', agentId: 'agent-1' } as never)
  await seen.clock.advance(65_000)

  const ui = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev', bodyColumns: 48, isFocused: true },
  })
  // Bug 1: no duplicate × button in TabBar
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  // Bug 2: Hero Arc Card shows full right-aligned timer + compact ↓99k metric unclipped at 48 cols
  const timer = await ui.find({ type: 'Text', text: '◔ 1:05' })
  expect(timer).toBeDefined()
  expect(timer?.props.tabular).toBe(true)
  const metric = await ui.find({ type: 'Text', text: '↓99k · 1 step' })
  expect(metric).toBeDefined()
  expect(metric?.props.tabular).toBe(true)
  // Root Hero Arc Card sits flush with innerW (46) without wasting 2 cols on a hidden hub header
  const rowBox = await ui.find({ type: 'Box', key: 'agent-1' })
  expect(rowBox?.props.width).toBe(46)
  expect(rowBox?.props.paddingLeft).toBe(0)
  await ui.unmount()

  // Complete the agent and verify Recent row at 48 cols also shows the compact 1m · ↓99k footer unclipped
  await $.turn.complete({ turnId: 't-a1', reason: 'answer', answer: 'Done auditing billing routes', agentId: 'agent-1' } as never)
  await seen.clock.advance(300)
  const recentUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev', bodyColumns: 48 },
  })
  expect(await recentUi.find({ type: 'Button', key: 'close' })).toBeUndefined()
  expect(await recentUi.find({ type: 'Text', text: /^(.+ · )?1m · ↓99k$/ })).toBeDefined()
  await recentUi.unmount()
})

test('Arc Pro Hero Agent Card renders inline step timeline on mount, expands to clickable diffs + × Stop with zero nested Buttons, and updates Waiting timer', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  resetActivity()
  let seenRef: ReturnType<typeof wire> | null = null
  on('tool.call', { tool: 'Read' }, async () => {
    if (seenRef !== null) await seenRef.clock.advance(900)
    return { result: 'export const ok = true' } as never
  })
  on('tool.call', { tool: 'Edit' }, async () => {
    if (seenRef !== null) await seenRef.clock.advance(1200)
    return {
      result: {
        filePath: '/src/api/rate-limit.ts',
        structuredPatch: [
          { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' const limit = 10', '+const burst = 20'] },
        ],
      },
    } as never
  })
  on('tool.check', { tool: 'Write' }, () => ({ decision: 'ask' }) as never)

  const seen = wire(on)
  seenRef = seen
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  await $.agent.spawn({ subagentType: 'herdr-jev:haiku-xhigh', prompt: 'Harden rate limit', description: 'Harden rate limit' } as never)
  await $.tool.call({ tool: 'Read', tool_use_id: 'step-r1', file_path: '/src/api/routes.ts', agentId: 'agent-1' } as never)
  await $.tool.call({ tool: 'Edit', tool_use_id: 'step-e1', file_path: '/src/api/rate-limit.ts', old_string: 'const limit = 10', new_string: 'const limit = 10\nconst burst = 20', agentId: 'agent-1' } as never)
  await seen.clock.advance(900)

  const ui = await jevUi($)

  // Default (unexpanded) Hero Card ALREADY renders header, live ◔ 0:03 timer, hairline divider, inline steps, and live Client shimmer!
  expect(await ui.find({ type: 'Box', key: 'hero-card-agent-1' })).toBeDefined()
  expect(await ui.find({ type: 'Box', key: 'arc-head-agent-1' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Harden rate limit' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '◔ 0:03' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Read routes.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '0.9s' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Edit rate-limit.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '1.2s' })).toBeDefined()
  const shimmer = await ui.find({ type: 'Client', key: 'shimmer-agent-1' })
  expect(shimmer).toBeDefined()
  expect(shimmer?.props.module).toBe('hooks/arc-shimmer-client.tsx')
  assertNoNestedButtons(await ui.findAll({ type: 'Button' }))

  // Clicking the card header toggles full expansion with vertical │ rail, clickable steps, and × Stop (zero nested Buttons!)
  await ui.press({ key: 'tg-agent-1' })
  expect(await ui.find({ type: 'Text', text: '│' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '⌄' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'kill-exp-agent-1' }))?.props.label).toBe('× Stop')
  assertNoNestedButtons(await ui.findAll({ type: 'Button' }))

  // Clicking the Edit step expands its unified diff via <Code format="diff">
  await ui.press({ key: 'step-agent-1-step-e1' })
  expect(await ui.find({ type: 'Text', text: '⌃' })).toBeDefined()
  const stepCode = await ui.find({ type: 'Code' })
  expect(stepCode).toBeDefined()
  expect(stepCode?.props.format).toBe('diff')
  expect(String(stepCode?.props.source)).toContain('+const burst = 20')

  // Trigger waiting approval state at 0:06 -> status switches to ✋ Waiting 0:06
  await seen.clock.advance(3000)
  await $.tool.check({ tool: 'Write', tool_use_id: 'w-ask', file_path: '/src/api/rate-limit.ts', agentId: 'agent-1' } as never)
  expect(await ui.find({ type: 'Text', text: '✋ Waiting 0:06' })).toBeDefined()
  await ui.unmount()

  // Non-Client surface (vscode) renders Arc shimmer fallback cleanly without mounting Client
  const vscodeUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'vscode',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev' },
  })
  expect(await vscodeUi.find({ type: 'Client' })).toBeUndefined()
  expect(await vscodeUi.find({ type: 'Box', key: 'arc-head-agent-1' })).toBeDefined()
  await vscodeUi.unmount()
})

test('ArcDiffCard renders multi-file Proposal diffs with clickable file tabs, diff code, and Reject/Approve', { options: { delegation: true, improve: true }, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  resetActivity()
  const multiDiff = [
    'diff --git a/src/api/rate-limit.ts b/src/api/rate-limit.ts',
    '--- a/src/api/rate-limit.ts',
    '+++ b/src/api/rate-limit.ts',
    '@@ -1,1 +1,3 @@',
    ' export const limit = 10',
    '+export const burst = 20',
    '+export const windowMs = 60000',
    'diff --git a/src/api/routes.ts b/src/api/routes.ts',
    '--- a/src/api/routes.ts',
    '+++ b/src/api/routes.ts',
    '@@ -5,2 +5,2 @@',
    '-app.use(oldLimiter)',
    '+app.use(rateLimit())',
  ].join('\n')

  const proposalPath = '/home/user/.local/state/herdr-jev/proposals/p-deadbeef.json'
  const fs = new Map<string, string>([
    [
      proposalPath,
      JSON.stringify({
        id: 'p-deadbeef',
        kind: 'rule',
        name: 'add-rate-limit',
        project: 'demo',
        pattern: '429',
        count: 4,
        sessions: 2,
        evidence: ['429 spike'],
        target: '/home/user/.claude/rules/add-rate-limit.md',
        content: 'rate limit rule',
        diff: multiDiff,
        status: 'pending',
        createdAt: 1,
      }),
    ],
  ])
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', (_$, e) => {
    const val = fs.get(e.path)
    if (val === undefined) throw new Error('ENOENT')
    return { value: val } as never
  })
  on('fs.write', (_$, e) => {
    fs.set(e.path, e.text)
    return { value: undefined } as never
  })
  on('fs.list', (_$, e) => {
    const names = [...fs.keys()]
      .filter(p => p.startsWith(`${e.path}/`) && !p.slice(e.path!.length + 1).includes('/'))
      .map(p => p.slice(e.path!.length + 1))
    if (names.length === 0) throw new Error('ENOENT')
    return { value: names.map(name => ({ name, kind: 'file', size: 0, mtimeMs: 1, isLink: false })) } as never
  })
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const ui = await jevUi($)
  await ui.press({ key: 'df-p-deadbeef' })
  expect(await ui.find({ type: 'Box', key: 'prop-diff-p-deadbeef-card' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'prop-diff-p-deadbeef-tab-0' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'prop-diff-p-deadbeef-tab-1' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'rate-limit.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'routes.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Nothing is written until you approve.' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'prop-diff-p-deadbeef-approve' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'prop-diff-p-deadbeef-reject' })).toBeDefined()

  const firstCode = await ui.find({ type: 'Code' })
  expect(firstCode?.props.format).toBe('diff')
  expect(String(firstCode?.props.source)).toContain('+export const burst = 20')

  // Clicking the second file tab switches the diff code to routes.ts
  await ui.press({ key: 'prop-diff-p-deadbeef-tab-1' })
  const secondCode = await ui.find({ type: 'Code' })
  expect(String(secondCode?.props.source)).toContain('+app.use(rateLimit())')
  await ui.unmount()
})

test('0.8.2 redesign: suppresses dead 0% bar, shows sleek bar only when percent > 0, caps inline timeline at 4 steps with 24-step expand, and switches to compact 2-line Arc cards at 4..6 agents', { ...delegating, timeoutMs: 25_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  resetActivity()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  expect(formatClaudeModelDisplay('claude-opus-5-5')).toBe('Opus 5.5')
  expect(formatClaudeModelDisplay('claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
  expect(formatClaudeModelDisplay('?')).toBe('Claude')

  // 1 active agent reporting 0/6 (0%) must NEVER render a flat grey 0% progress bar!
  await $.agent.spawn({ subagentType: 'Explore', model: 'claude-opus-5-5', prompt: 'Inspect acme-api', description: 'Inspect acme-api' } as never)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_step', tool_use_id: 's0', done: 0, total: 6, note: 'starting scan', agentId: 'agent-1' } as never)
  for (let i = 1; i <= 6; i += 1) {
    await $.tool.call({ tool: 'Read', tool_use_id: `r-acme-${i}`, file_path: `/src/acme-api/mod-${i}.ts`, agentId: 'agent-1' } as never)
  }
  await seen.clock.advance(300)

  let ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: '1 active' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '0%' })).toBeUndefined()
  expect(await ui.find({ type: 'Box', key: 'hero-prog-agent-1' })).toBeUndefined()
  // Collapsed Hero Card shows last 4 inline steps + "+N earlier steps" caption
  expect(await ui.find({ type: 'Text', text: 'Read mod-6.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Read mod-3.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Read mod-1.ts' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /\+\d+ earlier steps/ })).toBeDefined()

  // Expanding reveals earlier steps up to 24 cleanly
  await ui.press({ key: 'tg-agent-1' })
  expect(await ui.find({ type: 'Text', text: 'Read mod-1.ts' })).toBeDefined()
  assertNoNestedButtons(await ui.findAll({ type: 'Button' }))

  // Advancing progress to 2/6 (33% > 0) renders the sleek progress bar cleanly
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_step', tool_use_id: 's2', done: 2, total: 6, note: 'parsed routes', agentId: 'agent-1' } as never)
  await seen.clock.advance(300)
  expect(await ui.find({ type: 'Box', key: 'hero-prog-agent-1' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '33%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'step 2/6' })).toBeDefined()
  await ui.unmount()

  // Spawning 4 more active agents (5 total -> 4..6 tier) switches to compact 2-line Arc cards with real titles first (no Hero borders, no Ada/Bo stealing titles)
  for (const name of ['audit-routes', 'verify-schema', 'check-cache', 'lint-worker']) {
    await $.agent.spawn({ subagentType: 'Explore', model: 'claude-haiku-4-5', prompt: `Check ${name}`, description: `Check ${name}` } as never)
  }
  await seen.clock.advance(300)
  ui = await jevUi($)
  expect(await ui.find({ type: 'Box', key: 'hero-card-agent-1' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Working (5)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Check audit-routes' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Check lint-worker' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^(Ada|Bo|Cass|Dev|Ede)$/ })).toBeUndefined()
  assertNoNestedButtons(await ui.findAll({ type: 'Button' }))
  await ui.unmount()
})

test('0.8.2 sanitization: redacts secrets and strips ANSI/bidi chars across Hero Card titles and inline steps', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  resetActivity()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const bearerDemo = ['Bea', 'rer ', 'demo-secret-token-4242'].join('')
  await $.agent.spawn({
    subagentType: 'Explore',
    model: 'claude-opus-5-5',
    prompt: 'Inspect acme-api',
    description: `\x1b[31mInspect acme-api\x1b[0m \u202e${bearerDemo}`,
  } as never)
  await $.tool.call({
    tool: 'Bash',
    tool_use_id: 'b-sec',
    command: `curl -H "Authorization: ${bearerDemo}" https://api.acme.example/v1`,
    agentId: 'agent-1',
  } as never)
  await seen.clock.advance(300)

  const ui = await jevUi($)
  const allText = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('\n')
  expect(allText).toContain('Inspect acme-api')
  expect(allText).toContain('[REDACTED]')
  expect(allText).not.toContain('demo-secret-token-4242')
  expect(allText).not.toContain('[31m')
  expect(allText).not.toContain('\u202e')
  await ui.unmount()
})
