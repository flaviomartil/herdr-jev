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

const HUNK_HEADER_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/m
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

function cleanPath(path: string): string {
  return redactSecrets(path).replace(BIDI_CHARS_RE, '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
}

function gitPath(raw: string): string {
  const path = raw.split('\t', 1)[0]!
  if (!path.startsWith('"') || !path.endsWith('"')) return cleanPath(path)
  const decoded = path.slice(1, -1).replace(/\\(?:[0-3][0-7]{2}(?:\\[0-3][0-7]{2})*|["\\abfnrtv])/g, escape => {
    if (escape.length === 2) return escape === '\\"' || escape === '\\\\' ? escape[1]! : ' '
    const bytes = escape.slice(1).split('\\').map(octal => parseInt(octal, 8))
    try {
      return decodeURIComponent(bytes.map(byte => '%' + byte.toString(16).padStart(2, '0')).join(''))
    } catch {
      return escape
    }
  })
  return cleanPath(decoded)
}

function gitHeaderPath(paths: string): string {
  const mid = (paths.length - 1) / 2
  if (paths[mid] === ' ') {
    const oldPath = gitPath(paths.slice(0, mid))
    const newPath = gitPath(paths.slice(mid + 1))
    if (oldPath === newPath) return newPath
    if (oldPath[1] === '/' && newPath[1] === '/' && oldPath.slice(2) === newPath.slice(2)) return newPath.slice(2)
  }
  const match = /^(?:"(?:[^"\\]|\\.)*"|[^"]+?) ("[abciwo12]\/.*"|[abciwo12]\/.*)$/.exec(paths)
  return match ? gitPath(match[1]!).slice(2) : ''
}

function fileHeaderPath(oldHeader: string, newHeader: string, gitPathHint: string): string {
  const oldPath = gitPath(oldHeader.slice(4))
  const newPath = gitPath(newHeader.slice(4))
  const path = newPath === '/dev/null' ? oldPath : newPath
  if (path === gitPathHint || (path[1] === '/' && path.slice(2) === gitPathHint)) return gitPathHint
  if (newPath === '/dev/null') return oldPath.replace(/^a\//, '')
  return oldPath === '/dev/null' || oldPath.startsWith('a/') ? newPath.replace(/^b\//, '') : newPath
}

export function baseFileName(filePath: string): string {
  const clean = cleanPath(filePath)
  const parts = clean.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? (clean || 'changes.diff')
}

type DiffLineKind = 'git' | 'file' | 'hunk' | 'add' | 'remove' | 'other'

function diffLineKinds(lines: readonly string[]): DiffLineKind[] {
  const kinds: DiffLineKind[] = []
  let remaining: number | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const hunk = HUNK_HEADER_RE.exec(line)
    if (line.startsWith('diff --git ')) {
      remaining = undefined
      kinds.push('git')
    } else if (hunk) {
      remaining = Number(hunk[1] ?? 1) + Number(hunk[2] ?? 1)
      kinds.push('hunk')
    } else if (!remaining && line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      kinds.push('file', 'other')
      i++
      remaining = undefined
    } else if (remaining !== 0 && (line.startsWith('+') || line.startsWith('-'))) {
      kinds.push(line.startsWith('+') ? 'add' : 'remove')
      if (remaining) remaining--
    } else {
      if (remaining && line.startsWith(' ')) remaining = Math.max(0, remaining - 2)
      kinds.push('other')
    }
  }
  return kinds
}

export function parseUnifiedDiffFiles(unifiedDiff: string): ArcDiffFile[] {
  const rawLines = unifiedDiff.replace(/\r\n?/g, '\n').split('\n')
  const lines = rawLines.map(line => /[\x00-\x1f\x7f-\x9f]/.test(line) ? redactSecrets(line) : line)
  while (lines.at(-1) === '') lines.pop()
  if (!lines.some(line => line.trim() !== '')) return []

  const kinds = diffLineKinds(lines)
  const starts: number[] = []
  let awaitingGitHeader = false
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] === 'git') {
      starts.push(i)
      awaitingGitHeader = true
    } else if (kinds[i] === 'file') {
      if (!awaitingGitHeader) starts.push(i)
      awaitingGitHeader = false
    }
  }
  if (starts.length === 0) starts.push(0)

  const files: ArcDiffFile[] = []
  for (const [index, start] of starts.entries()) {
    const end = starts[index + 1] ?? lines.length
    let path = ''
    let added = 0
    let removed = 0
    for (let i = start; i < end; i++) {
      const kind = kinds[i]
      const line = lines[i]!
      if (kind === 'git') path = gitHeaderPath(line.slice('diff --git '.length))
      else if (kind === 'file') path = fileHeaderPath(line, lines[i + 1]!, path) || path
      else if (kind === 'add') added++
      else if (kind === 'remove') removed++
      else if (line.startsWith('rename to ')) path = gitPath(line.slice('rename to '.length))
      else if (line.startsWith('copy to ')) path = gitPath(line.slice('copy to '.length))
    }
    const diff = redactSecrets(rawLines.slice(start, end).join('\n'))
    files.push({ path: path || 'changes.diff', added, removed, diff })
  }
  return files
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

  const resolvedPath = cleanPath(
    filePath.trim() !== ''
      ? filePath
      : typeof record?.filePath === 'string'
        ? record.filePath
        : '',
  )
  if (resolvedPath.trim() === '') return null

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
    if (contentLines.at(-1) === '') contentLines.pop()
    hunks.push({
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: contentLines.length,
      lines: contentLines.map(line => `+${line}`),
    })
  }

  const oldHeader = record?.type === 'create' ? '--- /dev/null' : `--- a/${resolvedPath}`
  const outLines: string[] = [oldHeader, `+++ b/${resolvedPath}`]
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

  if (outLines.length <= 2 && !(record?.type === 'create' && record.content === '')) return null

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
  const activePath = cleanPath(active.path) || 'changes.diff'
  const canRenderCodeDiff = Code !== undefined && HUNK_HEADER_RE.test(cleanSource)
  const fallbackLimit = Math.max(4, props.maxFallbackLines ?? 24)
  const fallbackLines = cleanSource.split('\n')
  const shownFallback = fallbackLines.slice(0, fallbackLimit)
  const fallbackKinds = canRenderCodeDiff ? [] : diffLineKinds(fallbackLines.slice(0, shownFallback.length + 1))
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
            {shownFallback.map((line, i) => {
              const lineColor = fallbackKinds[i] === 'add'
                ? palette.diffAddText
                : fallbackKinds[i] === 'remove'
                  ? palette.diffDelText
                  : fallbackKinds[i] === 'hunk'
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
