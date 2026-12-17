import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { resetActivity, snapshotActivity } from '../hooks/activity'
import { discoverExternalRuns, resetDelegation } from '../hooks/delegation'
import { resetModPane } from '../hooks/mod-pane'
import { resetCrew } from '../hooks/pane-crew'
import { REPLAYED_EVENTS } from './fixtures/pane-events'

type FsEntry = { name: string; kind: 'dir' | 'file'; size: number; mtimeMs: number; isLink: boolean }

const NOW = 20_000_000
const STATE = '/state-pipeline-stages'
const PANE = 'pane-current'

function replayEngine(env: Record<string, string | undefined>, replayed: Record<string, Record<string, unknown>[]> = REPLAYED_EVENTS): EngineInterface {
  const timer = { cancel: () => undefined }
  const files = new Map<string, string>()
  const entries: FsEntry[] = []
  for (const [id, events] of Object.entries(replayed)) {
    const content = events.map((event, index) => JSON.stringify({ t: NOW - 5_000 + index * 10, ...event })).join('\n') + '\n'
    files.set(`${STATE}/runs/${id}/events.jsonl`, content)
    entries.push({ name: id, kind: 'dir', size: 0, mtimeMs: NOW - 4_000, isLink: false })
  }
  return {
    env: { get: async (key: string) => env[key] },
    fs: {
      list: async (path: string) => {
        if (path !== `${STATE}/runs`) throw new Error('ENOENT')
        return entries
      },
      stat: async (path: string) => {
        const content = files.get(path)
        if (content === undefined) throw new Error('ENOENT')
        return { kind: 'file', size: new TextEncoder().encode(content).length, mtimeMs: NOW - 4_000, isLink: false }
      },
      read: async (path: string) => {
        const content = files.get(path)
        if (content === undefined) throw new Error('ENOENT')
        return content
      },
    },
    process: { run: async () => ({ exitCode: 1, stdout: '', stderr: '' }) },
    clock: { now: async () => NOW, after: () => timer, every: () => timer },
    ui: { invalidate: () => undefined, log: () => undefined, toast: () => undefined },
    state: { get: async () => ({ value: {}, version: 0 }), set: async () => ({ isSet: true, version: 1 }) },
  } as unknown as EngineInterface
}

function reset(): void {
  resetDelegation()
  resetModPane()
  resetActivity()
  resetCrew()
}

const ENV = { HOME: '/home/user', HERDR_JEV_STATE_DIR: STATE, HERDR_PANE_ID: PANE, PWD: '/elsewhere' }

test('discovery: panes start workers and pipeline stages are read from the same runs directory with cli, model and effort', async () => {
  reset()
  const found = await discoverExternalRuns(replayEngine(ENV), { force: true })
  expect(Object.keys(found).sort()).toEqual(Object.keys(REPLAYED_EVENTS).sort())

  expect(found['parity-agy']).toMatchObject({ cli: 'agy', model: 'gemini-flash', effort: 'low', end: 'done' })
  expect(found['parity-codex']).toMatchObject({ cli: 'codex', model: 'gpt-5-5', effort: 'low', end: 'done' })
  expect(found['parity-kimi']).toMatchObject({ cli: 'kimi', model: 'kimi-code/kimi-for-coding', effort: 'high', end: 'done' })

  expect(found['run-0001-working-implementer']).toMatchObject({ cli: 'codex', model: 'gpt-5-5', effort: 'high', status: 'working', parent: 'pane-current' })
  expect(found['run-0001-working-implementer']!.end ?? null).toBeNull()
  expect(found['run-0001-failing-implementer']).toMatchObject({ cli: 'codex', model: 'gpt-5-5', effort: 'high', end: 'failed' })
  expect(snapshotActivity()['run-0001-working-implementer']).toMatchObject({ cli: 'codex', effort: 'high' })
})

test('discovery: a pipeline stage keeps the session scope of a panes start worker', async () => {
  reset()
  const found = await discoverExternalRuns(replayEngine({ ...ENV, HERDR_PANE_ID: 'pane-other' }), { force: true })
  expect(Object.keys(found)).toEqual([])
})

const REVIEWED_RUN = 'run-0002-reviewed'
const stageEvents = (role: string, extra: Record<string, unknown>[]): Record<string, unknown>[] => {
  const common = { role, stage: role, runId: REVIEWED_RUN }
  return extra.map(event => ({ ...event, ...common }))
}

function withReviewer(events: Record<string, unknown>[]): Record<string, Record<string, unknown>[]> {
  return {
    [`${REVIEWED_RUN}-implementer`]: stageEvents('implementer', [
      { type: 'start', cli: 'codex', model: 'gpt-5-5', cwd: '/work/demo', parent: PANE, effort: 'xhigh' },
      { type: 'status', status: 'idle', reason: 'reported', effort: 'xhigh' },
      { type: 'exit', code: 0, outcome: 'done', effort: 'xhigh' },
    ]),
    [`${REVIEWED_RUN}-reviewer`]: stageEvents('reviewer', events),
  }
}

test('discovery: a reviewer process whose start event carries the advisor pane (as the pipeline now writes it) is listed with cli, model, effort and state while it works and after it ends', async () => {
  reset()
  const working = withReviewer([
    { type: 'start', cli: 'claude', model: 'claude-opus-5-5', cwd: '/work/demo', parent: PANE, effort: 'high' },
    { type: 'status', status: 'working', effort: 'high' },
  ])
  const first = await discoverExternalRuns(replayEngine(ENV, working), { force: true })
  expect(first[`${REVIEWED_RUN}-reviewer`]).toMatchObject({ cli: 'claude', model: 'claude-opus-5-5', effort: 'high', status: 'working', parent: PANE })
  expect(first[`${REVIEWED_RUN}-reviewer`]!.end ?? null).toBeNull()
  expect(first[`${REVIEWED_RUN}-implementer`]).toMatchObject({ cli: 'codex', effort: 'xhigh', end: 'done' })

  reset()
  const finished = withReviewer([
    { type: 'start', cli: 'claude', model: 'claude-opus-5-5', cwd: '/work/demo', parent: PANE, effort: 'high' },
    { type: 'status', status: 'working', effort: 'high' },
    { type: 'status', status: 'idle', reason: 'reported', effort: 'high' },
    { type: 'exit', code: 0, outcome: 'done', effort: 'high' },
  ])
  const second = await discoverExternalRuns(replayEngine(ENV, finished), { force: true })
  expect(second[`${REVIEWED_RUN}-reviewer`]).toMatchObject({ cli: 'claude', model: 'claude-opus-5-5', effort: 'high', end: 'done' })
})

test('discovery: a reviewer process whose start event has no parent is outside the session scope (why the pipeline copies the parent from the implementer)', async () => {
  reset()
  const orphan = withReviewer([
    { type: 'start', cli: 'claude', model: 'claude-opus-5-5', cwd: '/work/demo', effort: 'high' },
    { type: 'status', status: 'working', effort: 'high' },
  ])
  const found = await discoverExternalRuns(replayEngine(ENV, orphan), { force: true })
  expect(Object.keys(found)).toEqual([`${REVIEWED_RUN}-implementer`])
})
