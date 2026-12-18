import { atom, read, update } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'
import { progressLine, sanitizeSwarmText } from './pane-swarm-grid'
import type { SwarmGridKit } from './pane-swarm-grid'
import { clampLines } from './pane-text'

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
  heading: 'Plan',
  stage: 'Stage',
  untitled: 'Untitled',
  needsInput: 'needs you',
  failed: 'failed',
  finished: 'done',
} as const

export const planMoreText = (count: number): string => `+${count} ${count === 1 ? 'plan' : 'plans'} · Tasks tab`

export const PLAN_LINGER_MS = 5000
export const PLAN_BLOCK_MAX = 3
export const PLAN_TEXT_LINES = 2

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

type PlanLook = { glyph: string; color: string; tag: string | null; label: string; shortLabel: string }

const LOOK: Record<PlanStateName, { glyph: string; color: string; tag: string | null }> = {
  running: { glyph: '●', color: 'success', tag: null },
  needs_input: { glyph: '!', color: 'warning', tag: PLAN_TEXT.needsInput },
  error: { glyph: '✗', color: 'error', tag: PLAN_TEXT.failed },
  done: { glyph: '✓', color: 'success', tag: PLAN_TEXT.finished },
}

export function planLook(plan: PlanView, progress: PlanProgress): PlanLook {
  const count = `${progress.done}/${progress.total}`
  return { ...LOOK[plan.state], label: `${PLAN_TEXT.heading} (${count})`, shortLabel: count }
}

function wrappedText(kit: Pick<SwarmGridKit, 'Box' | 'Text'>, props: { keyBase: string; text: string; width: number } & Record<string, unknown>) {
  const { Box, Text } = kit
  const { keyBase, text, width, ...style } = props
  const lines = clampLines(text, Math.max(4, width), PLAN_TEXT_LINES)
  return lines.map((line, idx) => (
    <Box key={`${keyBase}-${idx}`} width={width}>
      <Text {...style} wrap="truncate-end">
        {line}
      </Text>
    </Box>
  ))
}

const TAG_INLINE_MIN = 20

function planHeader(kit: Pick<SwarmGridKit, 'Box' | 'Text'>, plan: PlanView, look: PlanLook, width: number) {
  const { Box, Text } = kit
  const tagRoom = look.tag === null ? 0 : look.tag.length + 1
  const inlineTag = look.tag !== null && width - tagRoom >= TAG_INLINE_MIN
  const lines = clampLines(`${PLAN_TEXT.heading} · ${plan.title}`, Math.max(8, inlineTag ? width - tagRoom : width), PLAN_TEXT_LINES)
  const tagText = look.tag === null ? null : (
    <Text color={look.color === 'success' ? undefined : look.color} dimColor={look.color === 'success'} tabular wrap="truncate-end">
      {look.tag}
    </Text>
  )
  return (
    <Box key={`plan-head-${plan.id}`} flexDirection="column" width={width}>
      {lines.map((line, idx) => (
        <Box key={`plan-head-${plan.id}-${idx}`} flexDirection="row" justifyContent="space-between" columnGap={1} width={width}>
          <Box flexShrink={1} overflow="hidden">
            <Text weight="semibold" color="suggestion" wrap="truncate-end">
              {line}
            </Text>
          </Box>
          {idx === 0 && inlineTag && <Box flexShrink={0}>{tagText}</Box>}
        </Box>
      ))}
      {!inlineTag && tagText !== null && <Box key={`plan-tag-${plan.id}`} width={width}>{tagText}</Box>}
    </Box>
  )
}

export function PlanBlock(
  kit: Pick<SwarmGridKit, 'Box' | 'Button' | 'Text'>,
  props: { plans: readonly PlanView[]; width: number; onMore?: () => void | Promise<unknown> },
) {
  const { Box, Button, Text } = kit
  const { width } = props
  const plans = props.plans.slice(0, PLAN_BLOCK_MAX)
  const hidden = props.plans.length - plans.length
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
            {stage !== null &&
              wrappedText({ Box, Text }, { keyBase: `plan-stage-${plan.id}`, text: stage, width, dimColor: true })}
            {progress.active !== null && (
              <Box key={`plan-active-${plan.id}`} flexDirection="row" columnGap={1} width={width}>
                <Box flexShrink={0}>
                  <Text color={alert ? look.color : activeMark.color}>{activeMark.glyph}</Text>
                </Box>
                <Box flexDirection="column" flexShrink={1} overflow="hidden">
                  {clampLines(progress.active, Math.max(4, width - 2), PLAN_TEXT_LINES).map((line, idx) => (
                    <Text key={`plan-active-${plan.id}-${idx}`} wrap="truncate-end">
                      {line}
                    </Text>
                  ))}
                </Box>
              </Box>
            )}
            {alert &&
              plan.note !== null &&
              wrappedText({ Box, Text }, { keyBase: `plan-note-${plan.id}`, text: plan.note, width, color: look.color })}
            {(progress.total > 0 || plan.state === 'done') &&
              progressLine(
                { Box, Text },
                {
                  key: `plan-bar-${plan.id}`,
                  glyph: look.glyph,
                  color: look.color,
                  label: look.label,
                  shortLabel: look.shortLabel,
                  percent: progress.percent,
                  width,
                },
              )}
          </Box>
        )
      })}
      {hidden > 0 &&
        (props.onMore === undefined ? (
          <Text key="plans-more" dimColor wrap="truncate-end">
            {planMoreText(hidden)}
          </Text>
        ) : (
          <Button key="plans-more" plain dimColor label={planMoreText(hidden)} onPress={props.onMore} />
        ))}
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
            {(plan.state === 'needs_input' || plan.state === 'error') &&
              plan.note !== null &&
              wrappedText({ Box, Text }, { keyBase: `plist-note-${plan.id}`, text: plan.note, width, color: look.color })}
            {(progress.total > 0 || plan.state === 'done') &&
              progressLine(
                { Box, Text },
                {
                  key: `plist-bar-${plan.id}`,
                  glyph: look.glyph,
                  color: look.color,
                  label: look.label,
                  shortLabel: look.shortLabel,
                  percent: progress.percent,
                  width,
                },
              )}
            {plan.stages.map((stage, stageIdx) => {
              const stageSettled = stage.steps.length > 0 && stage.steps.every(step => isSettled(step.status))
              return (
                <Box key={`plist-${plan.id}-s${stageIdx}`} flexDirection="column" width={width}>
                  {wrappedText(
                    { Box, Text },
                    {
                      keyBase: `plist-${plan.id}-s${stageIdx}-name`,
                      text: `${PLAN_TEXT.stage} ${stageIdx + 1}/${plan.stages.length} · ${stage.name}`,
                      width,
                      weight: 'medium',
                      dimColor: stageSettled,
                    },
                  )}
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
let generation = 0
let pollSeq = 0
let appliedSeq = 0
let inFlightGen: number | null = null
let published: boolean | null = null
let writeChain: Promise<void> = Promise.resolve()
let armTimer: Timer | null = null
let checkTimer: Timer | null = null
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

export function resetPlanHosting(): void {
  placement = null
  watchedPane = null
  generation += 1
  pollSeq = 0
  appliedSeq = 0
  inFlightGen = null
  published = null
  cancelArm()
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

async function pollHosted($: EngineInterface): Promise<void> {
  const gen = generation
  const seq = ++pollSeq
  inFlightGen = gen
  let value = false
  let failed = false
  try {
    const panes = await $.ui.panes()
    const pane = panes.find(one => one.id === watchedPane)
    value = pane !== undefined && pane.isPlaced && pane.isShown && placement !== null && placement !== 'widget'
  } catch {
    failed = true
  } finally {
    if (inFlightGen === gen) inFlightGen = null
  }
  if (gen !== generation || seq < appliedSeq) return
  appliedSeq = seq
  if (!value && !failed) unwatchHosted()
  await writeHosted($, value, gen)
}

export function notePaneRender($: EngineInterface, paneId: string, where: string | undefined): void {
  const next = where ?? 'inline'
  if (placement !== next || watchedPane !== paneId) generation += 1
  placement = next
  watchedPane = paneId
  if (next === 'widget') unwatchHosted()
  else if (checkTimer === null) {
    checkTimer = $.clock.every(HOSTED_CHECK_MS, () => {
      void pollHosted($)
    })
  }
  const settled = next === 'widget' ? published === false : published === true
  if (settled || armTimer !== null || inFlightGen === generation) return
  armTimer = $.clock.after(1, () => {
    armTimer = null
    void pollHosted($)
  })
}

export async function notePaneGone($: EngineInterface): Promise<void> {
  generation += 1
  placement = null
  cancelArm()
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
