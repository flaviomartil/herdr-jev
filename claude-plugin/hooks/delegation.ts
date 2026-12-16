import { atom, read } from 'claude-code'
import type { EngineInterface, On, PluginOptions, Timer } from 'claude-code'
import type { HarnessUsage } from '../types'
import {
  activityOf,
  applyTail,
  cursorOf,
  dropActivity,
  isEnded,
  noteActivityMeta,
  parseTail,
  publishActivity,
  setCursor,
  snapshotActivity,
} from './activity'
import type { RichActivity, TailEvent } from './activity'
import { isWaiting } from './wait'
import type { WaitView } from './wait'
import { maybeAutoOpen } from './activity-hooks'
import {
  DEFAULT_MODELS,
  REGISTERED_PAIRS,
  agentTypeFor,
  chainFor,
  classify,
  enforceSpawn,
  isRegisteredType,
  judge,
  mergeModels,
  parseChainOverrides,
  parseModelOverrides,
  withPasso0,
} from './judge-core'
import { publishDelegations } from './jev-state'
import type { ChainOverrides, ChainStep, ClaudeTier, Decision, Effort, Hints, JudgeClass, Models, Worker } from './judge-core'
import { guardHaikuBrief } from './judge-core'
import { summarizeEvents } from './panes-core'
import { formatAgentFinishReceipt, formatAgentStartReceipt, redactSecrets } from './receipts'
import { notifyToast } from './toast'
import {
  applyOverridesToLocalPatch,
  claudeTierFromModel,
  clientForWorker,
  invalidateRoutingCache,
  lookupPin,
  readModelsLocalPatch,
  readRoutingConfig,
  workerForClient,
} from './routing-config'
import type { RoutingConfig, RoutingPin } from './routing-config'

const TOOL_WAIT = /^mcp__herdr-jev__harness_wait$/
const HARD_CAP = 32
const DEFAULT_SWARM_CONCURRENCY = 20
const FAN_OUT_QUOTA_THRESHOLD = 4
const QUOTA_LIMIT_PERCENT = 95
const usageAtom = atom({ plugin: 'herdr-jev', key: 'usage' } as const, null as HarnessUsage | null)
const waitAtom = atom({ plugin: 'herdr-jev', key: 'wait' } as const, null as WaitView | null)
const MAX_CHAIN_ATTEMPTS = 6
const MAX_RUNS = 200
const MAX_QUEUE = 100
const WAIT_DEFAULT_MS = 120_000
const EXT_POLL_MS = 1000
const MIN_PUMP_MS = 5000
const MAX_PUMP_MS = 20_000
const WAIT_MARGIN_MS = 2500
const MODELS_FILE = '.config/jev/models.local.yml'
const CLASSES: readonly string[] = ['explore', 'search', 'summary', 'mechanical', 'feature', 'fix', 'review', 'architecture']
const WORKERS: readonly string[] = ['claude-subagent', 'codex', 'agy', 'kimi', 'opencode']
const VALID_EFFORTS: readonly string[] = ['low', 'standard', 'medium', 'high', 'xhigh', 'max', 'none']
const PROJECT_ORG_RE = /\/projects\/([a-z0-9][a-z0-9_-]*)(?:\/|$)/i

export function companyFromCwd(cwd?: string): string {
  if (typeof cwd !== 'string' || cwd.trim() === '') return 'unknown'
  const normalized = cwd.trim().replaceAll('\\', '/').replace(/\/+/g, '/')
  const direct = PROJECT_ORG_RE.exec(normalized)
  if (direct?.[1]) return direct[1].toLowerCase()
  return 'unknown'
}

export function extractVerdict(text?: string): 'APPROVE' | 'CHANGES_REQUIRED' | 'NEEDS_YOU' | 'NONE' {
  if (typeof text !== 'string' || text === '') return 'NONE'
  const tail = text.slice(-600)
  const regex = /REVIEW_GATE_VERDICT:\s*(APPROVE|CHANGES_REQUIRED|NEEDS_YOU)\b/g
  let found: 'APPROVE' | 'CHANGES_REQUIRED' | 'NEEDS_YOU' | 'NONE' = 'NONE'
  let match: RegExpExecArray | null
  while ((match = regex.exec(tail)) !== null) {
    found = match[1] as 'APPROVE' | 'CHANGES_REQUIRED' | 'NEEDS_YOU'
  }
  return found
}

const stripTrailingBracketTag = (text: string): string => {
  if (!text.endsWith(']')) return text
  const open = text.lastIndexOf('[')
  if (open < 0 || open >= text.length - 2) return text
  if (text.indexOf(']', open + 1) !== text.length - 1) return text
  return text.slice(0, open)
}

export function sanitizeModel(raw: string): string {
  const cleaned = stripTrailingBracketTag(raw.trim()).replace(/[^A-Za-z0-9._:/-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 160)
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(cleaned) ? cleaned : 'unknown'
}

type RunState = 'queued' | 'running' | 'done' | 'failed' | 'skipped'
type Ext = { id: string; file: string | null; name: string; host?: string; paneId?: string | null }
type Run = {
  id: string
  task: string
  cwd?: string
  tab?: string
  decision: Decision
  rest: ChainStep[]
  used: number
  state: RunState
  startedAt: number
  telemetryRecorded?: boolean
  agentId?: string
  watch?: string
  ext?: Ext
  result?: string
  stub?: boolean
  note?: string
  done: Promise<void>
  finish: () => void
}
type TaskInput = { task: string; class?: string; size?: string; prefer?: string; cwd?: string; tab?: string }

const runs = new Map<string, Run>()
const byAgent = new Map<string, string>()
const ownPrompts = new Map<string, number>()
const queue: string[] = []
let counter = 0
const newSalt = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
let salt = newSalt()
let dirty = false
let flushing: Promise<void> | null = null
let modelsLoaded: Promise<Models> | null = null
let chainsLoaded: Promise<ChainOverrides> | null = null
let availableLoaded: Promise<Partial<Record<Worker, boolean>>> | null = null
let activeBatchLimit: number | undefined

export const delegationEnabled = (options: PluginOptions): boolean => options.delegation === true
export const panesEnabled = (options: PluginOptions): boolean => options.panes === true
const herdrJevBin = (options: PluginOptions): string =>
  typeof options.herdrJevBin === 'string' && options.herdrJevBin.trim() !== '' ? options.herdrJevBin.trim() : 'herdr-jev'

export function invalidateModelCache(): void {
  modelsLoaded = null
  chainsLoaded = null
  invalidateRoutingCache()
}

export function resetDelegation(): void {
  tailTimer?.cancel()
  tailTimer = null
  runs.clear()
  byAgent.clear()
  ownPrompts.clear()
  queue.length = 0
  counter = 0
  salt = newSalt()
  dirty = false
  flushing = null
  modelsLoaded = null
  chainsLoaded = null
  availableLoaded = null
  activeBatchLimit = undefined
  headRead.clear()
  deadRunPids.clear()
  discoveredIds.clear()
  discoveredFiles.clear()
  discoveredMeta.clear()
  linkedChildRuns.clear()
  discoverEpoch += 1
  lastDiscoverAt = Number.NEGATIVE_INFINITY
  discoverInflight = null
  tailOptions = undefined
  invalidateRoutingCache()
}

function maxWorkers(options: PluginOptions): number {
  const raw = options.maxWorkers
  return typeof raw === 'number' && raw > 0 ? Math.min(Math.floor(raw), HARD_CAP) : 3
}

export function swarmConcurrency(options: PluginOptions, requested?: unknown): number {
  const raw = options.swarmConcurrency
  const base =
    typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? Math.min(Math.floor(raw), HARD_CAP)
      : DEFAULT_SWARM_CONCURRENCY
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.min(Math.floor(requested), base)
  }
  return base
}

function loadModels($: EngineInterface): Promise<Models> {
  modelsLoaded ??= (async () => {
    let merged = DEFAULT_MODELS
    try {
      const home = await resolveHomeDir($)
      if (home !== undefined) {
        const legacy = await $.fs.read(joinPath(home, MODELS_FILE)).catch(() => '')
        if (typeof legacy === 'string' && legacy !== '') {
          merged = mergeModels(merged, parseModelOverrides(legacy))
        }
      }
    } catch {
      // Keep defaults on unreadable legacy YAML.
    }
    try {
      const [localPatch, routing] = await Promise.all([readModelsLocalPatch($), readRoutingConfig($)])
      const combined = applyOverridesToLocalPatch(routing, localPatch)
      merged = mergeModels(merged, combined)
    } catch {
      // Keep merged models on unreadable JSON configs.
    }
    return merged
  })()
  return modelsLoaded
}

function loadChains($: EngineInterface): Promise<ChainOverrides> {
  chainsLoaded ??= (async () => {
    try {
      const home = await resolveHomeDir($)
      return home === undefined ? {} : parseChainOverrides(await $.fs.read(joinPath(home, MODELS_FILE)))
    } catch {
      return {}
    }
  })()
  return chainsLoaded
}

const healthKey = (step: ChainStep): string => `${step.worker === 'claude-subagent' ? 'claude' : step.worker}/${step.worker === 'claude-subagent' ? step.tier : step.model}`

async function isLocked($: EngineInterface, options: PluginOptions, step: ChainStep): Promise<boolean> {
  try {
    const out = await $.process.run([herdrJevBin(options), 'health', 'check', '--key', healthKey(step)], { timeoutMs: 10_000 })
    return (JSON.parse(out.stdout.trim().split('\n').pop() ?? '') as { locked?: boolean }).locked === true
  } catch {
    return false
  }
}

async function usableChain($: EngineInterface, options: PluginOptions, steps: ChainStep[]): Promise<ChainStep[]> {
  const open: ChainStep[] = []
  for (const step of steps) if (!(await isLocked($, options, step))) open.push(step)
  return open.length > 0 ? open : steps
}

function applyStep(decision: Decision, step: ChainStep): Decision {
  const { agentType: _drop, ...rest } = decision
  return { ...rest, worker: step.worker, model: step.model, effort: step.effort, tier: step.tier, reason: `${decision.reason}, chain ${step.worker}/${step.tier}`, ...(step.agentType === undefined ? {} : { agentType: step.agentType }) }
}

const chainArg = (steps: ChainStep[]): ChainStep[] => {
  const lead: ChainStep[] = []
  for (const step of steps) {
    if (step.worker === 'claude-subagent') break
    lead.push(step)
  }
  return lead
}

async function advanceRun($: EngineInterface, run: Run, options: PluginOptions, why: string): Promise<boolean> {
  if (run.used >= MAX_CHAIN_ATTEMPTS) return false
  const next = run.rest.shift()
  if (next === undefined) return false
  run.decision = applyStep(run.decision, next)
  run.ext = undefined
  run.state = 'queued'
  run.note = `fallback to ${next.worker}/${next.tier}: ${why}`.slice(0, 160)
  if (next.worker === 'claude-subagent') {
    queue.push(run.id)
    await pump($, options)
  } else await startExternal($, run, options)
  return true
}

function loadAvailable($: EngineInterface): Promise<Partial<Record<Worker, boolean>>> {
  availableLoaded ??= (async () => {
    const found: Partial<Record<Worker, boolean>> = { 'claude-subagent': true }
    const win = await isWindowsEnv($)
    for (const bin of ['codex', 'agy', 'kimi', 'opencode'] as const) {
      try {
        const argv = win ? ['where', bin] : ['sh', '-c', 'command -v -- "$1"', 'sh', bin]
        const run = await $.process.run(argv, { timeoutMs: 2000 })
        found[bin] = run.exitCode === 0
      } catch {
        found[bin] = false
      }
    }
    return found
  })()
  return availableLoaded
}

export async function registerJudgeAgents($: EngineInterface, options: PluginOptions): Promise<string[]> {
  if (!delegationEnabled(options)) return []
  const names: string[] = []
  for (const pair of REGISTERED_PAIRS) {
    const name = agentTypeFor(pair.tier, pair.effort).split(':')[1] as string
    try {
      await $.agent.register({
        name,
        description: `Harness ${pair.tier} worker at ${pair.effort} effort, chosen by the delegation judge.`,
        prompt: 'Do exactly the task you are given. Report what you did and which skills you used. Shell hygiene: never wrap commands containing rm inside bash -c or sh -c (run directly in Bash instead); for temp files prefer fresh mktemp -d or overwrite (>), and always guard variable paths with ${VAR:?} or use literal paths.',
        model: pair.tier,
        effort: pair.effort,
      })
      names.push(name)
    } catch {
      // Keep registering remaining pairs if the host rejects one combination.
    }
  }
  return names
}

export async function registerDelegationTools($: EngineInterface, options: PluginOptions): Promise<void> {
  if (!delegationEnabled(options)) return
  await $.tool.register({
    name: 'harness_wait',
    description: 'Wait for runs started by harness_delegate. Takes runIds, mode all or first, timeoutMs. Returns state and result per run; if pending is not empty, call it again with those runIds.',
    inputSchema: {
      type: 'object',
      properties: {
        runIds: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['all', 'first'] },
        timeoutMs: { type: 'number' },
      },
      required: ['runIds'],
    },
  })
}

function parseTasks(raw: unknown): TaskInput[] {
  if (!Array.isArray(raw)) return []
  const out: TaskInput[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() !== '') out.push({ task: item })
    else if (typeof item === 'object' && item !== null && typeof (item as TaskInput).task === 'string') out.push(item as TaskInput)
  }
  return out
}

function newRun(task: TaskInput, decision: Decision): Run {
  counter += 1
  let finish: () => void = () => undefined
  const done = new Promise<void>(resolve => {
    finish = resolve
  })
  const run: Run = { id: `run-${counter}`, task: task.task, cwd: task.cwd, tab: typeof task.tab === 'string' && task.tab !== '' ? task.tab : undefined, decision, rest: [], used: 0, state: 'queued', startedAt: Date.now(), done, finish }
  runs.set(run.id, run)
  evict()
  return run
}

function releaseOwn(prompt: string): void {
  const left = (ownPrompts.get(prompt) ?? 0) - 1
  if (left > 0) ownPrompts.set(prompt, left)
  else ownPrompts.delete(prompt)
}

function evict(): void {
  for (const [id, run] of runs) {
    if (runs.size <= MAX_RUNS) return
    if (run.state === 'queued' || run.state === 'running') continue
    runs.delete(id)
    if (run.agentId !== undefined) byAgent.delete(run.agentId)
  }
}

function settle(run: Run, state: 'done' | 'failed' | 'skipped', result: string, extra: Partial<Run> = {}): void {
  Object.assign(run, extra, { state, result })
  run.finish()
}

async function emitDelegationTelemetry($: EngineInterface, run: Run, state: 'done' | 'failed', result: string): Promise<void> {
  if (run.telemetryRecorded) return
  run.telemetryRecorded = true
  let cwd = run.cwd ?? ''
  if (cwd === '') {
    try {
      cwd = await $.session.cwd()
    } catch {
      cwd = ''
    }
  }
  const client =
    run.decision.worker === 'claude-subagent'
      ? 'claude'
      : run.decision.worker === 'agy'
        ? 'antigravity'
        : run.decision.worker
  const role = run.decision.class === 'review' ? 'reviewer' : run.decision.class === 'architecture' ? 'consult' : 'executor'
  const effort = VALID_EFFORTS.includes(run.decision.effort) ? run.decision.effort : 'standard'
  const rawId = run.ext?.id ?? `delegate-${salt}-${run.id}`
  const delegationId = rawId.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 128) || 'delegate'
  const payload = {
    delegation_id: delegationId,
    client,
    company: companyFromCwd(cwd),
    task_type: run.decision.class,
    brief_input_tokens: Math.ceil(run.task.length / 4),
    role,
    model: sanitizeModel(run.decision.model),
    effort,
    reviewer_verdict: state === 'failed' ? 'ERROR' : extractVerdict(result),
    retry_count: run.used,
    escalated: run.used > 0,
    latency_ms: Math.max(0, Date.now() - run.startedAt),
  }
  const argv = [
    'ai-harness', 'delegation-telemetry-record',
    ...(cwd !== '' ? ['--cwd', cwd] : []),
    '--payload-json', JSON.stringify(payload),
  ]
  void $.process.run(argv, { ...(cwd !== '' ? { cwd } : {}), timeoutMs: 3000 }).catch(() => {})
}

function settleAndRecord($: EngineInterface, run: Run, state: 'done' | 'failed', result: string, extra: Partial<Run> = {}): void {
  settle(run, state, result, extra)
  void emitDelegationTelemetry($, run, state, result)
}

async function startClaude($: EngineInterface, run: Run, options: PluginOptions): Promise<void> {
  run.state = 'running'
  void publish($)
  const rawPrompt = withPasso0(run.task)
  const prompt = run.decision.tier === 'haiku' ? guardHaikuBrief(rawPrompt).prompt : rawPrompt
  ownPrompts.set(prompt, (ownPrompts.get(prompt) ?? 0) + 1)
  let published = false
  try {
    const spawned = await $.agent.spawn({
      subagentType: run.decision.agentType,
      model: run.decision.tier,
      prompt,
      description: run.task.replace(/\s+/g, ' ').slice(0, 60),
      ...(run.cwd === undefined ? {} : { cwd: run.cwd }),
    })
    if (spawned.deny !== undefined) return settleAndRecord($, run, 'failed', `spawn refused: ${spawned.deny}`)
    if (spawned.agentId === undefined) return settleAndRecord($, run, 'failed', 'spawn returned no agent id')
    run.agentId = spawned.agentId
    byAgent.set(spawned.agentId, run.id)
    await publish($)
    await watchClaude($, run, options)
    published = true
  } catch (error) {
    settleAndRecord($, run, 'failed', `spawn failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200))
  } finally {
    releaseOwn(prompt)
    if (!published) await publish($)
  }
}

async function startExternal($: EngineInterface, run: Run, options: PluginOptions): Promise<void> {
  run.state = 'running'
  void publish($)
  const id = `x${Date.now().toString(36)}-${run.id.replace(/\D/g, '')}${run.used > 0 ? `a${run.used}` : ''}`
  const name = `${run.decision.class}-${run.id.replace(/\D/g, '')}`
  const cwd = run.cwd
  const lead = options.failover === true ? chainArg(run.rest) : []
  const chain = lead.length > 0 ? ['--chain', lead.map(step => `${step.worker}/${step.model}`).join(',')] : []
  run.rest = run.rest.slice(lead.length)
  const extLimit = panesEnabled(options) ? maxWorkers(options) : swarmConcurrency(options, activeBatchLimit)
  const argv = [
    herdrJevBin(options), 'panes', 'start', '--run', id, '--name', name, '--cli', run.decision.worker,
    '--model', run.decision.model, '--effort', run.decision.effort, '--stdin-prompt',
    ...(run.decision.class === 'review' ? ['--role', 'reviewer'] : []),
    '--telemetry-owned',
    '--session', await $.session.id(), '--max', String(extLimit),
    ...(options.failover === true ? ['--failover'] : []),
    ...chain,
    ...(options.failover === true ? ['--attempts-left', String(Math.max(1, MAX_CHAIN_ATTEMPTS - run.used))] : []),
    ...(panesEnabled(options) ? [] : ['--host', 'background']),
    ...(run.tab === undefined ? [] : ['--tab', run.tab]),
  ]
  try {
    const out = await $.process.run(argv, { stdin: withPasso0(run.task), timeoutMs: 30_000, ...(cwd === undefined ? {} : { cwd }) })
    let body: { status?: string; eventsFile?: string; host?: string; paneId?: string | null; reason?: unknown; error?: unknown }
    try {
      body = JSON.parse(out.stdout.trim().split('\n').pop() || '{}') ?? {}
    } catch {
      body = {}
    }
    if (out.exitCode !== 0 || (body.status !== 'started' && body.status !== 'queued')) {
      const reason = [body.reason, body.error, out.stderr].map(value => typeof value === 'string' ? value.trim() : '').find(Boolean) || 'unknown error'
      return settleAndRecord($, run, 'failed', `worker-run not started: ${redactSecrets(reason).slice(0, 160)}`)
    }
    run.ext = { id, file: body.eventsFile ?? null, name, host: body.host, paneId: body.paneId }
    ensureTail($, options)
    run.note = body.status === 'queued' ? `queued behind ${maxWorkers(options)} visible workers` : `${body.host ?? 'background'} pane ${body.paneId ?? ''}`.trim()
    $.ui.log(formatAgentStartReceipt(name, run.decision.worker, run.decision.model, run.task))
  } catch (error) {
    settleAndRecord($, run, 'failed', `worker-run failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200))
  } finally {
    void publish($)
  }
}

function attemptsIn(text: string): number {
  let used = 0
  for (const line of text.split('\n')) {
    if (!line.includes('failover-end')) continue
    try {
      const n = (JSON.parse(line) as { attempts?: number }).attempts
      if (typeof n === 'number') used = n
    } catch {
      continue
    }
  }
  return used
}

function requestError(text: string): boolean {
  for (const line of text.split('\n')) {
    if (!line.includes('failover-end')) continue
    try {
      if ((JSON.parse(line) as { request?: boolean }).request === true) return true
    } catch {
      continue
    }
  }
  return false
}

const finished = (r: Run): boolean => r.state !== 'queued' && r.state !== 'running'

async function refreshExternal($: EngineInterface, run: Run, options: PluginOptions): Promise<void> {
  if (run.ext?.file == null || finished(run)) return
  let text: string
  try {
    text = await $.fs.read(run.ext.file)
  } catch {
    return
  }
  const sum = summarizeEvents(text)
  if (sum.state === 'running') return
  if (sum.state === 'done') {
    settleAndRecord($, run, 'done', sum.result ?? sum.tail)
    $.ui.log(formatAgentFinishReceipt(run.ext.name, true, Date.now() - run.startedAt, null, null, sum.result ?? sum.tail))
  } else if (options.failover === true && sum.outcome !== 'interrupted' && !requestError(text) && (run.used += Math.max(1, attemptsIn(text)), true) && await advanceRun($, run, options, `${sum.outcome} ${sum.tail.slice(0, 80)}`)) return
  else {
    settleAndRecord($, run, 'failed', `${sum.outcome}${sum.exitCode === null ? '' : ` (exit ${sum.exitCode})`}: ${sum.tail}`.slice(0, 4000))
    $.ui.log(formatAgentFinishReceipt(run.ext.name, false, Date.now() - run.startedAt, null, null, sum.tail || sum.outcome))
  }
  void publish($)
}

async function pumpPanes($: EngineInterface, options: PluginOptions, timeoutMs = MAX_PUMP_MS): Promise<void> {
  try {
    const extLimit = panesEnabled(options) ? maxWorkers(options) : swarmConcurrency(options, activeBatchLimit)
    await $.process.run([herdrJevBin(options), 'panes', 'pump', '--max', String(extLimit)], { timeoutMs })
  } catch {
    return
  }
}

async function paneCli($: EngineInterface, options: PluginOptions, args: string[], init: { stdin?: string; cwd?: string } = {}): Promise<string> {
  const out = await $.process.run([herdrJevBin(options), 'panes', ...args], { timeoutMs: 20_000, ...init })
  return out.stdout.trim()
}

async function watchClaude($: EngineInterface, run: Run, options: PluginOptions): Promise<void> {
  if (!panesEnabled(options) || options.watchClaudeAgents !== true) return
  try {
    const id = `c${Date.now().toString(36)}-${run.id.replace(/\D/g, '')}`
    const name = `${run.decision.class}-${run.id.replace(/\D/g, '')}`
    await paneCli($, options, ['event', '--run', id, '--type', 'start'])
    const safeTask = redactSecrets(run.task).replace(/\s+/g, ' ').slice(0, 200)
    await paneCli($, options, ['event', '--run', id, '--type', 'out', '--line', `${run.decision.agentType} ${run.decision.model}: ${safeTask}`])
    run.watch = id
    await paneCli($, options, ['watch-open', '--run', id, '--name', name], run.cwd === undefined ? {} : { cwd: run.cwd })
  } catch {
    return
  }
}

async function watchClaudeEnd($: EngineInterface, run: Run, options: PluginOptions, ok: boolean, text: string): Promise<void> {
  if (run.watch === undefined) return
  try {
    await paneCli($, options, ['event', '--run', run.watch, '--type', 'exit', '--outcome', ok ? 'done' : 'failed', '--line', redactSecrets(text).slice(0, 1500)])
  } catch {
    return
  }
}

export async function abortPanes($: EngineInterface, options: PluginOptions, backgroundOnly: boolean): Promise<void> {
  if (!delegationEnabled(options)) return
  if (!backgroundOnly && ![...runs.values()].some(r => r.ext !== undefined && !finished(r))) return
  try {
    await paneCli($, options, ['abort', '--session', await $.session.id(), ...(backgroundOnly ? ['--background-only'] : [])])
  } catch {
    return
  }
}

export async function terminateDelegation($: EngineInterface, options: PluginOptions, targetId: string): Promise<string[]> {
  const associated = new Set<string>()
  const matched: Run[] = []
  for (const run of runs.values()) {
    if (finished(run)) continue
    if (run.id === targetId || run.agentId === targetId || run.ext?.id === targetId || run.ext?.paneId === targetId) {
      matched.push(run)
      associated.add(run.id)
      if (run.agentId !== undefined) associated.add(run.agentId)
      if (run.ext?.id !== undefined) associated.add(run.ext.id)
      if (run.ext?.paneId != null) associated.add(run.ext.paneId)
    }
  }
  if (matched.length === 0) return []
  for (const run of matched) {
    const qi = queue.indexOf(run.id)
    if (qi >= 0) queue.splice(qi, 1)
    if (run.agentId !== undefined) byAgent.delete(run.agentId)
    settleAndRecord($, run, 'failed', 'terminated by user/reaper', { note: 'terminated' })
    if (run.ext !== undefined && panesEnabled(options)) {
      await paneCli($, options, ['close', run.ext.paneId ?? run.ext.id, '--yes']).catch(() => undefined)
    }
  }
  await publish($)
  await pump($, options)
  return [...associated]
}

export async function detachPanes($: EngineInterface, options: PluginOptions): Promise<void> {
  if (!delegationEnabled(options)) return
  try {
    await paneCli($, options, ['detach', '--session', await $.session.id()])
  } catch {
    return
  }
}

export async function paneCommand($: EngineInterface, options: PluginOptions, verb: string, argv: string[], yes: boolean): Promise<string> {
  if (!panesEnabled(options)) return 'Panes are off. Enable the panes option of the harness mod.'
  const cwd = await $.session.cwd()
  const flags = ['--cwd', cwd, ...(yes ? ['--yes'] : [])]
  const sub = verb === 'layout' ? ['layout', ...argv] : [verb, ...argv]
  try {
    const raw = await paneCli($, options, [...sub, ...flags])
    const body = JSON.parse(raw.split('\n').pop() ?? '') as { message?: string; needsConfirm?: boolean; error?: string }
    if (body.needsConfirm === true) return `${body.message ?? 'confirm needed'}. Run: /harness ${verb} ${argv.join(' ')} --yes`
    return body.message ?? body.error ?? raw
  } catch (error) {
    return `harness ${verb} failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200)
  }
}

async function pump($: EngineInterface, options: PluginOptions, limitOverride?: number): Promise<void> {
  if (limitOverride !== undefined) activeBatchLimit = limitOverride
  const limit = swarmConcurrency(options, activeBatchLimit)
  const active = () => [...runs.values()].filter(r => r.state === 'running').length
  while (queue.length > 0 && active() < limit) {
    const run = runs.get(queue.shift() as string)
    if (run !== undefined && run.state === 'queued') await startClaude($, run, options)
  }
  if (queue.length === 0) activeBatchLimit = undefined
}

let tailTimer: Timer | null = null
let tailOptions: PluginOptions | undefined
const tailing = new Set<string>()
const headRead = new Set<string>()
const deadRunPids = new Set<string>()
const discoveredIds = new Set<string>()
const discoveredFiles = new Map<string, string>()
const discoveredMeta = new Map<string, { refTs: number; ended: boolean; pidAlive?: boolean }>()
const linkedChildRuns = new Map<string, { file: string; targetId: string; parentFile?: string | null }>()
let discoverEpoch = 0
let lastDiscoverAt = Number.NEGATIVE_INFINITY
let discoverInflight: Promise<Record<string, RichActivity>> | null = null

const TAIL_CAP = 262_144
const HEAD_CAP = 8_192
const MAX_PORTABLE_READ = 4 * 1024 * 1024
const EXT_DISCOVER_THROTTLE_MS = 2000
const EXT_ACTIVE_STALE_MS = 10 * 60_000
const EXT_RECENT_DONE_MS = 30 * 60_000
const EXT_MAX_SCAN_AGE_MS = 24 * 60 * 60_000
const MAX_DISCOVERED_ACTIVE = 12
const MAX_DISCOVERED_DONE = 6
const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

const trimSlash = (path: string): string => {
  const trimmed = path.trim()
  let end = trimmed.length
  while (end > 1 && (trimmed[end - 1] === '/' || trimmed[end - 1] === '\\')) {
    if (end === 3 && trimmed[1] === ':' && /[A-Za-z]/.test(trimmed[0]!)) break
    end -= 1
  }
  return end === trimmed.length ? trimmed : trimmed.slice(0, end)
}

const trimPathSegment = (seg: string): string => {
  let start = 0
  let end = seg.length
  while (start < end && (seg[start] === '/' || seg[start] === '\\')) start += 1
  while (end > start && (seg[end - 1] === '/' || seg[end - 1] === '\\')) end -= 1
  return seg.slice(start, end)
}

const joinPath = (base: string, ...parts: string[]): string => {
  const cleanBase = trimSlash(base)
  const sep = cleanBase.includes('\\') && !cleanBase.includes('/') ? '\\' : '/'
  const cleanParts = parts
    .flatMap(part => part.split(/[/\\]/))
    .map(trimPathSegment)
    .filter(Boolean)
  if (cleanParts.length === 0) return cleanBase
  if (cleanBase === '/' || cleanBase === '\\') return `${cleanBase}${cleanParts.join(sep)}`
  if (cleanBase.length === 3 && cleanBase[1] === ':' && (cleanBase[2] === '\\' || cleanBase[2] === '/')) {
    return `${cleanBase}${cleanParts.join(sep)}`
  }
  return `${cleanBase}${sep}${cleanParts.join(sep)}`
}

const normalizeFilePath = (path: string): string =>
  trimSlash(path.trim().replaceAll('\\', '/').replace(/\/+/g, '/'))

const isRootPath = (norm: string): boolean =>
  norm === '/' || (norm.length === 3 && norm[1] === ':' && norm[2] === '/') || (norm.length === 2 && norm[1] === ':')

export function isWorkspaceRelatedCwd(runCwd: string | undefined, sessionCwd: string | undefined): boolean {
  if (sessionCwd === undefined || sessionCwd.trim() === '') return true
  if (runCwd === undefined || runCwd.trim() === '') return false
  let a = normalizeFilePath(runCwd)
  let b = normalizeFilePath(sessionCwd)
  if (isRootPath(a) || isRootPath(b)) return a === b
  if (/^[A-Za-z]:/.test(a) && /^[A-Za-z]:/.test(b)) {
    a = a.toLowerCase()
    b = b.toLowerCase()
  }
  if (a === b) return true
  if (a.startsWith(`${b}/`)) return true
  if (b.startsWith(`${a}/`)) return true
  return false
}

async function resolveSessionCwd($: EngineInterface): Promise<string | undefined> {
  try {
    const fromRoot = await $.session.root()
    if (typeof fromRoot === 'string' && fromRoot.trim() !== '') return fromRoot.trim()
  } catch {
    // Session root may be unavailable in standalone unit tests.
  }
  try {
    const fromCwd = await $.session.cwd()
    if (typeof fromCwd === 'string' && fromCwd.trim() !== '') return fromCwd.trim()
  } catch {
    // Session cwd may be unavailable in standalone unit tests.
  }
  const fromPwd = (await $.env.get('PWD').catch(() => undefined))?.trim()
  if (fromPwd) return fromPwd
  return undefined
}

const expandHomePath = (path: string, home: string | undefined): string => {
  const trimmed = path.trim()
  if (home !== undefined && home !== '') {
    if (trimmed === '~') return trimSlash(home)
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      return joinPath(home, trimmed.slice(2))
    }
  }
  return trimmed
}

async function resolveHomeDir($: EngineInterface): Promise<string | undefined> {
  const home = (await $.env.get('HOME').catch(() => undefined))?.trim()
  if (home) return home
  const profile = (await $.env.get('USERPROFILE').catch(() => undefined))?.trim()
  return profile || undefined
}

async function isWindowsEnv($: EngineInterface): Promise<boolean> {
  const os = (await $.env.get('OS').catch(() => undefined))?.trim().toLowerCase()
  if (os !== undefined && os.includes('windows')) return true
  const home = (await $.env.get('HOME').catch(() => undefined))?.trim()
  const profile = (await $.env.get('USERPROFILE').catch(() => undefined))?.trim()
  if (!home && profile && /^[A-Za-z]:\\/.test(profile)) return true
  const proc = (globalThis as { process?: { platform?: string } }).process
  return proc?.platform === 'win32'
}

async function readToolEnvStateDir(
  $: EngineInterface,
  filePath: string,
  home: string | undefined,
): Promise<string | null> {
  try {
    const raw = await $.fs.read(filePath)
    if (typeof raw !== 'string' || raw.trim() === '') return null
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const direct = typeof parsed.HERDR_JEV_STATE_DIR === 'string' ? parsed.HERDR_JEV_STATE_DIR.trim() : ''
    if (direct !== '') return trimSlash(expandHomePath(direct, home))
    const tools = parsed.tools as Record<string, unknown> | undefined
    const entry = tools?.['herdr-jev'] as Record<string, unknown> | undefined
    const nested = typeof entry?.stateDir === 'string' ? entry.stateDir.trim() : ''
    if (nested !== '') return trimSlash(expandHomePath(nested, home))
    return null
  } catch {
    return null
  }
}

export async function resolveHerdrStateDir($: EngineInterface): Promise<string | null> {
  const home = await resolveHomeDir($)
  const explicit = (await $.env.get('HERDR_JEV_STATE_DIR').catch(() => undefined))?.trim()
  if (explicit) return trimSlash(expandHomePath(explicit, home))

  const pluginId = (await $.env.get('HERDR_PLUGIN_ID').catch(() => undefined))?.trim()
  const pluginStateDir = (await $.env.get('HERDR_PLUGIN_STATE_DIR').catch(() => undefined))?.trim()
  if (pluginStateDir && (!pluginId || pluginId === 'herdr-jev')) {
    return trimSlash(expandHomePath(pluginStateDir, home))
  }

  const xdgConfig = (await $.env.get('XDG_CONFIG_HOME').catch(() => undefined))?.trim()
  const configHome = xdgConfig
    ? trimSlash(expandHomePath(xdgConfig, home))
    : home
      ? joinPath(home, '.config')
      : undefined
  if (configHome) {
    const fromConfig = await readToolEnvStateDir($, joinPath(configHome, 'herdr-jev', 'tool-env.json'), home)
    if (fromConfig !== null) return fromConfig
  }

  const explicitGenerated = (await $.env.get('AI_HARNESS_GENERATED_DIR').catch(() => undefined))?.trim()
  if (explicitGenerated) {
    const fromExplicitGen = await readToolEnvStateDir(
      $,
      joinPath(expandHomePath(explicitGenerated, home), 'tool-env.json'),
      home,
    )
    if (fromExplicitGen !== null) return fromExplicitGen
  }

  const xdgState = (await $.env.get('XDG_STATE_HOME').catch(() => undefined))?.trim()
  if (xdgState) return joinPath(expandHomePath(xdgState, home), 'herdr-jev')

  const testGuard =
    (await $.env.get('HERDR_JEV_TEST_GUARD').catch(() => undefined))?.trim() === '1' ||
    (await $.env.get('AI_HARNESS_TEST_GUARD').catch(() => undefined))?.trim() === '1'
  if (home && !testGuard) {
    const fromDefaultGen = await readToolEnvStateDir(
      $,
      joinPath(home, '.local', 'share', 'ai-harness', 'generated', 'tool-env.json'),
      home,
    )
    if (fromDefaultGen !== null) return fromDefaultGen
  }

  if (home) return joinPath(home, '.local', 'state', 'herdr-jev')
  return null
}

function inferCliFromRunId(runId: string): string | undefined {
  const lower = runId.toLowerCase()
  if (lower.startsWith('opencode-') || lower === 'opencode') return 'opencode'
  if (lower.startsWith('codex-') || lower === 'codex') return 'codex'
  if (lower.startsWith('agy-') || lower.startsWith('antigravity-')) return 'agy'
  if (lower.startsWith('kimi-')) return 'kimi'
  return undefined
}

function parseHeadStartChunk(headText: string): TailEvent[] {
  if (headText === '') return []
  const cut = headText.lastIndexOf('\n')
  const chunk =
    cut >= 0
      ? headText.slice(0, cut + 1)
      : headText.trim().startsWith('{') && headText.length < HEAD_CAP
        ? headText
        : ''
  if (chunk === '') return []
  return parseTail(chunk).filter(ev => ev.type === 'start')
}

function sliceBytesWindow(bytes: Uint8Array, at: number): { chunk: string; nextCursor: number } {
  if (at >= bytes.length) return { chunk: '', nextCursor: bytes.length }
  const end = Math.min(bytes.length, at + TAIL_CAP)
  const window = bytes.subarray(at, end)
  let lastNl = -1
  for (let i = window.length - 1; i >= 0; i -= 1) {
    if (window[i] === 0x0a) {
      lastNl = i
      break
    }
  }
  if (lastNl < 0) {
    return {
      chunk: '',
      nextCursor: window.length >= TAIL_CAP ? at + window.length : at,
    }
  }
  const chunk = DECODER.decode(window.subarray(0, lastNl + 1))
  return { chunk, nextCursor: at + lastNl + 1 }
}

async function readHeadStartEvents(
  $: EngineInterface,
  file: string,
  size?: number,
  win?: boolean,
): Promise<TailEvent[]> {
  const isWin = win ?? (await isWindowsEnv($))
  if (!isWin) {
    try {
      const out = await $.process.run(['head', '-c', String(HEAD_CAP), file], { timeoutMs: 3000 })
      if (out.exitCode === 0 && out.stdout !== '') {
        return parseHeadStartChunk(out.stdout)
      }
    } catch {
      // Fall through to portable $.fs.read below.
    }
  }
  if (size === undefined || size <= MAX_PORTABLE_READ) {
    try {
      const raw = await $.fs.read(file)
      if (typeof raw === 'string' && raw !== '') {
        const bytes = ENCODER.encode(raw)
        return parseHeadStartChunk(DECODER.decode(bytes.subarray(0, Math.min(bytes.length, HEAD_CAP))))
      }
    } catch {
      return []
    }
  }
  return []
}

function probePidSignal(pid: number): boolean {
  try {
    const proc = (globalThis as { process?: { kill?: (p: number, sig: number) => boolean } }).process
    if (typeof proc?.kill !== 'function') return false
    proc.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    return code === 'EPERM'
  }
}

async function isPidAlive($: EngineInterface, pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const win = await isWindowsEnv($)
  if (win) {
    try {
      const out = await $.process.run(['tasklist', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeoutMs: 2000 })
      if (out.exitCode === 0) {
        const needle = `,"${pid}",`
        return out.stdout.split(/\r?\n/).some(line => line.includes(needle))
      }
      if (out.exitCode !== 127) return false
    } catch {
      // Fall through to signal probe below.
    }
    return probePidSignal(pid)
  }
  try {
    const out = await $.process.run(['ps', '-o', 'stat=', '-p', String(pid)], { timeoutMs: 2000 })
    if (out.exitCode === 0) {
      const stat = out.stdout.trim()
      return stat !== '' && !stat.startsWith('Z') && !stat.startsWith('z') && !stat.startsWith('X') && !stat.startsWith('x')
    }
    if (out.exitCode !== 127) return false
  } catch {
    // Fall through to signal probe below.
  }
  return probePidSignal(pid)
}

function maxEventTimestamp(events: readonly TailEvent[]): number {
  let latest = 0
  for (const ev of events) {
    if (typeof ev.t === 'number' && Number.isFinite(ev.t) && ev.t > latest) latest = Math.round(ev.t)
  }
  return latest
}

async function settleRunFromTail($: EngineInterface, run: Run, events: readonly TailEvent[], chunk: string, options?: PluginOptions): Promise<void> {
  if (finished(run) || run.ext === undefined) return
  if (!events.some(ev => ev.type === 'exit' || ev.type === 'interrupted')) return
  const prevExt = run.ext
  const prevUsed = run.used
  if (options?.failover === true) {
    await refreshExternal($, run, options)
    if (finished(run) || run.ext !== prevExt || run.used !== prevUsed) return
  }
  const sum = summarizeEvents(chunk)
  if (sum.state === 'running') return
  if (sum.state === 'done') {
    const text = sum.result ?? sum.tail
    settleAndRecord($, run, 'done', text)
    $.ui.log(formatAgentFinishReceipt(run.ext.name, true, Date.now() - run.startedAt, null, null, text))
  } else {
    settleAndRecord($, run, 'failed', `${sum.outcome}${sum.exitCode === null ? '' : ` (exit ${sum.exitCode})`}: ${sum.tail}`.slice(0, 4000))
    $.ui.log(formatAgentFinishReceipt(run.ext.name, false, Date.now() - run.startedAt, null, null, sum.tail || sum.outcome))
  }
  void publish($)
}

async function tailExternal($: EngineInterface, run: Run, options?: PluginOptions): Promise<void> {
  const file = run.ext?.file
  const id = run.ext?.id
  if (file == null || id === undefined || tailing.has(id)) return
  tailing.add(id)
  try {
    let size: number
    try {
      size = (await $.fs.stat(file)).size
    } catch {
      return
    }
    let at = cursorOf(id)
    if (size <= 0) {
      if (at > 0) {
        headRead.delete(id)
        setCursor(id, 0)
      }
      return
    }
    if (size === at) return
    if (size < at) {
      at = 0
      headRead.delete(id)
      setCursor(id, 0)
    }
    const { headEvents, chunk, nextCursor } = await readEventSlice($, id, file, size, at)
    setCursor(id, nextCursor)
    if (chunk === '') {
      if (headEvents.length > 0) {
        const now = await $.clock.now().catch(() => Date.now())
        applyTail(id, now, headEvents)
        noteActivityMeta(id, activityOf(id)?.updatedAt ?? now, {
          source: 'delegation',
          eventsFile: file,
          cli: run.decision.worker,
          model: run.decision.model,
        }, { fallbackOnly: true })
        await publishActivity($)
      }
      return
    }
    const now = await $.clock.now().catch(() => Date.now())
    const parsed = parseTail(chunk)
    const batch = headEvents.length > 0 ? [...headEvents, ...parsed] : parsed
    applyTail(id, now, batch)
    noteActivityMeta(id, activityOf(id)?.updatedAt ?? now, {
      source: 'delegation',
      eventsFile: file,
      cli: run.decision.worker,
      model: run.decision.model,
    }, { fallbackOnly: true })
    await publishActivity($)
    await settleRunFromTail($, run, parsed, chunk, options)
  } finally {
    tailing.delete(id)
  }
}

async function readEventSlice(
  $: EngineInterface,
  id: string,
  file: string,
  size: number,
  fromByte: number,
): Promise<{ headEvents: TailEvent[]; chunk: string; nextCursor: number }> {
  const win = await isWindowsEnv($)
  const needsHead = fromByte === 0 && size > TAIL_CAP && !headRead.has(id)
  let headEvents: TailEvent[] = []
  let at = fromByte
  if (size - at > TAIL_CAP) at = size - TAIL_CAP

  const tryPortableRead = async (): Promise<{ headEvents: TailEvent[]; chunk: string; nextCursor: number } | null> => {
    if (size > MAX_PORTABLE_READ) return null
    try {
      const raw = await $.fs.read(file)
      if (typeof raw !== 'string' || raw === '') return null
      const bytes = ENCODER.encode(raw)
      let nextHead = headEvents
      if (needsHead && nextHead.length === 0) {
        headRead.add(id)
        nextHead = parseHeadStartChunk(DECODER.decode(bytes.subarray(0, Math.min(bytes.length, HEAD_CAP))))
      }
      const { chunk, nextCursor } = sliceBytesWindow(bytes, at)
      return { headEvents: nextHead, chunk, nextCursor }
    } catch {
      return null
    }
  }

  if (size <= TAIL_CAP || win) {
    const direct = await tryPortableRead()
    if (direct !== null) return direct
    if (win) return { headEvents, chunk: '', nextCursor: at }
  }

  if (needsHead) {
    headRead.add(id)
    headEvents = await readHeadStartEvents($, file, size, win)
  }

  try {
    const out = await $.process.run(['tail', '-c', `+${at + 1}`, file], { timeoutMs: 5000 })
    if (out.exitCode === 0 && out.stdout !== '') {
      const text = out.stdout.slice(0, TAIL_CAP)
      const cut = text.lastIndexOf('\n')
      if (cut < 0) {
        return {
          headEvents,
          chunk: '',
          nextCursor: text.length >= TAIL_CAP ? at + ENCODER.encode(text).length : at,
        }
      }
      const chunk = text.slice(0, cut + 1)
      return { headEvents, chunk, nextCursor: at + ENCODER.encode(chunk).length }
    }
  } catch {
    // Fall through to portable read fallback below.
  }

  const fallback = await tryPortableRead()
  if (fallback !== null) return fallback
  return { headEvents, chunk: '', nextCursor: at }
}

function applyChildEnrichment(
  targetId: string,
  now: number,
  events: readonly TailEvent[],
  parentFile?: string | null,
): boolean {
  if (events.length === 0) return false
  const ended = isEnded(targetId)
  let applied = false
  const enrich: TailEvent[] = []
  for (const ev of events) {
    if (ev.type === 'start') {
      const meta: Parameters<typeof noteActivityMeta>[2] = {
        source: 'delegation',
        ...(parentFile ? { eventsFile: parentFile } : {}),
        ...(typeof ev.cli === 'string' ? { cli: ev.cli } : {}),
        ...(typeof ev.model === 'string' ? { model: ev.model } : {}),
        ...(typeof ev.effort === 'string' ? { effort: ev.effort } : {}),
        ...(typeof ev.cwd === 'string' ? { cwd: ev.cwd } : {}),
        ...(typeof ev.paneId === 'string' ? { paneId: ev.paneId } : {}),
        ...(typeof ev.sessionId === 'string' ? { sessionId: ev.sessionId } : {}),
        ...(typeof ev.pid === 'number' ? { pid: ev.pid } : {}),
      }
      noteActivityMeta(targetId, activityOf(targetId)?.updatedAt ?? now, meta, { fallbackOnly: true })
      if (typeof ev.model === 'string' && ev.model.trim() !== '') {
        noteActivityMeta(targetId, activityOf(targetId)?.updatedAt ?? now, { model: ev.model }, { fallbackOnly: false })
      }
      if (typeof ev.sessionId === 'string' && ev.sessionId.trim() !== '') {
        noteActivityMeta(targetId, activityOf(targetId)?.updatedAt ?? now, { sessionId: ev.sessionId }, { fallbackOnly: false })
      }
      applied = true
      continue
    }
    if (
      ev.type === 'queued' ||
      ev.type === 'exit' ||
      ev.type === 'interrupted' ||
      ev.type === 'detached' ||
      ev.type === 'timeout'
    ) {
      continue
    }
    if (ended && (ev.type === 'status' || ev.type === 'tool' || ev.type === 'error' || ev.type === 'out')) {
      continue
    }
    enrich.push(ev)
  }
  if (enrich.length > 0) {
    applyTail(targetId, now, enrich)
    applied = true
  }
  return applied
}

async function tailLinkedChildRun(
  $: EngineInterface,
  childId: string,
  file: string,
  targetId: string,
  parentFile?: string | null,
): Promise<boolean> {
  if (tailing.has(childId)) return false
  tailing.add(childId)
  try {
    const st = await $.fs.stat(file).catch(() => null)
    if (st === null || st.size <= 0) {
      if (st !== null && st.size === 0 && cursorOf(childId) > 0) {
        headRead.delete(childId)
        setCursor(childId, 0)
      }
      return false
    }
    let at = cursorOf(childId)
    if (st.size === at) return false
    if (st.size < at) {
      at = 0
      headRead.delete(childId)
      setCursor(childId, 0)
    }
    const { headEvents, chunk, nextCursor } = await readEventSlice($, childId, file, st.size, at)
    setCursor(childId, nextCursor)
    const parsed = chunk === '' ? [] : parseTail(chunk)
    const batch = headEvents.length > 0 ? [...headEvents, ...parsed] : parsed
    if (batch.length === 0) return false
    const now = await $.clock.now().catch(() => Date.now())
    return applyChildEnrichment(targetId, now, batch, parentFile)
  } finally {
    tailing.delete(childId)
  }
}

async function tailDiscoveredRun($: EngineInterface, id: string, file: string): Promise<boolean> {
  if (tailing.has(id)) return false
  tailing.add(id)
  try {
    const st = await $.fs.stat(file).catch(() => null)
    if (st === null || st.size <= 0) {
      if (st !== null && st.size === 0 && cursorOf(id) > 0) {
        headRead.delete(id)
        setCursor(id, 0)
      }
      return false
    }
    let at = cursorOf(id)
    if (st.size === at) return false
    if (st.size < at) {
      at = 0
      headRead.delete(id)
      setCursor(id, 0)
    }
    const { headEvents, chunk, nextCursor } = await readEventSlice($, id, file, st.size, at)
    setCursor(id, nextCursor)
    const parsed = chunk === '' ? [] : parseTail(chunk)
    const batch = headEvents.length > 0 ? [...headEvents, ...parsed] : parsed
    if (batch.length === 0) return false
    const now = await $.clock.now().catch(() => Date.now())
    applyTail(id, now, batch)
    const act = activityOf(id)
    noteActivityMeta(id, act?.updatedAt ?? now, {
      source: 'external-run',
      eventsFile: file,
      cli: inferCliFromRunId(id),
    }, { fallbackOnly: true })
    const eventTs = maxEventTimestamp(batch)
    const refTs = eventTs > 0 ? Math.max(eventTs, st.mtimeMs > 0 ? st.mtimeMs : 0) : st.mtimeMs
    const curAct = activityOf(id)
    const prevMeta = discoveredMeta.get(id)
    const ended =
      curAct?.end !== null ||
      curAct?.status === 'idle' ||
      curAct?.status === 'error' ||
      curAct?.pidAlive === false ||
      prevMeta?.pidAlive === false
    discoveredMeta.set(id, { refTs, ended, pidAlive: curAct?.pidAlive ?? prevMeta?.pidAlive })
    return true
  } finally {
    tailing.delete(id)
  }
}

export function discoveredExternalActivities(): Record<string, RichActivity> {
  if (discoveredIds.size === 0) return {}
  const snap = snapshotActivity()
  const out: Record<string, RichActivity> = {}
  for (const id of discoveredIds) {
    const act = snap[id]
    if (act !== undefined) out[id] = act
  }
  return out
}

export function liveObservedActivities(): Record<string, RichActivity> {
  if (discoveredIds.size === 0 && linkedChildRuns.size === 0) return {}
  const snap = snapshotActivity()
  const out: Record<string, RichActivity> = {}
  for (const id of discoveredIds) {
    const act = snap[id]
    if (act !== undefined) out[id] = act
  }
  for (const info of linkedChildRuns.values()) {
    const act = snap[info.targetId]
    if (act !== undefined) out[info.targetId] = act
  }
  return out
}

export function scheduleExternalDiscovery($: EngineInterface, options?: PluginOptions): void {
  if (discoverInflight !== null) return
  void discoverExternalRuns($, { publish: true, options }).catch(() => undefined)
}

export function discoverExternalRuns(
  $: EngineInterface,
  opts: { force?: boolean; publish?: boolean; options?: PluginOptions; sessionCwd?: string | null } = {},
): Promise<Record<string, RichActivity>> {
  if (discoverInflight !== null) return discoverInflight
  const epoch = discoverEpoch

  const work = (async (): Promise<Record<string, RichActivity>> => {
    const now = await $.clock.now().catch(() => Date.now())
    if (epoch !== discoverEpoch) return {}
    if (!opts.force && now - lastDiscoverAt < EXT_DISCOVER_THROTTLE_MS) {
      return discoveredExternalActivities()
    }
    lastDiscoverAt = now
    const stateDir = await resolveHerdrStateDir($)
    if (epoch !== discoverEpoch) return {}
    if (stateDir === null) return discoveredExternalActivities()
    const runsDir = joinPath(stateDir, 'runs')
    const entries = await $.fs.list(runsDir).catch(() => null)
    if (epoch !== discoverEpoch) return {}
    if (!Array.isArray(entries)) return discoveredExternalActivities()

    const sessionCwd =
      opts.sessionCwd !== undefined ? (opts.sessionCwd ?? undefined) : await resolveSessionCwd($)
    const sessionPaneId =
      (await $.env.get('HERDR_PANE_ID').catch(() => undefined))?.trim() ||
      (await $.env.get('TMUX_PANE').catch(() => undefined))?.trim() ||
      undefined
    let sessionId: string | undefined
    try {
      const sid = await $.session.id()
      if (typeof sid === 'string' && sid.trim() !== '') sessionId = sid.trim()
    } catch {
      // Session id may be unavailable in standalone unit tests.
    }
    if (epoch !== discoverEpoch) return {}

    const knownRunIds = new Set<string>()
    const knownFiles = new Set<string>()
    const parentRunTargets = new Map<string, string>()
    const parentRunFiles = new Map<string, string | null>()
    const activeParentTargets = new Set<string>()
    const knownPaneIds = new Set<string>()
    const knownParents = new Set<string>()
    if (sessionPaneId !== undefined) {
      knownPaneIds.add(sessionPaneId)
      knownParents.add(sessionPaneId)
    }
    if (sessionId !== undefined) knownParents.add(sessionId)
    for (const run of runs.values()) {
      const targetId = run.ext?.id ?? run.agentId ?? run.id
      activeParentTargets.add(targetId)
      if (run.ext?.file != null) parentRunFiles.set(targetId, run.ext.file)
      knownRunIds.add(run.id)
      knownParents.add(run.id)
      parentRunTargets.set(run.id, targetId)
      parentRunTargets.set(`${salt}-${run.id}`, targetId)
      if (run.watch !== undefined) {
        knownRunIds.add(run.watch)
        parentRunTargets.set(run.watch, targetId)
      }
      if (run.ext?.id !== undefined) {
        knownRunIds.add(run.ext.id)
        knownParents.add(run.ext.id)
        parentRunTargets.set(run.ext.id, targetId)
      }
      if (run.ext?.paneId != null && run.ext.paneId !== '') {
        knownPaneIds.add(run.ext.paneId)
      }
      if (run.agentId !== undefined) {
        knownRunIds.add(run.agentId)
        knownParents.add(run.agentId)
        parentRunTargets.set(run.agentId, targetId)
      }
      if (run.ext?.file != null) knownFiles.add(normalizeFilePath(run.ext.file))
    }

    const isRunInScope = (meta: { cwd?: string; paneId?: string; parent?: string; parentRunId?: string }): boolean => {
      if (sessionCwd === undefined) return true
      if (meta.parentRunId !== undefined && parentRunTargets.has(meta.parentRunId)) return true
      if (meta.paneId !== undefined && knownPaneIds.has(meta.paneId)) return true
      if (meta.parent !== undefined && knownParents.has(meta.parent)) return true
      return isWorkspaceRelatedCwd(meta.cwd, sessionCwd)
    }

    type Candidate = { id: string; file: string; refTs: number; ended: boolean; pidAlive?: boolean; changed: boolean }
    const candidates: Candidate[] = []
    const seenEntryIds = new Set<string>()
    let changed = false

    for (const entry of entries) {
      const id = entry.name
      if (typeof id !== 'string' || id === '' || id.startsWith('.') || id.includes('/') || id.includes('\\') || id.includes('..')) continue
      if (entry.kind !== undefined && entry.kind !== 'dir' && entry.kind !== 'directory') continue
      seenEntryIds.add(id)
      const file = joinPath(runsDir, id, 'events.jsonl')
      if (knownRunIds.has(id) || knownFiles.has(normalizeFilePath(file))) {
        linkedChildRuns.delete(id)
        if (discoveredIds.delete(id)) {
          discoveredFiles.delete(id)
          discoveredMeta.delete(id)
          changed = true
        }
        continue
      }
      const st = await $.fs.stat(file).catch(() => null)
      if (epoch !== discoverEpoch) return {}
      if (st === null || st.size <= 0) {
        if (st !== null && st.size === 0 && cursorOf(id) > 0) {
          headRead.delete(id)
          setCursor(id, 0)
        }
        continue
      }
      if (st.kind !== undefined && st.kind !== 'file') continue
      if (st.mtimeMs > 0 && now - st.mtimeMs > EXT_MAX_SCAN_AGE_MS && !discoveredIds.has(id) && !linkedChildRuns.has(id)) continue

      const linked = linkedChildRuns.get(id)
      if (linked !== undefined) {
        if (activeParentTargets.has(linked.targetId)) {
          const updated = await tailLinkedChildRun($, id, file, linked.targetId, linked.parentFile)
          if (updated) changed = true
          continue
        }
        linkedChildRuns.delete(id)
      }

      const existing = activityOf(id)
      const at = cursorOf(id)
      let rowChanged = false
      if (existing === undefined) {
        const { headEvents, chunk, nextCursor } = await readEventSlice($, id, file, st.size, 0)
        if (epoch !== discoverEpoch) return {}
        const parsed = chunk === '' ? [] : parseTail(chunk)
        const batch = headEvents.length > 0 ? [...headEvents, ...parsed] : parsed
        if (batch.length === 0) continue
        const summary = summarizeEvents(batch.map(ev => JSON.stringify(ev)).join('\n'))
        const parentTargetId = summary.parentRunId !== undefined ? parentRunTargets.get(summary.parentRunId) : undefined
        if (parentTargetId !== undefined) {
          setCursor(id, nextCursor)
          const parentFile = parentRunFiles.get(parentTargetId)
          linkedChildRuns.set(id, { file, targetId: parentTargetId, parentFile })
          if (discoveredIds.delete(id)) {
            discoveredFiles.delete(id)
            discoveredMeta.delete(id)
            changed = true
          }
          if (applyChildEnrichment(parentTargetId, now, batch, parentFile)) changed = true
          continue
        }
        if (!isRunInScope(summary)) {
          setCursor(id, nextCursor)
          continue
        }
        const eventTs = summary.lastEventAt ?? maxEventTimestamp(batch)
        const refTs = eventTs > 0 ? Math.max(eventTs, st.mtimeMs > 0 ? st.mtimeMs : 0) : st.mtimeMs
        const rawEnded = summary.state !== 'running'
        const isInactiveStatus = summary.status === 'idle' || summary.status === 'error'
        let pidAlive: boolean | undefined
        if (!rawEnded && typeof summary.pid === 'number' && summary.pid > 0) {
          const pidKey = `${id}:${summary.pid}`
          if (deadRunPids.has(pidKey)) {
            pidAlive = false
          } else {
            pidAlive = await isPidAlive($, summary.pid)
            if (!pidAlive) deadRunPids.add(pidKey)
          }
        }
        if (!rawEnded && !isInactiveStatus && pidAlive === false) {
          setCursor(id, nextCursor)
          continue
        }
        const inactive = rawEnded || isInactiveStatus || pidAlive === false
        if (inactive) {
          if (refTs <= 0 || now - refTs > EXT_RECENT_DONE_MS) {
            setCursor(id, nextCursor)
            continue
          }
        } else if (pidAlive !== true && (refTs <= 0 || now - refTs > EXT_ACTIVE_STALE_MS)) {
          setCursor(id, nextCursor)
          continue
        }
        if (epoch !== discoverEpoch) return {}
        setCursor(id, nextCursor)
        applyTail(id, now, batch)
        noteActivityMeta(id, activityOf(id)?.updatedAt ?? now, {
          source: 'external-run',
          eventsFile: file,
          cli: summary.cli ?? inferCliFromRunId(id),
          ...(pidAlive === undefined ? {} : { pidAlive }),
        }, { fallbackOnly: true })
        rowChanged = true
        candidates.push({ id, file, refTs, ended: inactive, pidAlive, changed: rowChanged })
      } else {
        if (st.size !== at) {
          rowChanged = await tailDiscoveredRun($, id, file)
          if (epoch !== discoverEpoch) return {}
        }
        const cur = activityOf(id)
        if (cur === undefined) continue
        const parentTargetId = cur.parentRunId !== undefined ? parentRunTargets.get(cur.parentRunId) : undefined
        if (parentTargetId !== undefined) {
          const savedCursor = cursorOf(id)
          const parentFile = parentRunFiles.get(parentTargetId)
          linkedChildRuns.set(id, { file, targetId: parentTargetId, parentFile })
          if (discoveredIds.delete(id)) {
            discoveredFiles.delete(id)
            discoveredMeta.delete(id)
          }
          if (cur.source === 'external-run') {
            dropActivity(id)
            setCursor(id, savedCursor)
          }
          changed = true
          continue
        }
        if (!isRunInScope(cur)) continue
        const rawEnded = cur.end !== null
        const isInactiveStatus = cur.status === 'idle' || cur.status === 'error'
        const refTs = Math.max(cur.endedAt ?? 0, cur.updatedAt ?? 0, st.mtimeMs > 0 ? st.mtimeMs : 0)
        let pidAlive = cur.pidAlive
        if (!rawEnded && typeof cur.pid === 'number' && cur.pid > 0) {
          const pidKey = `${id}:${cur.pid}`
          if (deadRunPids.has(pidKey)) {
            pidAlive = false
          } else {
            pidAlive = await isPidAlive($, cur.pid)
            if (!pidAlive) deadRunPids.add(pidKey)
          }
          if (cur.pidAlive !== pidAlive) {
            noteActivityMeta(id, cur.updatedAt, { pidAlive }, { fallbackOnly: false })
            rowChanged = true
          }
        }
        if (!rawEnded && !isInactiveStatus && pidAlive === false) continue
        const inactive = rawEnded || isInactiveStatus || pidAlive === false
        if (inactive) {
          if (refTs <= 0 || now - refTs > EXT_RECENT_DONE_MS) continue
        } else if (pidAlive !== true && (refTs <= 0 || now - refTs > EXT_ACTIVE_STALE_MS)) {
          continue
        }
        candidates.push({ id, file, refTs, ended: inactive, pidAlive, changed: rowChanged })
      }
    }

    if (epoch !== discoverEpoch) return {}

    for (const [childId, info] of [...linkedChildRuns.entries()]) {
      if (!seenEntryIds.has(childId) || !activeParentTargets.has(info.targetId)) {
        linkedChildRuns.delete(childId)
      }
    }

    const active = candidates.filter(c => !c.ended).sort((a, b) => b.refTs - a.refTs).slice(0, MAX_DISCOVERED_ACTIVE)
    const done = candidates.filter(c => c.ended).sort((a, b) => b.refTs - a.refTs).slice(0, MAX_DISCOVERED_DONE)
    const keep = [...active, ...done]
    const nextIds = new Set(keep.map(c => c.id))

    for (const prevId of [...discoveredIds]) {
      if (!nextIds.has(prevId)) {
        discoveredIds.delete(prevId)
        discoveredFiles.delete(prevId)
        discoveredMeta.delete(prevId)
        if (activityOf(prevId)?.source === 'external-run') dropActivity(prevId)
        changed = true
      }
    }
    for (const act of Object.values(snapshotActivity())) {
      if (act.source === 'external-run' && !nextIds.has(act.id)) {
        dropActivity(act.id)
        changed = true
      }
    }
    for (const item of keep) {
      if (!discoveredIds.has(item.id) || item.changed) changed = true
      discoveredIds.add(item.id)
      discoveredFiles.set(item.id, item.file)
      discoveredMeta.set(item.id, { refTs: item.refTs, ended: item.ended, pidAlive: item.pidAlive })
    }

    if (changed && opts.publish !== false) {
      await publishActivity($)
      try {
        $.ui.invalidate('ui.render')
      } catch {
        // Ignore if UI invalidation is unavailable outside render host.
      }
    }
    const hasLiveLinked = [...linkedChildRuns.values()].some(info => !isEnded(info.targetId))
    if (active.length > 0 || hasLiveLinked) ensureTail($, opts.options)
    return discoveredExternalActivities()
  })()

  discoverInflight = work
  return work.finally(() => {
    if (discoverInflight === work) discoverInflight = null
  })
}

function isDiscoveredActive(id: string): boolean {
  if (!discoveredIds.has(id) || isEnded(id)) return false
  if (discoveredMeta.get(id)?.ended === true) return false
  const act = activityOf(id)
  if (act !== undefined && (act.status === 'idle' || act.status === 'error' || act.pidAlive === false)) return false
  return true
}

function collectLiveTailTargets() {
  const liveRuns = [...runs.values()].filter(r => r.ext?.file != null && !isEnded(r.ext.id))
  const liveDiscovered = [...discoveredFiles.entries()].filter(([id]) => isDiscoveredActive(id))
  const liveLinked = [...linkedChildRuns.entries()].filter(([, info]) => !isEnded(info.targetId))
  return { liveRuns, liveDiscovered, liveLinked }
}

function ensureTail($: EngineInterface, options?: PluginOptions): void {
  if (options !== undefined) tailOptions = options
  if (tailTimer !== null) return
  const timer = $.clock.every(1000, () => {
    const { liveRuns, liveDiscovered, liveLinked } = collectLiveTailTargets()
    if (liveRuns.length === 0 && liveDiscovered.length === 0 && liveLinked.length === 0) {
      timer.cancel()
      if (tailTimer === timer) tailTimer = null
      return
    }
    void Promise.all([
      ...liveRuns.map(r => tailExternal($, r, tailOptions).catch(() => undefined)),
      ...liveDiscovered.map(async ([id, file]) => {
        const updated = await tailDiscoveredRun($, id, file).catch(() => false)
        if (updated) await publishActivity($)
      }),
      ...liveLinked.map(async ([id, info]) => {
        const updated = await tailLinkedChildRun($, id, info.file, info.targetId, info.parentFile).catch(() => false)
        if (updated) await publishActivity($)
      }),
    ]).finally(() => {
      if (tailTimer !== timer) return
      const remaining = collectLiveTailTargets()
      if (
        remaining.liveRuns.length === 0 &&
        remaining.liveDiscovered.length === 0 &&
        remaining.liveLinked.length === 0
      ) {
        timer.cancel()
        tailTimer = null
      }
    })
  })
  tailTimer = timer
}

function view(run: Run) {
  return {
    runId: run.id,
    state: run.state,
    class: run.decision.class,
    worker: run.decision.worker,
    model: run.decision.model,
    effort: run.decision.effort,
    reason: run.decision.reason,
    ...(run.stub === true ? { stub: true } : {}),
    ...(run.ext === undefined ? {} : { pane: run.ext.name, host: run.ext.host, extRunId: run.ext.id }),
    ...(run.note === undefined || run.ext === undefined ? {} : { note: run.note }),
    ...(run.result === undefined ? {} : { result: run.result }),
  }
}

function snapshot() {
  return [...runs.values()].slice(-50).map(run => ({
    id: `${salt}-${run.id}`,
    worker: run.decision.worker,
    model: run.decision.model,
    effort: run.decision.effort,
    class: run.decision.class,
    state: run.state,
    task: run.task.slice(0, 80),
    ...(run.agentId ?? run.ext?.id ? { act: run.agentId ?? run.ext?.id } : {}),
  }))
}
function publish($: EngineInterface): Promise<void> {
  dirty = true
  flushing ??= (async () => {
    await Promise.resolve()
    try {
      while (dirty) {
        dirty = false
        await publishDelegations($, snapshot()).catch(() => undefined)
      }
    } finally {
      flushing = null
    }
  })()
  return flushing
}

function pinEffortToJudgeEffort(effort: RoutingPin['effort'], fallback: Effort): Effort {
  if (effort === undefined) return fallback
  if (effort === 'standard') return 'medium'
  return effort
}

function applyPinToDecision(
  decision: Decision,
  pinEntry: { key: string; pin: RoutingPin },
  available: Partial<Record<Worker, boolean>>,
): { decision: Decision; applied: boolean } {
  const { key, pin } = pinEntry
  const worker = workerForClient(pin.client)
  const isAvail = worker === 'claude-subagent' || available[worker] !== false
  if (!isAvail && pin.fallback !== 'strict') {
    return {
      decision: { ...decision, reason: `${decision.reason}, pin ${key} (${pin.client}) unavailable` },
      applied: false,
    }
  }
  const effort = pinEffortToJudgeEffort(pin.effort, decision.effort)
  if (worker === 'claude-subagent') {
    const tier: ClaudeTier = claudeTierFromModel(pin.model) ?? (decision.tier as ClaudeTier)
    const exactPair = REGISTERED_PAIRS.find(p => p.tier === tier && p.effort === effort)
      ?? REGISTERED_PAIRS.find(p => p.tier === tier)
    const finalEffort = exactPair?.effort ?? effort
    return {
      decision: {
        ...decision,
        worker: 'claude-subagent',
        tier,
        model: pin.model,
        effort: finalEffort,
        agentType: agentTypeFor(tier, finalEffort),
        reason: `${decision.reason}, pinned ${key} -> claude/${pin.model}`,
      },
      applied: true,
    }
  }
  const { agentType: _drop, ...rest } = decision
  return {
    decision: {
      ...rest,
      worker,
      tier: pin.model,
      model: pin.model,
      effort,
      reason: `${decision.reason}, pinned ${key} -> ${pin.client}/${pin.model}`,
    },
    applied: true,
  }
}

function filterChainByCrossHarness(steps: ChainStep[], routing: RoutingConfig): ChainStep[] {
  const ch = routing.crossHarness
  if (ch === undefined) return steps
  if (ch.mode === 'disabled') return steps.filter(step => step.worker === 'claude-subagent')
  if (ch.peers !== undefined && ch.peers.length > 0) {
    const allowed = new Set(ch.peers)
    return steps.filter(step => {
      if (step.worker === 'claude-subagent') return true
      const client = clientForWorker(step.worker)
      return client !== null && allowed.has(client)
    })
  }
  return steps
}

export async function delegateBatch($: EngineInterface, input: Record<string, unknown>, options: PluginOptions): Promise<string> {
  if (!delegationEnabled(options)) return 'harness_delegate batch: delegation is off (userConfig delegation).'
  const tasks = parseTasks(input.tasks)
  if (tasks.length > 0 && queue.length + tasks.length > MAX_QUEUE) return `harness_delegate batch: queue is full (${MAX_QUEUE}); wait for runs to finish.`
  if (tasks.length === 0) return 'harness_delegate batch: tasks must be a non-empty array of { task }.'
  if (tasks.length > HARD_CAP) return `harness_delegate batch: at most ${HARD_CAP} tasks per call.`
  if (tasks.length >= FAN_OUT_QUOTA_THRESHOLD) {
    const waitView = await read($, waitAtom).catch(() => null)
    if (waitView !== null || isWaiting()) {
      return `harness_delegate batch refused: model lockout active (${waitView?.text ?? 'waiting for quota/overload reset'}) for fan-out of ${tasks.length} tasks. Wait for reset, run /harness wait cancel, or split below ${FAN_OUT_QUOTA_THRESHOLD} tasks.`
    }
    const usage = await read($, usageAtom).catch(() => null)
    const hot = (usage?.limits ?? []).filter(l => l.percentUsed >= QUOTA_LIMIT_PERCENT)
    if (hot.length > 0) {
      const detail = hot
        .map(l => `${l.kind === 'five_hour' ? '5h' : l.kind === 'seven_day' ? '7d' : l.kind} ${Math.round(l.percentUsed)}%`)
        .join(', ')
      return `harness_delegate batch refused: quota near limit (${detail}) for fan-out of ${tasks.length} tasks. Reduce batch below ${FAN_OUT_QUOTA_THRESHOLD} tasks or wait for quota reset.`
    }
  }
  const requestedLimit =
    typeof input.maxConcurrency === 'number' && Number.isFinite(input.maxConcurrency) && input.maxConcurrency > 0
      ? Math.floor(input.maxConcurrency)
      : undefined
  if (requestedLimit !== undefined) activeBatchLimit = requestedLimit
  void maybeAutoOpen($, options)
  const [models, available, chains, routing] = await Promise.all([
    loadModels($),
    loadAvailable($),
    loadChains($),
    readRoutingConfig($),
  ])
  const created: Run[] = []
  for (const task of tasks) {
    const hints: Hints = {
      available,
      ...(CLASSES.includes(task.class ?? '') ? { class: task.class as JudgeClass } : {}),
      ...(task.size === 'small' || task.size === 'large' ? { size: task.size } : {}),
      ...(WORKERS.includes(task.prefer ?? '') ? { prefer: task.prefer as Worker } : {}),
    }
    const judged = judge(task.task, hints, models)
    const pinned = hints.prefer === undefined ? lookupPin(routing, judged.class, 'claude') : null
    const pinResult = pinned !== null ? applyPinToDecision(judged, pinned, available) : { decision: judged, applied: false }
    const run = newRun(task, pinResult.decision)
    if (pinResult.applied) {
      if (options.failover === true && pinned?.pin.fallback !== 'strict') {
        const rawChain = filterChainByCrossHarness(chainFor(judged.class, judged.effort, models, chains, available), routing)
        const fallbacks = rawChain.filter(step => !(step.worker === run.decision.worker && step.model === run.decision.model))
        if (fallbacks.length > 0) {
          run.rest = await usableChain($, options, fallbacks)
        }
      }
    } else if (options.failover === true && hints.prefer === undefined) {
      const rawChain = filterChainByCrossHarness(chainFor(judged.class, judged.effort, models, chains, available), routing)
      const steps = await usableChain($, options, rawChain)
      if (steps.length > 0) {
        run.decision = applyStep(judged, steps[0] as ChainStep)
        run.rest = steps.slice(1)
      }
    }
    created.push(run)
    if (run.decision.worker === 'claude-subagent') queue.push(run.id)
    else await startExternal($, run, options)
  }
  await pump($, options, requestedLimit)
  await publish($)
  return JSON.stringify({ runs: created.map(view) })
}

export async function noteTurnComplete($: EngineInterface, e: { agentId?: string; answer: string; reason: string }, options: PluginOptions): Promise<void> {
  if (e.agentId === undefined) {
    if (e.reason === 'aborted') await abortPanes($, options, false)
    return
  }
  const id = byAgent.get(e.agentId)
  const run = id === undefined ? undefined : runs.get(id)
  if (run === undefined || run.state !== 'running') return
  byAgent.delete(e.agentId)
  if (e.reason === 'answer') settleAndRecord($, run, 'done', e.answer)
  else if (options.failover === true && e.reason === 'error' && (run.used += 1, true) && await advanceRun($, run, options, `worker turn ended: ${e.reason}`)) return pump($, options).catch(() => undefined)
  else settleAndRecord($, run, 'failed', `worker turn ended: ${e.reason}`)
  await publish($)
  await watchClaudeEnd($, run, options, e.reason === 'answer', e.reason === 'answer' ? e.answer : e.reason)
  await pump($, options).catch(() => undefined)
}

export function waitWindowMs(asked: number, budgetMs: number): number {
  return Number.isFinite(budgetMs) ? Math.max(0, Math.min(asked, budgetMs - WAIT_MARGIN_MS)) : asked
}

async function pause($: EngineInterface, ms: number): Promise<void> {
  const out = await $.process.run(['sleep', String(ms / 1000)], { timeoutMs: ms + 5000 }).catch(() => null)
  if (out === null || out.exitCode !== 0) await $.clock.sleep(ms)
}

async function waitRuns($: EngineInterface, input: Record<string, unknown>, options: PluginOptions, budgetMs = Infinity): Promise<string> {
  const ids = Array.isArray(input.runIds) ? input.runIds.filter((x): x is string => typeof x === 'string') : []
  if (ids.length === 0) return 'harness_wait: runIds must be a non-empty array.'
  const lost = ids.filter(id => !runs.has(id)).map(id => ({ runId: id, state: 'lost', result: 'run perdido (reload ou expirado)' }))
  const picked = ids.map(id => runs.get(id)).filter((r): r is Run => r !== undefined)
  const asked = typeof input.timeoutMs === 'number' && input.timeoutMs > 0 ? input.timeoutMs : WAIT_DEFAULT_MS
  const pending = picked.map(r => r.done)
  const joined = input.mode === 'first' ? Promise.race(pending) : Promise.all(pending).then(() => undefined)
  if (picked.some(r => r.ext !== undefined && !finished(r))) {
    const settled = () => (input.mode === 'first' ? picked.some(finished) : picked.every(finished))
    const windowMs = waitWindowMs(asked, budgetMs)
    const startedAt = await $.clock.now()
    const remainingMs = async () => windowMs - ((await $.clock.now()) - startedAt)
    for (let waited = 0; ; waited += EXT_POLL_MS) {
      await Promise.all(picked.map(r => refreshExternal($, r, options)))
      if (settled()) break
      let left = await remainingMs()
      if (left <= 0 || waited >= windowMs) break
      if (waited % (EXT_POLL_MS * 5) === 0 && left >= MIN_PUMP_MS) {
        await pumpPanes($, options, Math.min(MAX_PUMP_MS, left))
        left = await remainingMs()
        if (left <= 0) break
      }
      await pause($, Math.min(EXT_POLL_MS, left))
    }
  } else if (pending.length > 0) await Promise.race([joined, $.clock.sleep(waitWindowMs(asked, budgetMs))])
  return JSON.stringify({
    results: [...picked.map(view), ...lost],
    pending: picked.filter(r => r.state === 'queued' || r.state === 'running').map(r => r.id),
  })
}

export function registerDelegationHooks(on: On, options: PluginOptions): void {
  on('tool.call', { tool: TOOL_WAIT }, async ($, e, next) => {
    if (e.agentId !== undefined) return { result: 'harness_wait: main session only.' }
    if (!delegationEnabled(options)) return { result: 'harness_wait: delegation is off (userConfig delegation).' }
    return { result: await waitRuns($, e as unknown as Record<string, unknown>, options, next.budget.remainingMs) }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'harness_wait failed, see the debug log.' }))
}

type SpawnE = { subagentType?: string; model?: string; prompt: string; description?: string }

const INTERNAL_HARNESS_TYPES = new Set([
  'herdr-jev:implementer',
  'herdr-jev:reviewer',
  'herdr-jev:reader',
  'herdr-jev:mechanic',
  'herdr-jev:consultant',
  'herdr-jev:codex',
])

export async function spawnWithTier<E extends SpawnE, R>(
  $: EngineInterface,
  e: E,
  next: (input: E) => Promise<R>,
  options: PluginOptions,
): Promise<R> {
  if (!delegationEnabled(options)) return next(e)
  if (ownPrompts.has(e.prompt)) return next(e)
  const rawType = (e as Record<string, unknown>).subagent_type
  const effectiveType = e.subagentType ?? (typeof rawType === 'string' ? rawType : undefined)
  if (effectiveType !== undefined && INTERNAL_HARNESS_TYPES.has(effectiveType)) return next(e)
  const normalized = effectiveType !== undefined && e.subagentType === undefined ? { ...e, subagentType: effectiveType } : e
  const [models, routing] = await Promise.all([loadModels($), readRoutingConfig($)])
  if (Object.keys(routing.pins).length > 0) {
    const byDescription = normalized.description === undefined ? null : classify(normalized.description)
    const picked = byDescription !== null && byDescription.matched ? byDescription : classify(normalized.prompt)
    const pinned = lookupPin(routing, picked.cls, 'claude')
    if (pinned !== null) {
      if (pinned.pin.client !== 'claude') {
        const eff = pinned.pin.effort === undefined ? '' : ` (${pinned.pin.effort})`
        return {
          deny: `harness delegation: ${pinned.key} is pinned to ${pinned.pin.client}/${pinned.pin.model}${eff}. Use harness_delegate instead of Agent.`,
        } as unknown as R
      }
      const tier = claudeTierFromModel(pinned.pin.model)
      if (tier !== null) {
        const effort = pinEffortToJudgeEffort(pinned.pin.effort, 'xhigh')
        const exactPair = REGISTERED_PAIRS.find(p => p.tier === tier && p.effort === effort)
          ?? REGISTERED_PAIRS.find(p => p.tier === tier)
        if (exactPair !== undefined) {
          const targetType = agentTypeFor(exactPair.tier, exactPair.effort)
          return next({ ...e, prompt: withPasso0(e.prompt), subagentType: targetType, model: exactPair.tier })
        }
      }
    }
  }
  const fix = enforceSpawn(normalized, models)
  const warnNote = fix.notes.find(n => n.startsWith('haiku-brief-warn:'))
  if (warnNote !== undefined) {
    notifyToast($, {
      source: 'delegation',
      text: `harness: ${warnNote} (Haiku perto do cliff de 100k)`,
      severity: 'warn',
      options,
    })
  }
  if (!fix.changed) return next(e)
  if (fix.subagentType !== normalized.subagentType && (!isRegisteredType(fix.subagentType) || fix.model === undefined)) {
    return { deny: `harness delegation: ${fix.notes.join('; ') || 'tier rule'} has no registered type. Use harness_delegate.` } as unknown as R
  }
  return next({ ...e, prompt: fix.prompt, subagentType: fix.subagentType, model: fix.model })
}
