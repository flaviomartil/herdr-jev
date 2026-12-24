import { atom, read, update } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'
import { progressLine, sanitizeSwarmText } from './pane-swarm-grid'
import type { SwarmGridKit } from './pane-swarm-grid'
import { clampLines, clipCells, clipUnits } from './pane-text'

export type PlanStepStatus = 'pending' | 'active' | 'done' | 'error' | 'skipped'
export type PlanStateName = 'running' | 'needs_input' | 'error' | 'done'
export type PlanSubstepView = { title: string; status: PlanStepStatus }
export type PlanStepView = { title: string; status: PlanStepStatus; substeps: PlanSubstepView[] }
export type PlanStageView = { name: string; steps: PlanStepView[] }
export type PlanView = {
  id: string
  title: string
  kind: 'plan' | 'todo'
  state: PlanStateName
  stale?: boolean
  note: string | null
  startedAt: number
  endedAt: number | null
  stages: PlanStageView[]
}
export type PlanProgress = {
  total: number
  done: number
  percent: number
  stageIndex: number
  stageCount: number
  stageName: string
  active: string | null
  activeStatus: PlanStepStatus | null
}

export const PLAN_TEXT = {
  heading: 'Plan',
  stage: 'Stage',
  untitled: 'Untitled',
  needsInput: 'needs you',
  failed: 'failed',
  finished: 'done',
  stale: 'stale',
} as const

export const planMoreText = (count: number): string => `+${count} ${count === 1 ? 'plan' : 'plans'} · Tasks tab`

export const PLAN_LINGER_MS = 5000
export const PLAN_BLOCK_MAX = 3
export const PLAN_TEXT_LINES = 2
export const PLAN_BLOCK_ROWS_MAX = 10
export const PLAN_BLOCK_ROWS_MIN = 4

export function planRowBudget(bodyRows: number | undefined): number {
  if (bodyRows === undefined || !Number.isFinite(bodyRows) || bodyRows <= 0) return PLAN_BLOCK_ROWS_MAX
  return Math.max(PLAN_BLOCK_ROWS_MIN, Math.min(PLAN_BLOCK_ROWS_MAX, Math.floor(bodyRows / 3)))
}

const PLAN_PARSE_MAX = 32
const STAGE_MAX = 24
const STEP_MAX = 64
const SUBSTEP_MAX = 16
const TITLE_MAX = 120
const NOTE_MAX = 160

const plansAtom = atom({ plugin: 'plan-progress', key: 'plans' } as const, [])
const plansHostedAtom = atom({ plugin: 'herdr-jev', key: 'plansHosted' } as const, false)

const STEP_STATUS = new Map<string, PlanStepStatus>([
  ['pending', 'pending'],
  ['active', 'active'],
  ['done', 'done'],
  ['error', 'error'],
  ['failed', 'error'],
  ['skipped', 'skipped'],
])
const PLAN_STATE = new Map<string, PlanStateName>([
  ['running', 'running'],
  ['needs_input', 'needs_input'],
  ['error', 'error'],
  ['done', 'done'],
])

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const cleanText = (value: unknown, max: number): string =>
  typeof value === 'string' ? clipUnits(sanitizeSwarmText(value.replace(ANSI_RE, '').replace(CONTROL_RE, ' ')), max) : ''

const finiteTime = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

const statusOf = (value: unknown): PlanStepStatus => (typeof value === 'string' ? (STEP_STATUS.get(value) ?? 'pending') : 'pending')

function parseSteps(value: unknown): PlanStepView[] {
  if (!Array.isArray(value)) return []
  const steps: PlanStepView[] = []
  for (const raw of value) {
    if (steps.length >= STEP_MAX) break
    if (!isRecord(raw)) continue
    const title = cleanText(raw.title, TITLE_MAX)
    if (title === '') continue
    const substeps: PlanSubstepView[] = []
    if (Array.isArray(raw.substeps)) {
      for (const sub of raw.substeps) {
        if (substeps.length >= SUBSTEP_MAX) break
        if (!isRecord(sub)) continue
        const subTitle = cleanText(sub.title, TITLE_MAX)
        if (subTitle !== '') substeps.push({ title: subTitle, status: statusOf(sub.status) })
      }
    }
    steps.push({ title, status: statusOf(raw.status), substeps })
  }
  return steps
}

function parseStages(value: unknown): PlanStageView[] {
  if (!Array.isArray(value)) return []
  const stages: PlanStageView[] = []
  for (const raw of value) {
    if (stages.length >= STAGE_MAX) break
    if (!isRecord(raw)) continue
    stages.push({
      name: cleanText(raw.name, TITLE_MAX) || `${PLAN_TEXT.stage} ${stages.length + 1}`,
      steps: parseSteps(raw.steps),
    })
  }
  return stages
}

export function parsePlans(value: unknown): PlanView[] {
  if (!Array.isArray(value)) return []
  const plans: PlanView[] = []
  const seen = new Set<string>()
  for (const [index, raw] of value.entries()) {
    if (plans.length >= PLAN_PARSE_MAX) break
    if (!isRecord(raw)) continue
    const id = cleanText(raw.id, 64) || `plan-${index}`
    if (seen.has(id)) continue
    seen.add(id)
    const state = typeof raw.state === 'string' ? (PLAN_STATE.get(raw.state) ?? 'running') : 'running'
    plans.push({
      id,
      title: cleanText(raw.title, TITLE_MAX) || PLAN_TEXT.untitled,
      kind: raw.kind === 'todo' ? 'todo' : 'plan',
      state,
      stale: raw.stale === true && state === 'running',
      note: cleanText(raw.note, NOTE_MAX) || null,
      startedAt: finiteTime(raw.startedAt) ?? 0,
      endedAt: finiteTime(raw.endedAt),
      stages: parseStages(raw.stages),
    })
  }
  return plans
}

export async function readPlans($: EngineInterface): Promise<PlanView[]> {
  try {
    return parsePlans(await read($, plansAtom))
  } catch {
    return []
  }
}

export const isOpenPlan = (plan: PlanView): boolean => plan.state !== 'done'

const finishedAt = (plan: PlanView): number => plan.endedAt ?? plan.startedAt

export function visiblePlans(plans: readonly PlanView[], now: number): PlanView[] {
  return plans.filter(plan => isOpenPlan(plan) || Math.abs(now - finishedAt(plan)) < PLAN_LINGER_MS)
}

export function nextFadeAt(plans: readonly PlanView[], now: number): number | null {
  const pending = plans.filter(plan => !isOpenPlan(plan) && Math.abs(now - finishedAt(plan)) < PLAN_LINGER_MS)
  if (pending.length === 0) return null
  return Math.min(...pending.map(plan => finishedAt(plan) + PLAN_LINGER_MS))
}

const isSettled = (status: PlanStepStatus): boolean => status === 'done' || status === 'skipped'

export function planProgress(plan: PlanView): PlanProgress {
  const steps = plan.stages.flatMap(stage => stage.steps)
  const total = steps.length
  const settled = steps.filter(step => isSettled(step.status)).length
  const isFinished = plan.state === 'done'
  const done = isFinished ? total : settled
  const percent = isFinished ? 100 : total === 0 ? 0 : Math.round((settled / total) * 100)
  const openIndex = plan.stages.findIndex(stage => stage.steps.some(step => !isSettled(step.status)))
  const stageIndex = plan.stages.length === 0 ? -1 : openIndex >= 0 ? openIndex : plan.stages.length - 1
  const stage = stageIndex >= 0 ? plan.stages[stageIndex] : undefined
  const activeStep =
    stage?.steps.find(step => step.status === 'active') ??
    steps.find(step => step.status === 'active') ??
    stage?.steps.find(step => step.status === 'error')
  const activeSub = activeStep?.substeps.find(sub => sub.status === 'active')
  return {
    total,
    done,
    percent,
    stageIndex: stageIndex + 1,
    stageCount: plan.stages.length,
    stageName: stage?.name ?? '',
    active: activeStep === undefined ? null : activeSub === undefined ? activeStep.title : `${activeStep.title} › ${activeSub.title}`,
    activeStatus: activeStep?.status ?? null,
  }
}

export const stageLine = (progress: PlanProgress): string | null =>
  progress.stageCount === 0
    ? null
    : `${PLAN_TEXT.stage} ${progress.stageIndex}/${progress.stageCount} · ${progress.stageName}`

type Mark = { glyph: string; color?: string; dimColor?: boolean }

export const STEP_MARK: Record<PlanStepStatus, Mark> = {
  done: { glyph: '✓', color: 'success' },
  active: { glyph: '●', color: 'success' },
  pending: { glyph: '○', dimColor: true },
  error: { glyph: '✗', color: 'error' },
  skipped: { glyph: '–', dimColor: true },
}

type PlanLook = { glyph: string; color: string; tag: string | null; label: string; shortLabel: string }

const LOOK: Record<PlanStateName, { glyph: string; color: string; tag: string | null }> = {
  running: { glyph: '●', color: 'success', tag: null },
  needs_input: { glyph: '!', color: 'warning', tag: PLAN_TEXT.needsInput },
  error: { glyph: '✗', color: 'error', tag: PLAN_TEXT.failed },
  done: { glyph: '✓', color: 'success', tag: PLAN_TEXT.finished },
}
const STALE_LOOK = { glyph: '○', color: 'inactive', tag: PLAN_TEXT.stale }

export function planLook(plan: PlanView, progress: PlanProgress): PlanLook {
  const count = `${progress.done}/${progress.total}`
  return { ...(plan.stale ? STALE_LOOK : LOOK[plan.state]), label: `${PLAN_TEXT.heading} (${count})`, shortLabel: count }
}

type PlanKit = Pick<SwarmGridKit, 'Box' | 'Text'>
type PlanDetail = 'full' | 'title'

type PlanParts = {
  plan: PlanView
  progress: PlanProgress
  look: PlanLook
  head: string[]
  inlineTag: boolean
  stage: string[]
  active: string[]
  note: string[]
  hasBar: boolean
}

const TAG_INLINE_MIN = 20
const GLYPH_COLUMNS = 2

function planParts(plan: PlanView, width: number, detail: PlanDetail): PlanParts {
  const progress = planProgress(plan)
  const look = planLook(plan, progress)
  const full = detail === 'full'
  const tagRoom = look.tag === null ? 0 : look.tag.length + 1
  const inlineTag = look.tag !== null && width - tagRoom >= TAG_INLINE_MIN
  const stageText = stageLine(progress)
  const alert = plan.state === 'needs_input' || plan.state === 'error'
  return {
    plan,
    progress,
    look,
    inlineTag,
    head: clampLines(`${PLAN_TEXT.heading} · ${plan.title}`, Math.max(8, inlineTag ? width - tagRoom : width), full ? PLAN_TEXT_LINES : 1),
    stage: full && stageText !== null ? clampLines(stageText, width, PLAN_TEXT_LINES) : [],
    active: full && progress.active !== null ? clampLines(progress.active, Math.max(4, width - GLYPH_COLUMNS), PLAN_TEXT_LINES) : [],
    note: full && alert && plan.note !== null ? clampLines(plan.note, width, PLAN_TEXT_LINES) : [],
    hasBar: progress.total > 0 || plan.state === 'done',
  }
}

function planRows(parts: PlanParts, flow: boolean): number {
  const tagLine = parts.look.tag !== null && !parts.inlineTag ? 1 : 0
  const flowRows = flow ? parts.stage.length + parts.active.length : 0
  return parts.head.length + tagLine + flowRows + parts.note.length + (parts.hasBar ? 1 : 0)
}

export type PlanBlockLayout = { detail: PlanDetail; shown: PlanView[]; more: number; rows: number }

export function planBlockLayout(plans: readonly PlanView[], width: number, maxRows?: number): PlanBlockLayout {
  const first = plans.slice(0, PLAN_BLOCK_MAX)
  const measure = (list: readonly PlanView[], detail: PlanDetail, more: number): number => {
    const moreRows = more > 0 ? 1 : 0
    const gaps = Math.max(0, list.length + moreRows - 1)
    return list.reduce((sum, plan) => sum + planRows(planParts(plan, width, detail), detail === 'full'), 0) + moreRows + gaps
  }
  const hidden = plans.length - first.length
  const fits = (list: readonly PlanView[], detail: PlanDetail, more: number): boolean =>
    maxRows === undefined || measure(list, detail, more) <= maxRows
  if (fits(first, 'full', hidden)) return { detail: 'full', shown: first, more: hidden, rows: measure(first, 'full', hidden) }
  if (fits(first, 'title', hidden)) return { detail: 'title', shown: first, more: hidden, rows: measure(first, 'title', hidden) }
  const lead = plans.slice(0, 1)
  const rest = plans.length - lead.length
  return { detail: 'title', shown: lead, more: rest, rows: measure(lead, 'title', rest) }
}

function textRows(kit: PlanKit, props: { keyBase: string; lines: readonly string[]; width: number } & Record<string, unknown>) {
  const { Box, Text } = kit
  const { keyBase, lines, width, ...style } = props
  return lines.map((line, idx) => (
    <Box key={`${keyBase}-${idx}`} width={width}>
      <Text {...style} wrap="truncate-end">
        {line}
      </Text>
    </Box>
  ))
}

function markedRow(
  kit: PlanKit,
  props: { key: string; mark: Mark; lines: readonly string[]; width: number; indent?: number; dimText?: boolean; glyphColor?: string },
) {
  const { Box, Text } = kit
  return (
    <Box key={props.key} flexDirection="row" columnGap={1} paddingLeft={props.indent ?? 0} width={props.width}>
      <Box flexShrink={0}>
        <Text color={props.glyphColor ?? props.mark.color} dimColor={props.mark.dimColor}>
          {props.mark.glyph}
        </Text>
      </Box>
      <Box flexDirection="column" flexShrink={1} overflow="hidden">
        {props.lines.map((line, idx) => (
          <Text key={`${props.key}-${idx}`} dimColor={props.dimText} wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Box>
    </Box>
  )
}

function planHeader(kit: PlanKit, parts: PlanParts, keyBase: string, width: number) {
  const { Box, Text } = kit
  const { look } = parts
  const tagText = look.tag === null ? null : (
    <Text color={look.color === 'success' ? undefined : look.color} dimColor={look.color === 'success'} tabular wrap="truncate-end">
      {look.tag}
    </Text>
  )
  return (
    <Box key={keyBase} flexDirection="column" width={width}>
      {parts.head.map((line, idx) => (
        <Box key={`${keyBase}-${idx}`} flexDirection="row" justifyContent="space-between" columnGap={1} width={width}>
          <Box flexShrink={1} overflow="hidden">
            <Text weight="semibold" color="suggestion" wrap="truncate-end">
              {line}
            </Text>
          </Box>
          {idx === 0 && parts.inlineTag && <Box flexShrink={0}>{tagText}</Box>}
        </Box>
      ))}
      {!parts.inlineTag && tagText !== null && <Box key={`${keyBase}-tag`} width={width}>{tagText}</Box>}
    </Box>
  )
}

function planCard(kit: PlanKit, parts: PlanParts, props: { keyBase: string; width: number; flow: boolean }) {
  const { plan, progress, look } = parts
  const { keyBase, width } = props
  const alert = plan.state === 'needs_input' || plan.state === 'error'
  const activeMark = STEP_MARK[progress.activeStatus ?? 'active']
  const rows: unknown[] = [planHeader(kit, parts, `${keyBase}-head-${plan.id}`, width)]
  if (props.flow) {
    rows.push(...textRows(kit, { keyBase: `${keyBase}-stage-${plan.id}`, lines: parts.stage, width, dimColor: true }))
    if (parts.active.length > 0) {
      rows.push(
        markedRow(kit, {
          key: `${keyBase}-active-${plan.id}`,
          mark: activeMark,
          glyphColor: alert || (plan.stale && progress.activeStatus !== 'error') ? look.color : activeMark.color,
          lines: parts.active,
          width,
        }),
      )
    }
  }
  rows.push(...textRows(kit, { keyBase: `${keyBase}-note-${plan.id}`, lines: parts.note, width, color: look.color }))
  if (parts.hasBar) {
    rows.push(
      progressLine(kit, {
        key: `${keyBase}-bar-${plan.id}`,
        glyph: look.glyph,
        color: look.color,
        label: look.label,
        shortLabel: look.shortLabel,
        percent: progress.percent,
        width,
      }),
    )
  }
  return rows
}

export function PlanBlock(
  kit: Pick<SwarmGridKit, 'Box' | 'Button' | 'Text'>,
  props: { plans: readonly PlanView[]; width: number; maxRows?: number; onMore?: () => void | Promise<unknown> },
) {
  const { Box, Button, Text } = kit
  const { width } = props
  if (props.plans.length === 0) return null
  const layout = planBlockLayout(props.plans, width, props.maxRows)
  return (
    <Box key="plans-block" flexDirection="column" rowGap={1} width={width}>
      {layout.shown.map(plan => (
        <Box key={`plan-${plan.id}`} flexDirection="column" width={width}>
          {planCard({ Box, Text }, planParts(plan, width, layout.detail), { keyBase: 'plan', width, flow: layout.detail === 'full' })}
        </Box>
      ))}
      {layout.more > 0 &&
        (props.onMore === undefined ? (
          <Text key="plans-more" dimColor wrap="truncate-end">
            {planMoreText(layout.more)}
          </Text>
        ) : (
          <Button key="plans-more" plain dimColor label={planMoreText(layout.more)} onPress={props.onMore} />
        ))}
    </Box>
  )
}

export function PlansList(kit: PlanKit, props: { plans: readonly PlanView[]; width: number }) {
  const { Box, Text } = kit
  const { plans, width } = props
  if (plans.length === 0) return null
  const room = Math.max(12, width - 6)
  return (
    <Box key="plans-list" flexDirection="column" rowGap={1} width={width}>
      {plans.map(plan => (
        <Box key={`plist-${plan.id}`} flexDirection="column" width={width}>
          {planCard(kit, planParts(plan, width, 'full'), { keyBase: 'plist', width, flow: false })}
          {plan.stages.map((stage, stageIdx) => {
            const stageKey = `plist-${plan.id}-s${stageIdx}`
            const stageSettled = stage.steps.length > 0 && stage.steps.every(step => isSettled(step.status))
            return (
              <Box key={stageKey} flexDirection="column" width={width}>
                {textRows(kit, {
                  keyBase: `${stageKey}-name`,
                  lines: clampLines(`${PLAN_TEXT.stage} ${stageIdx + 1}/${plan.stages.length} · ${stage.name}`, width, PLAN_TEXT_LINES),
                  width,
                  weight: 'medium',
                  dimColor: stageSettled,
                })}
                {stage.steps.map((step, stepIdx) => {
                  const stepKey = `${stageKey}-t${stepIdx}`
                  const showSubs = step.status === 'active' || step.status === 'error'
                  return (
                    <Box key={stepKey} flexDirection="column" width={width}>
                      {markedRow(kit, {
                        key: stepKey,
                        mark: STEP_MARK[step.status],
                        lines: [clipCells(step.title, room)],
                        width,
                        indent: 2,
                        dimText: step.status === 'done' || step.status === 'skipped',
                      })}
                      {showSubs &&
                        step.substeps.map((sub, subIdx) =>
                          markedRow(kit, {
                            key: `${stepKey}-u${subIdx}`,
                            mark: STEP_MARK[sub.status],
                            lines: [clipCells(sub.title, Math.max(8, room - 3))],
                            width,
                            indent: 5,
                            dimText: true,
                          }),
                        )}
                    </Box>
                  )
                })}
              </Box>
            )
          })}
        </Box>
      ))}
    </Box>
  )
}

export const HOSTED_CHECK_MS = 2000
export const HOSTED_TTL_MS = 5000
export const HOSTED_POLL_TIMEOUT_MS = 3000

let placement: string | null = null
let watchedPane: string | null = null
let generation = 0
let pollSeq = 0
let appliedSeq = 0
let inFlightGen: number | null = null
let published: boolean | null = null
let writeChain: Promise<void> = Promise.resolve()
let armTimer: Timer | null = null
let checkTimer: Timer | null = null
let expiryTimer: Timer | null = null
let fadeTimer: Timer | null = null
let fadeAt: number | null = null

function unwatchHosted(): void {
  checkTimer?.cancel()
  checkTimer = null
}

function cancelArm(): void {
  armTimer?.cancel()
  armTimer = null
}

function cancelExpiry(): void {
  expiryTimer?.cancel()
  expiryTimer = null
}

export function resetPlanHosting(): void {
  placement = null
  watchedPane = null
  generation += 1
  pollSeq = 0
  appliedSeq = 0
  inFlightGen = null
  published = null
  cancelArm()
  cancelExpiry()
  unwatchHosted()
  fadeTimer?.cancel()
  fadeTimer = null
  fadeAt = null
}

function writeHosted($: EngineInterface, value: boolean, gen: number): Promise<void> {
  const run = async (): Promise<void> => {
    if (gen !== generation) return
    try {
      const current = await read($, plansHostedAtom)
      if (gen !== generation) return
      if (current !== value) await update($, plansHostedAtom, () => value)
      if (gen === generation) published = value
    } catch {
      return
    }
  }
  writeChain = writeChain.then(run, run)
  return writeChain
}

async function panesWithin($: EngineInterface) {
  const pending: { timer?: Timer } = {}
  const expired = new Promise<never>((_, reject) => {
    pending.timer = $.clock.after(HOSTED_POLL_TIMEOUT_MS, () => reject(new Error('pane check timed out')))
  })
  try {
    return await Promise.race([$.ui.panes(), expired])
  } finally {
    pending.timer?.cancel()
  }
}

function armExpiry($: EngineInterface, gen: number): void {
  cancelExpiry()
  expiryTimer = $.clock.after(HOSTED_TTL_MS, () => {
    expiryTimer = null
    void writeHosted($, false, gen)
  })
}

async function pollHosted($: EngineInterface): Promise<void> {
  const gen = generation
  const seq = ++pollSeq
  inFlightGen = gen
  let value = false
  let failed = false
  try {
    const panes = await panesWithin($)
    const pane = panes.find(one => one.id === watchedPane)
    value = pane !== undefined && pane.isPlaced && pane.isShown && placement !== null && placement !== 'widget'
  } catch {
    failed = true
  } finally {
    if (inFlightGen === gen) inFlightGen = null
  }
  if (gen !== generation || seq < appliedSeq) return
  appliedSeq = seq
  if (value) armExpiry($, gen)
  else cancelExpiry()
  if (!value && !failed) unwatchHosted()
  await writeHosted($, value, gen)
}

export function notePaneRender($: EngineInterface, paneId: string, where: string | undefined): void {
  const next = where ?? 'inline'
  const isWidget = next === 'widget'
  if (placement !== next || watchedPane !== paneId) generation += 1
  placement = next
  watchedPane = paneId
  if (isWidget) {
    unwatchHosted()
    cancelExpiry()
  } else if (checkTimer === null) {
    checkTimer = $.clock.every(HOSTED_CHECK_MS, () => {
      void pollHosted($)
    })
  }
  const settled = isWidget ? published === false : published === true
  if (settled || armTimer !== null || (!isWidget && inFlightGen === generation)) return
  armTimer = $.clock.after(1, () => {
    armTimer = null
    if (placement === 'widget') void writeHosted($, false, generation)
    else void pollHosted($)
  })
}

export async function notePaneGone($: EngineInterface): Promise<void> {
  generation += 1
  placement = null
  cancelArm()
  cancelExpiry()
  unwatchHosted()
  await writeHosted($, false, generation)
}

export function schedulePlanFade($: EngineInterface, plans: readonly PlanView[], now: number): void {
  const at = nextFadeAt(plans, now)
  if (at === fadeAt) return
  fadeTimer?.cancel()
  fadeTimer = null
  fadeAt = at
  if (at === null) return
  fadeTimer = $.clock.after(Math.max(1, at - now + 1), () => {
    fadeTimer = null
    fadeAt = null
    $.ui.invalidate('ui.render')
  })
}
