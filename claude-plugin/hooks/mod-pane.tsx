import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, PluginOptions } from 'claude-code'
import type {
  Activity,
  AgentViewMode,
  ArcPaletteMode,
  ArcSkinMode,
  DelegationRow,
  DoctorCheck,
  EvidenceEntry,
  EvidenceFilter,
  HarnessCost,
  HarnessExternalRow,
  HarnessHumanAsk,
  HarnessPlan,
  HarnessUsage,
  HarnessWorkerRow,
  JevTab,
  OddView,
} from '../types'
import { CLI_THEME, avatar, cliKind, nameFor, normalizeCliName, parseRosterFile } from './identity-core'
import type { CliKind } from './identity-core'
import { proposalAction, toggleDiff, visibleProposals } from './improve'
import { noteAgents } from './jev-state'
import { elapsedWord, isGenericHeartbeat, percentOf, resetActivity, tokensDown } from './activity'
import type { RichActivity } from './activity'
import { markUserClosed, paneWanted, resetAutoOpen } from './activity-hooks'
import { ArcDiffCard, parseUnifiedDiffFiles } from './arc-diff-card'
import { renderArcShimmerFallback } from './arc-shimmer-client'
import {
  arcColors,
  arcPaneBg,
  formatClockTimer,
  formatStepDuration,
  normalizeArcPalette,
  normalizeArcSkinMode,
  toolStepIcon,
} from './arc-theme'
import { clearCrewMember, currentTick, emptyCrew, reducedMotion, resetCrew, syncFrames } from './pane-crew'
import { terminateAgent } from './terminate'
import { roleMarkOf, variantOf } from './art-core'
import type { RoleMark } from './art-core'
import { formatDoctorSummary, formatDoctorText, runDoctorChecks } from './doctor'
import type { DoctorPorts } from './doctor'
import { Art } from './pane-art'
import {
  PlanBlock,
  isOpenPlan,
  notePaneGone,
  notePaneRender,
  readPlans,
  resetPlanHosting,
  schedulePlanFade,
  visiblePlans,
} from './pane-plans'
import { buildCrew, headerText, isReapedLine, reportLines } from './pane-rows'
import type { CrewInput, CrewModel, CrewRow } from './pane-rows'
import { SWARM_GRID_THRESHOLD, SwarmGridView } from './pane-swarm-grid'
import type { SwarmGridItem } from './pane-swarm-grid'
import {
  DoctorTab,
  EvidenceTab,
  PaneShell,
  evidenceFallbackText,
  sanitizeCode,
  tasksFallbackText,
} from './pane-tabs'
import type { TabBadges } from './pane-tabs'
import { latestByKind, redactSecrets } from './receipts'
import { invalidateModelCache, liveObservedActivities, scheduleExternalDiscovery } from './delegation'
import {
  formatPinnedLine,
  formatPinsReport,
  readRoutingConfig,
  setRoutingPin,
  unsetRoutingPin,
} from './routing-config'
import { costText } from './visual'

export const MOD_PANE_ID = 'jev'
const ROSTER_FILE = '.config/jev/roster.json'

export type AgentState = 'working' | 'queued' | 'done' | 'failed'
export type AgentRow = {
  id: string
  actId?: string | null
  kind: CliKind
  cli: string
  model: string
  effort: string | null
  title?: string | null
  phase: string
  status?: string | null
  state: AgentState
  percent: number | null
  detail: string
  toolCount?: number
  lastTool?: string | null
  costUsd?: number | null
  eventsFile?: string | null
  source?: 'delegation' | 'external-run'
  role: RoleMark | null
  act: RichActivity | null
}
export type ModData = {
  delegations: DelegationRow[]
  roster: Record<string, number>
  plan: HarnessPlan | null
  asks: HarnessHumanAsk[]
  workers: Record<string, HarnessWorkerRow>
  external: Record<string, HarnessExternalRow>
  usage: HarnessUsage | null
  activity?: Record<string, RichActivity>
  costs?: Record<string, HarnessCost>
}

const planAtom = atom({ plugin: 'herdr-jev', key: 'plan' } as const, null)
const workersAtom = atom({ plugin: 'herdr-jev', key: 'workers' } as const, {})
const needsYouAtom = atom({ plugin: 'herdr-jev', key: 'needsYou' } as const, [])
const externalAtom = atom({ plugin: 'herdr-jev', key: 'external' } as const, {})
const costsAtom = atom({ plugin: 'herdr-jev', key: 'costs' } as const, {})
const delegationsAtom = atom({ plugin: 'herdr-jev', key: 'delegations' } as const, [], { shape: 'delegations-1' })
const rosterIdsAtom = atom({ plugin: 'herdr-jev', key: 'rosterIds' } as const, {}, { shape: 'roster-1' })
const oddAtom = atom({ plugin: 'herdr-jev', key: 'odd' } as const, { repo: '', current: null, features: [], phase: null } as OddView, { shape: 'odd-1' })
const proposalsAtom = atom({ plugin: 'herdr-jev', key: 'proposals' } as const, [], { shape: 'proposals-1' })
const proposalExpandedAtom = atom({ plugin: 'herdr-jev', key: 'proposalExpanded' } as const, '')
const usageAtom = atom({ plugin: 'herdr-jev', key: 'usage' } as const, null)

const activityAtom = atom({ plugin: 'herdr-jev', key: 'activity' } as const, {}, { shape: 'activity-1' })
const crewAtom = atom({ plugin: 'herdr-jev', key: 'crew' } as const, emptyCrew())
const pageAtom = atom({ plugin: 'herdr-jev', key: 'crewPage' } as const, 0)
const progressAtom = atom({ plugin: 'herdr-jev', key: 'flowProgress' } as const, null)
const expandedAtom = atom({ plugin: 'herdr-jev', key: 'expandedAgents' } as const, {})
const showAllHistoryAtom = atom({ plugin: 'herdr-jev', key: 'showAllHistory' } as const, false)
const showAllSwarmDoneAtom = atom({ plugin: 'herdr-jev', key: 'showAllSwarmDone' } as const, false)
const showReapedAtom = atom({ plugin: 'herdr-jev', key: 'showReaped' } as const, false)
export const agentViewModeAtom = atom({ plugin: 'herdr-jev', key: 'agentViewMode' } as const, 'auto' as AgentViewMode)
export const jevTabAtom = atom({ plugin: 'herdr-jev', key: 'jevTab' } as const, 'agents' as JevTab)
export const arcSkinAtom = atom({ plugin: 'herdr-jev', key: 'arcSkin' } as const, null as ArcSkinMode | null)
export const arcPaletteAtom = atom({ plugin: 'herdr-jev', key: 'arcPalette' } as const, null as ArcPaletteMode | null)
const expandedStepsAtom = atom({ plugin: 'herdr-jev', key: 'expandedSteps' } as const, {} as Record<string, boolean>)
const proposalDiffTabAtom = atom({ plugin: 'herdr-jev', key: 'proposalDiffTab' } as const, {} as Record<string, number>)
const evidenceAtom = atom({ plugin: 'herdr-jev', key: 'evidence' } as const, [] as EvidenceEntry[])
const selectedEvidenceIdAtom = atom({ plugin: 'herdr-jev', key: 'selectedEvidenceId' } as const, null as string | null)
const evidenceFilterAtom = atom({ plugin: 'herdr-jev', key: 'evidenceFilter' } as const, 'all' as EvidenceFilter)
const doctorChecksAtom = atom({ plugin: 'herdr-jev', key: 'doctorChecks' } as const, [] as DoctorCheck[])
const doctorShowPassingAtom = atom({ plugin: 'herdr-jev', key: 'doctorShowPassing' } as const, false)
const WORKER_CLI = { 'claude-subagent': 'claude', codex: 'codex', agy: 'agy', kimi: 'kimi', opencode: 'opencode' } as const

const WORKER_ROLE: Record<string, RoleMark> = { implementer: 'implement', reviewer: 'review', reader: 'explore' }
const HISTORY_PREVIEW = 5
const TIMELINE_PREVIEW = 24
const HERO_CARD_MAX = 3
const HERO_INLINE_STEPS = 4
const BIDI_INVISIBLE_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g
const HOME_PATH_RE = /(?<![A-Za-z0-9._\-/])\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/|[^A-Za-z0-9._-]|$)/g
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
export const cleanSnippet = (text: string): string =>
  redactSecrets(text.replace(/\r\n?/g, '\n'))
    .replace(BIDI_INVISIBLE_RE, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$)/g, '$1$2')
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*•>]\s+)/gm, '')
    .replace(HOME_PATH_RE, '~')
    .replace(/\s+/g, ' ')
    .trim()
export function formatClaudeModelDisplay(rawModel: string): string {
  const clean = cleanSnippet(rawModel)
    .replace(/\[[^\]]+\]$/, '')
    .replace(/^claude-/i, '')
    .replace(/-\d{8}$/, '')
    .replace(/-(\d+)-(\d+)$/, ' $1.$2')
    .replace(/-(\d+(?:\.\d+)?)$/, ' $1')
  if (clean === '' || clean === '?') return 'Claude'
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}
const realPercent = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : null

function meaningfulText(...candidates: (string | null | undefined)[]): string {
  for (const candidate of candidates) {
    const clean = cleanSnippet(candidate ?? '')
    if (clean !== '' && !isGenericHeartbeat(clean)) return clean
  }
  for (const candidate of candidates) {
    const clean = cleanSnippet(candidate ?? '')
    if (clean !== '') return clean
  }
  return ''
}

const extractBareRunId = (id: string): string | undefined => {
  const idx = id.lastIndexOf('run-')
  if (idx < 0 || (idx > 0 && id[idx - 1] !== '-')) return undefined
  const tail = id.slice(idx + 4)
  if (tail.length === 0) return undefined
  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail.charCodeAt(i)
    if (ch < 48 || ch > 57) return undefined
  }
  return id.slice(idx)
}

const normalizeFileKey = (path: string | undefined): string | undefined => {
  if (path === undefined) return undefined
  const normalized = path.trim().replaceAll('\\', '/').replace(/\/+/g, '/')
  if (normalized === '') return undefined
  let end = normalized.length
  while (end > 1 && normalized[end - 1] === '/') {
    if (end === 3 && normalized[1] === ':' && /[A-Za-z]/.test(normalized[0]!)) break
    end -= 1
  }
  return end === normalized.length ? normalized : normalized.slice(0, end)
}

function inferUnclaimedCli(act: RichActivity): string {
  const fromMeta = normalizeCliName(act.cli)
  if (fromMeta !== '') return fromMeta
  const idLower = act.id.toLowerCase()
  if (idLower.startsWith('opencode-') || idLower === 'opencode') return 'opencode'
  if (idLower.startsWith('codex-') || idLower === 'codex') return 'codex'
  if (idLower.startsWith('agy-') || idLower.startsWith('antigravity-')) return 'agy'
  if (idLower.startsWith('kimi-')) return 'kimi'
  const modelLower = (act.model ?? '').toLowerCase()
  if (modelLower.includes('opencode')) return 'opencode'
  if (modelLower.startsWith('antigravity') || modelLower.startsWith('gemini')) return 'agy'
  return 'claude'
}

function formatCostUsd(cost: number | null | undefined): string {
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return ''
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`
}

function formatToolsCount(act: RichActivity | null): string {
  if (act === null || act.toolCount <= 0) return ''
  return `${act.toolCount} ${act.toolCount === 1 ? 'tool' : 'tools'}`
}

export function formatExternalModelLabel(cli: string, rawModel: string | null | undefined, effort?: string | null): string {
  const clean = cleanSnippet(rawModel ?? '')
  if (clean === '' || clean === '?') return ''
  const slash = clean.indexOf('/')
  const shortModel =
    slash > 0 && clean.slice(0, slash).toLowerCase().startsWith(cli.toLowerCase())
      ? clean.slice(slash + 1)
      : clean
  if (effort && effort !== '' && !shortModel.toLowerCase().endsWith(`-${effort.toLowerCase()}`)) {
    return `${shortModel}-${effort}`
  }
  return shortModel
}

function externalActionSummary(act: RichActivity | null | undefined, fallbackDetail?: string): string {
  const toolPart =
    act?.lastTool !== undefined && act.lastTool !== ''
      ? act.lastToolSummary !== undefined && act.lastToolSummary !== ''
        ? act.lastToolSummary.toLowerCase().startsWith(act.lastTool.toLowerCase())
          ? act.lastToolSummary
          : `${act.lastTool} ${act.lastToolSummary}`
        : act.lastTool
      : ''
  return meaningfulText(
    act?.status === 'blocked' ? (act.statusMessage || act.statusReason) : undefined,
    toolPart,
    act?.line,
    fallbackDetail,
    act?.snippet,
  )
}

function isExternalRow(r: AgentRow): boolean {
  return r.source === 'external-run' || r.cli !== 'claude' || r.eventsFile != null || r.act?.source === 'external-run' || r.act?.eventsFile !== undefined
}

function statusWordFor(row: AgentRow, viewWord: string): string {
  if (row.state === 'queued') return STATE_WORD.queued
  if (row.state === 'done') return row.status === 'idle' ? 'idle' : 'done'
  if (row.state === 'failed') return row.status === 'error' ? 'error' : 'failed'
  if (row.status === 'blocked' || row.status === 'retry' || row.status === 'idle' || row.status === 'error') return row.status
  return viewWord
}

function mergeActivityMaps(
  base: Record<string, RichActivity> | undefined,
  extra: Record<string, RichActivity>,
): Record<string, RichActivity> {
  const out: Record<string, RichActivity> = { ...(base ?? {}) }
  for (const [id, next] of Object.entries(extra)) {
    const prev = out[id]
    if (
      prev === undefined ||
      next.updatedAt > prev.updatedAt ||
      next.toolCount > prev.toolCount ||
      (next.end !== null && prev.end === null)
    ) {
      out[id] = next
    }
  }
  return out
}

export function agentRows(data: ModData): AgentRow[] {
  const rows = new Map<string, AgentRow>()
  for (const run of data.delegations) {
    const rawCli = WORKER_CLI[run.worker as keyof typeof WORKER_CLI] ?? run.worker
    const cli = normalizeCliName(rawCli) || rawCli
    const act = data.activity?.[run.act ?? ''] ?? null
    const state: AgentState =
      run.state === 'running'
        ? act?.end === 'done'
          ? 'done'
          : act?.end === 'failed'
            ? 'failed'
            : 'working'
        : run.state === 'queued'
          ? 'queued'
          : run.state === 'done'
            ? 'done'
            : 'failed'
    const cleanTask = clip(cleanSnippet(run.task), 60)
    const model = run.model && run.model !== '?' ? run.model : (act?.model ?? '?')
    rows.set(run.id, {
      id: run.id,
      actId: act?.id ?? run.act ?? null,
      kind: cliKind(cli, model === '?' ? null : model),
      cli,
      model,
      effort: run.effort,
      title: act?.title ?? (cleanTask !== '' ? cleanTask : null),
      phase: act?.status ?? run.class,
      status: act?.status ?? null,
      state,
      percent: percentOf(act ?? undefined),
      detail: cleanTask !== '' ? cleanTask : clip(act?.lastToolSummary ?? act?.line ?? '', 60),
      toolCount: act?.toolCount ?? 0,
      lastTool: act?.lastTool ?? null,
      costUsd: act?.costUsd ?? null,
      eventsFile: act?.eventsFile ?? null,
      source: act?.source ?? 'delegation',
      role: roleMarkOf(run.class),
      act,
    })
  }
  for (const worker of Object.values(data.workers)) {
    const task = data.plan?.tasks.find(t => t.id === worker.taskId)
    const act = data.activity?.[worker.agentId] ?? null
    const taskTitle = task?.title ? clip(cleanSnippet(task.title), 60) : null
    rows.set(worker.agentId, {
      id: worker.agentId,
      kind: cliKind('claude', worker.model ?? act?.model ?? null),
      cli: 'claude',
      model: worker.model ?? act?.model ?? '?',
      effort: task?.effort ?? act?.effort ?? null,
      title: taskTitle ?? act?.title ?? null,
      phase: task?.state ?? 'running',
      status: act?.status ?? null,
      state: task?.state === 'failed' ? 'failed' : task?.state === 'done' ? 'done' : 'working',
      percent: percentOf(act ?? undefined),
      detail: worker.lastTool ?? taskTitle ?? '',
      toolCount: act?.toolCount ?? worker.toolCount ?? 0,
      lastTool: act?.lastTool ?? worker.lastTool ?? null,
      role: WORKER_ROLE[worker.role] ?? null,
      act,
    })
  }
  for (const ext of Object.values(data.external)) {
    const cli = normalizeCliName(ext.client) || ext.client
    const act = data.activity?.[ext.agentId] ?? null
    const model = ext.model ?? act?.model ?? '?'
    rows.set(ext.agentId, {
      id: ext.agentId,
      kind: cliKind(cli, model === '?' ? null : model),
      cli,
      model,
      effort: act?.effort ?? null,
      title: act?.title ?? null,
      phase: act?.status ?? ext.status,
      status: act?.status ?? null,
      state:
        act?.end === 'done'
          ? 'done'
          : act?.end === 'failed'
            ? 'failed'
            : ext.status === 'running'
              ? 'working'
              : ext.status === 'done'
                ? 'done'
                : 'failed',
      percent: percentOf(act ?? undefined),
      detail: clip(act?.lastToolSummary || act?.line || ext.lastLine, 60),
      toolCount: act?.toolCount ?? 0,
      lastTool: act?.lastTool ?? null,
      costUsd: act?.costUsd ?? null,
      eventsFile: act?.eventsFile ?? null,
      role: null,
      act,
    })
  }
  const claimed = new Set<string>()
  const claimedRows = new Map<string, AgentRow>()
  const claimedFiles = new Set<string>()
  const registerClaim = (key: string | null | undefined, row: AgentRow): void => {
    if (key == null || key === '') return
    claimed.add(key)
    claimedRows.set(key, row)
  }
  for (const r of rows.values()) {
    registerClaim(r.id, r)
    const bareRun = extractBareRunId(r.id)
    if (bareRun !== undefined) registerClaim(bareRun, r)
    registerClaim(r.act?.id, r)
    registerClaim(r.actId, r)
    const fileKey = normalizeFileKey(r.eventsFile ?? r.act?.eventsFile)
    if (fileKey !== undefined) claimedFiles.add(fileKey)
  }
  for (const act of Object.values(data.activity ?? {})) {
    const fileKey = normalizeFileKey(act.eventsFile)
    if (claimed.has(act.id) || (fileKey !== undefined && claimedFiles.has(fileKey))) continue
    if (act.parentRunId !== undefined && claimed.has(act.parentRunId)) {
      const parentRow = claimedRows.get(act.parentRunId)
      if (parentRow !== undefined) {
        const parentAct = parentRow.act
        const mergedAct: RichActivity =
          parentAct === null
            ? { ...act, id: parentRow.actId ?? parentRow.id, source: parentRow.source ?? 'delegation' }
            : {
                ...parentAct,
                model: parentAct.model && parentAct.model !== '?' ? parentAct.model : act.model,
                status: parentAct.end === null ? (act.status ?? parentAct.status) : parentAct.status,
                statusReason: parentAct.end === null ? (act.statusReason ?? parentAct.statusReason) : parentAct.statusReason,
                statusMessage: parentAct.end === null ? (act.statusMessage ?? parentAct.statusMessage) : parentAct.statusMessage,
                toolCount: Math.max(parentAct.toolCount, act.toolCount),
                lastTool: act.lastTool ?? parentAct.lastTool,
                lastToolSummary: act.lastToolSummary ?? parentAct.lastToolSummary,
                lastReceipt: act.lastReceipt ?? parentAct.lastReceipt,
                lastVerification: act.lastVerification ?? parentAct.lastVerification,
                tokens: Math.max(parentAct.tokens, act.tokens),
                inputTokens: parentAct.inputTokens ?? act.inputTokens,
                outputTokens: parentAct.outputTokens ?? act.outputTokens,
                cacheReadTokens: parentAct.cacheReadTokens ?? act.cacheReadTokens,
                costUsd: parentAct.costUsd ?? act.costUsd,
                timeline: (parentAct.timeline?.length ?? 0) >= (act.timeline?.length ?? 0) ? parentAct.timeline : act.timeline,
              }
        parentRow.act = mergedAct
        if (parentRow.model === '?' && mergedAct.model) parentRow.model = mergedAct.model
        if (parentRow.state === 'working' && mergedAct.status) {
          parentRow.status = mergedAct.status
          parentRow.phase = mergedAct.status
        }
        parentRow.toolCount = Math.max(parentRow.toolCount ?? 0, mergedAct.toolCount)
        parentRow.lastTool = mergedAct.lastTool ?? parentRow.lastTool
        parentRow.costUsd = mergedAct.costUsd ?? parentRow.costUsd
      }
      continue
    }
    const cli = inferUnclaimedCli(act)
    const model = act.model && act.model !== '' ? act.model : '?'
    const status = act.status ?? null
    const state: AgentState =
      act.end === 'done'
        ? 'done'
        : act.end === 'failed' || status === 'error'
          ? 'failed'
          : act.pidAlive === false || status === 'idle'
            ? 'done'
            : 'working'
    const extDetail = cli !== 'claude' ? externalActionSummary(act) : ''
    rows.set(`act-${act.id}`, {
      id: act.id,
      kind: cliKind(cli, model === '?' ? null : model),
      cli,
      model,
      effort: act.effort ?? null,
      title: act.title ?? null,
      phase: status ?? act.phase ?? (cli === 'claude' ? 'subagent' : 'running'),
      status,
      state,
      percent: percentOf(act),
      detail: clip(extDetail !== '' ? extDetail : (act.lastToolSummary || act.line || act.snippet), 60),
      toolCount: act.toolCount,
      lastTool: act.lastTool ?? null,
      costUsd: act.costUsd ?? null,
      eventsFile: act.eventsFile ?? null,
      source: act.source,
      role: null,
      act,
    })
  }
  return [...rows.values()]
}

export async function readModData($: EngineInterface): Promise<ModData> {
  const [delegations, roster, plan, asks, workers, external, usage, atomActivity, costs] = await Promise.all([
    read($, delegationsAtom),
    read($, rosterIdsAtom),
    read($, planAtom),
    read($, needsYouAtom),
    read($, workersAtom),
    read($, externalAtom),
    read($, usageAtom),
    read($, activityAtom),
    read($, costsAtom),
  ])
  const liveExternal = liveObservedActivities()
  return {
    delegations,
    roster,
    plan,
    asks,
    workers,
    external,
    usage,
    activity: Object.keys(liveExternal).length === 0 ? atomActivity : mergeActivityMaps(atomActivity as Record<string, RichActivity>, liveExternal),
    costs,
  }
}

export function crewInputs(rows: AgentRow[], roster: Record<string, number>, names: string[]): CrewInput[] {
  return rows.map((row, at) => {
    const unknown = rows.slice(0, at).filter(r => roster[r.id] === undefined).length
    return {
      id: row.id,
      actId: row.act?.id ?? row.actId ?? null,
      name: nameFor(roster, row.id, unknown, names.length > 0 ? names : undefined),
      kind: row.kind,
      cli: row.cli,
      role: row.role,
      state: row.state,
      line: row.act !== null && row.act.line !== '' ? row.act.line : row.detail,
      percent: row.percent,
      act: row.act,
    }
  })
}

export async function crewModelNow($: EngineInterface): Promise<{ model: CrewModel; data: ModData; rows: AgentRow[] }> {
  const data = await readModData($)
  const rows = agentRows(data)
  const crew = await read($, crewAtom)
  const model = buildCrew(crewInputs(rows, data.roster, await personalNames($)), {
    ...crew,
    now: await $.clock.now(),
    page: await read($, pageAtom),
    pageSize: Math.max(1, rows.length),
  })
  return { model, data, rows }
}

export function featureShare(plan: HarnessPlan | null): { done: number; total: number; percent: number } | null {
  if (plan === null || plan.tasks.length === 0) return null
  const done = plan.tasks.filter(t => t.state === 'done' || t.state === 'verified' || t.state === 'approved').length
  return { done, total: plan.tasks.length, percent: Math.round((done / plan.tasks.length) * 100) }
}

export function needsRows(data: ModData, rows: AgentRow[]): string[] {
  const lines = data.asks.map(ask => `Question: ${clip(ask.question, 80)}`)
  for (const task of data.plan?.tasks ?? []) {
    if (task.state === 'needs_you') lines.push(`Needs you: ${clip(task.title, 70)}`)
    if (task.state === 'failed') lines.push(`Failed: ${clip(task.title, 70)}`)
  }
  const delegatedIds = new Set(data.delegations.map(d => d.id))
  for (const row of rows) {
    if (row.status === 'blocked' && row.state === 'working') {
      const modelLabel = formatExternalModelLabel(row.cli, row.model, row.effort)
      const label = modelLabel !== '' && row.cli !== 'claude' ? `${row.cli} (${modelLabel})` : row.cli
      const why = meaningfulText(row.act?.statusMessage, row.act?.statusReason, row.detail, 'waiting approval')
      lines.push(`Blocked: ${label} ${clip(why, 60)}`)
    } else if (row.state === 'failed' && row.cli !== 'claude' && delegatedIds.has(row.id)) {
      const modelLabel = formatExternalModelLabel(row.cli, row.model, row.effort)
      const label = modelLabel !== '' ? `${row.cli} (${modelLabel})` : row.cli
      const why = meaningfulText(row.act?.statusMessage, row.act?.snippet, row.detail, row.title)
      const detail = why !== '' && why.toLowerCase() !== 'failed' ? why : 'task failed'
      lines.push(`Error: ${label} ${clip(detail, 60)}`)
    }
  }
  return lines
}

const STATE_COLOR: Record<AgentState, string> = { working: 'success', queued: 'inactive', done: 'success', failed: 'error' }
const STATE_WORD: Record<AgentState, string> = { working: 'working', queued: 'queued', done: 'done', failed: 'failed' }

let rosterNames: string[] | null = null
let lastCopiedEvidenceId: string | null = null

export function resetModPane(): void {
  rosterNames = null
  lastCopiedEvidenceId = null
  resetActivity()
  resetCrew()
  resetAutoOpen()
  resetPlanHosting()
}

export async function personalNames($: EngineInterface): Promise<string[]> {
  if (rosterNames !== null) return rosterNames
  try {
    const home =
      (await $.env.get('HOME').catch(() => undefined))?.trim() ||
      (await $.env.get('USERPROFILE').catch(() => undefined))?.trim() ||
      undefined
    rosterNames = home === undefined ? [] : parseRosterFile(await $.fs.read(`${home}/${ROSTER_FILE}`))
  } catch {
    rosterNames = []
  }
  return rosterNames
}

const PHASE_WORD = { explore: 'exploring', implement: 'implementing', verify: 'verifying' } as const
const EXPAND_LINES = 8
const LIMIT_LABEL: Record<string, string> = { five_hour: '5h', seven_day: '7d' }
const limitLabel = (kind: string): string => LIMIT_LABEL[kind] ?? kind.replace(/_/g, ' ')
const limitTone = (pct: number): { color?: string; dimColor?: boolean } =>
  pct >= 90 ? { color: 'error' } : pct >= 75 ? { color: 'warning' } : { dimColor: true }

function sleekBar(kit: { Box: any; Text: any }, key: string, percent: number, color: string, width = 12) {
  const { Box, Text } = kit
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  const filled = Math.round((clamped / 100) * width)
  return (
    <Box key={key} flexDirection="row" flexShrink={0}>
      {filled > 0 && <Text color={color}>{'━'.repeat(filled)}</Text>}
      {width - filled > 0 && <Text dimColor>{'─'.repeat(width - filled)}</Text>}
      <Box paddingLeft={1} flexShrink={0}><Text dimColor tabular>{`${clamped}%`}</Text></Box>
    </Box>
  )
}

const doctorPorts = ($: EngineInterface, options: PluginOptions): DoctorPorts => ({
  run: async (argv, init) => {
    const r = await $.process.run(argv, { timeoutMs: init?.timeoutMs ?? 3000 })
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
  },
  readFile: async path => {
    try {
      const raw = await $.fs.read(path)
      return typeof raw === 'string' ? raw : undefined
    } catch {
      return undefined
    }
  },
  env: async key =>
    key === 'HOME'
      ? (await $.env.get('HOME').catch(() => undefined)) || (await $.env.get('USERPROFILE').catch(() => undefined))
      : key === 'TMUX'
        ? $.env.get('TMUX')
        : undefined,
  options,
  cwd: () => $.session.root().catch(() => undefined),
})

const JEV_SUBTABS = new Set<JevTab>(['agents', 'evidence', 'tasks', 'doctor'])

export async function resolveArcSkin($: EngineInterface, options: PluginOptions): Promise<{ mode: ArcSkinMode; palette: ArcPaletteMode }> {
  const [skinOverride, paletteOverride] = await Promise.all([
    read($, arcSkinAtom).catch(() => null),
    read($, arcPaletteAtom).catch(() => null),
  ])
  const raw = options as Record<string, unknown>
  return {
    mode: normalizeArcSkinMode(skinOverride ?? raw.arcSkin, 'full'),
    palette: normalizeArcPalette(paletteOverride ?? raw.arcPalette, 'dark'),
  }
}

function jevOpenArgs(skin: { mode: ArcSkinMode; palette: ArcPaletteMode }, focus?: true) {
  return {
    id: MOD_PANE_ID,
    title: 'Jev',
    closeOnEscape: true as const,
    ...(focus ? { focus: true as const } : {}),
    ...(skin.mode !== 'off' ? { backgroundColor: arcPaneBg(skin.palette) } : {}),
  }
}

async function terminateRow($: EngineInterface, options: PluginOptions, row: AgentRow, reason: string): Promise<void> {
  const primaryId = row.act?.id ?? row.id
  const extraId = row.act?.id !== undefined && row.act.id !== row.id ? row.id : undefined
  await clearCrewMember($, primaryId)
  if (extraId !== undefined) await clearCrewMember($, extraId)
  await terminateAgent($, options, primaryId, reason, extraId)
}

export function evidenceHealth(evidence: readonly EvidenceEntry[]): boolean | null {
  const latest = Object.values(latestByKind(evidence))
  if (latest.length === 0) return null
  return latest.every(entry => entry?.ok === true)
}

export async function readPaneHeaderData($: EngineInterface): Promise<{ badges: TabBadges; headerLine: string | null }> {
  const [data, crew, evidence, doctorChecks, odd, flow, planViews] = await Promise.all([
    readModData($),
    read($, crewAtom),
    read($, evidenceAtom),
    read($, doctorChecksAtom),
    read($, oddAtom),
    read($, progressAtom),
    readPlans($),
  ])
  const rows = agentRows(data)
  const isGoneRow = (r: AgentRow) => !isExternalRow(r) && (crew.gone[r.act?.id ?? r.actId ?? r.id] === true || crew.gone[r.id] === true)
  const activeCount = rows.filter(r => (r.state === 'working' || r.state === 'queued') && !isGoneRow(r)).length
  const share = featureShare(data.plan)
  const oddNow = odd.current === null ? undefined : odd.features.find(f => f.name === odd.current)
  const headerLine = headerText(
    flow,
    oddNow === undefined
      ? null
      : { name: oddNow.name, done: oddNow.done, total: oddNow.total, phase: odd.phase === null ? null : PHASE_WORD[odd.phase] },
  )
  return {
    badges: {
      activeAgents: activeCount,
      evidenceOk: evidenceHealth(evidence),
      evidenceCount: evidence.length,
      tasksDone: share?.done ?? 0,
      tasksTotal: share?.total ?? data.delegations.length,
      doctorFailing: doctorChecks.filter(c => !c.ok).length,
      openPlans: planViews.filter(isOpenPlan).length,
    },
    headerLine,
  }
}

export function registerModPane(on: On, options: PluginOptions): void {
  on('state.set', async ($, e, next) => {
    const done = await next(e)
    if (e.plugin === 'herdr-jev' && (e.key === 'external' || e.key === 'workers')) {
      const value = (e as { value?: unknown }).value
      if (typeof value === 'object' && value !== null) {
        await noteAgents(
          $,
          Object.values(value as Record<string, { agentId?: string }>)
            .map(r => r.agentId ?? '')
            .filter(id => id !== ''),
        )
      }
    }
    return done
  })

  on('ui.close', { id: MOD_PANE_ID }, async ($, e, next) => {
    const result = await next(e)
    await notePaneGone($)
    return result
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'jev' }, async ($, e, next) => {
    const rawArgs = e.args.trim()
    const arg = rawArgs.toLowerCase()
    if (arg === 'skin' || arg.startsWith('skin ')) {
      return next(e)
    }
    if (arg === 'close') {
      markUserClosed()
      await $.ui.close({ id: MOD_PANE_ID })
      return { text: 'Jev pane closed.' }
    }
    if (arg === 'clean') {
      const { rows } = await crewModelNow($)
      const crew = await read($, crewAtom)
      const targets = rows.filter(
        r => !isExternalRow(r) && (r.state === 'working' || r.state === 'queued') && (crew.gone[r.act?.id ?? r.id] === true || crew.gone[r.id] === true),
      )
      for (const r of targets) await terminateRow($, options, r, 'stopped (clean)')
      return {
        text:
          targets.length > 0
            ? `Stopped ${targets.length} missing ${targets.length === 1 ? 'agent' : 'agents'}.`
            : 'No missing agents to stop.',
      }
    }
    if (arg === 'pins' || arg === 'pin list') {
      const cfg = await readRoutingConfig($)
      return { text: formatPinsReport(cfg) }
    }
    if (arg === 'unpin' || arg.startsWith('unpin ')) {
      const role = rawArgs.slice(5).trim()
      if (role === '') return { text: 'Usage: /jev unpin <role>' }
      try {
        const res = await unsetRoutingPin($, role)
        if (!res.ok) return { text: res.error }
        invalidateModelCache()
        $.ui.invalidate('ui.render')
        return { text: res.removed ? `Unpinned ${res.key}.` : `No pin found for ${res.key}.` }
      } catch (error) {
        return { text: `Could not update routing.json: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (arg === 'pin' || arg.startsWith('pin ')) {
      const tokens = rawArgs.slice(3).trim().split(/\s+/).filter(Boolean)
      if (tokens.length === 0) {
        const cfg = await readRoutingConfig($)
        return { text: formatPinsReport(cfg) }
      }
      const sub = tokens[0]!.toLowerCase()
      if (sub === 'list') {
        const cfg = await readRoutingConfig($)
        return { text: formatPinsReport(cfg) }
      }
      if (sub === 'unset' || sub === 'rm' || sub === 'remove') {
        const role = tokens[1] ?? ''
        if (role === '') return { text: 'Usage: /jev pin unset <role>' }
        try {
          const res = await unsetRoutingPin($, role)
          if (!res.ok) return { text: res.error }
          invalidateModelCache()
          $.ui.invalidate('ui.render')
          return { text: res.removed ? `Unpinned ${res.key}.` : `No pin found for ${res.key}.` }
        } catch (error) {
          return { text: `Could not update routing.json: ${error instanceof Error ? error.message : String(error)}` }
        }
      }
      const hasStrict = tokens.includes('--strict')
      const cleanTokens = tokens.filter(t => t !== '--strict' && t !== 'set')
      const [rawRole, rawTarget, rawEffort] = cleanTokens
      if (!rawRole || !rawTarget) {
        return { text: 'Usage: /jev pin <role> <client>/<model> [effort] [--strict]' }
      }
      try {
        const res = await setRoutingPin($, rawRole, rawTarget, rawEffort, hasStrict)
        if (!res.ok) return { text: res.error }
        invalidateModelCache()
        $.ui.invalidate('ui.render')
        const eff = res.pin.effort === undefined ? '' : ` (${res.pin.effort})`
        const mode = res.pin.fallback === 'strict' ? ' [strict]' : ''
        return { text: `Pinned ${res.key} -> ${res.pin.client}/${res.pin.model}${eff}${mode}.` }
      } catch (error) {
        return { text: `Could not save routing.json: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (arg === 'kill' || arg.startsWith('kill ')) {
      const query = rawArgs.slice(4).trim()
      if (query === '') return { text: 'Usage: /jev kill <name|id>' }
      const { model, rows } = await crewModelNow($)
      const q = query.toLowerCase()
      const rowById = new Map(rows.map(r => [r.id, r]))
      const matchOrder = (pred: (view: (typeof model.rows)[number], row: AgentRow) => boolean) => {
        const activeHit = model.rows.find(v => {
          const r = rowById.get(v.id)
          return r !== undefined && r.state !== 'done' && r.state !== 'failed' && pred(v, r)
        })
        if (activeHit !== undefined) return activeHit
        return model.rows.find(v => {
          const r = rowById.get(v.id)
          return r !== undefined && pred(v, r)
        })
      }
      const hit =
        matchOrder(v => v.name.toLowerCase() === q) ??
        matchOrder((_v, r) => r.id.toLowerCase() === q || r.act?.id.toLowerCase() === q) ??
        matchOrder((_v, r) => r.id.toLowerCase().startsWith(q) || (r.act?.id.toLowerCase().startsWith(q) ?? false))
      if (hit === undefined) return { text: `Agent not found: ${query}` }
      const targetRow = rowById.get(hit.id)
      if (targetRow === undefined) return { text: `Agent not found: ${query}` }
      if (targetRow.state === 'done' || targetRow.state === 'failed') {
        return { text: `Agent ${hit.name} already finished.` }
      }
      await terminateRow($, options, targetRow, 'stopped (manual kill)')
      return { text: `Stopped agent ${hit.name} (${targetRow.id}).` }
    }
    paneWanted()
    const skin = await resolveArcSkin($, options)
    if (arg === 'grid' || arg === 'cards' || arg === 'auto') {
      const mode = arg as AgentViewMode
      await update($, agentViewModeAtom, () => mode)
      await update($, jevTabAtom, () => 'agents')
      const opened = await $.ui.open(jevOpenArgs(skin))
      if (opened?.isPlaced !== false) return { text: `Jev agents view: ${mode}.` }
      return { text: `Jev agents view: ${mode}.\n${reportLines((await crewModelNow($)).model).join('\n')}` }
    }
    if (arg === 'open' || arg === '') {
      const focus = arg === 'open'
      const opened = await $.ui.open(jevOpenArgs(skin, focus ? true : undefined))
      if (opened?.isPlaced !== false) return { text: focus ? 'Jev pane focused.' : 'Jev pane opened.' }
      return { text: reportLines((await crewModelNow($)).model).join('\n') }
    }
    if (JEV_SUBTABS.has(arg as JevTab)) {
      const tab = arg as JevTab
      await update($, jevTabAtom, () => tab)
      if (tab === 'doctor') {
        const checks = await runDoctorChecks(doctorPorts($, options))
        await update($, doctorChecksAtom, () => checks)
        const opened = await $.ui.open(jevOpenArgs(skin))
        if (opened?.isPlaced !== false) return { text: formatDoctorSummary(checks) }
        return { text: formatDoctorText(checks) }
      }
      const opened = await $.ui.open(jevOpenArgs(skin))
      if (opened?.isPlaced !== false) return { text: `Jev pane opened (${tab}).` }
      if (tab === 'evidence') return { text: evidenceFallbackText(await read($, evidenceAtom)) }
      if (tab === 'tasks') return { text: tasksFallbackText(await read($, planAtom), await read($, delegationsAtom)) }
      return { text: reportLines((await crewModelNow($)).model).join('\n') }
    }
    return { text: 'Usage: /jev [open|close|clean|kill <name|id>|pin <role> <client>/<model> [effort]|pins|unpin <role>|grid|cards|skin [off|pane|full|dark|light]|agents|evidence|tasks|doctor]' }
  })

  on('ui.render', { component: 'Pane', requestId: MOD_PANE_ID }, async ($, e, next) => {
    const table = $.ui.resolve(e) as unknown as Record<string, any>
    const { Box, Button, Text, Client } = table
    const kit = { Box, Text }
    const tabKit = {
      Box,
      Button,
      Text,
      Select: table.Select,
      Code: table.Code,
      Progress: table.Progress,
    }
    const columns = Math.max(24, e.props.bodyColumns)
    const innerW = Math.max(20, columns - 2)
    const barW = columns >= 52 ? 12 : columns >= 38 ? 10 : 8
    notePaneRender($, MOD_PANE_ID, e.props.placement)
    const activeTab = await read($, jevTabAtom)
    const data = await readModData($)
    const odd = await read($, oddAtom)
    const flow = await read($, progressAtom)
    const evidence = await read($, evidenceAtom)
    const doctorChecks = await read($, doctorChecksAtom)
    const planViews = await readPlans($)
    const rows = agentRows(data)
    const crew = await read($, crewAtom)
    const effectiveWaiting: Record<string, true> = { ...crew.waiting }
    for (const r of rows) {
      if (r.status === 'blocked' && r.state === 'working') {
        effectiveWaiting[r.act?.id ?? r.actId ?? r.id] = true
      }
    }
    const effectiveCrew = { ...crew, waiting: effectiveWaiting }
    const isGoneRow = (r: AgentRow) => !isExternalRow(r) && (crew.gone[r.act?.id ?? r.actId ?? r.id] === true || crew.gone[r.id] === true)
    const isReapedRow = (r: AgentRow) => r.state === 'failed' && isReapedLine(r.act?.snippet || r.act?.line || r.detail)
    const goneRows = rows.filter(r => (r.state === 'working' || r.state === 'queued') && isGoneRow(r))
    const activeAndGoneRows = rows.filter(r => r.state === 'working' || r.state === 'queued')
    const activeCount = activeAndGoneRows.filter(r => !isGoneRow(r)).length
    const doneCount = rows.filter(r => r.state === 'done').length
    const realFailedCount = rows.filter(r => r.state === 'failed' && !isReapedRow(r)).length
    const share = featureShare(data.plan)
    const needs = needsRows(data, rows)
    const now = await $.clock.now()
    const [routingCfg, names] = await Promise.all([readRoutingConfig($), personalNames($)])
    const pinnedLine = formatPinnedLine(routingCfg, 'claude')

    // Compact 2-3 line glance layout for Claude Desktop minimized widget
    if (e.props.placement === 'widget') {
      syncFrames($, options, MOD_PANE_ID, [])
      if (activeTab === 'agents') scheduleExternalDiscovery($, options)
      const topActive = activeAndGoneRows.find(r => !isGoneRow(r))
      const topModelLabel = topActive && topActive.cli !== 'claude' ? formatExternalModelLabel(topActive.cli, topActive.model, topActive.effort) : ''
      const topName = topActive
        ? topModelLabel !== ''
          ? `${topActive.cli} · ${topModelLabel}`
          : nameFor(data.roster, topActive.id, 0, names.length > 0 ? names : undefined)
        : null
      const topElapsed = topActive?.act ? elapsedWord(now - topActive.act.startedAt) : ''
      const topLine = topActive
        ? topActive.cli !== 'claude'
          ? externalActionSummary(topActive.act, topActive.title ?? topActive.detail) || 'working'
          : meaningfulText(topActive.act?.line, topActive.title, topActive.detail, 'working')
        : ''
      const evOk = evidenceHealth(evidence)
      return (
        <Box key="jev-widget" flexDirection="column" paddingX={1} width={columns}>
          <Box flexDirection="row" columnGap={1}>
            <Text weight="semibold">Jev</Text>
            {activeCount > 0 ? (
              <Text color="success" tabular>{`● ${activeCount} active`}</Text>
            ) : realFailedCount > 0 ? (
              <Text color="error" tabular>{`✗ ${realFailedCount} failed`}</Text>
            ) : doneCount > 0 ? (
              <Text dimColor tabular>{`${doneCount} done`}</Text>
            ) : (
              <Text dimColor>Idle</Text>
            )}
            <Box flexGrow={1} />
            {share !== null && <Text dimColor tabular>{`${share.done}/${share.total} ${share.percent}%`}</Text>}
          </Box>
          {needs.length > 0 ? (
            <Text color="warning" wrap="truncate-end">{`! ${clip(needs[0]!, Math.max(12, innerW - 2))}`}</Text>
          ) : topName !== null ? (
            <Text dimColor wrap="truncate-end">
              {clip([topName, topLine, topElapsed].filter(Boolean).join(' · '), innerW)}
            </Text>
          ) : evOk !== null ? (
            <Text color={evOk ? 'success' : 'error'} wrap="truncate-end">
              {evOk ? 'Checks passing' : 'Checks failing'}
            </Text>
          ) : null}
        </Box>
      )
    }

    const oddNow = odd.current === null ? undefined : odd.features.find(f => f.name === odd.current)
    const header = headerText(
      flow,
      oddNow === undefined
        ? null
        : { name: oddNow.name, done: oddNow.done, total: oddNow.total, phase: odd.phase === null ? null : PHASE_WORD[odd.phase] },
    )

    const badges: TabBadges = {
      activeAgents: activeCount,
      evidenceOk: evidenceHealth(evidence),
      evidenceCount: evidence.length,
      tasksDone: share?.done ?? 0,
      tasksTotal: share?.total ?? data.delegations.length,
      doctorFailing: doctorChecks.filter(c => !c.ok).length,
      openPlans: planViews.filter(isOpenPlan).length,
    }

    const arcSkin = await resolveArcSkin($, options)
    const arcPaletteColors = arcColors(arcSkin.palette)
    const shellPalette = arcSkin.mode !== 'off' && options.pixelCrew !== true ? arcPaletteColors : undefined

    const wrapPane = (body: unknown) =>
      PaneShell(tabKit, {
        activeTab,
        columns,
        innerW,
        badges,
        headerLine: header,
        isFocused: e.props.isFocused === true,
        palette: shellPalette,
        onSelectTab: tab => update($, jevTabAtom, () => tab),
        body,
      })

    if (activeTab === 'tasks') {
      syncFrames($, options, MOD_PANE_ID, [])
      return next(e)
    }

    if (activeTab !== 'agents') {
      syncFrames($, options, MOD_PANE_ID, [])
      if (activeTab === 'evidence') {
        const selectedId = await read($, selectedEvidenceIdAtom)
        const filter = await read($, evidenceFilterAtom)
        return wrapPane(
          EvidenceTab(tabKit, {
            evidence,
            selectedId,
            filter,
            columns: innerW,
            copied: selectedId !== null && lastCopiedEvidenceId === selectedId,
            palette: shellPalette,
            onSelect: id => {
              if (id !== lastCopiedEvidenceId) lastCopiedEvidenceId = null
              return update($, selectedEvidenceIdAtom, () => id)
            },
            onFilter: nextFilter => update($, evidenceFilterAtom, () => nextFilter),
            onCopy: async (text, surface) => {
              const res = await $.ui.copy({ text, surface: surface as never }).catch(() => ({ isCopied: false }))
              if (res?.isCopied === true) {
                lastCopiedEvidenceId = selectedId
                $.ui.invalidate('ui.render')
              } else {
                $.ui.toast('Could not copy to clipboard.')
              }
            },
          }),
        )
      }
      const showPassing = await read($, doctorShowPassingAtom)
      return wrapPane(
        DoctorTab(tabKit, {
          checks: doctorChecks,
          showPassing,
          columns: innerW,
          palette: shellPalette,
          onRun: async () => {
            const nextChecks = await runDoctorChecks(doctorPorts($, options))
            await update($, doctorChecksAtom, () => nextChecks)
          },
          onTogglePassing: () => update($, doctorShowPassingAtom, cur => !cur),
        }),
      )
    }

    const withFace = options.pixelCrew === true && columns >= 44
    const openProposal = await read($, proposalExpandedAtom)
    const proposals = visibleProposals(await read($, proposalsAtom))
    const expanded = await read($, expandedAtom)
    const expandedSteps = await read($, expandedStepsAtom)
    const proposalDiffTabs = await read($, proposalDiffTabAtom)
    const showAllHistory = await read($, showAllHistoryAtom)
    const showAllSwarmDone = await read($, showAllSwarmDoneAtom)
    const showReaped = await read($, showReapedAtom)
    const viewMode = await read($, agentViewModeAtom)
    scheduleExternalDiscovery($, options)
    const limits = data.usage?.limits ?? []
    const byRecent = (a: AgentRow, b: AgentRow) => (b.act?.endedAt ?? b.act?.updatedAt ?? 0) - (a.act?.endedAt ?? a.act?.updatedAt ?? 0)
    const realFinishedRows = rows.filter(r => r.state === 'done' || (r.state === 'failed' && !isReapedRow(r))).sort(byRecent)
    const reapedRows = rows.filter(isReapedRow).sort(byRecent)
    const reapedCount = reapedRows.length
    const swarmRows = rows.filter(r => !isReapedRow(r))
    const delegatedNonReaped = data.delegations.filter(
      d => !(d.state === 'failed' && isReapedLine(data.activity?.[d.act ?? '']?.snippet || data.activity?.[d.act ?? '']?.line || d.task)),
    ).length
    const autoGrid =
      activeAndGoneRows.length > SWARM_GRID_THRESHOLD ||
      (activeAndGoneRows.length > 0 && swarmRows.length > SWARM_GRID_THRESHOLD) ||
      delegatedNonReaped > SWARM_GRID_THRESHOLD
    const useSwarmGrid = swarmRows.length > 0 && (viewMode === 'grid' || (viewMode === 'auto' && autoGrid))
    const toggleView = () => update($, agentViewModeAtom, () => (useSwarmGrid ? 'cards' : 'grid'))
    const overallTotal = share !== null ? share.total : Math.max(0, rows.length - reapedCount)
    const overallDone = share !== null ? share.done : doneCount
    const overallPercent = share !== null ? share.percent : Math.round((doneCount / Math.max(1, overallTotal)) * 100)
    const hasProgress = overallPercent > 0 && overallTotal > 0 && overallDone > 0
    const totalTokens = rows.reduce((sum, r) => sum + (r.act?.tokens ?? 0), 0)
    const showSummary = rows.length > 0 || share !== null || odd.features.length > 0 || limits.length > 0
    const hasNeeds = needs.length > 0
    const showProposals = proposals.shown.length > 0 || proposals.hidden > 0

    const allInputs = crewInputs(rows, data.roster, names)
    const inputById = new Map(allInputs.map(input => [input.id, input]))
    const activeModel = buildCrew(
      activeAndGoneRows.map(r => inputById.get(r.id)!),
      { ...effectiveCrew, now, page: 0, pageSize: Math.max(1, activeAndGoneRows.length) },
    )
    const finishedModel = buildCrew(
      realFinishedRows.map(r => inputById.get(r.id)!),
      { ...effectiveCrew, parents: {}, now, page: 0, pageSize: Math.max(1, realFinishedRows.length) },
    )
    const reapedModel = buildCrew(
      reapedRows.map(r => inputById.get(r.id)!),
      { ...effectiveCrew, parents: {}, now, page: 0, pageSize: Math.max(1, reapedRows.length) },
    )
    const allKnownIds = new Set(rows.flatMap(r => [r.id, ...(r.act?.id ? [r.act.id] : [])]))
    const unknownIds = crew.listed.filter(id => !allKnownIds.has(id))
    const byId = new Map(rows.map(r => [r.id, r]))
    const isTerminal = e.surface === 'terminal'
    const artKit = { Box, Text, Raster: isTerminal ? table.Raster : undefined, Svg: isTerminal ? undefined : table.Svg }
    const drawnArt =
      !useSwarmGrid && isTerminal && withFace
        ? activeModel.pageRows
            .filter(v => v.signal !== 'done' && v.signal !== 'failed')
            .map(v => ({
              key: `av-${v.id}`,
              spec: {
                kind: v.kind,
                variant: variantOf(v.id),
                state: v.artState,
                role: v.role,
                lead: v.isLead,
                animate: v.signal === 'running' && byId.get(v.id)?.state !== 'queued',
              },
            }))
        : []
    syncFrames($, options, MOD_PANE_ID, drawnArt)

    const orderedSwarmRows = useSwarmGrid
      ? [
          ...swarmRows.filter(r => r.state !== 'done'),
          ...swarmRows.filter(r => r.state === 'done').sort(byRecent),
        ]
      : []
    const swarmModel = useSwarmGrid
      ? buildCrew(
          orderedSwarmRows.map(r => inputById.get(r.id)!),
          { ...crew, parents: {}, now, page: 0, pageSize: Math.max(1, orderedSwarmRows.length) },
        )
      : null
    const swarmViewById = new Map((swarmModel?.rows ?? []).map(v => [v.id, v]))
    const swarmItems: SwarmGridItem[] = useSwarmGrid
      ? orderedSwarmRows.map(row => {
          const view = swarmViewById.get(row.id)
          const act = row.act
          const crewName = view?.name ?? nameFor(data.roster, row.id, 0, names.length > 0 ? names : undefined)
          const extModel = row.cli !== 'claude' ? formatExternalModelLabel(row.cli, row.model, row.effort) : ''
          const name = extModel !== '' ? extModel : crewName
          const signal = view?.signal ?? (row.state === 'done' ? 'done' : row.state === 'failed' ? 'failed' : 'running')
          const statusWord = statusWordFor(row, view?.word ?? STATE_WORD[row.state])
          const extAction = row.cli !== 'claude' ? externalActionSummary(act, row.detail) : ''
          const rawSnippet =
            row.state === 'done'
              ? meaningfulText(act?.snippet, row.title, extAction, act?.lastToolSummary, act?.line, row.detail)
              : row.state === 'failed'
                ? meaningfulText(act?.snippet, act?.statusMessage, extAction, act?.line, row.detail, row.title, 'failed')
                : row.state === 'queued'
                  ? meaningfulText(row.title, row.detail, 'queued')
                  : signal === 'waiting'
                    ? meaningfulText(act?.statusMessage, act?.statusReason, extAction, act?.line, 'waiting approval')
                    : meaningfulText(extAction, act?.lastToolSummary, act?.line, row.title, row.detail)
          const elapsed = act === null ? '' : elapsedWord((act.endedAt ?? now) - act.startedAt)
          const tokens = act !== null && act.tokens > 0 ? tokensDown(act.tokens) : ''
          return {
            id: row.id,
            name,
            color: CLI_THEME[row.kind],
            cli: row.cli,
            model: row.model,
            effort: row.effort,
            state: row.state,
            signal,
            statusWord,
            percent: realPercent(row.percent),
            steps: act !== null && act.steps > 0 ? act.steps : (act?.toolCount ?? 0),
            snippet: rawSnippet,
            title: row.title ? cleanSnippet(row.title) : null,
            elapsed,
            tokens,
            isGone: isGoneRow(row),
          }
        })
      : []
    const swarmTick = Math.floor(now / 500) + currentTick()

    const useHeroArcCards =
      !useSwarmGrid &&
      arcSkin.mode !== 'off' &&
      !withFace &&
      options.pixelCrew !== true &&
      activeModel.pageRows.length >= 1 &&
      activeModel.pageRows.length <= HERO_CARD_MAX
    const useCompactArcCards =
      !useSwarmGrid &&
      arcSkin.mode !== 'off' &&
      !withFace &&
      options.pixelCrew !== true &&
      activeModel.pageRows.length > HERO_CARD_MAX
    const distinctHubParents = new Set(
      activeAndGoneRows
        .map(r => crew.parents[r.act?.id ?? r.actId ?? r.id] ?? crew.parents[r.id])
        .filter((p): p is string => p !== undefined),
    )
    const hasMultipleHubs = distinctHubParents.size > 1
    const showWorkingHeader = !useHeroArcCards
    const showHubHeader = activeModel.hub !== null && (arcSkin.mode === 'off' || options.pixelCrew === true ? true : hasMultipleHubs)
    const hubBase = !showHubHeader && activeModel.hub !== null ? 1 : 0
    const canMountClientShimmer = Client !== undefined && !reducedMotion(options) && (e.surface === 'terminal' || e.surface === 'desktop')

    const sectionTitle = (key: string, label: string) => (
      <Text key={key} size="caption" weight="medium" dimColor wrap="truncate-end">
        {label}
      </Text>
    )
    const empty = (key: string, text: string) => <Text key={key} dimColor wrap="truncate-end">{text}</Text>

    const renderDetailDrawer = (row: AgentRow, showStop: boolean, view?: CrewRow) => {
      const act = row.act
      const tools = act === null ? '' : Object.entries(act.tools).map(([tool, n]) => `${tool} ${n}`).join(' · ')
      const agentId = act?.id ?? row.id
      const cost = data.costs?.[agentId] ?? data.costs?.[row.id]
      const costLine = costText(cost)
      const usdText = formatCostUsd(act?.costUsd ?? row.costUsd)
      const baseTokens = costLine !== '' ? costLine : act !== null && act.tokens > 0 ? tokensDown(act.tokens) : ''
      const tokenSummary = [baseTokens, usdText].filter(Boolean).join(' · ')
      const receiptLine =
        act?.lastReceipt !== undefined
          ? `${act.lastReceipt.kind} ${act.lastReceipt.ok ? '✓' : '✗'}${act.lastReceipt.summary ? ` ${cleanSnippet(act.lastReceipt.summary)}` : ''}`
          : ''

      if (arcSkin.mode === 'off') {
        return (
          <Box key={`log-${row.id}`} flexDirection="column" borderStyle="round" borderDimColor paddingX={1} marginLeft={2}>
            {act !== null && act.line !== '' && <Text dimColor wrap="truncate-end">{`now: ${cleanSnippet(act.line)}`}</Text>}
            {tools !== '' && <Text dimColor wrap="truncate-end">{`tools: ${tools}`}</Text>}
            {tokenSummary !== '' && <Text dimColor tabular wrap="truncate-end">{`tokens: ${tokenSummary}`}</Text>}
            {receiptLine !== '' && <Text dimColor wrap="truncate-end">{`receipt: ${receiptLine}`}</Text>}
            {act !== null && act.log.slice(-EXPAND_LINES).map((line, i) => (
              <Text key={`${row.id}-l${i}`} dimColor wrap="truncate-end">{cleanSnippet(line)}</Text>
            ))}
            {act !== null && act.snippet !== '' && <Text dimColor wrap="truncate-end">{`» ${cleanSnippet(act.snippet)}`}</Text>}
            {act === null && <Text dimColor>No activity recorded yet.</Text>}
            <Box flexDirection="row" columnGap={2}>
              <Button key={`tr-${row.id}`} plain dimColor label="Open transcript" onPress={() => $.ui.view({ agentId }).then(() => undefined)} />
              {showStop && (
                <Button key={`kill-exp-${row.id}`} plain dimColor label="Stop" onPress={() => void terminateRow($, options, row, 'stopped (pane)')} />
              )}
            </Box>
          </Box>
        )
      }

      const drawerW = Math.max(20, innerW - 2)
      const cardInnerW = Math.max(16, drawerW - 4)
      const extModelTitle = row.cli !== 'claude' ? formatExternalModelLabel(row.cli, row.model, row.effort) : ''
      const titleText = row.title
        ? cleanSnippet(row.title)
        : extModelTitle !== ''
          ? `${row.cli} · ${extModelTitle}`
          : (view?.name ?? row.id)
      const chip = row.model !== '?' && row.model !== '' ? (row.effort ? `${row.model}·${row.effort}` : row.model) : ''
      const signal = view?.signal ?? (row.state === 'done' ? 'done' : row.state === 'failed' ? 'failed' : 'running')
      const elapsedMs = act === null ? 0 : Math.max(0, (act.endedAt ?? now) - act.startedAt)
      const clockText = formatClockTimer(elapsedMs)
      const statusBadge: { text: string; color?: string; dimColor?: boolean } =
        row.status === 'blocked' || signal === 'waiting'
          ? { text: `✋ ${row.status === 'blocked' ? 'Blocked' : 'Waiting'} ${clockText}`, color: 'warning' }
          : row.status === 'retry'
            ? { text: `↻ Retry ${clockText}`, color: 'warning' }
            : row.status === 'idle' && row.state === 'working'
              ? { text: `○ Idle ${clockText}`, dimColor: true }
              : row.state === 'working'
                ? { text: `◔ ${clockText}`, color: 'success' }
                : row.state === 'queued'
                  ? { text: '○ Queued', dimColor: true }
                  : row.state === 'done'
                    ? { text: `✓ Done ${clockText}`, color: 'success' }
                    : { text: `✗ ${row.status === 'error' ? 'Error' : 'Failed'} ${clockText}`, color: 'error' }

      const timeline = act?.timeline ?? []
      const completedSteps = timeline.filter(step => step.endedAt !== undefined)
      const shownCompleted = completedSteps.slice(-TIMELINE_PREVIEW)
      const hiddenCompleted = Math.max(0, completedSteps.length - shownCompleted.length)
      const inFlightStep = [...timeline].reverse().find(step => step.endedAt === undefined)
      const showActiveShimmer = row.state === 'working' && (inFlightStep !== undefined || (act !== null && act.end === null))
      const activeStepLabel = inFlightStep !== undefined ? cleanSnippet(inFlightStep.label) : cleanSnippet(act?.line || 'Planning next steps...')
      const activeStepIcon = inFlightStep !== undefined ? toolStepIcon(inFlightStep.kind, e.surface) : '✦'
      const activeStepStartedAt = inFlightStep?.startedAt ?? act?.startedAt ?? now
      const shimmerPhase = signal === 'waiting' ? 'waiting' : isGenericHeartbeat(activeStepLabel) ? 'thinking' : 'working'
      const stepRowW = Math.max(14, cardInnerW - 1)

      return (
        <Box
          key={`log-${row.id}`}
          flexDirection="column"
          borderStyle="round"
          borderColor={arcPaletteColors.border}
          borderDimColor
          backgroundColor={arcPaletteColors.surface1}
          paddingX={1}
          marginLeft={2}
          width={drawerW}
        >
          <Box key={`arc-head-${row.id}`} flexDirection="row" columnGap={1} width={cardInnerW}>
            <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
              <Text weight="semibold" color={arcPaletteColors.textPrimary} wrap="truncate-end">{titleText}</Text>
              {chip !== '' && (
                <Box flexShrink={0}>
                  <Text color={arcPaletteColors.textMuted}>{`[${chip}]`}</Text>
                </Box>
              )}
            </Box>
            <Box flexShrink={0}>
              <Text color={statusBadge.color} dimColor={statusBadge.dimColor} tabular wrap="truncate-end">
                {statusBadge.text}
              </Text>
            </Box>
          </Box>

          {hiddenCompleted > 0 && (
            <Text size="caption" color={arcPaletteColors.textFaint} tabular>
              {`│ +${hiddenCompleted} earlier ${hiddenCompleted === 1 ? 'step' : 'steps'}`}
            </Text>
          )}

          {shownCompleted.map(step => {
            const stepKey = `${row.id}:${step.id}`
            const stepOpen = expandedSteps[stepKey] === true
            const durText = formatStepDuration(Math.max(0, (step.endedAt ?? step.startedAt) - step.startedAt))
            const icon = toolStepIcon(step.kind, e.surface)
            const mark = step.ok === false ? '✗' : '✓'
            const chevron = stepOpen ? '⌃' : '⌄'
            const safeLabel = cleanSnippet(step.label)
            const safeDetail = step.detail !== undefined && step.detail !== '' ? sanitizeCode(step.detail) : ''
            const safeDiff = step.diff !== undefined && step.diff !== '' ? sanitizeCode(step.diff) : ''
            return (
              <Box key={`step-wrap-${row.id}-${step.id}`} flexDirection="column">
                <Button
                  key={`step-${row.id}-${step.id}`}
                  plain
                  label={`${safeLabel} ${durText} ${mark} ${chevron}`}
                  onPress={() => update($, expandedStepsAtom, cur => ({ ...cur, [stepKey]: !cur[stepKey] }))}
                >
                  <Box flexDirection="row" columnGap={1} width={stepRowW}>
                    <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                      <Box flexShrink={0}><Text color={arcPaletteColors.border}>│</Text></Box>
                      <Box flexShrink={0}><Text color={arcPaletteColors.textMuted}>{icon}</Text></Box>
                      <Box flexGrow={1} flexShrink={1} overflow="hidden">
                        <Text color={step.ok === false ? arcPaletteColors.danger : arcPaletteColors.textSecondary} wrap="truncate-end">
                          {safeLabel}
                        </Text>
                      </Box>
                    </Box>
                    <Box flexShrink={0} flexDirection="row" columnGap={1}>
                      <Text color={arcPaletteColors.textMuted} tabular>{durText}</Text>
                      <Text color={step.ok === false ? 'error' : 'success'}>{mark}</Text>
                      <Text color={arcPaletteColors.textFaint}>{chevron}</Text>
                    </Box>
                  </Box>
                </Button>
                {stepOpen && (
                  <Box key={`step-detail-${row.id}-${step.id}`} flexDirection="column" paddingLeft={3}>
                    {safeDetail !== '' &&
                      safeDetail.split('\n').slice(0, 8).map((line, idx) => (
                        <Text key={`sd-${step.id}-${idx}`} dimColor wrap="truncate-end">{line}</Text>
                      ))}
                    {safeDiff !== '' && (
                      table.Code !== undefined ? (
                        <table.Code source={safeDiff} format="diff" wrap="truncate-end" />
                      ) : (
                        safeDiff.split('\n').slice(0, 12).map((line, idx) => (
                          <Text key={`sdiff-${step.id}-${idx}`} dimColor wrap="truncate-end">{line}</Text>
                        ))
                      )
                    )}
                    {safeDetail === '' && safeDiff === '' && (
                      <Text dimColor>No extra step details.</Text>
                    )}
                  </Box>
                )}
              </Box>
            )
          })}

          {showActiveShimmer && (
            <Box key={`step-active-${row.id}`} flexDirection="row" columnGap={1} width={cardInnerW}>
              <Box flexShrink={0}><Text color={arcPaletteColors.border}>│</Text></Box>
              <Box flexGrow={1} flexShrink={1} overflow="hidden">
                {canMountClientShimmer ? (
                  <Client
                    key={`shimmer-${row.id}`}
                    module="./arc-shimmer-client.tsx"
                    props={{
                      text: activeStepLabel,
                      prefix: `${activeStepIcon} `,
                      startedAt: activeStepStartedAt,
                      now,
                      phase: shimmerPhase,
                      palette: arcSkin.palette,
                      maxChars: Math.max(12, cardInnerW - 6),
                    }}
                  />
                ) : (
                  renderArcShimmerFallback(
                    { Text, Box },
                    {
                      text: activeStepLabel,
                      prefix: `${activeStepIcon} `,
                      startedAt: activeStepStartedAt,
                      now,
                      phase: shimmerPhase,
                      palette: arcSkin.palette,
                      maxChars: Math.max(12, cardInnerW - 6),
                    },
                  )
                )}
              </Box>
            </Box>
          )}

          {act !== null && act.line !== '' && <Text dimColor wrap="truncate-end">{`now: ${cleanSnippet(act.line)}`}</Text>}
          {tools !== '' && <Text dimColor wrap="truncate-end">{`tools: ${tools}`}</Text>}
          {tokenSummary !== '' && <Text dimColor tabular wrap="truncate-end">{`tokens: ${tokenSummary}`}</Text>}
          {receiptLine !== '' && <Text dimColor wrap="truncate-end">{`receipt: ${receiptLine}`}</Text>}
          {act !== null && timeline.length === 0 && act.log.slice(-EXPAND_LINES).map((line, i) => (
            <Text key={`${row.id}-l${i}`} dimColor wrap="truncate-end">{cleanSnippet(line)}</Text>
          ))}
          {act !== null && act.snippet !== '' && <Text dimColor wrap="truncate-end">{`» ${cleanSnippet(act.snippet)}`}</Text>}
          {act === null && <Text dimColor>No activity recorded yet.</Text>}
          <Box flexDirection="row" columnGap={2}>
            <Button key={`tr-${row.id}`} plain dimColor label="Open transcript" onPress={() => $.ui.view({ agentId }).then(() => undefined)} />
            {showStop && (
              <Button key={`kill-exp-${row.id}`} plain dimColor label="Stop" onPress={() => void terminateRow($, options, row, 'stopped (pane)')} />
            )}
          </Box>
        </Box>
      )
    }

    const renderHeroArcCard = (view: CrewRow) => {
      const row = byId.get(view.id) as AgentRow
      const act = row.act
      const pal = arcPaletteColors
      const isOpen = expanded[row.id] === true
      const effectiveDepth = Math.max(0, view.depth - hubBase)
      const effectiveIndent = effectiveDepth * 2
      const cardOuterW = Math.max(20, innerW - effectiveIndent)
      const cardContentW = Math.max(16, cardOuterW - 4)
      const btnInnerW = Math.max(15, cardContentW - 1)
      const color = CLI_THEME[row.kind]
      const cleanTitle = row.title ? cleanSnippet(row.title) : ''
      const rawDetail = row.cli !== 'claude' ? externalActionSummary(act, row.detail) : cleanSnippet(row.detail)
      const extModelLabel = row.cli !== 'claude' ? formatExternalModelLabel(row.cli, row.model, row.effort) : ''
      const headline =
        cleanTitle !== ''
          ? cleanTitle
          : row.cli !== 'claude' && rawDetail !== '' && !isGenericHeartbeat(rawDetail)
            ? rawDetail
            : extModelLabel !== ''
              ? extModelLabel
              : view.name
      const statusWord = statusWordFor(row, view.word)
      const elapsedMs = act === null ? 0 : Math.max(0, (act.endedAt ?? now) - act.startedAt)
      const clockText = act === null ? '' : formatClockTimer(elapsedMs)
      const headerStatus: { text: string; color?: string; dimColor?: boolean } =
        row.status === 'blocked' || view.signal === 'waiting'
          ? {
              text: clockText !== '' ? (btnInnerW >= 34 ? `✋ ${row.status === 'blocked' ? 'Blocked' : 'Waiting'} ${clockText}` : `✋ ${clockText}`) : (row.status === 'blocked' ? '✋ Blocked' : '✋ Waiting'),
              color: pal.warning,
            }
          : row.status === 'retry'
            ? { text: clockText !== '' ? `↻ Retry ${clockText}` : '↻ Retry', color: pal.warning }
            : row.status === 'idle'
              ? { text: clockText !== '' ? `○ Idle ${clockText}` : '○ Idle', color: pal.textMuted }
              : view.signal === 'gone'
                ? { text: '○ Missing', color: pal.textMuted }
                : row.state === 'queued'
                  ? { text: '○ Queued', color: pal.textMuted }
                  : view.signal === 'slow'
                    ? { text: clockText !== '' ? `◔ ${clockText}` : '◔ Slow', color: pal.warning }
                    : view.signal === 'quiet'
                      ? { text: clockText !== '' ? `◔ ${clockText}` : '◔ Quiet', color: pal.textMuted }
                      : { text: clockText !== '' ? `◔ ${clockText}` : '◔', color: pal.success }

      const isClaude = row.cli === 'claude'
      const claudeModelLabel = isClaude
        ? [formatClaudeModelDisplay(row.model), row.effort ?? ''].filter(Boolean).join(' · ')
        : ''
      const externalRest = !isClaude
        ? [row.model !== '?' && row.model !== '' ? cleanSnippet(row.model) : '', row.effort ?? ''].filter(Boolean).join(' · ')
        : ''

      const steps = act === null ? 0 : act.steps
      const pct = realPercent(row.percent)
      const hasRealPct = pct !== null && pct > 0
      const tokensStr = act !== null && act.tokens > 0 ? tokensDown(act.tokens) : ''
      const stepsStr = steps > 0 ? `${steps} ${steps === 1 ? 'step' : 'steps'}` : !isClaude ? formatToolsCount(act) : ''
      const rightMetricsText =
        tokensStr !== '' && stepsStr !== ''
          ? `${tokensStr} · ${stepsStr}`
          : tokensStr !== ''
            ? tokensStr
            : stepsStr !== ''
              ? stepsStr
              : !hasRealPct && row.state !== 'queued' && view.signal !== 'gone'
                ? '· starting'
                : ''

      const timeline = act?.timeline ?? []
      const completedSteps = timeline.filter(step => step.endedAt !== undefined)
      const inFlightStep = [...timeline].reverse().find(step => step.endedAt === undefined)
      const isLiveWorking = row.state === 'working' && view.signal !== 'gone'
      const inlineCap = inFlightStep !== undefined ? Math.max(1, HERO_INLINE_STEPS - 1) : HERO_INLINE_STEPS
      const shownCompleted = isOpen ? completedSteps.slice(-TIMELINE_PREVIEW) : completedSteps.slice(-inlineCap)
      const hiddenCompleted = Math.max(0, completedSteps.length - shownCompleted.length)

      const lastCompletedLabel = completedSteps.length > 0 ? cleanSnippet(completedSteps[completedSteps.length - 1]!.label) : ''
      const rawActLine = cleanSnippet(act?.line ?? '')
      let shimmerIcon = '✦'
      let shimmerText = 'Planning next steps...'
      let shimmerPhase: 'working' | 'thinking' | 'waiting' = 'thinking'
      let shimmerRightGlyph = '◔'
      if (row.status === 'blocked' || view.signal === 'waiting') {
        shimmerIcon = '✋'
        shimmerText = cleanSnippet(act?.statusMessage || act?.statusReason || 'Waiting for approval')
        shimmerPhase = 'waiting'
        shimmerRightGlyph = '✋'
      } else if (row.status === 'retry') {
        shimmerIcon = '↻'
        shimmerText = cleanSnippet(act?.statusMessage || act?.statusReason || 'Retrying…')
        shimmerPhase = 'waiting'
        shimmerRightGlyph = '↻'
      } else if (row.status === 'idle') {
        shimmerIcon = '○'
        shimmerText = cleanSnippet(act?.statusMessage || 'Idle')
        shimmerPhase = 'thinking'
        shimmerRightGlyph = '○'
      } else if (inFlightStep !== undefined) {
        shimmerIcon = toolStepIcon(inFlightStep.kind, e.surface)
        shimmerText = cleanSnippet(inFlightStep.label) || 'Working…'
        shimmerPhase = 'working'
      } else if (rawActLine !== '' && !isGenericHeartbeat(rawActLine) && rawActLine !== lastCompletedLabel && rawActLine !== headline) {
        shimmerIcon = '✦'
        shimmerText = rawActLine
        shimmerPhase = 'working'
      }

      const agentId = act?.id ?? row.id
      const tools = act === null ? '' : Object.entries(act.tools).map(([tool, n]) => `${tool} ${n}`).join(' · ')
      const cost = data.costs?.[agentId] ?? data.costs?.[row.id]
      const costLine = costText(cost)
      const usdText = formatCostUsd(act?.costUsd ?? row.costUsd)
      const baseTokens = costLine !== '' ? costLine : act !== null && act.tokens > 0 ? tokensDown(act.tokens) : ''
      const tokenSummary = [baseTokens, usdText].filter(Boolean).join(' · ')
      const receiptLine =
        act?.lastReceipt !== undefined
          ? `${act.lastReceipt.kind} ${act.lastReceipt.ok ? '✓' : '✗'}${act.lastReceipt.summary ? ` ${cleanSnippet(act.lastReceipt.summary)}` : ''}`
          : ''
      const canKill = view.signal === 'gone' || view.signal === 'quiet' || view.signal === 'slow'
      const cardBorderColor =
        view.signal === 'waiting' ? pal.warning : view.signal === 'gone' ? pal.borderSubtle : pal.border
      const toggle = () => update($, expandedAtom, cur => ({ ...cur, [row.id]: !cur[row.id] }))

      return (
        <Box key={row.id} flexDirection="column" paddingLeft={effectiveIndent} width={innerW}>
          <Box
            key={`hero-card-${row.id}`}
            flexDirection="column"
            borderStyle="round"
            borderColor={cardBorderColor}
            backgroundColor={pal.surface2}
            paddingX={1}
            width={cardOuterW}
          >
            <Button
              key={`tg-${row.id}`}
              plain
              label={`${headline} ${statusWord}`}
              hover={{ color: 'text' }}
              onPress={toggle}
            >
              <Box flexDirection="column" width={btnInnerW}>
                <Box key={`arc-head-${row.id}`} flexDirection="row" columnGap={1} width={btnInnerW}>
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    <Text weight="semibold" color={pal.textPrimary} wrap="truncate-end">
                      {headline}
                    </Text>
                  </Box>
                  <Box flexShrink={0}>
                    <Text color={headerStatus.color} dimColor={headerStatus.dimColor} tabular wrap="truncate-end">
                      {headerStatus.text}
                    </Text>
                  </Box>
                </Box>
                <Box key={`arc-meta-${row.id}`} flexDirection="row" columnGap={1} width={btnInnerW}>
                  <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                    {isClaude ? (
                      <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                        <Box flexShrink={0}><Text color="claude">✳</Text></Box>
                        <Box flexGrow={1} flexShrink={1} overflow="hidden">
                          <Text color={pal.textSecondary} wrap="truncate-end">{claudeModelLabel}</Text>
                        </Box>
                      </Box>
                    ) : (
                      <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                        <Box flexShrink={0}><Text color={color}>{row.cli}</Text></Box>
                        {externalRest !== '' && (
                          <Box flexGrow={1} flexShrink={1} overflow="hidden">
                            <Text color={pal.textSecondary} wrap="truncate-end">{`· ${externalRest}`}</Text>
                          </Box>
                        )}
                      </Box>
                    )}
                  </Box>
                  {rightMetricsText !== '' && (
                    <Box flexShrink={0}>
                      <Text dimColor tabular wrap="truncate-end">
                        {rightMetricsText}
                      </Text>
                    </Box>
                  )}
                </Box>
              </Box>
            </Button>

            {hasRealPct && (
              <Box key={`hero-prog-${row.id}`} flexDirection="row" columnGap={1} width={cardContentW}>
                {sleekBar(kit, `pb-${row.id}`, pct!, color, Math.min(barW, 10))}
                {act?.stepTotal != null && (
                  <Box flexShrink={0}>
                    <Text color={pal.textMuted} tabular>{`step ${act.stepDone ?? 0}/${act.stepTotal}`}</Text>
                  </Box>
                )}
              </Box>
            )}

            <Text key={`hero-div-${row.id}`} color={pal.borderSubtle} wrap="truncate-end">
              {'─'.repeat(Math.max(8, cardContentW))}
            </Text>

            {hiddenCompleted > 0 && (
              <Text key={`step-more-${row.id}`} size="caption" color={pal.textFaint} tabular wrap="truncate-end">
                {`${isOpen ? '│ ' : ''}+${hiddenCompleted} earlier ${hiddenCompleted === 1 ? 'step' : 'steps'}`}
              </Text>
            )}

            {!isOpen && shownCompleted.map(step => {
              const durText = formatStepDuration(Math.max(0, (step.endedAt ?? step.startedAt) - step.startedAt))
              const icon = toolStepIcon(step.kind, e.surface)
              const mark = step.ok === false ? '✗' : '✓'
              const safeLabel = cleanSnippet(step.label)
              return (
                <Box key={`step-inline-${row.id}-${step.id}`} flexDirection="row" columnGap={1} width={cardContentW}>
                  <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                    <Box flexShrink={0}><Text color={pal.textMuted}>{icon}</Text></Box>
                    <Box flexGrow={1} flexShrink={1} overflow="hidden">
                      <Text color={step.ok === false ? pal.danger : pal.textSecondary} wrap="truncate-end">
                        {safeLabel}
                      </Text>
                    </Box>
                  </Box>
                  <Box flexShrink={0} flexDirection="row" columnGap={1}>
                    <Text color={pal.textMuted} tabular>{durText}</Text>
                    <Text color={step.ok === false ? pal.danger : pal.success}>{mark}</Text>
                  </Box>
                </Box>
              )
            })}

            {isOpen && shownCompleted.map(step => {
              const stepKey = `${row.id}:${step.id}`
              const stepOpen = expandedSteps[stepKey] === true
              const durText = formatStepDuration(Math.max(0, (step.endedAt ?? step.startedAt) - step.startedAt))
              const icon = toolStepIcon(step.kind, e.surface)
              const mark = step.ok === false ? '✗' : '✓'
              const chevron = stepOpen ? '⌃' : '⌄'
              const safeLabel = cleanSnippet(step.label)
              const safeDetail = step.detail !== undefined && step.detail !== '' ? sanitizeCode(step.detail) : ''
              const safeDiff = step.diff !== undefined && step.diff !== '' ? sanitizeCode(step.diff) : ''
              return (
                <Box key={`step-wrap-${row.id}-${step.id}`} flexDirection="column">
                  <Button
                    key={`step-${row.id}-${step.id}`}
                    plain
                    label={`${safeLabel} ${durText} ${mark} ${chevron}`}
                    onPress={() => update($, expandedStepsAtom, cur => ({ ...cur, [stepKey]: !cur[stepKey] }))}
                  >
                    <Box flexDirection="row" columnGap={1} width={btnInnerW}>
                      <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                        <Box flexShrink={0}><Text color={pal.border}>│</Text></Box>
                        <Box flexShrink={0}><Text color={pal.textMuted}>{icon}</Text></Box>
                        <Box flexGrow={1} flexShrink={1} overflow="hidden">
                          <Text color={step.ok === false ? pal.danger : pal.textSecondary} wrap="truncate-end">
                            {safeLabel}
                          </Text>
                        </Box>
                      </Box>
                      <Box flexShrink={0} flexDirection="row" columnGap={1}>
                        <Text color={pal.textMuted} tabular>{durText}</Text>
                        <Text color={step.ok === false ? 'error' : 'success'}>{mark}</Text>
                        <Text color={pal.textFaint}>{chevron}</Text>
                      </Box>
                    </Box>
                  </Button>
                  {stepOpen && (
                    <Box key={`step-detail-${row.id}-${step.id}`} flexDirection="column" paddingLeft={3}>
                      {safeDetail !== '' &&
                        safeDetail.split('\n').slice(0, 8).map((line, idx) => (
                          <Text key={`sd-${step.id}-${idx}`} dimColor wrap="truncate-end">{line}</Text>
                        ))}
                      {safeDiff !== '' && (
                        table.Code !== undefined ? (
                          <table.Code source={safeDiff} format="diff" wrap="truncate-end" />
                        ) : (
                          safeDiff.split('\n').slice(0, 12).map((line, idx) => (
                            <Text key={`sdiff-${step.id}-${idx}`} dimColor wrap="truncate-end">{line}</Text>
                          ))
                        )
                      )}
                      {safeDetail === '' && safeDiff === '' && (
                        <Text dimColor>No extra step details.</Text>
                      )}
                    </Box>
                  )}
                </Box>
              )
            })}

            {isLiveWorking && (
              <Box key={`step-active-${row.id}`} flexDirection="row" columnGap={1} width={cardContentW}>
                {isOpen && <Box flexShrink={0}><Text color={pal.border}>│</Text></Box>}
                <Box flexGrow={1} flexShrink={1} overflow="hidden">
                  {canMountClientShimmer ? (
                    <Client
                      key={`shimmer-${row.id}`}
                      module="./arc-shimmer-client.tsx"
                      props={{
                        text: shimmerText,
                        prefix: `${shimmerIcon} `,
                        phase: shimmerPhase,
                        palette: arcSkin.palette,
                        maxChars: Math.max(12, cardContentW - (isOpen ? 8 : 6)),
                      }}
                    />
                  ) : (
                    renderArcShimmerFallback(
                      { Text, Box },
                      {
                        text: shimmerText,
                        prefix: `${shimmerIcon} `,
                        phase: shimmerPhase,
                        palette: arcSkin.palette,
                        maxChars: Math.max(12, cardContentW - (isOpen ? 8 : 6)),
                      },
                    )
                  )}
                </Box>
                <Box flexShrink={0}>
                  <Text color={shimmerPhase === 'waiting' ? pal.warning : pal.textMuted}>{shimmerRightGlyph}</Text>
                </Box>
              </Box>
            )}

            {!isLiveWorking && row.state === 'queued' && (
              <Text key={`step-queued-${row.id}`} color={pal.textMuted} wrap="truncate-end">
                ○ Waiting for worker slot…
              </Text>
            )}

            {!isLiveWorking && view.signal === 'gone' && (
              <Text key={`step-gone-${row.id}`} color={pal.textMuted} wrap="truncate-end">
                ○ Process missing
              </Text>
            )}

            {isOpen && tools !== '' && <Text dimColor wrap="truncate-end">{`tools: ${tools}`}</Text>}
            {isOpen && tokenSummary !== '' && <Text dimColor tabular wrap="truncate-end">{`tokens: ${tokenSummary}`}</Text>}
            {isOpen && receiptLine !== '' && <Text dimColor wrap="truncate-end">{`receipt: ${receiptLine}`}</Text>}
            {isOpen && act !== null && timeline.length === 0 && act.log.slice(-EXPAND_LINES).map((line, i) => (
              <Text key={`${row.id}-l${i}`} dimColor wrap="truncate-end">{cleanSnippet(line)}</Text>
            ))}
            {isOpen && act !== null && act.snippet !== '' && <Text dimColor wrap="truncate-end">{`» ${cleanSnippet(act.snippet)}`}</Text>}
            {isOpen && act === null && <Text dimColor>No activity recorded yet.</Text>}

            {!isOpen && canKill && (
              <Box key={`hero-stop-${row.id}`} flexDirection="row">
                <Button
                  key={`kill-${row.id}`}
                  plain
                  dimColor
                  label="× Stop"
                  onPress={() => void terminateRow($, options, row, `stopped (${view.signal})`)}
                />
              </Box>
            )}

            {isOpen && (
              <Box key={`hero-actions-${row.id}`} flexDirection="row" columnGap={2}>
                <Button key={`tr-${row.id}`} plain dimColor label="Open transcript" onPress={() => $.ui.view({ agentId }).then(() => undefined)} />
                <Button key={`kill-exp-${row.id}`} plain dimColor label="× Stop" onPress={() => void terminateRow($, options, row, 'stopped (pane)')} />
              </Box>
            )}
          </Box>
        </Box>
      )
    }

    const renderCompactArcCard = (view: CrewRow) => {
      const row = byId.get(view.id) as AgentRow
      const pal = arcPaletteColors
      const name = view.name
      const color = CLI_THEME[row.kind]
      const chip = row.effort === null || row.effort === '' ? row.model : `${row.model}·${row.effort}`
      const act = row.act
      const isOpen = expanded[row.id] === true
      const elapsed = act === null ? '' : elapsedWord((act.endedAt ?? now) - act.startedAt)
      const toolsStr = row.cli !== 'claude' ? formatToolsCount(act) : ''
      const rightMetric = [elapsed, toolsStr, act !== null && act.tokens > 0 ? tokensDown(act.tokens) : ''].filter(Boolean).join(' · ')
      const toggle = () => update($, expandedAtom, cur => ({ ...cur, [row.id]: !cur[row.id] }))
      const steps = act === null ? 0 : act.steps
      const pct = realPercent(row.percent)
      const hasRealPct = pct !== null && pct > 0
      const effectiveDepth = Math.max(0, view.depth - hubBase)
      const effectiveIndent = effectiveDepth * 2
      const cardW = Math.max(18, innerW - effectiveIndent - 1)
      const compactRow = cardW < 58
      const cleanTitle = row.title ? cleanSnippet(row.title) : ''
      const extModelLabel = row.cli !== 'claude' ? formatExternalModelLabel(row.cli, row.model, row.effort) : ''
      const headline = cleanTitle !== '' ? cleanTitle : extModelLabel !== '' ? extModelLabel : name
      const rawDoing =
        row.cli !== 'claude'
          ? externalActionSummary(act, row.detail)
          : cleanSnippet(act !== null && act.line !== '' ? act.line : row.detail)
      const doing = isGenericHeartbeat(rawDoing) && (cleanTitle !== '' || extModelLabel !== '') ? '' : rawDoing
      const snippet = act !== null && act.snippet !== '' ? cleanSnippet(act.snippet) : ''
      const showDoing = doing !== '' && doing !== headline
      const statusWord = statusWordFor(row, view.word)
      const showStatusWord = row.state === 'queued' || view.signal !== 'running' || row.status === 'blocked' || row.status === 'retry' || row.status === 'idle' || row.status === 'error'
      const canKill = view.signal === 'gone' || view.signal === 'quiet' || view.signal === 'slow'
      const narrowModelLabel =
        row.cli === 'claude'
          ? `✳ ${[formatClaudeModelDisplay(row.model), row.effort ?? ''].filter(Boolean).join(' · ')}`
          : [row.cli, row.model !== '?' && row.model !== '' ? cleanSnippet(row.model) : '', row.effort ?? ''].filter(Boolean).join(' · ')
      const line2 =
        compactRow && row.model !== '?' && row.model !== ''
          ? showDoing
            ? `${narrowModelLabel} · ${doing}`
            : narrowModelLabel
          : showDoing
            ? doing
            : snippet !== '' && snippet !== headline
              ? snippet
              : steps > 0
                ? `${steps} ${steps === 1 ? 'step' : 'steps'}`
                : ''

      return (
        <Box key={row.id} flexDirection="column" paddingLeft={effectiveIndent} width={innerW}>
          <Button
            key={`tg-${row.id}`}
            plain
            label={`${headline} ${statusWord}`}
            hover={{ color: 'text' }}
            onPress={toggle}
          >
            <Box flexDirection="column" width={cardW}>
              <Box flexDirection="row" columnGap={1} width={cardW}>
                <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                  <Box flexShrink={0}><Text color={view.color}>{view.glyph}</Text></Box>
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    <Text weight="semibold" color={pal.textPrimary} wrap="truncate-end">{headline}</Text>
                  </Box>
                  {row.cli !== 'claude' && <Box flexShrink={0}><Text color={color}>{row.cli}</Text></Box>}
                  {showStatusWord && <Box flexShrink={0}><Text color={view.color}>{statusWord}</Text></Box>}
                </Box>
                <Box flexDirection="row" columnGap={1} flexShrink={0}>
                  {!compactRow && row.model !== '?' && row.model !== '' && (
                    <Text color={pal.textMuted}>{`[${chip}]`}</Text>
                  )}
                  {rightMetric !== '' && (
                    <Text dimColor tabular wrap="truncate-end">{rightMetric}</Text>
                  )}
                </Box>
              </Box>
              {(line2 !== '' || hasRealPct) && (
                <Box flexDirection="row" columnGap={1} paddingLeft={2} width={cardW}>
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    {line2 !== '' && (
                      <Text color={showDoing ? pal.textSecondary : pal.textMuted} wrap="truncate-end">
                        {clip(line2, Math.max(10, cardW - (hasRealPct ? 18 : 2)))}
                      </Text>
                    )}
                  </Box>
                  {hasRealPct && sleekBar(kit, `pb-${row.id}`, pct!, color, Math.min(barW, 8))}
                </Box>
              )}
            </Box>
          </Button>
          {canKill && (
            <Box paddingLeft={2}>
              <Button
                key={`kill-${row.id}`}
                plain
                dimColor
                label="× Stop"
                onPress={() => void terminateRow($, options, row, `stopped (${view.signal})`)}
              />
            </Box>
          )}
          {isOpen && renderDetailDrawer(row, true, view)}
        </Box>
      )
    }

    const renderFinishedRow = (view: CrewRow) => {
      const row = byId.get(view.id) as AgentRow
      const extModelLabel = row.cli !== 'claude' ? formatExternalModelLabel(row.cli, row.model, row.effort) : ''
      const name = extModelLabel !== '' ? extModelLabel : view.name
      const color = CLI_THEME[row.kind]
      const act = row.act
      const isOpen = expanded[row.id] === true
      const elapsed = act === null ? '' : elapsedWord((act.endedAt ?? now) - act.startedAt)
      const toolsStr = row.cli !== 'claude' ? formatToolsCount(act) : ''
      const rightMetric = [elapsed, toolsStr, act !== null && act.tokens > 0 ? tokensDown(act.tokens) : ''].filter(Boolean).join(' · ')
      const finishedW = Math.max(18, innerW - 1)
      const mark = row.status === 'idle' ? '○' : row.state === 'done' ? '✓' : '✗'
      const chip = row.effort === null || row.effort === '' ? row.model : `${row.model}·${row.effort}`
      const title = row.title ? cleanSnippet(row.title) : ''
      const snippet = act?.snippet && act.snippet !== '' ? cleanSnippet(act.snippet) : ''
      const extAction = row.cli !== 'claude' ? externalActionSummary(act, row.detail) : ''
      const rawSummary =
        snippet !== '' && !isGenericHeartbeat(snippet)
          ? snippet
          : extAction !== '' && !isGenericHeartbeat(extAction)
            ? extAction
            : act?.line && act.line !== '' && !isGenericHeartbeat(act.line)
              ? cleanSnippet(act.line)
              : cleanSnippet(row.detail)
      const headerSummary = title !== '' ? title : rawSummary
      const result = clip(headerSummary, Math.max(10, finishedW - 26))
      const showSubSnippet = !isOpen && title !== '' && snippet !== '' && snippet !== title
      const showFinishedChip = finishedW >= 58 && extModelLabel === ''
      const showFinishedName = title === '' || arcSkin.mode === 'off' || options.pixelCrew === true
      const toggle = () => update($, expandedAtom, cur => ({ ...cur, [row.id]: !cur[row.id] }))
      return (
        <Box key={row.id} flexDirection="column" width={innerW}>
          <Button key={`tg-${row.id}`} plain label={`${title || name} ${STATE_WORD[row.state]}`} onPress={toggle}>
            <Box flexDirection="column" width={finishedW}>
              <Box flexDirection="row" columnGap={1} width={finishedW}>
                <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                  <Box flexShrink={0}><Text color={STATE_COLOR[row.state]}>{mark}</Text></Box>
                  {showFinishedName && <Box flexShrink={0}><Text weight="semibold" color={color}>{name}</Text></Box>}
                  {row.cli !== 'claude' && <Box flexShrink={0}><Text dimColor>{row.cli}</Text></Box>}
                  {showFinishedChip && row.model !== '?' && row.model !== '' && <Box flexShrink={0}><Text dimColor>{`[${chip}]`}</Text></Box>}
                  {row.state !== 'done' && <Box flexShrink={0}><Text color={STATE_COLOR[row.state]}>{STATE_WORD[row.state]}</Text></Box>}
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    <Text
                      color={arcSkin.mode !== 'off' && options.pixelCrew !== true ? (row.state === 'failed' ? arcPaletteColors.textPrimary : arcPaletteColors.textSecondary) : undefined}
                      dimColor={(arcSkin.mode === 'off' || options.pixelCrew === true) && (row.state === 'done' || title === '')}
                      wrap="truncate-end"
                    >
                      {result}
                    </Text>
                  </Box>
                </Box>
                {rightMetric !== '' && (
                  <Box flexShrink={0}><Text dimColor tabular wrap="truncate-end">{rightMetric}</Text></Box>
                )}
              </Box>
              {showSubSnippet && (
                <Box paddingLeft={2}>
                  <Text dimColor wrap="truncate-end">{`» ${clip(snippet, Math.max(10, finishedW - 4))}`}</Text>
                </Box>
              )}
            </Box>
          </Button>
          {isOpen && renderDetailDrawer(row, false, view)}
        </Box>
      )
    }

    const visibleHistory = showAllHistory ? finishedModel.rows : finishedModel.rows.slice(0, HISTORY_PREVIEW)
    const showInlineReaped = realFinishedRows.length === 0 && reapedModel.rows.length <= 3
    const useNativeProgress = !isTerminal && table.Progress !== undefined
    const kpiPrimaryText =
      activeCount > 0 && doneCount === 0
        ? `${activeCount} active`
        : `${activeCount} active · ${doneCount} done`

    const shownPlans = visiblePlans(planViews, now)
    schedulePlanFade($, planViews, now)

    return wrapPane(
      <Box key="agents-root" flexDirection="column" rowGap={1} width={innerW}>
        {PlanBlock({ Box, Text }, { plans: shownPlans, width: innerW })}
        {hasNeeds ? (
          <Box key="needs" flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1} width={innerW}>
            <Text key="needs-h" weight="semibold" color="warning" wrap="truncate-end">Needs you</Text>
            {needs.map((line, i) => <Text key={`n${i}`} color="warning" wrap="truncate-end">{`☐ ${line}`}</Text>)}
          </Box>
        ) : null}
        {!useSwarmGrid && showSummary ? (
          <Box key="summary" flexDirection="column" width={innerW}>
            <Box key="kpi-strip" flexDirection="row" columnGap={1} width={innerW}>
              <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                <Box flexShrink={0}>
                  <Text weight="semibold" color={shellPalette?.textPrimary} tabular>
                    {kpiPrimaryText}
                  </Text>
                </Box>
                {goneRows.length > 0 && <Box flexShrink={0}><Text dimColor tabular>{`· ${goneRows.length} missing`}</Text></Box>}
                {realFailedCount > 0 && <Box flexShrink={0}><Text color="error" tabular>{`· ${realFailedCount} failed`}</Text></Box>}
                {reapedCount > 0 && <Box flexShrink={0}><Text dimColor tabular>{`· ${reapedCount} reaped`}</Text></Box>}
                {totalTokens > 0 && (
                  <Box flexDirection="row" columnGap={1} flexShrink={0}>
                    <Text dimColor>·</Text>
                    <Text dimColor tabular>{tokensDown(totalTokens)}</Text>
                  </Box>
                )}
                {limits.map(limit => {
                  const pct = Math.max(0, Math.min(100, Math.round(limit.percentUsed)))
                  return (
                    <Box key={`lim-${limit.kind}`} flexDirection="row" columnGap={1} flexShrink={0}>
                      <Text dimColor>·</Text>
                      <Text {...limitTone(pct)} tabular>{`${limitLabel(limit.kind)} ${pct}%`}</Text>
                    </Box>
                  )
                })}
              </Box>
              {useHeroArcCards && (goneRows.length > 0 || swarmRows.length > 0) && (
                <Box flexDirection="row" columnGap={1} flexShrink={0}>
                  {goneRows.length > 0 && (
                    <Button
                      key="kill-gone"
                      plain
                      dimColor
                      label={`Stop missing (${goneRows.length})`}
                      onPress={async () => {
                        for (const goneRow of goneRows) await terminateRow($, options, goneRow, 'stopped (missing)')
                      }}
                    />
                  )}
                  {swarmRows.length > 0 && (
                    <Button
                      key="view-toggle"
                      plain
                      dimColor
                      hotkey="g"
                      label="Grid"
                      onPress={toggleView}
                    />
                  )}
                </Box>
              )}
            </Box>
            {hasProgress && (
              <Box key="overall-progress" flexDirection="row" columnGap={1}>
                {useNativeProgress && (
                  <table.Progress
                    label="Progress"
                    value={overallPercent}
                    max={100}
                    valueText={`${overallDone}/${overallTotal} (${overallPercent}%)`}
                    color={realFailedCount > 0 && share === null ? 'warning' : 'success'}
                  />
                )}
                {!useNativeProgress && <Box width={9} flexShrink={0}><Text dimColor>Progress</Text></Box>}
                {!useNativeProgress && sleekBar(kit, 'feature-bar', overallPercent, realFailedCount > 0 && share === null ? 'warning' : 'success', barW)}
                {!useNativeProgress && <Box flexShrink={0}><Text dimColor>·</Text></Box>}
                {!useNativeProgress && <Box flexShrink={0}><Text dimColor tabular>{`${overallDone}/${overallTotal}`}</Text></Box>}
              </Box>
            )}
            {odd.features.map(f => (
              <Box key={`odd-${f.name}`} flexDirection="row" columnGap={1}>
                <Box flexGrow={1} flexShrink={1}><Text wrap="truncate-end">{f.name}</Text></Box>
                {f.percent > 0 && sleekBar(kit, `odd-bar-${f.name}`, f.percent, 'success', barW)}
                <Box flexShrink={0}><Text dimColor tabular>{`${f.done}/${f.total}`}</Text></Box>
                {odd.current === f.name && odd.phase !== null && <Box flexShrink={0}><Text dimColor>{PHASE_WORD[odd.phase]}</Text></Box>}
              </Box>
            ))}
          </Box>
        ) : null}
        {pinnedLine !== null ? (
          <Text key="pinned-line" size="caption" dimColor wrap="truncate-end">
            {pinnedLine}
          </Text>
        ) : null}
        {useSwarmGrid ? (
          <Box key="swarm-wrap" flexDirection="column" width={innerW}>
            {SwarmGridView(tabKit, {
              items: swarmItems,
              width: innerW,
              tick: swarmTick,
              reducedMotion: reducedMotion(options),
              expanded,
              goneCount: goneRows.length,
              showAllDone: showAllSwarmDone,
              onToggleShowAllDone: () => update($, showAllSwarmDoneAtom, cur => !cur),
              onToggleExpand: id => update($, expandedAtom, cur => ({ ...cur, [id]: !cur[id] })),
              onToggleView: toggleView,
              onStopMissing:
                goneRows.length > 0
                  ? async () => {
                      for (const goneRow of goneRows) await terminateRow($, options, goneRow, 'stopped (missing)')
                    }
                  : undefined,
              renderDrawer: (id, _idxLabel, showStop) => {
                const target = byId.get(id)
                return target === undefined ? null : renderDetailDrawer(target, showStop, swarmViewById.get(id))
              },
            })}
            {(totalTokens > 0 || limits.length > 0) && (
              <Box key="swarm-meta" flexDirection="row" columnGap={1} width={innerW}>
                {totalTokens > 0 && <Box flexShrink={0}><Text size="caption" dimColor tabular>{tokensDown(totalTokens)}</Text></Box>}
                {limits.map((limit, idx) => {
                  const pct = Math.max(0, Math.min(100, Math.round(limit.percentUsed)))
                  const showSep = totalTokens > 0 || idx > 0
                  return (
                    <Box key={`sw-lim-${limit.kind}`} flexDirection="row" columnGap={1} flexShrink={0}>
                      {showSep && <Text size="caption" dimColor>·</Text>}
                      <Text size="caption" {...limitTone(pct)} tabular>{`${limitLabel(limit.kind)} ${pct}%`}</Text>
                    </Box>
                  )
                })}
              </Box>
            )}
          </Box>
        ) : null}
        {!useSwarmGrid && (activeAndGoneRows.length > 0 || rows.length === 0) ? (
          <Box key="work" flexDirection="column" width={innerW} rowGap={useHeroArcCards ? 1 : 0}>
            {showWorkingHeader && (
              <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
                {sectionTitle('work-h', activeCount > 0 ? `Working (${activeCount})` : 'Working')}
                <Box flexDirection="row" columnGap={1} flexShrink={0}>
                  {goneRows.length > 0 && (
                    <Button
                      key="kill-gone"
                      plain
                      dimColor
                      label={`Stop missing (${goneRows.length})`}
                      onPress={async () => {
                        for (const goneRow of goneRows) await terminateRow($, options, goneRow, 'stopped (missing)')
                      }}
                    />
                  )}
                  {swarmRows.length > 0 && (
                    <Button
                      key="view-toggle"
                      plain
                      dimColor
                      hotkey="g"
                      label="Grid"
                      onPress={toggleView}
                    />
                  )}
                </Box>
              </Box>
            )}
            {showHubHeader && activeModel.hub !== null && (
              <Text key="hub" weight="medium" dimColor wrap="truncate-end" tabular>
                {`◆ lead · ${activeModel.hub.running}/${activeModel.hub.total} working`}
              </Text>
            )}
            {rows.length === 0
              ? shellPalette !== undefined
                ? (
                  <Box
                    key="empty-card"
                    flexDirection="column"
                    borderStyle="round"
                    borderColor={shellPalette.borderSubtle}
                    backgroundColor={shellPalette.surface2}
                    paddingX={1}
                    width={innerW}
                  >
                    <Text key="work-0" color={shellPalette.textSecondary} wrap="truncate-end">
                      ○ No active agents.
                    </Text>
                    <Text size="caption" color={shellPalette.textFaint} wrap="truncate-end">
                      Delegated tasks and subagents stream live here.
                    </Text>
                  </Box>
                )
                : empty('work-0', 'No active agents.')
              : useHeroArcCards
                ? activeModel.pageRows.map(renderHeroArcCard)
                : useCompactArcCards
                  ? activeModel.pageRows.map(renderCompactArcCard)
                  : activeModel.pageRows.map(view => {
                      const row = byId.get(view.id) as AgentRow
                      const extModelLabel = row.cli !== 'claude' ? formatExternalModelLabel(row.cli, row.model, row.effort) : ''
                      const name = extModelLabel !== '' ? extModelLabel : view.name
                      const color = CLI_THEME[row.kind]
                      const chip = row.effort === null || row.effort === '' ? row.model : `${row.model}·${row.effort}`
                      const act = row.act
                      const isOpen = expanded[row.id] === true
                      const elapsed = act === null ? '' : elapsedWord((act.endedAt ?? now) - act.startedAt)
                      const rightMetric = [elapsed, act !== null && act.tokens > 0 ? tokensDown(act.tokens) : ''].filter(Boolean).join(' · ')
                      const toggle = () => update($, expandedAtom, cur => ({ ...cur, [row.id]: !cur[row.id] }))
                      const steps = act === null ? 0 : act.steps
                      const toolsMetric = steps > 0 ? `${steps} ${steps === 1 ? 'step' : 'steps'}` : row.cli !== 'claude' ? formatToolsCount(act) : ''
                      const pct = realPercent(row.percent)
                      const indent = view.depth * 2
                      const cardW = Math.max(18, innerW - indent - 1)
                      const compactRow = cardW < 58
                      const inlineProgress =
                        pct !== null && pct > 0 ? (
                          <Box key={`pr-${row.id}`} flexDirection="row" columnGap={1} flexShrink={0}>
                            {sleekBar(kit, `pb-${row.id}`, pct, color, Math.min(barW, 10))}
                            {!compactRow && act?.stepTotal != null && (
                              <Box flexShrink={0}><Text dimColor tabular>{`step ${act.stepDone ?? 0}/${act.stepTotal}`}</Text></Box>
                            )}
                          </Box>
                        ) : row.state === 'queued' ? null : (
                          <Box key={`pr-${row.id}`} flexShrink={0}>
                            <Text dimColor tabular>{`· ${toolsMetric !== '' ? toolsMetric : 'starting'}`}</Text>
                          </Box>
                        )
                      const title = row.title ? cleanSnippet(row.title) : ''
                      const rawDoing =
                        row.cli !== 'claude'
                          ? externalActionSummary(act, row.detail)
                          : cleanSnippet(act !== null && act.line !== '' ? act.line : row.detail)
                      const doing = isGenericHeartbeat(rawDoing) && (title !== '' || extModelLabel !== '') ? '' : rawDoing
                      const snippet = act !== null && act.snippet !== '' ? cleanSnippet(act.snippet) : ''
                      const showDoing = doing !== '' && doing !== title
                      const statusWord = statusWordFor(row, view.word)
                      const showStatusWord = row.state === 'queued' || view.signal !== 'running' || row.status === 'blocked' || row.status === 'retry' || row.status === 'idle' || row.status === 'error'
                      const canKill = view.signal === 'gone' || view.signal === 'quiet' || view.signal === 'slow'
                      const line2 = title !== '' && showDoing ? `${title} · ${doing}` : title !== '' ? title : doing !== '' ? doing : snippet

                      if (!withFace) {
                        return (
                          <Box key={row.id} flexDirection="column" paddingLeft={indent} width={innerW}>
                            <Button
                              key={`tg-${row.id}`}
                              plain
                              label={`${name} ${statusWord}`}
                              hover={{ color: 'text' }}
                              onPress={toggle}
                            >
                              <Box flexDirection="column" width={cardW}>
                                <Box flexDirection="row" columnGap={1} width={cardW}>
                                  <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                                    <Box flexShrink={0}><Text color={view.color}>{view.glyph}</Text></Box>
                                    <Box flexShrink={0}><Text weight="semibold" color={color}>{name}</Text></Box>
                                    {row.cli !== 'claude' && <Box flexShrink={0}><Text dimColor>{row.cli}</Text></Box>}
                                    {!compactRow && row.model !== '?' && row.model !== '' && <Box flexShrink={0}><Text dimColor>{`[${chip}]`}</Text></Box>}
                                    {showStatusWord && <Box flexShrink={0}><Text color={view.color}>{statusWord}</Text></Box>}
                                    {inlineProgress}
                                  </Box>
                                  {rightMetric !== '' && (
                                    <Box flexShrink={0}><Text dimColor tabular wrap="truncate-end">{rightMetric}</Text></Box>
                                  )}
                                </Box>
                                {line2 !== '' && (
                                  <Box paddingLeft={2}>
                                    <Text dimColor={title === ''} wrap="truncate-end">{clip(line2, Math.max(10, cardW - 2))}</Text>
                                  </Box>
                                )}
                              </Box>
                            </Button>
                            {canKill && (
                              <Box paddingLeft={2}>
                                <Button
                                  key={`kill-${row.id}`}
                                  plain
                                  dimColor
                                  label="× Stop"
                                  onPress={() => void terminateRow($, options, row, `stopped (${view.signal})`)}
                                />
                              </Box>
                            )}
                            {isOpen && renderDetailDrawer(row, true, view)}
                          </Box>
                        )
                      }

                      return (
                        <Box key={row.id} flexDirection="row" columnGap={1} marginTop={1} paddingLeft={indent}>
                          {Art(artKit, {
                            key: `av-${row.id}`,
                            kind: row.kind,
                            variant: variantOf(row.id),
                            state: view.artState,
                            role: row.role,
                            lead: view.isLead,
                            ageMs: view.ageMs,
                            animate: view.signal === 'running' && row.state !== 'queued',
                            tick: currentTick(),
                            reducedMotion: reducedMotion(options),
                            fallback: avatar(row.kind, row.id),
                          })}
                          <Box flexDirection="column" flexGrow={1} flexShrink={1}>
                            <Button key={`tg-${row.id}`} plain label={`${name} ${statusWord}`} onPress={toggle}>
                              <Box flexDirection="column">
                                <Box flexDirection="row" columnGap={1}>
                                  <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                                    <Text color={view.color}>{view.glyph}</Text>
                                    <Text weight="semibold" color={color}>{name}</Text>
                                    {row.cli !== 'claude' && <Text dimColor>{row.cli}</Text>}
                                    {row.model !== '?' && row.model !== '' && <Text dimColor>{`[${chip}]`}</Text>}
                                    {showStatusWord && <Text color={view.color}>{statusWord}</Text>}
                                  </Box>
                                  {rightMetric !== '' && (
                                    <Box flexShrink={0}><Text dimColor tabular wrap="truncate-end">{rightMetric}</Text></Box>
                                  )}
                                </Box>
                                <Box flexDirection="row" columnGap={1}>
                                  <Text dimColor>{act?.phase ?? row.phase}</Text>
                                  {act?.attempt != null && act.attempt > 1 && <Text dimColor tabular>{`attempt ${act.attempt}`}</Text>}
                                  {inlineProgress}
                                </Box>
                                {line2 !== '' && <Text dimColor={title === ''} wrap="truncate-end">{clip(line2, Math.max(10, innerW - 12))}</Text>}
                              </Box>
                            </Button>
                            {canKill && (
                              <Button
                                key={`kill-${row.id}`}
                                plain
                                dimColor
                                label="× Stop"
                                onPress={() => void terminateRow($, options, row, `stopped (${view.signal})`)}
                              />
                            )}
                            {isOpen && renderDetailDrawer(row, true, view)}
                          </Box>
                        </Box>
                      )
                    })}
            {unknownIds.length > 0 && (
              <Text key="unknown" dimColor wrap="truncate-end">
                {`? ${unknownIds.length} unknown ${unknownIds.length === 1 ? 'agent' : 'agents'}`}
              </Text>
            )}
          </Box>
        ) : null}
        {!useSwarmGrid && finishedModel.rows.length > 0 ? (
          <Box key="history" flexDirection="column" width={innerW}>
            <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
              {sectionTitle('hist-h', `Recent (${finishedModel.rows.length})`)}
              {activeAndGoneRows.length === 0 && (
                <Button
                  key="view-toggle"
                  plain
                  dimColor
                  hotkey="g"
                  label="Grid"
                  onPress={toggleView}
                />
              )}
            </Box>
            {visibleHistory.map(renderFinishedRow)}
            {finishedModel.rows.length > HISTORY_PREVIEW && (
              <Button
                key="hist-toggle"
                plain
                dimColor
                label={showAllHistory ? '▾ Show less' : `▸ Show all (${finishedModel.rows.length})`}
                onPress={() => update($, showAllHistoryAtom, cur => !cur)}
              />
            )}
          </Box>
        ) : null}
        {reapedModel.rows.length > 0 ? (
          <Box key="reaped" flexDirection="column" width={innerW}>
            {showInlineReaped && sectionTitle('reaped-h', `Stopped (${reapedModel.rows.length})`)}
            {showInlineReaped && reapedModel.rows.map(renderFinishedRow)}
            {!showInlineReaped && (
              <Button
                key="reaped-toggle"
                plain
                dimColor
                label={showReaped ? `▾ Hide reaped (${reapedModel.rows.length})` : `▸ ${reapedModel.rows.length} stopped (reaped)`}
                onPress={() => update($, showReapedAtom, cur => !cur)}
              />
            )}
            {!showInlineReaped && showReaped && reapedModel.rows.map(renderFinishedRow)}
          </Box>
        ) : null}
        {activeAndGoneRows.length === 0 && rows.length > 0 && unknownIds.length > 0 ? (
          <Text key="unknown" dimColor wrap="truncate-end">
            {`? ${unknownIds.length} unknown ${unknownIds.length === 1 ? 'agent' : 'agents'}`}
          </Text>
        ) : null}
        {showProposals ? (
          <Box key="proposals" flexDirection="column" width={innerW} rowGap={1}>
            {sectionTitle('prop-h', 'Proposals')}
            {proposals.shown.map(p => {
              const isDiffOpen = openProposal === p.id
              const safePropDiff = isDiffOpen ? sanitizeCode(p.diff) : ''
              const diffFiles = isDiffOpen && arcSkin.mode !== 'off' ? parseUnifiedDiffFiles(safePropDiff) : []
              return (
                <Box key={`prop-${p.id}`} flexDirection="column">
                  <Box flexDirection="row" columnGap={1}>
                    <Text weight="semibold">{p.kind}</Text>
                    <Text wrap="truncate-end">{p.name}</Text>
                    <Text dimColor tabular>{`${p.count}x/${p.sessions}s`}</Text>
                  </Box>
                  <Box flexDirection="row" columnGap={2}>
                    <Button key={`ok-${p.id}`} label="Approve" variant="primary" onPress={() => void proposalAction($, 'approve', p.id)} />
                    <Button key={`no-${p.id}`} label="Reject" variant="secondary" onPress={() => void proposalAction($, 'reject', p.id)} />
                    <Button
                      key={`df-${p.id}`}
                      plain
                      dimColor
                      label={isDiffOpen ? 'Hide diff' : 'View diff'}
                      onPress={() => void toggleDiff($, p.id)}
                    />
                  </Box>
                  {isDiffOpen && (
                    diffFiles.length > 0 ? (
                      ArcDiffCard({
                        ui: tabKit,
                        files: diffFiles,
                        activeIndex: proposalDiffTabs[p.id] ?? 0,
                        onSelectFile: idx => update($, proposalDiffTabAtom, cur => ({ ...cur, [p.id]: idx })),
                        title: `${p.kind}: ${p.name}`,
                        subtitle: `${p.count}x across ${p.sessions} sessions`,
                        footerNote: 'Nothing is written until you approve.',
                        palette: arcSkin.palette,
                        width: innerW,
                        keyPrefix: `prop-diff-${p.id}`,
                        onApprove: () => void proposalAction($, 'approve', p.id),
                        onReject: () => void proposalAction($, 'reject', p.id),
                      })
                    ) : (
                      <Box key={`prop-diff-${p.id}`} flexDirection="column" borderStyle="round" borderDimColor paddingX={1}>
                        {table.Code !== undefined ? (
                          <table.Code source={safePropDiff} format="diff" wrap="truncate-end" />
                        ) : (
                          safePropDiff.split('\n').slice(0, 14).map((line, i) => (
                            <Text key={`d${p.id}-${i}`} dimColor wrap="truncate-end">{line}</Text>
                          ))
                        )}
                      </Box>
                    )
                  )}
                </Box>
              )
            })}
            {proposals.hidden > 0 && empty('prop-more', `+${proposals.hidden} more`)}
          </Box>
        ) : null}
      </Box>,
    )
  })
}
