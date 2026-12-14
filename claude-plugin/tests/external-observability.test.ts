import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { composeGrid, paletteFor, rasterOf } from '../hooks/art-core'
import {
  applyTail,
  noteActivityMeta,
  parseTail,
  resetActivity,
  snapshotActivity,
} from '../hooks/activity'
import {
  discoverExternalRuns,
  resetDelegation,
  resolveHerdrStateDir,
} from '../hooks/delegation'
import {
  CLI_COLORS,
  CLI_LABELS,
  CLI_THEME,
  avatar,
  avatarSignature,
  cliKind,
  normalizeCliName,
} from '../hooks/identity-core'
import { agentRows, resetModPane } from '../hooks/mod-pane'
import { resetCrew } from '../hooks/pane-crew'
import { summarizeEvents } from '../hooks/panes-core'
import { deriveExternal } from '../hooks/visual'
import type { AgentState } from '../hooks/external'
import { CWD, PANE_PROPS, wire } from './support'

const live = { options: { delegation: true } }
const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
const jevUi = ($: Engine) =>
  $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })

function resetAll(): void {
  resetDelegation()
  resetModPane()
  resetActivity()
  resetCrew()
}

type FakeFsFile = { content: string; mtimeMs: number }
type FakeDirEntry = { name: string; kind: 'dir' | 'file'; size: number; mtimeMs: number; isLink: boolean }

function fakeEngine(init: {
  env?: Record<string, string | undefined>
  files?: Map<string, FakeFsFile>
  dirs?: Map<string, FakeDirEntry[]>
  now?: () => number
  onList?: () => void
  onRun?: (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>
}): EngineInterface {
  const timer = { cancel: () => undefined }
  const env = init.env ?? {}
  const files = init.files ?? new Map<string, FakeFsFile>()
  const dirs = init.dirs ?? new Map<string, FakeDirEntry[]>()
  const nowFn = init.now ?? (() => 10_000_000)
  return {
    env: {
      get: async (key: string) => env[key],
    },
    fs: {
      list: async (path: string) => {
        init.onList?.()
        const entries = dirs.get(path)
        if (entries === undefined) throw new Error('ENOENT')
        return entries
      },
      stat: async (path: string) => {
        const f = files.get(path)
        if (f !== undefined) {
          return {
            kind: 'file',
            size: new TextEncoder().encode(f.content).length,
            mtimeMs: f.mtimeMs,
            isLink: false,
          }
        }
        if (dirs.has(path)) {
          return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false }
        }
        throw new Error('ENOENT')
      },
      read: async (path: string) => {
        const f = files.get(path)
        if (f !== undefined) return f.content
        throw new Error('ENOENT')
      },
    },
    process: {
      run: async (argv: string[]) => {
        if (init.onRun !== undefined) return init.onRun(argv)
        return { exitCode: 0, stdout: '/bin/x', stderr: '' }
      },
    },
    clock: {
      now: async () => nowFn(),
      after: () => timer,
      every: () => timer,
    },
    ui: {
      invalidate: () => undefined,
      log: () => undefined,
      toast: () => undefined,
    },
    state: {
      get: async () => ({ value: {}, version: 0 }),
      set: async () => ({ isSet: true, version: 1 }),
    },
  } as unknown as EngineInterface
}

test('identity & art: opencode is first-class with distinct color, theme, label and sprite; antigravity normalizes to agy', () => {
  expect(normalizeCliName('antigravity')).toBe('agy')
  expect(normalizeCliName('AGY')).toBe('agy')
  expect(normalizeCliName('claude-subagent')).toBe('claude')
  expect(normalizeCliName('opencode')).toBe('opencode')

  expect(cliKind('opencode', 'opencode-go/muse-ember-1.1-free')).toBe('opencode')
  expect(cliKind('', 'opencode-go/muse-ember-1.1-free')).toBe('opencode')
  expect(cliKind('antigravity', 'gemini-4-neon')).toBe('agy')
  expect(cliKind('agy', 'gemini-4-hydrogen')).toBe('agy')
  expect(cliKind('codex', 'gpt-6.1-terra')).toBe('codex')

  expect(CLI_LABELS.opencode).toBe('opencode')
  const kinds = ['claude', 'codex', 'agy', 'opencode', 'haiku', 'other'] as const
  expect(new Set(kinds.map(k => CLI_COLORS[k])).size).toBe(6)
  expect(new Set(kinds.map(k => CLI_THEME[k])).size).toBe(6)
  expect(new Set(kinds.map(k => avatarSignature(avatar(k, 'same-id')))).size).toBe(6)
  expect(new Set(kinds.map(k => paletteFor(k, 0).b)).size).toBe(6)

  const opencodeGrid = composeGrid({ kind: 'opencode', state: 'running', frame: 0 })
  const otherGrid = composeGrid({ kind: 'other', state: 'running', frame: 0 })
  expect(rasterOf(opencodeGrid).cells).not.toEqual(rasterOf(otherGrid).cells)
})

test('visual: deriveExternal reads cli/client from state instead of hardcoding codex', () => {
  const baseState: AgentState = {
    prompt: 'check',
    cwd: null,
    runs: 1,
    deliveries: 0,
    run: { model: 'opencode-go/muse-ember-1.1-free', requested: null, id: 1, cli: 'opencode' } as unknown as NonNullable<AgentState['run']>,
    delivered: null,
    lastReport: '',
    used: true,
  }
  const oc = deriveExternal(undefined, 'oc-1', baseState, 10, 20, 'Read src/app.ts')
  expect(oc).toMatchObject({ agentId: 'oc-1', client: 'opencode', model: 'opencode-go/muse-ember-1.1-free', status: 'running' })

  const agyState: AgentState = {
    ...baseState,
    run: { model: 'gemini-4-neon', requested: null, id: 2, client: 'antigravity' } as unknown as NonNullable<AgentState['run']>,
  }
  const agy = deriveExternal(undefined, 'ag-1', agyState, 10, 20, 'Bash: bun test')
  expect(agy).toMatchObject({ agentId: 'ag-1', client: 'agy', model: 'gemini-4-neon' })

  const explicit = deriveExternal(undefined, 'cx-1', { ...baseState, run: { model: 'gpt-6-luna', requested: null, id: 3 } as unknown as NonNullable<AgentState['run']> }, 10, 20, '', 'codex')
  expect(explicit?.client).toBe('codex')
})

test('panes-core: summarizeEvents parses start, status, tool, receipt, usage, verification, error and preserves backward compat', () => {
  const text = [
    JSON.stringify({ t: 1000, type: 'start', cli: 'opencode', sessionId: 's-1', model: 'opencode-go/muse-ember-1.1-free', cwd: '/work/repo', paneId: 'w1:p2', pid: 4321 }),
    JSON.stringify({ t: 1200, type: 'tool', phase: 'start', callId: 'c1', tool: 'Edit', summary: 'src/index.ts' }),
    JSON.stringify({ t: 1800, type: 'tool', phase: 'done', callId: 'c1', tool: 'Edit', summary: 'src/index.ts', durationMs: 600, exitCode: 0 }),
    JSON.stringify({ t: 2000, type: 'receipt', kind: 'test', ok: true, tool: 'bun', summary: '12 passed', exitCode: 0 }),
    JSON.stringify({ t: 2100, type: 'usage', inputTokens: 1200, outputTokens: 300, cacheReadTokens: 500, costUsd: 0.02 }),
    JSON.stringify({ t: 2200, type: 'status', status: 'blocked', reason: 'approval', message: 'Approve rm command' }),
    JSON.stringify({ t: 2300, type: 'verification', ok: true, kind: 'lint', summary: 'clean' }),
    JSON.stringify({ t: 2400, type: 'out', line: 'still working' }),
  ].join('\n')
  const sum = summarizeEvents(text)
  expect(sum).toMatchObject({
    state: 'running',
    outcome: 'running',
    cli: 'opencode',
    model: 'opencode-go/muse-ember-1.1-free',
    cwd: '/work/repo',
    paneId: 'w1:p2',
    sessionId: 's-1',
    pid: 4321,
    status: 'blocked',
    statusReason: 'approval',
    statusMessage: 'Approve rm command',
    toolCount: 1,
    lastTool: 'Edit',
    lastToolSummary: 'src/index.ts',
    lastReceipt: { kind: 'test', ok: true, tool: 'bun', summary: '12 passed', exitCode: 0 },
    lastVerification: { ok: true, kind: 'lint', summary: 'clean' },
    usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 500, costUsd: 0.02, totalTokens: 2000 },
    startedAt: 1000,
    lastEventAt: 2400,
    tail: 'still working',
  })

  const errSum = summarizeEvents(JSON.stringify({ t: 3000, type: 'error', message: 'rate limited' }))
  expect(errSum).toMatchObject({ state: 'running', status: 'error', lastError: 'rate limited' })
})

test('activity: applyTail consumes start, status, tool (real name + redaction + legacy command), receipt, usage and exit', () => {
  resetAll()
  const tok = ['sk', '-proj-', 'secretvalue99999999'].join('')
  const events = [
    { t: 1000, type: 'start', cli: 'antigravity', sessionId: 'ag-sess', model: 'gemini-4-neon', cwd: '/work/app', paneId: 'p9', pid: 777 },
    { t: 1100, type: 'tool', phase: 'start', callId: 't1', tool: 'Read', summary: `config API_KEY=${tok}` },
    { t: 1600, type: 'tool', phase: 'done', callId: 't1', tool: 'Read', summary: `config API_KEY=${tok}`, durationMs: 500, exitCode: 0 },
    { t: 1700, type: 'tool', phase: 'done', tool: 'Shell', command: 'bun test', durationMs: 400, exitCode: 1 },
    { t: 1800, type: 'receipt', kind: 'test', ok: false, tool: 'bun', summary: '1 failed', exitCode: 1 },
    { t: 1900, type: 'usage', inputTokens: 1000, outputTokens: 250, cacheReadTokens: 250, costUsd: 0.015 },
    { t: 2000, type: 'status', status: 'retry', reason: 'quota', message: 'retrying in 5s' },
  ]
  applyTail('ag-1', 5000, parseTail(events.map(e => JSON.stringify(e)).join('\n')))
  const act = snapshotActivity()['ag-1']!
  expect(act.cli).toBe('agy')
  expect(act.model).toBe('gemini-4-neon')
  expect(act.cwd).toBe('/work/app')
  expect(act.paneId).toBe('p9')
  expect(act.sessionId).toBe('ag-sess')
  expect(act.pid).toBe(777)
  expect(act.status).toBe('retry')
  expect(act.statusReason).toBe('quota')
  expect(act.toolCount).toBe(2)
  expect(act.tools).toEqual({ Read: 1, Shell: 1 })
  expect(act.timeline?.map(s => s.kind)).toEqual(['Read', 'Shell', 'bun'])
  expect(act.timeline?.[0]?.endedAt).toBe(1600)
  expect(act.timeline?.[0]?.ok).toBe(true)
  expect(act.timeline?.[0]?.label).not.toContain(tok)
  expect(act.timeline?.[0]?.label).toContain('[REDACTED]')
  expect(act.timeline?.[1]?.label).toBe('Shell: bun test')
  expect(act.timeline?.[1]?.ok).toBe(false)
  expect(act.lastReceipt).toEqual({ kind: 'test', ok: false, tool: 'bun', summary: '1 failed', exitCode: 1 })
  expect(act.tokens).toBe(1500)
  expect(act.costUsd).toBe(0.015)
  expect(act.startedAt).toBe(1000)
  expect(act.updatedAt).toBe(2000)

  applyTail('ag-1', 9000, parseTail(JSON.stringify({ t: 2500, type: 'exit', code: 0, outcome: 'done', result: 'all done' })))
  expect(snapshotActivity()['ag-1']).toMatchObject({ end: 'done', phase: 'done', status: 'done', endedAt: 2500, snippet: 'all done' })
})

test('resolveHerdrStateDir follows the shared precedence order', async () => {
  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u', HERDR_JEV_STATE_DIR: '/explicit/', HERDR_PLUGIN_STATE_DIR: '/plugin', XDG_STATE_HOME: '/xdg' },
      }),
    ),
  ).toBe('/explicit')

  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u', HERDR_PLUGIN_STATE_DIR: '/plugin/', HERDR_PLUGIN_ID: 'herdr-jev', XDG_STATE_HOME: '/xdg' },
      }),
    ),
  ).toBe('/plugin')

  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u', XDG_CONFIG_HOME: '/cfg', XDG_STATE_HOME: '/xdg' },
        files: new Map([['/cfg/herdr-jev/tool-env.json', { content: JSON.stringify({ HERDR_JEV_STATE_DIR: '/from-tool-env/' }), mtimeMs: 0 }]]),
      }),
    ),
  ).toBe('/from-tool-env')

  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u', XDG_STATE_HOME: '/xdg' },
      }),
    ),
  ).toBe('/xdg/herdr-jev')

  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u' },
      }),
    ),
  ).toBe('/u/.local/state/herdr-jev')
})

test('discovery: finds opencode/codex/agy runs, filters stale runs, keeps recently finished and live-PID runs, throttles and renders in /jev', live, async ($, on) => {
  resetAll()
  const seen = wire(on)
  const now = 10_000_000
  await seen.clock.advance(now - 1_000_000)
  const stateDir = '/state-test'
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir })

  const ocLog = [
    JSON.stringify({ t: now - 30_000, type: 'start', cli: 'opencode', sessionId: 'oc1', model: 'opencode-go/muse-ember-1.1-free', cwd: '/work/app', pid: 101 }),
    JSON.stringify({ t: now - 10_000, type: 'tool', phase: 'start', callId: 'c1', tool: 'Bash', summary: 'bun test' }),
    JSON.stringify({ t: now - 5_000, type: 'usage', inputTokens: 8000, outputTokens: 2000, costUsd: 0.04 }),
  ].join('\n') + '\n'

  const agyDoneLog = [
    JSON.stringify({ t: now - 15 * 60_000, type: 'start', cli: 'agy', sessionId: 'ag1', model: 'gemini-4-neon', cwd: '/work/app' }),
    JSON.stringify({ t: now - 10 * 60_000, type: 'exit', code: 0, outcome: 'done', result: 'reviewed diff' }),
  ].join('\n') + '\n'

  const codexLivePidLog = [
    JSON.stringify({ t: now - 20 * 60_000, type: 'start', cli: 'codex', sessionId: 'cx1', model: 'gpt-6.1-terra', pid: 5555 }),
    JSON.stringify({ t: now - 20 * 60_000, type: 'status', status: 'blocked', reason: 'approval' }),
  ].join('\n') + '\n'

  const staleDoneLog = [
    JSON.stringify({ t: now - 45 * 60_000, type: 'start', cli: 'codex', model: 'gpt-6-luna' }),
    JSON.stringify({ t: now - 45 * 60_000, type: 'exit', code: 1, outcome: 'failed', tail: 'old quota' }),
  ].join('\n') + '\n'

  const staleDeadLog = [
    JSON.stringify({ t: now - 25 * 60_000, type: 'start', cli: 'codex', model: 'gpt-6-luna', pid: 9999 }),
  ].join('\n') + '\n'

  const files = new Map<string, FakeFsFile>([
    [`${stateDir}/runs/opencode-oc1/events.jsonl`, { content: ocLog, mtimeMs: now - 5_000 }],
    [`${stateDir}/runs/agy-ag1/events.jsonl`, { content: agyDoneLog, mtimeMs: now - 10 * 60_000 }],
    [`${stateDir}/runs/codex-live/events.jsonl`, { content: codexLivePidLog, mtimeMs: now - 20 * 60_000 }],
    [`${stateDir}/runs/codex-old-done/events.jsonl`, { content: staleDoneLog, mtimeMs: now - 45 * 60_000 }],
    [`${stateDir}/runs/codex-dead/events.jsonl`, { content: staleDeadLog, mtimeMs: now - 25 * 60_000 }],
  ])
  const dirs = new Map<string, FakeDirEntry[]>([
    [`${stateDir}/runs`, [
      { name: 'opencode-oc1', kind: 'dir', size: 0, mtimeMs: now - 5_000, isLink: false },
      { name: 'agy-ag1', kind: 'dir', size: 0, mtimeMs: now - 10 * 60_000, isLink: false },
      { name: 'codex-live', kind: 'dir', size: 0, mtimeMs: now - 20 * 60_000, isLink: false },
      { name: 'codex-old-done', kind: 'dir', size: 0, mtimeMs: now - 45 * 60_000, isLink: false },
      { name: 'codex-dead', kind: 'dir', size: 0, mtimeMs: now - 25 * 60_000, isLink: false },
    ]],
  ])
  let listCalls = 0
  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir },
    files,
    dirs,
    now: () => now,
    onList: () => {
      listCalls += 1
    },
    onRun: async (argv) => {
      if (argv[0] === 'sh' && argv.includes('5555')) return { exitCode: 0, stdout: 'ALIVE\n', stderr: '' }
      if (argv[0] === 'sh' && argv.includes('9999')) return { exitCode: 0, stdout: 'DEAD\n', stderr: '' }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })

  const found = await discoverExternalRuns(fake)
  expect(Object.keys(found).sort()).toEqual(['agy-ag1', 'codex-live', 'opencode-oc1'])
  expect(found['opencode-oc1']).toMatchObject({ cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free', toolCount: 1, tokens: 10_000 })
  expect(found['codex-live']).toMatchObject({ cli: 'codex', status: 'blocked', pidAlive: true })
  expect(found['agy-ag1']).toMatchObject({ cli: 'agy', end: 'done' })

  // Throttled: immediate second call does not re-scan runs/
  await discoverExternalRuns(fake)
  expect(listCalls).toBe(1)

  // /jev pane renders discovered runs live (no extra fs.list needed because throttle holds the fresh discovery)
  on('fs.list', (_$, e) => {
    const entries = dirs.get(e.path)
    if (entries === undefined) throw new Error('ENOENT')
    return { value: entries } as never
  })
  on('fs.stat', (_$, e) => {
    const f = files.get(e.path)
    if (f !== undefined) {
      return { value: { kind: 'file', size: new TextEncoder().encode(f.content).length, mtimeMs: f.mtimeMs, isLink: false } }
    }
    throw new Error('ENOENT')
  })
  on('fs.read', (_$, e) => ({ value: files.get(e.path)?.content ?? '' }))
  seen.runHook = async (argv) => {
    if (argv[0] === 'sh' && argv.includes('5555')) return { exitCode: 0, stdout: 'ALIVE\n', stderr: '' }
    if (argv[0] === 'sh' && argv.includes('9999')) return { exitCode: 0, stdout: 'DEAD\n', stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  await start($)
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: 'opencode' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /opencode-go\/muse-ember-1\.1-free/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /1 tool/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /↓10k/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Blocked/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'agy' })).toBeDefined()
  await ui.unmount()

  // agentRows does NOT hardcode 'claude' for unclaimed activities
  const rows = agentRows({ delegations: [], roster: {}, plan: null, asks: [], workers: {}, external: {}, usage: null, activity: found })
  expect(rows.find(r => r.id === 'opencode-oc1')).toMatchObject({ cli: 'opencode', kind: 'opencode', model: 'opencode-go/muse-ember-1.1-free' })
  expect(rows.find(r => r.id === 'codex-live')).toMatchObject({ cli: 'codex', kind: 'codex', status: 'blocked' })
  expect(rows.find(r => r.id === 'agy-ag1')).toMatchObject({ cli: 'agy', kind: 'agy', state: 'done' })
})

test('discovery: deduplicates against in-memory harness_delegate runs and settles run.state on exit outside harness_wait', live, async ($, on) => {
  resetAll()
  const seen = wire(on)
  const now = 5_000_000
  await seen.clock.advance(now - 1_000_000)
  const stateDir = '/state-dedupe'
  const runFile = `${stateDir}/runs/shared-ext/events.jsonl`
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir })

  let body = `${JSON.stringify({ t: now - 1000, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free' })}\n`
  const files = new Map<string, FakeFsFile>([[runFile, { content: body, mtimeMs: now }]])
  const dirs = new Map<string, FakeDirEntry[]>([
    [`${stateDir}/runs`, [{ name: 'shared-ext', kind: 'dir', size: 0, mtimeMs: now, isLink: false }]],
  ])
  on('fs.list', (_$, e) => {
    const entries = dirs.get(e.path)
    if (entries === undefined) throw new Error('ENOENT')
    return { value: entries } as never
  })
  on('fs.stat', (_$, e) => {
    if (e.path === runFile) {
      return { value: { kind: 'file', size: new TextEncoder().encode(body).length, mtimeMs: now, isLink: false } }
    }
    throw new Error('ENOENT')
  })
  on('fs.read', (_$, e) => ({ value: e.path === runFile ? body : '' }))
  seen.runHook = async (argv) => {
    if (argv[0] === 'tail') {
      const startByte = Math.max(0, Number(argv[2]?.slice(1)) - 1)
      return { exitCode: 0, stdout: body.slice(startByte), stderr: '' }
    }
    if (argv.includes('panes')) {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: runFile, host: 'background' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }

  await start($)
  const delOut = await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd1', tasks: [{ task: 'Audit router', prefer: 'opencode' }] } as never)
  const delJson = JSON.parse(String(delOut.result)) as { runs: { runId: string; worker: string; extRunId?: string; state: string }[] }
  expect(delJson.runs[0]?.worker).toBe('opencode')
  expect(delJson.runs[0]?.state).toBe('running')

  // Mount the real /jev pane so discovery runs inside the mod runtime against the live in-memory `runs` map.
  const ui = await jevUi($)
  const titles = await ui.findAll({ type: 'Text', text: 'Audit router' })
  expect(titles).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: 'shared-ext' })).toBeUndefined()
  await ui.unmount()

  // Append exit event — tailExternal settles run.state even without harness_wait
  body += `${JSON.stringify({ t: now + 500, type: 'exit', code: 0, outcome: 'done', result: 'audit complete' })}\n`
  files.set(runFile, { content: body, mtimeMs: now + 500 })
  await seen.clock.advance(1200)
  await seen.clock.advance(300)
  const rawDelegations = seen.state.get('herdr-jev.delegations') as { value?: { state: string }[] } | { state: string }[] | undefined
  const list = Array.isArray(rawDelegations) ? rawDelegations : (rawDelegations?.value ?? [])
  expect(list).toHaveLength(1)
  expect(list[0]?.state).toBe('done')

  // Also verify agentRows deduplicates when both delegations and activity carry the same eventsFile/actId
  const dedupedRows = agentRows({
    delegations: [{ id: 's-run-1', worker: 'opencode', model: 'opencode-go/muse-ember-1.1-free', effort: 'high', class: 'review', state: 'running', task: 'Audit router', act: delJson.runs[0]!.extRunId }],
    roster: {},
    plan: null,
    asks: [],
    workers: {},
    external: {},
    usage: null,
    activity: {
      [delJson.runs[0]!.extRunId!]: {
        id: delJson.runs[0]!.extRunId!,
        startedAt: now - 1000,
        updatedAt: now,
        endedAt: null,
        steps: 0,
        toolCount: 1,
        tools: { Bash: 1 },
        line: 'Bash: bun test',
        snippet: '',
        log: [],
        percent: null,
        stepDone: null,
        stepTotal: null,
        tokens: 0,
        attempt: 1,
        phase: 'working',
        end: null,
        cli: 'opencode',
        eventsFile: runFile,
      },
      'shared-ext': {
        id: 'shared-ext',
        startedAt: now - 1000,
        updatedAt: now,
        endedAt: null,
        steps: 0,
        toolCount: 1,
        tools: { Bash: 1 },
        line: 'Bash: bun test',
        snippet: '',
        log: [],
        percent: null,
        stepDone: null,
        stepTotal: null,
        tokens: 0,
        attempt: 1,
        phase: 'working',
        end: null,
        cli: 'opencode',
        eventsFile: runFile,
      },
    },
  })
  expect(dedupedRows).toHaveLength(1)
})

test('discovery: >256KB events.jsonl preserves start metadata from head chunk while tailing recent events', async () => {
  resetAll()
  const now = 5_000_000
  const stateDir = '/state-big'
  const bigId = 'xbig-1'
  const bigFile = `${stateDir}/runs/${bigId}/events.jsonl`

  const head = `${JSON.stringify({ t: now - 60_000, type: 'start', cli: 'opencode', sessionId: 'oc-big', model: 'opencode-go/muse-ember-1.1-free', cwd: '/work/big', paneId: 'w2:p1', pid: 2222 })}\n`
  const filler = `${JSON.stringify({ t: now - 30_000, type: 'out', line: 'x'.repeat(200) })}\n`.repeat(1400)
  const tail = `${JSON.stringify({ t: now - 1_000, type: 'tool', phase: 'done', tool: 'Edit', summary: 'src/big.ts', durationMs: 250 })}\n`
  const full = head + filler + tail
  const fullBytes = new TextEncoder().encode(full)
  expect(fullBytes.length).toBeGreaterThan(262_144)

  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir },
    files: new Map([[bigFile, { content: full, mtimeMs: now - 1_000 }]]),
    dirs: new Map([[`${stateDir}/runs`, [{ name: bigId, kind: 'dir', size: 0, mtimeMs: now - 1_000, isLink: false }]]]),
    now: () => now,
    onRun: async (argv) => {
      if (argv[0] === 'head') {
        const n = Number(argv[2])
        return { exitCode: 0, stdout: new TextDecoder().decode(fullBytes.subarray(0, n)), stderr: '' }
      }
      if (argv[0] === 'tail') {
        const startByte = Math.max(0, Number(argv[2]?.slice(1)) - 1)
        return { exitCode: 0, stdout: new TextDecoder().decode(fullBytes.subarray(startByte)), stderr: '' }
      }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })

  const found = await discoverExternalRuns(fake, { force: true })
  expect(found[bigId]).toMatchObject({
    cli: 'opencode',
    model: 'opencode-go/muse-ember-1.1-free',
    cwd: '/work/big',
    paneId: 'w2:p1',
    sessionId: 'oc-big',
    pid: 2222,
    lastTool: 'Edit',
    lastToolSummary: 'src/big.ts',
  })
})

test('pane-crew: active external runs with live PID or fresh events are never reaped for missing $.agent.list()', { ...live, timeoutMs: 20_000 }, async ($, on) => {
  resetAll()
  const stopped: string[] = []
  on('tool.call', { tool: 'TaskStop' }, (_$, e) => {
    stopped.push(String((e as unknown as Record<string, unknown>).task_id ?? ''))
    return { result: 'stopped' }
  })
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })
  on('fs.read', () => ({ value: '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })
  await start($)

  const now = 1_000_000
  // Even if the external ID was once seen in agent.list and later vanished, live PID / fresh events protect it.
  seen.alive.push({ id: 'opencode-keep', status: 'running' })
  applyTail('opencode-keep', now, parseTail(JSON.stringify({ t: now, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free', pid: 4242 })))
  noteActivityMeta('opencode-keep', now, { source: 'external-run', eventsFile: '/s/runs/opencode-keep/events.jsonl', pidAlive: true })
  await $.tool.call({ tool: 'Read', tool_use_id: 'kick', file_path: '/a', agentId: 'claude-temp' } as never)
  await seen.clock.advance(2000)

  seen.alive.length = 0
  for (let i = 0; i < 20; i += 1) await seen.clock.advance(2000)
  expect(stopped).not.toContain('opencode-keep')
  expect(snapshotActivity()['opencode-keep']?.end).toBeNull()
})

test('usage accumulation, legacy status.state/tool.status fallbacks, and dead-PID caching', async () => {
  resetAll()
  const multi = [
    JSON.stringify({ t: 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon' }),
    JSON.stringify({ t: 1100, type: 'tool', status: 'start', callId: 'c1', tool: 'Read', command: 'a.ts' }),
    JSON.stringify({ t: 1200, type: 'tool', status: 'done', callId: 'c1', tool: 'Read', command: 'a.ts' }),
    JSON.stringify({ t: 1300, type: 'usage', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300, costUsd: 0.01 }),
    JSON.stringify({ t: 1400, type: 'usage', inputTokens: 500, outputTokens: 150, cacheReadTokens: 100, costUsd: 0.005 }),
    JSON.stringify({ t: 1500, type: 'status', state: 'blocked', reason: 'approval' }),
  ].join('\n')

  const sum = summarizeEvents(multi)
  expect(sum).toMatchObject({
    status: 'blocked',
    toolCount: 1,
    lastTool: 'Read',
    lastToolSummary: 'a.ts',
    usage: { inputTokens: 1500, outputTokens: 350, cacheReadTokens: 400, costUsd: 0.015, totalTokens: 2250 },
  })

  applyTail('ag-multi', 2000, parseTail(multi))
  const act = snapshotActivity()['ag-multi']!
  expect(act.status).toBe('blocked')
  expect(act.toolCount).toBe(1)
  expect(act.inputTokens).toBe(1500)
  expect(act.outputTokens).toBe(350)
  expect(act.cacheReadTokens).toBe(400)
  expect(act.tokens).toBe(2250)
  expect(Math.abs((act.costUsd ?? 0) - 0.015)).toBeLessThan(1e-6)

  // Dead PID on a stale run is only probed once across rediscoveries.
  const now = 10_000_000
  const stateDir = '/state-dead-cache'
  const deadFile = `${stateDir}/runs/codex-dead/events.jsonl`
  let probes = 0
  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir },
    files: new Map([[deadFile, { content: `${JSON.stringify({ t: now - 25 * 60_000, type: 'start', cli: 'codex', model: 'gpt-6-luna', pid: 8888 })}\n`, mtimeMs: now - 25 * 60_000 }]]),
    dirs: new Map([[`${stateDir}/runs`, [{ name: 'codex-dead', kind: 'dir', size: 0, mtimeMs: now - 25 * 60_000, isLink: false }]]]),
    now: () => now,
    onRun: async (argv) => {
      if (argv[0] === 'sh' && argv.includes('8888')) {
        probes += 1
        return { exitCode: 0, stdout: 'DEAD\n', stderr: '' }
      }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })
  expect(Object.keys(await discoverExternalRuns(fake, { force: true }))).toEqual([])
  expect(Object.keys(await discoverExternalRuns(fake, { force: true }))).toEqual([])
  expect(probes).toBe(1)
})
