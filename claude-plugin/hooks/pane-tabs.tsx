import type {
  Automatic,
  DelegationRow,
  DoctorCheck,
  EvidenceEntry,
  EvidenceFilter,
  HarnessCost,
  HarnessExternalRow,
  HarnessHumanAsk,
  HarnessPlan,
  HarnessReview,
  HarnessTask,
  HarnessUsage,
  HarnessWorkerRow,
  JevTab,
  ScopeState,
} from '../types'
import { elapsedWord } from './activity'
import type { ArcPalette } from './arc-theme'
import { formatDoctorSummary, visibleDoctorChecks } from './doctor'
import {
  ROW_MARK,
  baseName,
  bandState,
  claudeEffort,
  countTasks,
  duration,
  fit,
  isSettled,
  percent,
  reviewPhrase,
  shortModel,
} from './plan'
import type { Hue, ReviewPhase } from './plan'
import { PlansList } from './pane-plans'
import type { PlanView } from './pane-plans'
import { EVIDENCE_KINDS, formatReceiptTaints, latestByKind, redactSecrets } from './receipts'
import { scopeHeading } from './scope'
import type { Receipt } from './scope'
import { costText, externalModel, usageParts } from './visual'
import type { UsagePart } from './visual'

export type TabKit = {
  Box: any
  Button: any
  Text: any
  Select?: any
  Code?: any
  Progress?: any
}

export type TabBadges = {
  activeAgents: number
  evidenceOk: boolean | null
  evidenceCount: number
  tasksDone: number
  tasksTotal: number
  doctorFailing: number
  openPlans: number
}

export const JEV_TABS: readonly { id: JevTab; label: string; hotkey: string }[] = [
  { id: 'agents', label: 'Agents', hotkey: '1' },
  { id: 'evidence', label: 'Evidence', hotkey: '2' },
  { id: 'tasks', label: 'Tasks', hotkey: '3' },
  { id: 'doctor', label: 'Doctor', hotkey: '4' },
]

export const EVIDENCE_FILTER_OPTIONS: readonly { value: EvidenceFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'fail', label: 'Failed' },
  { value: 'test', label: 'Test' },
  { value: 'lint', label: 'Lint' },
  { value: 'build', label: 'Build' },
  { value: 'ci', label: 'CI' },
]

const BIDI_INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

export function sanitizeCode(text: string): string {
  return redactSecrets(text.replace(/\r\n?/g, '\n')).replace(BIDI_INVISIBLE_RE, '')
}

function hueProps(hue: Hue): { color?: string; dimColor?: boolean } {
  if (hue === 'dim') return { dimColor: true }
  if (hue === 'plain') return {}
  return { color: hue }
}

function pctHue(word: string): Hue {
  if (word === 'all verified') return 'success'
  if (word === 'needs you') return 'warning'
  if (word === 'failed') return 'error'
  return 'plain'
}

function reviewPhaseOf(review: HarnessReview | null): ReviewPhase {
  return review === null ? null : { isOk: review.ok, status: review.status, isTimedOut: review.isTimedOut === true }
}

function reviewShort(isRunning: boolean, review: HarnessReview | null): string {
  if (isRunning) return 'review running'
  if (review === null) return 'review not run'
  if (!review.ok) return review.isTimedOut === true ? 'review timed out' : 'review failed'
  return `review ${review.status ?? 'unknown'}`
}

function ageText(ms: number): string {
  return ms < 5000 ? 'now' : duration(ms)
}

function modelOf(task: HarnessTask): string {
  return shortModel(task.state === 'review' ? task.reviewModel : task.model)
}

function sessionMeta(task: HarnessTask): string {
  const role = task.state === 'review' ? 'reviewer' : task.role
  const effort = task.state === 'review' ? null : task.effort
  const level = effort === null ? null : (claudeEffort(effort) ?? effort)
  return [`${role}${task.writes && task.state !== 'review' ? '*' : ''}`, modelOf(task), level]
    .filter((one): one is string => one !== null)
    .join(' · ')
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

function fillBar(kit: Pick<TabKit, 'Box' | 'Text'>, key: string, share: number, hue: Hue) {
  const { Box, Text } = kit
  const sized = Math.max(0, Math.min(100, Math.round(share)))
  return (
    <Box key={key} flexDirection="row" flexGrow={1} flexShrink={1} minWidth={6} overflow="hidden">
      {sized > 0 && (
        <Box key={`${key}-fill`} width={`${sized}%`} flexShrink={0} overflow="hidden">
          <Box width={900} flexShrink={0}>
            <Text {...hueProps(hue)}>{'━'.repeat(300)}</Text>
          </Box>
        </Box>
      )}
      <Box key={`${key}-free`} flexGrow={1} flexShrink={1} overflow="hidden">
        <Box width={900} flexShrink={0}>
          <Text dimColor>{'─'.repeat(300)}</Text>
        </Box>
      </Box>
    </Box>
  )
}

function usageRow(kit: Pick<TabKit, 'Box' | 'Text'>, parts: readonly UsagePart[]) {
  const { Box, Text } = kit
  if (parts.length === 0) return null
  return (
    <Box key="usage" flexDirection="row" columnGap={2}>
      {parts.map(part => (
        <Text key={part.key} {...hueProps(part.hue)} tabular wrap="truncate-end">
          {part.text}
        </Text>
      ))}
    </Box>
  )
}

const MARK_WIDTH = 2
const KEY_WIDTH = 10
const SECTION_ROWS = 8
const EXTERNAL_ROWS = 6

function externalDetail(row: HarnessExternalRow): string[] {
  if (row.status === 'running') return [row.lastLine === '' ? 'starting' : row.lastLine]
  if (row.status === 'failed') return [row.note ?? (row.lastLine === '' ? 'failed' : row.lastLine)]
  return [
    ...(row.patch === undefined ? [] : [`patch ${row.patch}`]),
    ...(row.stat === undefined ? [] : [row.stat]),
    ...(row.note === undefined ? [] : [row.note]),
  ]
}

function externalSection(
  kit: Pick<TabKit, 'Box' | 'Text'>,
  rows: readonly HarnessExternalRow[],
  costs: Record<string, HarnessCost>,
  now: number,
  columns: number,
) {
  const { Box, Text } = kit
  if (rows.length === 0) return null
  const room = Math.max(10, columns - MARK_WIDTH - 4)
  return (
    <Box key="section-external" flexDirection="column" marginTop={1}>
      <Box key="heading-external" flexDirection="row" columnGap={1}>
        <Text weight="semibold">External</Text>
        <Text dimColor tabular>{String(rows.length)}</Text>
      </Box>
      {rows.slice(0, EXTERNAL_ROWS).map(row => {
        const mark = ROW_MARK[row.status === 'running' ? 'running' : row.status === 'done' ? 'done' : 'failed']
        const spent = duration((row.endedAt ?? now) - row.startedAt)
        const cost = costText(costs[row.agentId])
        return (
          <Box key={`ext-${row.agentId}`} flexDirection="column">
            <Box flexDirection="row" columnGap={1}>
              <Text {...hueProps(mark.hue)}>{mark.glyph}</Text>
              <Text wrap="truncate-end">{`${row.client} · ${externalModel(row)}`}</Text>
              <Text dimColor tabular>{spent}</Text>
              <Box flexGrow={1} />
              {cost.length > 0 && <Text dimColor tabular wrap="truncate-end">{cost}</Text>}
            </Box>
            {externalDetail(row).map((line, index) => (
              <Box key={`ext-${row.agentId}-${index}`} paddingLeft={MARK_WIDTH + 1}>
                <Text dimColor wrap="truncate-end">{fit(line, room)}</Text>
              </Box>
            ))}
          </Box>
        )
      })}
      {rows.length > EXTERNAL_ROWS && <Text dimColor>{`+${rows.length - EXTERNAL_ROWS} more`}</Text>}
    </Box>
  )
}

export function focusFooterText(tab: JevTab): string {
  if (tab === 'doctor') return '1-4 tabs · r run checks · o toggle passing · Esc close'
  if (tab === 'evidence') return '1-4 tabs · Enter inspect · Esc close'
  if (tab === 'tasks') return '1-4 tabs · Enter unfold · Esc close'
  return '1-4 tabs · Enter expand · Esc close · g view'
}

export function TabBar(
  kit: TabKit,
  activeTab: JevTab,
  onSelectTab: (tab: JevTab) => void,
  badges?: TabBadges,
  width?: number,
  palette?: ArcPalette,
) {
  const { Box, Button, Text } = kit
  const ruleWidth = Math.max(12, width ?? 40)
  const tabGap = width !== undefined && width < 52 ? 1 : 2
  return (
    <Box key="tab-bar-wrap" flexDirection="column" width={width}>
      <Box key="tab-bar" flexDirection="row" columnGap={tabGap}>
        {JEV_TABS.map(tab => {
          const isActive = activeTab === tab.id
          let badgeNode: unknown = null
          if (badges !== undefined) {
            if (tab.id === 'agents' && badges.activeAgents > 0) {
              badgeNode = <Text color={isActive ? 'claude' : 'success'} tabular>{` · ${badges.activeAgents}`}</Text>
            } else if (tab.id === 'evidence' && badges.evidenceOk !== null) {
              badgeNode = (
                <Text color={badges.evidenceOk ? 'success' : 'error'}>
                  {badges.evidenceOk ? ' ✓' : ' ✗'}
                </Text>
              )
            } else if (tab.id === 'tasks' && (badges.tasksTotal > 0 || badges.openPlans > 0)) {
              badgeNode = (
                <Box flexDirection="row" flexShrink={0}>
                  {badges.tasksTotal > 0 && (
                    <Text
                      dimColor={!isActive && palette === undefined}
                      color={isActive ? 'claude' : palette?.textMuted}
                      tabular
                    >
                      {` ${badges.tasksDone}/${badges.tasksTotal}`}
                    </Text>
                  )}
                  {badges.openPlans > 0 && (
                    <Text color={isActive ? 'claude' : 'success'} tabular>{` · ${badges.openPlans}`}</Text>
                  )}
                </Box>
              )
            } else if (tab.id === 'doctor' && badges.doctorFailing > 0) {
              badgeNode = <Text color="error" tabular>{` !${badges.doctorFailing}`}</Text>
            }
          }
          return (
            <Button
              key={`tab-${tab.id}`}
              plain
              dimColor={!isActive}
              hotkey={tab.hotkey}
              label={tab.label}
              onPress={() => onSelectTab(tab.id)}
            >
              <Box flexDirection="row" flexShrink={0}>
                <Text
                  color={isActive ? 'claude' : palette?.textMuted}
                  dimColor={!isActive && palette === undefined}
                  weight={isActive ? 'medium' : 'regular'}
                  underline={isActive}
                >
                  {tab.label}
                </Text>
                {badgeNode}
              </Box>
            </Button>
          )
        })}
        <Box flexGrow={1} />
      </Box>
      <Text
        key="tab-divider"
        color={palette?.borderSubtle}
        dimColor={palette === undefined}
        wrap="truncate-end"
      >
        {'─'.repeat(ruleWidth)}
      </Text>
    </Box>
  )
}

export function PaneShell(
  kit: TabKit,
  props: {
    activeTab: JevTab
    columns: number
    innerW: number
    badges: TabBadges
    headerLine?: string | null
    isFocused: boolean
    palette?: ArcPalette
    onSelectTab: (tab: JevTab) => void | Promise<unknown>
    /** @deprecated Native Pane frame already renders the close button and fires ui.close. */
    onClose?: () => void | Promise<unknown>
    top?: unknown
    body: unknown
  },
) {
  const { Box, Text } = kit
  const { activeTab, columns, innerW, badges, headerLine, isFocused, palette, onSelectTab, top, body } = props
  return (
    <Box flexDirection="column" paddingX={1} width={columns}>
      <Box key="pane-header" flexDirection="column" width={innerW}>
        {TabBar(kit, activeTab, tab => void onSelectTab(tab), badges, innerW, palette)}
        {headerLine != null && (
          <Text key="flow-header" size="caption" color={palette?.textMuted} dimColor={palette === undefined} wrap="truncate-end">
            {headerLine}
          </Text>
        )}
        {top != null && (
          <Box key="pane-top" flexDirection="column" marginTop={1} marginBottom={1} width={innerW}>
            {top}
          </Box>
        )}
      </Box>
      <Box key="pane-scroll" flexDirection="column" overflowY="scroll" rowGap={1} width={innerW}>
        {body}
      </Box>
      {isFocused && (
        <Box key="pane-footer" flexDirection="column" width={innerW}>
          <Text color={palette?.borderSubtle} dimColor={palette === undefined} wrap="truncate-end">
            {'─'.repeat(innerW)}
          </Text>
          <Text size="caption" color={palette?.textFaint} dimColor={palette === undefined} wrap="truncate-end">
            {focusFooterText(activeTab)}
          </Text>
        </Box>
      )}
    </Box>
  )
}

export function filterEvidence(evidence: readonly EvidenceEntry[], filter: EvidenceFilter): EvidenceEntry[] {
  if (filter === 'all') return [...evidence]
  if (filter === 'fail') return evidence.filter(entry => !entry.ok)
  return evidence.filter(entry => entry.kind === filter || entry.checks?.includes(filter) === true)
}

export function EvidenceTab(
  kit: TabKit,
  props: {
    evidence: readonly EvidenceEntry[]
    selectedId: string | null
    filter: EvidenceFilter
    columns: number
    copied?: boolean
    palette?: ArcPalette
    onSelect: (id: string | null) => void
    onFilter: (filter: EvidenceFilter) => void
    onCopy?: (text: string, surface: string) => void | Promise<unknown>
  },
) {
  const { Box, Button, Text, Select, Code } = kit
  const { evidence, selectedId, filter, columns, copied, palette, onSelect, onFilter, onCopy } = props
  const latest = latestByKind(evidence)
  const filtered = filterEvidence(evidence, filter)
  const shown = filtered.slice(-14)
  const hidden = filtered.length - shown.length
  const selected = selectedId === null ? undefined : evidence.find(e => e.id === selectedId)
  const cmdRoom = Math.max(14, columns - 22)
  const summaryGap = columns < 52 ? 1 : 2
  const detailRuleW = Math.max(12, columns - 4)

  return (
    <Box key="tab-evidence-body" flexDirection="column" rowGap={1} width={columns}>
      <Box
        key="ev-summary-card"
        flexDirection="column"
        borderStyle="round"
        borderColor={palette?.border}
        borderDimColor={palette === undefined}
        backgroundColor={palette?.surface2}
        paddingX={1}
        width={columns}
      >
        <Box key="ev-summary" flexDirection="row" alignItems="center" columnGap={summaryGap}>
          {EVIDENCE_KINDS.map(kind => {
            const item = latest[kind]
            if (item === undefined) {
              return <Text key={`sum-${kind}`} color={palette?.textFaint} dimColor={palette === undefined}>{`${kind} -`}</Text>
            }
            return (
              <Text key={`sum-${kind}`} color={item.ok ? 'success' : 'error'}>
                {`${kind} ${item.ok ? '✓' : '✗'}`}
              </Text>
            )
          })}
          <Text color={palette?.textMuted} dimColor={palette === undefined} tabular>{`${filtered.length}/${evidence.length}`}</Text>
          <Box flexGrow={1} />
          {Select !== undefined && (
            <Select
              key="ev-filter"
              label="Filter"
              value={filter}
              options={EVIDENCE_FILTER_OPTIONS}
              onSelect={(value: string) => onFilter(value as EvidenceFilter)}
            />
          )}
        </Box>
      </Box>
      {hidden > 0 && <Text size="caption" color={palette?.textFaint} dimColor={palette === undefined}>{`+${hidden} earlier`}</Text>}
      {shown.length === 0 ? (
        <Box
          key="ev-empty"
          flexDirection="column"
          borderStyle="round"
          borderColor={palette?.borderSubtle}
          borderDimColor={palette === undefined}
          backgroundColor={palette?.surface2}
          paddingX={1}
          width={columns}
        >
          <Text color={palette?.textMuted} dimColor={palette === undefined}>
            {evidence.length === 0
              ? 'No verification evidence recorded in this session.'
              : `No evidence matches filter "${filter}".`}
          </Text>
        </Box>
      ) : (
        <Box key="ev-list" flexDirection="column" width={columns}>
          {shown.map(entry => {
            const mark = entry.ok ? '✓' : '✗'
            const color = entry.ok ? 'success' : 'error'
            const isSelected = selected?.id === entry.id
            const dur = entry.durationMs !== undefined ? elapsedWord(entry.durationMs) : ''
            const taintText = formatReceiptTaints(entry.taints)
            const rowCmdRoom = taintText !== '' ? Math.max(12, cmdRoom - Math.min(24, taintText.length + 2)) : cmdRoom
            const safeCmd = sanitizeCode(entry.command).replace(/\s+/g, ' ').trim()
            const label = `${isSelected ? '▾' : '▸'} [${entry.kind}] ${fit(safeCmd, rowCmdRoom)}`
            return (
              <Box key={`ev-${entry.id}`} flexDirection="row" columnGap={1} width={columns}>
                <Box flexShrink={0}><Text color={color}>{mark}</Text></Box>
                <Box flexGrow={1} flexShrink={1} overflow="hidden">
                  <Button
                    key={`ev-btn-${entry.id}`}
                    plain
                    dimColor={!isSelected}
                    label={label}
                    onPress={() => onSelect(isSelected ? null : entry.id)}
                  />
                </Box>
                {taintText !== '' && (
                  <Box key={`ev-taint-${entry.id}`} flexShrink={0}>
                    <Text color="warning" wrap="truncate-end">{taintText}</Text>
                  </Box>
                )}
                {dur !== '' && <Box flexShrink={0}><Text color={palette?.textMuted} dimColor={palette === undefined} tabular>{dur}</Text></Box>}
              </Box>
            )
          })}
        </Box>
      )}
      {selected !== undefined && (
        <Box
          key="ev-detail"
          flexDirection="column"
          borderStyle="round"
          borderColor={selected.ok ? palette?.border : 'error'}
          borderDimColor={selected.ok && palette === undefined}
          backgroundColor={palette?.surface1}
          paddingX={1}
          rowGap={0}
          width={columns}
        >
          <Box flexDirection="row" columnGap={2}>
            <Text weight="semibold" color={selected.ok ? 'success' : 'error'}>
              {`${selected.ok ? '✓ Passed' : selected.isInterrupted ? '✗ Interrupted' : '✗ Failed'} · ${selected.kind}`}
            </Text>
            <Box flexGrow={1} />
            {onCopy !== undefined && (
              <Button
                key="ev-copy"
                plain
                dimColor
                label={copied === true ? 'Copied' : 'Copy'}
                onPress={(press: { surface: string }) => {
                  const payload = selected.output ? `${selected.command}\n\n${selected.output}` : selected.command
                  return onCopy(sanitizeCode(payload), press.surface)
                }}
              />
            )}
            <Button key="ev-close" plain dimColor label="Close" onPress={() => onSelect(null)} />
          </Box>
          <Text color={palette?.textPrimary} wrap="truncate-end">{`command: ${sanitizeCode(selected.command).replace(/\s+/g, ' ').trim()}`}</Text>
          {selected.taints !== undefined && selected.taints.length > 0 && (
            <Box key="ev-detail-taints" flexDirection="row" columnGap={1}>
              <Text color="warning" wrap="truncate-end">{`taint: ${formatReceiptTaints(selected.taints)}`}</Text>
            </Box>
          )}
          <Box flexDirection="row" columnGap={2}>
            {selected.exitCode !== undefined && selected.exitCode !== null && (
              <Text color={palette?.textMuted} dimColor={palette === undefined} tabular>{`exit: ${selected.exitCode}`}</Text>
            )}
            {selected.durationMs !== undefined && (
              <Text color={palette?.textMuted} dimColor={palette === undefined} tabular>{`duration: ${elapsedWord(selected.durationMs)}`}</Text>
            )}
            <Text color={palette?.textMuted} dimColor={palette === undefined}>{`source: ${selected.agentId ?? 'main'}`}</Text>
          </Box>
          {selected.output !== undefined && selected.output !== '' && (
            <Box key="ev-output" flexDirection="column">
              <Text color={palette?.borderSubtle} dimColor={palette === undefined} wrap="truncate-end">
                {'─'.repeat(detailRuleW)}
              </Text>
              {Code !== undefined ? (
                <Code
                  source={sanitizeCode(selected.output).split('\n').slice(0, 12).join('\n')}
                  wrap="truncate-end"
                />
              ) : (
                sanitizeCode(selected.output)
                  .split('\n')
                  .slice(0, 8)
                  .map((line, i) => (
                    <Text key={`ev-out-${i}`} dimColor wrap="truncate-end">
                      {fit(line, Math.max(20, columns - 6))}
                    </Text>
                  ))
              )}
            </Box>
          )}
        </Box>
      )}
    </Box>
  )
}

export type TasksTabProps = {
  plans?: readonly PlanView[]
  plan: HarnessPlan | null
  delegations: readonly DelegationRow[]
  workers: readonly HarnessWorkerRow[]
  asks: readonly HarnessHumanAsk[]
  review: HarnessReview | null
  isReviewing: boolean
  stale: boolean
  staleNote: string | null
  advisor: string
  cwd: string
  now: number
  folds: Record<string, boolean>
  costs: Record<string, HarnessCost>
  external: readonly HarnessExternalRow[]
  usage: HarnessUsage | null
  automatic: Automatic | null
  scope: ScopeState
  scopeMode: string
  scopeReceipt: Receipt
  scopeRows: readonly { kind: 'skill' | 'agent'; name: string; reason: string }[]
  autoRun: boolean
  autoReview: boolean
  columns: number
  onRunReady?: () => void | Promise<unknown>
  onRefreshReview?: () => void | Promise<unknown>
  onRerun?: (taskId: string) => void | Promise<unknown>
  onToggleFold?: (key: string, nextOpen: boolean) => void | Promise<unknown>
}

export function TasksTab(kit: TabKit, props: TasksTabProps) {
  const { Box, Text } = kit
  const plans = props.plans ?? []
  const body = TasksBody(kit, props)
  if (plans.length === 0) return body
  return (
    <Box key="tab-tasks-wrap" flexDirection="column" rowGap={1}>
      {PlansList({ Box, Text }, { plans, width: Math.max(20, props.columns - 2) })}
      {body}
    </Box>
  )
}

function TasksBody(kit: TabKit, props: TasksTabProps) {
  const { Box, Button, Text } = kit
  const {
    plan,
    delegations,
    workers,
    asks,
    review,
    isReviewing,
    stale,
    staleNote,
    advisor,
    cwd,
    now,
    folds,
    costs,
    external,
    usage,
    automatic,
    scope,
    scopeMode,
    scopeReceipt,
    scopeRows,
    autoRun,
    autoReview,
    columns,
    onRunReady,
    onRefreshReview,
    onRerun,
    onToggleFold,
  } = props

  const room = Math.max(16, columns - 12)
  const externalBlock = externalSection({ Box, Text }, external, costs, now, columns)
  const usageBlock = usageRow({ Box, Text }, usageParts(usage))
  const automaticBlock =
    automatic === null ? null : (
      <Box key="automatic-block" flexDirection="column">
        <Text weight="semibold">{`Automatic delegation · ${automatic.state}`}</Text>
        {automatic.stages.map(stage => (
          <Text key={stage.role} dimColor>
            {`${stage.role} · ${stage.client}/${shortModel(stage.model)} · ${stage.state}`}
          </Text>
        ))}
        <Text dimColor>{automatic.reason}</Text>
      </Box>
    )

  const runButton =
    onRunReady !== undefined ? (
      <Button key="run-ready" label="Run ready" variant="primary" onPress={onRunReady} />
    ) : null
  const refreshButton =
    onRefreshReview !== undefined ? (
      <Button key="refresh-review" label="Refresh review" variant="secondary" onPress={onRefreshReview} />
    ) : null

  if (plan === null || plan.tasks.length === 0) {
    if (delegations.length > 0) {
      return (
        <Box key="tab-tasks-body" flexDirection="column" rowGap={1}>
          {delegations.map((row, idx) => {
            const color: Hue =
              row.state === 'done'
                ? 'success'
                : row.state === 'failed'
                  ? 'error'
                  : row.state === 'running'
                    ? 'claude'
                    : 'dim'
            return (
              <Box key={`del-${row.id}`} flexDirection="column">
                <Box flexDirection="row" columnGap={1}>
                  <Text {...hueProps(color)}>{row.state === 'done' ? '✓' : row.state === 'failed' ? '✗' : '●'}</Text>
                  <Text dimColor tabular>{`${idx + 1}.`}</Text>
                  <Text weight="semibold" wrap="truncate-end">{fit(row.task, room)}</Text>
                  <Box flexGrow={1} />
                  <Text {...hueProps(color)}>{row.state}</Text>
                </Box>
                <Box paddingLeft={3}>
                  <Text dimColor wrap="truncate-end">{`${row.class} · ${row.worker} · ${row.model} · ${row.effort}`}</Text>
                </Box>
              </Box>
            )
          })}
          {externalBlock}
          {automaticBlock}
          {usageBlock !== null && <Box marginTop={1}>{usageBlock}</Box>}
        </Box>
      )
    }

    return (
      <Box key="tab-tasks-body" flexDirection="column" rowGap={1}>
        {(props.plans ?? []).length > 0 ? (
          (runButton !== null || refreshButton !== null) && (
            <Box key="plan-empty-actions" flexDirection="row" columnGap={1}>
              {runButton}
              {refreshButton}
            </Box>
          )
        ) : (
          <Box key="plan-empty-card" flexDirection="column" borderStyle="round" borderDimColor paddingX={1} rowGap={1}>
            <Text dimColor wrap="truncate-end">No plan yet. Ask the advisor for one.</Text>
            {(runButton !== null || refreshButton !== null) && (
              <Box flexDirection="row" columnGap={1}>
                {runButton}
                {refreshButton}
              </Box>
            )}
          </Box>
        )}
        {externalBlock}
        {automaticBlock}
        {usageBlock !== null && <Box marginTop={1}>{usageBlock}</Box>}
      </Box>
    )
  }

  const counts = countTasks(plan)
  const state = bandState(plan, asks.length)
  const mismatch = advisor.length > 0 && !/fable/i.test(advisor)
  const titleOf = (id: string): string => plan.tasks.find(task => task.id === id)?.title ?? id
  const share = percent(counts.settled, counts.total)
  const pct = `${share}%`
  const isNarrow = columns < 60
  const tagWidth = isNarrow ? 0 : 9
  const titleRoom = Math.max(12, columns - MARK_WIDTH - tagWidth - 14)

  const warnings = [
    mismatch ? `advisor model is ${shortModel(advisor)}, expected Fable` : null,
    stale ? `Herdr-Jev data is stale${staleNote === null ? '' : `: ${staleNote}`}` : null,
  ].filter((one): one is string => one !== null)

  const footer = [
    baseName(cwd),
    `advisor ${advisor.length > 0 ? shortModel(advisor) : 'unknown'}`,
    reviewShort(isReviewing, review),
    `auto-run ${autoRun ? 'on' : 'off'}`,
    `auto-review ${autoReview ? 'on' : 'off'}`,
  ].join(' · ')

  let reviewLine: string | null = null
  if (isReviewing) reviewLine = 'Review: running'
  else if (review !== null) {
    reviewLine = review.ok
      ? `Review: ${review.status ?? 'unknown'}${review.detail === null ? '' : ` · ${review.detail}`}`
      : review.isTimedOut === true
        ? `Review timed out: ${review.reason ?? 'unknown'}`
        : `Review refresh failed: ${review.reason ?? 'unknown'}`
  }

  const kv = (task: HarnessTask, label: string, value: string, hue: Hue = 'plain') => (
    <Box key={`${task.id}-${label}`} flexDirection="row">
      <Box width={KEY_WIDTH} flexShrink={0}>
        <Text dimColor>{label}</Text>
      </Box>
      <Text {...hueProps(hue)} wrap="truncate-end">{value}</Text>
    </Box>
  )

  const spentOf = (agentId: string): string => {
    const text = costText(costs[agentId])
    return text === '' ? '' : ` · ${text}`
  }

  const sessionRow = (task: HarnessTask) => {
    const isOpen = folds[task.id] ?? task.state === 'running'
    const toggle = () => onToggleFold?.(task.id, !isOpen)
    const hue = ROW_MARK[task.state].hue
    const mark = task.state === 'running' || task.state === 'review' ? '◐' : '●'
    const spent = elapsedOf(task, workers, now)
    const live = task.state === 'running' || task.state === 'review'
    const own = workers.filter(row => row.taskId === task.id)
    const detailRows = [
      ...own.map(row =>
        kv(
          task,
          'worker',
          `${row.agentId.slice(0, 8)} · ${row.lastTool ?? 'starting'} · ${Math.max(0, Math.round((now - row.startedAt) / 1000))}s${spentOf(row.agentId)}`,
        ),
      ),
      ...([[task.agentId, 'tokens'], [task.reviewAgentId, 'review tokens']] as const).flatMap(([id, label]) => {
        const text = id === undefined || own.some(row => row.agentId === id) ? '' : costText(costs[id])
        return text === '' ? [] : [kv(task, label, text)]
      }),
      ...(live && task.lastTool !== undefined ? [kv(task, 'tool', task.lastTool)] : []),
      ...(task.deps.length > 0 ? [kv(task, 'deps', `after ${task.deps.join(', ')}`)] : []),
      ...(task.checks.length > 0 ? [kv(task, 'checks', task.checks.join('; '))] : []),
      ...(task.reason.length > 0 ? [kv(task, 'reason', task.reason)] : []),
      ...(task.review || task.verdict !== undefined
        ? [kv(task, 'review', task.verdict ?? `by ${shortModel(task.reviewModel)}`, task.verdict === 'CHANGES_REQUIRED' ? 'error' : 'plain')]
        : []),
      ...(task.note === undefined
        ? []
        : [kv(task, 'note', task.note, task.state === 'failed' ? 'error' : task.state === 'needs_you' ? 'warning' : 'plain')]),
    ]
    const canRerun = (task.state === 'failed' || task.state === 'needs_you') && onRerun !== undefined

    return (
      <Box key={`row-${task.id}`} flexDirection="column" marginBottom={isOpen ? 1 : 0}>
        <Box key={`head-${task.id}`} flexDirection="row" columnGap={1}>
          <Button key={`fold-${task.id}`} plain dimColor label={isOpen ? '▾' : '▸'} onPress={toggle} />
          <Text {...hueProps(hue)}>{mark}</Text>
          {tagWidth > 0 && (
            <Box width={tagWidth} flexShrink={0}>
              <Text dimColor>{task.id.slice(0, 7)}</Text>
            </Box>
          )}
          <Button
            key={`title-${task.id}`}
            plain
            label={fit(task.title, titleRoom)}
            onPress={toggle}
          >
            <Text weight={isOpen ? 'semibold' : 'regular'} wrap="truncate-end">
              {fit(task.title, titleRoom)}
            </Text>
          </Button>
          <Box flexGrow={1} />
          {spent.length > 0 && <Text dimColor tabular>{spent}</Text>}
        </Box>
        <Box flexDirection="row" columnGap={2} paddingLeft={MARK_WIDTH + 2}>
          <Text dimColor wrap="truncate-end">{sessionMeta(task)}</Text>
          <Box flexGrow={1} />
          {live && task.lastTool !== undefined && !isOpen && <Text dimColor wrap="truncate-end">{task.lastTool}</Text>}
        </Box>
        {isOpen && (
          <Box
            key={`detail-${task.id}`}
            flexDirection="column"
            borderStyle="round"
            borderDimColor
            paddingX={1}
            marginLeft={MARK_WIDTH}
            marginTop={0}
          >
            <Box flexDirection="column">{detailRows}</Box>
            {canRerun && (
              <Box flexDirection="row" columnGap={2} marginTop={0}>
                <Button key={`rerun-${task.id}`} plain label="Rerun" onPress={() => onRerun(task.id)} />
              </Box>
            )}
          </Box>
        )}
      </Box>
    )
  }

  const section = (id: string, label: string, tasks: readonly HarnessTask[]) => {
    if (tasks.length === 0) return null
    const isOpen = folds[`section:${id}`] ?? id !== 'done'
    const toggle = () => onToggleFold?.(`section:${id}`, !isOpen)
    const shownRows = tasks.slice(0, SECTION_ROWS)
    return (
      <Box key={`section-${id}`} flexDirection="column" marginTop={1}>
        <Box key={`heading-${id}`} flexDirection="row" columnGap={1}>
          <Button
            key={`section-${id}`}
            plain
            dimColor={!isOpen}
            label={isOpen ? label : `${label} …`}
            onPress={toggle}
          >
            <Text weight={isOpen ? 'semibold' : 'regular'} dimColor={!isOpen}>
              {isOpen ? label : `${label} …`}
            </Text>
          </Button>
          <Text dimColor tabular>{String(tasks.length)}</Text>
        </Box>
        {isOpen && shownRows.map(sessionRow)}
        {isOpen && tasks.length > shownRows.length && <Text dimColor>{`+${tasks.length - shownRows.length} more`}</Text>}
      </Box>
    )
  }

  const needsRows = plan.tasks.filter(task => task.state === 'needs_you' || task.state === 'failed')
  const workingRows = plan.tasks.filter(task => task.state === 'running' || task.state === 'review')
  const approvedRows = plan.tasks.filter(task => task.state === 'approved')
  const queuedRows = plan.tasks.filter(task => task.state === 'proposed' || task.state === 'advisor')
  const doneRows = plan.tasks.filter(isSettled)
  const scopeOpen = folds['section:scope'] ?? false

  return (
    <Box key="tab-tasks-body" flexDirection="column">
      {automaticBlock}
      <Box key="plan-header-card" flexDirection="column" borderStyle="round" borderDimColor paddingX={1}>
        <Box flexDirection="row" columnGap={2} alignItems="center">
          <Text {...hueProps(state.hue)}>{state.isWorking ? '●' : state.word === 'all verified' ? '✓' : '○'}</Text>
          <Text weight="semibold" wrap="truncate-end">{plan.objective}</Text>
          {plan.at !== undefined && <Text dimColor>{`planned ${ageText(now - plan.at)}`}</Text>}
          <Box flexGrow={1} />
          {runButton}
          {refreshButton}
        </Box>
        <Box flexDirection="row" columnGap={1} alignItems="center">
          {fillBar({ Box, Text }, 'bar', share, state.hue)}
          <Text dimColor tabular>{`${counts.settled}/${counts.total}`}</Text>
          <Text weight="semibold" tabular {...hueProps(pctHue(state.word))}>{pct}</Text>
        </Box>
      </Box>

      {asks.length > 0 && (
        <Box key="plan-asks" flexDirection="column" marginTop={1} borderStyle="round" borderColor="warning" paddingX={1}>
          <Text weight="semibold" color="warning">{`Needs you · ${asks.length} ${asks.length === 1 ? 'task' : 'tasks'}`}</Text>
          {asks.map((ask, index) => {
            const criterion = plan.tasks.find(task => task.id === ask.taskId)?.checks.join('; ') ?? ''
            return (
              <Box key={`ask-${ask.id}`} flexDirection="column" marginTop={1}>
                <Box flexDirection="row" columnGap={1}>
                  <Text weight="semibold" color="warning" wrap="truncate-end">{`☐ #${index + 1} ${titleOf(ask.taskId)}`}</Text>
                  <Text dimColor tabular>{ageText(now - ask.at)}</Text>
                </Box>
                <Box paddingLeft={2} flexDirection="column">
                  <Text>{ask.question}</Text>
                  {criterion.length > 0 && <Text dimColor wrap="truncate-end">{`Done when: ${criterion}`}</Text>}
                </Box>
              </Box>
            )
          })}
        </Box>
      )}

      {section('needs', 'Needs you', needsRows)}
      {section('working', 'Working', workingRows)}
      {section('approved', 'Approved', approvedRows)}
      {section('queued', 'Queued', queuedRows)}
      {section('done', 'Done', doneRows)}
      {externalBlock}

      {scopeMode !== 'off' && (
        <Box key="scope-section" flexDirection="column" marginTop={1}>
          <Box key="heading-scope" flexDirection="row" columnGap={1}>
            <Button
              key="section-scope"
              plain
              dimColor={!scopeOpen}
              label={scopeOpen ? '▾' : '▸'}
              onPress={() => onToggleFold?.('section:scope', !scopeOpen)}
            />
            <Text dimColor={!scopeOpen} weight={scopeOpen ? 'medium' : 'regular'} bold={scopeOpen} wrap="truncate-end">
              {scopeHeading(scopeMode as 'off' | 'report' | 'enforce', scopeReceipt)}
            </Text>
          </Box>
          {scopeOpen && (
            <Box flexDirection="column" paddingLeft={2}>
              {scopeRows.map(row => (
                <Box key={`scope-${row.kind}-${row.name}`} flexDirection="row">
                  <Box width={KEY_WIDTH + 8} flexShrink={0}>
                    <Text dimColor wrap="truncate-end">{row.reason}</Text>
                  </Box>
                  <Text wrap="truncate-end">{`${row.kind === 'agent' ? '◆ ' : ''}${row.name}`}</Text>
                </Box>
              ))}
              {scopeRows.length === 0 && <Text dimColor>Nothing listed yet.</Text>}
              {scope.note !== null && <Text dimColor wrap="truncate-end">{scope.note}</Text>}
            </Box>
          )}
        </Box>
      )}

      <Box key="plan-footer" flexDirection="column" marginTop={1}>
        <Text dimColor wrap="truncate-end">{'─'.repeat(Math.max(12, columns))}</Text>
        {warnings.length > 0 && <Text color="warning" wrap="truncate-end">{fit(warnings.join(' · '), columns)}</Text>}
        {counts.approved > 0 && (
          <Text color="warning" wrap="truncate-end">
            {fit(`${counts.approved} approved, ${reviewPhrase(isReviewing, reviewPhaseOf(review))}`, columns)}
          </Text>
        )}
        {reviewLine !== null && <Text dimColor wrap="truncate-end">{fit(reviewLine, columns)}</Text>}
        <Text dimColor wrap="truncate-end">{fit(footer, columns)}</Text>
        {usageBlock}
      </Box>
    </Box>
  )
}

export function DoctorTab(
  kit: TabKit,
  props: {
    checks: readonly DoctorCheck[]
    showPassing: boolean
    columns: number
    palette?: ArcPalette
    onRun: () => void
    onTogglePassing: () => void
  },
) {
  const { Box, Button, Text } = kit
  const { checks, showPassing, columns, palette, onRun, onTogglePassing } = props
  const { shown, passingCount, failingCount } = visibleDoctorChecks(checks, showPassing)
  const toggleLabel = showPassing ? `Hide passing (${passingCount})` : `Show passing (${passingCount})`

  return (
    <Box key="tab-doctor-body" flexDirection="column" rowGap={1} width={columns}>
      <Box
        key="doc-header-card"
        flexDirection="column"
        borderStyle="round"
        borderColor={failingCount > 0 ? 'warning' : palette?.border}
        borderDimColor={failingCount === 0 && palette === undefined}
        backgroundColor={palette?.surface2}
        paddingX={1}
        width={columns}
      >
        <Box key="doc-actions" flexDirection="row" columnGap={2} alignItems="center">
          <Button key="doc-run" label="Run checks" variant="primary" hotkey="r" onPress={onRun} />
          <Button key="doc-toggle-ok" plain hotkey="o" label={toggleLabel} onPress={onTogglePassing} />
          <Box flexGrow={1} />
        </Box>
        {checks.length > 0 && (
          <Text color={palette?.textMuted} dimColor={palette === undefined} tabular wrap="truncate-end">
            {formatDoctorSummary(checks)}
          </Text>
        )}
      </Box>
      {checks.length === 0 ? (
        <Box
          key="doc-empty"
          flexDirection="column"
          borderStyle="round"
          borderColor={palette?.borderSubtle}
          borderDimColor={palette === undefined}
          backgroundColor={palette?.surface2}
          paddingX={1}
          width={columns}
        >
          <Text color={palette?.textMuted} dimColor={palette === undefined}>
            No checks run yet. Press r or run /jev doctor.
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" rowGap={1} width={columns}>
          {shown.length === 0 ? (
            <Text color="success">{`✓ All ${passingCount} checks passed.`}</Text>
          ) : (
            shown.map(check => {
              const glyph = check.ok ? '✓' : check.severity === 'warn' ? '⚠' : check.severity === 'info' ? 'ℹ' : '✗'
              const glyphColor = check.ok
                ? 'success'
                : check.severity === 'warn'
                  ? 'warning'
                  : check.severity === 'info'
                    ? (palette?.textMuted ?? 'warning')
                    : 'error'
              const safeDetail = sanitizeCode(check.detail).replace(/\s+/g, ' ').trim()
              const safeFix = check.fix !== undefined ? sanitizeCode(check.fix).replace(/\s+/g, ' ').trim() : undefined
              return (
                <Box key={`doc-${check.id}`} flexDirection="column">
                  <Box flexDirection="row" columnGap={1}>
                    <Box flexShrink={0}><Text color={glyphColor}>{glyph}</Text></Box>
                    <Box flexShrink={0}><Text weight="semibold" color={palette?.textPrimary}>{check.label}</Text></Box>
                    <Box flexGrow={1} flexShrink={1} overflow="hidden">
                      <Text color={palette?.textMuted} dimColor={palette === undefined} wrap="truncate-end">
                        {fit(safeDetail, Math.max(16, columns - check.label.length - 6))}
                      </Text>
                    </Box>
                  </Box>
                  {!check.ok && safeFix !== undefined && (
                    <Box paddingLeft={2}>
                      <Text color="warning" wrap="truncate-end">{`fix: ${safeFix}`}</Text>
                    </Box>
                  )}
                </Box>
              )
            })
          )}
        </Box>
      )}
    </Box>
  )
}

export function evidenceFallbackText(evidence: readonly EvidenceEntry[]): string {
  const latest = latestByKind(evidence)
  const summary = EVIDENCE_KINDS.map(k => `${k}:${latest[k] === undefined ? '-' : latest[k]?.ok ? '✓' : '✗'}`).join(' ')
  if (evidence.length === 0) return `${summary}\nNo verification evidence recorded.`
  const lines = evidence.slice(-10).map(e => {
    const taintText = formatReceiptTaints(e.taints)
    const cmd = sanitizeCode(e.command).replace(/\s+/g, ' ').trim()
    return `${e.ok ? '✓' : '✗'} [${e.kind}] ${cmd}${taintText !== '' ? ` · ${taintText}` : ''}`
  })
  return [summary, ...lines].join('\n')
}

export function tasksFallbackText(plan: HarnessPlan | null, delegations: readonly DelegationRow[]): string {
  if (plan !== null && plan.tasks.length > 0) {
    return plan.tasks
      .map((t, i) => `${i + 1}. [${t.state}] ${t.title} (${t.role}/${shortModel(t.model)}${t.effort ? `/${t.effort}` : ''})`)
      .join('\n')
  }
  if (delegations.length > 0) {
    return delegations.map((d, i) => `${i + 1}. [${d.state}] ${d.task} (${d.worker}/${d.model}/${d.effort})`).join('\n')
  }
  return 'No tasks planned.'
}
