import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { cardText, emptyTally } from '../hooks/turn-card'
import { BAND_PROPS, CWD, wire } from './support'

const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
const band = ($: Engine) => $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS })
const turnStart = ($: Engine) => $.turn.start({ turnId: 'turn-1', text: 'do it' } as never)
const turnEnd = ($: Engine) => $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 'turn-1', reason: 'answer' } as never)

const work = async ($: Engine) => {
  await $.tool.call({ tool: 'Edit', file_path: `${CWD}/src/a.ts`, old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Edit', file_path: `${CWD}/src/a.ts`, old_string: 'b', new_string: 'c' })
  await $.tool.call({ tool: 'Write', file_path: `${CWD}/src/b.ts`, content: 'x' })
  await $.tool.call({ tool: 'Bash', command: 'bun test' })
  await $.tool.call({ tool: 'Bash', command: 'bun test FAIL' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "feat: x"' })
  await $.agent.spawn({ prompt: 'implement it', subagentType: 'general-purpose' } as never)
}

const failing = (on: Parameters<typeof wire>[0]) =>
  on('tool.call', { tool: 'Bash' }, (_$, e) =>
    String((e as { command?: unknown }).command ?? '').includes('FAIL') ? { result: { interrupted: false }, isError: true } : { result: { interrupted: false } },
  )

test('the card text counts files, tests, commits and delegated runs in English and omits zero failures', () => {
  expect(cardText({ files: ['a', 'b'], passed: 1, failed: 1, commits: 1, delegated: 2 })).toBe(
    'Turn · 2 files · tests ✓1 ✗1 · 1 commit · 2 delegated',
  )
  expect(cardText({ files: ['a'], passed: 3, failed: 0, commits: 0, delegated: 0 })).toBe('Turn · 1 file · tests ✓3')
  expect(cardText({ ...emptyTally(), files: ['a'] })).toBe('Turn · 1 file')
  expect(cardText(emptyTally())).toBeNull()
})

test('the card shows once at turn complete with semantic colors, opens Evidence on press, and hides on the next prompt', async ($, on) => {
  failing(on)
  const seen = wire(on)
  await start($)
  await turnStart($)
  await work($)

  const during = await band($)
  expect(await during.find({ type: 'Button', key: 'turn-card-open' })).toBeUndefined()
  await during.unmount()

  await turnEnd($)
  const shown = await band($)
  const btn = await shown.find({ type: 'Button', key: 'turn-card-open' })
  expect(btn).toBeDefined()
  expect(btn?.props.label).toContain('Turn · 2 files · tests ✓1 ✗1 · 1 commit · 1 delegated')
  expect((await shown.find({ type: 'Text', text: '✓1' }))?.props.color).toBe('success')
  expect((await shown.find({ type: 'Text', text: '✗1' }))?.props.color).toBe('error')

  await shown.press({ key: 'turn-card-open' })
  expect(seen.state.get('herdr-jev.jevTab')).toBe('evidence')
  expect(seen.opened).toContain('jev')
  await shown.unmount()

  await $.prompt.submit({ text: 'next' } as never)
  const hidden = await band($)
  expect(await hidden.find({ type: 'Button', key: 'turn-card-open' })).toBeUndefined()
  await hidden.unmount()
})

test('a turn with nothing to report shows no card and each turn counts from zero', async ($, on) => {
  failing(on)
  wire(on)
  await start($)
  await turnStart($)
  await work($)
  await turnEnd($)
  await $.prompt.submit({ text: 'next' } as never)
  await turnStart($)
  await turnEnd($)
  const ui = await band($)
  expect(await ui.find({ type: 'Button', key: 'turn-card-open' })).toBeUndefined()
  await ui.unmount()
})

test('the turnCard option off never shows the card', { options: { turnCard: false } }, async ($, on) => {
  failing(on)
  wire(on)
  await start($)
  await turnStart($)
  await work($)
  await turnEnd($)
  const ui = await band($)
  expect(await ui.find({ type: 'Button', key: 'turn-card-open' })).toBeUndefined()
  await ui.unmount()
})

test('a slash command or attachment prompt resets the counts even without a turn start', async ($, on) => {
  failing(on)
  wire(on)
  await start($)
  await turnStart($)
  await work($)
  await turnEnd($)
  await $.prompt.submit({ text: '/harness wait' } as never)
  await turnEnd($)
  const command = await band($)
  expect(await command.find({ type: 'Button', key: 'turn-card-open' })).toBeUndefined()
  await command.unmount()

  await work($)
  await $.prompt.submit({ text: 'see this', attachments: [{ kind: 'image' }] } as never)
  await turnEnd($)
  const attached = await band($)
  expect(await attached.find({ type: 'Button', key: 'turn-card-open' })).toBeUndefined()
  await attached.unmount()
})
