import { clampLines } from './pane-text'
import type { SwarmGridKit } from './pane-swarm-grid'

export const FINISHED_TITLE_LINES = 2
export const FINISHED_SUMMARY_LINES = 2

export type FinishedEntryProps = {
  id: string
  label: string
  width: number
  mark: string
  markColor: string
  headline: string
  summary: string
  stateWord: string | null
  stateColor: string
  meta: readonly string[]
  headlineColor?: string
  mutedColor?: string
  onToggle: () => void | Promise<unknown>
}

export function finishedMeta(parts: readonly string[], room: number): string {
  const line = parts.filter(part => part !== '').join(' · ')
  return line.length > room ? `${line.slice(0, Math.max(0, room - 1))}…` : line
}

export function FinishedEntry(kit: Pick<SwarmGridKit, 'Box' | 'Button' | 'Text'>, props: FinishedEntryProps) {
  const { Box, Button, Text } = kit
  const { id, width } = props
  const textW = Math.max(8, width - 2)
  const titleLines = clampLines(props.headline, textW, FINISHED_TITLE_LINES)
  const summaryLines = props.summary === '' ? [] : clampLines(props.summary, textW, FINISHED_SUMMARY_LINES)
  const stateRoom = props.stateWord === null ? 0 : props.stateWord.length + 3
  const metaLine = finishedMeta(props.meta, Math.max(4, textW - stateRoom))
  const hasFooter = props.stateWord !== null || metaLine !== ''
  return (
    <Button key={`tg-${id}`} plain label={props.label} onPress={props.onToggle}>
      <Box flexDirection="column" width={width}>
        {titleLines.map((line, idx) => (
          <Box key={`ft-${id}-${idx}`} flexDirection="row" columnGap={1} width={width}>
            <Box width={1} flexShrink={0}>
              <Text color={props.markColor}>{idx === 0 ? props.mark : ' '}</Text>
            </Box>
            <Box flexShrink={1} overflow="hidden">
              <Text weight="semibold" color={props.headlineColor} wrap="truncate-end">
                {line}
              </Text>
            </Box>
          </Box>
        ))}
        {summaryLines.map((line, idx) => (
          <Box key={`fs-${id}-${idx}`} paddingLeft={2} width={width}>
            <Text color={props.mutedColor} dimColor={props.mutedColor === undefined} wrap="truncate-end">
              {line}
            </Text>
          </Box>
        ))}
        {hasFooter && (
          <Box key={`ff-${id}`} flexDirection="row" justifyContent="flex-end" columnGap={1} width={width}>
            {props.stateWord !== null && (
              <Box flexShrink={0}>
                <Text color={props.stateColor}>{props.stateWord}</Text>
              </Box>
            )}
            {metaLine !== '' && (
              <Box flexShrink={0}>
                <Text color={props.mutedColor} dimColor={props.mutedColor === undefined} tabular wrap="truncate-end">
                  {props.stateWord !== null ? `· ${metaLine}` : metaLine}
                </Text>
              </Box>
            )}
          </Box>
        )}
      </Box>
    </Button>
  )
}
