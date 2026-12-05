import type { Signal } from './pane-signal'

export const SWARM_GRID_THRESHOLD = 6
export const BRAILLE_LEVELS = ['⠀', '⣀', '⣄', '⣤', '⣦', '⣶', '⣷', '⣿'] as const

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

export function SwarmGridView(
  kit: SwarmGridKit,
  props: {
    items: readonly SwarmGridItem[]
    width: number
    tick: number
    reducedMotion: boolean
    expanded: Readonly<Record<string, boolean>>
    goneCount: number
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
    onToggleExpand,
    onToggleView,
    onStopMissing,
    renderDrawer,
  } = props

  const cols = Math.min(gridColumnsForWidth(width), Math.max(1, items.length)) as 1 | 2 | 3 | 4
  const colGap = cols > 1 ? 2 : 0
  const cellW = Math.max(20, Math.floor((width - colGap * (cols - 1)) / cols))
  const contentW = Math.max(18, cellW - 1)
  const barSlots = contentW >= 32 ? 6 : 5

  const waitingCount = items.filter(i => i.state === 'working' && !i.isGone && i.signal === 'waiting').length
  const workingCount = items.filter(i => (i.state === 'working' || i.state === 'queued') && !i.isGone && i.signal !== 'waiting').length
  const activeCount = workingCount + waitingCount
  const doneCount = items.filter(i => i.state === 'done').length
  const failedCount = items.filter(i => i.state === 'failed').length
  const totalCount = items.length

  const chunked: { item: SwarmGridItem; index: number }[][] = []
  for (let i = 0; i < items.length; i += cols) {
    chunked.push(items.slice(i, i + cols).map((item, offset) => ({ item, index: i + offset })))
  }

  const expandedEntries = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => expanded[item.id] === true)

  const agg = aggregateProgressLabel(activeCount, doneCount, failedCount, totalCount)
  const aggMetaLen = agg.label.length + 8
  const aggBarW = Math.max(8, Math.min(28, width - aggMetaLen))
  const aggFilled = Math.round((Math.max(0, Math.min(100, agg.percent)) / 100) * aggBarW)
  const aggFree = Math.max(0, aggBarW - aggFilled)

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

      <Box key="swarm-cells" flexDirection="column" width={width}>
        {chunked.map((rowItems, rowIndex) => (
          <Box key={`swarm-row-${rowIndex}`} flexDirection="row" columnGap={colGap} width={width}>
            {rowItems.map(({ item, index }) => {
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
              const cleanTitle = (item.title ?? '').trim()
              const cleanSnippetText = item.snippet.trim()
              const rawPrimary =
                cleanTitle !== ''
                  ? cleanTitle
                  : cleanSnippetText !== '' && cleanSnippetText !== item.name
                    ? cleanSnippetText
                    : ''
              const withCli =
                item.cli !== 'claude' && contentW >= 34 && !rawPrimary.toLowerCase().startsWith(item.cli.toLowerCase())
                  ? rawPrimary !== ''
                    ? `${item.cli} · ${rawPrimary}`
                    : item.cli
                  : rawPrimary
              const rightMetric =
                cols === 1 ? [item.elapsed ?? '', item.tokens ?? ''].filter(Boolean).join(' · ') : ''
              const fixedWidth =
                idxText.length +
                1 +
                (barSlots + 2) +
                1 +
                (mark.glyph !== '' ? 2 : 0) +
                item.name.length +
                1 +
                (rightMetric !== '' ? rightMetric.length + 1 : 0)
              const snippetMax = Math.max(6, contentW - fixedWidth)
              const snippetText = withCli !== '' ? clip(withCli, snippetMax) : ''
              const chip =
                item.model !== '?' && item.model !== ''
                  ? `[${item.effort ? `${item.model}·${item.effort}` : item.model}]`
                  : ''
              const secondaryDetail =
                cols === 1
                  ? cleanTitle !== '' && cleanSnippetText !== '' && cleanSnippetText !== cleanTitle && cleanSnippetText !== item.name
                    ? cleanSnippetText
                    : chip !== ''
                      ? chip
                      : ''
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
                          <Box flexShrink={0}>
                            <Text
                              color="suggestion"
                              weight={isOpen ? 'semibold' : 'regular'}
                              underline={isOpen}
                              tabular
                            >
                              {idxText}
                            </Text>
                          </Box>
                          <Box flexShrink={0}>
                            <Text color={bar.color} dimColor={bar.dimColor}>
                              {`[${bar.chars}]`}
                            </Text>
                          </Box>
                          {mark.glyph !== '' && (
                            <Box flexShrink={0}>
                              <Text color={mark.color} dimColor={mark.dimColor}>
                                {mark.glyph}
                              </Text>
                            </Box>
                          )}
                          <Box flexShrink={0}>
                            <Text
                              weight="semibold"
                              color={item.state === 'failed' ? 'error' : (item.color ?? 'remember')}
                              dimColor={item.isGone}
                            >
                              {item.name}
                            </Text>
                          </Box>
                          {snippetText !== '' && (
                            <Box flexGrow={1} flexShrink={1} overflow="hidden">
                              <Text
                                color={item.state === 'failed' ? 'error' : item.signal === 'waiting' ? 'warning' : undefined}
                                dimColor={item.state === 'done' || item.state === 'queued' || item.isGone}
                                wrap="truncate-end"
                              >
                                {snippetText}
                              </Text>
                            </Box>
                          )}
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
                        <Box paddingLeft={4} width={contentW}>
                          <Text dimColor wrap="truncate-end">
                            {clip(secondaryDetail, Math.max(10, contentW - 4))}
                          </Text>
                        </Box>
                      )}
                    </Box>
                  </Button>
                </Box>
              )
            })}
          </Box>
        ))}
      </Box>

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

      <Box key="swarm-footer" flexDirection="row" columnGap={1} marginTop={1} width={width}>
        <Box flexShrink={0}>
          <Text color={agg.color}>{agg.glyph}</Text>
        </Box>
        <Box flexShrink={0}>
          <Text weight="semibold" color={agg.color === 'warning' ? 'warning' : undefined} tabular>
            {agg.label}
          </Text>
        </Box>
        <Box flexDirection="row" flexShrink={0}>
          {aggFilled > 0 && <Text color={agg.color}>{'━'.repeat(aggFilled)}</Text>}
          {aggFree > 0 && <Text dimColor>{'─'.repeat(aggFree)}</Text>}
        </Box>
        <Box flexShrink={0}>
          <Text dimColor tabular>{`${agg.percent}%`}</Text>
        </Box>
      </Box>
    </Box>
  )
}
