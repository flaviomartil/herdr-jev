import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetDelegation } from '../hooks/delegation'
import { resetModPane } from '../hooks/mod-pane'
import type { Activity } from '../types'
import { MAX_AGENTS, RING, TIMELINE_CAP, applyTail, cursorOf, isGenericHeartbeat, noteEnd, noteSnippet, noteStep, noteTool, noteToolEnd, parseTail, percentOf, publishActivity, resetActivity, setCursor, snapshotActivity, tokensDown } from '../hooks/activity'
import { extractToolOutcome, toolLine } from '../hooks/activity-hooks'
import { sanitizeCode } from '../hooks/pane-tabs'
import { CWD, PANE_PROPS, wire } from './support'

const live = { options: { delegation: true } }
const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
const jevUi = ($: Engine) => $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })

const acts = (seen: { state: Map<string, unknown> }): Record<string, Activity> => ((): Record<string, Activity> => { const raw = seen.state.get('herdr-jev.activity') as { shape?: string; value?: Record<string, Activity> } | undefined; return (raw?.shape === undefined ? raw : raw.value) as Record<string, Activity> ?? {} })()
const flush = (seen: { clock: { advance: (ms: number) => Promise<void> } }) => seen.clock.advance(300)

function setup(on: Parameters<typeof wire>[0]) {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  return seen
}

test('activity: a subagent tool.call updates its activity line and the pane shows it', live, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.tool.call({ tool: 'Read', tool_use_id: 'a1', file_path: '/src/foo.ts', agentId: 'sub-1' } as never)
  await $.tool.call({ tool: 'Bash', tool_use_id: 'a2', command: 'bun test', agentId: 'sub-1' } as never)
  await flush(seen)
  const act = acts(seen)['sub-1']
  expect(act?.line).toBe('Bash: bun test')
  expect(act?.toolCount).toBe(2)
  expect(act?.tools).toEqual({ Read: 1, Bash: 1 })
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: 'Bash: bun test' })).toBeDefined()
})

test('activity: percent only when real, otherwise step counter', live, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.tool.call({ tool: 'Read', tool_use_id: 'a1', file_path: '/src/foo.ts', agentId: 's' } as never)
  await flush(seen)
  expect(percentOf(acts(seen).s)).toBeNull()
  let ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /\d+%/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '· starting' })).toBeDefined()
  await ui.unmount()
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_step', tool_use_id: 'p1', done: 1, total: 4, note: 'reading', agentId: 's' } as never)
  await flush(seen)
  expect(percentOf(acts(seen).s)).toBe(25)
  ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: '25%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'step 1/4' })).toBeDefined()
})

test('activity: worker-run events update tail, attempt and phase, and percent from progress events', live, async ($, on) => {
  resetActivity()
  const events = [
    { type: 'queued' },
    { type: 'start', pid: 1 },
    { type: 'out', line: 'editing parser' },
    { type: 'progress', percent: 40 },
    { type: 'out', line: 'running tests' },
  ].map(e => JSON.stringify(e)).join('\n')
  applyTail('x1', 5, parseTail(`${events}\n{"type":"out","line":"half`))
  const act = snapshotActivity().x1
  expect(act?.line).toBe('running tests')
  expect(act?.phase).toBe('running')
  expect(act?.attempt).toBe(1)
  expect(act?.percent).toBe(40)
  applyTail('x1', 9, parseTail('{"type":"exit","code":0,"outcome":"done","tail":"all green"}'))
  expect(snapshotActivity().x1?.end).toBe('done')
  expect(snapshotActivity().x1?.snippet).toBe('all green')
  applyTail('x1', 10, parseTail('{"type":"error","message":"late diagnostic"}'))
  expect(snapshotActivity().x1).toMatchObject({ end: 'done', phase: 'done', status: 'done', snippet: 'all green' })
})

test('activity: external run tail is read by cursor, only new bytes', { options: { delegation: true } }, async ($, on) => {
  const seen = setup(on)
  const file = '/state/runs/x/events.jsonl'
  let body = `${JSON.stringify({ type: 'start' })}\n${JSON.stringify({ type: 'out', line: 'one' })}\n`
  const tails: string[] = []
  seen.runHook = async (argv) => {
    if (argv[0] === 'tail') {
      tails.push(argv[2] as string)
      return { exitCode: 0, stdout: body.slice(Number(argv[2]?.slice(1)) - 1), stderr: '' }
    }
    if (argv.includes('panes')) return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: file, host: 'background' }), stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  on('fs.stat', () => ({ value: { kind: 'file', size: new TextEncoder().encode(body).length, mtimeMs: 0, isLink: false } }))
  await start($)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd', tasks: [{ task: 'Find a', prefer: 'codex' }] } as never)
  await seen.clock.advance(1100)
  await flush(seen)
  expect(Object.values(acts(seen)).some(a => a.line === 'one')).toBe(true)
  body += `${JSON.stringify({ type: 'out', line: 'two' })}\n`
  await seen.clock.advance(1100)
  await flush(seen)
  expect(Object.values(acts(seen)).some(a => a.line === 'two')).toBe(true)
  expect(tails[0]).toBe('+1')
  expect(Number(tails[tails.length - 1]?.slice(1))).toBeGreaterThan(1)
})

test('activity: delegation opens the jev pane once, a user close is respected, narrow terminal shows a hint', live, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd1', tasks: [{ task: 'Find the config' }] } as never)
  expect(seen.opened.filter(id => id === 'jev')).toHaveLength(1)
  await $.command.run({ command: 'jev', args: 'close', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd2', tasks: [{ task: 'Find the other' }] } as never)
  expect(seen.opened.filter(id => id === 'jev')).toHaveLength(1)
})

test('activity: autoOpenPane off never opens', { options: { delegation: true, autoOpenPane: false } }, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd1', tasks: [{ task: 'Find the config' }] } as never)
  await $.tool.call({ tool: 'Agent', tool_use_id: 'ag', prompt: 'x' } as never)
  expect(seen.opened).not.toContain('jev')
})

test('activity: Agent spawn opens the pane', live, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.tool.call({ tool: 'Agent', tool_use_id: 'ag', prompt: 'x' } as never)
  expect(seen.opened).toContain('jev')
})

test('activity: redraws are throttled to 4 per second and the log is a ring buffer', live, async ($, on) => {
  const seen = setup(on)
  const sets = () => seen.sets['herdr-jev.activity'] ?? 0
  await start($)
  await $.tool.call({ tool: 'Read', tool_use_id: 'w', file_path: '/a', agentId: 't' } as never)
  const base = sets()
  for (let i = 0; i < 30; i += 1) await $.tool.call({ tool: 'Read', tool_use_id: `r${i}`, file_path: `/f${i}`, agentId: 't' } as never)
  expect(sets() - base).toBeLessThanOrEqual(1)
  await flush(seen)
  expect(sets() - base).toBeLessThanOrEqual(2)
  const log = acts(seen).t?.log ?? []
  expect(log).toHaveLength(RING)
  expect(log.at(-1)).toBe('Read f29')
  expect(toolLine('Bash', { command: 'bun test' })).toBe('Bash: bun test')
})

test('activity: a failed publish retries the same snapshot on the next publish', async () => {
  resetActivity()
  let now = 1_000_000
  let value: unknown
  let version = 0
  let fail = true
  let sets = 0
  const timer = { cancel: () => undefined }
  const fake = {
    clock: { now: async () => now, after: () => timer, every: () => timer },
    ui: { invalidate: () => undefined },
    state: {
      get: async () => ({ value, version }),
      set: async (_ref: unknown, next: unknown) => {
        sets += 1
        if (fail) {
          fail = false
          throw new Error('state down')
        }
        value = next
        version += 1
        return { isSet: true, version }
      },
    },
  } as never
  noteStep('retry', now)
  await publishActivity(fake)
  expect(sets).toBe(1)
  now += 300
  await publishActivity(fake)
  expect(sets).toBe(2)
  expect((value as { value: Record<string, unknown> }).value.retry).toBeDefined()
  resetActivity()
})

test('activity: finished agent collapses to one line and expands on press', live, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.tool.call({ tool: 'Read', tool_use_id: 'a1', file_path: '/src/foo.ts', agentId: 'sub-2' } as never)
  await $.turn.complete({ turnId: 't', reason: 'answer', answer: 'all green', agentId: 'sub-2' } as never)
  await flush(seen)
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /done/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'all green' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Read foo.ts' })).toBeUndefined()
  await ui.press({ key: 'tg-sub-2' })
  expect(await ui.find({ type: 'Text', text: 'Read foo.ts' })).toBeDefined()
})

const EXT_FILE = '/state/runs/x/events.jsonl'

function externalTail(seen: ReturnType<typeof setup>, on: Parameters<typeof wire>[0], body: () => string, gate?: () => Promise<void>) {
  const tails: string[] = []
  seen.runHook = async (argv) => {
    if (argv[0] === 'tail') {
      tails.push(argv[2] as string)
      if (gate !== undefined) await gate()
      return { exitCode: 0, stdout: body().slice(Number(argv[2]?.slice(1)) - 1), stderr: '' }
    }
    if (argv.includes('panes')) return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: EXT_FILE, host: 'background' }), stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  on('fs.stat', () => ({ value: { kind: 'file', size: new TextEncoder().encode(body()).length, mtimeMs: 0, isLink: false } }))
  return tails
}

test('activity: a slow tail read is not applied twice by overlapping ticks', { options: { delegation: true } }, async ($, on) => {
  const seen = setup(on)
  const body = `${JSON.stringify({ type: 'out', line: 'one' })}\n`
  let release: () => void = () => undefined
  const held = new Promise<void>(resolve => {
    release = resolve
  })
  const tails = externalTail(seen, on, () => body, () => held)
  await start($)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd', tasks: [{ task: 'Find a', prefer: 'codex' }] } as never)
  await seen.clock.advance(3500)
  expect(tails).toHaveLength(1)
  release()
  await seen.clock.advance(1100)
  await flush(seen)
  const act = Object.values(acts(seen)).find(a => a.line === 'one')
  expect(act?.log.filter(line => line === 'one')).toHaveLength(1)
})

test('activity: a huge chunk without a newline advances the cursor', { options: { delegation: true } }, async ($, on) => {
  const seen = setup(on)
  const body = 'x'.repeat(300_000)
  const tails = externalTail(seen, on, () => body)
  await start($)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd', tasks: [{ task: 'Find a', prefer: 'codex' }] } as never)
  await seen.clock.advance(3500)
  expect(tails).toHaveLength(1)
  expect(tails[0]).toBe('+37857')
})

test('activity: evicting an agent drops its cursor', async () => {
  resetActivity()
  noteStep('old', 1)
  setCursor('old', 50)
  noteEnd('old', 2, true, 'ok')
  for (let i = 0; i < MAX_AGENTS; i += 1) noteStep(`n${i}`, 3 + i)
  expect(cursorOf('old')).toBe(0)
})

test('activity: tokensDown omits space, heartbeats never clobber real tool lines, and structured timeline records timings, diffs and caps at 24 steps', () => {
  resetActivity()
  expect(tokensDown(99_000)).toBe('↓99k')
  expect(tokensDown(1500)).toBe('↓1.5k')
  expect(tokensDown(420)).toBe('↓420')

  expect(isGenericHeartbeat('thinking…')).toBe(true)
  expect(isGenericHeartbeat('working')).toBe(true)
  expect(isGenericHeartbeat('starting')).toBe(true)
  expect(isGenericHeartbeat('Read routes.ts')).toBe(false)

  // noteStep sets thinking… only when line is empty; never overwrites a real tool line
  noteStep('a1', 1000)
  expect(snapshotActivity().a1?.line).toBe('thinking…')
  const s1 = noteTool('a1', 1100, 'Read', 'Read routes.ts', { stepId: 'call-1', detail: '/src/routes.ts' })
  noteToolEnd('a1', s1, 2000, { ok: true })
  noteStep('a1', 2100)
  expect(snapshotActivity().a1?.line).toBe('Read routes.ts')

  const s2 = noteTool('a1', 2200, 'Edit', 'Edit rate-limit.ts', { stepId: 'call-2' })
  noteToolEnd('a1', s2, 3400, { ok: false, detail: 'lint failed', diff: '--- a/rate-limit.ts\n+++ b/rate-limit.ts\n@@ -1,1 +1,1 @@\n-a\n+b' })
  const tl = snapshotActivity().a1?.timeline ?? []
  expect(tl).toHaveLength(2)
  expect(tl[0]).toMatchObject({ id: 'call-1', label: 'Read routes.ts', kind: 'Read', startedAt: 1100, endedAt: 2000, ok: true, detail: '/src/routes.ts' })
  expect(tl[1]).toMatchObject({ id: 'call-2', label: 'Edit rate-limit.ts', kind: 'Edit', startedAt: 2200, endedAt: 3400, ok: false, detail: 'lint failed' })
  expect(tl[1]?.diff).toContain('+b')

  // Timeline caps cleanly at TIMELINE_CAP (24) entries
  for (let i = 0; i < 30; i += 1) {
    const sid = noteTool('a2', 1000 + i * 100, 'Read', `Read f${i}.ts`, { stepId: `c-${i}` })
    noteToolEnd('a2', sid, 1050 + i * 100, { ok: true })
  }
  const capped = snapshotActivity().a2?.timeline ?? []
  expect(capped).toHaveLength(TIMELINE_CAP)
  expect(capped[0]?.id).toBe('c-6')
  expect(capped.at(-1)?.id).toBe('c-29')
})

test('activity: an end for a step evicted by the timeline cap leaves every open step alone', () => {
  resetActivity()
  const orphan = noteTool('evict', 1000, 'Read', 'Read old.ts', { stepId: 'old-step' })
  for (let i = 0; i < TIMELINE_CAP; i += 1) noteTool('evict', 1100 + i, 'Bash', `Bash cmd${i}`, { stepId: `new-${i}` })
  noteToolEnd('evict', orphan, 9000, { ok: false, detail: 'late failure', diff: '--- a/x.ts\n+++ b/x.ts' })
  const tl = snapshotActivity().evict?.timeline ?? []
  expect(tl).toHaveLength(TIMELINE_CAP)
  const last = tl.at(-1)
  expect(last?.id).toBe(`new-${TIMELINE_CAP - 1}`)
  expect(last?.endedAt).toBeUndefined()
  expect(last?.ok).toBeUndefined()
  expect(last?.detail).toBeUndefined()
  expect(last?.diff).toBeUndefined()
  expect(tl.every(step => step.endedAt === undefined)).toBe(true)
})

test('activity, activity-hooks and sanitizeCode strip ANSI CSI/OSC sequences and redact secrets', () => {
  resetActivity()
  const skTok = ['sk', '-proj-', 'abcdefghijklmnop123456'].join('')
  const bearerTok = ['Bea', 'rer ', 'panel-secret-tok-999'].join('')
  const urlCred = ['https://alice', ':', 'topsecretpw@api.example.com/v1'].join('')
  const csiGreen = '\x1b[32m+const ok = true\x1b[0m'
  const oscTitle = '\x1b]0;hidden-title\x07clean'

  // toolLine redacts secrets and strips ANSI before truncation
  const bashLine = toolLine('Bash', { command: `API_KEY=${skTok} \x1b[31mcurl\x1b[0m ${urlCred}` })
  expect(bashLine).toContain('[REDACTED]')
  expect(bashLine).not.toContain(skTok)
  expect(bashLine).not.toContain('topsecretpw')
  expect(bashLine).not.toContain('[31m')

  // extractToolOutcome sanitizes Bash stdout/stderr and Edit diffs
  const bashOut = extractToolOutcome(
    'Bash',
    { command: `curl -H "Authorization: ${bearerTok}" ${urlCred}` },
    { stdout: `${oscTitle}\n\x1b[33mAPI_KEY=${skTok}\x1b[0m`, stderr: 'ok' },
  )
  expect(bashOut.detail).toContain('clean')
  expect(bashOut.detail).toContain('[REDACTED]')
  expect(bashOut.detail).not.toContain('hidden-title')
  expect(bashOut.detail).not.toContain('[33m')
  expect(bashOut.detail).not.toContain(skTok)
  expect(bashOut.detail).not.toContain('panel-secret-tok-999')
  expect(bashOut.detail).not.toContain('topsecretpw')

  const editOut = extractToolOutcome(
    'Edit',
    { file_path: '/src/cfg.ts', old_string: `const k = "${skTok}"`, new_string: `\x1b[32mconst ok = true\x1b[0m\r\nconst k = process.env.K` },
    'ok',
  )
  expect(editOut.diff).toContain('-const k = "[REDACTED]"')
  expect(editOut.diff).toContain('+const ok = true')
  expect(editOut.diff).not.toContain(skTok)
  expect(editOut.diff).not.toContain('[32m')
  expect(editOut.diff).not.toContain('\r')

  // noteTool / noteToolEnd / noteSnippet store only redacted, ANSI-stripped values
  const sid = noteTool('sec-1', 1000, 'Bash', `\x1b[36mBash: ${bearerTok}\x1b[0m`, {
    stepId: 's-sec',
    detail: `line1\r\n${oscTitle}\r\nAPI_KEY=${skTok}`,
  })
  noteToolEnd('sec-1', sid, 1900, {
    ok: true,
    detail: `\x1b[31merr ${bearerTok}\x1b[0m`,
    diff: `--- a/x.ts\r\n+++ b/x.ts\r\n@@ -1,1 +1,1 @@\r\n-${csiGreen}\r\n+const token = "${skTok}"`,
  })
  noteSnippet('sec-1', 2000, `\x1b[32mDone ${urlCred}\x1b[0m`)

  const act = snapshotActivity()['sec-1']
  expect(act?.line).toContain('[REDACTED]')
  expect(act?.line).not.toContain('panel-secret-tok-999')
  expect(act?.line).not.toContain('[36m')
  expect(act?.snippet).not.toContain('topsecretpw')
  expect(act?.snippet).not.toContain('[32m')
  const step = act?.timeline?.[0]
  expect(step?.label).not.toContain('panel-secret-tok-999')
  expect(step?.detail).not.toContain('panel-secret-tok-999')
  expect(step?.detail).not.toContain('[31m')
  expect(step?.diff).not.toContain(skTok)
  expect(step?.diff).not.toContain('[32m')
  expect(step?.diff).not.toContain('\r')

  // sanitizeCode strips full CSI/OSC sequences and redacts secrets without leaving [32m fragments
  const cleanedCode = sanitizeCode(`${csiGreen}\r\n${oscTitle} ${bearerTok} ${skTok}`)
  expect(cleanedCode).toContain('+const ok = true')
  expect(cleanedCode).toContain('clean')
  expect(cleanedCode).not.toContain('[32m')
  expect(cleanedCode).not.toContain('hidden-title')
  expect(cleanedCode).not.toContain('panel-secret-tok-999')
  expect(cleanedCode).not.toContain(skTok)
  expect(cleanedCode).not.toContain('\r')
})
