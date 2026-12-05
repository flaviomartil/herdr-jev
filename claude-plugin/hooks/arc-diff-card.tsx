import type { RenderElement } from 'claude-code'
import { arcColors } from './arc-theme'
import type { ArcPaletteMode } from './arc-theme'
import { redactSecrets } from './receipts'

export type ArcDiffFile = {
  path: string
  added: number
  removed: number
  diff: string
}

export type ArcDiffCardKit = {
  Box: any
  Text: any
  Button: any
  Code?: any
}

export type ArcDiffCardProps = {
  ui: ArcDiffCardKit
  files: readonly ArcDiffFile[]
  activeIndex?: number
  onSelectFile?: (index: number) => void | Promise<unknown>
  title?: string
  subtitle?: string
  footerNote?: string
  palette?: ArcPaletteMode
  width?: number
  keyPrefix?: string
  maxFallbackLines?: number
  onApprove?: () => void | Promise<unknown>
  onReject?: () => void | Promise<unknown>
  onDismiss?: () => void | Promise<unknown>
  approveLabel?: string
  rejectLabel?: string
  dismissLabel?: string
}

const HUNK_HEADER_RE = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m
const BIDI_CHARS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

function cleanDiffText(text: string): string {
  return redactSecrets(text.replace(/\r\n?/g, '\n'))
}

function cleanInlineText(text: string): string {
  return redactSecrets(text.replace(/\r\n?/g, '\n'))
    .replace(BIDI_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function stripDiffPrefix(rawPath: string): string {
  const sanitized = cleanInlineText(rawPath)
  const trimmed = sanitized.replace(/^"(.*)"$/, '$1')
  const withoutTab = trimmed.split('\t')[0]?.trim() ?? trimmed
  if (withoutTab === '/dev/null') return ''
  return withoutTab.replace(/^[ab]\//, '')
}

export function baseFileName(filePath: string): string {
  const clean = stripDiffPrefix(filePath)
  const parts = clean.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? (clean || 'changes.diff')
}

function countDiffLines(lines: readonly string[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  let inHunk = false
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1
  }
  if (!inHunk) {
    // Handle raw +/- snippets without explicit @@ headers.
    for (const line of lines) {
      if (line.startsWith('+') && !line.startsWith('+++')) added += 1
      else if (line.startsWith('-') && !line.startsWith('---')) removed += 1
    }
  }
  return { added, removed }
}

function extractFilePath(lines: readonly string[]): string {
  let oldPath = ''
  let newPath = ''
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git\s+(?:"?a\/(.+?)"?)\s+(?:"?b\/(.+?)"?)$/.exec(line)
      if (m !== null) {
        oldPath = m[1] ?? oldPath
        newPath = m[2] ?? newPath
      }
    } else if (line.startsWith('--- ')) {
      oldPath = stripDiffPrefix(line.slice(4)) || oldPath
    } else if (line.startsWith('+++ ')) {
      newPath = stripDiffPrefix(line.slice(4)) || newPath
    }
  }
  return newPath || oldPath || 'changes.diff'
}

export function parseUnifiedDiffFiles(unifiedDiff: string): ArcDiffFile[] {
  const normalized = cleanDiffText(unifiedDiff).trimEnd()
  if (normalized.trim() === '') return []

  const allLines = normalized.split('\n')
  const sections: string[][] = []
  let current: string[] = []

  const hasGitHeaders = allLines.some(line => line.startsWith('diff --git '))
  if (hasGitHeaders) {
    for (const line of allLines) {
      if (line.startsWith('diff --git ')) {
        if (current.length > 0) sections.push(current)
        current = [line]
      } else {
        current.push(line)
      }
    }
    if (current.length > 0) sections.push(current)
  } else {
    for (let i = 0; i < allLines.length; i += 1) {
      const line = allLines[i]!
      const nextLine = allLines[i + 1] ?? ''
      if (line.startsWith('--- ') && nextLine.startsWith('+++ ') && current.length > 0) {
        sections.push(current)
        current = [line]
      } else {
        current.push(line)
      }
    }
    if (current.length > 0) sections.push(current)
  }

  return sections
    .map(lines => {
      const diff = lines.join('\n').trimEnd()
      const { added, removed } = countDiffLines(lines)
      const path = extractFilePath(lines)
      return { path, added, removed, diff }
    })
    .filter(file => file.diff.trim() !== '')
}

type StructuredHunk = {
  oldStart?: unknown
  oldLines?: unknown
  newStart?: unknown
  newLines?: unknown
  lines?: unknown
}

export function buildDiffFromStructuredPatch(filePath: string, structuredPatch: unknown): ArcDiffFile | null {
  const record =
    typeof structuredPatch === 'object' && structuredPatch !== null && !Array.isArray(structuredPatch)
      ? (structuredPatch as Record<string, unknown>)
      : null

  const resolvedPath = stripDiffPrefix(
    filePath.trim() !== ''
      ? filePath
      : typeof record?.filePath === 'string'
        ? record.filePath
        : '',
  )
  if (resolvedPath === '') return null

  const rawPatch = Array.isArray(structuredPatch)
    ? structuredPatch
    : Array.isArray(record?.structuredPatch)
      ? record.structuredPatch
      : null

  const hunks: StructuredHunk[] = []
  if (rawPatch !== null) {
    for (const item of rawPatch) {
      if (typeof item === 'object' && item !== null && Array.isArray((item as StructuredHunk).lines)) {
        hunks.push(item as StructuredHunk)
      }
    }
  } else if (record?.type === 'create' && typeof record.content === 'string') {
    const contentLines = cleanDiffText(record.content).split('\n')
    hunks.push({
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: contentLines.length,
      lines: contentLines.map(line => `+${line}`),
    })
  }

  if (hunks.length === 0) return null

  const outLines: string[] = [`--- a/${resolvedPath}`, `+++ b/${resolvedPath}`]
  let added = 0
  let removed = 0

  for (const hunk of hunks) {
    const rawLines = (hunk.lines as unknown[]).filter((l): l is string => typeof l === 'string')
    if (rawLines.length === 0) continue

    let computedOld = 0
    let computedNew = 0
    const normalizedHunkLines: string[] = []
    for (const raw of rawLines) {
      const clean = cleanDiffText(raw)
      if (clean.startsWith('\\')) {
        normalizedHunkLines.push(clean)
      } else if (clean.startsWith('+')) {
        added += 1
        computedNew += 1
        normalizedHunkLines.push(clean)
      } else if (clean.startsWith('-')) {
        removed += 1
        computedOld += 1
        normalizedHunkLines.push(clean)
      } else {
        computedOld += 1
        computedNew += 1
        normalizedHunkLines.push(clean.startsWith(' ') ? clean : ` ${clean}`)
      }
    }

    const oldStart = typeof hunk.oldStart === 'number' && Number.isFinite(hunk.oldStart) ? Math.max(0, Math.floor(hunk.oldStart)) : 1
    const newStart = typeof hunk.newStart === 'number' && Number.isFinite(hunk.newStart) ? Math.max(0, Math.floor(hunk.newStart)) : 1
    const oldLines = typeof hunk.oldLines === 'number' && Number.isFinite(hunk.oldLines) ? Math.max(0, Math.floor(hunk.oldLines)) : computedOld
    const newLines = typeof hunk.newLines === 'number' && Number.isFinite(hunk.newLines) ? Math.max(0, Math.floor(hunk.newLines)) : computedNew

    outLines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`)
    outLines.push(...normalizedHunkLines)
  }

  if (outLines.length <= 2) return null

  return {
    path: resolvedPath,
    added,
    removed,
    diff: outLines.join('\n'),
  }
}

export function ArcDiffCard(props: ArcDiffCardProps): RenderElement | null {
  const { ui, files } = props
  if (files.length === 0) return null

  const { Box, Text, Button, Code } = ui
  const palette = arcColors(props.palette ?? 'dark')
  const keyPrefix = props.keyPrefix ?? 'arc-diff'
  const safeIndex = Math.max(0, Math.min(files.length - 1, Math.floor(props.activeIndex ?? 0)))
  const active = files[safeIndex]!
  const totalAdded = files.reduce((sum, f) => sum + f.added, 0)
  const totalRemoved = files.reduce((sum, f) => sum + f.removed, 0)
  const heading =
    props.title !== undefined
      ? cleanInlineText(props.title)
      : files.length === 1
        ? 'Review changes to 1 file'
        : `Review changes to ${files.length} files`
  const subtitle = props.subtitle !== undefined ? cleanInlineText(props.subtitle) : undefined
  const ruleWidth = Math.max(12, (props.width ?? 60) - 4)
  const cleanSource = cleanDiffText(active.diff)
  const activePath = stripDiffPrefix(active.path) || 'changes.diff'
  const canRenderCodeDiff = Code !== undefined && HUNK_HEADER_RE.test(cleanSource)
  const fallbackLimit = Math.max(4, props.maxFallbackLines ?? 24)
  const fallbackLines = cleanSource.split('\n')
  const shownFallback = fallbackLines.slice(0, fallbackLimit)
  const hiddenFallback = Math.max(0, fallbackLines.length - shownFallback.length)

  const defaultFooterNote =
    props.footerNote !== undefined
      ? cleanInlineText(props.footerNote)
      : props.onApprove !== undefined
        ? 'Nothing is written until you approve.'
        : undefined
  const hasActions =
    props.onReject !== undefined || props.onApprove !== undefined || props.onDismiss !== undefined
  const showFooter = (defaultFooterNote !== undefined && defaultFooterNote !== '') || hasActions
  const activeName = baseFileName(activePath)
  const showFullPath = activePath !== activeName

  return (
    <Box
      key={`${keyPrefix}-card`}
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.border}
      backgroundColor={palette.surface1}
      paddingX={1}
      width={props.width}
    >
      <Box key={`${keyPrefix}-header`} flexDirection="row" justifyContent="space-between" columnGap={1}>
        <Box flexGrow={1} flexShrink={1}>
          <Text color={palette.textPrimary} weight="semibold" wrap="truncate-end">
            {heading}
          </Text>
        </Box>
        {(totalAdded > 0 || totalRemoved > 0) && (
          <Box flexShrink={0} flexDirection="row" columnGap={1}>
            {totalAdded > 0 && (
              <Text color={palette.diffAddText} tabular>
                {`+${totalAdded}`}
              </Text>
            )}
            {totalRemoved > 0 && (
              <Text color={palette.diffDelText} tabular>
                {`-${totalRemoved}`}
              </Text>
            )}
          </Box>
        )}
      </Box>

      {subtitle !== undefined && subtitle !== '' && (
        <Text size="caption" color={palette.textMuted} wrap="truncate-end">
          {subtitle}
        </Text>
      )}

      <Box key={`${keyPrefix}-tabs`} flexDirection="row" flexWrap="wrap" columnGap={2} marginTop={1}>
        {files.map((file, idx) => {
          const isSelected = idx === safeIndex
          const name = baseFileName(file.path)
          const statsLabel = [
            file.added > 0 ? `+${file.added}` : '',
            file.removed > 0 ? `-${file.removed}` : '',
          ]
            .filter(Boolean)
            .join(' ')
          const accessibleLabel = statsLabel !== '' ? `${name} ${statsLabel}` : name

          return (
            <Button
              key={`${keyPrefix}-tab-${idx}`}
              plain
              dimColor={!isSelected}
              label={accessibleLabel}
              onPress={() => {
                if (props.onSelectFile !== undefined) void props.onSelectFile(idx)
              }}
            >
              <Text
                color={isSelected ? palette.textPrimary : palette.textMuted}
                weight={isSelected ? 'semibold' : 'regular'}
                underline={isSelected}
              >
                {name}
              </Text>
              {file.added > 0 ? (
                <Text color={palette.diffAddText} tabular>
                  {` +${file.added}`}
                </Text>
              ) : (
                ''
              )}
              {file.removed > 0 ? (
                <Text color={palette.diffDelText} tabular>
                  {` -${file.removed}`}
                </Text>
              ) : (
                ''
              )}
            </Button>
          )
        })}
      </Box>

      <Text color={palette.border} wrap="truncate-end">
        {'─'.repeat(ruleWidth)}
      </Text>

      {showFullPath && (
        <Text size="caption" color={palette.textMuted} wrap="truncate-end">
          {activePath}
        </Text>
      )}

      <Box
        key={`${keyPrefix}-body`}
        flexDirection="column"
        borderStyle="round"
        borderColor={palette.borderSubtle}
        backgroundColor={palette.surface0}
        paddingX={1}
      >
        {canRenderCodeDiff ? (
          <Code source={cleanSource} format="diff" path={activePath} wrap="truncate-end" />
        ) : (
          <Box flexDirection="column">
            {shownFallback.map(line => {
              const lineColor = line.startsWith('+') && !line.startsWith('+++')
                ? palette.diffAddText
                : line.startsWith('-') && !line.startsWith('---')
                  ? palette.diffDelText
                  : line.startsWith('@@')
                    ? palette.accent
                    : palette.textMuted
              return (
                <Text color={lineColor} wrap="truncate-end">
                  {line === '' ? ' ' : line}
                </Text>
              )
            })}
            {hiddenFallback > 0 && (
              <Text size="caption" color={palette.textMuted}>
                {`+${hiddenFallback} more lines`}
              </Text>
            )}
          </Box>
        )}
      </Box>

      {showFooter && (
        <Box
          key={`${keyPrefix}-footer`}
          flexDirection="row"
          justifyContent="space-between"
          alignItems="center"
          columnGap={2}
          marginTop={1}
        >
          <Box flexGrow={1} flexShrink={1}>
            {defaultFooterNote !== undefined && defaultFooterNote !== '' && (
              <Text size="caption" color={palette.textMuted} wrap="truncate-end">
                {defaultFooterNote}
              </Text>
            )}
          </Box>
          {hasActions && (
            <Box flexDirection="row" columnGap={2} flexShrink={0}>
              {props.onDismiss !== undefined && (
                <Button
                  key={`${keyPrefix}-dismiss`}
                  plain
                  dimColor
                  label={props.dismissLabel !== undefined ? cleanInlineText(props.dismissLabel) : 'Dismiss'}
                  onPress={props.onDismiss}
                />
              )}
              {props.onReject !== undefined && (
                <Button
                  key={`${keyPrefix}-reject`}
                  variant="secondary"
                  label={props.rejectLabel !== undefined ? cleanInlineText(props.rejectLabel) : 'Reject'}
                  onPress={props.onReject}
                />
              )}
              {props.onApprove !== undefined && (
                <Button
                  key={`${keyPrefix}-approve`}
                  variant="primary"
                  label={props.approveLabel !== undefined ? cleanInlineText(props.approveLabel) : 'Approve'}
                  onPress={props.onApprove}
                />
              )}
            </Box>
          )}
        </Box>
      )}
    </Box>
  )
}
