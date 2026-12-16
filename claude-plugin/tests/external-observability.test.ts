import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { composeGrid, paletteFor, rasterOf } from '../hooks/art-core'
import {
  applyTail,
  isExternalActivityActive,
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
import { agentRows, formatExternalModelLabel, needsRows, resetModPane } from '../hooks/mod-pane'
import { resetCrew } from '../hooks/pane-crew'
import { summarizeEvents } from '../hooks/panes-core'
import { deriveExternal } from '../hooks/visual'
import type { AgentState } from '../hooks/external'
import { CWD, PANE_PROPS, settle, wire } from './support'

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
  onStat?: (path: string) => void
  onEvery?: (ms: number, cb: () => void) => { cancel: () => void }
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
        init.onStat?.(path)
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
      every: (ms: number, cb: () => void) => (init.onEvery !== undefined ? init.onEvery(ms, cb) : timer),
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
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' })

  const ocLog = [
    JSON.stringify({ t: now - 30_000, type: 'start', cli: 'opencode', sessionId: 'oc1', model: 'opencode-go/muse-ember-1.1-free', cwd: CWD, paneId: 'pane-current', pid: 101 }),
    JSON.stringify({ t: now - 10_000, type: 'tool', phase: 'start', callId: 'c1', tool: 'Bash', summary: 'bun test' }),
    JSON.stringify({ t: now - 5_000, type: 'usage', inputTokens: 8000, outputTokens: 2000, costUsd: 0.04 }),
  ].join('\n') + '\n'

  const agyDoneLog = [
    JSON.stringify({ t: now - 15 * 60_000, type: 'start', cli: 'agy', sessionId: 'ag1', model: 'gemini-4-neon', cwd: CWD, paneId: 'pane-current' }),
    JSON.stringify({ t: now - 10 * 60_000, type: 'exit', code: 0, outcome: 'done', result: 'reviewed diff' }),
  ].join('\n') + '\n'

  const codexLivePidLog = [
    JSON.stringify({ t: now - 20 * 60_000, type: 'start', cli: 'codex', sessionId: 'cx1', model: 'gpt-6.1-terra', cwd: CWD, paneId: 'pane-current', pid: 5555 }),
    JSON.stringify({ t: now - 20 * 60_000, type: 'status', status: 'blocked', reason: 'approval' }),
  ].join('\n') + '\n'

  const staleDoneLog = [
    JSON.stringify({ t: now - 45 * 60_000, type: 'start', cli: 'codex', model: 'gpt-6-luna', paneId: 'pane-current' }),
    JSON.stringify({ t: now - 45 * 60_000, type: 'exit', code: 1, outcome: 'failed', tail: 'old quota' }),
  ].join('\n') + '\n'

  const staleDeadLog = [
    JSON.stringify({ t: now - 25 * 60_000, type: 'start', cli: 'codex', model: 'gpt-6-luna', paneId: 'pane-current', pid: 9999 }),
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
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' },
    files,
    dirs,
    now: () => now,
    onList: () => {
      listCalls += 1
    },
    onRun: async (argv) => {
      if (argv[0] === 'ps' && argv.includes('5555')) return { exitCode: 0, stdout: 'S+\n', stderr: '' }
      if (argv[0] === 'ps' && argv.includes('9999')) return { exitCode: 1, stdout: '', stderr: '' }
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
    if (argv[0] === 'ps' && argv.includes('5555')) return { exitCode: 0, stdout: 'S+\n', stderr: '' }
    if (argv[0] === 'ps' && argv.includes('9999')) return { exitCode: 1, stdout: '', stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  await start($)
  const ui = await jevUi($)
  await settle()
  await seen.clock.advance(400)
  await settle()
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
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'w2:p1' },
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
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' },
    files: new Map([[deadFile, { content: `${JSON.stringify({ t: now - 25 * 60_000, type: 'start', cli: 'codex', model: 'gpt-6-luna', paneId: 'pane-current', pid: 8888 })}\n`, mtimeMs: now - 25 * 60_000 }]]),
    dirs: new Map([[`${stateDir}/runs`, [{ name: 'codex-dead', kind: 'dir', size: 0, mtimeMs: now - 25 * 60_000, isLink: false }]]]),
    now: () => now,
    onRun: async (argv) => {
      if (argv[0] === 'ps' && argv.includes('8888')) {
        probes += 1
        return { exitCode: 0, stdout: 'Z+\n', stderr: '' }
      }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })
  expect(Object.keys(await discoverExternalRuns(fake, { force: true }))).toEqual([])
  expect(Object.keys(await discoverExternalRuns(fake, { force: true }))).toEqual([])
  expect(probes).toBe(1)
})

test('resolveHerdrStateDir supports generated tool-env.json, test guard, Windows USERPROFILE and root preservation', async () => {
  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u', AI_HARNESS_GENERATED_DIR: '/gen/', XDG_STATE_HOME: '/xdg' },
        files: new Map([['/gen/tool-env.json', { content: JSON.stringify({ tools: { 'herdr-jev': { stateDir: '/from-gen-dir///' } } }), mtimeMs: 0 }]]),
      }),
    ),
  ).toBe('/from-gen-dir')

  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u' },
        files: new Map([
          ['/u/.local/share/ai-harness/generated/tool-env.json', { content: JSON.stringify({ tools: { 'herdr-jev': { stateDir: '~/custom-state/' } } }), mtimeMs: 0 }],
        ]),
      }),
    ),
  ).toBe('/u/custom-state')

  // Test guard suppresses reading the default generated tool-env.json
  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u', HERDR_JEV_TEST_GUARD: '1' },
        files: new Map([
          ['/u/.local/share/ai-harness/generated/tool-env.json', { content: JSON.stringify({ tools: { 'herdr-jev': { stateDir: '/should-skip' } } }), mtimeMs: 0 }],
        ]),
      }),
    ),
  ).toBe('/u/.local/state/herdr-jev')

  // Windows USERPROFILE fallback + drive root & POSIX root preservation
  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { USERPROFILE: 'C:\\Users\\dev\\\\' },
      }),
    ),
  ).toBe('C:\\Users\\dev\\.local\\state\\herdr-jev')

  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { USERPROFILE: 'C:\\Users\\dev', HERDR_JEV_STATE_DIR: 'C:\\\\' },
      }),
    ),
  ).toBe('C:\\')

  expect(
    await resolveHerdrStateDir(
      fakeEngine({
        env: { HOME: '/u', HERDR_JEV_STATE_DIR: '///' },
      }),
    ),
  ).toBe('/')
})

test('G7 legacy receipt passing semantics and Q12 child subSessionId status isolation in activity and panes-core', () => {
  resetAll()

  const legacyCases = [
    { event: { t: 1000, type: 'receipt', kind: 'test', status: 'pass', summary: '8 passed' }, expectedOk: true },
    { event: { t: 1010, type: 'receipt', kind: 'lint', status: 'ok', summary: 'clean' }, expectedOk: true },
    { event: { t: 1020, type: 'receipt', kind: 'build', exitCode: 0, summary: 'built' }, expectedOk: true },
    { event: { t: 1030, type: 'receipt', kind: 'test', ok: false, status: 'pass', exitCode: 0, summary: 'explicit false wins' }, expectedOk: false },
    { event: { t: 1040, type: 'receipt', kind: 'test', status: 'fail', exitCode: 1, summary: '1 failed' }, expectedOk: false },
    { event: { t: 1050, type: 'receipt', kind: 'test', summary: 'missing status' }, expectedOk: false },
  ]
  for (let i = 0; i < legacyCases.length; i += 1) {
    const item = legacyCases[i]!
    const line = JSON.stringify(item.event)
    expect(summarizeEvents(line).lastReceipt?.ok).toBe(item.expectedOk)
    applyTail(`rcpt-${i}`, 2000, parseTail(line))
    expect(snapshotActivity()[`rcpt-${i}`]?.lastReceipt?.ok).toBe(item.expectedOk)
  }

  // Linear cleanModel tag stripping (S8786)
  applyTail(
    'model-clean',
    2000,
    parseTail(JSON.stringify({ t: 1000, type: 'start', cli: 'claude', model: '  claude-opus-5-5[1m]  ' })),
  )
  expect(snapshotActivity()['model-clean']?.model).toBe('claude-opus-5-5')
  applyTail(
    'model-unclosed',
    2000,
    parseTail(JSON.stringify({ t: 1000, type: 'start', cli: 'claude', model: 'foo[a]bar]' })),
  )
  expect(snapshotActivity()['model-unclosed']?.model).toBe('foo[a]bar]')

  // Q12: child subSessionId status/tool events must NOT overwrite active root blocked status
  const q12Events = [
    JSON.stringify({ t: 1000, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free' }),
    JSON.stringify({ t: 1100, type: 'status', status: 'blocked', reason: 'approval', message: 'Approve deploy' }),
    JSON.stringify({ t: 1200, type: 'status', status: 'working', subSessionId: 'sub-1', message: 'child working' }),
    JSON.stringify({ t: 1300, type: 'status', status: 'idle', subSessionId: 'sub-1' }),
    JSON.stringify({ t: 1400, type: 'tool', phase: 'start', callId: 'c1', tool: 'Read', summary: 'a.ts', subSessionId: 'sub-1' }),
  ].join('\n')

  const q12Sum = summarizeEvents(q12Events)
  expect(q12Sum.status).toBe('blocked')
  expect(q12Sum.statusReason).toBe('approval')
  expect(q12Sum.statusMessage).toBe('Approve deploy')
  expect(q12Sum.toolCount).toBe(1)

  applyTail('q12-run', 3000, parseTail(q12Events))
  expect(snapshotActivity()['q12-run']).toMatchObject({
    status: 'blocked',
    phase: 'blocked',
    statusReason: 'approval',
    statusMessage: 'Approve deploy',
    toolCount: 1,
  })

  // Root status event clears root blocked status
  const clearLine = JSON.stringify({ t: 1500, type: 'status', status: 'working' })
  expect(summarizeEvents(`${q12Events}\n${clearLine}`).status).toBe('working')
  applyTail('q12-run', 3100, parseTail(clearLine))
  expect(snapshotActivity()['q12-run']?.status).toBe('working')
  expect(snapshotActivity()['q12-run']?.statusReason).toBeUndefined()

  // Child-owned blocked cannot be cleared by a sibling child, but can be cleared by itself
  const childBlocked = [
    JSON.stringify({ t: 2000, type: 'status', status: 'blocked', reason: 'child-ask', subSessionId: 'sub-a' }),
    JSON.stringify({ t: 2100, type: 'status', status: 'idle', subSessionId: 'sub-b' }),
  ].join('\n')
  expect(summarizeEvents(childBlocked).status).toBe('blocked')
  applyTail('q12-child', 4000, parseTail(childBlocked))
  expect(snapshotActivity()['q12-child']?.status).toBe('blocked')
  const selfClear = JSON.stringify({ t: 2200, type: 'status', status: 'working', subSessionId: 'sub-a' })
  expect(summarizeEvents(`${childBlocked}\n${selfClear}`).status).toBe('working')
  applyTail('q12-child', 4100, parseTail(selfClear))
  expect(snapshotActivity()['q12-child']?.status).toBe('working')
})

test('G3/Q2 log rotation: tailDiscoveredRun and tailExternal reset cursor when file size shrinks instead of freezing', live, async ($, on) => {
  resetAll()
  const now = 8_000_000
  const stateDir = '/state-rot'
  const discId = 'opencode-rot'
  const discFile = `${stateDir}/runs/${discId}/events.jsonl`

  const initialLog = [
    JSON.stringify({ t: now - 5000, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free', paneId: 'pane-current' }),
    JSON.stringify({ t: now - 4000, type: 'out', line: 'a'.repeat(400) }),
    JSON.stringify({ t: now - 3000, type: 'tool', phase: 'done', callId: 'c1', tool: 'Read', summary: 'before.ts' }),
  ].join('\n') + '\n'

  const files = new Map<string, FakeFsFile>([[discFile, { content: initialLog, mtimeMs: now - 3000 }]])
  const dirs = new Map<string, FakeDirEntry[]>([
    [`${stateDir}/runs`, [{ name: discId, kind: 'dir', size: 0, mtimeMs: now - 3000, isLink: false }]],
  ])
  let fakeNow = now
  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' },
    files,
    dirs,
    now: () => fakeNow,
  })

  const first = await discoverExternalRuns(fake, { force: true })
  expect(first[discId]?.lastToolSummary).toBe('before.ts')

  // Simulate 2MB -> 1MB rotation where file shrinks strictly below previous cursor
  const rotatedLog = [
    JSON.stringify({ t: now - 5000, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free', paneId: 'pane-current' }),
    JSON.stringify({ t: now + 1000, type: 'tool', phase: 'done', callId: 'c2', tool: 'Edit', summary: 'after-rotate.ts' }),
  ].join('\n') + '\n'
  expect(new TextEncoder().encode(rotatedLog).length).toBeLessThan(new TextEncoder().encode(initialLog).length)
  fakeNow = now + 3000
  files.set(discFile, { content: rotatedLog, mtimeMs: fakeNow })

  const afterRotate = await discoverExternalRuns(fake, { force: true })
  expect(afterRotate[discId]?.lastTool).toBe('Edit')
  expect(afterRotate[discId]?.lastToolSummary).toBe('after-rotate.ts')

  // Subsequent append after rotation continues tailing normally
  const appended = `${rotatedLog}${JSON.stringify({ t: now + 4000, type: 'tool', phase: 'done', callId: 'c3', tool: 'Bash', summary: 'bun test' })}\n`
  fakeNow = now + 6000
  files.set(discFile, { content: appended, mtimeMs: fakeNow })
  const afterAppend = await discoverExternalRuns(fake, { force: true })
  expect(afterAppend[discId]?.lastTool).toBe('Bash')
  expect(afterAppend[discId]?.lastToolSummary).toBe('bun test')

  // Also verify tailExternal recovers after log rotation on a delegated run
  resetAll()
  const seen = wire(on)
  await seen.clock.advance(now - 1_000_000)
  const extFile = `${stateDir}/runs/ext-rot/events.jsonl`
  let extBody = `${JSON.stringify({ t: now, type: 'start', cli: 'codex', model: 'gpt-6-luna' })}\n${JSON.stringify({ t: now + 100, type: 'out', line: 'z'.repeat(300) })}\n`
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir })
  on('fs.stat', (_$, e) => {
    if (e.path === extFile) {
      return { value: { kind: 'file', size: new TextEncoder().encode(extBody).length, mtimeMs: now, isLink: false } }
    }
    throw new Error('ENOENT')
  })
  on('fs.read', (_$, e) => ({ value: e.path === extFile ? extBody : '' }))
  seen.runHook = async (argv) => {
    if (argv.includes('panes')) {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: extFile, host: 'background' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  await start($)
  await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd-rot', tasks: [{ task: 'Check rot', prefer: 'codex' }] } as never)
  await seen.clock.advance(1100)
  await seen.clock.advance(300)

  // Shrink extBody with exit event
  extBody = `${JSON.stringify({ t: now + 1500, type: 'exit', code: 0, outcome: 'done', result: 'rotated ok' })}\n`
  await seen.clock.advance(1100)
  await seen.clock.advance(300)
  const rawDelegations = seen.state.get('herdr-jev.delegations') as { value?: { state: string }[] } | { state: string }[] | undefined
  const delList = Array.isArray(rawDelegations) ? rawDelegations : (rawDelegations?.value ?? [])
  expect(delList[0]?.state).toBe('done')
})

test('G2 failover: settleRunFromTail does not settle a newly promoted fallback run with the previous worker failed chunk', { options: { delegation: true, failover: true } }, async ($, on) => {
  resetAll()
  const seen = wire(on)
  const now = 6_000_000
  await seen.clock.advance(now - 1_000_000)
  const files = new Map<string, string>([
    ['/home/user/.config/jev/models.local.yml', 'chains:\n  search: codex/luna, claude/haiku-xhigh\n'],
  ])
  const extFile = '/state-g2/runs/x-fail/events.jsonl'
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: '/state-g2' })
  on('fs.read', (_$, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.stat', (_$, e) => {
    const content = files.get(e.path)
    if (content !== undefined) {
      return { value: { kind: 'file', size: new TextEncoder().encode(content).length, mtimeMs: now, isLink: false } }
    }
    throw new Error('ENOENT')
  })
  seen.runHook = async (argv) => {
    if (argv[1] === 'health' && argv[2] === 'check') return { exitCode: 0, stdout: JSON.stringify({ locked: false }), stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: extFile, host: 'background' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }

  await start($)
  const delOut = await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd-g2', tasks: [{ task: 'Find where routes live' }] } as never)
  const runId = (JSON.parse(String(delOut.result)) as { runs: { runId: string; worker: string }[] }).runs[0]!.runId
  expect(seen.spawns).toHaveLength(0)

  // External worker writes failover-end + failed exit; tailExternal ticks and promotes fallback Claude subagent
  files.set(
    extFile,
    `${JSON.stringify({ t: now + 100, type: 'failover-end', code: 1, attempts: 1 })}\n${JSON.stringify({ t: now + 200, type: 'exit', code: 1, outcome: 'failed', tail: 'quota exceeded' })}\n`,
  )
  await seen.clock.advance(1200)
  await seen.clock.advance(300)

  // Fallback Claude subagent MUST be spawned and run MUST remain running (NOT prematurely failed!)
  expect(seen.spawns).toHaveLength(1)
  expect(seen.spawns[0]?.subagentType).toBe('herdr-jev:haiku-xhigh')
  const rawMid = seen.state.get('herdr-jev.delegations') as { value?: { state: string; worker: string }[] } | { state: string; worker: string }[] | undefined
  const midList = Array.isArray(rawMid) ? rawMid : (rawMid?.value ?? [])
  expect(midList[0]).toMatchObject({ state: 'running', worker: 'claude-subagent' })

  // Completing the promoted fallback settles the run as done with the fallback's answer
  const waiting = $.tool.call({ tool: 'mcp__herdr-jev__harness_wait', tool_use_id: 'w-g2', runIds: [runId] } as never)
  await $.turn.complete({ turnId: 't-fb', reason: 'answer', answer: 'fallback succeeded', agentId: 'agent-1' } as never)
  const waited = JSON.parse(String((await waiting).result)) as { results: { state: string; result: string }[] }
  expect(waited.results[0]).toMatchObject({ state: 'done', result: 'fallback succeeded' })
})

test('G2 failover (multi-hop): settleRunFromTail preserves promoted fallback across codex -> claude -> agy', { options: { delegation: true, failover: true } }, async ($, on) => {
  resetAll()
  const seen = wire(on)
  const now = 6_500_000
  await seen.clock.advance(now - 1_000_000)
  const files = new Map<string, string>([
    ['/home/user/.config/jev/models.local.yml', 'chains:\n  search: codex/luna, claude/haiku-xhigh, agy/hydrogen\n'],
  ])
  const extFile1 = '/state-g2b/runs/ext-1/events.jsonl'
  const extFile2 = '/state-g2b/runs/ext-2/events.jsonl'
  let startCalls = 0
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: '/state-g2b' })
  on('fs.read', (_$, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.stat', (_$, e) => {
    const content = files.get(e.path)
    if (content !== undefined) {
      return { value: { kind: 'file', size: new TextEncoder().encode(content).length, mtimeMs: now, isLink: false } }
    }
    throw new Error('ENOENT')
  })
  seen.runHook = async (argv) => {
    if (argv[1] === 'health' && argv[2] === 'check') return { exitCode: 0, stdout: JSON.stringify({ locked: false }), stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      startCalls += 1
      const targetFile = startCalls === 1 ? extFile1 : extFile2
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: targetFile, host: 'background' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }

  await start($)
  const delOut = await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd-g2b', tasks: [{ task: 'Find where routes live' }] } as never)
  const runId = (JSON.parse(String(delOut.result)) as { runs: { runId: string }[] }).runs[0]!.runId
  expect(startCalls).toBe(1)

  // Step 1 (codex) fails via tailExternal -> promotes step 2 (claude-subagent) without settling run as failed
  files.set(
    extFile1,
    `${JSON.stringify({ t: now + 100, type: 'failover-end', code: 1, attempts: 1 })}\n${JSON.stringify({ t: now + 200, type: 'exit', code: 1, outcome: 'failed', tail: 'codex failed' })}\n`,
  )
  await seen.clock.advance(1200)
  await settle()
  expect(seen.spawns).toHaveLength(1)

  // Step 2 (claude-subagent) fails -> promotes step 3 (agy external worker)
  files.set(extFile2, `${JSON.stringify({ t: now + 250, type: 'start', cli: 'agy', model: 'gemini-4-hydrogen' })}\n`)
  await $.turn.complete({ turnId: 't-cl-err', reason: 'error', answer: '', agentId: 'agent-1' } as never)
  await settle()
  expect(startCalls).toBe(2)

  const rawMid = seen.state.get('herdr-jev.delegations') as { value?: { state: string; worker: string }[] } | { state: string; worker: string }[] | undefined
  const midList = Array.isArray(rawMid) ? rawMid : (rawMid?.value ?? [])
  expect(midList[0]).toMatchObject({ state: 'running', worker: 'agy' })

  // Step 3 (agy) completes cleanly via tailExternal
  files.set(
    extFile2,
    `${JSON.stringify({ t: now + 250, type: 'start', cli: 'agy', model: 'gemini-4-hydrogen' })}\n${JSON.stringify({ t: now + 500, type: 'exit', code: 0, outcome: 'done', result: 'agy fallback ok' })}\n`,
  )
  await seen.clock.advance(1200)
  await settle()
  const waited = JSON.parse(String((await $.tool.call({ tool: 'mcp__herdr-jev__harness_wait', tool_use_id: 'w-g2b', runIds: [runId] } as never)).result)) as { results: { state: string; result: string }[] }
  expect(waited.results[0]).toMatchObject({ state: 'done', result: 'agy fallback ok' })
})

test('G6 dedupe: adapter child run linked via parentRunId enriches parent delegation without rendering a second card', live, async ($, on) => {
  resetAll()
  const seen = wire(on)
  const now = 7_000_000
  await seen.clock.advance(now - 1_000_000)
  const stateDir = '/state-g6'
  const wrapperFile = `${stateDir}/runs/wrap-1/events.jsonl`
  const childFile = `${stateDir}/runs/opencode-ses99/events.jsonl`
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir })

  let wrapperBody = `${JSON.stringify({ t: now - 1000, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free' })}\n`
  let childBody = ''
  const files = new Map<string, FakeFsFile>([[wrapperFile, { content: wrapperBody, mtimeMs: now - 1000 }]])
  const dirs = new Map<string, FakeDirEntry[]>([
    [`${stateDir}/runs`, [
      { name: 'wrap-1', kind: 'dir', size: 0, mtimeMs: now - 1000, isLink: false },
      { name: 'opencode-ses99', kind: 'dir', size: 0, mtimeMs: now, isLink: false },
    ]],
  ])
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
    if (argv.includes('panes')) {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: wrapperFile, host: 'background' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }

  await start($)
  const delOut = await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd-g6', tasks: [{ task: 'Fix adapter card', prefer: 'opencode' }] } as never)
  const extRunId = (JSON.parse(String(delOut.result)) as { runs: { extRunId: string }[] }).runs[0]!.extRunId

  // Adapter writes child run linked via parentRunId = extRunId with richer tool, usage, status, receipt, and child exit
  childBody = [
    JSON.stringify({ t: now, type: 'start', cli: 'opencode', sessionId: 'ses99', parentRunId: extRunId, model: 'opencode-go/muse-ember-1.1-free' }),
    JSON.stringify({ t: now + 100, type: 'tool', phase: 'done', callId: 't1', tool: 'Edit', summary: 'src/router.ts', durationMs: 80 }),
    JSON.stringify({ t: now + 200, type: 'usage', inputTokens: 3000, outputTokens: 1000, costUsd: 0.02 }),
    JSON.stringify({ t: now + 300, type: 'status', status: 'blocked', reason: 'approval', message: 'Approve patch' }),
    JSON.stringify({ t: now + 400, type: 'exit', code: 0, outcome: 'done' }),
  ].join('\n') + '\n'
  files.set(childFile, { content: childBody, mtimeMs: now + 400 })

  // Mount /jev and allow async discovery + publish to complete
  const ui = await jevUi($)
  await settle()
  await seen.clock.advance(400)
  await settle()

  // Only ONE Hero Arc card renders (enriched with child tool, tokens, blocked status), and child exit did NOT end parent!
  const heroCards = (await ui.findAll({ type: 'Box' })).filter(b => typeof b.key === 'string' && b.key.startsWith('hero-card-'))
  expect(heroCards).toHaveLength(1)
  expect(await ui.findAll({ type: 'Text', text: /^Fix adapter card$/ })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: 'opencode-ses99' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /1 tool/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /↓4\.0k/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Blocked/ })).toBeDefined()
  const readActMap = () => {
    const raw = seen.state.get('herdr-jev.activity') as { shape?: string; value?: Record<string, { end: string | null; toolCount: number; lastReceipt?: { kind: string; ok: boolean; summary?: string } }> } | Record<string, { end: string | null; toolCount: number; lastReceipt?: { kind: string; ok: boolean; summary?: string } }> | undefined
    return (raw && 'shape' in raw && raw.shape !== undefined ? raw.value : raw) ?? {}
  }
  expect(readActMap()[extRunId]?.end).toBeNull()
  expect(readActMap()['opencode-ses99']).toBeUndefined()

  // Appending another child tool + legacy passing receipt enriches the parent live without double-counting
  childBody += `${JSON.stringify({ t: now + 500, type: 'tool', phase: 'done', callId: 't2', tool: 'Bash', summary: 'bun test', durationMs: 120 })}\n${JSON.stringify({ t: now + 600, type: 'receipt', kind: 'test', status: 'pass', summary: '9 passed' })}\n`
  files.set(childFile, { content: childBody, mtimeMs: now + 600 })
  await seen.clock.advance(1200)
  await settle()
  expect(readActMap()[extRunId]?.toolCount).toBe(2)
  expect(readActMap()[extRunId]?.lastReceipt).toMatchObject({ kind: 'test', ok: true, summary: '9 passed' })
  await ui.unmount()

  // Also verify agentRows deduplicates and enriches when child carries parentRunId directly
  const rows = agentRows({
    delegations: [{ id: 'salt-run-1', worker: 'opencode', model: '?', effort: 'high', class: 'fix', state: 'running', task: 'Fix adapter card', act: extRunId }],
    roster: {},
    plan: null,
    asks: [],
    workers: {},
    external: {},
    usage: null,
    activity: {
      'opencode-ses99': {
        id: 'opencode-ses99',
        startedAt: now,
        updatedAt: now + 300,
        endedAt: null,
        steps: 0,
        toolCount: 2,
        tools: { Edit: 2 },
        line: 'Edit: src/router.ts',
        snippet: '',
        log: [],
        percent: null,
        stepDone: null,
        stepTotal: null,
        tokens: 4000,
        attempt: 1,
        phase: 'blocked',
        end: null,
        cli: 'opencode',
        model: 'opencode-go/muse-ember-1.1-free',
        parentRunId: 'run-1',
        status: 'blocked',
        lastTool: 'Edit',
        costUsd: 0.02,
      },
    },
  })
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ model: 'opencode-go/muse-ember-1.1-free', toolCount: 2, status: 'blocked', costUsd: 0.02 })
})

test('G10 portability: Windows env uses USERPROFILE, $.fs.read for >256KB logs, and tasklist without sh/ps/head/tail', async () => {
  resetAll()
  const now = 9_000_000
  const stateDir = 'C:\\Users\\dev\\.local\\state\\herdr-jev'
  const bigId = 'codex-win1'
  const deadId = 'codex-win-dead'
  const bigFile = `${stateDir}\\runs\\${bigId}\\events.jsonl`
  const deadFile = `${stateDir}\\runs\\${deadId}\\events.jsonl`

  const head = `${JSON.stringify({ t: now - 20 * 60_000, type: 'start', cli: 'codex', sessionId: 'win-s1', model: 'gpt-6.1-terra', paneId: 'pane-current', pid: 4141 })}\n`
  const filler = `${JSON.stringify({ t: now - 15 * 60_000, type: 'out', line: 'w'.repeat(200) })}\n`.repeat(1400)
  const tail = `${JSON.stringify({ t: now - 12 * 60_000, type: 'tool', phase: 'done', tool: 'Edit', summary: 'src\\win.ts' })}\n`
  const full = head + filler + tail
  expect(new TextEncoder().encode(full).length).toBeGreaterThan(262_144)

  const seenCommands: string[] = []
  const fake = fakeEngine({
    env: { OS: 'Windows_NT', USERPROFILE: 'C:\\Users\\dev', HERDR_PANE_ID: 'pane-current' },
    files: new Map([
      [bigFile, { content: full, mtimeMs: now - 12 * 60_000 }],
      [deadFile, { content: `${JSON.stringify({ t: now - 20 * 60_000, type: 'start', cli: 'codex', model: 'gpt-6-luna', paneId: 'pane-current', pid: 9090 })}\n`, mtimeMs: now - 20 * 60_000 }],
    ]),
    dirs: new Map([
      [`${stateDir}\\runs`, [
        { name: bigId, kind: 'dir', size: 0, mtimeMs: now - 12 * 60_000, isLink: false },
        { name: deadId, kind: 'dir', size: 0, mtimeMs: now - 20 * 60_000, isLink: false },
      ]],
    ]),
    now: () => now,
    onRun: async (argv) => {
      seenCommands.push(argv[0] ?? '')
      if (argv[0] === 'tasklist' && argv.includes('PID eq 4141')) {
        return { exitCode: 0, stdout: '"codex.exe","4141","Console","1","42,000 K"\r\n', stderr: '' }
      }
      if (argv[0] === 'tasklist' && argv.includes('PID eq 9090')) {
        return { exitCode: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n', stderr: '' }
      }
      throw new Error(`unexpected POSIX binary on Windows: ${argv.join(' ')}`)
    },
  })

  const found = await discoverExternalRuns(fake, { force: true })
  expect(Object.keys(found)).toEqual([bigId])
  expect(found[bigId]).toMatchObject({
    cli: 'codex',
    model: 'gpt-6.1-terra',
    sessionId: 'win-s1',
    pid: 4141,
    pidAlive: true,
    lastTool: 'Edit',
    lastToolSummary: 'src\\win.ts',
  })
  expect(seenCommands.every(cmd => cmd === 'tasklist')).toBe(true)
})

test('Q13 non-blocking render: /jev serves cached snapshot immediately while throttled discovery runs async with in-flight guard', live, async ($, on) => {
  resetAll()
  const seen = wire(on)
  const now = 11_000_000
  await seen.clock.advance(now - 1_000_000)
  const stateDir = '/state-q13'
  const runFile = `${stateDir}/runs/opencode-async/events.jsonl`
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' })

  const ocLog = [
    JSON.stringify({ t: now - 1000, type: 'start', cli: 'opencode', sessionId: 's-async', model: 'opencode-go/muse-ember-1.1-free', cwd: CWD, paneId: 'pane-current' }),
    JSON.stringify({ t: now - 500, type: 'tool', phase: 'start', callId: 'a1', tool: 'Bash', summary: 'bun test' }),
  ].join('\n') + '\n'

  let listCalls = 0
  let releaseList: () => void = () => undefined
  const listBlocked = new Promise<void>(resolve => {
    releaseList = resolve
  })
  on('fs.list', async (_$, e) => {
    if (e.path === `${stateDir}/runs`) {
      listCalls += 1
      await listBlocked
      return { value: [{ name: 'opencode-async', kind: 'dir', size: 0, mtimeMs: now - 500, isLink: false }] } as never
    }
    throw new Error('ENOENT')
  })
  on('fs.stat', (_$, e) => {
    if (e.path === runFile) {
      return { value: { kind: 'file', size: new TextEncoder().encode(ocLog).length, mtimeMs: now - 500, isLink: false } }
    }
    throw new Error('ENOENT')
  })
  on('fs.read', (_$, e) => ({ value: e.path === runFile ? ocLog : '' }))
  seen.runHook = async () => ({ exitCode: 0, stdout: '/bin/x', stderr: '' })

  await start($)
  // Mounting /jev MUST resolve immediately even though fs.list is still blocked!
  const ui = await jevUi($)
  expect(await ui.find({ type: 'Text', text: /No active agents/ })).toBeDefined()
  expect(listCalls).toBe(1)

  // A second render on another surface while the first scan is still in flight MUST NOT start a second scan
  const ui2 = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'desktop',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev' },
  })
  expect(listCalls).toBe(1)
  await ui2.unmount()

  // Release fs.list -> async discovery publishes activity and /jev updates to show the discovered run
  releaseList()
  await settle()
  await seen.clock.advance(400)
  await settle()
  expect(await ui.find({ type: 'Text', text: 'opencode' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /opencode-go\/muse-ember-1\.1-free/ })).toBeDefined()
  await ui.unmount()
})

test('#45-1 pane scoping, zombie pruning and 12 active / 6 done discovery caps', async () => {
  resetAll()
  const now = 12_000_000
  const stateDir = '/state-scope'
  const sessionCwd = '/work/herdr-jev'
  const files = new Map<string, FakeFsFile>()
  const entries: FakeDirEntry[] = []

  const addRun = (id: string, lines: Record<string, unknown>[], mtimeMs: number) => {
    const content = lines.map(l => JSON.stringify(l)).join('\n') + '\n'
    files.set(`${stateDir}/runs/${id}/events.jsonl`, { content, mtimeMs })
    entries.push({ name: id, kind: 'dir', size: 0, mtimeMs, isLink: false })
  }

  // Unrelated /tmp daemon runs and another project must be filtered out completely
  addRun('agy-tmp-1', [{ t: now - 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: '/tmp/unrelated-daemon-1', pid: 1001 }], now - 1000)
  addRun('agy-other-proj', [{ t: now - 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: '/work/other-app', pid: 1002 }], now - 1000)
  addRun('agy-no-cwd', [{ t: now - 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon', pid: 1003 }], now - 1000)
  addRun('codex-nested-repo', [{ t: now - 1000, type: 'start', cli: 'codex', model: 'gpt-6.1-terra', cwd: `${sessionCwd}/nested-repo`, pid: 1005 }], now - 1000)
  addRun('codex-parent-dir', [{ t: now - 1000, type: 'start', cli: 'codex', model: 'gpt-6.1-terra', cwd: '/work', pid: 1006 }], now - 1000)

  // Pane-linked run in another cwd is still included via HERDR_PANE_ID
  addRun('codex-linked-pane', [{ t: now - 500, type: 'start', cli: 'codex', model: 'gpt-6.1-terra', cwd: '/elsewhere', paneId: 'pane-current', pid: 1004 }], now - 500)

  // 15 active in-workspace runs -> capped at 12 newest active
  for (let i = 0; i < 15; i += 1) {
    const ts = now - (20 - i) * 1000
    addRun(`opencode-act-${i}`, [
      { t: ts, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free', cwd: sessionCwd, paneId: 'pane-current', pid: 2000 + i },
    ], ts)
  }
  // 9 recently finished / idle in-workspace runs -> capped at 6 newest done
  for (let i = 0; i < 9; i += 1) {
    const ts = now - (30 - i) * 1000
    addRun(`agy-idle-${i}`, [
      { t: ts - 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: sessionCwd, paneId: 'pane-current', pid: 3000 + i },
      { t: ts, type: 'status', status: 'idle' },
    ], ts)
  }

  // Pre-seed a stale external zombie directly in activity map -> must be pruned on discovery
  applyTail('agy-stale-zombie', now - 100_000, parseTail(JSON.stringify({ t: now - 100_000, type: 'start', cli: 'agy', model: 'gemini-4-neon' })))
  noteActivityMeta('agy-stale-zombie', now - 100_000, { source: 'external-run', eventsFile: `${stateDir}/runs/agy-stale-zombie/events.jsonl` })

  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current', PWD: sessionCwd },
    files,
    dirs: new Map([[`${stateDir}/runs`, entries]]),
    now: () => now,
    onRun: async (argv) => {
      if (argv[0] === 'ps') return { exitCode: 0, stdout: 'S+\n', stderr: '' }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })

  const found = await discoverExternalRuns(fake, { force: true })
  expect(found['agy-tmp-1']).toBeUndefined()
  expect(found['agy-other-proj']).toBeUndefined()
  expect(found['agy-no-cwd']).toBeUndefined()
  expect(found['codex-nested-repo']).toBeUndefined()
  expect(found['codex-parent-dir']).toBeUndefined()
  expect(found['codex-linked-pane']).toBeDefined()
  expect(snapshotActivity()['agy-stale-zombie']).toBeUndefined()

  const activeIds = Object.keys(found).filter(id => found[id]!.status !== 'idle' && found[id]!.end === null)
  const doneOrIdleIds = Object.keys(found).filter(id => found[id]!.status === 'idle' || found[id]!.end !== null)
  expect(activeIds).toHaveLength(12)
  expect(doneOrIdleIds).toHaveLength(6)
})

const SCOPE_NOW = 14_000_000
const SCOPE_STATE = '/state-pane-scope'
const SCOPE_CWD = '/work/herdr-jev'

async function discoverSingleRun(
  startEvent: Record<string, unknown>,
  env: Record<string, string | undefined> = {},
): Promise<Record<string, unknown>> {
  resetAll()
  const content = `${JSON.stringify({ t: SCOPE_NOW - 1000, type: 'start', cli: 'codex', model: 'gpt-6.1-terra', pid: 4001, ...startEvent })}\n`
  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: SCOPE_STATE, HERDR_PANE_ID: 'pane-current', PWD: SCOPE_CWD, ...env },
    files: new Map([[`${SCOPE_STATE}/runs/ext-1/events.jsonl`, { content, mtimeMs: SCOPE_NOW - 1000 }]]),
    dirs: new Map([[`${SCOPE_STATE}/runs`, [{ name: 'ext-1', kind: 'dir', size: 0, mtimeMs: SCOPE_NOW - 1000, isLink: false }]]]),
    now: () => SCOPE_NOW,
    onRun: async argv => (argv[0] === 'ps' ? { exitCode: 0, stdout: 'S+\n', stderr: '' } : { exitCode: 0, stdout: '/bin/x', stderr: '' }),
  })
  return discoverExternalRuns(fake, { force: true })
}

test('pane scope: an independent run in the same cwd is not discovered', async () => {
  const found = await discoverSingleRun({ cwd: SCOPE_CWD, sessionId: 'other-session' })
  expect(Object.keys(found)).toEqual([])
})

test('pane scope: an independent run in a child cwd is not discovered', async () => {
  const found = await discoverSingleRun({ cwd: `${SCOPE_CWD}/pkg/deep`, sessionId: 'other-session' })
  expect(Object.keys(found)).toEqual([])
})

test('pane scope: an independent run in an ancestor cwd is not discovered', async () => {
  const found = await discoverSingleRun({ cwd: '/work', sessionId: 'other-session' })
  expect(Object.keys(found)).toEqual([])
})

test('pane scope: an independent run in another pane is not discovered even in the same cwd', async () => {
  const found = await discoverSingleRun({ cwd: SCOPE_CWD, sessionId: 'other-session', paneId: 'pane-other', parent: 'pane-other' })
  expect(Object.keys(found)).toEqual([])
})

test('pane scope: an unresolved session cwd and pane never admit unowned runs', async () => {
  const found = await discoverSingleRun({ cwd: SCOPE_CWD, sessionId: 'other-session' }, { PWD: undefined, HERDR_PANE_ID: undefined })
  expect(Object.keys(found)).toEqual([])
})

test('pane scope: a run owned through paneId is discovered whatever its cwd', async () => {
  const found = await discoverSingleRun({ cwd: '/elsewhere', sessionId: 'owned-session', paneId: 'pane-current' })
  expect(Object.keys(found)).toEqual(['ext-1'])
})

test('pane scope: a run owned through parent is discovered whatever its cwd', async () => {
  const found = await discoverSingleRun({ cwd: '/elsewhere', sessionId: 'owned-session', parent: 'pane-current' })
  expect(Object.keys(found)).toEqual(['ext-1'])
})

test('pane scope: an admitted run is dropped once its ownership link no longer matches the session', async () => {
  resetAll()
  const content = `${JSON.stringify({ t: SCOPE_NOW - 1000, type: 'start', cli: 'codex', model: 'gpt-6.1-terra', pid: 4001, cwd: SCOPE_CWD, paneId: 'pane-current' })}\n`
  const env: Record<string, string | undefined> = { HOME: '/home/user', HERDR_JEV_STATE_DIR: SCOPE_STATE, HERDR_PANE_ID: 'pane-current', PWD: SCOPE_CWD }
  const fake = fakeEngine({
    env,
    files: new Map([[`${SCOPE_STATE}/runs/ext-1/events.jsonl`, { content, mtimeMs: SCOPE_NOW - 1000 }]]),
    dirs: new Map([[`${SCOPE_STATE}/runs`, [{ name: 'ext-1', kind: 'dir', size: 0, mtimeMs: SCOPE_NOW - 1000, isLink: false }]]]),
    now: () => SCOPE_NOW,
    onRun: async argv => (argv[0] === 'ps' ? { exitCode: 0, stdout: 'S+\n', stderr: '' } : { exitCode: 0, stdout: '/bin/x', stderr: '' }),
  })
  expect(Object.keys(await discoverExternalRuns(fake, { force: true }))).toEqual(['ext-1'])
  env.HERDR_PANE_ID = 'pane-other'
  expect(Object.keys(await discoverExternalRuns(fake, { force: true }))).toEqual([])
  expect(snapshotActivity()['ext-1']).toBeUndefined()
})

test('pane scope: a child linked by parentRunId still enriches its delegation while an unlinked run in the same cwd stays out', live, async ($, on) => {
  resetAll()
  const seen = wire(on)
  const now = 13_000_000
  await seen.clock.advance(now - 1_000_000)
  const stateDir = '/state-pane-scope-live'
  const wrapperFile = `${stateDir}/runs/wrap-1/events.jsonl`
  const childFile = `${stateDir}/runs/opencode-owned/events.jsonl`
  const foreignFile = `${stateDir}/runs/codex-foreign/events.jsonl`
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir })

  const wrapperBody = `${JSON.stringify({ t: now - 1000, type: 'start', cli: 'opencode', model: 'opencode-go/muse-ember-1.1-free' })}\n`
  const foreignBody = `${JSON.stringify({ t: now - 500, type: 'start', cli: 'codex', sessionId: 'other-session', model: 'gpt-6.1-terra', cwd: CWD, pid: 7001 })}\n`
  const files = new Map<string, FakeFsFile>([
    [wrapperFile, { content: wrapperBody, mtimeMs: now - 1000 }],
    [foreignFile, { content: foreignBody, mtimeMs: now - 500 }],
  ])
  const dirs = new Map<string, FakeDirEntry[]>([
    [`${stateDir}/runs`, [
      { name: 'wrap-1', kind: 'dir', size: 0, mtimeMs: now - 1000, isLink: false },
      { name: 'opencode-owned', kind: 'dir', size: 0, mtimeMs: now, isLink: false },
      { name: 'codex-foreign', kind: 'dir', size: 0, mtimeMs: now - 500, isLink: false },
    ]],
  ])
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
    if (argv.includes('panes')) {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: wrapperFile, host: 'background' }), stderr: '' }
    }
    if (argv[0] === 'ps') return { exitCode: 0, stdout: 'S+\n', stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }

  await start($)
  const delOut = await $.tool.call({ tool: 'mcp__herdr-jev__harness_delegate', tool_use_id: 'd-scope', tasks: [{ task: 'Fix scoped card', prefer: 'opencode' }] } as never)
  const extRunId = (JSON.parse(String(delOut.result)) as { runs: { extRunId: string }[] }).runs[0]!.extRunId

  const childBody = [
    JSON.stringify({ t: now, type: 'start', cli: 'opencode', sessionId: 'ses-owned', parentRunId: extRunId, model: 'opencode-go/muse-ember-1.1-free', cwd: CWD }),
    JSON.stringify({ t: now + 100, type: 'tool', phase: 'done', callId: 't1', tool: 'Edit', summary: 'src/router.ts', durationMs: 80 }),
  ].join('\n') + '\n'
  files.set(childFile, { content: childBody, mtimeMs: now + 100 })

  const ui = await jevUi($)
  await settle()
  await seen.clock.advance(400)
  await settle()

  const raw = seen.state.get('herdr-jev.activity') as { shape?: string; value?: Record<string, { toolCount: number }> } | Record<string, { toolCount: number }> | undefined
  const acts = (raw && 'shape' in raw && raw.shape !== undefined ? raw.value : raw) ?? {}
  expect(acts[extRunId]?.toolCount).toBe(1)
  expect(acts['opencode-owned']).toBeUndefined()
  expect(acts['codex-foreign']).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /codex/ })).toBeUndefined()
  await ui.unmount()
})

test('#45-2 idle status and dead PID are never counted as working, and external runs never trigger Stop missing', live, async ($, on) => {
  resetAll()
  const now = 13_000_000
  const stateDir = '/state-idle-pid'
  const files = new Map<string, FakeFsFile>([
    [
      `${stateDir}/runs/agy-stopped-idle/events.jsonl`,
      {
        content: [
          JSON.stringify({ t: now - 5000, type: 'start', cli: 'agy', model: 'gemini-4-neon', effort: 'xhigh', cwd: CWD, paneId: 'pane-current', pid: 5151 }),
          JSON.stringify({ t: now - 3000, type: 'tool', phase: 'done', callId: 't1', tool: 'edit_file', summary: 'delegation.ts' }),
          JSON.stringify({ t: now - 1000, type: 'status', status: 'idle' }),
        ].join('\n') + '\n',
        mtimeMs: now - 1000,
      },
    ],
    [
      `${stateDir}/runs/agy-fresh-dead-pid/events.jsonl`,
      {
        content: [
          JSON.stringify({ t: now - 2000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: CWD, paneId: 'pane-current', pid: 6262 }),
          JSON.stringify({ t: now - 1000, type: 'status', status: 'working' }),
        ].join('\n') + '\n',
        mtimeMs: now - 1000,
      },
    ],
    [
      `${stateDir}/runs/codex-live-work/events.jsonl`,
      {
        content: [
          JSON.stringify({ t: now - 4000, type: 'start', cli: 'codex', model: 'gpt-6.1-terra', cwd: CWD, paneId: 'pane-current', pid: 7373 }),
          JSON.stringify({ t: now - 2000, type: 'tool', phase: 'start', callId: 't2', tool: 'run_command', summary: 'bun test' }),
        ].join('\n') + '\n',
        mtimeMs: now - 2000,
      },
    ],
  ])
  const dirs = new Map<string, FakeDirEntry[]>([
    [`${stateDir}/runs`, [
      { name: 'agy-stopped-idle', kind: 'dir', size: 0, mtimeMs: now - 1000, isLink: false },
      { name: 'agy-fresh-dead-pid', kind: 'dir', size: 0, mtimeMs: now - 1000, isLink: false },
      { name: 'codex-live-work', kind: 'dir', size: 0, mtimeMs: now - 2000, isLink: false },
    ]],
  ])

  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' },
    files,
    dirs,
    now: () => now,
    onRun: async (argv) => {
      if (argv[0] === 'ps' && argv.includes('5151')) return { exitCode: 0, stdout: 'S+\n', stderr: '' }
      if (argv[0] === 'ps' && argv.includes('6262')) return { exitCode: 1, stdout: '', stderr: '' }
      if (argv[0] === 'ps' && argv.includes('7373')) return { exitCode: 0, stdout: 'S+\n', stderr: '' }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })

  // Fresh dead-PID run is immediately excluded regardless of fresh mtime!
  const found = await discoverExternalRuns(fake, { force: true })
  expect(found['agy-fresh-dead-pid']).toBeUndefined()
  expect(found['agy-stopped-idle']).toBeDefined()
  expect(found['codex-live-work']).toBeDefined()

  // agentRows maps status === 'idle' and pidAlive === false to 'done' (NOT 'working')
  const rows = agentRows({
    delegations: [],
    roster: {},
    plan: null,
    asks: [],
    workers: {},
    external: {},
    usage: null,
    activity: {
      ...found,
      'agy-dead-direct': {
        ...found['codex-live-work']!,
        id: 'agy-dead-direct',
        cli: 'agy',
        pidAlive: false,
        status: 'working',
      },
    },
  })
  expect(rows.find(r => r.id === 'agy-stopped-idle')?.state).toBe('done')
  expect(rows.find(r => r.id === 'agy-dead-direct')?.state).toBe('done')
  expect(rows.find(r => r.id === 'codex-live-work')?.state).toBe('working')

  // Live /jev pane: only 1 active (codex-live-work), 1 done (agy-stopped-idle), and ZERO Stop missing even if crew.gone marks external id
  const seen = wire(on)
  await seen.clock.advance(now - 1_000_000)
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' })
  on('fs.list', (_$, e) => {
    const list = dirs.get(e.path)
    if (list === undefined) throw new Error('ENOENT')
    return { value: list } as never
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
    if (argv[0] === 'ps' && argv.includes('5151')) return { exitCode: 0, stdout: 'S+\n', stderr: '' }
    if (argv[0] === 'ps' && argv.includes('6262')) return { exitCode: 1, stdout: '', stderr: '' }
    if (argv[0] === 'ps' && argv.includes('7373')) return { exitCode: 0, stdout: 'S+\n', stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  await start($)
  const ui = await jevUi($)
  await settle()
  await seen.clock.advance(400)
  await settle()
  expect(await ui.find({ type: 'Text', text: /1 active · 1 done/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'kill-gone' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Stop missing/ })).toBeUndefined()
  await ui.unmount()
})

test('#45-3 Needs you ignores passive failed external runs and #45-4 shows model + tool action instead of Ada / working…', live, async ($, on) => {
  resetAll()
  expect(formatExternalModelLabel('opencode', 'opencode-go/muse-ember-1.1-free')).toBe('muse-ember-1.1-free')
  expect(formatExternalModelLabel('agy', 'gemini-4-neon', 'xhigh')).toBe('gemini-4-neon-xhigh')
  expect(formatExternalModelLabel('codex', 'gpt-6.1-terra')).toBe('gpt-6.1-terra')

  // Bare status: working MUST NEVER overwrite an existing tool summary with 'working…'
  const toolThenWorking = [
    JSON.stringify({ t: 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon', effort: 'xhigh', cwd: CWD }),
    JSON.stringify({ t: 1100, type: 'tool', phase: 'done', callId: 'c1', tool: 'edit_file', summary: 'delegation.ts' }),
    JSON.stringify({ t: 1200, type: 'status', status: 'working' }),
    JSON.stringify({ t: 1300, type: 'status', status: 'working', message: 'working…' }),
  ].join('\n')
  applyTail('agy-tool-keep', 2000, parseTail(toolThenWorking))
  expect(snapshotActivity()['agy-tool-keep']?.line).toBe('edit_file: delegation.ts')
  expect(snapshotActivity()['agy-tool-keep']?.lastTool).toBe('edit_file')
  expect(snapshotActivity()['agy-tool-keep']?.lastToolSummary).toBe('delegation.ts')

  // #45-3: needsRows ignores passive failed external runs, surfaces blocked runs & delegated failed runs with real detail
  const passiveFailed: Parameters<typeof agentRows>[0] = {
    delegations: [
      { id: 's-run-1', worker: 'codex', model: 'gpt-6.1-terra', effort: 'high', class: 'fix', state: 'failed', task: 'Patch auth', act: 'x-del-1' },
    ],
    roster: {},
    plan: null,
    asks: [],
    workers: {},
    external: {},
    usage: null,
    activity: {
      'x-del-1': {
        id: 'x-del-1', startedAt: 1, updatedAt: 2, endedAt: 2, steps: 0, toolCount: 0, tools: {},
        line: 'failed', snippet: 'rate limit 429', log: [], percent: null, stepDone: null, stepTotal: null,
        tokens: 0, attempt: 1, phase: 'failed', end: 'failed', cli: 'codex', model: 'gpt-6.1-terra', source: 'delegation',
      },
      'agy-passive-fail': {
        id: 'agy-passive-fail', startedAt: 1, updatedAt: 2, endedAt: 2, steps: 0, toolCount: 0, tools: {},
        line: 'failed', snippet: 'failed', log: [], percent: null, stepDone: null, stepTotal: null,
        tokens: 0, attempt: 1, phase: 'failed', end: 'failed', cli: 'agy', model: 'gemini-4-neon', source: 'external-run',
      },
      'agy-passive-blocked': {
        id: 'agy-passive-blocked', startedAt: 1, updatedAt: 2, endedAt: null, steps: 0, toolCount: 0, tools: {},
        line: 'Approve shell', snippet: '', log: [], percent: null, stepDone: null, stepTotal: null,
        tokens: 0, attempt: 1, phase: 'blocked', end: null, cli: 'agy', model: 'gemini-4-neon', status: 'blocked',
        statusReason: 'approval', statusMessage: 'Approve shell command', source: 'external-run',
      },
    },
  }
  const builtRows = agentRows(passiveFailed)
  const needs = needsRows(passiveFailed, builtRows)
  expect(needs.some(l => l.includes('agy-passive-fail') || l === 'Error: agy failed')).toBe(false)
  expect(needs.some(l => l.includes('Error: codex (gpt-6.1-terra-high) rate limit 429'))).toBe(true)
  expect(needs.some(l => l.includes('Blocked: agy (gemini-4-neon) Approve shell command'))).toBe(true)

  // #45-4: Swarm Grid with 7 external runs renders model names + tool actions, NEVER 'Ada'/'Bo'/'Cass' or 'working…'
  resetAll()
  const now = 14_000_000
  const stateDir = '/state-grid-ext'
  const files = new Map<string, FakeFsFile>()
  const entries: FakeDirEntry[] = []
  for (let i = 0; i < 7; i += 1) {
    const id = `agy-w-${i}`
    const content = [
      JSON.stringify({ t: now - 5000, type: 'start', cli: 'agy', model: 'gemini-4-neon', effort: 'xhigh', cwd: CWD, paneId: 'pane-current', pid: 8100 + i }),
      JSON.stringify({ t: now - 2000, type: 'tool', phase: 'start', callId: `c${i}`, tool: 'edit_file', summary: `mod-${i}.ts` }),
      JSON.stringify({ t: now - 1000, type: 'status', status: 'working' }),
    ].join('\n') + '\n'
    files.set(`${stateDir}/runs/${id}/events.jsonl`, { content, mtimeMs: now - 1000 })
    entries.push({ name: id, kind: 'dir', size: 0, mtimeMs: now - 1000, isLink: false })
  }
  const seen = wire(on)
  await seen.clock.advance(now - 1_000_000)
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' })
  on('fs.list', (_$, e) => {
    if (e.path === `${stateDir}/runs`) return { value: entries } as never
    throw new Error('ENOENT')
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
    if (argv[0] === 'ps') return { exitCode: 0, stdout: 'S+\n', stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  await start($)
  const ui = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev', bodyColumns: 60 },
  })
  await settle()
  await seen.clock.advance(400)
  await settle()
  expect(await ui.find({ type: 'Box', key: 'swarm-grid' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /agy · gemini-4-neon-xhigh/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /edit_file mod-0\.ts/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\b(?:Ada|Bo|Cass|Dev|Ede|Fen)\b/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /working…/ })).toBeUndefined()
  await ui.unmount()
})

test('#53-1 status: error with live PID and no exit is inactive, caps at 6 done, expires at 30m, and skips ensureTail', async () => {
  resetAll()
  let now = 20_000_000
  const stateDir = '/state-error-inactive'
  const files = new Map<string, FakeFsFile>()
  const entries: FakeDirEntry[] = []

  const addRun = (id: string, lines: Record<string, unknown>[], mtimeMs: number) => {
    const content = lines.map(l => JSON.stringify(l)).join('\n') + '\n'
    files.set(`${stateDir}/runs/${id}/events.jsonl`, { content, mtimeMs })
    entries.push({ name: id, kind: 'dir', size: 0, mtimeMs, isLink: false })
  }

  // 8 fresh agy runs stopped with status: 'error' (NO exit event, live host PID) -> must bucket in done & cap at 6
  for (let i = 0; i < 8; i += 1) {
    const ts = now - (10 - i) * 1000
    addRun(`agy-err-${i}`, [
      { t: ts - 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: CWD, paneId: 'pane-current', pid: 9100 + i },
      { t: ts, type: 'status', status: 'error', message: 'provider timeout' },
    ], ts)
  }
  // 1 older (45m ago) status: 'error' run with STILL-LIVE host PID -> must expire at EXT_RECENT_DONE_MS (30m)
  const oldTs = now - 45 * 60_000
  addRun('agy-err-old-live-pid', [
    { t: oldTs - 1000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: CWD, paneId: 'pane-current', pid: 9299 },
    { t: oldTs, type: 'status', status: 'error', message: 'stale error' },
  ], oldTs)
  // 1 fresh crashed working run with dead PID -> still dropped immediately
  addRun('agy-crashed-dead-pid', [
    { t: now - 2000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: CWD, paneId: 'pane-current', pid: 9399 },
    { t: now - 1000, type: 'status', status: 'working' },
  ], now - 1000)

  let everyCalls = 0
  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' },
    files,
    dirs: new Map([[`${stateDir}/runs`, entries]]),
    now: () => now,
    onEvery: () => {
      everyCalls += 1
      return { cancel: () => undefined }
    },
    onRun: async (argv) => {
      if (argv[0] === 'ps' && argv.includes('9399')) return { exitCode: 1, stdout: '', stderr: '' }
      if (argv[0] === 'ps') return { exitCode: 0, stdout: 'S+\n', stderr: '' }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })

  const found = await discoverExternalRuns(fake, { force: true })
  expect(found['agy-crashed-dead-pid']).toBeUndefined()
  expect(found['agy-err-old-live-pid']).toBeUndefined()
  expect(Object.keys(found)).toHaveLength(6)
  expect(found['agy-err-7']).toBeDefined()
  expect(found['agy-err-2']).toBeDefined()
  expect(found['agy-err-0']).toBeUndefined()
  expect(found['agy-err-1']).toBeUndefined()
  // No active runs -> ensureTail MUST NOT be started
  expect(everyCalls).toBe(0)
  // isExternalActivityActive MUST treat status: 'error' as inactive even with pidAlive: true
  expect(isExternalActivityActive(found['agy-err-7'], now)).toBe(false)
  expect(isExternalActivityActive({ ...found['agy-err-7']!, status: 'working' }, now)).toBe(true)

  // Existing errored runs with still-live host PIDs also expire once 30m passes
  now += 31 * 60_000
  const afterExpiry = await discoverExternalRuns(fake, { force: true })
  expect(Object.keys(afterExpiry)).toHaveLength(0)
  expect(everyCalls).toBe(0)
})

test('#53-2 dead-PID errored run maps to state: failed in agentRows instead of done', () => {
  resetAll()
  const base = {
    startedAt: 1000, updatedAt: 2000, endedAt: null, steps: 0, toolCount: 1, tools: { edit_file: 1 },
    line: 'provider timeout', snippet: 'provider timeout', log: [], percent: null, stepDone: null, stepTotal: null,
    tokens: 0, attempt: 1, phase: 'error', end: null as null, cli: 'agy', model: 'gemini-4-neon', source: 'external-run' as const,
  }
  const rows = agentRows({
    delegations: [],
    roster: {},
    plan: null,
    asks: [],
    workers: {},
    external: {},
    usage: null,
    activity: {
      'agy-err-dead': { ...base, id: 'agy-err-dead', status: 'error', pidAlive: false },
      'agy-err-live': { ...base, id: 'agy-err-live', status: 'error', pidAlive: true },
      'agy-idle-dead': { ...base, id: 'agy-idle-dead', status: 'idle', phase: 'idle', pidAlive: false },
    },
  })
  expect(rows.find(r => r.id === 'agy-err-dead')?.state).toBe('failed')
  expect(rows.find(r => r.id === 'agy-err-live')?.state).toBe('failed')
  expect(rows.find(r => r.id === 'agy-idle-dead')?.state).toBe('done')
})

test('#53-3 ensureTail cancels cleanly when agy goes idle or error (no exit) and resumes on next turn', async () => {
  resetAll()
  let now = 21_000_000
  const stateDir = '/state-tail-cancel'
  const runId = 'agy-turn-1'
  const runFile = `${stateDir}/runs/${runId}/events.jsonl`
  const files = new Map<string, FakeFsFile>([
    [
      runFile,
      {
        content: [
          JSON.stringify({ t: now - 2000, type: 'start', cli: 'agy', model: 'gemini-4-neon', cwd: CWD, paneId: 'pane-current', pid: 9501 }),
          JSON.stringify({ t: now - 1000, type: 'tool', phase: 'start', callId: 't1', tool: 'read_file', summary: 'delegation.ts' }),
        ].join('\n') + '\n',
        mtimeMs: now - 1000,
      },
    ],
  ])
  const dirs = new Map<string, FakeDirEntry[]>([
    [`${stateDir}/runs`, [{ name: runId, kind: 'dir', size: 0, mtimeMs: now - 1000, isLink: false }]],
  ])

  const timers: Array<{ cb: () => void; cancelled: boolean }> = []
  let statCalls = 0
  const fake = fakeEngine({
    env: { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' },
    files,
    dirs,
    now: () => now,
    onStat: () => {
      statCalls += 1
    },
    onEvery: (_ms, cb) => {
      const entry = { cb, cancelled: false }
      timers.push(entry)
      return {
        cancel: () => {
          entry.cancelled = true
        },
      }
    },
    onRun: async (argv) => {
      if (argv[0] === 'ps') return { exitCode: 0, stdout: 'S+\n', stderr: '' }
      return { exitCode: 0, stdout: '/bin/x', stderr: '' }
    },
  })

  await discoverExternalRuns(fake, { force: true })
  // Both activity ticker and delegation ensureTail start while agy is working
  expect(timers.length).toBeGreaterThanOrEqual(2)
  expect(timers.every(t => !t.cancelled)).toBe(true)

  // Turn 1 ends with Stop -> status: 'idle' (NO exit event)
  now += 1000
  const cur1 = files.get(runFile)!
  files.set(runFile, {
    content: cur1.content + JSON.stringify({ t: now, type: 'status', status: 'idle' }) + '\n',
    mtimeMs: now,
  })
  const turn1Timers = [...timers]
  for (const t of turn1Timers) t.cb()
  await settle()
  expect(snapshotActivity()[runId]?.status).toBe('idle')
  expect(turn1Timers.every(t => t.cancelled)).toBe(true)

  // Firing stale callbacks after cancel triggers zero extra stat() calls
  const statsAfterIdleCancel = statCalls
  for (const t of turn1Timers) t.cb()
  await settle()
  expect(statCalls).toBe(statsAfterIdleCancel)

  // Turn 2 starts -> discoverExternalRuns resumes ensureTail & activity ticker
  now += 5000
  const cur2 = files.get(runFile)!
  files.set(runFile, {
    content: cur2.content + JSON.stringify({ t: now, type: 'status', status: 'working' }) + '\n',
    mtimeMs: now,
  })
  const countBeforeTurn2 = timers.length
  await discoverExternalRuns(fake, { force: true })
  const turn2Timers = timers.slice(countBeforeTurn2)
  expect(turn2Timers.length).toBeGreaterThanOrEqual(2)
  expect(turn2Timers.every(t => !t.cancelled)).toBe(true)

  // Turn 2 ends with Stop -> status: 'error' (NO exit event) -> all timers cancel cleanly again
  now += 1000
  const cur3 = files.get(runFile)!
  files.set(runFile, {
    content: cur3.content + JSON.stringify({ t: now, type: 'status', status: 'error', message: 'quota hit' }) + '\n',
    mtimeMs: now,
  })
  for (const t of turn2Timers) t.cb()
  await settle()
  expect(snapshotActivity()[runId]?.status).toBe('error')
  expect(turn2Timers.every(t => t.cancelled)).toBe(true)
})

test('#53-bonus classic/pixelCrew active row renders externalActionSummary for external runs', { options: { delegation: true, pixelCrew: true } }, async ($, on) => {
  resetAll()
  const now = 22_000_000
  const stateDir = '/state-pixel-ext'
  const runFile = `${stateDir}/runs/agy-pixel-1/events.jsonl`
  const log = [
    JSON.stringify({ t: now - 4000, type: 'start', cli: 'agy', model: 'gemini-4-neon', effort: 'xhigh', cwd: CWD, paneId: 'pane-current', pid: 9601 }),
    JSON.stringify({ t: now - 2000, type: 'tool', phase: 'start', callId: 'p1', tool: 'edit_file', summary: 'mod-pane.tsx' }),
    JSON.stringify({ t: now - 1000, type: 'status', status: 'working' }),
  ].join('\n') + '\n'

  const seen = wire(on)
  await seen.clock.advance(now - 1_000_000)
  mock.env(on, { HOME: '/home/user', HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: 'pane-current' })
  on('fs.list', (_$, e) => {
    if (e.path === `${stateDir}/runs`) {
      return { value: [{ name: 'agy-pixel-1', kind: 'dir', size: 0, mtimeMs: now - 1000, isLink: false }] } as never
    }
    throw new Error('ENOENT')
  })
  on('fs.stat', (_$, e) => {
    if (e.path === runFile) {
      return { value: { kind: 'file', size: new TextEncoder().encode(log).length, mtimeMs: now - 1000, isLink: false } }
    }
    throw new Error('ENOENT')
  })
  on('fs.read', (_$, e) => ({ value: e.path === runFile ? log : '' }))
  seen.runHook = async (argv) => {
    if (argv[0] === 'ps') return { exitCode: 0, stdout: 'S+\n', stderr: '' }
    return { exitCode: 0, stdout: '/bin/x', stderr: '' }
  }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: { ...PANE_PROPS, title: 'Jev' },
  })
  await settle()
  await seen.clock.advance(400)
  await settle()
  expect(await ui.find({ type: 'Text', text: /edit_file mod-pane\.tsx/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /working…/ })).toBeUndefined()
  await ui.unmount()
})
