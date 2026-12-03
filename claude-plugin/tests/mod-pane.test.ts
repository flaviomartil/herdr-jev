import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetDelegation } from '../hooks/delegation'
import { resetModPane, agentRows, cleanSnippet } from '../hooks/mod-pane'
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
const jevUi = ($: Engine) => $.ui.mount({ plugin: 'harness', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })

test('mod pane: 3 agents of distinct CLIs get stable names, distinct avatars and their states', { options: { delegation: true } }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'mcp__harness__harness_delegate', tool_use_id: 't1', tasks: [{ task: 'Find the config' }, { task: 'Find a', prefer: 'codex' }, { task: 'Find b', prefer: 'agy' }] } as never)
  const ui = await jevUi($)
  for (const text of ['Ada', 'Bo', 'Cass']) {
    expect(await ui.find({ type: 'Text', text })).toBeDefined()
  }
  expect(await ui.find({ type: 'Text', text: /\d+%/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'codex' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'agy' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'claude' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Trabalhando/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Precisa de voce/ })).toBeDefined()
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  for (const section of ['Nada pendente', 'Modelos e proxies', 'Propostas', 'Sem propostas', 'Lockouts']) {
    expect(await ui.find({ type: 'Text', text: new RegExp(section) })).toBeUndefined()
  }
  const first = (await ui.findAll({ type: 'Text', text: /^(Ada|Bo|Cass)$/ })).map(t => t.text)
  await ui.unmount()
  const again = await jevUi($)
  expect((await again.findAll({ type: 'Text', text: /^(Ada|Bo|Cass)$/ })).map(t => t.text)).toEqual(first)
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
  expect(await ui.find({ type: 'Text', text: /Nenhum agente ativo/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Nada pendente/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Precisa de voce/ })).toBeUndefined()
})

const delegate = ($: Engine, tasks: unknown[]) =>
  $.tool.call({ tool: 'mcp__harness__harness_delegate', tool_use_id: 't9', tasks } as never)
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
  expect(await ui.find({ type: 'Text', text: /Nenhum agente ativo/ })).toBeDefined()
  await delegate($, [{ task: 'Find the config' }])
  expect(await ui.find({ type: 'Text', text: 'Ada' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Nenhum agente ativo/ })).toBeUndefined()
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
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: 'Gus' })).toBeDefined()
  expect(seen.saved.get('jev.roster')).toMatchObject({ stored: 5 })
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
  const ui = await $.ui.mount({ plugin: 'harness', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev', bodyColumns: 30 } })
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

test('mod pane: sleek default cards show continuous progress bars, summary card, quota bars and unbroken finished rows', delegating, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  seen.usage.rateLimits = [{ kind: 'seven_day', percentUsed: 53 }]
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: {}, rateLimits: [{ kind: 'seven_day', percentUsed: 53 }], changed: ['rateLimits'] })
  await delegate($, [{ task: 'Working task' }, { task: 'Finished task with a very long description that should truncate nicely' }])
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', file_path: '/src/a.ts', agentId: 'sub-done' } as never)
  await $.turn.complete({ turnId: 't-done', reason: 'answer', answer: 'O login funcionou perfeitamente na primeira tela apos validar todos os campos', agentId: 'sub-done' } as never)
  await seen.clock.advance(300)
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Resumo ·/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Progresso' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Cota 7d' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '53%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /█/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /░/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Precisa de voce/ })).toBeUndefined()
  const boxes = await ui.findAll({ type: 'Box' })
  const rowBoxes = boxes.filter(b => b.props.flexDirection === 'row')
  expect(rowBoxes.some(b => b.props.flexShrink === 0)).toBe(true)
})

test('mod pane: kill-gone and per-card encerrar buttons terminate gone agents, call TaskStop, and drop active count', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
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
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', file_path: '/a', agentId: 'sub-a' } as never)
  await $.tool.call({ tool: 'Read', tool_use_id: 'r2', file_path: '/b', agentId: 'sub-b' } as never)
  await seen.clock.advance(2000)
  await seen.clock.advance(2000)

  let ui = await jevUi($)
  expect(await ui.find({ type: 'Button', key: 'kill-gone', label: 'encerrar sumidos (2)' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'kill-sub-a', label: '× encerrar' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Resumo · 0 ativos/ })).toBeDefined()

  await ui.press({ key: 'kill-sub-a' })
  expect(stopped).toContain('sub-a')
  await ui.unmount()

  ui = await jevUi($)
  expect(await ui.find({ type: 'Button', key: 'kill-gone', label: 'encerrar sumidos (1)' })).toBeDefined()
  await ui.press({ key: 'kill-gone' })
  expect(stopped).toContain('sub-b')
  await ui.unmount()

  ui = await jevUi($)
  expect(await ui.find({ type: 'Button', key: 'kill-gone' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /sumiu/ })).toBeUndefined()
  await ui.unmount()
})

test('mod pane: /jev clean and /jev kill terminate gone or named agents', { ...delegating, timeoutMs: 20_000 }, async ($, on) => {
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
  seen.alive.push({ id: 'sub-1', status: 'running' })
  await $.tool.call({ tool: 'Read', tool_use_id: 'r1', file_path: '/a', agentId: 'sub-1' } as never)
  await $.tool.call({ tool: 'Read', tool_use_id: 'r2', file_path: '/b', agentId: 'sub-2' } as never)
  await seen.clock.advance(2000)
  await seen.clock.advance(2000)

  const run = (args: string) => $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
  expect(await run('clean')).toEqual({ text: 'Encerrados 1 agente(s) sumido(s).' })
  expect(stopped).toContain('sub-2')
  expect(await run('clean')).toEqual({ text: 'Nenhum agente sumido para encerrar.' })

  expect(await run('kill Ada')).toMatchObject({ text: 'Agente Ada (sub-1) encerrado.' })
  expect(stopped).toContain('sub-1')
  expect(await run('kill nope')).toEqual({ text: 'Agente nao encontrado: nope' })
  expect(await run('kill')).toEqual({ text: 'Uso: /jev kill <nome|id>' })
})

test('cleanSnippet strips markdown formatting from agent summaries', () => {
  expect(cleanSnippet('**APROVADO.** Os sete achados')).toBe('APROVADO. Os sete achados')
  expect(cleanSnippet('Skill usada: `topfield-f3a0`')).toBe('Skill usada: topfield-f3a0')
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
      answer: i === 6 ? '**APROVADO.** Skill usada: `topfield-f3a0`' : `Concluido item ${i}`,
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

  const band = await $.ui.mount({ plugin: 'harness', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
  expect(await band.find({ type: 'Button', label: /falharam|ativo|pronto/ })).toBeUndefined()
  await band.unmount()

  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /Trabalhando/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Recentes \(7\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /7\/7/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /erro/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /5 reaped/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /APROVADO\. Skill usada: topfield-f3a0/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\*\*APROVADO\.\*\*/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Concluido item 0' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'hist-toggle', label: '▸ ver todos (7)' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'reaped-toggle', label: '▸ 5 encerrados (reaped)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /sumiu \(reaped\)/ })).toBeUndefined()

  await ui.press({ key: 'hist-toggle' })
  expect(await ui.find({ type: 'Text', text: 'Concluido item 0' })).toBeDefined()
  await ui.press({ key: 'reaped-toggle' })
  expect(await ui.find({ type: 'Text', text: /sumiu \(reaped\)/ })).toBeDefined()
  await ui.unmount()
})
