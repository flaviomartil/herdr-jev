import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { companyFromCwd, extractVerdict, pollExternalEvents, registerJudgeAgents, resetDelegation, sanitizeModel, spawnWithTier } from '../hooks/delegation'
import { resetFailover } from '../hooks/failover'
import { resetWait } from '../hooks/wait'
import { finish, wire } from './support'

const opts = { options: { delegation: true } }
const start = ($: Engine) => $.session.start({ cwd: '/work/demo', surface: 'terminal', isInteractive: true })
const call = ($: Engine, tool: string, input: Record<string, unknown>) =>
  $.tool.call({ tool: `mcp__herdr-jev__${tool}`, tool_use_id: `t-${tool}`, ...input } as never)

function setup(on: Parameters<typeof wire>[0]) {
  resetDelegation()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  return seen
}

test('delegation: judge agent types are registered per model and effort pair', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  const names = seen.specs.map(s => `${s.name}:${s.effort}`)
  for (const wanted of ['haiku-low:low', 'haiku-high:high', 'haiku-xhigh:xhigh', 'sonnet-medium:medium', 'sonnet-xhigh:xhigh', 'opus-high:high', 'fable-max:max']) expect(names).toContain(wanted)
  expect(seen.registered).toContain('tool:harness_wait')
})

test('delegation: when explicitly turned off registers nothing and leaves spawns alone', { options: { delegation: false } }, async ($, on) => {
  const seen = setup(on)
  await start($)
  expect(seen.specs.some(s => s.name === 'haiku-low')).toBe(false)
  await $.agent.spawn({ subagentType: 'general-purpose', model: 'opus', prompt: 'Implement the endpoint', description: 'implement' } as never)
  expect(seen.spawns[0]!.model).toBe('opus')
  expect(seen.spawns[0]!.prompt).not.toContain('Passo 0')
})

test('delegation: Agent tool with opus to implement goes out as sonnet xhigh with passo 0', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.agent.spawn({ subagentType: 'general-purpose', model: 'opus', prompt: 'Implement the endpoint', description: 'implement endpoint' } as never)
  const out = seen.spawns[0]!
  expect(out.subagentType).toBe('herdr-jev:sonnet-xhigh')
  expect(out.model).toBe('sonnet')
  expect(out.prompt.startsWith('Passo 0: localizar e seguir as skills que cobrem a tarefa; reportar quais usou.')).toBe(true)
})

test('delegation: a type with the wrong effort is rewritten to the matching type', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  await $.agent.spawn({ subagentType: 'herdr-jev:haiku-high', prompt: 'Fix the parser bug', description: 'fix parser' } as never)
  expect(seen.spawns[0]!.subagentType).toBe('herdr-jev:sonnet-xhigh')
  await $.agent.spawn({ subagentType: 'herdr-jev:sonnet-medium', prompt: 'Review the diff', description: 'review diff' } as never)
  expect(seen.spawns[1]!.subagentType).toBe('herdr-jev:opus-high')
  await $.agent.spawn({ model: 'opus', prompt: 'Find where routes live', description: 'find routes' } as never)
  expect(seen.spawns[2]!.subagentType).toBe('herdr-jev:haiku-xhigh')
})

test('delegation: a batch of 3 returns 3 runIds without waiting, and harness_wait returns 3 results', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  const out = await call($, 'harness_delegate', {
    tasks: [{ task: 'Find where routes live' }, { task: 'Fix the parser bug' }, { task: 'Review the diff' }],
  })
  const started = JSON.parse(String(out.result)) as { runs: { runId: string; state: string; model: string; effort: string }[] }
  expect(started.runs.map(r => r.runId)).toHaveLength(3)
  expect(started.runs.every(r => r.state === 'running')).toBe(true)
  expect(started.runs.map(r => `${r.model}:${r.effort}`)).toEqual(['claude-haiku-5-5:xhigh', 'claude-sonnet-5-5:xhigh', 'claude-opus-5-5:high'])
  expect(seen.spawns).toHaveLength(3)
  expect(seen.spawns.map(s => s.model)).toEqual(['haiku', 'sonnet', 'opus'])
  expect(seen.specs.filter(s => s.name.startsWith('haiku') || s.name.startsWith('sonnet') || s.name.startsWith('opus')).every(s => ['haiku', 'sonnet', 'opus'].includes(String(s.model)))).toBe(true)
  expect(seen.spawns.every(s => s.prompt.startsWith('Passo 0:'))).toBe(true)
  const waiting = call($, 'harness_wait', { runIds: started.runs.map(r => r.runId) })
  await finish($, 'agent-1', 'found')
  await finish($, 'agent-2', 'fixed')
  await finish($, 'agent-3', 'approved')
  const done = JSON.parse(String((await waiting).result)) as { results: { state: string; result: string }[]; pending: string[] }
  expect(done.results.map(r => r.result)).toEqual(['found', 'fixed', 'approved'])
  expect(done.results.every(r => r.state === 'done')).toBe(true)
  expect(done.pending).toEqual([])
})

test('delegation: the mod own spawn keeps the judge hints and is not reclassified', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  await call($, 'harness_delegate', { tasks: [{ task: 'Review the retry flow and report', class: 'explore' }] })
  expect(seen.spawns[0]!.subagentType).toBe('herdr-jev:haiku-xhigh')
})

test('delegation: a spawn error is not turned into a tier deny', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  seen.throwSpawn = 'engine down'
  await expect($.agent.spawn({ model: 'opus', prompt: 'Implement the endpoint', description: 'implement' } as never)).rejects.toThrow()
})

test('delegation: harness_wait names a lost run instead of hanging', opts, async ($, on) => {
  setup(on)
  await start($)
  const out = await call($, 'harness_wait', { runIds: ['run-999'] })
  const body = JSON.parse(String(out.result)) as { results: { state: string; result: string }[] }
  expect(body.results[0]).toMatchObject({ state: 'lost' })
  expect(body.results[0]!.result).toContain('perdido')
})

test('delegation: harness_wait stops after a slow external pump passes the deadline', opts, async ($, on) => {
  const seen = setup(on)
  let pumps = 0
  let releasePump: () => void = () => undefined
  let markPumpStarted: () => void = () => undefined
  const pumpStarted = new Promise<void>(resolve => {
    markPumpStarted = resolve
  })
  seen.runHook = async (argv) => {
    if (argv[0] === 'sh') return { exitCode: 0, stdout: '/bin/codex', stderr: '' }
    if (argv[0] === 'sleep') return { exitCode: 0, stdout: '', stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ runId: 'x1', status: 'started', host: 'background', paneId: null, eventsFile: '/tmp/x1.jsonl' }), stderr: '' }
    }
    if (argv[1] === 'panes' && argv[2] === 'pump') {
      pumps += 1
      if (pumps === 1) {
        markPumpStarted()
        await new Promise<void>(resolve => {
          releasePump = resolve
        })
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    return undefined
  }
  await start($)
  const out = await call($, 'harness_delegate', { tasks: [{ task: 'Find the config', prefer: 'codex' }] })
  const id = (JSON.parse(String(out.result)) as { runs: { runId: string }[] }).runs[0]!.runId
  const runsBefore = seen.runs.length
  const initsBefore = seen.inits.length
  const waiting = call($, 'harness_wait', { runIds: [id], timeoutMs: 6000 })
  await pumpStarted
  await seen.clock.advance(7000)
  releasePump()
  const body = JSON.parse(String((await waiting).result)) as { results: { state: string }[]; pending: string[] }
  expect(body.pending).toEqual([id])
  expect(body.results[0]!.state).toBe('running')
  const waitRuns = seen.runs.slice(runsBefore)
  const waitInits = seen.inits.slice(initsBefore)
  expect(waitRuns.filter(argv => argv[1] === 'panes' && argv[2] === 'pump')).toHaveLength(1)
  expect(waitInits.find(i => i.argv[1] === 'panes' && i.argv[2] === 'pump')?.timeoutMs).toBeLessThanOrEqual(6000)
  expect(waitRuns.filter(argv => argv[0] === 'sleep')).toHaveLength(0)
})

function sleepingCodex(seen: ReturnType<typeof setup>) {
  return async (argv: string[]) => {
    if (argv[0] === 'sh') return { exitCode: 0, stdout: '/bin/codex', stderr: '' }
    if (argv[0] === 'sleep') {
      await seen.clock.advance(Number(argv[1]) * 1000)
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ runId: 'x1', status: 'started', host: 'background', paneId: null, eventsFile: '/tmp/x1.jsonl' }), stderr: '' }
    }
    return undefined
  }
}

for (const [stdout, expected] of [
  ['', 'worker unavailable'],
  ['not JSON', 'worker unavailable'],
  ['null', 'worker unavailable'],
  ['{"reason":"  ","error":"queue full"}', 'queue full'],
] as const) {
  test(`delegation: preserves the start error for stdout ${JSON.stringify(stdout)}`, opts, async ($, on) => {
    const seen = setup(on)
    seen.runHook = async argv => {
      if (argv[1] === 'panes' && argv[2] === 'start') return { exitCode: 1, stdout, stderr: 'worker unavailable' }
      return sleepingCodex(seen)(argv)
    }
    await start($)
    const out = await call($, 'harness_delegate', { tasks: [{ task: 'Find the config', prefer: 'codex' }] })
    const id = JSON.parse(String(out.result)).runs[0].runId
    const result = await call($, 'harness_wait', { runIds: [id], timeoutMs: 3000 })
    expect(String(result.result)).toContain(expected)
  })
}

test('delegation: harness_wait skips a pump shorter than the floor', opts, async ($, on) => {
  const seen = setup(on)
  seen.runHook = sleepingCodex(seen)
  await start($)
  const out = await call($, 'harness_delegate', { tasks: [{ task: 'Find the config', prefer: 'codex' }] })
  const id = (JSON.parse(String(out.result)) as { runs: { runId: string }[] }).runs[0]!.runId
  const initsBefore = seen.inits.length
  const startedAt = seen.clock.now()
  await call($, 'harness_wait', { runIds: [id], timeoutMs: 3000 })
  const pumps = seen.inits.slice(initsBefore).filter(i => i.argv[1] === 'panes' && i.argv[2] === 'pump')
  expect(pumps.filter(p => (p.timeoutMs ?? 0) < 5000)).toEqual([])
  expect(seen.clock.now() - startedAt).toBeLessThanOrEqual(3000)
})

test('delegation: harness_wait caps each pump at 20 s', opts, async ($, on) => {
  const seen = setup(on)
  seen.runHook = sleepingCodex(seen)
  await start($)
  const out = await call($, 'harness_delegate', { tasks: [{ task: 'Find the config', prefer: 'codex' }] })
  const id = (JSON.parse(String(out.result)) as { runs: { runId: string }[] }).runs[0]!.runId
  const initsBefore = seen.inits.length
  await call($, 'harness_wait', { runIds: [id], timeoutMs: 60000 })
  const timeouts = seen.inits.slice(initsBefore).filter(i => i.argv[1] === 'panes' && i.argv[2] === 'pump').map(i => i.timeoutMs ?? 0)
  expect(timeouts.length).toBeGreaterThan(0)
  expect(Math.max(...timeouts)).toBe(20000)
})

test('delegation: the runs table is bounded', { ...opts, timeoutMs: 20_000 }, async ($, on) => {
  setup(on)
  await start($)
  for (let i = 0; i < 12; i += 1) {
    await call($, 'harness_delegate', { tasks: Array.from({ length: 20 }, (_v, k) => ({ task: `Find item ${i}-${k}`, prefer: 'codex' })) })
  }
  const first = await call($, 'harness_wait', { runIds: ['run-1'] })
  expect(String(first.result)).toContain('perdido')
})

test('delegation: a non-type error from next() is rethrown, not turned into a deny', opts, async ($, on) => {
  setup(on)
  await start($)
  const boom = async () => {
    throw new Error('boom')
  }
  await expect(spawnWithTier($ as never, { model: 'opus', prompt: 'Implement x', description: 'implement' }, boom, { delegation: true })).rejects.toThrow('boom')
})

test('delegation: registerJudgeAgents continues when the host rejects one pair', opts, async () => {
  const registered: string[] = []
  const fake$ = {
    agent: {
      register: async (spec: { name: string }) => {
        if (spec.name === 'haiku-low') throw new Error('pair rejected')
        registered.push(spec.name)
      },
    },
  }
  const names = await registerJudgeAgents(fake$ as never, { delegation: true })
  expect(names).not.toContain('haiku-low')
  expect(names).toContain('haiku-xhigh')
  expect(names).toContain('opus-high')
  expect(registered).toEqual(names)
})

test('delegation: oversized Haiku brief compacts without Buffer in the plugin runtime', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  const huge = `HEADER_MARKER ${'x'.repeat(245_000)} TAIL_MARKER`
  await $.agent.spawn({ model: 'opus', prompt: huge, description: 'find routes across repo' } as never)
  expect(seen.spawns[0]!.subagentType).toBe('herdr-jev:haiku-xhigh')
  expect(seen.spawns[0]!.prompt).toContain('HEADER_MARKER')
  expect(seen.spawns[0]!.prompt).toContain('TAIL_MARKER')
  expect(seen.spawns[0]!.prompt.length).toBeLessThanOrEqual(221_000)

  const out = await call($, 'harness_delegate', { tasks: [{ task: huge, class: 'explore' }] })
  const started = JSON.parse(String(out.result)) as { runs: { state: string }[] }
  expect(started.runs[0]!.state).toBe('running')
  expect(seen.spawns[1]!.prompt).toContain('TAIL_MARKER')
  expect(seen.spawns[1]!.prompt.length).toBeLessThanOrEqual(221_000)
})

test('delegation: 80k-100k Haiku brief warning still surfaces via toast when prompt is unchanged', opts, async ($, on) => {
  const seen = setup(on)
  await start($)
  const warnBrief = `Passo 0: seguir skills aplicaveis.\n\nFind config: ${'d'.repeat(160_000)}`
  await $.agent.spawn({ subagentType: 'herdr-jev:haiku-xhigh', model: 'haiku', prompt: warnBrief, description: 'find config' } as never)
  expect(seen.spawns[0]!.prompt).toContain(warnBrief)
  expect(seen.spawns[0]!.prompt).not.toContain('Brief compacted')
  expect(seen.toasts.some(msg => msg.includes('haiku-brief-warn:'))).toBe(true)
})

test('delegation: harness_delegate emits delegation-telemetry-record and passes --telemetry-owned to external panes', opts, async ($, on) => {
  expect(companyFromCwd('/home/user/projects/acme/api')).toBe('acme')
  expect(companyFromCwd('/home/user/projects/Beta_Org/app')).toBe('beta_org')
  expect(companyFromCwd('/home/user/projects')).toBe('unknown')
  expect(companyFromCwd('/tmp/worktrees/sample-fix')).toBe('unknown')
  expect(extractVerdict('all ok\nREVIEW_GATE_VERDICT: APPROVE')).toBe('APPROVE')
  expect(sanitizeModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5')

  const seen = setup(on)
  seen.runHook = async (argv) => {
    if (argv[0] === 'sh') return { exitCode: 0, stdout: '/bin/codex', stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ runId: 'x9', status: 'started', host: 'background', paneId: null, eventsFile: '/tmp/x9.jsonl' }), stderr: '' }
    }
    return undefined
  }
  await start($)
  await call($, 'harness_delegate', {
    tasks: [
      { task: 'Review the parser diff', cwd: '/home/user/projects/acme/api' },
      { task: 'Find config', prefer: 'codex', cwd: '/home/user/projects/beta/app' },
    ],
  })
  const panesCall = seen.runs.find(argv => argv[1] === 'panes' && argv[2] === 'start')
  expect(panesCall).toBeDefined()
  expect(panesCall).toContain('--telemetry-owned')

  await finish($, 'agent-1', 'Checked all files\nREVIEW_GATE_VERDICT: APPROVE')
  const telemetryCall = seen.runs.find(argv => argv[0] === 'ai-harness' && argv[1] === 'delegation-telemetry-record')
  expect(telemetryCall).toBeDefined()
  expect(telemetryCall).toContain('--cwd')
  expect(telemetryCall).toContain('/home/user/projects/acme/api')
  const payload = JSON.parse(telemetryCall![telemetryCall!.indexOf('--payload-json') + 1]!)
  expect(payload).toMatchObject({
    client: 'claude',
    company: 'acme',
    role: 'reviewer',
    reviewer_verdict: 'APPROVE',
    escalated: false,
  })
})

test('delegation: an external review pane starts with --role reviewer so the worker launches read-only', opts, async ($, on) => {
  const seen = setup(on)
  seen.runHook = async (argv) => {
    if (argv[0] === 'sh') return { exitCode: 0, stdout: '/bin/codex', stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ runId: 'r1', status: 'started', host: 'background', paneId: null, eventsFile: '/tmp/r1.jsonl' }), stderr: '' }
    }
    return undefined
  }
  await start($)
  await call($, 'harness_delegate', {
    tasks: [
      { task: 'Review the parser diff', class: 'review', prefer: 'codex', cwd: '/home/user/projects/acme/api' },
      { task: 'Find config', class: 'explore', prefer: 'codex', cwd: '/home/user/projects/beta/app' },
    ],
  })
  const starts = seen.runs.filter(argv => argv[1] === 'panes' && argv[2] === 'start')
  const review = starts.find(argv => argv.some(arg => arg.startsWith('review-')))
  const explore = starts.find(argv => argv.some(arg => arg.startsWith('explore-')))
  expect(review).toBeDefined()
  expect(review![review!.indexOf('--role') + 1]).toBe('reviewer')
  expect(explore).toBeDefined()
  expect(explore).not.toContain('--role')
})

test('delegation: fan-out of >= 4 tasks refuses only when quota >= 95% or wait lockout is active, while < 4 and 92% proceed', { options: { delegation: true, failover: true }, timeoutMs: 20_000 }, async ($, on) => {
  resetWait()
  resetFailover()
  const seen = setup(on)
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null } as never
  })
  seen.runHook = async argv =>
    argv[1] === 'health' && argv[2] === 'check'
      ? { exitCode: 0, stdout: JSON.stringify({ locked: true, until: seen.clock.now() + 60_000 }), stderr: '' }
      : undefined
  await start($)
  await $.session.measure({ context: { tokens: 100, window: 1000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 96 }], changed: ['rateLimits'] })

  const fourTasks = [{ task: 'Find a' }, { task: 'Find b' }, { task: 'Find c' }, { task: 'Find d' }]
  const refusedQuota = await call($, 'harness_delegate', { tasks: fourTasks })
  expect(String(refusedQuota.result)).toContain('quota near limit')
  expect(String(refusedQuota.result)).toContain('7d 96%')
  expect(seen.spawns).toHaveLength(0)

  const threeTasks = [
    { task: 'Find a', prefer: 'claude-subagent' },
    { task: 'Find b', prefer: 'claude-subagent' },
    { task: 'Find c', prefer: 'claude-subagent' },
  ]
  const allowedSmall = await call($, 'harness_delegate', { tasks: threeTasks })
  expect(JSON.parse(String(allowedSmall.result)).runs).toHaveLength(3)
  expect(seen.spawns).toHaveLength(3)

  await $.session.measure({ context: { tokens: 100, window: 1000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 92 }], changed: ['rateLimits'] })
  const allowed92 = await call($, 'harness_delegate', { tasks: fourTasks.map(t => ({ ...t, prefer: 'claude-subagent' })) })
  expect(JSON.parse(String(allowed92.result)).runs).toHaveLength(4)
  expect(seen.spawns).toHaveLength(7)

  await $.session.measure({ context: { tokens: 100, window: 1000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 40 }], changed: ['rateLimits'] })
  const stepStream = $.turn.step({ turnId: 't-lock', index: 0, model: 'claude-opus-5-5' } as never)
  for (;;) {
    const step = await stepStream.next()
    if (step.done) break
  }
  await $.turn.complete({ answer: '', durationMs: 10, isAborted: false, turnId: 't-lock', reason: 'error' } as never)
  await seen.clock.advance(10)

  const refusedWait = await call($, 'harness_delegate', { tasks: fourTasks })
  expect(String(refusedWait.result)).toContain('model lockout active')
  expect(seen.spawns).toHaveLength(7)
  resetWait()
  resetFailover()
})

test('delegation: watchClaude redacts secrets before spawning panes event', { options: { delegation: true, panes: true, watchClaudeAgents: true } }, async ($, on) => {
  const seen = setup(on)
  seen.runHook = async argv => (argv[1] === 'panes' ? { exitCode: 0, stdout: '{"ok":true}', stderr: '' } : undefined)
  await start($)

  const skTok = ['sk', '-proj-', 'abcdefghijklmnop123456'].join('')
  const bearerTok = ['Bea', 'rer ', 'watch-secret-tok-999'].join('')
  const awsKey = ['AS', 'IA', 'IOSFODNN7EXAMPLE'].join('')
  const pemBlock = ['-----BEGIN ', 'RSA PRIVATE KEY-----\r\n', 'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn\r\n', '-----END ', 'RSA PRIVATE KEY-----'].join('')
  const urlCred = ['https://alice', ':', 'hunter2@api.example.com/v1'].join('')

  await call($, 'harness_delegate', {
    tasks: [{ task: `Check API using ${skTok} and ${bearerTok}`, prefer: 'claude-subagent' }],
  })
  await finish($, 'agent-1', `Result:\r\n${pemBlock}\r\n${awsKey}\r\n${urlCred}`)

  const outEvent = seen.runs.find(argv => argv[1] === 'panes' && argv[2] === 'event' && argv.includes('out'))
  const exitEvent = seen.runs.find(argv => argv[1] === 'panes' && argv[2] === 'event' && argv.includes('exit'))
  expect(outEvent).toBeDefined()
  expect(exitEvent).toBeDefined()

  const outLine = outEvent![outEvent!.indexOf('--line') + 1]!
  const exitLine = exitEvent![exitEvent!.indexOf('--line') + 1]!

  expect(outLine).toContain('[REDACTED]')
  expect(outLine).not.toContain(skTok)
  expect(outLine).not.toContain('watch-secret-tok-999')

  expect(exitLine).toContain('[REDACTED]')
  expect(exitLine).not.toContain('MIIEpAIBAAKCAQEA')
  expect(exitLine).not.toContain(awsKey)
  expect(exitLine).not.toContain('hunter2')
  expect(exitLine).toContain('https://***:***@api.example.com/v1')
})

function pollFixture(initial: string) {
  const state = { text: initial, reads: 0 }
  const fake$ = {
    env: { get: async () => undefined },
    fs: {
      stat: async () => ({ size: new TextEncoder().encode(state.text).length }),
      read: async () => {
        state.reads += 1
        return state.text
      },
    },
  }
  const run = { ext: { id: 'ext-poll', file: '/state/runs/ext-poll/events.jsonl' } }
  return { state, poll: () => pollExternalEvents(fake$ as never, run as never) }
}

const row = (n: number) => `${JSON.stringify({ t: n, type: 'tool', tool: `t${n}` })}\n`

test('delegation: each wait poll parses only the events appended since the previous poll', async () => {
  resetDelegation()
  const { state, poll } = pollFixture(row(1) + row(2))
  expect((await poll())?.map(ev => ev.t)).toEqual([1, 2])
  expect(await poll()).toEqual([])
  state.text += row(3)
  expect((await poll())?.map(ev => ev.t)).toEqual([3])
  state.text += row(4) + row(5)
  expect((await poll())?.map(ev => ev.t)).toEqual([4, 5])
  expect(await poll()).toEqual([])
})

test('delegation: the polled events add up to the full read and a partial last line falls back to the full read', async () => {
  resetDelegation()
  const { state, poll } = pollFixture('')
  const seen: unknown[] = []
  for (const n of [1, 2, 3]) {
    state.text += row(n)
    seen.push(...((await poll()) ?? []).map(ev => ev.t))
  }
  const partial = row(4)
  state.text += partial.slice(0, 10)
  expect(await poll()).toBeNull()
  state.text += partial.slice(10)
  seen.push(...((await poll()) ?? []).map(ev => ev.t))
  expect(seen).toEqual(state.text.split('\n').filter(Boolean).map(line => (JSON.parse(line) as { t: number }).t))
})

test('delegation: a truncated or emptied event log resets the poll offset', async () => {
  resetDelegation()
  const { state, poll } = pollFixture(row(1) + row(2) + row(3))
  expect((await poll())?.length).toBe(3)
  state.text = row(7)
  expect((await poll())?.map(ev => ev.t)).toEqual([7])
  state.text = ''
  expect(await poll()).toEqual([])
  state.text = row(8)
  expect((await poll())?.map(ev => ev.t)).toEqual([8])
})

test('delegation: an exit event keeps showing on later polls until the run settles', async () => {
  resetDelegation()
  const { state, poll } = pollFixture(row(1))
  expect((await poll())?.length).toBe(1)
  state.text += `${JSON.stringify({ t: 2, type: 'exit', code: 0, outcome: 'done', result: 'ok' })}\n`
  expect((await poll())?.map(ev => ev.type)).toEqual(['exit'])
  expect((await poll())?.map(ev => ev.type)).toEqual(['exit'])
})

test('delegation: polling without a readable log reports unknown', async () => {
  resetDelegation()
  const fake$ = { env: { get: async () => undefined }, fs: { stat: async () => { throw new Error('ENOENT') } } }
  expect(await pollExternalEvents(fake$ as never, { ext: { id: 'x', file: '/nope' } } as never)).toBeNull()
})

test('delegation: harness_wait settles a run whose event log is too big for the incremental read', opts, async ($, on) => {
  resetDelegation()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  const file = '/tmp/x1.jsonl'
  const body = `${JSON.stringify({ t: 1, type: 'start', cli: 'codex' })}\n${JSON.stringify({ t: 2, type: 'exit', code: 0, outcome: 'done', result: 'big log ok' })}\n`
  on('fs.read', () => ({ value: body }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 5 * 1024 * 1024, mtimeMs: 1, isLink: false } }))
  seen.runHook = async argv => {
    if (argv[0] === 'sh') return { exitCode: 0, stdout: '/bin/codex', stderr: '' }
    if (argv[0] === 'sleep') return { exitCode: 0, stdout: '', stderr: '' }
    if (argv[0] === 'tail') return { exitCode: 1, stdout: '', stderr: 'tail failed' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ runId: 'x1', status: 'started', host: 'background', paneId: null, eventsFile: file }), stderr: '' }
    }
    return undefined
  }
  await start($)
  const out = await call($, 'harness_delegate', { tasks: [{ task: 'Find the config', prefer: 'codex' }] })
  const id = (JSON.parse(String(out.result)) as { runs: { runId: string }[] }).runs[0]!.runId
  const waited = JSON.parse(String((await call($, 'harness_wait', { runIds: [id], timeoutMs: 3000 })).result)) as { results: { state: string; result: string }[] }
  expect(waited.results[0]).toMatchObject({ state: 'done', result: 'big log ok' })
})

test('delegation: an empty slice for a log that grew reports unknown', async () => {
  resetDelegation()
  const fake$ = {
    env: { get: async () => undefined },
    fs: { stat: async () => ({ size: 5 * 1024 * 1024 }), read: async () => '' },
    process: { run: async () => ({ exitCode: 1, stdout: '', stderr: '' }) },
  }
  expect(await pollExternalEvents(fake$ as never, { ext: { id: 'big', file: '/state/big.jsonl' } } as never)).toBeNull()
})
