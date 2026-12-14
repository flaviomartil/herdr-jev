export type ExtEventType =
  | 'queued'
  | 'start'
  | 'out'
  | 'status'
  | 'tool'
  | 'receipt'
  | 'usage'
  | 'progress'
  | 'verification'
  | 'error'
  | 'detached'
  | 'timeout'
  | 'interrupted'
  | 'exit'
  | 'wait'
  | 'attempt'
  | 'failover'
  | 'failover-end'

export type ExtStatusValue = 'working' | 'blocked' | 'idle' | 'error' | 'retry' | string

export type ExtUsageSummary = {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  costUsd?: number
  totalTokens: number
}

export type ExtReceiptSummary = {
  kind: string
  ok: boolean
  tool: string
  summary?: string
  exitCode?: number
}

export type ExtVerificationSummary = {
  ok: boolean
  kind?: string
  summary?: string
  exitCode?: number
}

export type ExtEvent =
  | { t?: number; type: 'start'; cli?: string; sessionId?: string; model?: string; cwd?: string; paneId?: string; parent?: string; parentRunId?: string; pid?: number; attempt?: number; effort?: string }
  | { t?: number; type: 'status'; status?: ExtStatusValue; reason?: string; message?: string; model?: string; sessionId?: string; subSessionId?: string }
  | { t?: number; type: 'tool'; phase?: 'start' | 'done' | 'error' | string; tool?: string; summary?: string; exitCode?: number; durationMs?: number; callId?: string; model?: string; sessionId?: string; subSessionId?: string }
  | { t?: number; type: 'receipt'; kind?: 'test' | 'lint' | 'build' | string; ok?: boolean; tool?: string; summary?: string; exitCode?: number }
  | { t?: number; type: 'usage'; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; costUsd?: number; model?: string }
  | { t?: number; type: 'progress'; done?: number; total?: number; percent?: number; note?: string }
  | { t?: number; type: 'verification'; ok?: boolean; kind?: string; summary?: string; exitCode?: number }
  | { t?: number; type: 'error'; message?: string; reason?: string; code?: number }
  | { t?: number; type: 'out'; line?: string }
  | { t?: number; type: 'exit'; code?: number; reason?: string; outcome?: string; tail?: string; result?: string }
  | { t?: number; type: string; [key: string]: unknown }

export type ExtState = 'running' | 'done' | 'failed'
export type ExtSummary = {
  state: ExtState
  outcome: string
  exitCode: number | null
  tail: string
  result?: string
  cli?: string
  model?: string
  cwd?: string
  paneId?: string
  sessionId?: string
  parent?: string
  parentRunId?: string
  pid?: number
  status?: ExtStatusValue
  statusReason?: string
  statusMessage?: string
  toolCount?: number
  lastTool?: string
  lastToolSummary?: string
  lastReceipt?: ExtReceiptSummary
  lastVerification?: ExtVerificationSummary
  usage?: ExtUsageSummary
  lastError?: string
  startedAt?: number
  lastEventAt?: number
  endedAt?: number
}

const finiteNonNeg = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

const nonEmptyStr = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const normalizeEventCli = (value: unknown): string | undefined => {
  const raw = nonEmptyStr(value)?.toLowerCase()
  if (raw === undefined) return undefined
  if (raw === 'antigravity') return 'agy'
  return raw
}

const resolveCheckOk = (ev: Record<string, unknown>, exitCode: number | undefined): boolean => {
  if (typeof ev.ok === 'boolean') return ev.ok
  const statusStr = nonEmptyStr(ev.status)?.toLowerCase()
  return statusStr === 'pass' || statusStr === 'ok' || exitCode === 0
}

export function summarizeEvents(text: string): ExtSummary {
  let exit: Record<string, unknown> | undefined
  let interrupted = false
  const out: string[] = []
  let cli: string | undefined
  let model: string | undefined
  let cwd: string | undefined
  let paneId: string | undefined
  let sessionId: string | undefined
  let parent: string | undefined
  let parentRunId: string | undefined
  let pid: number | undefined
  let status: ExtStatusValue | undefined
  let statusReason: string | undefined
  let statusMessage: string | undefined
  let blockedOwner: string | null | undefined
  let toolCount = 0
  let lastTool: string | undefined
  let lastToolSummary: string | undefined
  let lastReceipt: ExtReceiptSummary | undefined
  let lastVerification: ExtVerificationSummary | undefined
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let cacheReadTokens: number | undefined
  let costUsd: number | undefined
  let hasUsage = false
  let lastError: string | undefined
  let startedAt: number | undefined
  let lastEventAt: number | undefined
  let endedAt: number | undefined
  const openCallIds = new Set<string>()
  const openTools = new Set<string>()

  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let ev: Record<string, unknown>
    try {
      ev = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (typeof ev !== 'object' || ev === null || typeof ev.type !== 'string') continue
    const t = typeof ev.t === 'number' && Number.isFinite(ev.t) && ev.t > 0 ? Math.round(ev.t) : undefined
    if (t !== undefined) {
      if (startedAt === undefined || t < startedAt) startedAt = t
      if (lastEventAt === undefined || t > lastEventAt) lastEventAt = t
    }
    if (ev.type === 'start') {
      cli = normalizeEventCli(ev.cli) ?? cli
      model = nonEmptyStr(ev.model) ?? model
      cwd = nonEmptyStr(ev.cwd) ?? cwd
      paneId = nonEmptyStr(ev.paneId) ?? paneId
      sessionId = nonEmptyStr(ev.sessionId) ?? sessionId
      parent = nonEmptyStr(ev.parent) ?? parent
      parentRunId = nonEmptyStr(ev.parentRunId) ?? parentRunId
      if (typeof ev.pid === 'number' && Number.isInteger(ev.pid) && ev.pid > 0) pid = ev.pid
      if (status === undefined) status = 'working'
    } else if (ev.type === 'status') {
      const nextStatus = (nonEmptyStr(ev.status) ?? nonEmptyStr(ev.state))?.toLowerCase()
      const subSessionId = nonEmptyStr(ev.subSessionId)
      model = nonEmptyStr(ev.model) ?? model
      sessionId = nonEmptyStr(ev.sessionId) ?? sessionId
      const blockedProtected =
        subSessionId !== undefined &&
        status === 'blocked' &&
        (blockedOwner === undefined || blockedOwner === null || blockedOwner !== subSessionId)
      if (!blockedProtected) {
        if (nextStatus !== undefined) {
          status = nextStatus
          blockedOwner = nextStatus === 'blocked' ? (subSessionId ?? null) : undefined
        }
        statusReason = nonEmptyStr(ev.reason)
        statusMessage = nonEmptyStr(ev.message)
        if (nextStatus === 'error' && statusMessage !== undefined) lastError = statusMessage
      }
    } else if (ev.type === 'tool') {
      const toolName = nonEmptyStr(ev.tool)
      const phase = (nonEmptyStr(ev.phase) ?? nonEmptyStr(ev.status))?.toLowerCase() ?? 'start'
      const summary = nonEmptyStr(ev.summary) ?? nonEmptyStr(ev.command)
      const callId = nonEmptyStr(ev.callId)
      const subSessionId = nonEmptyStr(ev.subSessionId)
      model = nonEmptyStr(ev.model) ?? model
      sessionId = nonEmptyStr(ev.sessionId) ?? sessionId
      if (toolName !== undefined) lastTool = toolName
      if (summary !== undefined) lastToolSummary = summary
      if (phase === 'start') {
        toolCount += 1
        if (callId !== undefined) openCallIds.add(callId)
        else if (toolName !== undefined) openTools.add(toolName)
      } else if (phase === 'done' || phase === 'error') {
        if (callId !== undefined && openCallIds.has(callId)) openCallIds.delete(callId)
        else if (toolName !== undefined && openTools.has(toolName)) openTools.delete(toolName)
        else toolCount += 1
        if (phase === 'error' && summary !== undefined) lastError = summary
      }
      const blockedProtected =
        subSessionId !== undefined &&
        status === 'blocked' &&
        (blockedOwner === undefined || blockedOwner === null || blockedOwner !== subSessionId)
      if (!blockedProtected) {
        status = 'working'
        blockedOwner = undefined
      }
    } else if (ev.type === 'receipt') {
      const kind = nonEmptyStr(ev.kind)?.toLowerCase() ?? 'check'
      const tool = nonEmptyStr(ev.tool) ?? kind
      const summary = nonEmptyStr(ev.summary) ?? nonEmptyStr(ev.command)
      const exitCode = typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode) ? Math.round(ev.exitCode) : undefined
      lastReceipt = {
        kind,
        ok: resolveCheckOk(ev, exitCode),
        tool,
        ...(summary === undefined ? {} : { summary }),
        ...(exitCode === undefined ? {} : { exitCode }),
      }
    } else if (ev.type === 'verification') {
      const kind = nonEmptyStr(ev.kind)
      const summary = nonEmptyStr(ev.summary) ?? nonEmptyStr(ev.command)
      const exitCode = typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode) ? Math.round(ev.exitCode) : undefined
      lastVerification = {
        ok: resolveCheckOk(ev, exitCode),
        ...(kind === undefined ? {} : { kind }),
        ...(summary === undefined ? {} : { summary }),
        ...(exitCode === undefined ? {} : { exitCode }),
      }
    } else if (ev.type === 'usage') {
      model = nonEmptyStr(ev.model) ?? model
      const inTok = finiteNonNeg(ev.inputTokens)
      const outTok = finiteNonNeg(ev.outputTokens)
      const cacheTok = finiteNonNeg(ev.cacheReadTokens)
      const cost = finiteNonNeg(ev.costUsd)
      if (inTok !== undefined) {
        inputTokens = (inputTokens ?? 0) + Math.round(inTok)
        hasUsage = true
      }
      if (outTok !== undefined) {
        outputTokens = (outputTokens ?? 0) + Math.round(outTok)
        hasUsage = true
      }
      if (cacheTok !== undefined) {
        cacheReadTokens = (cacheReadTokens ?? 0) + Math.round(cacheTok)
        hasUsage = true
      }
      if (cost !== undefined) {
        costUsd = (costUsd ?? 0) + cost
        hasUsage = true
      }
    } else if (ev.type === 'error') {
      status = 'error'
      blockedOwner = undefined
      lastError = nonEmptyStr(ev.message) ?? nonEmptyStr(ev.reason) ?? lastError ?? 'error'
      statusMessage = lastError
    } else if (ev.type === 'exit') {
      exit = ev
      blockedOwner = undefined
      if (t !== undefined) endedAt = t
    } else if (ev.type === 'interrupted') {
      interrupted = true
      blockedOwner = undefined
      if (t !== undefined) endedAt = t
    } else if (ev.type === 'out' && typeof ev.line === 'string') {
      out.push(ev.line)
    }
  }
  const usage: ExtUsageSummary | undefined = hasUsage
    ? {
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        ...(costUsd === undefined ? {} : { costUsd }),
        totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0),
      }
    : undefined
  const extra: Partial<ExtSummary> = {
    ...(cli === undefined ? {} : { cli }),
    ...(model === undefined ? {} : { model }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(paneId === undefined ? {} : { paneId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(parent === undefined ? {} : { parent }),
    ...(parentRunId === undefined ? {} : { parentRunId }),
    ...(pid === undefined ? {} : { pid }),
    ...(status === undefined ? {} : { status }),
    ...(statusReason === undefined ? {} : { statusReason }),
    ...(statusMessage === undefined ? {} : { statusMessage }),
    ...(toolCount > 0 ? { toolCount } : {}),
    ...(lastTool === undefined ? {} : { lastTool }),
    ...(lastToolSummary === undefined ? {} : { lastToolSummary }),
    ...(lastReceipt === undefined ? {} : { lastReceipt }),
    ...(lastVerification === undefined ? {} : { lastVerification }),
    ...(usage === undefined ? {} : { usage }),
    ...(lastError === undefined ? {} : { lastError }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(lastEventAt === undefined ? {} : { lastEventAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
  }
  const tail = typeof exit?.tail === 'string' ? exit.tail : out.slice(-30).join('\n')
  const result = typeof exit?.result === 'string' && exit.result !== '' ? exit.result : undefined
  const code = typeof exit?.code === 'number' ? exit.code : null
  if (interrupted) return { state: 'failed', outcome: 'interrupted', exitCode: code, tail, ...extra }
  if (exit === undefined) return { state: 'running', outcome: 'running', exitCode: null, tail, ...extra }
  const outcome = typeof exit.outcome === 'string' ? exit.outcome : code === 0 ? 'done' : 'failed'
  return { state: outcome === 'done' ? 'done' : 'failed', outcome, exitCode: code, tail, ...(result === undefined ? {} : { result }), ...extra }
}

export type PaneCommand = { verb: string; argv: string[] }

const VERBS = new Set(['tab', 'focus', 'close', 'restart', 'send', 'layout'])

export function parsePaneCommand(args: string): PaneCommand | null {
  const trimmed = args.trim()
  const verb = trimmed.split(/\s+/, 1)[0] ?? ''
  if (!VERBS.has(verb)) return null
  const rest = trimmed.slice(verb.length).trim()
  if (verb === 'send') {
    const m = /^(\S+)\s+([\s\S]+)$/.exec(rest)
    return m === null ? { verb, argv: [] } : { verb, argv: [m[1] as string, m[2] as string] }
  }
  if (verb === 'tab') return { verb, argv: rest === '' ? [] : [rest] }
  const parts = rest === '' ? [] : rest.split(/\s+/)
  return { verb, argv: parts }
}
