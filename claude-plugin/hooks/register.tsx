import { atom, read, update } from 'claude-code'
import type { EngineInterface, PaneOpenArgs, PluginOptions, Register, Timer, TurnStepChunk, TurnStepResult } from 'claude-code'

import type {
  EvidenceEntry,
  EvidenceKind,
  HarnessCost,
  HarnessExternalRow,
  ScopeState,
  HarnessHumanAsk,
  HarnessPlan,
  HarnessReview,
  HarnessRoleTable,
  HarnessTask,
  HarnessWorkerRow,
} from '../types'
import { classifyCommand, recordTurnEditedPath, registerClaims, resetTurnEditTaints, SHOWN_WARNINGS, warningLine } from './claims'
import { checkSessionBudget, readSessionBudgetUsd, resetBudgetState } from './budget'
import { consumePostCompactCarry, handleSessionCompact, resetCompactState } from './compact'
import { configureToastPolicy, normalizeToastMode, notifyToast, resetToastPolicy } from './toast'
import { autoReview, autoRun, availableModels, cliConfig, maxWorkers, runConsultPlan, runModels, runReview, runTriage } from './cli'
import type { CliConfig, RunPort } from './cli'
import {
  agentSpec,
  cleanupAgent,
  createExternal,
  endAll,
  externalRefusal,
  externalRole,
  externalStep,
  maxMinutesOf,
  noteSpawn,
  PROGRESS_DESCRIPTION,
  progressCall,
  spawnDenial,
} from './external'
import type { AgentState, External, Ports } from './external'
import {
  approvedKey,
  baseName,
  bandState,
  buildPlan,
  countTasks,
  describeTool,
  duration,
  findTask,
  fit,
  isAllVerified,
  isRecord,
  isUnblocking,
  kindOf,
  missingRoles,
  parseSaved,
  percent,
  readyTasks,
  reviewPhrase,
  shortModel,
  summarize,
} from './plan'
import { parsePaneCommand } from './panes-core'
import { registerPrGate } from './pr-gate'
import { registerRules, rulesPromptContext } from './rules'
import {
  companyFromCwd,
  delegateBatch,
  delegationEnabled,
  noteTurnComplete,
  registerDelegationHooks,
  registerDelegationTools,
  abortPanes,
  detachPanes,
  paneCommand,
  registerJudgeAgents,
  sanitizeModel,
  spawnWithTier,
} from './delegation'
import { persistClaudeUsage } from './routing-config'
import { MOD_PANE_ID, crewModelNow, readModData, readPaneHeaderData, registerModPane } from './mod-pane'
import { notePaneGone, notePaneRender, readPlans, schedulePlanFade, visiblePlans } from './pane-plans'
import { PaneShell, TasksTab, tasksFallbackText } from './pane-tabs'
import { attentionLines, bandText, isReapedLine } from './pane-rows'
import { paneSessionStart, paneSpawned, paneToolCall, registerPaneVisual, registerProgressTool } from './pane-hooks'
import { bindTerminateContext, buildExternalPorts } from './terminate'
import {
  hideTurnCard,
  noteTurnCall,
  noteTurnSpawn,
  noteTurnTokens,
  readTurnCardView,
  renderTurnCardRow,
  resetTurnCard,
  showTurnCard,
} from './turn-card'
import { nameFor } from './identity-core'
import {
  formatAgentFinishReceipt,
  formatAgentStartReceipt,
  formatBashReceipt,
  recordEvidence,
  redactSecrets,
} from './receipts'
import { liveStep, liveToolCall, liveToolComplete, liveTurnComplete, paneWanted, registerActivity, registerStepTool } from './activity-hooks'
import { STEP_BRIEF, liveEnabled, noteSpawnMeta, parseSpawnMeta, publishActivity } from './activity'
import { arcPaneBg } from './arc-theme'
import {
  arcPromptSubmit,
  arcSessionEnd,
  arcSessionStart,
  arcToolCallFinish,
  arcToolCallStart,
  arcTurnAbort,
  arcTurnComplete,
  arcTurnStart,
  handleJevSkinCommand,
  readArcConfig,
  registerArcTranscript,
  watchMainThinking,
} from './arc-transcript'
import { improveStart, recordShadow } from './improve'
import { oddAfterPlan, oddCommand, oddStart, oddToolCall, registerOdd } from './odd'
import { proxyNote, startProxies } from './proxies'
import { failoverEnabled, failoverStep, onTurnComplete, resetFailover } from './failover'
import { cancelWait, isWaiting, resetWait } from './wait'
import { mergeReviewIds, reviewIdsKey } from './review-run'
import type { ReviewIds } from './review-run'
import type { ConsultTarget, Hue, PlanTaskInput, ReviewPhase, SavedState, TriageResult } from './plan'
import {
  addCost,
  deriveExternal,
  isReviewerResult,
  lastLineOf,
  orderedExternal,
  pruneExternal,
  recordOf,
  REVIEWER_RULE,
  runningExternal,
  stopExternal,
  usageOf,
} from './visual'
import {
  agentReason,
  DEFAULT_AGENTS,
  DEFAULT_SKILLS,
  detectDomain,
  EMPTY_SCOPE,
  filterSkillListing,
  formatDelegationRouteBlock,
  invokedSkill,
  isUsableCachedScope,
  keptRows,
  listOption,
  newReceipt,
  receiptText,
  runbookOption,
  runSkillSelect,
  runTurnRouteLate,
  scopeCacheKey,
  scopeMode,
  skillReason,
  sweepAutoStore,
  TURN_ROUTE_TIMEOUT_MS,
  withNames,
} from './scope'
import type { CachedScopeSelection, Receipt, SkillReason } from './scope'
import {
  createGate,
  exclusive,
  decideConsultTurn,
  decideReviewTurn,
  decideWorkerTurn,
  isFinalRound,
  launchAgent,
  launchConsult,
  registerKinds,
  resolveLaunch,
  snapshotHash,
} from './workers'
import type { Gate, LaunchPorts } from './workers'
import { AUTOMATIC_CONTEXT, AUTOMATIC_DISPATCH_TIMEOUT_MS, automaticCall, automaticResult, automaticSummary } from './automatic'
import type { Automatic } from './automatic'
import { beforeCommand, priorityQueue, queueCommand } from './queue'
import type { QueueRow } from './queue'

const claimLogAtom = atom({ plugin: 'herdr-jev', key: 'claimLog' } as const, [])
const claimWarningsAtom = atom({ plugin: 'herdr-jev', key: 'claimWarnings' } as const, [])
const planAtom = atom({ plugin: 'herdr-jev', key: 'plan' } as const, null)
const workersAtom = atom({ plugin: 'herdr-jev', key: 'workers' } as const, {})
const needsYouAtom = atom({ plugin: 'herdr-jev', key: 'needsYou' } as const, [])
const staleAtom = atom({ plugin: 'herdr-jev', key: 'stale' } as const, false)
const staleNoteAtom = atom({ plugin: 'herdr-jev', key: 'staleNote' } as const, null)
const jevHintAtom = atom({ plugin: 'herdr-jev', key: 'jevHint' } as const, '')
const isHiddenAtom = atom({ plugin: 'herdr-jev', key: 'isHidden' } as const, false)
const advisorModelAtom = atom({ plugin: 'herdr-jev', key: 'advisorModel' } as const, '')
const reviewAtom = atom({ plugin: 'herdr-jev', key: 'review' } as const, null)
const isReviewRunningAtom = atom({ plugin: 'herdr-jev', key: 'isReviewRunning' } as const, false)
const foldsAtom = atom({ plugin: 'herdr-jev', key: 'folds' } as const, {})
const reviewIdsAtom = atom({ plugin: 'herdr-jev', key: 'reviewIds' } as const, {})
const scopeAtom = atom({ plugin: 'herdr-jev', key: 'scope' } as const, EMPTY_SCOPE as ScopeState)
const usageAtom = atom({ plugin: 'herdr-jev', key: 'usage' } as const, null)
const externalAtom = atom({ plugin: 'herdr-jev', key: 'external' } as const, {})
const costsAtom = atom({ plugin: 'herdr-jev', key: 'costs' } as const, {})
const waitAtom = atom({ plugin: 'herdr-jev', key: 'wait' } as const, null)
const automaticAtom = atom({ plugin: 'herdr-jev', key: 'automatic' } as const, null)
const automaticPromptsAtom = atom({ plugin: 'herdr-jev', key: 'automaticPrompts' } as const, [])
const permissionModeAtom = atom({ plugin: 'herdr-jev', key: 'permissionMode' } as const, '')
const evidenceAtom = atom({ plugin: 'herdr-jev', key: 'evidence' } as const, [] as EvidenceEntry[])
const selectedEvidenceIdAtom = atom({ plugin: 'herdr-jev', key: 'selectedEvidenceId' } as const, null as string | null)
const rosterIdsAtom = atom({ plugin: 'herdr-jev', key: 'rosterIds' } as const, {}, { shape: 'roster-1' })
const activityAtom = atom({ plugin: 'herdr-jev', key: 'activity' } as const, {}, { shape: 'activity-1' })
const jevTabAtom = atom({ plugin: 'herdr-jev', key: 'jevTab' } as const, 'agents')

type SpawnReceiptMeta = { name: string; cli: string; model: string | null; startedAt: number }
const spawnReceipts = new Map<string, SpawnReceiptMeta>()
let evidenceSeq = 0

function usageTotal(usage: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | null | undefined): number {
  if (usage === null || usage === undefined) return 0
  return (usage.input_tokens || 0) + (usage.output_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
}

async function* watchMainTokens(
  source: AsyncGenerator<TurnStepChunk, TurnStepResult>,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  let sawStop = false
  for (;;) {
    const step = await source.next()
    if (step.done) {
      if (!sawStop) noteTurnTokens(usageTotal(step.value.usage))
      return step.value
    }
    if (step.value.kind === 'stop' && step.value.usage !== null) {
      sawStop = true
      noteTurnTokens(usageTotal(step.value.usage))
    }
    yield step.value
  }
}

const TAINT_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

function maybeCheckSessionBudget($: EngineInterface, options: PluginOptions, spendUsd: number | undefined): void {
  const budgetUsd = readSessionBudgetUsd(options)
  if (budgetUsd <= 0 || typeof spendUsd !== 'number' || !Number.isFinite(spendUsd) || spendUsd < 0) return
  checkSessionBudget($, spendUsd, budgetUsd, undefined, {
    mode: normalizeToastMode(options.toastMode),
  })
}

const TOOL_PLAN = 'mcp__herdr-jev__harness_plan'
const TOOL_RUN = 'mcp__herdr-jev__harness_run'
const TOOL_STATUS = 'mcp__herdr-jev__harness_status'
const TOOL_COLLECT = /^mcp__herdr-jev__harness_collect$/
const TOOL_DELEGATE = /^mcp__herdr-jev__harness_delegate$/
const TOOL_CODEX_PROGRESS = /^mcp__herdr-jev__codex_progress$/

const ACTIVE_STATUS = ['pending', 'running', 'waiting', 'idle']
const RESTARTABLE: readonly HarnessTask['state'][] = ['proposed', 'failed', 'needs_you']
const MAX_TASKS = 30
const HIDE_AFTER_MS = 20000
const STALE_LIST_NOTE = 'agent list unavailable'

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    objective: { type: 'string', description: 'The goal the tasks add up to.' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          deps: { type: 'array', items: { type: 'string' }, description: 'Titles or ids of tasks this one waits for.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Paths this task owns.' },
          checks: { type: 'array', items: { type: 'string' }, description: 'Acceptance checks to run.' },
          role: { type: 'string', description: 'Optional role hint: reader, mechanic, implementer or advisor.' },
        },
        required: ['title'],
      },
    },
  },
  required: ['objective', 'tasks'],
}

const RUN_SCHEMA = {
  type: 'object',
  properties: {
    taskId: { type: 'string', description: 'Task id or title. Omit to run every ready proposed task.' },
  },
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((one): one is string => typeof one === 'string' && one.trim().length > 0)
    : []
}

function parsePlanInput(
  input: Readonly<Record<string, unknown>>,
): { objective: string; tasks: PlanTaskInput[] } | string {
  const objective = typeof input.objective === 'string' ? input.objective.trim() : ''
  if (objective.length === 0) return 'harness_plan needs a non-empty objective.'
  if (!Array.isArray(input.tasks) || input.tasks.length === 0) return 'harness_plan needs at least one task.'

  const tasks: PlanTaskInput[] = []
  for (const raw of input.tasks.slice(0, MAX_TASKS)) {
    if (!isRecord(raw) || typeof raw.title !== 'string' || raw.title.trim().length === 0) {
      return 'every task needs a title.'
    }
    tasks.push({
      title: raw.title.trim(),
      deps: stringList(raw.deps),
      paths: stringList(raw.paths),
      checks: stringList(raw.checks),
      role: typeof raw.role === 'string' ? raw.role : undefined,
    })
  }
  return { objective, tasks }
}


async function attempt(label: string, $: EngineInterface, work: () => Promise<unknown>): Promise<void> {
  try {
    await work()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    $.ui.log(`harness: ${label} failed: ${message.slice(0, 160)}`, { to: 'debug' })
  }
}

async function safeStoreWrite($: EngineInterface, key: string, value: unknown): Promise<boolean> {
  try {
    await $.store.set(key, value)
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    $.ui.log(`harness: store write failed (${key}): ${message.slice(0, 160)}`, { to: 'debug' })
    return false
  }
}

async function storeKey($: EngineInterface, cwd: string): Promise<string> {
  return `state:${await $.session.id()}:${cwd}`
}

const runPort =
  ($: EngineInterface): RunPort =>
  (argv, init) =>
    $.process.run(argv, init)

const launchPorts = ($: EngineInterface): LaunchPorts => ({
  spawn: args => $.agent.spawn(args),
  register: spec => $.agent.register(spec),
  run: (argv, init) => $.process.run(argv, init),
})

function externalPorts($: EngineInterface, sessionId?: string): Ports {
  return buildExternalPorts($, sessionId)
}

async function registerCodexAgent($: EngineInterface, external: External, options: PluginOptions): Promise<void> {
  if (options.codex !== true) return
  try {
    external.progressTool = (await $.tool.register({ name: 'codex_progress', description: PROGRESS_DESCRIPTION })).tool
  } catch {
    external.progressTool = ''
  }
  if (external.progressTool === '') return
  await $.agent.register(agentSpec(external.progressTool))
  external.agentRegistered = true
}

async function syncExternal(
  $: EngineInterface,
  ports: Ports,
  agentId: string,
  startedAt: number,
  blocks: ReadonlyMap<number, string>,
): Promise<void> {
  const state = await ports.loadState(agentId)
  if (state === null) return
  const order = [...blocks.keys()].sort((a, b) => a - b)
  const streamed = state.run === null ? order.slice(0, -1) : order
  const line = lastLineOf(streamed.map(index => blocks.get(index) ?? '').join('\n'))
  const now = await $.clock.now()
  const prev = (await read($, externalAtom))[agentId]
  const row = deriveExternal(prev, agentId, state, startedAt, now, line)
  if (row === null) return
  await update($, externalAtom, rows => pruneExternal({ ...rows, [agentId]: row }))
}

async function* watchStep(
  $: EngineInterface,
  agentId: string,
  ports: Ports | null,
  source: AsyncGenerator<TurnStepChunk, TurnStepResult>,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  let startedAt = 0
  try {
    startedAt = await $.clock.now()
  } catch {
    startedAt = 0
  }
  const blocks = new Map<number, string>()
  let isDone = false
  try {
    for (;;) {
      const step = await source.next()
      if (step.done) {
        isDone = true
        return step.value
      }
      const chunk = step.value
      if (ports !== null && (chunk.kind === 'text' || chunk.kind === 'thinking')) {
        blocks.set(chunk.index, `${blocks.get(chunk.index) ?? ''}${chunk.text}`)
      }
      if (chunk.kind === 'stop' && chunk.usage !== null) {
        const used = chunk.usage
        await attempt('worker cost', $, () =>
          update($, costsAtom, costs => ({ ...costs, [agentId]: addCost(costs[agentId], used) })),
        )
      }
      yield chunk
    }
  } finally {
    if (!isDone) await source.return(undefined as never).catch(() => undefined)
    if (ports !== null) await attempt('external row', $, () => syncExternal($, ports, agentId, startedAt, blocks))
  }
}

async function liveUsage($: EngineInterface) {
  const stored = await read($, usageAtom)
  if (stored !== null) return stored
  try {
    const now = await $.session.usage()
    return usageOf(now.context, now.rateLimits)
  } catch {
    return null
  }
}

async function save($: EngineInterface, cwd: string): Promise<void> {
  try {
    const key = await storeKey($, cwd)
    const plan = await read($, planAtom)
    if (plan === null) {
      await $.store.delete(key)
      return
    }
    const saved: SavedState = {
      plan,
      workers: await read($, workersAtom),
      needsYou: await read($, needsYouAtom),
    }
    await safeStoreWrite($, key, saved)
  } catch {
    return
  }
}

async function load($: EngineInterface, cwd: string): Promise<SavedState | null> {
  try {
    return parseSaved(await $.store.get(await storeKey($, cwd)))
  } catch {
    return null
  }
}

async function patchTask(
  $: EngineInterface,
  id: string,
  change: (task: HarnessTask) => HarnessTask,
): Promise<void> {
  await update($, planAtom, plan =>
    plan === null
      ? plan
      : { ...plan, tasks: plan.tasks.map(task => (task.id === id ? change(task) : task)) },
  )
}

async function claimTask(
  $: EngineInterface,
  id: string,
  can: (task: HarnessTask) => boolean,
  change: (task: HarnessTask) => HarnessTask,
): Promise<boolean> {
  let claimed = false
  await update($, planAtom, plan => {
    claimed = false
    if (plan === null) return plan
    return {
      ...plan,
      tasks: plan.tasks.map(task => {
        if (task.id !== id || !can(task)) return task
        claimed = true
        return change(task)
      }),
    }
  })
  return claimed
}

async function setWorker($: EngineInterface, row: HarnessWorkerRow): Promise<void> {
  await update($, workersAtom, workers => ({ ...workers, [row.agentId]: row }))
}

async function dropWorker($: EngineInterface, agentId: string): Promise<void> {
  await update($, workersAtom, workers => {
    const { [agentId]: _gone, ...rest } = workers
    return rest
  })
}

async function addAsk($: EngineInterface, ask: HarnessHumanAsk): Promise<void> {
  await update($, needsYouAtom, asks => [...asks.filter(one => one.taskId !== ask.taskId), ask])
}

async function clearAsks($: EngineInterface, taskId: string): Promise<void> {
  await update($, needsYouAtom, asks => asks.filter(one => one.taskId !== taskId))
}

async function setReview($: EngineInterface, review: HarnessReview | null): Promise<void> {
  await update($, reviewAtom, () => review)
}

async function setStale($: EngineInterface, note: string | null): Promise<void> {
  await update($, staleAtom, () => note !== null)
  await update($, staleNoteAtom, () => note)
}

function phase(review: HarnessReview | null): ReviewPhase {
  return review === null ? null : { isOk: review.ok, status: review.status, isTimedOut: review.isTimedOut === true }
}

type RunContext = {
  cwd: string
  maxWorkers: number
  gate: Gate
  taskId?: string
}

type StartResult = { text: string; started: boolean }

async function startTask(
  $: EngineInterface,
  plan: HarnessPlan,
  task: HarnessTask,
  ctx: RunContext,
  now: number,
): Promise<StartResult> {
  const kind = kindOf(task)
  if (kind === null) return { text: `${task.id} has no worker role.`, started: false }

  const target = resolveLaunch(plan, task, kind)
  if (!target.ok) return { text: `${task.id} not started: ${target.reason}.`, started: false }

  const claimed = await claimTask(
    $,
    task.id,
    current => RESTARTABLE.includes(current.state),
    current => ({
      ...current,
      state: 'running',
      startedAt: now,
      endedAt: undefined,
      verdict: undefined,
      note: undefined,
      agentId: undefined,
      reviewAgentId: undefined,
      reviewStarting: undefined,
      lastTool: undefined,
      toolCount: 0,
    }),
  )

  if (!claimed) {
    const live = (await read($, planAtom))?.tasks.find(one => one.id === task.id)
    const agent = live?.agentId === undefined ? '' : ` as agent ${live.agentId}`
    return { text: `${task.id} already ${live?.state ?? 'claimed'}${agent}.`, started: false }
  }

  await clearAsks($, task.id)
  const fresh = (await read($, planAtom)) ?? plan
  const current = fresh.tasks.find(one => one.id === task.id) ?? task
  const outcome = await launchAgent(launchPorts($), ctx.gate, fresh, current, kind, ctx.cwd)

  if (!outcome.ok) {
    await patchTask($, task.id, current => ({
      ...current,
      state: 'proposed',
      startedAt: undefined,
      endedAt: undefined,
      note: `spawn refused: ${outcome.reason}`,
    }))
    notifyToast($, {
      source: 'plan',
      text: `harness: could not start "${fit(task.title, 40)}"`,
      severity: 'error',
    })
    return { text: `${task.id} not started: ${outcome.reason}.`, started: false }
  }

  const activeTarget = resolveLaunch(fresh, current, kind)
  await patchTask($, task.id, current => ({ ...current, agentId: outcome.agentId }))
  await setWorker($, {
    taskId: task.id,
    agentId: outcome.agentId,
    role: task.role,
    writes: task.writes,
    model: activeTarget.ok ? activeTarget.cliModel : target.cliModel,
    lastTool: null,
    toolCount: 0,
    startedAt: now,
  })
  return { text: `${task.id} started as ${kind} agent ${outcome.agentId}.`, started: true }
}

async function startReviewer(
  $: EngineInterface,
  gate: Gate,
  plan: HarnessPlan,
  task: HarnessTask,
  cwd: string,
  now: number,
): Promise<string> {
  const target = resolveLaunch(plan, task, 'reviewer')
  if (!target.ok) {
    await patchTask($, task.id, current => ({ ...current, note: `reviewer not started: ${target.reason}` }))
    notifyToast($, {
      source: 'plan',
      text: `harness: reviewer for "${fit(task.title, 40)}" did not start`,
      severity: 'warn',
    })
    return `${task.id} reviewer not started: ${target.reason}.`
  }

  const claimed = await claimTask(
    $,
    task.id,
    current =>
      current.state === 'review' && current.reviewAgentId === undefined && current.reviewStarting !== true,
    current => ({ ...current, reviewStarting: true }),
  )
  if (!claimed) return `${task.id} review is already starting or running.`

  const live = (await read($, planAtom)) ?? plan
  const current = live.tasks.find(one => one.id === task.id) ?? task
  const reviewedHash = await snapshotHash(launchPorts($).run, cwd)
  const outcome = await launchAgent(launchPorts($), gate, live, current, 'reviewer', cwd, current.report, {
    previousFindings: current.reviewReport,
    finalRound: isFinalRound(live, now),
    since: current.reviewedHash,
    snapshot: reviewedHash,
  })

  if (!outcome.ok) {
    await patchTask($, task.id, one => ({
      ...one,
      reviewStarting: undefined,
      note: `reviewer not started: ${outcome.reason}`,
    }))
    notifyToast($, {
      source: 'plan',
      text: `harness: reviewer for "${fit(task.title, 40)}" did not start`,
      severity: 'warn',
    })
    return `${task.id} reviewer not started: ${outcome.reason}.`
  }

  await patchTask($, task.id, one => ({
    ...one,
    reviewAgentId: outcome.agentId,
    reviewStarting: undefined,
    reviewedHash,
    note: undefined,
  }))
  await setWorker($, {
    taskId: task.id,
    agentId: outcome.agentId,
    role: 'reviewer',
    writes: false,
    model: task.reviewModel,
    lastTool: null,
    toolCount: 0,
    startedAt: now,
  })
  return `${task.id} review started as reviewer agent ${outcome.agentId}.`
}

async function rerunReview(
  $: EngineInterface,
  plan: HarnessPlan,
  task: HarnessTask,
  ctx: RunContext,
  now: number,
): Promise<string> {
  const moved = await claimTask(
    $,
    task.id,
    current => current.state === 'needs_you' && current.reviewAgentId !== undefined,
    current => ({
      ...current,
      state: 'review',
      note: undefined,
      verdict: undefined,
      endedAt: undefined,
      reviewAgentId: undefined,
      reviewStarting: undefined,
    }),
  )
  if (!moved) return `${task.id} is no longer waiting on a review answer.`

  await clearAsks($, task.id)
  const fresh = (await read($, planAtom)) ?? plan
  const current = fresh.tasks.find(one => one.id === task.id) ?? task
  return startReviewer($, ctx.gate, fresh, current, ctx.cwd, now)
}

async function runTasks($: EngineInterface, ctx: RunContext): Promise<string> {
  const automatic = await read($, automaticAtom)
  if (automatic !== null && !['direct', 'verified', 'failed'].includes(automatic.state)) {
    return `Automatic delegation ${automatic.state}; use harness_status and harness_collect before starting plan workers.`
  }
  const plan = await read($, planAtom)
  if (plan === null) return 'No plan yet. Call harness_plan first.'

  const now = await $.clock.now()
  const lines: string[] = []

  if (ctx.taskId !== undefined) {
    const task = findTask(plan, ctx.taskId)
    if (task === undefined) return `Unknown task ${ctx.taskId}.`

    if (task.consult?.state === 'running') {
      return `${task.id} waits for its read-only consult${task.consult.agentId === undefined ? '' : ` (agent ${task.consult.agentId})`}; read the recommendation with harness_status, then decide.`
    }
    if (task.role === 'advisor') {
      if (task.state === 'done') return `${task.id} already done.`
      await patchTask($, task.id, current => ({ ...current, state: 'done', endedAt: now }))
      return `${task.id} stays with the advisor session and is now marked done.`
    }
    if (task.state === 'running' && task.agentId !== undefined) {
      return `${task.id} already running as agent ${task.agentId}.`
    }
    if (task.state === 'review' && task.reviewAgentId !== undefined) {
      return `${task.id} already in review as agent ${task.reviewAgentId}.`
    }
    if (task.state === 'needs_you' && task.reviewAgentId !== undefined) {
      return rerunReview($, plan, task, ctx, now)
    }
    if (task.state === 'review') return startReviewer($, ctx.gate, plan, task, ctx.cwd, now)
    if (task.state === 'approved') {
      return `${task.id} is approved by the reviewer and waits for the harness review (Refresh review in the pane).`
    }
    if (task.state === 'verified' || task.state === 'done') return `${task.id} already ${task.state}.`
    if (task.state === 'running') return `${task.id} is starting.`

    const open = new Set(plan.tasks.filter(isUnblocking).map(one => one.id))
    const waiting = task.deps.filter(dep => !open.has(dep))
    if (waiting.length > 0) return `${task.id} waits for ${waiting.join(', ')}.`

    const busy = plan.tasks.filter(one => one.state === 'running').length
    if (busy >= ctx.maxWorkers) return `Worker limit ${ctx.maxWorkers} reached.`

    return (await startTask($, plan, task, ctx, now)).text
  }

  const pending = plan.tasks.filter(task => task.state === 'review' && task.reviewAgentId === undefined)
  for (const task of pending) lines.push(await startReviewer($, ctx.gate, plan, task, ctx.cwd, now))

  const busy = plan.tasks.filter(task => task.state === 'running').length
  const slots = Math.max(0, ctx.maxWorkers - busy)
  for (const task of readyTasks(plan)) {
    const live = (await read($, planAtom)) ?? plan
    if (live.tasks.filter(one => one.state === 'running').length >= ctx.maxWorkers) break
    lines.push((await startTask($, live, task, ctx, now)).text)
  }

  if (lines.length > 0) return lines.join('\n')
  if (slots === 0) return `Worker limit ${ctx.maxWorkers} reached; nothing started.`
  const waiting = plan.tasks.filter(task => task.state === 'proposed').length
  return `Nothing ready to start (${waiting} proposed task${waiting === 1 ? '' : 's'} waiting on dependencies).`
}

type TurnOutcome = {
  toast: string | null
  allVerified: boolean
  settled: boolean
}

const SETTLING: readonly HarnessTask['state'][] = ['done', 'approved', 'verified', 'failed', 'needs_you']

async function onWorkerTurnComplete(
  $: EngineInterface,
  gate: Gate,
  turn: { agentId: string; answer: string; reason: string },
  cwd: string,
): Promise<TurnOutcome> {
  const idle: TurnOutcome = { toast: null, allVerified: false, settled: false }
  const plan = await read($, planAtom)
  if (plan === null) return idle

  const consulted = plan.tasks.find(one => one.consult?.state === 'running' && one.consult.agentId === turn.agentId)
  if (consulted !== undefined) return finishConsult($, consulted, turn, cwd)

  const task = plan.tasks.find(one => one.agentId === turn.agentId || one.reviewAgentId === turn.agentId)
  if (task === undefined) return idle

  const now = await $.clock.now()
  const isReview = task.reviewAgentId === turn.agentId && task.state === 'review'
  const isWork = task.agentId === turn.agentId && task.state === 'running'
  if (!isReview && !isWork) return idle

  const move = isReview ? decideReviewTurn(task, turn) : decideWorkerTurn(task, turn)
  const moved = await claimTask(
    $,
    task.id,
    current => current.state === (isReview ? 'review' : 'running'),
    current => ({
      ...current,
      state: move.state,
      note: move.note,
      verdict: move.verdict ?? current.verdict,
      report: move.report ?? current.report,
      reviewReport: isReview ? move.reviewReport : current.reviewReport,
      rejections: move.rejections ?? current.rejections,
      escalated: move.escalated ?? current.escalated,
      endedAt: move.isEnded ? now : undefined,
      reviewStarting: undefined,
    }),
  )
  if (!moved) return idle

  await dropWorker($, turn.agentId)

  if (isReview || move.isEnded) {
    const taskKind = kindOf(task)
    const targetKind = isReview ? 'reviewer' : taskKind
    const activeTarget = targetKind !== null ? resolveLaunch(plan, task, targetKind) : { ok: false as const, reason: 'no worker role' }
    const rawEffort = activeTarget.ok ? (activeTarget.effort ?? 'standard') : (task.effort ?? 'standard')
    const validEffort = (['low', 'standard', 'medium', 'high', 'xhigh', 'max', 'none'] as const).includes(rawEffort as 'high')
      ? rawEffort
      : 'standard'
    const rawModel = activeTarget.ok ? activeTarget.cliModel : (task.model ?? 'claude-haiku-5-5')
    const reviewerVerdict = isReview
      ? (move.verdict === 'APPROVE' ? 'APPROVE' : move.verdict === 'CHANGES_REQUIRED' ? 'CHANGES_REQUIRED' : move.state === 'needs_you' ? 'NEEDS_YOU' : 'ERROR')
      : (move.state === 'needs_you' ? 'NEEDS_YOU' : move.state === 'failed' ? 'ERROR' : 'NONE')
    const retries = move.rejections ?? task.rejections ?? 0
    const escalated = Boolean(move.escalated ?? task.escalated)
    const telemetryPayload = {
      delegation_id: task.id.replace(/[^A-Za-z0-9._:-]/g, '_') || 'task',
      client: 'claude',
      company: companyFromCwd(cwd),
      task_type: task.role === 'reader' ? (task.writes ? 'mechanical' : 'reading') : 'feature',
      brief_input_tokens: Math.ceil((task.title.length + (move.report ?? task.report ?? '').length) / 4),
      role: isReview ? 'reviewer' : 'executor',
      model: sanitizeModel(rawModel),
      effort: validEffort,
      reviewer_verdict: reviewerVerdict,
      retry_count: retries,
      escalated,
      latency_ms: task.startedAt !== undefined ? Math.max(0, now - task.startedAt) : 0,
    }
    void $.process
      .run(['ai-harness', 'delegation-telemetry-record', '--cwd', cwd, '--payload-json', JSON.stringify(telemetryPayload)], {
        cwd,
        timeoutMs: 3000,
      })
      .catch(() => {})
  }

  if (move.question !== undefined) {
    await addAsk($, { id: `${task.id}:ask`, taskId: task.id, question: move.question, at: now })
  }

  if (move.startReview) {
    const fresh = await read($, planAtom)
    const current = fresh?.tasks.find(one => one.id === task.id) ?? task
    await startReviewer($, gate, fresh ?? plan, current, cwd, now)
  }

  const after = await read($, planAtom)
  return {
    toast: move.toast ?? null,
    allVerified: after !== null && isAllVerified(after),
    settled: SETTLING.includes(move.state),
  }
}

async function finishConsult(
  $: EngineInterface,
  task: HarnessTask,
  turn: { agentId: string; answer: string; reason: string },
  cwd: string,
): Promise<TurnOutcome> {
  const move = decideConsultTurn(turn)
  const moved = await claimTask(
    $,
    task.id,
    current => current.consult?.state === 'running' && current.consult.agentId === turn.agentId,
    current => (current.consult === undefined ? current : { ...current, consult: { ...current.consult, ...move } }),
  )
  await dropWorker($, turn.agentId)
  if (!moved) return { toast: null, allVerified: false, settled: false }
  const consultModel = sanitizeModel(task.consult?.cliModel ?? task.consult?.model ?? 'unknown')
  const rawEffort = task.consult?.effort ?? 'high'
  const validEffort = (['low', 'standard', 'medium', 'high', 'xhigh', 'max', 'none'] as const).includes(rawEffort as 'high')
    ? rawEffort
    : 'high'
  const consultPayload = {
    delegation_id: `consult-${task.id}`.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 128) || 'consult',
    client: 'claude',
    company: companyFromCwd(cwd),
    task_type: 'architecture',
    brief_input_tokens: Math.ceil((task.title.length + turn.answer.length) / 4),
    role: 'consult',
    model: consultModel,
    effort: validEffort,
    reviewer_verdict: move.state === 'done' ? 'NONE' : 'ERROR',
    retry_count: 0,
    escalated: false,
    latency_ms: 0,
  }
  void $.process
    .run(['ai-harness', 'delegation-telemetry-record', '--cwd', cwd, '--payload-json', JSON.stringify(consultPayload)], {
      cwd,
      timeoutMs: 3000,
    })
    .catch(() => {})
  const label = fit(task.title, 40)
  return {
    toast: move.state === 'done'
      ? `harness: consult ready for "${label}"; read it with harness_status and decide`
      : `harness: consult for "${label}" failed (${move.note ?? 'unknown'})`,
    allVerified: false,
    settled: false,
  }
}

async function resolveConsults(
  run: RunPort,
  config: CliConfig,
  tasks: readonly HarnessTask[],
  triages: readonly (TriageResult | null)[],
  roles: HarnessRoleTable | null,
  sessionModel: string,
): Promise<{ targets: Map<string, ConsultTarget>; failures: string[] }> {
  const targets = new Map<string, ConsultTarget>()
  const failures: string[] = []
  if (sessionModel.length === 0) return { targets, failures }
  const available = availableModels(sessionModel, roles)
  const complexities = [...new Set(triages.flatMap(triage => (triage === null ? [] : [triage.complexity])))]
  const answers = new Map(
    await Promise.all(
      complexities.map(async complexity => {
        const answer = await runConsultPlan(run, config, { model: sessionModel, complexity, availableModels: available })
        if (!answer.ok) failures.push(answer.reason)
        return [complexity, answer.ok ? answer.value : null] as const
      }),
    ),
  )
  tasks.forEach((task, index) => {
    const complexity = triages[index]?.complexity
    const target = complexity === undefined ? null : (answers.get(complexity) ?? null)
    if (target !== null) targets.set(task.id, target)
  })
  return { targets, failures }
}

async function startConsults($: EngineInterface, gate: Gate, cwd: string): Promise<string[]> {
  const plan = await read($, planAtom)
  if (plan === null) return []
  const lines: string[] = []
  for (const task of plan.tasks) {
    const consult = task.consult
    if (consult === undefined || consult.state !== 'running' || consult.agentId !== undefined) continue
    const outcome = await launchConsult(launchPorts($), gate, plan, task, consult, cwd)
    const now = await $.clock.now()
    if (!outcome.ok) {
      await patchTask($, task.id, current =>
        current.consult === undefined ? current : { ...current, consult: { ...current.consult, state: 'failed', note: `consult not started: ${outcome.reason}` } },
      )
      lines.push(`${task.id} consult not started: ${outcome.reason}.`)
      continue
    }
    await patchTask($, task.id, current =>
      current.consult === undefined ? current : { ...current, consult: { ...current.consult, agentId: outcome.agentId } },
    )
    await setWorker($, {
      taskId: task.id,
      agentId: outcome.agentId,
      role: 'advisor',
      writes: false,
      model: consult.model,
      lastTool: null,
      toolCount: 0,
      startedAt: now,
    })
    lines.push(`${task.id} read-only consult started on ${consult.model} as agent ${outcome.agentId}; it does not start until you decide with harness_run.`)
  }
  return lines
}

async function noteToolCall($: EngineInterface, agentId: string, summary: string): Promise<void> {
  const row = (await read($, workersAtom))[agentId]
  if (row === undefined) return

  await update($, workersAtom, workers => {
    const live = workers[agentId]
    return live === undefined
      ? workers
      : { ...workers, [agentId]: { ...live, lastTool: summary, toolCount: live.toolCount + 1 } }
  })
  await patchTask($, row.taskId, task =>
    task.agentId === agentId || task.reviewAgentId === agentId
      ? { ...task, lastTool: summary, toolCount: task.toolCount + 1 }
      : task,
  )
}

async function reconcile($: EngineInterface, cwd: string): Promise<void> {
  const live = await read($, planAtom)
  const saved = live === null ? await load($, cwd) : null
  const plan = live ?? saved?.plan ?? null
  if (plan === null) return

  const asks = saved?.needsYou ?? (await read($, needsYouAtom))
  const workers = saved?.workers ?? (await read($, workersAtom))

  let listed: { id: string; status: string }[] = []
  let listFailed = false
  try {
    listed = (await $.agent.list()).map(one => ({ id: one.id, status: one.status }))
  } catch {
    listFailed = true
  }

  if (listFailed) {
    await update($, planAtom, () => plan)
    await update($, workersAtom, () => workers)
    await update($, needsYouAtom, () => asks)
    await setStale($, `${STALE_LIST_NOTE}: worker states were kept as saved and are not verified`)
    return
  }

  const status = new Map(listed.map(one => [one.id, one.status]))
  const active = (id: string | undefined): boolean => {
    const found = id === undefined ? undefined : status.get(id)
    return found !== undefined && ACTIVE_STATUS.includes(found)
  }
  const completed = (id: string | undefined): boolean => id !== undefined && status.get(id) === 'completed'
  const now = await $.clock.now()
  const added: HarnessHumanAsk[] = []

  const tasks: HarnessTask[] = plan.tasks.map(original => {
    const task = original.consult?.state === 'running' && !active(original.consult.agentId)
      ? {
          ...original,
          consult: {
            ...original.consult,
            state: 'failed' as const,
            note: completed(original.consult.agentId)
              ? 'consult finished while the mod was not listening; its recommendation was not captured'
              : 'consult agent is gone',
          },
        }
      : original
    if (task.state === 'running' && !active(task.agentId)) {
      if (completed(task.agentId)) {
        const note = 'worker finished while the mod was not listening; check its result'
        added.push({ id: `${task.id}:ask`, taskId: task.id, question: `${task.title}: ${note}`, at: now })
        return { ...task, state: 'needs_you', note }
      }
      return {
        ...task,
        state: 'proposed',
        agentId: undefined,
        startedAt: undefined,
        lastTool: undefined,
        toolCount: 0,
      }
    }
    if (task.state === 'review' && !active(task.reviewAgentId)) {
      if (completed(task.reviewAgentId)) {
        const note = 'reviewer finished while the mod was not listening; check its verdict'
        added.push({ id: `${task.id}:ask`, taskId: task.id, question: `${task.title}: ${note}`, at: now })
        return { ...task, state: 'needs_you', note, reviewStarting: undefined }
      }
      return { ...task, reviewAgentId: undefined, reviewStarting: undefined }
    }
    return task
  })

  const restored: HarnessPlan = { ...plan, tasks }
  const kept = Object.fromEntries(Object.entries(workers).filter(([id]) => active(id)))

  await update($, planAtom, () => restored)
  await update($, workersAtom, () => kept)
  await update($, needsYouAtom, () => [...asks, ...added])
  if (isAllVerified(restored)) await update($, isHiddenAtom, () => true)
  const staleNote = await read($, staleNoteAtom)
  if (typeof staleNote === 'string' && staleNote.startsWith(STALE_LIST_NOTE)) await setStale($, null)
}

async function registerAtStart(
  $: EngineInterface,
  options: PluginOptions,
  gate: Gate,
  cwd: string,
): Promise<void> {
  const models = await runModels(runPort($), cliConfig(options, cwd))
  if (!models.ok) {
    $.ui.log(`harness: agent types not registered at start: ${models.reason}`, { to: 'debug' })
    return
  }
  await registerKinds(launchPorts($), gate, models.value)
}

type ScopeRuntime = {
  receipt: Receipt
  pending: Promise<void> | null
  warned: Set<string>
  lastQuery: string
  lastCwd: string
  skipCacheAfterClear: boolean
  swept: boolean
}

async function readScopeContext(
  $: EngineInterface,
  cwd: string,
): Promise<{ domain: string | null; manifestSig: string; ledgerMtimeMs: number }> {
  const domain = detectDomain(cwd)
  const [rawHome, rawStateDir] = await Promise.all([
    $.env.get('HOME').catch(() => undefined),
    $.env.get('AI_HARNESS_STATE_DIR').catch(() => undefined),
  ])
  const home = typeof rawHome === 'string' && rawHome.trim().length > 0 ? rawHome.trim() : ''
  const stateDir =
    typeof rawStateDir === 'string' && rawStateDir.trim().length > 0
      ? rawStateDir.trim()
      : home.length > 0
        ? `${home}/.local/state/ai-harness`
        : ''

  let manifestSig = 'none'
  if (home.length > 0) {
    const genRaw = await $.fs.read(`${home}/.local/share/ai-harness/generated/generation.json`).catch(() => null)
    if (typeof genRaw === 'string' && genRaw.trim().length > 0) {
      try {
        const parsed = JSON.parse(genRaw) as unknown
        if (isRecord(parsed) && typeof parsed.generationId === 'string' && parsed.generationId.length > 0) {
          manifestSig = parsed.generationId
        }
      } catch {}
    }
    if (manifestSig === 'none') {
      const st = await $.fs.stat(`${home}/.local/share/ai-harness/generated/claude/manifest.json`).catch(() => null)
      if (st !== null && typeof st.mtimeMs === 'number') {
        manifestSig = `mtime:${st.mtimeMs}`
      }
    }
  }

  let ledgerMtimeMs = 0
  if (stateDir.length > 0) {
    const ledgerStat = await $.fs.stat(`${stateDir}/skill-catalog/ledger.jsonl`).catch(() => null)
    if (ledgerStat !== null && typeof ledgerStat.mtimeMs === 'number') {
      ledgerMtimeMs = ledgerStat.mtimeMs
    }
  }

  return { domain, manifestSig, ledgerMtimeMs }
}

function refreshScope(
  $: EngineInterface,
  options: PluginOptions,
  runtime: ScopeRuntime,
  cwd: string,
  query: string,
): Promise<void> {
  if (scopeMode(options) === 'off') return Promise.resolve()
  runtime.lastQuery = query
  runtime.lastCwd = cwd
  const runbook = runbookOption(options)
  const work = (async () => {
    const startedPromise = $.clock.now().catch(() => 0)
    const ctxPromise = readScopeContext($, cwd)
    $.ui.log(`scope: skill-select start (query="${fit(query, 60)}")`, { to: 'debug' })
    const selectPromise = runSkillSelect(runPort($), cwd, query, runbook)
    const [startedAt, ctx, ran] = await Promise.all([startedPromise, ctxPromise, selectPromise])
    const endedAt = await $.clock.now().catch(() => startedAt)
    const elapsedMs = startedAt > 0 && endedAt >= startedAt ? endedAt - startedAt : 0
    if (ran.ok) {
      $.ui.log(
        `scope: skill-select ok in ${elapsedMs}ms (selected=${ran.value.skills.length}, clis=${ran.value.clis.length})`,
        { to: 'debug' },
      )
      runtime.skipCacheAfterClear = false
      await update($, scopeAtom, (state): ScopeState => ({
        ...state,
        status: 'ready',
        selected: ran.value.skills,
        clis: ran.value.clis,
        total: ran.value.total,
        query,
        note: null,
      }))
      const savedAt = endedAt > 0 ? endedAt : startedAt > 0 ? startedAt : Date.now()
      const entry: CachedScopeSelection = {
        v: 1,
        selected: ran.value.skills,
        clis: ran.value.clis,
        total: ran.value.total,
        query,
        runbook,
        domain: ctx.domain,
        manifestSig: ctx.manifestSig,
        ledgerMtimeMs: ctx.ledgerMtimeMs,
        savedAt,
      }
      await safeStoreWrite($, scopeCacheKey(query, runbook, ctx.domain), entry)
      return
    }
    $.ui.log(`scope: skill-select failed in ${elapsedMs}ms (${ran.reason})`, { to: 'debug' })
    await update($, scopeAtom, (state): ScopeState =>
      state.status === 'ready'
        ? { ...state, note: `skill-select refresh failed (${ran.reason}); kept the previous selection` }
        : { ...state, status: 'partial', query, note: `skill-select unavailable (${ran.reason}); no skill is hidden` },
    )
  })()
  runtime.pending = work.then(
    () => undefined,
    () => undefined,
  )
  return runtime.pending
}

async function ownSkills($: EngineInterface): Promise<Map<string, SkillReason> | null> {
  try {
    const usage = await $.session.usage({ breakdown: 'summary' })
    const list = usage.context.breakdown?.skills?.skillFrontmatter
    if (list === undefined) return null
    const own = new Map<string, SkillReason>()
    for (const one of list) {
      if (one.source === 'projectSettings') own.set(one.name, 'project')
      else if (one.source === 'built-in') own.set(one.name, 'built-in')
    }
    return own
  } catch {
    return null
  }
}

function warnOnce($: EngineInterface, runtime: ScopeRuntime, key: string, text: string): void {
  runtime.receipt.notes = [...runtime.receipt.notes.filter(one => one !== text), text]
  if (runtime.warned.has(key)) return
  runtime.warned.add(key)
  $.ui.log(`scope: ${text}`)
}

async function scopedListing(
  $: EngineInterface,
  options: PluginOptions,
  runtime: ScopeRuntime,
  text: string,
): Promise<string> {
  const mode = scopeMode(options)
  if (mode === 'off') return text
  let state = await read($, scopeAtom)
  let reusedCache = false
  const reuseCache = async (): Promise<void> => {
    const cwd = runtime.lastCwd || (await $.session.cwd().catch(() => ''))
    const fallbackQuery = cwd.length > 0 ? `${baseName(cwd)} session` : ''
    const lookupQuery = runtime.lastQuery || state.query || fallbackQuery
    const runbook = runbookOption(options)
    if (lookupQuery.length > 0) {
      const [ctx, nowMs] = await Promise.all([
        readScopeContext($, cwd),
        $.clock.now().catch(() => 0),
      ])
      const cacheKey = scopeCacheKey(lookupQuery, runbook, ctx.domain)
      const raw = await $.store.get(cacheKey).catch(() => null)
      const cached = isUsableCachedScope(
        raw,
        {
          query: lookupQuery,
          runbook,
          domain: ctx.domain,
          manifestSig: ctx.manifestSig,
          ledgerMtimeMs: ctx.ledgerMtimeMs,
        },
        nowMs > 0 ? nowMs : Date.now(),
      )
      if (cached !== null) {
        reusedCache = true
        state = {
          ...state,
          status: 'ready',
          selected: cached.selected,
          clis: cached.clis,
          total: cached.total,
          query: cached.query,
        }
        const note = 'reused cached skill-select'
        runtime.receipt.notes = [...runtime.receipt.notes.filter(one => one !== note), note]
        $.ui.log(
          `scope: reused cached skill-select (selected=${cached.selected.length}, clis=${cached.clis.length}, domain=${ctx.domain ?? 'global'})`,
          { to: 'debug' },
        )
      }
    }
  }
  const canReuse = () => state.status !== 'ready' && !runtime.skipCacheAfterClear
  if (runtime.pending !== null && canReuse()) await reuseCache()
  if (!reusedCache && runtime.pending !== null) {
    const settleStart = await $.clock.now().catch(() => 0)
    let timer: Timer | undefined
    const deadline = new Promise<boolean>(resolve => {
      timer = $.clock.after(1000, () => resolve(false))
    })
    try {
      if (!await Promise.race([runtime.pending.then(() => true), deadline])) {
        $.ui.log('scope: selection still running after 1s, listing unchanged', { to: 'debug' })
        return text
      }
    } finally {
      timer?.cancel()
    }
    const settleEnd = await $.clock.now().catch(() => settleStart)
    const settleMs = settleStart > 0 && settleEnd >= settleStart ? settleEnd - settleStart : 0
    $.ui.log(`scope: skill-select settle in ${settleMs}ms`, { to: 'debug' })
    state = await read($, scopeAtom)
  }
  if (!reusedCache && canReuse()) await reuseCache()
  if (state.status !== 'ready') {
    const detail = state.note !== null ? `${state.status}: ${state.note}` : state.status
    warnOnce($, runtime, 'select', state.note?.startsWith('skill-select unavailable') ? state.note : `skill-select unavailable (${detail}), so the skill listing passed through`)
    return text
  }
  const own = await ownSkills($)
  if (own === null) {
    warnOnce($, runtime, 'own', 'could not tell project skills apart, so the skill listing passed through')
    return text
  }

  const always = listOption(options.alwaysAllowSkills, DEFAULT_SKILLS)
  const kept = new Map<string, SkillReason>()
  const hidden = new Set<string>()
  const out = filterSkillListing(text, name => {
    const reason = skillReason(name, { own, always, state })
    if (reason === null) {
      hidden.add(name)
      return mode === 'report'
    }
    kept.set(name, reason)
    return true
  })
  if (out === null) {
    warnOnce($, runtime, 'format', 'the skill listing had an unexpected format, so it passed through')
    return text
  }
  runtime.receipt.skills = kept
  runtime.receipt.hiddenSkills = hidden
  if (!reusedCache) {
    runtime.receipt.notes = runtime.receipt.notes.filter(one => one !== 'reused cached skill-select')
  }
  return mode === 'enforce' ? out.text : text
}

async function createPlan(
  $: EngineInterface,
  options: PluginOptions,
  gate: Gate,
  runtime: ScopeRuntime,
  input: { objective: string; tasks: PlanTaskInput[] },
): Promise<string> {
  const cwd = await $.session.cwd()
  const model = await $.session.model()
  const config = cliConfig(options, cwd)
  const failures: string[] = []

  const models = await runModels(runPort($), config)
  if (!models.ok) failures.push(models.reason)

  const triages: (TriageResult | null)[] = await Promise.all(
    input.tasks.map(async task => {
      const triage = await runTriage(runPort($), config, task.title)
      if (triage.ok) return triage.value
      failures.push(triage.reason)
      return null
    }),
  )

  const built = buildPlan(input.objective, input.tasks, triages, models.ok ? models.value : null, model)
  const consults = await resolveConsults(runPort($), config, built.tasks, triages, models.ok ? models.value : null, model)
  for (const reason of consults.failures) $.ui.log(`harness: consult lookup failed: ${reason}`, { to: 'debug' })
  const plan: HarnessPlan = {
    ...built,
    tasks: built.tasks.map(task => {
      const target = consults.targets.get(task.id)
      return target === undefined ? task : { ...task, consult: { ...target, state: 'running' as const } }
    }),
    at: await $.clock.now(),
  }
  const missing = missingRoles(plan)
  if (models.ok && missing.length > 0) {
    failures.push(`herdr-jev models list has no model for ${missing.join(', ')}; those roles are not spawned`)
  }

  const note = failures.length === 0 ? null : [...new Set(failures)].join('; ')

  await update($, planAtom, () => plan)
  await update($, workersAtom, () => ({}))
  await update($, needsYouAtom, () => [])
  await setStale($, note)
  await update($, isHiddenAtom, () => false)
  await update($, foldsAtom, () => ({}))
  await update($, advisorModelAtom, () => model)
  await setReview($, null)
  await save($, cwd)
  void refreshScope($, options, runtime, cwd, input.objective)

  const consulting = await startConsults($, gate, cwd)
  if (consulting.length > 0) await save($, cwd)
  const summary = summarize((await read($, planAtom)) ?? plan)
  const head = `${summary}${note === null ? '' : `\nHerdr-Jev notes (plan marked stale): ${note}`}${consulting.length === 0 ? '' : `\nConsult:\n${consulting.join('\n')}`}`
  if (!autoRun(options)) return head

  const started = await runTasks($, { cwd, maxWorkers: maxWorkers(options), gate })
  await save($, cwd)
  return `${head}\nAuto-run:\n${started}`
}

async function maybeAutoReview(
  $: EngineInterface,
  options: PluginOptions,
  reviewed: Set<string>,
  cwd: string,
): Promise<void> {
  if (!autoReview(options)) return
  const plan = await read($, planAtom)
  const key = plan === null ? null : approvedKey(plan)
  if (key === null || reviewed.has(key)) return
  if (await read($, isReviewRunningAtom)) return

  reviewed.add(key)
  void attempt('auto review', $, async () => {
    const text = await refreshReview($, options, cwd)
    notifyToast($, { source: 'review', text: fit(text, 100), severity: 'info', options })
  })
}

async function statusText($: EngineInterface): Promise<string> {
  const plan = await read($, planAtom)
  const automatic = await read($, automaticAtom)
  if (plan === null) return automatic === null ? 'No harness plan. Call harness_plan with an objective and tasks.' : automaticSummary(automatic)

  const workers = Object.values(await read($, workersAtom))
  const asks = await read($, needsYouAtom)
  const review = await read($, reviewAtom)
  const isRunning = await read($, isReviewRunningAtom)
  const stale = await read($, staleAtom)
  const note = await read($, staleNoteAtom)
  const counts = countTasks(plan)
  const lines = [summarize(plan), ...(automatic === null ? [] : [automaticSummary(automatic)])]

  if (workers.length > 0) {
    lines.push('Workers:')
    for (const row of workers) {
      lines.push(`- ${row.role}${row.writes ? ' (writes)' : ''} ${row.agentId} on ${row.taskId}: ${row.lastTool ?? 'starting'} (${row.toolCount} tool calls)`)
    }
  }
  for (const ask of asks) lines.push(`Needs you: ${ask.question}`)
  if (counts.approved > 0) {
    lines.push(`${counts.approved} approved, ${reviewPhrase(isRunning, phase(review))}.`)
  } else if (isRunning) {
    lines.push('Harness review running.')
  }
  if (review !== null) {
    lines.push(
      review.ok
        ? `Last herdr-jev review: ${review.status ?? 'unknown'}${review.detail === null ? '' : ` (${review.detail})`}`
        : `Last herdr-jev review ${review.isTimedOut === true ? 'timed out' : 'failed'}: ${review.reason ?? 'unknown'}`,
    )
  }
  if (stale) lines.push(`Plan data is stale${note === null ? '' : `: ${note}`}.`)
  if (!/fable/i.test(plan.advisorModel)) {
    lines.push(`Advisor model is ${plan.advisorModel.length > 0 ? plan.advisorModel : 'unknown'}, expected Fable.`)
  }
  return lines.join('\n')
}

async function takeReviewerRule($: EngineInterface, ruled: Set<string>): Promise<boolean> {
  const plan = await read($, planAtom)
  let fresh = false
  for (const task of plan?.tasks ?? []) {
    if (task.reviewAgentId === undefined || task.state === 'review') continue
    const key = `agent:${task.reviewAgentId}`
    if (ruled.has(key)) continue
    ruled.add(key)
    fresh = true
  }
  return fresh
}

async function hideWhenVerified($: EngineInterface): Promise<void> {
  const plan = await read($, planAtom)
  if (plan !== null && isAllVerified(plan)) await update($, isHiddenAtom, () => true)
}

function scheduleHide($: EngineInterface): void {
  $.clock.after(HIDE_AFTER_MS, () => {
    void attempt('auto hide', $, () => hideWhenVerified($))
  })
}

async function refreshReview($: EngineInterface, options: PluginOptions, cwd: string): Promise<string> {
  let claimed = false
  await update($, isReviewRunningAtom, running => {
    claimed = !running
    return true
  })
  if (!claimed) return 'harness review is already running.'

  try {
    const before = await read($, planAtom)
    const approved = (before?.tasks ?? []).filter(task => task.state === 'approved').map(task => task.id)
    const ran = await runReview(runPort($), cliConfig(options, cwd))
    const at = await $.clock.now()

    if (!ran.ok) {
      await setReview($, { ok: false, status: null, detail: null, reason: ran.reason, isTimedOut: ran.timedOut === true, at })
      return ran.timedOut === true ? `harness review timed out: ${ran.reason}.` : `harness review failed: ${ran.reason}.`
    }

    const { status, detail, error, identity } = ran.value
    await setReview($, { ok: true, status, detail, reason: error, at })
    if (identity !== null) {
      await update($, reviewIdsAtom, ids =>
        mergeReviewIds(ids as ReviewIds, identity.cwd, { client: identity.client, session: identity.session, at, status }),
      )
      await attempt('store review ids', $, async () => {
        await safeStoreWrite($, reviewIdsKey(await $.session.id()), await read($, reviewIdsAtom))
      })
    }
    if (status !== 'ready') return `harness review ${status ?? 'unknown'}; approved tasks stay approved.`

    let verified = 0
    for (const id of approved) {
      const moved = await claimTask(
        $,
        id,
        task => task.state === 'approved',
        task => ({ ...task, state: 'verified', endedAt: at }),
      )
      if (moved) verified += 1
    }
    await save($, cwd)
    const after = await read($, planAtom)
    if (after !== null && isAllVerified(after)) scheduleHide($)
    return `harness review ready; ${verified} task${verified === 1 ? '' : 's'} verified.`
  } finally {
    await update($, isReviewRunningAtom, () => false)
  }
}

function hueProps(hue: Hue): { color?: string; dimColor?: boolean } {
  if (hue === 'dim') return { dimColor: true }
  if (hue === 'plain') return {}
  return { color: hue }
}

function startOf(task: HarnessTask, workers: readonly HarnessWorkerRow[]): number | undefined {
  if (task.state === 'running') return task.startedAt
  if (task.state === 'review') return workers.find(row => row.taskId === task.id)?.startedAt
  return undefined
}

function elapsedOf(task: HarnessTask, workers: readonly HarnessWorkerRow[], now: number): string {
  const started = startOf(task, workers)
  if (started !== undefined) return duration(now - started)
  if (task.startedAt !== undefined && task.endedAt !== undefined) return duration(task.endedAt - task.startedAt)
  return ''
}

function bandNote(word: string, failedTitle: string | null, isReviewing: boolean, review: ReviewPhase): string {
  if (word === 'failed') return failedTitle === null ? 'failed' : `failed: ${failedTitle}`
  if (word === 'needs you') return 'needs you'
  if (word === 'review') return 'review'
  if (word === 'approved') return reviewPhrase(isReviewing, review).replace(/^harness /, '')
  return ''
}

function workersText(native: number, external: number): string {
  return `${native} native · ${external} external`
}

function pctHue(word: string): Hue {
  if (word === 'all verified') return 'success'
  if (word === 'needs you') return 'warning'
  if (word === 'failed') return 'error'
  return 'plain'
}

function compactBar(percentVal: number, width = 8): { filled: string; empty: string } {
  const clamped = Math.max(0, Math.min(100, Math.round(percentVal)))
  const count = Math.round((clamped / 100) * width)
  return { filled: '━'.repeat(count), empty: '─'.repeat(Math.max(0, width - count)) }
}

const automaticSaveGate = createGate()
const droppedTurns = new Set<string>()
let listedQueue: QueueRow[] | null = null

async function queueText($: EngineInterface, command: 'queue' | 'before', args: string): Promise<string> {
  const now = await $.clock.now()
  const row = command === 'before' ? { turn: `before-${now}`, task: args.trim(), cwd: await $.session.cwd(), model: await $.session.model() } : null
  return exclusive(automaticSaveGate, async () => {
    const run = await read($, automaticAtom)
    const rows = run?.pending ?? []
    const isActive = run !== null && !['direct', 'verified', 'failed'].includes(run.state)
    const editTurn = `edit-${now}`
    const edit = row === null ? queueCommand(rows, args, editTurn, listedQueue ?? rows) : beforeCommand(rows, row, isActive)
    if (row === null && args.trim() === '') listedQueue = rows
    if (typeof edit === 'string') return edit
    if (run === null) return edit.text
    for (const turn of edit.dropped) droppedTurns.add(turn)
    if (row === null && listedQueue !== null) {
      const edited = edit.rows.find(one => one.turn === editTurn)
      listedQueue = listedQueue.map(one => (edited !== undefined && edit.dropped.includes(one.turn) ? edited : one))
    }
    const saved = { ...run, pending: priorityQueue(edit.rows) }
    await update($, automaticAtom, () => saved)
    await safeStoreWrite($, `harness:auto:${await $.session.id()}:current`, saved)
    return edit.text
  })
}

async function saveAutomatic($: EngineInterface, run: Automatic, replace = false): Promise<boolean> {
  return exclusive(automaticSaveGate, async () => {
    const current = await read($, automaticAtom)
    if (!replace && current?.turn !== run.turn) return false
    if (!replace && current?.consultReviewed === true && run.consultReviewed !== true) return false
    if (!replace && current?.pending?.length) {
      run = { ...run, pending: [...new Map([...(current.pending ?? []), ...(run.pending ?? [])].map(task => [task.turn, task])).values()] }
    }
    if ((!replace || current?.turn === run.turn) && current?.verifyRequested === true && run.verifyRequested !== false) run = { ...run, verifyRequested: true }
    if (['direct', 'verified', 'failed'].includes(run.state)) run = { ...run, verifyRequested: false }
    if (!replace && current?.consultLaunchAttempted === true) run = { ...run, consultLaunchAttempted: true }
    if (!replace && current?.consultAgent !== undefined && run.consultAgent === undefined) run = { ...run, consultAgent: current.consultAgent }
    if (replace && current?.pending?.length) {
      run = { ...run, pending: [...new Map([...current.pending.filter(task => task.turn !== run.turn), ...(run.pending ?? [])].map(task => [task.turn, task])).values()] }
    }
    if (droppedTurns.size > 0 && run.pending?.length) run = { ...run, pending: run.pending.filter(task => !droppedTurns.has(task.turn)) }
    if (run.pending?.length) run = { ...run, pending: priorityQueue(run.pending) }
    if (replace) droppedTurns.clear()
    if (!replace && current?.earlyConsults?.length) run = { ...run,
      earlyConsults: [...new Map([...current.earlyConsults, ...(run.earlyConsults ?? [])].map(row => [row.agentId, row])).values()].slice(-32) }
    if (!replace && current?.state === 'consult_ready' && run.state === 'consulting') run = { ...run,
      state: current.state, reason: current.reason, consultAgent: current.consultAgent, consultReport: current.consultReport }
    const completion = run.state === 'consulting' && run.consultAgent ? run.earlyConsults?.find(row => row.agentId === run.consultAgent) : undefined
    if (completion) run = { ...run, state: completion.state === 'done' ? 'consult_ready' : 'failed',
      reason: completion.state === 'done' ? 'advisor_decision_required' : 'consult_failed', consultReport: completion.report, earlyConsults: [] }
    await update($, automaticAtom, () => run)
    await safeStoreWrite($, `harness:auto:${await $.session.id()}:current`, run)
    if (run.state === 'failed' && (current?.turn !== run.turn || current.state !== 'failed')) {
      notifyToast($, { source: 'automatic', text: 'Herdr-Jev: failed', severity: 'error', timeoutMs: 8000 })
      void $.prompt.submit({ text: `Herdr-Jev: delegated task ${run.id ?? run.turn} failed (${run.reason}). Report this failure. ${run.id ? `Persistent evidence: herdr-jev run-status ${run.id}.` : 'Read harness_status; no implementation was confirmed.'}` }).catch(() => {})
    }
    return true
  })
}

async function startAutomatic($: EngineInterface, options: PluginOptions, gate: Gate, turn: string, task: string, timeoutMs: number, consultReviewed = false): Promise<void> {
  if (options.autoDelegate !== true) return
  const session = await $.session.id()
  const previous = await read($, automaticAtom)
  if (previous?.turn !== turn || previous.state !== 'planning') return
  if (await read($, permissionModeAtom) === 'plan') {
    await saveAutomatic($, { ...previous, state: 'direct', reason: 'plan_mode' })
    return
  }
  const cwd = previous.cwd
  const model = previous.model
  let run: Automatic = { ...previous, turn, cwd, task, model, state: 'planning', reason: 'planning', stages: [], consultReviewed }
  if (!await saveAutomatic($, run) || await $.session.id() !== session) return
  const config = cliConfig(options, cwd)
  const permissionMode = await read($, permissionModeAtom)
  if (permissionMode === 'plan') {
    await saveAutomatic($, { ...run, state: 'direct', reason: 'plan_mode' })
    return
  }
  let raw: unknown
  try {
    raw = await automaticCall(runPort($), config, ['mod-route', '--auto-delegate', '--session', session, '--turn', turn,
      ...(model ? ['--model', model] : []), '--cwd', cwd, ...(permissionMode ? ['--permission-mode', permissionMode] : []),
      ...(consultReviewed ? ['--consult-reviewed', ...(run.consultReport ? ['--request-json-stdin'] : [])] : [])], timeoutMs,
      consultReviewed && run.consultReport ? JSON.stringify({ task, consultReport: run.consultReport }) : task)
    run = automaticResult(run, raw)
  } catch {
    run = { ...run, state: 'unknown', reason: 'dispatch_unconfirmed' }
    try {
      const recovered = await automaticCall(runPort($), config, ['mod-status', '--session', session, '--turn', turn, ...(consultReviewed ? ['--consult-reviewed'] : [])], 5000)
      raw = recovered
      run = automaticResult(run, recovered)
    } catch {}
  }
  if (await $.session.id() !== session || !await saveAutomatic($, run)) return
  if (!consultReviewed && run.state === 'consulting' && isRecord(raw) && isRecord(raw.target)) {
    await launchAutomaticConsult($, gate, run, raw.target)
  }
}

async function launchAutomaticConsult($: EngineInterface, gate: Gate, initial: Automatic, target: Record<string, unknown>): Promise<void> {
    if (initial.consultAgent !== undefined || initial.consultReviewed) return
    if (initial.consultLaunchAttempted) {
      await saveAutomatic($, { ...initial, state: 'unknown', reason: 'consult_requires_reconciliation' })
      return
    }
    let run = { ...initial, consultLaunchAttempted: true }
    const consultModel = typeof target.cliModel === 'string' ? target.cliModel : target.model
    if (target.client !== 'claude' || typeof consultModel !== 'string') {
      await saveAutomatic($, { ...run, state: 'failed', reason: 'consult_adapter_unavailable' })
      return
    }
    const claimed = await exclusive(automaticSaveGate, async () => {
      const current = await read($, automaticAtom)
      if (current?.turn !== initial.turn || current.state !== 'consulting' || current.consultLaunchAttempted || current.consultAgent !== undefined) return false
      run = { ...current, consultLaunchAttempted: true }
      await update($, automaticAtom, () => run)
      await safeStoreWrite($, `harness:auto:${await $.session.id()}:current`, run)
      return true
    })
    if (!claimed) return
    const plan = buildPlan(run.task, [{ title: run.task, role: 'implementer' }], [null], null, run.model)
    const outcome = await launchConsult(launchPorts($), gate, plan, plan.tasks[0]!, { cliModel: consultModel,
      effort: typeof target.effort === 'string' ? target.effort : null }, run.cwd)
    await saveAutomatic($, outcome.ok ? { ...run, consultAgent: outcome.agentId } : { ...run, state: outcome.uncertain ? 'unknown' : 'failed', reason: outcome.uncertain ? 'consult_dispatch_unconfirmed' : 'consult_launch_rejected' })
    if ((await read($, automaticAtom))?.state === 'consult_ready') {
      void $.prompt.submit({ text: 'Herdr-Jev consult completed. Read harness_status and call harness_delegate with your decision.' }).catch(() => {})
    }
}

async function collectAutomatic($: EngineInterface, options: PluginOptions, gate: Gate, verify: boolean): Promise<void> {
  let previous = await read($, automaticAtom)
  if (previous === null) return
  if (previous.state === 'planning' || previous.state === 'verified' || previous.state === 'unknown'
    || previous.state === 'consulting' && previous.consultAgent === undefined) {
    let continueCollection = false
    try {
      const raw = await automaticCall(runPort($), cliConfig(options, previous.cwd), ['mod-status', '--session', await $.session.id(), '--turn', previous.turn, ...(previous.consultReviewed ? ['--consult-reviewed'] : [])], 5000)
      if (isRecord(raw) && raw.mode === 'unknown' && previous.state === 'planning'
        && typeof previous.queuedAt === 'number' && await $.clock.now() - previous.queuedAt < AUTOMATIC_DISPATCH_TIMEOUT_MS + 30000) return
      if (isRecord(raw) && raw.mode === 'unknown' && (raw.recorded === false && previous.id === undefined || raw.runMissing === true)
        && typeof previous.queuedAt === 'number' && await $.clock.now() - previous.queuedAt >= AUTOMATIC_DISPATCH_TIMEOUT_MS + 30000) {
        await saveAutomatic($, { ...previous, state: 'failed', reason: raw.runMissing === true ? 'dispatch_not_created' : 'dispatch_not_recorded' })
        return
      }
      const recovered = automaticResult(previous, raw)
      if (!await saveAutomatic($, recovered)) return
      if (recovered.state === 'consulting' && isRecord(raw) && isRecord(raw.target)) {
        await launchAutomaticConsult($, gate, recovered, raw.target)
        return
      }
      continueCollection = verify && recovered.id !== undefined && ['working', 'returned', 'verifying', 'unknown', 'failed'].includes(recovered.state)
        && isRecord(raw) && isRecord(raw.run)
      if (continueCollection) previous = recovered
    } catch {}
    if (!continueCollection) return
  }
  if (previous.id === undefined || !['working', 'returned', 'verifying', ...(verify ? ['unknown', 'failed'] : [])].includes(previous.state)) return
  const verifying = verify || previous.verificationAttempted !== true && (previous.verifyRequested === true || previous.state === 'returned')
  if (!verify && previous.state === 'verifying') {
    try {
      const raw = await automaticCall(runPort($), cliConfig(options, previous.cwd), ['mod-status', '--session', await $.session.id(), '--turn', previous.turn], 5000)
      await saveAutomatic($, automaticResult(previous, raw))
    } catch {}
    return
  }
  const startingChecks = verifying && previous.state === 'returned'
  const recoveringExecution = verify && ['unknown', 'failed'].includes(previous.state)
  const withWait = startingChecks || recoveringExecution
  if (await read($, permissionModeAtom) === 'plan') return
  const run = withWait ? { ...previous, state: startingChecks ? 'verifying' as const : previous.state, verificationAttempted: true, verifyRequested: false } : previous
  if (run !== previous) await saveAutomatic($, run)
  try {
    const raw = await automaticCall(runPort($), cliConfig(options, run.cwd), ['mod-collect', run.id!, '--cwd', run.cwd, ...(withWait ? ['--wait'] : [])], withWait ? 600000 : 5000)
    const collected = automaticResult(run, raw)
    const result = recoveringExecution && collected.state === 'working' ? { ...collected, verificationAttempted: false, verifyRequested: true }
      : ['verified', 'failed'].includes(collected.state) ? { ...collected, verifyRequested: false } : collected
    if (!await saveAutomatic($, result)) return
    if (verifying && result.state === 'returned' && result.verificationAttempted !== true) {
      await collectAutomatic($, options, gate, true)
      return
    }
    if (result.state === 'verified' || result.state === 'returned' && previous.state !== 'returned') {
      notifyToast($, {
        source: 'automatic',
        text: `Herdr-Jev: ${result.state}`,
        severity: result.state === 'verified' ? 'success' : 'info',
        timeoutMs: 8000,
        options,
      })
      void $.prompt.submit({ text: `Herdr-Jev: delegated task ${result.id} ${result.state}. Read harness_status and the bounded handoff before reporting completion.` }).catch(() => {})
    }
  } catch (error) {
    const retry = run.state === 'verifying' && !run.verificationRetried && error instanceof Error && error.message === 'automatic_command_failed'
    await saveAutomatic($, { ...run, state: 'unknown', reason: 'collection_requires_reconciliation',
      ...(retry ? { verificationAttempted: false, verificationRetried: true } : {}) })
  }
}

type AutomaticRuntime = { dispatchTimer: Timer | null; dispatching: boolean; collectTimer: Timer | null; collecting: boolean; pendingVerify: boolean }

async function queueAutomatic($: EngineInterface, options: PluginOptions, gate: Gate, runtime: AutomaticRuntime, turn: string, task: string, consultReviewed = false, context?: Pick<Automatic, 'cwd' | 'model'>, drain = false): Promise<void> {
  if (options.autoDelegate !== true) return
  const previous = await read($, automaticAtom)
  const pendingDispatch = previous?.turn === turn && previous.state === 'planning' && previous.reason === 'dispatch_pending'
  if (!consultReviewed && previous?.turn === turn && !pendingDispatch) return
  if (runtime.dispatching || !consultReviewed && !pendingDispatch && previous !== null && !['direct', 'verified', 'failed', ...(drain ? ['unknown'] : [])].includes(previous.state)) {
    if (previous !== null && previous.turn !== turn && !previous.pending?.some(row => row.turn === turn)) {
      if ((previous.pending?.length ?? 0) >= 32) {
        notifyToast($, {
          source: 'automatic',
          text: 'Herdr-Jev request queue is full; collect the active task before resubmitting.',
          severity: 'warn',
          timeoutMs: 8000,
          options,
        })
        return
      }
      await saveAutomatic($, { ...previous, pending: [...(previous.pending ?? []), { turn, task, cwd: await $.session.cwd(), model: await $.session.model() }] })
      notifyToast($, {
        source: 'automatic',
        text: 'Herdr-Jev queued this request until the active task finishes.',
        severity: 'info',
        timeoutMs: 8000,
        options,
      })
    }
    return
  }
  const run: Automatic = { turn, task, cwd: context?.cwd ?? await $.session.cwd(), model: context?.model ?? await $.session.model(),
    state: 'planning', reason: 'dispatch_pending', stages: [], queuedAt: await $.clock.now(), consultReviewed,
    ...(consultReviewed && previous?.turn === turn && previous.consultReport ? { consultReport: previous.consultReport } : {}),
    pending: (previous?.pending ?? []).filter(row => row.turn !== turn) }
  await saveAutomatic($, run, true)
  runtime.dispatchTimer?.cancel()
  runtime.dispatchTimer = $.clock.after(1, () => {
    runtime.dispatchTimer = null
    runtime.dispatching = true
    void attempt('automatic delegation', $, () => startAutomatic($, options, gate, turn, task, AUTOMATIC_DISPATCH_TIMEOUT_MS, consultReviewed))
      .finally(async () => {
        runtime.dispatching = false
        if (runtime.pendingVerify || (await read($, automaticAtom))?.verifyRequested === true) {
          runtime.pendingVerify = false
          queueAutomaticCollection($, options, gate, runtime, true)
        }
        await advanceAutomatic($, options, gate, runtime)
      })
  })
}

async function advanceAutomatic($: EngineInterface, options: PluginOptions, gate: Gate, runtime: AutomaticRuntime): Promise<void> {
  const run = await read($, automaticAtom)
  const pending = run?.pending?.[0]
  if (pending && run && (['direct', 'verified', 'failed'].includes(run.state) || (run.state === 'unknown' && run.reason === 'interrupted'))) {
    await queueAutomatic($, options, gate, runtime, pending.turn, pending.task, false,
      typeof pending.cwd === 'string' && typeof pending.model === 'string' ? { cwd: pending.cwd, model: pending.model } : undefined, true)
  }
}

function queueAutomaticCollection($: EngineInterface, options: PluginOptions, gate: Gate, runtime: AutomaticRuntime, verify: boolean): void {
  if (runtime.collecting || runtime.dispatching) {
    if (verify) runtime.pendingVerify = true
    return
  }
  runtime.collecting = true
  runtime.collectTimer = $.clock.after(1, () => {
    runtime.collectTimer = null
    if (runtime.dispatching) {
      runtime.collecting = false
      if (verify) runtime.pendingVerify = true
      return
    }
    void attempt('automatic collect', $, () => collectAutomatic($, options, gate, verify)).finally(async () => {
      runtime.collecting = false
      if (runtime.pendingVerify) {
        runtime.pendingVerify = false
        queueAutomaticCollection($, options, gate, runtime, true)
      }
      await advanceAutomatic($, options, gate, runtime)
    })
  })
}

async function openJevPane(
  $: EngineInterface,
  options: PluginOptions,
  extra: Partial<Omit<PaneOpenArgs, 'id'>> = {},
) {
  const cfg = await readArcConfig($, options).catch(() => ({
    mode: 'full' as const,
    palette: 'dark' as const,
    explicit: false,
  }))
  return $.ui.open({
    id: MOD_PANE_ID,
    title: 'Jev',
    closeOnEscape: true,
    ...(cfg.mode !== 'off' ? { backgroundColor: arcPaneBg(cfg.palette) } : {}),
    ...extra,
  })
}

export const register: Register = (on, options) => {
  configureToastPolicy(options)
  registerClaims(on)
  const external = createExternal(maxMinutesOf(options.codexMaxMinutes))
  const gate = createGate()
  const reviewed = new Set<string>()
  const ruled = new Set<string>()
  const runtime: ScopeRuntime = {
    receipt: newReceipt(),
    pending: null,
    warned: new Set(),
    lastQuery: '',
    lastCwd: '',
    skipCacheAfterClear: false,
    swept: false,
  }
  let automaticTimer: Timer | null = null
  let automaticRuntime: AutomaticRuntime = { dispatchTimer: null, dispatching: false, collectTimer: null, collecting: false, pendingVerify: false }

  bindTerminateContext(external, spawnReceipts)

  registerPrGate(on, options)
  registerRules(on, options)
  registerDelegationHooks(on, options)
  registerModPane(on, options)
  registerPaneVisual(on, options)
  registerActivity(on, options)
  registerOdd(on, options)
  registerArcTranscript(on, options)

  on('command.run', { command: 'jev' }, async ($, e, next) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'skin' || arg.startsWith('skin ')) {
      return { text: await handleJevSkinCommand($, options, e.args, MOD_PANE_ID) }
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: 'jev' }, async ($, e, next) => {
    const activeTab = await read($, jevTabAtom)
    if (e.props.placement === 'widget' || activeTab !== 'tasks') return next(e)

    const resolved = $.ui.resolve(e) as unknown as { Box?: any; Button?: any; Text?: any }
    notePaneRender($, MOD_PANE_ID, e.props.placement)
    const [data, headerData, advisor, review, isReviewing, stale, staleNote, folds, scope, automatic, now, cwd, usage, planViews] =
      await Promise.all([
        readModData($),
        readPaneHeaderData($),
        read($, advisorModelAtom),
        read($, reviewAtom),
        read($, isReviewRunningAtom),
        read($, staleAtom),
        read($, staleNoteAtom),
        read($, foldsAtom),
        read($, scopeAtom),
        read($, automaticAtom),
        $.clock.now(),
        $.session.cwd().catch(() => ''),
        liveUsage($),
        readPlans($),
      ])
    schedulePlanFade($, planViews, now)

    const { Box, Button, Text } = resolved
    if (Box === undefined || Button === undefined || Text === undefined) {
      return tasksFallbackText(data.plan, data.delegations)
    }

    const columns = Math.max(24, e.props.bodyColumns ?? 72)
    const innerW = Math.max(20, columns - 2)
    const scopeOpen = folds['section:scope'] ?? false

    const onRun = async () => {
      await attempt('run ready', $, async () => {
        const text = await runTasks($, { cwd, maxWorkers: maxWorkers(options), gate })
        await save($, cwd)
        notifyToast($, {
          source: 'pane',
          text: fit(text.split('\n')[0] ?? text, 100),
          severity: 'info',
          dedupeKey: 'pane:run-ready',
          options,
        })
      })
    }

    const onRefresh = async () => {
      await attempt('refresh review', $, async () => {
        const text = await refreshReview($, options, cwd)
        notifyToast($, {
          source: 'pane',
          text: fit(text, 100),
          severity: 'info',
          dedupeKey: 'pane:refresh-review',
          options,
        })
      })
    }

    const onRerun = (id: string) => async () => {
      await attempt('rerun', $, async () => {
        const text = await runTasks($, { cwd, maxWorkers: maxWorkers(options), gate, taskId: id })
        await save($, cwd)
        notifyToast($, {
          source: 'pane',
          text: fit(text.split('\n')[0] ?? text, 100),
          severity: 'info',
          dedupeKey: `pane:rerun:${id}`,
          options,
        })
      })
    }

    const shownPlans = visiblePlans(planViews, now)

    return PaneShell({ Box, Button, Text }, {
      activeTab: 'tasks',
      columns,
      innerW,
      badges: headerData.badges,
      headerLine: headerData.headerLine,
      isFocused: e.props.isFocused === true,
      onSelectTab: tab => update($, jevTabAtom, () => tab),
      body: TasksTab({ Box, Button, Text }, {
        plans: shownPlans,
        plan: data.plan,
        delegations: data.delegations,
        workers: Object.values(data.workers),
        asks: data.asks,
        review,
        isReviewing,
        stale,
        staleNote,
        advisor,
        cwd,
        now,
        folds,
        costs: data.costs ?? {},
        external: orderedExternal(data.external),
        usage,
        automatic,
        scope,
        scopeMode: scopeMode(options),
        scopeReceipt: runtime.receipt,
        scopeRows: scopeOpen ? keptRows(runtime.receipt) : [],
        autoRun: autoRun(options),
        autoReview: autoReview(options),
        columns,
        onRunReady: onRun,
        onRefreshReview: onRefresh,
        onRerun: (taskId: string) => onRerun(taskId)(),
        onToggleFold: (key, nextOpen) => update($, foldsAtom, cur => ({ ...cur, [key]: nextOpen })),
      }),
    })
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    automaticRuntime = { dispatchTimer: null, dispatching: false, collectTimer: null, collecting: false, pendingVerify: false }
    await attempt('odd start', $, () => oddStart($, options))
    await attempt('register harness_step', $, () => registerStepTool($, options))
    await attempt('register harness_progress', $, () => registerProgressTool($, options))
    await attempt('improve start', $, () => improveStart($, options))
    await attempt('register command', $, () =>
      $.command.register({
        name: 'harness',
        description: 'Show the Herdr-Jev harness plan and workers in a pane; /harness review runs the harness review',
      }),
    )
    await attempt('register queue command', $, () =>
      $.command.register({ name: 'queue', description: 'List the queued Herdr-Jev prompts; /queue rm <n> removes one, /queue edit <n> <text> rewrites one' }),
    )
    await attempt('register before command', $, () =>
      $.command.register({ name: 'before', description: 'Queue a task ahead of every queued Herdr-Jev prompt' }),
    )
    await attempt('register jev command', $, () =>
      $.command.register({ name: 'jev', description: 'Open the Jev pane (/jev [open|close|clean|kill|pin|pins|unpin|skin|agents|evidence|tasks|doctor])' }),
    )
    await attempt('arc theme', $, () => arcSessionStart($, options))
    await attempt('auto open jev pane', $, () => paneSessionStart($, options, e.isInteractive === true))
    await attempt('register harness_plan', $, () =>
      $.tool.register({
        name: 'harness_plan',
        description:
          'Plan an objective as bounded tasks. Herdr-Jev assigns each task a role and the models come from herdr-jev models list (reader or mechanic for small work, implementer for code, advisor for architectural work); implementer and mechanic tasks get an independent review by the reviewer from Herdr-Jev. When the AI Harness delegation plan returns a consult stage for the complexity of a task, a read-only consultant runs first and that task waits for you: read its recommendation with harness_status, then decide and start it with harness_run taskId. Returns the plan with stable task ids. Main session only.',
        inputSchema: PLAN_SCHEMA,
      }),
    )
    await attempt('register harness_run', $, () =>
      $.tool.register({
        name: 'harness_run',
        description:
          'Start harness workers as background subagents. With taskId, run that task (an advisor task is marked done instead). Without it, run every proposed task whose dependencies are done and that has no consult, up to the worker limit. Safe to call twice: a running task returns its existing agent id. Main session only.',
        inputSchema: RUN_SCHEMA,
      }),
    )
    await attempt('register judge agents', $, () => registerJudgeAgents($, options))
    await attempt('register harness_wait', $, () => registerDelegationTools($, options))
    await attempt('register codex agent', $, () => registerCodexAgent($, external, options))
    await attempt('register harness_status', $, () =>
      $.tool.register({
        name: 'harness_status',
        description: 'Text summary of the harness plan, workers, open questions and last review.',
        inputSchema: { type: 'object', properties: {} },
      }),
    )
    await attempt('register harness_collect', $, () => $.tool.register({ name: 'harness_collect',
      description: 'Collect the recorded automatic run. Explicit verify=true can start its original queued implementation if it has never been claimed, or run checks and independent review after it returns. Never creates a replacement run. Main session only.',
      inputSchema: { type: 'object', properties: { verify: { type: 'boolean', description: 'Resume the original unclaimed implementation, which may launch its worker, or verify returned work.' } } } }))
    await attempt('register harness_delegate', $, () => $.tool.register({ name: 'harness_delegate',
      description: 'After reading a completed automatic consult in harness_status, accept its recommendation and start the shared execution plan, or pass accept=false to decline and continue directly. Main session only.',
      inputSchema: { type: 'object', properties: { accept: { type: 'boolean' }, ...(options.delegation !== true ? {} : { maxConcurrency: { type: 'number', description: 'Optional concurrency cap for this batch swarm (defaults to swarmConcurrency, up to 32).' }, tasks: { type: 'array', description: 'Batch: tasks to route through the judge and run in parallel. Returns runIds at once; read them with harness_wait.', items: { type: 'object', properties: { task: { type: 'string' }, class: { type: 'string' }, size: { type: 'string' }, prefer: { type: 'string' }, cwd: { type: 'string' }, tab: { type: 'string' } }, required: ['task'] } } }) } } }))

    await attempt('reset automatic session state', $, async () => {
      await update($, automaticAtom, () => null)
      await update($, automaticPromptsAtom, () => [])
    })
    if (options.autoDelegate === true) {
      await attempt('restore automatic delegation', $, async () => {
        const saved = await $.store.get(`harness:auto:${await $.session.id()}:current`)
        if (isRecord(saved) && typeof saved.turn === 'string' && typeof saved.cwd === 'string' && typeof saved.task === 'string'
          && typeof saved.model === 'string' && Array.isArray(saved.stages) && typeof saved.state === 'string') {
          await update($, automaticAtom, () => saved as Automatic)
        }
      })
      const restored = await read($, automaticAtom)
      if (restored?.state === 'planning' && restored.reason === 'dispatch_pending') {
        await queueAutomatic($, options, gate, automaticRuntime, restored.turn, restored.task, restored.consultReviewed === true, { cwd: restored.cwd, model: restored.model })
      }
      if (restored?.verifyRequested && restored.verificationAttempted !== true) queueAutomaticCollection($, options, gate, automaticRuntime, true)
      if (e.isInteractive) {
        automaticTimer?.cancel()
        automaticTimer = $.clock.every(5000, () => {
          queueAutomaticCollection($, options, gate, automaticRuntime, false)
        })
      }
    }
    await attempt('start proxies', $, () => startProxies($, options, e.cwd, e.isInteractive))
    resetWait()
    resetFailover()
    resetToastPolicy(options)
    resetCompactState()
    resetBudgetState()
    resetTurnEditTaints()
    if (failoverEnabled(options)) await attempt('health gc', $, () => $.process.run([cliConfig(options, e.cwd).bin, 'health', 'gc'], { cwd: e.cwd, timeoutMs: 10000 }))
    await attempt('read session model', $, async () => {
      const model = await $.session.model()
      await update($, advisorModelAtom, () => model)
    })
    await attempt('restore plan', $, () => reconcile($, e.cwd))

    const chained = next(e)
    void chained.then(
      () => {
        void attempt('scope select', $, () => refreshScope($, options, runtime, e.cwd, `${baseName(e.cwd)} session`))
        return attempt('register agent types', $, () => registerAtStart($, options, gate, e.cwd))
      },
      () => undefined,
    )
    return chained
  })

  on('agent.offer', { agent: 'herdr-jev:implementer' }, () => ({ isOffered: false })).catch(($, e, next) =>
    next.called ? next(e) : { isOffered: false },
  )
  on('agent.offer', { agent: 'herdr-jev:reviewer' }, () => ({ isOffered: false })).catch(($, e, next) =>
    next.called ? next(e) : { isOffered: false },
  )
  on('agent.offer', { agent: 'herdr-jev:reader' }, () => ({ isOffered: false })).catch(($, e, next) =>
    next.called ? next(e) : { isOffered: false },
  )
  on('agent.offer', { agent: 'herdr-jev:mechanic' }, () => ({ isOffered: false })).catch(($, e, next) =>
    next.called ? next(e) : { isOffered: false },
  )
  on('agent.offer', { agent: 'herdr-jev:consultant' }, () => ({ isOffered: false })).catch(($, e, next) =>
    next.called ? next(e) : { isOffered: false },
  )

  on('agent.offer', { agent: 'herdr-jev:codex' }, () => ({ isOffered: options.codex === true })).catch(($, e, next) =>
    next.called ? next(e) : { isOffered: false },
  )

  on('tool.call', { tool: TOOL_CODEX_PROGRESS }, async ($, e) => progressCall(externalPorts($), e.agentId)).catch(($, e, next) =>
    next.called ? next(e) : { deny: 'codex_progress failed, see the debug log.' },
  )

  on('agent.spawn', async ($, e, next) => {
    const denial = spawnDenial(e, options.codex === true)
    if (denial !== null) return { deny: denial }
    const briefed = <T extends { prompt: string; subagentType?: string }>(x: T): T => liveEnabled(options) && x.subagentType !== 'herdr-jev:codex' && !x.prompt.includes('harness_step') ? { ...x, prompt: x.prompt + STEP_BRIEF } : x
    let effectiveSubagentType = e.subagentType
    let effectiveModel = e.model
    const started = await spawnWithTier(
      $,
      e,
      x => {
        effectiveSubagentType = x.subagentType
        effectiveModel = x.model
        return next(briefed(x))
      },
      options,
    )
    await attempt('note codex spawn', $, () => noteSpawn(externalPorts($), e.subagentType, e.prompt, e.cwd, started.agentId))
    await attempt('pane spawn', $, () => paneSpawned($, options, e.parentAgentId, started.agentId))
    if (e.parentAgentId === undefined && started.agentId !== undefined) noteTurnSpawn()
    if (started.agentId !== undefined && started.deny === undefined) {
      const spawnedId = started.agentId
      const cli = e.subagentType === 'herdr-jev:codex' ? 'codex' : 'claude'
      const desc = typeof e.description === 'string' ? e.description.trim() : ''
      if (liveEnabled(options)) {
        const now = await $.clock.now().catch(() => Date.now())
        const meta = parseSpawnMeta({
          subagentType: effectiveSubagentType,
          model: effectiveModel,
          resolvedModel: typeof started.model === 'string' ? started.model : null,
          effort: typeof (e as { effort?: unknown }).effort === 'string' ? (e as { effort?: string }).effort : null,
          description: desc,
        })
        noteSpawnMeta(spawnedId, now, meta)
        await attempt('publish spawn activity', $, () => publishActivity($))
      }
      const model =
        typeof started.model === 'string'
          ? started.model
          : typeof effectiveModel === 'string'
            ? effectiveModel
            : typeof effectiveSubagentType === 'string'
              ? effectiveSubagentType
              : null
      const name = desc !== '' ? desc : typeof e.subagentType === 'string' ? e.subagentType : spawnedId
      spawnReceipts.set(spawnedId, { name, cli, model, startedAt: Date.now() })
      if (options.agentReceipts === true || cli !== 'claude') {
        $.ui.log(formatAgentStartReceipt(name, cli, model, desc !== '' ? desc : e.prompt))
      }
    }
    return started
  })

  on('turn.step', async function* ($, e, next) {
    const agentId = e.agentId
    if (agentId === undefined) return yield* watchMainThinking($, options, watchMainTokens(failoverStep(options, e, next)))
    const ports = externalPorts($)
    const isExternal = options.codex === true && (await externalRole(ports, external, agentId)) === 'codex'
    const source = isExternal
      ? externalStep(ports, external, e, agentId, next.signal, () => next.budget.remainingMs)
      : next(e)
    return yield* liveStep($, options, agentId, watchStep($, agentId, isExternal ? ports : null, source))
  }).catch(async function* ($, e, next) {
    if (next.called || e.agentId === undefined || options.codex !== true) return yield* next(e)
    if ((await externalRole(externalPorts($), external, e.agentId)) === 'other') return yield* next(e)
    return yield* externalRefusal(e)
  })

  on('turn.abort', async ($, e, next) => {
    await attempt('arc turn abort', $, () => arcTurnAbort($))
    await attempt('cancel wait on abort', $, () => cancelWait($, options))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.compact', handleSessionCompact).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    await attempt('arc session end', $, () => arcSessionEnd($, e))
    resetWait()
    resetFailover()
    resetToastPolicy()
    resetCompactState()
    resetBudgetState()
    resetTurnEditTaints()
    spawnReceipts.clear()
    automaticRuntime.pendingVerify = false
    automaticRuntime.dispatchTimer?.cancel()
    automaticRuntime.dispatchTimer = null
    automaticRuntime.collectTimer?.cancel()
    automaticRuntime.collectTimer = null
    automaticTimer?.cancel()
    automaticTimer = null
    await attempt('clear automatic prompt queue', $, () => update($, automaticPromptsAtom, () => []))
    if (e.reason !== 'clear') await attempt('plans hosted reset', $, () => notePaneGone($))
    if (e.reason === 'clear') {
      await attempt('claims reset', $, async () => {
        await update($, claimWarningsAtom, () => [])
        await update($, claimLogAtom, () => [])
        await update($, evidenceAtom, () => [])
        await update($, selectedEvidenceIdAtom, () => null)
      })
      await attempt('visual reset', $, async () => {
        await update($, externalAtom, () => ({}))
        await update($, costsAtom, () => ({}))
        await update($, usageAtom, () => null)
      })
    }
    await attempt('visible panes detach', $, () => detachPanes($, options))
    await attempt('background panes end', $, () => abortPanes($, options, true))
    if (options.codex === true) await attempt('codex session end', $, () => endAll(externalPorts($, typeof e.sessionId === 'string' ? e.sessionId : undefined), external))
    await attempt('auto run store cleanup', $, async () => {
      const run = await read($, automaticAtom)
      if (run === null || !['direct', 'verified', 'failed'].includes(run.state) || run.pending?.length) return
      const sid = typeof e.sessionId === 'string' && e.sessionId.length > 0 ? e.sessionId : await $.session.id().catch(() => '')
      if (sid.length > 0) await $.store.delete(`harness:auto:${sid}:current`)
    })
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'queue' }, async ($, e) => ({ text: await queueText($, 'queue', e.args) }))

  on('command.run', { command: 'before' }, async ($, e) => ({ text: await queueText($, 'before', e.args) }))

  on('command.run', { command: 'harness' }, async ($, e) => {
    const oddText = await oddCommand($, options, e.args)
    if (oddText !== null) return { text: oddText }
    const paneCmd = parsePaneCommand(e.args.replace(/\s+--yes\b/, ''))
    if (paneCmd !== null) return { text: await paneCommand($, options, paneCmd.verb, paneCmd.argv, /\s--yes\b/.test(` ${e.args}`)) }
    if (e.args.trim() === 'scope') {
      const text = receiptText(scopeMode(options), await read($, scopeAtom), runtime.receipt)
      let hasScreen = true
      try {
        hasScreen = (await $.session.surfaces()).length > 0
      } catch {
        hasScreen = true
      }
      if (!hasScreen) return { text }
      $.ui.log(text)
      return {}
    }
    if (/^wait(\s+cancel)?$/.test(e.args.trim())) {
      if (e.args.trim() === 'wait cancel') return { text: (await cancelWait($, options)) ? 'Wait cancelled.' : 'No wait is active.' }
      const view = await read($, waitAtom)
      return { text: view === null ? 'No wait is active.' : view.text }
    }
    if (e.args.trim() === 'review') {
      return { text: await refreshReview($, options, await $.session.cwd()) }
    }
    await update($, isHiddenAtom, () => false)
    await update($, jevTabAtom, () => 'tasks')
    paneWanted()
    await openJevPane($, options)
    const plan = await read($, planAtom)
    return {
      text:
        plan === null
          ? 'Jev pane opened (tasks). No plan yet: the advisor starts one with harness_plan.'
          : 'Jev pane opened (tasks).',
    }
  })

  on('classic.SessionStart', async ($, e, next) => {
    await update($, permissionModeAtom, () => e.permission_mode ?? '')
    if (e.source === 'clear' || e.source === 'resume') {
      runtime.receipt = newReceipt()
      runtime.warned.clear()
      runtime.skipCacheAfterClear = e.source === 'clear'
      await attempt('scope reset', $, async () => {
        await update($, scopeAtom, () => EMPTY_SCOPE)
        void refreshScope($, options, runtime, e.cwd, `${baseName(e.cwd)} session`)
      })
    }
    return next(e)
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    await update($, permissionModeAtom, () => e.permission_mode ?? '')
    return next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.attachment', async ($, e, next) => {
    const r = await next(e)
    if (e.type !== 'skill_listing' || e.origin.kind !== 'engine' || r.text === null) return r
    const text = r.text
    let scoped = text
    await attempt('scope listing', $, async () => {
      scoped = await scopedListing($, options, runtime, text)
    })
    return { ...r, text: scoped }
  })

  on('agent.offer', async ($, e, next) => {
    const mode = scopeMode(options)
    if (mode === 'off') return next(e)
    const reason = agentReason(e.agent, e.source, listOption(options.alwaysAllowAgents, DEFAULT_AGENTS))
    if (reason !== null) {
      runtime.receipt.agents.set(e.agent, reason)
      runtime.receipt.hiddenAgents.delete(e.agent)
      return next(e)
    }
    runtime.receipt.agents.delete(e.agent)
    runtime.receipt.hiddenAgents.add(e.agent)
    return mode === 'enforce' ? { isOffered: false } : next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    resetTurnCard()
    if (e.origin?.kind !== 'plugin') resetTurnEditTaints()
    await attempt('arc prompt submit', $, () => arcPromptSubmit($))
    await attempt('turn card hide', $, () => hideTurnCard($))
    const pluginSender = e.origin?.kind === 'plugin' ? (e.origin.name?.trim() || 'another plugin') : undefined
    if (isWaiting() && pluginSender !== 'herdr-jev') {
      await attempt('cancel wait on prompt', $, () => cancelWait($, pluginSender === undefined ? options : undefined, pluginSender))
    }
    const text = e.text
    const trimmed = text.trim()
    const isSlash = trimmed.startsWith('/')
    const isPluginOrigin = e.origin?.kind === 'plugin'
    const isWorker = (await $.env.get('HERDR_JEV_MOD_WORKER').catch(() => undefined)) === '1'
    const eligible =
      options.autoDelegate === true &&
      ['composer', 'bridge', 'sdk'].includes(e.origin?.kind ?? '') &&
      !e.attachments?.length &&
      trimmed.length > 0 &&
      text.length <= 16384 &&
      !isSlash &&
      !isWorker
    await attempt('queue automatic origin', $, () => update($, automaticPromptsAtom, rows => [...rows.slice(-31), { text, eligible }]))

    if (scopeMode(options) !== 'off' && !isPluginOrigin) {
      const invoked = invokedSkill(text)
      if (invoked !== null) {
        await attempt('scope invoked', $, () => update($, scopeAtom, state => withNames(state, 'invoked', [invoked])))
      }
    }

    let delegationBlock: string | null = null
    const shouldRoute =
      !isPluginOrigin &&
      !isSlash &&
      !isWorker &&
      trimmed.length > 0 &&
      (scopeMode(options) !== 'off' || delegationEnabled(options))
    if (shouldRoute) {
      await attempt('turn route', $, async () => {
        const cwd = await $.session.cwd()
        let timer: Timer | null = null
        const timeoutPromise = new Promise<null>(resolve => {
          timer = $.clock.after(TURN_ROUTE_TIMEOUT_MS, () => resolve(null))
        })
        let routed = null
        try {
          routed = await Promise.race([
            runTurnRouteLate(
              runPort($),
              request => $.process.spawn(request),
              (ms, fn) => $.clock.after(ms, fn),
              cliConfig(options, cwd).bin,
              cwd,
              text,
              TURN_ROUTE_TIMEOUT_MS,
            ),
            timeoutPromise,
          ])
        } finally {
          timer?.cancel()
        }
        if (routed === null) return
        if (scopeMode(options) !== 'off' && routed.skill !== null) {
          await update($, scopeAtom, state => withNames(state, 'turn', [routed.skill as string]))
        }
        if (delegationEnabled(options) && options.autoDelegate !== true) {
          delegationBlock = formatDelegationRouteBlock(routed.delegation)
        }
      })
    }

    const compactCarry = !isPluginOrigin ? consumePostCompactCarry(text) : null
    const reminder = await rulesPromptContext($, e.origin?.kind, options)
    const context = [
      ...(e.context ?? []),
      ...(compactCarry === null ? [] : [compactCarry]),
      ...(eligible ? [AUTOMATIC_CONTEXT] : []),
      ...reminder,
      ...(delegationBlock === null ? [] : [delegationBlock]),
    ]
    return next(context.length === (e.context ?? []).length ? e : { ...e, context })
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    arcTurnStart(e as { agentId?: unknown })
    if ((e as { agentId?: unknown }).agentId !== undefined) {
      await update($, automaticPromptsAtom, rows => rows[0]?.text === e.text ? rows.slice(1) : rows)
      return next(e)
    }
    resetTurnEditTaints()
    await attempt('clear claim warnings', $, () => update($, claimWarningsAtom, () => []))
    let eligible = false
    await update($, automaticPromptsAtom, rows => {
      if (rows.length === 0) return rows
      eligible = rows[0]!.text === e.text && rows[0]!.eligible
      return rows.slice(1)
    })
    if (eligible && options.autoDelegate === true && await read($, permissionModeAtom) !== 'plan' && Object.keys(await read($, workersAtom)).length === 0) {
      await attempt('queue automatic delegation', $, () => queueAutomatic($, options, gate, automaticRuntime, e.turnId, e.text))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: TOOL_PLAN }, async ($, e) => {
    if (e.agentId !== undefined) return { result: 'harness_plan: only the main session may call it.' }
    const parsed = parsePlanInput(e)
    if (typeof parsed === 'string') return { result: `harness_plan: ${parsed}` }
    const busy = Object.keys(await read($, workersAtom)).length
    const automatic = await read($, automaticAtom)
    if (automatic !== null && !['direct', 'verified', 'failed'].includes(automatic.state)) {
      return { result: `Automatic delegation ${automatic.state}; use harness_status and harness_collect before replacing its work.` }
    }
    if (busy > 0) {
      return { result: `harness_plan: ${busy} worker${busy === 1 ? ' is' : 's are'} still running; wait for them before replacing the plan.` }
    }
    reviewed.clear()
    return { result: (await createPlan($, options, gate, runtime, parsed)) + (await oddAfterPlan($, options, parsed.tasks.length)) }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'harness_plan: failed, see the debug log.' }))

  on('tool.call', { tool: TOOL_RUN }, async ($, e) => {
    if (e.agentId !== undefined) return { result: 'harness_run: only the main session may call it.' }
    const cwd = await $.session.cwd()
    const taskId = typeof e.taskId === 'string' && e.taskId.trim().length > 0 ? e.taskId.trim() : undefined
    const text = await runTasks($, { cwd, maxWorkers: maxWorkers(options), gate, taskId })
    await save($, cwd)
    await maybeAutoReview($, options, reviewed, cwd)
    return { result: text }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'harness_run: failed, see the debug log.' }))

  on('tool.call', { tool: TOOL_STATUS }, async ($, e) => {
    const result = await statusText($)
    const fresh = e.agentId === undefined && (await takeReviewerRule($, ruled))
    return fresh ? { result, context: [REVIEWER_RULE] } : { result }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'harness_status: failed, see the debug log.' }))

  on('tool.call', { tool: TOOL_COLLECT }, async ($, e) => {
    if (e.agentId !== undefined) return { result: 'harness_collect: main session only.' }
    if (options.autoDelegate !== true) return { result: 'Automatic delegation disabled; inspect existing runs with herdr-jev run-status.' }
    const verify = (e as { verify?: unknown }).verify === true
    const run = await read($, automaticAtom)
    if (verify && run) await saveAutomatic($, { ...run, verifyRequested: true })
    queueAutomaticCollection($, options, gate, automaticRuntime, verify)
    return { result: `${automaticSummary(await read($, automaticAtom))}\nCollection scheduled; inspect harness_status for the result.` }
  }).catch(($, e, next) => next.called ? next(e) : { result: 'Collection requires reconciliation; the existing worker was retained.' })

  on('tool.call', { tool: TOOL_DELEGATE }, async ($, e, next) => {
    if (e.agentId !== undefined) return { result: 'harness_delegate: main session only.' }
    if (Array.isArray((e as unknown as { tasks?: unknown }).tasks)) return { result: await delegateBatch($, e as unknown as Record<string, unknown>, options) }
    const run = await read($, automaticAtom)
    if (options.autoDelegate !== true || run?.state !== 'consult_ready') return { result: 'Read a completed consult with harness_status first.' }
    if ((e as { accept?: unknown }).accept === false) {
      await saveAutomatic($, { ...run, state: 'direct', reason: 'consult_declined' })
      await advanceAutomatic($, options, gate, automaticRuntime)
      return { result: 'Consult declined. Execute directly; queued requests can continue.' }
    }
    await queueAutomatic($, options, gate, automaticRuntime, run.turn, run.task, true, { cwd: run.cwd, model: run.model })
    return { result: automaticSummary(await read($, automaticAtom)) }
  }).catch(($, e, next) => next.called ? next(e) : { result: 'Delegation requires reconciliation; no replacement was launched.' })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    await attempt('router shadow', $, () => recordShadow($, options, e as unknown as Record<string, unknown>))
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true) return ran
    if (!isReviewerResult(e, ran.result)) return ran
    const id = recordOf(ran.result)?.agentId
    const key = typeof id === 'string' ? `agent:${id}` : e.tool_use_id === undefined ? null : `call:${e.tool_use_id}`
    if (key !== null) {
      if (ruled.has(key)) return ran
      ruled.add(key)
    }
    return { ...ran, context: [...(ran.context ?? []), REVIEWER_RULE] } as typeof ran
  }).catch(($, e, next) => next(e))

  on('session.measure', async ($, e, next) => {
    const nextUsage = usageOf(e.context, e.rateLimits)
    await attempt('usage', $, () => update($, usageAtom, () => nextUsage))
    await attempt('persist claude usage', $, () => persistClaudeUsage($, nextUsage))
    const costUsd = (e as { cost?: { usd?: unknown } }).cost?.usd
    if (typeof costUsd === 'number') {
      maybeCheckSessionBudget($, options, costUsd)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    let liveStepId: string | undefined
    await attempt('live tool call', $, async () => {
      liveStepId = await liveToolCall($, options, e)
    })
    let arcStartedAt: number | null = null
    if (e.agentId === undefined) {
      await attempt('arc tool start', $, async () => {
        arcStartedAt = await arcToolCallStart($, e)
      })
    }
    await attempt('pane tool call', $, () => paneToolCall($, options, e.agentId))
    if (e.agentId !== undefined) {
      const agentId = e.agentId
      await attempt('note tool call', $, () =>
        noteToolCall($, agentId, describeTool(String(e.tool), e as unknown as Record<string, unknown>)),
      )
    }
    const toolName = String(e.tool)
    const rawCommand = toolName === 'Bash' ? String((e as unknown as Record<string, unknown>).command ?? '') : ''
    const detected = rawCommand !== ''
      ? classifyCommand(rawCommand).filter((c): c is EvidenceKind => c === 'test' || c === 'lint' || c === 'build' || c === 'ci')
      : []
    const bashStartedAt = detected.length > 0 ? await $.clock.now().catch(() => Date.now()) : 0
    let ran: Awaited<ReturnType<typeof oddToolCall>>
    try {
      ran = await oddToolCall($, options, e, next)
    } catch (error) {
      await attempt('live tool complete', $, () => liveToolComplete($, options, e, liveStepId, { isError: true }))
      if (e.agentId === undefined) {
        await attempt('arc tool finish', $, () => arcToolCallFinish($, e, arcStartedAt, { isError: true }))
      }
      throw error
    }
    await attempt('live tool complete', $, () => liveToolComplete($, options, e, liveStepId, ran))
    if (e.agentId === undefined) {
      await attempt('arc tool finish', $, () => arcToolCallFinish($, e, arcStartedAt, ran))
    }
    if (e.agentId === undefined && ran.deny === undefined) noteTurnCall(toolName, e as unknown as Record<string, unknown>, ran)
    if (ran.deny === undefined && ran.isError !== true && TAINT_EDIT_TOOLS.has(toolName)) {
      const inputObj = e as unknown as Record<string, unknown>
      const editedPath =
        typeof inputObj.file_path === 'string'
          ? inputObj.file_path
          : typeof inputObj.notebook_path === 'string'
            ? inputObj.notebook_path
            : typeof inputObj.path === 'string'
              ? inputObj.path
              : ''
      if (editedPath !== '') recordTurnEditedPath(editedPath)
    }
    if (detected.length > 0 && ran.deny === undefined) {
      await attempt('bash evidence receipt', $, async () => {
        const endedAt = await $.clock.now().catch(() => Date.now())
        const resObj = isRecord(ran.result) ? ran.result : null
        const isInterrupted = resObj?.interrupted === true
        const isOk = ran.isError !== true && !isInterrupted
        const exitCode = typeof resObj?.exitCode === 'number' ? resObj.exitCode : isOk ? 0 : null
        const stdout = typeof ran.result === 'string'
          ? ran.result
          : typeof resObj?.stdout === 'string'
            ? resObj.stdout
            : typeof resObj?.output === 'string'
              ? resObj.output
              : ''
        const stderr = typeof resObj?.stderr === 'string' ? resObj.stderr : ''
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
        const entry: EvidenceEntry = {
          id: `ev-${endedAt}-${++evidenceSeq}`,
          kind: detected[0]!,
          checks: detected,
          command: redactSecrets(rawCommand),
          ok: isOk,
          isInterrupted,
          exitCode,
          ...(combined !== '' ? { output: redactSecrets(combined) } : {}),
          at: endedAt,
          ...(e.agentId === undefined ? {} : { agentId: e.agentId }),
          durationMs: Math.max(0, endedAt - bashStartedAt),
        }
        let recorded: EvidenceEntry = entry
        await update($, evidenceAtom, list => {
          const nextList = recordEvidence(list ?? [], entry)
          recorded = nextList[nextList.length - 1] ?? entry
          return nextList
        })
        if (options.bashReceipts === true) $.ui.log(formatBashReceipt(recorded))
      })
    }
    return ran
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) void onTurnComplete($, options, e.turnId, e.reason)
    if (e.agentId === undefined && e.reason === 'aborted') {
      await attempt('automatic queue after abort', $, async () => {
        const run = await read($, automaticAtom)
        if (!run?.pending?.length || ['direct', 'verified', 'failed', 'unknown'].includes(run.state)) return
        await saveAutomatic($, { ...run, state: 'unknown', reason: 'interrupted' })
        await advanceAutomatic($, options, gate, automaticRuntime)
      })
    }
    await attempt('delegation turn complete', $, () => noteTurnComplete($, e, options))
    await attempt('live turn complete', $, () => liveTurnComplete($, options, e))
    await attempt('arc turn complete', $, () => arcTurnComplete($, options, e))
    if (e.agentId === undefined && !runtime.swept) {
      runtime.swept = true
      await attempt('auto store sweep', $, async () => {
        const [nowMs, sid] = await Promise.all([
          $.clock.now().catch(() => 0),
          $.session.id().catch(() => ''),
        ])
        if (nowMs <= 0) return
        const selfKey = sid.length > 0 ? `harness:auto:${sid}:current` : null
        const res = await sweepAutoStore(
          {
            keys: () => $.store.keys(),
            get: key => $.store.get(key),
            delete: key => $.store.delete(key),
          },
          nowMs,
          selfKey,
        )
        if (res.deleted > 0) {
          $.ui.log(`harness: swept ${res.deleted} stale auto store keys (scanned ${res.scanned})`, { to: 'debug' })
        }
      })
    }
    if (e.agentId === undefined) await attempt('turn card show', $, () => showTurnCard($, options))
    if (e.agentId === undefined && readSessionBudgetUsd(options) > 0) {
      await attempt('session budget check', $, async () => {
        const live = await $.session.usage()
        const costUsd = (live as { cost?: { usd?: unknown } } | null | undefined)?.cost?.usd
        if (typeof costUsd === 'number') {
          maybeCheckSessionBudget($, options, costUsd)
        }
      })
    }
    if (e.agentId !== undefined) {
      const agentId = e.agentId
      await attempt('agent finish receipt', $, async () => {
        const meta = spawnReceipts.get(agentId)
        spawnReceipts.delete(agentId)
        const [now, roster, activities, workersMap, costsMap] = await Promise.all([
          $.clock.now().catch(() => Date.now()),
          read($, rosterIdsAtom).catch(() => ({} as Record<string, number>)),
          read($, activityAtom).catch(() => ({} as Record<string, { startedAt: number; endedAt: number | null; toolCount: number; tokens: number }>)),
          read($, workersAtom).catch(() => ({} as Record<string, HarnessWorkerRow>)),
          read($, costsAtom).catch(() => ({} as Record<string, HarnessCost>)),
        ])
        const act = activities[agentId]
        const worker = workersMap[agentId]
        const cost = costsMap[agentId]
        const name = roster[agentId] !== undefined ? nameFor(roster, agentId, 0) : (meta?.name ?? worker?.taskId ?? agentId)
        const durationMs =
          act?.endedAt != null
            ? act.endedAt - act.startedAt
            : meta !== undefined
              ? now - meta.startedAt
              : worker !== undefined
                ? now - worker.startedAt
                : null
        const toolCount = act?.toolCount ?? worker?.toolCount ?? null
        const costTotal = cost ? cost.input + cost.output + cost.cacheRead + cost.cacheWrite : 0
        const tokens = act?.tokens && act.tokens > 0 ? act.tokens : costTotal > 0 ? costTotal : null
        if (options.agentReceipts === true || (meta !== undefined && meta.cli !== 'claude')) {
          $.ui.log(formatAgentFinishReceipt(name, e.reason === 'answer', durationMs, toolCount, tokens, e.answer || e.reason))
        }
      })
      await attempt('automatic consult complete', $, async () => {
        const run = await read($, automaticAtom)
        if (run?.state !== 'consulting') return
        const result = decideConsultTurn(e)
        if (run.consultAgent === undefined) {
          await saveAutomatic($, { ...run, earlyConsults: [...(run.earlyConsults ?? []), { agentId, state: result.state === 'done' ? 'done' as const : 'failed' as const, report: result.report }].slice(-32) })
          return
        }
        if (run.consultAgent !== agentId) return
        await saveAutomatic($, { ...run, state: result.state === 'done' ? 'consult_ready' : 'failed',
          reason: result.state === 'done' ? 'advisor_decision_required' : 'consult_failed', ...(result.report ? { consultReport: result.report } : {}) })
        if (result.state === 'done') void $.prompt.submit({ text: 'Herdr-Jev consult completed. Read harness_status, decide whether to accept the recommendation, then call harness_delegate.' }).catch(() => {})
      })
      await attempt('codex cleanup', $, () => cleanupAgent(externalPorts($), external, agentId))
      await attempt('external stop', $, async () => {
        const now = await $.clock.now()
        await update($, externalAtom, rows => {
          const row = rows[agentId]
          return row === undefined || row.status !== 'running' ? rows : { ...rows, [agentId]: stopExternal(row, now) }
        })
      })
      await attempt('turn complete', $, async () => {
        const cwd = await $.session.cwd()
        const outcome = await onWorkerTurnComplete($, gate, { agentId, answer: e.answer, reason: e.reason }, cwd)
        if (outcome.toast !== null) {
          const isWarn = /requires changes|needs you|not started/i.test(outcome.toast)
          const isErr = /failed/i.test(outcome.toast)
          notifyToast($, {
            source: 'worker',
            text: outcome.toast,
            severity: isErr ? 'error' : isWarn ? 'warn' : 'info',
            timeoutMs: 8000,
            options,
          })
        }
        if (outcome.settled && autoRun(options)) {
          await runTasks($, { cwd, maxWorkers: maxWorkers(options), gate })
        }
        await save($, cwd)
        if (outcome.allVerified) scheduleHide($)
        await maybeAutoReview($, options, reviewed, cwd)
      })
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const [plan, asks, waiting, isHidden, claimWarnings, turnCardView] = await Promise.all([
      read($, planAtom),
      read($, needsYouAtom),
      read($, waitAtom),
      read($, isHiddenAtom),
      read($, claimWarningsAtom),
      readTurnCardView($, options),
    ])

    const showClaims = (e.surface === 'terminal' || e.surface === 'desktop') && claimWarnings.length > 0
    const planState = plan !== null && !isHidden ? bandState(plan, asks.length) : null
    const urgentPlan = planState !== null && (asks.length > 0 || planState.word === 'needs you' || planState.word === 'failed')

    let crewSummary: string | null = null
    let crewAlerts: string[] = []
    if (liveEnabled(options)) {
      const placed = (await $.ui.panes().catch(() => [])).some(p => p.id === MOD_PANE_ID && p.isPlaced)
      if (!placed) {
        const { model } = await crewModelNow($)
        crewAlerts = attentionLines(model)
        if (crewAlerts.length > 0) {
          const queued = (await read($, automaticAtom))?.pending?.length ?? 0
          crewSummary = bandText(model, await $.clock.now(), queued)
        }
      }
    }

    const showWait = waiting !== null && !isHidden && !urgentPlan
    if (!urgentPlan && crewAlerts.length === 0 && !showWait && !showClaims && turnCardView === null) {
      return next(e)
    }

    const rendered = await next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const rows: unknown[] = []

    if (urgentPlan && plan !== null && planState !== null) {
      const counts = countTasks(plan)
      const needsCount = Math.max(asks.length, counts.needsYou)
      const isFailure = planState.word === 'failed'
      const failedTitle = planState.failed?.title ?? planState.task?.title ?? ''
      const labelText = isFailure
        ? failedTitle !== ''
          ? `Failed: ${fit(failedTitle, 48)}`
          : 'Task failed'
        : `Needs you (${needsCount}): ${fit(asks[0]?.question ?? planState.task?.title ?? 'action required', 48)}`
      rows.push(
        <Box key="urgent-plan" flexDirection="row" alignItems="center" columnGap={1} paddingX={1}>
          <Text color={isFailure ? 'error' : 'warning'}>{isFailure ? '!' : '?'}</Text>
          <Text weight="semibold" color={isFailure ? 'error' : 'warning'} wrap="truncate-end">
            {labelText}
          </Text>
          <Box flexGrow={1} />
          <Button
            key="open-tasks"
            plain
            dimColor
            label="Open Tasks"
            onPress={async () => {
              await update($, jevTabAtom, () => 'tasks')
              paneWanted()
              await openJevPane($, options, { focus: true })
            }}
          />
          <Button key="hide" plain dimColor label="×" onPress={() => update($, isHiddenAtom, () => true)} />
        </Box>,
      )
    }

    if (crewAlerts.length > 0) {
      rows.push(
        <Box key="crew-urgent" flexDirection="column" paddingX={1}>
          {crewSummary !== null && (
            <Box key="crew-head" flexDirection="row" columnGap={1}>
              <Button
                key="crew-open"
                plain
                label={crewSummary}
                onPress={async () => {
                  paneWanted()
                  await openJevPane($, options, { focus: true })
                }}
              />
            </Box>
          )}
          {crewAlerts.map((line, i) => (
            <Text key={`crew-l${i}`} dimColor wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Box>,
      )
    }

    if (showWait && waiting !== null) {
      rows.push(
        <Box key="wait-alert" flexDirection="row" columnGap={1} paddingX={1}>
          <Text color="warning">!</Text>
          <Text color="warning" wrap="truncate-end">{waiting.text}</Text>
        </Box>,
      )
    }

    if (showClaims) {
      const hidden = claimWarnings.length - SHOWN_WARNINGS
      rows.push(
        <Box key="claims-list" flexDirection="column" paddingX={1}>
          {claimWarnings.slice(0, SHOWN_WARNINGS).map((warning, i) => (
            <Text key={`cw-${i}`} color="warning" wrap="truncate-end">
              {warningLine(warning)}
            </Text>
          ))}
          {hidden > 0 && <Text dimColor>{`+${hidden} more unverified`}</Text>}
        </Box>,
      )
    }

    if (turnCardView !== null) {
      rows.push(renderTurnCardRow({ Box, Button, Text }, $, turnCardView))
    }

    return (
      <Box key={showClaims ? 'claims' : 'jev-above-band'} flexDirection="column">
        {rendered}
        {rows}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    const maxCols = e.props.maxColumns
    if (maxCols < 6) return next(e)

    const [plan, asks, waiting, isHidden, externalMap, automatic, workersMap] = await Promise.all([
      read($, planAtom),
      read($, needsYouAtom),
      read($, waitAtom),
      read($, isHiddenAtom),
      read($, externalAtom),
      read($, automaticAtom),
      read($, workersAtom),
    ])

    const { Box, Text } = $.ui.resolve(e)
    const pill = (key: string, glyph: string, label: string, color?: string, dim?: boolean) => {
      const text = fit(`${glyph} ${label}`, maxCols)
      return (
        <Box key={key} flexDirection="row">
          <Text color={color} dimColor={dim} tabular wrap="truncate-end">
            {text}
          </Text>
        </Box>
      )
    }

    if (plan !== null && !isHidden) {
      const counts = countTasks(plan)
      const state = bandState(plan, asks.length)
      const share = percent(counts.settled, counts.total)
      const needsCount = Math.max(asks.length, counts.needsYou)
      if (needsCount > 0) return pill('beside-needs', '?', `${needsCount} needs you`, 'warning')
      if (state.word === 'failed') return pill('beside-fail', '!', 'failed', 'error')
      if (state.word === 'all verified') return pill('beside-done', '✓', `${counts.settled}/${counts.total}`, 'success')
      const compactLabel = maxCols >= 14 ? `${counts.settled}/${counts.total} ${share}%` : `${counts.settled}/${counts.total}`
      return pill('beside-plan', state.glyph, compactLabel, state.hue === 'dim' ? undefined : state.hue, state.hue === 'dim')
    }

    const running = runningExternal(externalMap)
    const native = Object.keys(workersMap).length
    if (running > 0 && native === 0) {
      return pill('beside-ext', '●', `${native}n · ${running}e`, 'claude')
    }

    if (liveEnabled(options)) {
      const { model } = await crewModelNow($)
      const liveRows = model.rows.filter(r => r.signal === 'running' || r.signal === 'waiting' || r.signal === 'slow' || r.signal === 'quiet')
      const failedRows = model.rows.filter(r => r.signal === 'failed' && !isReapedLine(r.line))
      const queued = automatic?.pending?.length ?? 0
      if (failedRows.length > 0) return pill('beside-crew-fail', '✗', `${failedRows.length} failed`, 'error')
      if (liveRows.length > 0) {
        const suffix = queued > 0 && maxCols >= 16 ? ` · ${queued}q` : ''
        return pill('beside-crew', '●', `${liveRows.length} active${suffix}`, 'success')
      }
      if (queued > 0) return pill('beside-queue', '○', `${queued} queued`, undefined, true)
    }

    if (running > 0) {
      return pill('beside-ext', '●', `${native}n · ${running}e`, 'claude')
    }

    const activeAuto = automatic !== null && !['direct', 'verified', 'failed'].includes(automatic.state) ? automatic : null
    if (activeAuto !== null) return pill('beside-auto', '●', `Jev ${activeAuto.state}`, 'claude')

    if (waiting !== null && !isHidden) return pill('beside-wait', '!', 'waiting', 'warning')

    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    if (e.props.maxRows <= 0) return next(e)

    const [plan, asks, waiting, isHidden, externalMap, automatic, workersMap, isReviewing, lastReview, jevHint] = await Promise.all([
      read($, planAtom),
      read($, needsYouAtom),
      read($, waitAtom),
      read($, isHiddenAtom),
      read($, externalAtom),
      read($, automaticAtom),
      read($, workersAtom),
      read($, isReviewRunningAtom),
      read($, reviewAtom),
      read($, jevHintAtom),
    ])

    const running = runningExternal(externalMap)
    const native = Object.keys(workersMap).length
    const activeAuto = automatic !== null && !['direct', 'verified', 'failed'].includes(automatic.state) ? automatic : null
    const now = await $.clock.now()
    const { Box, Text } = $.ui.resolve(e)

    let statusNode: unknown = null
    let plainSummary = ''

    if (plan !== null && !isHidden) {
      const workers = Object.values(workersMap)
      const counts = countTasks(plan)
      const state = bandState(plan, asks.length)
      const share = percent(counts.settled, counts.total)
      const stats = `${counts.settled}/${counts.total}`
      const pct = `${share}%`
      const shown = state.task
      const failedTitle = state.failed === undefined || state.failed.id === shown?.id ? null : state.failed.title
      const note = [bandNote(state.word, failedTitle, isReviewing, phase(lastReview)), proxyNote(), waiting?.text ?? '', jevHint]
        .filter(one => one !== '')
        .join(' · ')
      const elapsed = shown === undefined || state.word === 'all verified' ? '' : elapsedOf(shown, workers, now)
      const title = state.word === 'all verified' ? 'Done' : (shown?.title ?? '')
      const bar = compactBar(share, e.props.columns >= 80 ? 8 : 5)
      const extraWorkers = running > 0 ? workersText(workers.length, running) : ''

      plainSummary = [
        `Jev ${state.glyph}`,
        title !== '' ? fit(title, 28) : '',
        `${stats} ${pct}`,
        note,
        elapsed,
        counts.approved > 0 ? `approved ${counts.approved}` : '',
        extraWorkers,
      ]
        .filter(Boolean)
        .join(' · ')

      statusNode = (
        <Box key="jev-status-line" flexDirection="row" columnGap={1}>
          <Text dimColor>Jev</Text>
          <Text {...hueProps(state.hue)}>{state.glyph}</Text>
          {title !== '' && <Text wrap="truncate-end">{fit(title, Math.max(10, Math.floor(e.props.columns * 0.28)))}</Text>}
          <Box key="status-bar" flexDirection="row" flexShrink={0}>
            {bar.filled.length > 0 && <Text {...hueProps(state.hue)}>{bar.filled}</Text>}
            {bar.empty.length > 0 && <Text dimColor>{bar.empty}</Text>}
          </Box>
          <Text tabular>{stats}</Text>
          <Text weight="semibold" tabular {...hueProps(pctHue(state.word))}>{pct}</Text>
          {note !== '' && <Text weight="semibold" {...hueProps(state.hue)} wrap="truncate-end">{note}</Text>}
          {elapsed !== '' && <Text dimColor tabular>{elapsed}</Text>}
          {counts.approved > 0 && <Text dimColor tabular>{`approved ${counts.approved}`}</Text>}
          {extraWorkers !== '' && <Text key="workers" dimColor>{extraWorkers}</Text>}
        </Box>
      )
    } else {
      let crewText: string | null = null
      if (liveEnabled(options)) {
        const placed = (await $.ui.panes().catch(() => [])).some(p => p.id === MOD_PANE_ID && p.isPlaced)
        if (!placed) {
          const { model } = await crewModelNow($)
          const queued = automatic?.pending?.length ?? 0
          crewText = bandText(model, now, queued)
        }
      }

      if (running > 0 && native === 0) {
        plainSummary = `Jev · ${workersText(native, running)}`
        statusNode = (
          <Box key="jev-status-line" flexDirection="row" columnGap={1}>
            <Text color="claude">●</Text>
            <Text key="workers" dimColor tabular wrap="truncate-end">{workersText(native, running)}</Text>
          </Box>
        )
      } else if (crewText !== null) {
        const extraWorkers = running > 0 ? workersText(native, running) : ''
        plainSummary = extraWorkers !== '' ? `Jev · ${crewText} · ${extraWorkers}` : `Jev · ${crewText}`
        statusNode = (
          <Box key="jev-status-line" flexDirection="row" columnGap={1}>
            <Text dimColor>Jev</Text>
            <Text dimColor tabular wrap="truncate-end">{crewText}</Text>
            {extraWorkers !== '' && <Text key="workers" dimColor tabular>{extraWorkers}</Text>}
          </Box>
        )
      } else if (activeAuto !== null) {
        const detail = activeAuto.stages.map(stage => `${stage.client}/${shortModel(stage.model)}`).join(' · ') || activeAuto.reason
        plainSummary = `Jev · ${activeAuto.state} · ${detail}`
        statusNode = (
          <Box key="jev-status-line" flexDirection="row" columnGap={1}>
            <Text color="claude">●</Text>
            <Text dimColor wrap="truncate-end">{plainSummary}</Text>
          </Box>
        )
      } else if (running > 0) {
        plainSummary = `Jev · ${workersText(native, running)}`
        statusNode = (
          <Box key="jev-status-line" flexDirection="row" columnGap={1}>
            <Text color="claude">●</Text>
            <Text key="workers" dimColor tabular wrap="truncate-end">{workersText(native, running)}</Text>
          </Box>
        )
      } else if (waiting !== null && !isHidden) {
        plainSummary = `Jev · ${waiting.text}`
        statusNode = (
          <Box key="jev-status-line" flexDirection="row" columnGap={1}>
            <Text color="warning">!</Text>
            <Text color="warning" wrap="truncate-end">{waiting.text}</Text>
          </Box>
        )
      } else if (jevHint !== '') {
        plainSummary = jevHint
        statusNode = (
          <Box key="jev-status-line" flexDirection="row" columnGap={1}>
            <Text dimColor wrap="truncate-end">{jevHint}</Text>
          </Box>
        )
      }
    }

    if (statusNode === null) return next(e)

    if (e.props.text !== null) {
      if (e.props.maxRows >= 2) {
        const rendered = await next(e)
        return (
          <Box key="jev-status-wrap" flexDirection="column">
            {rendered}
            {statusNode}
          </Box>
        )
      }
      if (!e.props.isManaged) {
        return next({ ...e, props: { ...e.props, text: `${e.props.text} · ${plainSummary}` } })
      }
      return next(e)
    }

    return statusNode
  }).catch(($, e, next) => next(e))
}
