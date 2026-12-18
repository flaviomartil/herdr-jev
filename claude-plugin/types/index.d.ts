export type HarnessRole = 'advisor' | 'implementer' | 'reviewer' | 'reader'

export type HarnessModelRole = 'advisor' | 'implementer' | 'reviewer' | 'researcher' | 'reader'

export type HarnessTaskState =
  | 'proposed'
  | 'advisor'
  | 'running'
  | 'review'
  | 'approved'
  | 'verified'
  | 'failed'
  | 'needs_you'
  | 'done'

export type HarnessVerdict = 'APPROVE' | 'CHANGES_REQUIRED'

export type HarnessRoleModel = {
  model: string
  cliModel: string
  effort: string
  readonly: boolean
  fallbackActive: boolean
}

export type HarnessRoleTable = Partial<Record<HarnessModelRole, HarnessRoleModel>>

export type HarnessConsultState = 'running' | 'done' | 'failed'

export type HarnessConsult = {
  model: string
  cliModel: string
  effort: string | null
  state: HarnessConsultState
  agentId?: string
  report?: string
  note?: string
}

export type HarnessTask = {
  id: string
  title: string
  role: HarnessRole
  writes: boolean
  model: string | null
  effort: string | null
  reason: string
  deps: string[]
  paths: string[]
  checks: string[]
  state: HarnessTaskState
  review: boolean
  reviewModel: string | null
  reviewStarting?: boolean
  agentId?: string
  reviewAgentId?: string
  verdict?: HarnessVerdict
  startedAt?: number
  endedAt?: number
  lastTool?: string
  toolCount: number
  note?: string
  report?: string
  reviewReport?: string
  reviewedHash?: string
  rejections?: number
  escalated?: boolean
  consult?: HarnessConsult
}

export type HarnessPlan = {
  objective: string
  advisorModel: string
  roles: HarnessRoleTable
  tasks: HarnessTask[]
  at?: number
}

export type HarnessWorkerRow = {
  taskId: string
  agentId: string
  role: HarnessRole
  writes: boolean
  model: string | null
  lastTool: string | null
  toolCount: number
  startedAt: number
}

export type HarnessHumanAsk = {
  id: string
  taskId: string
  question: string
  at: number
}

export type HarnessReview = {
  ok: boolean
  status: string | null
  detail: string | null
  reason: string | null
  isTimedOut?: boolean
  at: number
}

export type HarnessReviewIdentity = {
  client: string
  session: string
  at: number
  status: string | null
}

export type ScopeState = {
  status: 'pending' | 'ready' | 'partial'
  selected: string[]
  clis: string[]
  turn: string[]
  invoked: string[]
  query: string
  total: number | null
  note: string | null
}

export type ClaimKind = 'test' | 'lint' | 'build' | 'ci' | 'verified'

export type ClaimCheck = 'test' | 'lint' | 'build' | 'ci' | 'push'

export type ClaimEntry =
  | { seq: number; type: 'edit'; path: string; agentId?: string }
  | { seq: number; type: 'run'; checks: ClaimCheck[]; command: string; isOk: boolean; isInterrupted: boolean; agentId?: string }

export type ClaimWarning = {
  kind: ClaimKind
  quote: string
  reason: string
}

export type HarnessUsageLimit = {
  kind: 'five_hour' | 'seven_day'
  percentUsed: number
}

export type HarnessUsage = {
  tokens: number | null
  window: number | null
  percent: number | null
  limits: HarnessUsageLimit[]
}

export type HarnessExternalStatus = 'running' | 'done' | 'failed'

export type HarnessExternalRow = {
  agentId: string
  client: string
  model: string | null
  status: HarnessExternalStatus
  startedAt: number
  endedAt?: number
  lastLine: string
  patch?: string
  stat?: string
  note?: string
}

export type HarnessCost = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  steps: number
}

export type Automatic = {
  turn: string
  cwd: string
  task: string
  model: string
  id?: string
  state: 'planning' | 'direct' | 'working' | 'returned' | 'verifying' | 'verified' | 'unknown' | 'failed' | 'consulting' | 'consult_ready'
  reason: string
  stages: { role: string; client: string; model: string; state: string; agent?: string; pane?: string }[]
  consultAgent?: string
  consultReport?: string
  consultReviewed?: boolean
  earlyConsults?: { agentId: string; state: 'done' | 'failed'; report?: string }[]
  verificationAttempted?: boolean
  verificationRetried?: boolean
  verifyRequested?: boolean
  consultLaunchAttempted?: boolean
  queuedAt?: number
  report?: string
  pending?: { turn: string; task: string; cwd?: string; model?: string }[]
}

export type DelegationRow = {
  id: string
  worker: string
  model: string
  effort: string
  class: string
  state: 'queued' | 'running' | 'done' | 'failed' | 'skipped'
  task: string
  act?: string
}
export type ActivityStep = {
  id: string
  label: string
  kind: string
  startedAt: number
  endedAt?: number
  ok?: boolean
  detail?: string
  diff?: string
}
export type Activity = {
  id: string
  startedAt: number
  updatedAt: number
  endedAt: number | null
  steps: number
  toolCount: number
  tools: Record<string, number>
  line: string
  snippet: string
  log: string[]
  percent: number | null
  stepDone: number | null
  stepTotal: number | null
  tokens: number
  attempt: number | null
  phase: string | null
  end: 'done' | 'failed' | null
  model?: string | null
  effort?: string | null
  title?: string | null
  timeline?: ActivityStep[]
}
export type ArcSkinMode = 'off' | 'pane' | 'full'
export type ArcPaletteMode = 'dark' | 'light'
export type ArcThinkingState = { text: string; startedAt: number }
export type ArcDiffFileEntry = { path: string; added: number; removed: number; diff: string }
export type ArcPlacedDiffState = {
  id: string
  files: ArcDiffFileEntry[]
  expanded: boolean
  activeTab: number
  dismissed: boolean
}
export type ProposalRow = { id: string; kind: 'agent' | 'runbook' | 'skill' | 'rule'; name: string; count: number; sessions: number; evidence: string[]; diff: string }
export type OddFeatureRow = { name: string; path: string; done: number; total: number; percent: number }
export type OddView = { repo: string; current: string | null; features: OddFeatureRow[]; phase: 'explore' | 'implement' | 'verify' | null }
export type CrewState = {
  parents: Record<string, string>
  gone: Record<string, true>
  waiting: Record<string, true>
  listed: string[]
}
export type FlowProgressState = { title: string; phase: string; planned: number; accepted: number }
export type VerifierTaint = 'narrowed-verifier' | 'edited-tests' | 'edited-verifier-config'
export type EvidenceKind = 'test' | 'lint' | 'build' | 'ci'
export type EvidenceFilter = 'all' | 'fail' | EvidenceKind
export type EvidenceEntry = {
  id: string
  kind: EvidenceKind
  checks?: EvidenceKind[]
  command: string
  ok: boolean
  isInterrupted?: boolean
  exitCode?: number | null
  output?: string
  at: number
  agentId?: string
  durationMs?: number
  taints?: VerifierTaint[]
}
export type JevTab = 'agents' | 'evidence' | 'tasks' | 'doctor'
export type AgentViewMode = 'auto' | 'grid' | 'cards'
export type DoctorCheckSeverity = 'warn' | 'info'
export type DoctorCheck = {
  id: string
  label: string
  ok: boolean
  detail: string
  fix?: string
  severity?: DoctorCheckSeverity
}
declare module 'claude-code' {
  interface PluginState {
    'herdr-jev': {
      automatic: Automatic | null
      automaticPrompts: { text: string; eligible: boolean }[]
      permissionMode: string
      plan: HarnessPlan | null
      workers: Record<string, HarnessWorkerRow>
      needsYou: HarnessHumanAsk[]
      stale: boolean
      staleNote: string | null
      isHidden: boolean
      advisorModel: string
      review: HarnessReview | null
      isReviewRunning: boolean
      isExpanded: boolean
      folds: Record<string, boolean>
      scope: ScopeState
      claimLog: ClaimEntry[]
      claimWarnings: ClaimWarning[]
      reviewIds: Record<string, HarnessReviewIdentity>
      usage: HarnessUsage | null
      external: Record<string, HarnessExternalRow>
      costs: Record<string, HarnessCost>
      delegations: Shaped<DelegationRow[]>
      activity: Shaped<Record<string, Activity>>
      jevHint: string
      expandedAgents: Record<string, boolean>
      rosterIds: Shaped<Record<string, number>>
      wait: { text: string; until: number | null } | null
      odd: Shaped<OddView>
      proposals: Shaped<ProposalRow[]>
      proposalExpanded: string
      crew: CrewState
      crewPage: number
      flowProgress: FlowProgressState | null
      turnCard: string | null
      evidence: EvidenceEntry[]
      jevTab: JevTab
      selectedEvidenceId: string | null
      evidenceFilter: EvidenceFilter
      doctorChecks: DoctorCheck[]
      doctorShowPassing: boolean
      showAllHistory: boolean
      showAllSwarmDone: boolean
      showReaped: boolean
      agentViewMode: AgentViewMode
      arcSkin: ArcSkinMode | null
      arcSkinExplicit: boolean
      arcPalette: ArcPaletteMode | null
      arcThinking: ArcThinkingState | null
      arcToolDisclosure: Record<string, boolean>
      arcDiffCards: Record<string, ArcPlacedDiffState>
      expandedSteps: Record<string, boolean>
      proposalDiffTab: Record<string, number>
      plansHosted: boolean
    }
    'plan-progress': {
      plans: unknown
    }
  }
}
