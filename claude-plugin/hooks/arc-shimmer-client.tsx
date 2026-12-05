// Surface-local Arc shimmer & live clock island (runs on the drawing thread with zero hook round-trips).
// Intentionally self-contained (zero runtime imports) so Claude Code's ClientModule sandbox runs it directly.
import type { ClientModule, RenderElement } from 'claude-code'

export type ArcShimmerPhase = 'working' | 'thinking' | 'waiting' | 'done'

export type ArcShimmerProps = {
  text: string
  prefix?: string
  suffix?: string
  startedAt?: number
  now?: number
  phase?: ArcShimmerPhase
  palette?: 'dark' | 'light'
  maxChars?: number
}

export type ShimmerRun = {
  text: string
  color: string
}

export const ARC_SHIMMER_TICK_MS = 80

const DARK_SHIMMER = {
  base: '#71717a',
  mid: '#a1a1aa',
  peak: '#fafafa',
  waiting: '#fbbf24',
  muted: '#8e8e98',
  fade: ['#fafafa', '#d4d4d8', '#a1a1aa', '#71717a'] as const,
}

const LIGHT_SHIMMER = {
  base: '#a1a1aa',
  mid: '#52525b',
  peak: '#09090b',
  waiting: '#d97706',
  muted: '#66666e',
  fade: ['#09090b', '#3f3f46', '#71717a', '#a1a1aa'] as const,
}

const FADE_STEPS = 3

type ShimmerRef = {
  frame: number
  phase: ArcShimmerPhase
  wasActive: boolean
  fadeStep: number
  baseMs: number
  elapsedTicks: number
  lastStartedAt: number | undefined
  lastNow: number | undefined
  hasTimer: boolean
  reducedMotion: boolean
  stop: (() => void) | null
}

export type ArcShimmerState = {
  ref: ShimmerRef
}

function clipLabel(text: string, maxChars: number | undefined): string {
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars < 1) return text
  const limit = Math.floor(maxChars)
  const chars = [...text]
  if (chars.length <= limit) return text
  return limit <= 1 ? chars.slice(0, limit).join('') : `${chars.slice(0, limit - 1).join('')}…`
}

export function formatShimmerTimer(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  const totalSec = Math.floor(safe / 1000)
  const minutes = Math.floor(totalSec / 60)
  const seconds = totalSec % 60
  if (minutes < 60) {
    return `${minutes}:${String(seconds).padStart(2, '0')}`
  }
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return `${hours}:${String(remMin).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function fadeColorForStep(step: number, palette: 'dark' | 'light' = 'dark'): string {
  const stops = palette === 'light' ? LIGHT_SHIMMER.fade : DARK_SHIMMER.fade
  const clamped = Math.max(0, Math.min(stops.length - 1, Math.floor(step)))
  return stops[clamped] ?? '#71717a'
}

export function computeShimmerRuns(
  text: string,
  frame: number,
  palette: 'dark' | 'light' = 'dark',
  reducedMotion = false,
): ShimmerRun[] {
  const colors = palette === 'light' ? LIGHT_SHIMMER : DARK_SHIMMER
  if (text.length === 0) return []
  if (reducedMotion) {
    return [{ text, color: colors.mid }]
  }

  const chars = [...text]
  const span = chars.length + 6
  const head = (Math.max(0, Math.floor(frame)) % span) - 3
  const runs: ShimmerRun[] = []

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!
    const dist = Math.abs(i - head)
    const color = dist === 0 ? colors.peak : dist === 1 ? colors.mid : colors.base
    const prev = runs[runs.length - 1]
    if (prev !== undefined && prev.color === color) {
      prev.text += ch
    } else {
      runs.push({ text: ch, color })
    }
  }

  return runs
}

const isShimmerPhase = (phase: ArcShimmerPhase): boolean => phase === 'working' || phase === 'thinking'

const ArcShimmerClient: ClientModule<ArcShimmerProps, ArcShimmerState> = (props, surface) => {
  const { Text } = surface.elements
  const phase: ArcShimmerPhase = props.phase ?? 'working'
  const palette: 'dark' | 'light' = props.palette === 'light' ? 'light' : 'dark'
  const colors = palette === 'light' ? LIGHT_SHIMMER : DARK_SHIMMER
  const reduced = surface.isMotionReduced === true
  const hasTimer = typeof props.startedAt === 'number' && Number.isFinite(props.startedAt)

  const ref: ShimmerRef = surface.state?.ref ?? {
    frame: 0,
    phase,
    wasActive: isShimmerPhase(phase),
    fadeStep: phase === 'done' ? FADE_STEPS : 0,
    baseMs: 0,
    elapsedTicks: 0,
    lastStartedAt: undefined,
    lastNow: undefined,
    hasTimer,
    reducedMotion: reduced,
    stop: null,
  }

  // Synchronize live clock baseline whenever startedAt or host `now` updates.
  if (hasTimer) {
    if (props.startedAt !== ref.lastStartedAt || (props.now !== undefined && props.now !== ref.lastNow)) {
      const anchorNow = typeof props.now === 'number' && Number.isFinite(props.now) ? props.now : Date.now()
      ref.lastStartedAt = props.startedAt
      ref.lastNow = props.now
      ref.baseMs = Math.max(0, anchorNow - (props.startedAt as number))
      ref.elapsedTicks = 0
    }
  } else {
    ref.lastStartedAt = undefined
    ref.lastNow = undefined
    ref.baseMs = 0
    ref.elapsedTicks = 0
  }

  // Track active -> done fade transition cleanly.
  if (isShimmerPhase(phase)) {
    ref.wasActive = true
    ref.fadeStep = 0
  } else if (phase === 'done') {
    if (ref.phase !== 'done') {
      ref.fadeStep = ref.wasActive && !reduced ? 0 : FADE_STEPS
    }
  } else {
    ref.fadeStep = 0
  }

  ref.phase = phase
  ref.hasTimer = hasTimer
  ref.reducedMotion = reduced

  const needsTicker =
    (isShimmerPhase(phase) && (!reduced || hasTimer)) ||
    (phase === 'waiting' && hasTimer) ||
    (phase === 'done' && !reduced && ref.fadeStep < FADE_STEPS)

  const ensureTicker = () => {
    if (!needsTicker) {
      if (ref.stop !== null) {
        ref.stop()
        ref.stop = null
      }
      return
    }
    if (ref.stop !== null) return
    ref.stop = surface.every(ARC_SHIMMER_TICK_MS, () => {
      if (isShimmerPhase(ref.phase)) {
        ref.elapsedTicks += 1
        if (!ref.reducedMotion) {
          ref.frame += 1
          surface.setState({ ref })
          return
        }
        // Reduced motion with a live clock: redraw only when the displayed second changes.
        if (ref.hasTimer && ref.elapsedTicks % 12 === 0) {
          surface.setState({ ref })
        }
        return
      }
      if (ref.phase === 'waiting') {
        ref.elapsedTicks += 1
        if (ref.hasTimer && ref.elapsedTicks % 12 === 0) {
          surface.setState({ ref })
        }
        return
      }
      if (ref.phase === 'done') {
        if (!ref.reducedMotion && ref.fadeStep < FADE_STEPS) {
          ref.fadeStep += 1
          surface.setState({ ref })
          if (ref.fadeStep >= FADE_STEPS && ref.stop !== null) {
            ref.stop()
            ref.stop = null
          }
          return
        }
        if (ref.stop !== null) {
          ref.stop()
          ref.stop = null
        }
      }
    })
  }

  if (surface.state === undefined) {
    surface.setState({ ref })
  }
  ensureTicker()

  const shownText = clipLabel(props.text ?? '', props.maxChars)
  const prefix = props.prefix ?? ''
  const suffix = props.suffix ?? ''
  const elapsedMs = hasTimer ? ref.baseMs + ref.elapsedTicks * ARC_SHIMMER_TICK_MS : null
  const timerText = elapsedMs !== null ? formatShimmerTimer(elapsedMs) : ''

  let bodyNodes: RenderElement | RenderElement[] | string
  if (phase === 'done') {
    bodyNodes = <Text color={fadeColorForStep(ref.fadeStep, palette)}>{shownText}</Text>
  } else if (phase === 'waiting') {
    bodyNodes = <Text color={colors.waiting}>{shownText}</Text>
  } else {
    const runs = computeShimmerRuns(shownText, ref.frame, palette, reduced)
    bodyNodes = runs.map(run => (
      <Text color={run.color}>
        {run.text}
      </Text>
    ))
  }

  return (
    <Text wrap="truncate-end">
      {prefix !== '' ? <Text color={phase === 'waiting' ? colors.waiting : colors.muted}>{prefix}</Text> : ''}
      {bodyNodes}
      {suffix !== '' ? <Text color={colors.muted}>{suffix}</Text> : ''}
      {timerText !== '' ? (
        <Text color={colors.muted} tabular>
          {` ${timerText}`}
        </Text>
      ) : (
        ''
      )}
    </Text>
  )
}

export function renderArcShimmerFallback(
  ui: { Text: any; Box?: any },
  props: ArcShimmerProps,
): RenderElement {
  const { Text } = ui
  const phase: ArcShimmerPhase = props.phase ?? 'working'
  const palette: 'dark' | 'light' = props.palette === 'light' ? 'light' : 'dark'
  const colors = palette === 'light' ? LIGHT_SHIMMER : DARK_SHIMMER
  const shownText = clipLabel(props.text ?? '', props.maxChars)
  const prefix = props.prefix ?? ''
  const suffix = props.suffix ?? ''
  const hasTimer = typeof props.startedAt === 'number' && Number.isFinite(props.startedAt)
  const anchorNow = typeof props.now === 'number' && Number.isFinite(props.now) ? props.now : Date.now()
  const timerText = hasTimer ? formatShimmerTimer(Math.max(0, anchorNow - (props.startedAt as number))) : ''

  const textColor =
    phase === 'done'
      ? colors.base
      : phase === 'waiting'
        ? colors.waiting
        : colors.mid

  return (
    <Text wrap="truncate-end">
      {prefix !== '' ? <Text color={phase === 'waiting' ? colors.waiting : colors.muted}>{prefix}</Text> : ''}
      <Text color={textColor}>{shownText}</Text>
      {suffix !== '' ? <Text color={colors.muted}>{suffix}</Text> : ''}
      {timerText !== '' ? (
        <Text color={colors.muted} tabular>
          {` ${timerText}`}
        </Text>
      ) : (
        ''
      )}
    </Text>
  )
}

export default ArcShimmerClient
