import { atom, read, update } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'
import { progressLine, sanitizeSwarmText } from './pane-swarm-grid'
import type { SwarmGridKit } from './pane-swarm-grid'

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
  heading: 'Plano',
  stage: 'Etapa',
  untitled: 'Sem título',
  needsInput: 'precisa de você',
  failed: 'falhou',
  finished: 'concluído',
} as const

export const PLAN_LINGER_MS = 5000
export const PLAN_BLOCK_MAX = 3

const PLAN_PARSE_MAX = 32
const STAGE_MAX = 24
const STEP_MAX = 64
const SUBSTEP_MAX = 16
const TITLE_MAX = 120
const NOTE_MAX = 160

const plansAtom = atom({ plugin: 'plan-progress', key: 'plans' } as never, [] as unknown)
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

const clip = (value: string, max: number): string =>
  max <= 1 ? value.slice(0, Math.max(0, max)) : value.length > max ? `${value.slice(0, max - 1)}…` : value

const cleanText = (value: unknown, max: number): string =>
  typeof value === 'string' ? clip(sanitizeSwarmText(value.replace(ANSI_RE, '').replace(CONTROL_RE, ' ')), max) : ''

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
    plans.push({
      id,
      title: cleanText(raw.title, TITLE_MAX) || PLAN_TEXT.untitled,
      kind: raw.kind === 'todo' ? 'todo' : 'plan',
      state: typeof raw.state === 'string' ? (PLAN_STATE.get(raw.state) ?? 'running') : 'running',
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
    return parsePlans(await read($, plansAtom as never))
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

type PlanLook = { glyph: string; color: string; tag: string | null; label: string }

const LOOK: Record<PlanStateName, { glyph: string; color: string; tag: string | null }> = {
  running: { glyph: '●', color: 'success', tag: null },
  needs_input: { glyph: '!', color: 'warning', tag: PLAN_TEXT.needsInput },
  error: { glyph: '✗', color: 'error', tag: PLAN_TEXT.failed },
  done: { glyph: '✓', color: 'success', tag: PLAN_TEXT.finished },
}

export function planLook(plan: PlanView, progress: PlanProgress): PlanLook {
  return { ...LOOK[plan.state], label: `${PLAN_TEXT.heading} (${progress.done}/${progress.total})` }
}

function planHeader(kit: Pick<SwarmGridKit, 'Box' | 'Text'>, plan: PlanView, look: PlanLook, width: number) {
  const { Box, Text } = kit
  return (
    <Box key={`plan-head-${plan.id}`} flexDirection="row" justifyContent="space-between" columnGap={1} width={width}>
      <Box flexShrink={1} overflow="hidden">
        <Text weight="semibold" color="suggestion" wrap="truncate-end">
          {`${PLAN_TEXT.heading} · ${plan.title}`}
        </Text>
      </Box>
      {look.tag !== null && (
        <Box flexShrink={0}>
          <Text color={look.color === 'success' ? undefined : look.color} dimColor={look.color === 'success'} tabular>
            {look.tag}
          </Text>
        </Box>
      )}
    </Box>
  )
}

export function PlanBlock(kit: Pick<SwarmGridKit, 'Box' | 'Text'>, props: { plans: readonly PlanView[]; width: number }) {
  const { Box, Text } = kit
  const { width } = props
  const plans = props.plans.slice(0, PLAN_BLOCK_MAX)
  if (plans.length === 0) return null
  return (
    <Box key="plans-block" flexDirection="column" rowGap={1} width={width}>
      {plans.map(plan => {
        const progress = planProgress(plan)
        const look = planLook(plan, progress)
        const stage = stageLine(progress)
        const alert = plan.state === 'needs_input' || plan.state === 'error'
        const activeMark = STEP_MARK[progress.activeStatus ?? 'active']
        return (
          <Box key={`plan-${plan.id}`} flexDirection="column" width={width}>
            {planHeader({ Box, Text }, plan, look, width)}
            {stage !== null && (
              <Text key={`plan-stage-${plan.id}`} dimColor wrap="truncate-end">
                {stage}
              </Text>
            )}
            {progress.active !== null && (
              <Box key={`plan-active-${plan.id}`} flexDirection="row" columnGap={1} width={width}>
                <Box flexShrink={0}>
                  <Text color={alert ? look.color : activeMark.color}>{activeMark.glyph}</Text>
                </Box>
                <Box flexShrink={1} overflow="hidden">
                  <Text wrap="truncate-end">{progress.active}</Text>
                </Box>
              </Box>
            )}
            {alert && plan.note !== null && (
              <Text key={`plan-note-${plan.id}`} color={look.color} wrap="truncate-end">
                {plan.note}
              </Text>
            )}
            {(progress.total > 0 || plan.state === 'done') &&
              progressLine(
                { Box, Text },
                { key: `plan-bar-${plan.id}`, glyph: look.glyph, color: look.color, label: look.label, percent: progress.percent, width },
              )}
          </Box>
        )
      })}
    </Box>
  )
}

export function PlansList(kit: Pick<SwarmGridKit, 'Box' | 'Text'>, props: { plans: readonly PlanView[]; width: number }) {
  const { Box, Text } = kit
  const { plans, width } = props
  if (plans.length === 0) return null
  const room = Math.max(12, width - 6)
  return (
    <Box key="plans-list" flexDirection="column" rowGap={1} width={width}>
      {plans.map(plan => {
        const progress = planProgress(plan)
        const look = planLook(plan, progress)
        return (
          <Box key={`plist-${plan.id}`} flexDirection="column" width={width}>
            {planHeader({ Box, Text }, plan, look, width)}
            {(progress.total > 0 || plan.state === 'done') &&
              progressLine(
                { Box, Text },
                { key: `plist-bar-${plan.id}`, glyph: look.glyph, color: look.color, label: look.label, percent: progress.percent, width },
              )}
            {plan.stages.map((stage, stageIdx) => {
              const stageSettled = stage.steps.length > 0 && stage.steps.every(step => isSettled(step.status))
              return (
                <Box key={`plist-${plan.id}-s${stageIdx}`} flexDirection="column" width={width}>
                  <Text weight="medium" dimColor={stageSettled} wrap="truncate-end">
                    {`${PLAN_TEXT.stage} ${stageIdx + 1}/${plan.stages.length} · ${stage.name}`}
                  </Text>
                  {stage.steps.map((step, stepIdx) => {
                    const mark = STEP_MARK[step.status]
                    const showSubs = step.status === 'active' || step.status === 'error'
                    return (
                      <Box key={`plist-${plan.id}-s${stageIdx}-t${stepIdx}`} flexDirection="column" width={width}>
                        <Box flexDirection="row" columnGap={1} paddingLeft={2} width={width}>
                          <Box flexShrink={0}>
                            <Text color={mark.color} dimColor={mark.dimColor}>
                              {mark.glyph}
                            </Text>
                          </Box>
                          <Box flexShrink={1} overflow="hidden">
                            <Text dimColor={step.status === 'done' || step.status === 'skipped'} wrap="truncate-end">
                              {clip(step.title, room)}
                            </Text>
                          </Box>
                        </Box>
                        {showSubs &&
                          step.substeps.map((sub, subIdx) => {
                            const subMark = STEP_MARK[sub.status]
                            return (
                              <Box
                                key={`plist-${plan.id}-s${stageIdx}-t${stepIdx}-u${subIdx}`}
                                flexDirection="row"
                                columnGap={1}
                                paddingLeft={5}
                                width={width}
                              >
                                <Box flexShrink={0}>
                                  <Text color={subMark.color} dimColor={subMark.dimColor}>
                                    {subMark.glyph}
                                  </Text>
                                </Box>
                                <Box flexShrink={1} overflow="hidden">
                                  <Text dimColor wrap="truncate-end">
                                    {clip(sub.title, Math.max(8, room - 3))}
                                  </Text>
                                </Box>
                              </Box>
                            )
                          })}
                      </Box>
                    )
                  })}
                </Box>
              )
            })}
          </Box>
        )
      })}
    </Box>
  )
}

export const HOSTED_CHECK_MS = 2000

let placement: string | null = null
let watchedPane: string | null = null
let wanted = false
let published: boolean | null = null
let publishTimer: Timer | null = null
let checkTimer: Timer | null = null
let fadeTimer: Timer | null = null
let fadeAt: number | null = null

function unwatchHosted(): void {
  checkTimer?.cancel()
  checkTimer = null
}

export function resetPlanHosting(): void {
  placement = null
  watchedPane = null
  wanted = false
  published = null
  publishTimer?.cancel()
  publishTimer = null
  unwatchHosted()
  fadeTimer?.cancel()
  fadeTimer = null
  fadeAt = null
}

async function writeHosted($: EngineInterface, value: boolean): Promise<void> {
  try {
    if ((await read($, plansHostedAtom)) !== value) await update($, plansHostedAtom, () => value)
    published = value
  } catch {
    return
  }
}

async function publishHosted($: EngineInterface, value: boolean): Promise<void> {
  wanted = value
  publishTimer?.cancel()
  publishTimer = null
  if (!value) unwatchHosted()
  await writeHosted($, value)
}

export async function resyncPlansHosted($: EngineInterface): Promise<void> {
  let panes: readonly { id: string; isPlaced: boolean; isShown: boolean }[]
  try {
    panes = await $.ui.panes()
  } catch {
    return
  }
  const pane = panes.find(one => one.id === watchedPane)
  await publishHosted($, pane !== undefined && pane.isPlaced && pane.isShown && placement !== 'widget')
}

export function notePaneRender($: EngineInterface, paneId: string, where: string | undefined): void {
  placement = where ?? null
  watchedPane = paneId
  wanted = where !== 'widget'
  if (!wanted) unwatchHosted()
  else if (checkTimer === null) {
    checkTimer = $.clock.every(HOSTED_CHECK_MS, () => {
      void resyncPlansHosted($)
    })
  }
  if (publishTimer !== null || published === wanted) return
  publishTimer = $.clock.after(1, () => {
    publishTimer = null
    void writeHosted($, wanted)
  })
}

export async function notePaneGone($: EngineInterface): Promise<void> {
  placement = null
  await publishHosted($, false)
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
