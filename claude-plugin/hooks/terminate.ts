import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions } from 'claude-code'
import type { HarnessExternalRow, HarnessPlan, HarnessWorkerRow } from '../types'
import { noteEnd, publishActivity, snapshotActivity } from './activity'
import { terminateDelegation } from './delegation'
import { cleanupAgent } from './external'
import type { AgentState, External, Ports } from './external'
import { stopExternal } from './visual'
import { notifyToast } from './toast'

const CODEX_STORE_PREFIX = 'codex-agent:'

const planAtom = atom({ plugin: 'herdr-jev', key: 'plan' } as const, null as HarnessPlan | null)
const workersAtom = atom({ plugin: 'herdr-jev', key: 'workers' } as const, {} as Record<string, HarnessWorkerRow>)
const externalAtom = atom({ plugin: 'herdr-jev', key: 'external' } as const, {} as Record<string, HarnessExternalRow>)

let activeExternal: External | null = null
let activeSpawnReceipts: Map<string, unknown> | null = null

/** Stores session-scoped external Codex handles without closing over `$`. */
export function bindTerminateContext(ext: External, receipts?: Map<string, unknown>): void {
  activeExternal = ext
  activeSpawnReceipts = receipts ?? null
}

async function codexPrefix($: EngineInterface, sessionId?: string): Promise<string> {
  return `${CODEX_STORE_PREFIX}${sessionId !== undefined && sessionId.length > 0 ? sessionId : await $.session.id()}:`
}

/** Builds external Codex ports from an EngineInterface invocation. */
export function buildExternalPorts($: EngineInterface, sessionId?: string): Ports {
  return {
    run: (argv, init) => $.process.run(argv, init),
    now: () => $.clock.now(),
    sleep: (ms, signal) => $.clock.sleep(ms, { signal }),
    cwd: () => $.session.cwd(),
    env: async () => ({
      stateDir: await $.env.get('HERDR_JEV_STATE_DIR'),
      pluginId: await $.env.get('HERDR_PLUGIN_ID'),
      pluginStateDir: await $.env.get('HERDR_PLUGIN_STATE_DIR'),
      home: await $.env.get('HOME'),
      testGuard: await $.env.get('HERDR_JEV_TEST_GUARD'),
      aiHarnessTestGuard: await $.env.get('AI_HARNESS_TEST_GUARD'),
      generatedDir: await $.env.get('AI_HARNESS_GENERATED_DIR'),
    }),
    readText: async path => {
      const raw = await $.fs.read(path)
      if (typeof raw !== 'string') throw new Error('not a text file')
      return raw
    },
    exists: path => $.fs.exists(path),
    userTexts: async agentId => {
      const rows = await $.session.messages({ agentId })
      return Array.isArray(rows) ? rows.filter(row => row.role === 'user').map(row => row.text) : null
    },
    agentType: async agentId => (await $.agent.list()).find(one => one.id === agentId)?.type,
    loadState: async agentId => ((await $.store.get(`${await codexPrefix($, sessionId)}${agentId}`)) as AgentState | undefined) ?? null,
    saveState: async (agentId, state) => {
      if (state === null) await $.store.delete(`${await codexPrefix($, sessionId)}${agentId}`)
      else await $.store.set(`${await codexPrefix($, sessionId)}${agentId}`, state)
    },
    sessionAgents: async () => {
      const prefix = await codexPrefix($, sessionId)
      return (await $.store.keys()).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))
    },
    notify: text => {
      notifyToast($, {
        source: 'external',
        text,
        severity: 'warn',
        ttlMs: 15000,
      })
    },
  }
}

/** Stops a subagent or external runner across delegation, Codex, TaskStop, activity, and atoms. */
export async function terminateAgent(
  $: EngineInterface,
  options: PluginOptions,
  id: string,
  reason: string,
  extraId?: string,
): Promise<void> {
  const ids = new Set<string>([id])
  if (extraId !== undefined && extraId !== '') ids.add(extraId)
  const now = await $.clock.now().catch(() => Date.now())

  for (const cid of [...ids]) {
    const related = await terminateDelegation($, options, cid).catch(() => [])
    for (const rid of related) ids.add(rid)
  }

  const [workersMap, externalMap] = await Promise.all([
    read($, workersAtom).catch(() => ({} as Record<string, HarnessWorkerRow>)),
    read($, externalAtom).catch(() => ({} as Record<string, HarnessExternalRow>)),
  ])
  for (const [k, row] of Object.entries(workersMap)) {
    if (ids.has(k) || ids.has(row.agentId)) {
      ids.add(k)
      ids.add(row.agentId)
    }
  }
  for (const [k, row] of Object.entries(externalMap)) {
    if (ids.has(k) || (row.agentId !== undefined && ids.has(row.agentId))) {
      ids.add(k)
      if (row.agentId !== undefined) ids.add(row.agentId)
    }
  }

  for (const cid of ids) {
    if (activeExternal !== null) {
      await cleanupAgent(buildExternalPorts($), activeExternal, cid, 4).catch(() => undefined)
    }
    activeSpawnReceipts?.delete(cid)
  }

  const stopIds = [...ids].filter(cid => !/-run-\d+$/.test(cid))
  for (const stopId of stopIds.length > 0 ? stopIds : [...ids]) {
    await $.tool.call({ tool: 'TaskStop', task_id: stopId } as never).catch(() => undefined)
  }

  const snap = snapshotActivity()
  let closedAct = false
  for (const cid of ids) {
    const act = snap[cid]
    if (act !== undefined && act.end === null) {
      noteEnd(cid, now, false, reason)
      closedAct = true
    }
  }
  if (closedAct) await publishActivity($)

  await update($, externalAtom, rows => {
    let touched = false
    const next: Record<string, HarnessExternalRow> = { ...rows }
    for (const [k, row] of Object.entries(rows)) {
      if (row.status === 'running' && (ids.has(k) || (row.agentId !== undefined && ids.has(row.agentId)))) {
        next[k] = stopExternal(row, now)
        touched = true
      }
    }
    return touched ? next : rows
  }).catch(() => undefined)

  await update($, workersAtom, workers => {
    let touched = false
    const next: Record<string, HarnessWorkerRow> = { ...workers }
    for (const [k, row] of Object.entries(workers)) {
      if (ids.has(k) || ids.has(row.agentId)) {
        delete next[k]
        touched = true
      }
    }
    return touched ? next : workers
  }).catch(() => undefined)

  await update($, planAtom, plan => {
    if (plan === null) return null
    let touched = false
    const tasks = plan.tasks.map(task => {
      let nextTask = task
      if (nextTask.consult?.state === 'running' && nextTask.consult.agentId !== undefined && ids.has(nextTask.consult.agentId)) {
        nextTask = { ...nextTask, consult: { ...nextTask.consult, state: 'failed' as const, note: reason } }
        touched = true
      }
      if (nextTask.state === 'running' && nextTask.agentId !== undefined && ids.has(nextTask.agentId)) {
        nextTask = { ...nextTask, state: 'failed' as const, endedAt: now, note: reason }
        touched = true
      }
      if (nextTask.state === 'review' && nextTask.reviewAgentId !== undefined && ids.has(nextTask.reviewAgentId)) {
        nextTask = { ...nextTask, state: 'failed' as const, endedAt: now, note: reason, reviewStarting: undefined }
        touched = true
      }
      return nextTask
    })
    return touched ? { ...plan, tasks } : plan
  }).catch(() => undefined)
}
