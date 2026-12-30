import type { PluginOptions } from 'claude-code'

import type { ScopeState } from '../types'
import { parseJson, runJson, safeTask } from './cli'
import type { CliResult, RunPort } from './cli'
import { fit, isRecord } from './plan'

export type ScopeMode = 'off' | 'report' | 'enforce'

export type SkillReason = 'project' | 'built-in' | 'always' | 'skill-select' | 'route-turn' | 'invoked'

export type AgentReason = 'project' | 'built-in' | 'harness' | 'always'

export type Receipt = {
  skills: Map<string, SkillReason>
  hiddenSkills: Set<string>
  agents: Map<string, AgentReason>
  hiddenAgents: Set<string>
  notes: string[]
}

export type SkillSelect = {
  skills: string[]
  clis: string[]
  total: number | null
}

export type Filtered = { text: string; removed: string[] }

export const EMPTY_SCOPE: ScopeState = {
  status: 'pending',
  selected: [],
  clis: [],
  turn: [],
  invoked: [],
  query: '',
  total: null,
  note: null,
}

export const DEFAULT_SKILLS: readonly string[] = [
  'writing-clearly-and-concisely',
  'harness-router',
  'herdr-jev',
  'ai-harness-context',
  'plugin-authoring',
  'promote',
  'code-review',
  'simplify',
]

export const DEFAULT_AGENTS: readonly string[] = [
  'business-operator',
  'commercial-operator',
  'harness-operator',
  'knowledge-maintainer',
  'legacy-archaeologist',
  'media-producer',
  'platform-reliability',
  'product-discovery',
  'quality-reviewer',
  'recording-analyst',
  'research-analyst',
  'security-operator',
  'software-architect',
  'software-engineer',
  'web-experience',
]

export const BUILTIN_AGENTS: readonly string[] = [
  'general-purpose',
  'Explore',
  'Plan',
  'claude-code-guide',
  'statusline-setup',
  'PlanChecker',
]

const SKILL_HEADER = 'The following skills are available for use with the Skill tool:'
const SELECT_TIMEOUT_MS = 8000
const ROUTE_TIMEOUT_MS = 2000
export const TURN_ROUTE_TIMEOUT_MS = 1200
export const TURN_ROUTE_LATE_ENV = 'HERDR_JEV_ROUTE_LATE'
export const TURN_ROUTE_LATE_KILL_MS = 5000
const ROUTE_TEXT_LIMIT = 2000

export function newReceipt(): Receipt {
  return { skills: new Map(), hiddenSkills: new Set(), agents: new Map(), hiddenAgents: new Set(), notes: [] }
}

export function scopeMode(options: PluginOptions): ScopeMode {
  const value = options.scopeMode
  return value === 'off' || value === 'report' ? value : 'enforce'
}

export function listOption(value: unknown, fallback: readonly string[]): string[] {
  if (typeof value !== 'string') return [...fallback]
  const names = value.split(/[,\n]/).map(one => one.trim()).filter(one => one.length > 0)
  return names.length === 0 && value.trim().length === 0 ? [...fallback] : names
}

export function runbookOption(options: PluginOptions): string | null {
  const value = options.runbook
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function nameMatches(name: string, allowed: readonly string[]): boolean {
  return allowed.some(one => name === one || name.endsWith(`:${one}`))
}

export type SkillContext = {
  own: ReadonlyMap<string, SkillReason>
  always: readonly string[]
  state: ScopeState
}

export function skillReason(name: string, ctx: SkillContext): SkillReason | null {
  const own = ctx.own.get(name)
  if (own !== undefined) return own
  if (ctx.state.invoked.includes(name)) return 'invoked'
  if (nameMatches(name, ctx.always)) return 'always'
  if (ctx.state.selected.includes(name) || ctx.state.clis.includes(name)) return 'skill-select'
  if (ctx.state.turn.includes(name)) return 'route-turn'
  return null
}

export function agentReason(agent: string, source: string, always: readonly string[]): AgentReason | null {
  if (source === 'projectSettings') return 'project'
  if (source === 'built-in' || BUILTIN_AGENTS.includes(agent)) return 'built-in'
  if (agent.startsWith('herdr-jev:')) return 'harness'
  if (nameMatches(agent, always)) return 'always'
  return null
}

function names(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(isRecord)
    .map(one => one.name)
    .filter((one): one is string => typeof one === 'string' && one.length > 0)
}

export function parseSkillSelect(raw: unknown): SkillSelect | null {
  if (!isRecord(raw) || !Array.isArray(raw.selected)) return null
  return {
    skills: names(raw.selected),
    clis: names(raw.cliSelected),
    total: typeof raw.totalEligible === 'number' ? raw.totalEligible : null,
  }
}

export type TurnDelegationTarget = {
  client: string
  model: string
  cliModel?: string
  effort?: string
}

export type TurnDelegationRoute = {
  mode: 'direct' | 'delegate'
  workShape?: string
  tier?: string
  role?: string
  target?: TurnDelegationTarget
  reviewer?: TurnDelegationTarget
  pinned?: boolean
  fallbackReason?: string
}

export type TurnRouteResult = {
  skill: string | null
  delegation: TurnDelegationRoute | null
}

function parseTarget(raw: unknown): TurnDelegationTarget | undefined {
  if (!isRecord(raw)) return undefined
  const client = typeof raw.client === 'string' && raw.client.trim() !== '' ? raw.client.trim() : null
  const model = typeof raw.model === 'string' && raw.model.trim() !== '' ? raw.model.trim() : null
  if (client === null || model === null) return undefined
  const cliModel = typeof raw.cliModel === 'string' && raw.cliModel.trim() !== '' ? raw.cliModel.trim() : undefined
  const effort = typeof raw.effort === 'string' && raw.effort.trim() !== '' ? raw.effort.trim() : undefined
  return {
    client,
    model,
    ...(cliModel === undefined ? {} : { cliModel }),
    ...(effort === undefined ? {} : { effort }),
  }
}

export function parseTurnRoute(raw: unknown): TurnRouteResult {
  if (!isRecord(raw) || !isRecord(raw.decision)) return { skill: null, delegation: null }
  const d = raw.decision
  const skill = typeof d.skill === 'string' && d.skill.length > 0 ? d.skill : null
  let delegation: TurnDelegationRoute | null = null
  if (isRecord(d.delegation) && (d.delegation.mode === 'direct' || d.delegation.mode === 'delegate')) {
    const del = d.delegation
    const mode: 'direct' | 'delegate' = del.mode === 'delegate' ? 'delegate' : 'direct'
    const target = parseTarget(del.target)
    const reviewer = parseTarget(del.reviewer)
    delegation = {
      mode,
      ...(typeof del.workShape === 'string' && del.workShape.trim() !== '' ? { workShape: del.workShape.trim() } : {}),
      ...(typeof del.tier === 'string' && del.tier.trim() !== '' ? { tier: del.tier.trim() } : {}),
      ...(typeof del.role === 'string' && del.role.trim() !== '' ? { role: del.role.trim() } : {}),
      ...(target === undefined ? {} : { target }),
      ...(reviewer === undefined ? {} : { reviewer }),
      ...(del.pinned === true ? { pinned: true } : {}),
      ...(typeof del.fallbackReason === 'string' && del.fallbackReason.trim() !== '' ? { fallbackReason: del.fallbackReason.trim() } : {}),
    }
  }
  return { skill, delegation }
}

export function formatDelegationRouteBlock(route: TurnDelegationRoute | null | undefined): string | null {
  if (route == null || route.mode !== 'delegate') return null
  const kind = route.role ?? route.workShape ?? 'task'
  const tierPart = route.tier ? `, tier ${route.tier}` : ''
  const target = route.target
  const targetText = target
    ? `${target.client}/${target.cliModel ?? target.model}${target.effort ? ` (${target.effort})` : ''}`
    : 'default tier worker'
  const tags: string[] = []
  if (route.pinned === true) tags.push('pinned')
  if (route.fallbackReason) tags.push(`fallback: ${route.fallbackReason}`)
  const tagText = tags.length > 0 ? ` [${tags.join(' · ')}]` : ''
  const lines = [
    '<delegation_route>',
    `Jev route: delegate (${kind}${tierPart}) -> ${targetText}${tagText}.`,
  ]
  if (route.reviewer !== undefined) {
    const rev = route.reviewer
    lines.push(`Reviewer: ${rev.client}/${rev.cliModel ?? rev.model}${rev.effort ? ` (${rev.effort})` : ''}.`)
  }
  const toolHint =
    target !== undefined && target.client !== 'claude'
      ? `Use harness_delegate so this runs on ${target.client}/${target.cliModel ?? target.model}; do not ask the user to repeat delegation rules.`
      : 'Delegate via harness_delegate (for batch or cross-harness work) or Agent (for native Claude tiers) without asking the user to repeat delegation rules.'
  lines.push(toolHint, '</delegation_route>')
  return lines.join('\n')
}

export function parseRoute(raw: unknown): string | null {
  return parseTurnRoute(raw).skill
}

export function invokedSkill(text: string): string | null {
  const match = /^\s*\/([A-Za-z0-9][A-Za-z0-9:_.-]*)(?:\s|$)/.exec(text)
  return match?.[1] ?? null
}

export async function runSkillSelect(
  run: RunPort,
  cwd: string,
  query: string,
  runbook: string | null,
): Promise<CliResult<SkillSelect>> {
  const argv = ['skill-select', '--no-shadow-relevance', '--client', 'claude', '--query', safeTask(query), ...(runbook === null ? [] : ['--runbook', runbook])]
  let ran = await runJson(run, { bin: 'ai-harness', cwd }, argv, SELECT_TIMEOUT_MS)
  if (!ran.ok && ran.reason.endsWith('unknown_option:--no-shadow-relevance')) {
    ran = await runJson(run, { bin: 'ai-harness', cwd }, [argv[0]!, ...argv.slice(2)], SELECT_TIMEOUT_MS)
  }
  if (!ran.ok) return ran
  const parsed = parseSkillSelect(ran.value)
  return parsed === null ? { ok: false, reason: 'ai-harness skill-select output has no selected list' } : { ok: true, value: parsed }
}

export async function runTurnRoute(
  run: RunPort,
  bin: string,
  cwd: string,
  text: string,
  timeoutMs: number = TURN_ROUTE_TIMEOUT_MS,
): Promise<TurnRouteResult | null> {
  const ran = await runJson(run, { bin, cwd }, ['route-turn', '--client', 'claude', safeTask(fit(text, ROUTE_TEXT_LIMIT)), '--json'], timeoutMs)
  return ran.ok ? parseTurnRoute(ran.value) : null
}

export type SpawnChunk = { stream: 'stdout' | 'stderr'; text: string }

export type SpawnPort = (request: {
  argv: readonly string[]
  cwd?: string
  env?: Record<string, string>
}) => AsyncGenerator<SpawnChunk, unknown>

export type AfterPort = (ms: number, fn: () => void) => { cancel(): void }

export function runTurnRouteLate(
  run: RunPort,
  spawn: SpawnPort,
  after: AfterPort,
  bin: string,
  cwd: string,
  text: string,
  timeoutMs: number = TURN_ROUTE_TIMEOUT_MS,
): Promise<TurnRouteResult | null> {
  const argv = [bin, 'route-turn', '--client', 'claude', safeTask(fit(text, ROUTE_TEXT_LIMIT)), '--json']
  return new Promise(resolve => {
    let settled = false
    const settle = (value: TurnRouteResult | null) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const fallback = () => runTurnRoute(run, bin, cwd, text, timeoutMs).then(settle, () => settle(null))
    let stream: AsyncGenerator<SpawnChunk, unknown>
    try {
      stream = spawn({ argv, cwd, env: { [TURN_ROUTE_LATE_ENV]: '1' } })
    } catch {
      void fallback()
      return
    }
    const kill = after(TURN_ROUTE_LATE_KILL_MS, () => {
      void stream.return(undefined).catch(() => {})
    })
    void (async () => {
      let seen = ''
      let sawOutput = false
      try {
        for await (const chunk of stream) {
          if (chunk.stream !== 'stdout') continue
          sawOutput = true
          seen += chunk.text
          if (settled) continue
          const parsed = parseJson(seen)
          if (parsed.ok) settle(parseTurnRoute(parsed.value))
        }
      } catch {
        if (!sawOutput) {
          await fallback()
          return
        }
      } finally {
        kill.cancel()
      }
      settle(null)
    })()
  })
}

export async function runRoute(run: RunPort, bin: string, cwd: string, text: string): Promise<string | null> {
  const ran = await runTurnRoute(run, bin, cwd, text, ROUTE_TIMEOUT_MS)
  return ran?.skill ?? null
}

export function withNames(state: ScopeState, field: 'turn' | 'invoked', add: readonly string[]): ScopeState {
  const merged = [...new Set([...state[field], ...add])]
  return { ...state, [field]: merged }
}

function itemName(item: string): string {
  const firstLine = item.slice(2).split('\n', 1)[0] ?? ''
  const cut = firstLine.indexOf(': ')
  return cut === -1 ? firstLine : firstLine.slice(0, cut)
}

// Ported from shimo4228/harness-scope (MIT), plugin/hooks/listing.ts: null means the format is not the one this build writes.
export function filterSkillListing(text: string, keep: (name: string) => boolean): Filtered | null {
  if (!text.startsWith(SKILL_HEADER)) return null
  const parts = text.split(/\n(?=- )/)
  const head = parts[0] ?? ''
  const items: string[] = []
  for (const part of parts.slice(1)) {
    const last = items.length - 1
    if (/\s/.test(itemName(part)) && last >= 0) items[last] = `${items[last]}\n${part}`
    else items.push(part)
  }
  if (items.length === 0) return null
  const removed: string[] = []
  const kept = items.filter(item => {
    const name = itemName(item)
    if (keep(name)) return true
    removed.push(name)
    return false
  })
  return { text: [head, ...kept].join('\n'), removed }
}

export function scopeHeading(mode: ScopeMode, receipt: Receipt): string {
  const skills = receipt.skills.size + receipt.hiddenSkills.size
  const agents = receipt.agents.size + receipt.hiddenAgents.size
  return [
    'Scope',
    mode,
    skills === 0 ? 'skills not listed yet' : `${receipt.skills.size} of ${skills} skills`,
    agents === 0 ? 'agents not offered yet' : `${receipt.agents.size} of ${agents} agents`,
  ].join(' · ')
}

export function keptRows(receipt: Receipt): { kind: 'skill' | 'agent'; name: string; reason: string }[] {
  return [
    ...[...receipt.skills].map(([name, reason]) => ({ kind: 'skill' as const, name, reason })),
    ...[...receipt.agents].map(([name, reason]) => ({ kind: 'agent' as const, name, reason })),
  ]
}

function grouped(entries: ReadonlyMap<string, string>): string[] {
  const by = new Map<string, string[]>()
  for (const [name, reason] of entries) by.set(reason, [...(by.get(reason) ?? []), name])
  return [...by].map(([reason, list]) => `  ${reason}: ${list.join(', ')}`)
}

export function receiptText(mode: ScopeMode, state: ScopeState, receipt: Receipt): string {
  if (mode === 'off') return 'scope is off, nothing is hidden.'
  const verb = mode === 'report' ? 'would hide' : 'hidden'
  const lines = [
    `${scopeHeading(mode, receipt)} (skill-select ${state.status}${state.query.length > 0 ? `, query "${fit(state.query, 60)}"` : ''})`,
    `skills kept ${receipt.skills.size}, ${verb} ${receipt.hiddenSkills.size}`,
    ...grouped(receipt.skills),
    `agents kept ${receipt.agents.size}, ${verb} ${receipt.hiddenAgents.size}`,
    ...grouped(receipt.agents),
  ]
  if (receipt.hiddenSkills.size > 0) lines.push(`${verb} skills: ${[...receipt.hiddenSkills].join(', ')}`)
  if (receipt.hiddenAgents.size > 0) lines.push(`${verb} agents: ${[...receipt.hiddenAgents].join(', ')}`)
  if (state.note !== null) lines.push(state.note)
  lines.push(...receipt.notes)
  lines.push('CLIs, rules and explicitly invoked skills are never hidden; a hidden skill still runs when called.')
  return lines.join('\n')
}

export const SCOPE_CACHE_TTL_MS = 7 * 86_400_000
export const AUTO_SWEEP_MAX_AGE_MS = 7 * 86_400_000
export const AUTO_SWEEP_TERMINAL_AGE_MS = 86_400_000

const PROJECT_ORG_RE = /\/projects\/([a-z0-9][a-z0-9_-]*)(?:\/|$)/i

export function detectDomain(cwd: string): string | null {
  const trimmed = cwd.trim()
  if (trimmed.length === 0) return null
  const normalizedPath = trimmed.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  if (normalizedPath.length === 0) return null
  const match = PROJECT_ORG_RE.exec(normalizedPath)
  if (match?.[1]) return `org:${match[1]}`
  return `path:${normalizedPath}`
}

export type CachedScopeSelection = {
  v: 1
  selected: string[]
  clis: string[]
  total: number | null
  query: string
  runbook: string | null
  domain: string | null
  manifestSig: string
  ledgerMtimeMs: number
  savedAt: number
}

export type ExpectedScopeContext = {
  query: string
  runbook: string | null
  domain: string | null
  manifestSig: string
  ledgerMtimeMs: number
}

function hash64(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code
    h2 = Math.imul(h2, 0x85ebca77)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function scopeCacheKey(query: string, runbook: string | null, domain: string | null): string {
  const sig = hash64(`${safeTask(query)}\0${runbook ?? ''}\0${domain ?? ''}`)
  return `harness:scope:v1:${domain ?? 'global'}:${sig}`
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(one => typeof one === 'string')
}

export function isUsableCachedScope(
  raw: unknown,
  expected: ExpectedScopeContext,
  nowMs: number,
): CachedScopeSelection | null {
  if (!isRecord(raw) || raw.v !== 1) return null
  if (!isStringArray(raw.selected) || !isStringArray(raw.clis)) return null
  if (raw.total !== null && typeof raw.total !== 'number') return null
  if (typeof raw.query !== 'string' || safeTask(raw.query) !== safeTask(expected.query)) return null
  if ((raw.runbook ?? null) !== expected.runbook) return null
  if ((raw.domain ?? null) !== expected.domain) return null
  if (raw.manifestSig !== expected.manifestSig) return null
  if (raw.ledgerMtimeMs !== expected.ledgerMtimeMs) return null
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt)) return null
  if (nowMs < raw.savedAt || nowMs - raw.savedAt > SCOPE_CACHE_TTL_MS) return null
  return {
    v: 1,
    selected: raw.selected,
    clis: raw.clis,
    total: raw.total,
    query: raw.query,
    runbook: typeof raw.runbook === 'string' ? raw.runbook : null,
    domain: typeof raw.domain === 'string' ? raw.domain : null,
    manifestSig: raw.manifestSig,
    ledgerMtimeMs: raw.ledgerMtimeMs,
    savedAt: raw.savedAt,
  }
}

const AUTO_TERMINAL_STATES = new Set(['direct', 'verified', 'failed'])

export function shouldSweepAutoEntry(raw: unknown, nowMs: number): boolean {
  if (!isRecord(raw)) return false
  if (typeof raw.queuedAt !== 'number' || !Number.isFinite(raw.queuedAt)) return false
  const ageMs = nowMs - raw.queuedAt
  if (ageMs > AUTO_SWEEP_MAX_AGE_MS) return true
  return typeof raw.state === 'string' && AUTO_TERMINAL_STATES.has(raw.state) && ageMs > AUTO_SWEEP_TERMINAL_AGE_MS
}

export type StoreSweepPort = {
  keys: () => Promise<string[]>
  get: (key: string) => Promise<unknown>
  delete: (key: string) => Promise<void>
}

export async function sweepAutoStore(
  store: StoreSweepPort,
  nowMs: number,
  selfKey: string | null,
  opts: { maxScan?: number; maxDeletes?: number } = {},
): Promise<{ scanned: number; deleted: number }> {
  const maxScan = opts.maxScan ?? 50
  const maxDeletes = opts.maxDeletes ?? 15
  let scanned = 0
  let deleted = 0
  if (maxScan <= 0 || maxDeletes <= 0) return { scanned, deleted }
  let keys: string[]
  try {
    keys = await store.keys()
  } catch {
    return { scanned, deleted }
  }
  for (const key of keys) {
    if (scanned >= maxScan || deleted >= maxDeletes) break
    if (!key.startsWith('harness:auto:') || !key.endsWith(':current') || key === selfKey) continue
    scanned += 1
    let raw: unknown
    try {
      raw = await store.get(key)
    } catch {
      break
    }
    if (!shouldSweepAutoEntry(raw, nowMs)) continue
    try {
      await store.delete(key)
      deleted += 1
    } catch {
      break
    }
  }
  return { scanned, deleted }
}
