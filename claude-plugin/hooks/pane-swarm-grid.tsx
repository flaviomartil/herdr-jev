import type { Signal } from './pane-signal'
import { redactSecrets } from './receipts'

export const SWARM_GRID_THRESHOLD = 6
export const SWARM_DONE_PREVIEW_ACTIVE = 3
export const SWARM_DONE_PREVIEW_COMPLETE = 12
export const BRAILLE_LEVELS = ['⠀', '⣀', '⣄', '⣤', '⣦', '⣶', '⣷', '⣿'] as const

const BIDI_INVISIBLE_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g
const HOME_PATH_RE = /(?<![A-Za-z0-9._\-/])\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/|[^A-Za-z0-9._-]|$)/g

export function sanitizeSwarmText(text: string): string {
  if (text === '') return ''
  return redactSecrets(text.replace(/\r\n?/g, '\n'))
    .replace(BIDI_INVISIBLE_RE, '')
    .replace(HOME_PATH_RE, '~')
    .replace(/\s+/g, ' ')
    .trim()
}

export type SwarmGridKit = {
  Box: any
  Button: any
  Text: any
}

export type SwarmGridState = 'working' | 'queued' | 'done' | 'failed'

export type SwarmGridItem = {
  id: string
  name: string
  color?: string
  cli: string
  model: string
  effort: string | null
  state: SwarmGridState
  signal: Signal
  statusWord: string
  percent: number | null
  steps: number
  snippet: string
  title?: string | null
  elapsed?: string
  tokens?: string
  isGone: boolean
}

export type BrailleBarView = {
  chars: string
  color?: string
  dimColor: boolean
}

const clip = (text: string, max: number): string =>
  max <= 1 ? text.slice(0, Math.max(0, max)) : text.length > max ? `${text.slice(0, max - 1)}…` : text

export function gridColumnsForWidth(width: number): 1 | 2 | 3 | 4 {
  if (width >= 140) return 4
  if (width >= 100) return 3
  if (width >= 66) return 2
  return 1
}

export function formatSwarmIndex(index: number): string {
  return String(index + 1).padStart(3, '0')
}

function fractionalBraille(percent: number, slots: number): string {
  const clamped = Math.max(0, Math.min(100, percent))
  const totalUnits = Math.round((clamped / 100) * slots * 7)
  let out = ''
  for (let i = 0; i < slots; i += 1) {
    const level = Math.max(0, Math.min(7, totalUnits - i * 7))
    out += BRAILLE_LEVELS[level] ?? '⠀'
  }
  return out
}

function shimmerBraille(slots: number, tick: number, seed: number, steps: number, reducedMotion: boolean): string {
  if (reducedMotion) {
    const basePct = steps > 0 ? Math.min(80, 35 + (steps % 4) * 12) : 45
    return fractionalBraille(basePct, slots)
  }
  const period = Math.max(1, (slots - 1) * 2)
  const phase = Math.abs(tick + seed * 2 + steps) % period
  const peak = phase < slots ? phase : period - phase
  let out = ''
  for (let i = 0; i < slots; i += 1) {
    const dist = Math.abs(i - peak)
    const level = dist === 0 ? 7 : dist === 1 ? 6 : dist === 2 ? 3 : dist === 3 ? 1 : 0
    out += BRAILLE_LEVELS[level] ?? '⠀'
  }
  return out
}

export function brailleBar(input: {
  state: SwarmGridState
  signal: Signal
  percent: number | null
  slots: number
  tick: number
  seed: number
  steps: number
  reducedMotion: boolean
}): BrailleBarView {
  const slots = Math.max(4, Math.min(10, Math.floor(input.slots)))
  if (input.state === 'done') {
    return { chars: '⣿'.repeat(slots), color: 'success', dimColor: false }
  }
  if (input.state === 'failed') {
    const chars =
      input.percent !== null
        ? fractionalBraille(input.percent, slots)
        : `${'⣿'.repeat(Math.max(1, Math.floor(slots / 2)))}${'⣶'}${'⠀'.repeat(Math.max(0, slots - Math.floor(slots / 2) - 1))}`
    return { chars, color: 'error', dimColor: false }
  }
  if (input.state === 'queued' || input.signal === 'gone') {
    return { chars: `⣀${'⠀'.repeat(slots - 1)}`, color: 'inactive', dimColor: true }
  }
  const color =
    input.signal === 'waiting' || input.signal === 'slow'
      ? 'warning'
      : input.signal === 'quiet'
        ? 'inactive'
        : 'success'
  const dimColor = input.signal === 'quiet'
  const chars =
    input.percent !== null
      ? fractionalBraille(input.percent, slots)
      : shimmerBraille(slots, input.tick, input.seed, input.steps, input.reducedMotion)
  return { chars, color, dimColor }
}

export function statusGlyphFor(state: SwarmGridState, signal: Signal): { glyph: string; color?: string; dimColor?: boolean } {
  if (state === 'done') return { glyph: '✓', color: 'success' }
  if (state === 'failed') return { glyph: '✗', color: 'error' }
  if (signal === 'waiting') return { glyph: '!', color: 'warning' }
  if (signal === 'slow') return { glyph: '…', color: 'warning' }
  if (state === 'queued' || signal === 'gone') return { glyph: '○', color: 'inactive', dimColor: true }
  if (signal === 'quiet') return { glyph: '●', color: 'inactive', dimColor: true }
  return { glyph: '●', color: 'success' }
}

export function aggregateProgressLabel(activeCount: number, doneCount: number, failedCount: number, totalCount: number): {
  glyph: string
  color: string
  label: string
  percent: number
} {
  const safeTotal = Math.max(1, totalCount)
  if (activeCount > 0) {
    const percent = Math.round((doneCount / safeTotal) * 100)
    return {
      glyph: '●',
      color: 'success',
      label: `Working (${doneCount}/${totalCount})`,
      percent,
    }
  }
  if (failedCount > 0) {
    const percent = Math.round((doneCount / safeTotal) * 100)
    return {
      glyph: '✗',
      color: 'warning',
      label: `Complete (${doneCount}/${totalCount} · ${failedCount} failed)`,
      percent,
    }
  }
  return {
    glyph: '✓',
    color: 'success',
    label: `Complete (${totalCount}/${totalCount})`,
    percent: totalCount > 0 ? 100 : 0,
  }
}

export const PROGRESS_BAR_MIN = 6
export const PROGRESS_BAR_MAX = 28

export type ProgressLayout = { label: string; barWidth: number }

export function progressLayout(width: number, label: string, shortLabel: string | undefined, percentText: string): ProgressLayout {
  const room = Math.max(0, width)
  const withBar = (text: string): number => room - (1 + text.length + percentText.length + 3)
  const bare = (text: string): number => 1 + text.length + percentText.length + 2
  const short = shortLabel !== undefined && shortLabel.length < label.length ? shortLabel : undefined
  const fullBar = withBar(label)
  if (fullBar >= PROGRESS_BAR_MIN) return { label, barWidth: Math.min(PROGRESS_BAR_MAX, fullBar) }
  if (short !== undefined) {
    const shortBar = withBar(short)
    if (shortBar >= PROGRESS_BAR_MIN) return { label: short, barWidth: Math.min(PROGRESS_BAR_MAX, shortBar) }
  }
  if (bare(label) <= room) return { label, barWidth: 0 }
  return { label: short ?? label, barWidth: 0 }
}

export function progressLine(
  kit: Pick<SwarmGridKit, 'Box' | 'Text'>,
  props: {
    key: string
    glyph: string
    color: string
    label: string
    shortLabel?: string
    percent: number
    width: number
    marginTop?: number
  },
) {
  const { Box, Text } = kit
  const { glyph, color, percent, width } = props
  const clamped = Math.max(0, Math.min(100, percent))
  const percentText = `${Math.round(clamped)}%`
  const layout = progressLayout(width, props.label, props.shortLabel, percentText)
  const filled = Math.round((clamped / 100) * layout.barWidth)
  const free = Math.max(0, layout.barWidth - filled)
  return (
    <Box key={props.key} flexDirection="row" columnGap={1} marginTop={props.marginTop ?? 0} width={width}>
      <Box flexShrink={0}>
        <Text color={color}>{glyph}</Text>
      </Box>
      <Box flexShrink={1} overflow="hidden">
        <Text weight="semibold" color={color === 'warning' || color === 'error' ? color : undefined} tabular wrap="truncate-end">
          {layout.label}
        </Text>
      </Box>
      {layout.barWidth > 0 && (
        <Box flexDirection="row" flexShrink={0}>
          {filled > 0 && <Text color={color}>{'━'.repeat(filled)}</Text>}
          {free > 0 && <Text dimColor>{'─'.repeat(free)}</Text>}
        </Box>
      )}
      <Box flexShrink={0}>
        <Text dimColor tabular>{percentText}</Text>
      </Box>
    </Box>
  )
}

export function partitionSwarmItems(items: readonly SwarmGridItem[]): {
  live: SwarmGridItem[]
  done: SwarmGridItem[]
} {
  const waiting: SwarmGridItem[] = []
  const working: SwarmGridItem[] = []
  const queued: SwarmGridItem[] = []
  const gone: SwarmGridItem[] = []
  const failed: SwarmGridItem[] = []
  const done: SwarmGridItem[] = []

  for (const item of items) {
    if (item.state === 'done') {
      done.push(item)
    } else if (item.state === 'failed') {
      failed.push(item)
    } else if (item.isGone) {
      gone.push(item)
    } else if (item.state === 'working' && item.signal === 'waiting') {
      waiting.push(item)
    } else if (item.state === 'working') {
      working.push(item)
    } else {
      queued.push(item)
    }
  }

  return {
    live: [...waiting, ...working, ...queued, ...gone, ...failed],
    done,
  }
}

export function SwarmGridView(
  kit: SwarmGridKit,
  props: {
    items: readonly SwarmGridItem[]
    width: number
    tick: number
    reducedMotion: boolean
    expanded: Readonly<Record<string, boolean>>
    goneCount: number
    showAllDone?: boolean
    onToggleShowAllDone?: () => void | Promise<unknown>
    onToggleExpand: (id: string) => void | Promise<unknown>
    onToggleView: () => void | Promise<unknown>
    onStopMissing?: () => void | Promise<unknown>
    renderDrawer: (id: string, indexLabel: string, showStop: boolean) => unknown
  },
) {
  const { Box, Button, Text } = kit
  const {
    items,
    width,
    tick,
    reducedMotion,
    expanded,
    goneCount,
    onToggleShowAllDone,
    onToggleExpand,
    onToggleView,
    onStopMissing,
    renderDrawer,
  } = props
  const showAllDone = props.showAllDone === true

  const { live: liveItems, done: doneItems } = partitionSwarmItems(items)

  const cols = Math.min(gridColumnsForWidth(width), Math.max(1, items.length)) as 1 | 2 | 3 | 4
  const colGap = cols > 1 ? 2 : 0
  const cellW = Math.max(20, Math.floor((width - colGap * (cols - 1)) / cols))
  const contentW = Math.max(18, cellW - 1)
  const barSlots = 5

  const waitingCount = items.filter(i => i.state === 'working' && !i.isGone && i.signal === 'waiting').length
  const workingCount = items.filter(i => (i.state === 'working' || i.state === 'queued') && !i.isGone && i.signal !== 'waiting').length
  const activeCount = workingCount + waitingCount
  const doneCount = doneItems.length
  const failedCount = items.filter(i => i.state === 'failed').length
  const totalCount = items.length

  const doneLimit = activeCount > 0 ? SWARM_DONE_PREVIEW_ACTIVE : SWARM_DONE_PREVIEW_COMPLETE
  const canCollapseDone = doneItems.length > doneLimit
  const visibleDoneItems = showAllDone || !canCollapseDone ? doneItems : doneItems.slice(0, doneLimit)
  const showDoneHeader = doneItems.length > 0 && (liveItems.length > 0 || canCollapseDone)

  const liveIndexed = liveItems.map((item, index) => ({ item, index }))
  const doneIndexed = doneItems.map((item, offset) => ({ item, index: liveItems.length + offset }))
  const visibleDoneIndexed = visibleDoneItems.map((item, offset) => ({ item, index: liveItems.length + offset }))

  const chunkEntries = (entries: { item: SwarmGridItem; index: number }[]) => {
    const rows: { item: SwarmGridItem; index: number }[][] = []
    for (let i = 0; i < entries.length; i += cols) {
      rows.push(entries.slice(i, i + cols))
    }
    return rows
  }

  const liveChunked = chunkEntries(liveIndexed)
  const doneChunked = chunkEntries(visibleDoneIndexed)

  const expandedEntries = [...liveIndexed, ...doneIndexed].filter(({ item }) => expanded[item.id] === true)

  const agg = aggregateProgressLabel(activeCount, doneCount, failedCount, totalCount)

  const renderLiveCell = (item: SwarmGridItem, index: number) => {
    const idxText = formatSwarmIndex(index)
    const isOpen = expanded[item.id] === true
    const bar = brailleBar({
      state: item.state,
      signal: item.signal,
      percent: item.percent,
      slots: barSlots,
      tick,
      seed: index,
      steps: item.steps,
      reducedMotion,
    })
    const mark = statusGlyphFor(item.state, item.signal)
    const cleanTitle = sanitizeSwarmText(item.title ?? '')
    const cleanSnippetText = sanitizeSwarmText(item.snippet)
    const hasTitle = cleanTitle !== ''
    const basePrimary = hasTitle
      ? cleanTitle
      : cols >= 2 && cleanSnippetText !== '' && cleanSnippetText !== item.name
        ? `${item.name} · ${cleanSnippetText}`
        : item.name
    const primaryWithCli =
      item.cli !== 'claude' && contentW >= 34 && !basePrimary.toLowerCase().startsWith(item.cli.toLowerCase())
        ? `${item.cli} · ${basePrimary}`
        : basePrimary
    const rightMetric = cols === 1 ? [item.elapsed ?? '', item.tokens ?? ''].filter(Boolean).join(' · ') : ''
    const primaryWeight = item.state === 'queued' || item.isGone ? 'regular' : 'semibold'
    const primaryColor =
      item.state === 'failed'
        ? 'error'
        : item.signal === 'waiting'
          ? 'warning'
          : !hasTitle
            ? (item.color ?? 'remember')
            : undefined
    const primaryDim = item.state === 'queued' || item.isGone

    if (cols >= 2) {
      const fixedWidth = idxText.length + 1 + barSlots + 1 + (mark.glyph !== '' ? 2 : 0)
      const primaryText = clip(primaryWithCli, Math.max(6, contentW - fixedWidth))
      return (
        <Box key={`swarm-cell-${item.id}`} width={cellW} flexShrink={0}>
          <Button
            key={`tg-${item.id}`}
            plain
            label={`${idxText} ${item.name} ${item.statusWord}`}
            hover={{ color: 'text' }}
            onPress={() => void onToggleExpand(item.id)}
          >
            <Box flexDirection="row" columnGap={1} width={contentW} overflow="hidden">
              <Box flexShrink={0}>
                <Text
                  color={isOpen ? 'suggestion' : undefined}
                  dimColor={!isOpen}
                  weight={isOpen ? 'semibold' : 'regular'}
                  underline={isOpen}
                  tabular
                >
                  {idxText}
                </Text>
              </Box>
              <Box flexShrink={0}>
                <Text color={bar.color} dimColor={bar.dimColor}>
                  {bar.chars}
                </Text>
              </Box>
              {mark.glyph !== '' && (
                <Box flexShrink={0}>
                  <Text color={mark.color} dimColor={mark.dimColor}>
                    {mark.glyph}
                  </Text>
                </Box>
              )}
              <Box flexGrow={1} flexShrink={1} overflow="hidden">
                <Text
                  weight={primaryWeight}
                  color={primaryColor}
                  dimColor={primaryDim}
                  wrap="truncate-end"
                >
                  {primaryText}
                </Text>
              </Box>
            </Box>
          </Button>
        </Box>
      )
    }

    const fixedWidth = (mark.glyph !== '' ? 2 : 0) + barSlots + 1 + (rightMetric !== '' ? rightMetric.length + 1 : 0)
    const primaryText = clip(primaryWithCli, Math.max(6, contentW - fixedWidth))
    const secondaryDetail =
      cleanSnippetText !== '' &&
      cleanSnippetText !== cleanTitle &&
      cleanSnippetText !== primaryWithCli &&
      cleanSnippetText !== item.name
        ? cleanSnippetText
        : ''

    return (
      <Box key={`swarm-cell-${item.id}`} width={cellW} flexShrink={0}>
        <Button
          key={`tg-${item.id}`}
          plain
          label={`${idxText} ${item.name} ${item.statusWord}`}
          hover={{ color: 'text' }}
          onPress={() => void onToggleExpand(item.id)}
        >
          <Box flexDirection="column" width={contentW}>
            <Box flexDirection="row" columnGap={1} width={contentW}>
              <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
                {mark.glyph !== '' && (
                  <Box flexShrink={0}>
                    <Text color={mark.color} dimColor={mark.dimColor}>
                      {mark.glyph}
                    </Text>
                  </Box>
                )}
                <Box flexShrink={0}>
                  <Text color={bar.color} dimColor={bar.dimColor}>
                    {bar.chars}
                  </Text>
                </Box>
                <Box flexGrow={1} flexShrink={1} overflow="hidden">
                  <Text
                    weight={primaryWeight}
                    color={primaryColor}
                    dimColor={primaryDim}
                    underline={isOpen}
                    wrap="truncate-end"
                  >
                    {primaryText}
                  </Text>
                </Box>
              </Box>
              {rightMetric !== '' && (
                <Box flexShrink={0}>
                  <Text dimColor tabular wrap="truncate-end">
                    {rightMetric}
                  </Text>
                </Box>
              )}
            </Box>
            {secondaryDetail !== '' && (
              <Box paddingLeft={2} width={contentW}>
                <Text dimColor wrap="truncate-end">
                  {clip(secondaryDetail, Math.max(10, contentW - 2))}
                </Text>
              </Box>
            )}
          </Box>
        </Button>
      </Box>
    )
  }

  const renderDoneCell = (item: SwarmGridItem, index: number) => {
    const idxText = formatSwarmIndex(index)
    const isOpen = expanded[item.id] === true
    const mark = statusGlyphFor(item.state, item.signal)
    const cleanTitle = sanitizeSwarmText(item.title ?? '')
    const cleanSnippetText = sanitizeSwarmText(item.snippet)
    const baseLabel =
      cleanTitle !== ''
        ? cleanTitle
        : cleanSnippetText !== '' && cleanSnippetText !== item.name
          ? `${item.name} · ${cleanSnippetText}`
          : item.name
    const doneWithCli =
      item.cli !== 'claude' && contentW >= 34 && !baseLabel.toLowerCase().startsWith(item.cli.toLowerCase())
        ? `${item.cli} · ${baseLabel}`
        : baseLabel
    const rightMetric = cols === 1 ? [item.elapsed ?? '', item.tokens ?? ''].filter(Boolean).join(' · ') : ''
    const fixedWidth = (mark.glyph !== '' ? 2 : 0) + (rightMetric !== '' ? rightMetric.length + 1 : 0)
    const doneText = clip(doneWithCli, Math.max(6, contentW - fixedWidth))

    return (
      <Box key={`swarm-cell-${item.id}`} width={cellW} flexShrink={0}>
        <Button
          key={`tg-${item.id}`}
          plain
          label={`${idxText} ${item.name} ${item.statusWord}`}
          hover={{ color: 'text' }}
          onPress={() => void onToggleExpand(item.id)}
        >
          <Box flexDirection="row" columnGap={1} width={contentW}>
            <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1} overflow="hidden">
              {mark.glyph !== '' && (
                <Box flexShrink={0}>
                  <Text color={mark.color} dimColor>
                    {mark.glyph}
                  </Text>
                </Box>
              )}
              <Box flexGrow={1} flexShrink={1} overflow="hidden">
                <Text dimColor underline={isOpen} wrap="truncate-end">
                  {doneText}
                </Text>
              </Box>
            </Box>
            {rightMetric !== '' && (
              <Box flexShrink={0}>
                <Text dimColor tabular wrap="truncate-end">
                  {rightMetric}
                </Text>
              </Box>
            )}
          </Box>
        </Button>
      </Box>
    )
  }

  return (
    <Box key="swarm-grid" flexDirection="column" width={width}>
      <Box key="swarm-header" flexDirection="column" width={width}>
        <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
          <Box flexDirection="row" columnGap={1} flexShrink={1}>
            <Text weight="semibold" color="suggestion" tabular wrap="truncate-end">
              {`Agent Swarm · ${workingCount} working · ${doneCount}/${totalCount} done`}
            </Text>
            {waitingCount > 0 && (
              <Box flexShrink={0}>
                <Text color="warning" tabular>{`· ${waitingCount} waiting`}</Text>
              </Box>
            )}
            {failedCount > 0 && (
              <Box flexShrink={0}>
                <Text color="error" tabular>{`· ${failedCount} failed`}</Text>
              </Box>
            )}
          </Box>
          <Box flexDirection="row" columnGap={1} flexShrink={0}>
            {goneCount > 0 && onStopMissing !== undefined && (
              <Button
                key="kill-gone"
                plain
                dimColor
                label={`Stop missing (${goneCount})`}
                onPress={onStopMissing}
              />
            )}
            <Button
              key="view-toggle"
              plain
              dimColor
              hotkey="g"
              label="Cards"
              onPress={onToggleView}
            />
          </Box>
        </Box>
        <Text key="swarm-divider" color="suggestion" dimColor wrap="truncate-end">
          {'─'.repeat(Math.max(12, width))}
        </Text>
      </Box>

      {liveChunked.length > 0 && (
        <Box key="swarm-cells" flexDirection="column" width={width}>
          {liveChunked.map((rowItems, rowIndex) => (
            <Box key={`swarm-row-${rowIndex}`} flexDirection="row" columnGap={colGap} width={width}>
              {rowItems.map(({ item, index }) => renderLiveCell(item, index))}
            </Box>
          ))}
        </Box>
      )}

      {showDoneHeader && (
        <Box
          key="swarm-done-header"
          flexDirection="row"
          justifyContent="space-between"
          columnGap={1}
          marginTop={liveItems.length > 0 ? 1 : 0}
          width={width}
        >
          <Box flexShrink={1} overflow="hidden">
            <Text size="caption" dimColor tabular wrap="truncate-end">
              {`Completed · ${doneItems.length}`}
            </Text>
          </Box>
          {canCollapseDone && onToggleShowAllDone !== undefined && (
            <Box flexShrink={0}>
              <Button
                key="swarm-done-toggle"
                plain
                dimColor
                label={showAllDone ? 'Collapse' : `Show all (${doneItems.length})`}
                onPress={onToggleShowAllDone}
              />
            </Box>
          )}
          {canCollapseDone && onToggleShowAllDone === undefined && !showAllDone && (
            <Box flexShrink={0}>
              <Text size="caption" dimColor tabular>
                {`+${doneItems.length - visibleDoneItems.length} more`}
              </Text>
            </Box>
          )}
        </Box>
      )}

      {doneChunked.length > 0 && (
        <Box key="swarm-done-cells" flexDirection="column" width={width}>
          {doneChunked.map((rowItems, rowIndex) => (
            <Box key={`swarm-done-row-${rowIndex}`} flexDirection="row" columnGap={colGap} width={width}>
              {rowItems.map(({ item, index }) => renderDoneCell(item, index))}
            </Box>
          ))}
        </Box>
      )}

      {expandedEntries.length > 0 && (
        <Box key="swarm-drawers" flexDirection="column" marginTop={1} width={width}>
          {expandedEntries.map(({ item, index }) => {
            const idxText = formatSwarmIndex(index)
            const showStop = item.state === 'working' || item.state === 'queued'
            return (
              <Box key={`swarm-drawer-${item.id}`} flexDirection="column" width={width}>
                <Text size="caption" color="suggestion" weight="semibold" wrap="truncate-end">
                  {`${idxText} · ${item.name}${item.model !== '?' && item.model !== '' ? ` [${item.effort ? `${item.model}·${item.effort}` : item.model}]` : ''}`}
                </Text>
                {renderDrawer(item.id, idxText, showStop)}
              </Box>
            )
          })}
        </Box>
      )}

      {progressLine(
        { Box, Text },
        {
          key: 'swarm-footer',
          glyph: agg.glyph,
          color: agg.color,
          label: agg.label,
          shortLabel: `${doneCount}/${totalCount}`,
          percent: agg.percent,
          width,
          marginTop: 1,
        },
      )}
    </Box>
  )
}
