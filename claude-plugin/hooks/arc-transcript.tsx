import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  On,
  PluginOptions,
  RenderElement,
  ToolGroupCall,
  TurnStepChunk,
  TurnStepResult,
} from 'claude-code'

import type {
  ArcDiffFileEntry,
  ArcPaletteMode,
  ArcPlacedDiffState,
  ArcSkinMode,
  ArcThinkingState,
} from '../types'
import { ArcDiffCard, baseFileName, buildDiffFromStructuredPatch } from './arc-diff-card'
import type { ArcDiffFile } from './arc-diff-card'
import {
  createCopyHandler,
  createFoldToggleHandler,
  isDiffLanguage,
  registerArcMessages,
  renderArcCodeCard,
  resetArcMessages,
} from './arc-messages'
import type { ArcMessageKit } from './arc-messages'
import { renderArcShimmerFallback } from './arc-shimmer-client'
import type { ArcShimmerProps } from './arc-shimmer-client'
import {
  applyArcTheme,
  arcColors,
  arcPaneBg,
  clearArcTheme,
  formatStepDuration,
  normalizeArcPalette,
  normalizeArcSkinMode,
  toolStepIcon,
} from './arc-theme'
import type { ArcPalette } from './arc-theme'
import { redactSecrets } from './receipts'

export const arcSkinAtom = atom({ plugin: 'herdr-jev', key: 'arcSkin' } as const, null as ArcSkinMode | null)
export const arcSkinExplicitAtom = atom({ plugin: 'herdr-jev', key: 'arcSkinExplicit' } as const, false)
export const arcPaletteAtom = atom({ plugin: 'herdr-jev', key: 'arcPalette' } as const, null as ArcPaletteMode | null)
export const arcThinkingAtom = atom({ plugin: 'herdr-jev', key: 'arcThinking' } as const, null as ArcThinkingState | null)
export const arcToolDisclosureAtom = atom(
  { plugin: 'herdr-jev', key: 'arcToolDisclosure' } as const,
  {} as Record<string, boolean>,
)
export const arcDiffCardsAtom = atom(
  { plugin: 'herdr-jev', key: 'arcDiffCards' } as const,
  {} as Record<string, ArcPlacedDiffState>,
)
const enginePluginsAtom = atom(
  { plugin: 'engine', key: 'plugins' } as const,
  undefined as { name: string; scope: string; state: 'enabled' | 'disabled' | 'failed' }[] | undefined,
)
const claudeSkinsActiveAtom = atom({ plugin: 'claude-skins', key: 'skin' } as never, null as unknown)
const skinsActiveAtom = atom({ plugin: 'skins', key: 'skin' } as never, null as unknown)

type ToolTimingEntry = {
  startedAt: number
  endedAt?: number
  durationMs?: number
  tool: string
  input?: unknown
  output?: unknown
  isError?: boolean
}

const MAX_TIMING_ENTRIES = 200
const MAX_DIFF_CARDS = 20
const MAX_DETAIL_LINES = 16
const MAX_THINKING_BUFFER = 2000
const THINKING_THROTTLE_MS = 120
const DIFF_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit'])

const toolTimings = new Map<string, ToolTimingEntry>()
const seenToolUses = new Set<string>()
const spinnerStarts = new Map<string, number>()
const turnDiffFiles = new Map<string, ArcDiffFile>()

let thinkingBuffer = ''
let thinkingStartedAt = 0
let lastThinkingPushAt = 0
let lastThinkingSnippet = ''
let diffCardSeq = 0
let cachedTranscriptActive = true
let useWallClock = false

export function resetArcTranscript(): void {
  toolTimings.clear()
  seenToolUses.clear()
  spinnerStarts.clear()
  turnDiffFiles.clear()
  thinkingBuffer = ''
  thinkingStartedAt = 0
  lastThinkingPushAt = 0
  lastThinkingSnippet = ''
  diffCardSeq = 0
  cachedTranscriptActive = true
  useWallClock = false
  resetArcMessages()
}

const BIDI_INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

function sanitizeMultiline(value: string): string {
  if (value === '') return ''
  return redactSecrets(value.replace(/\r\n?/g, '\n')).replace(BIDI_INVISIBLE_RE, '')
}

function sanitizeInline(value: string): string {
  if (value === '') return ''
  return sanitizeMultiline(value).replace(/\s+/g, ' ').trim()
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clipText(value: string, maxChars: number): string {
  const clean = sanitizeInline(value)
  if (maxChars <= 0 || clean.length <= maxChars) return clean
  return maxChars === 1 ? clean.slice(0, 1) : `${clean.slice(0, maxChars - 1)}…`
}

function shortPath(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = sanitizeInline(raw).replace(/\\/g, '/')
  if (trimmed === '') return ''
  const parts = trimmed.split('/').filter(Boolean)
  if (parts.length <= 3) return parts.join('/')
  return parts.slice(-3).join('/')
}

function firstLine(raw: string): string {
  for (const line of sanitizeMultiline(raw).split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

function cleanToolDisplayName(tool: string): string {
  const stripped = sanitizeInline(tool).replace(/^mcp__([^_]+)__/, '$1:')
  return stripped.length > 0 ? stripped : 'Tool'
}

export function resolveArcSkinMode(stored: ArcSkinMode | null, options: PluginOptions): ArcSkinMode {
  return normalizeArcSkinMode(stored, normalizeArcSkinMode(options.arcSkin, 'full'))
}

export function resolveArcPalette(stored: ArcPaletteMode | null, options: PluginOptions): ArcPaletteMode {
  return normalizeArcPalette(stored, normalizeArcPalette(options.arcPalette, 'dark'))
}

export async function readArcConfig(
  $: EngineInterface,
  options: PluginOptions,
): Promise<{ mode: ArcSkinMode; palette: ArcPaletteMode; explicit: boolean }> {
  const [storedMode, storedPalette, explicit] = await Promise.all([
    read($, arcSkinAtom).catch(() => null),
    read($, arcPaletteAtom).catch(() => null),
    read($, arcSkinExplicitAtom).catch(() => false),
  ])
  return {
    mode: resolveArcSkinMode(storedMode, options),
    palette: resolveArcPalette(storedPalette, options),
    explicit: explicit === true,
  }
}

function isTruthySkinValue(active: unknown): boolean {
  if (typeof active === 'string') {
    const clean = active.trim().toLowerCase()
    return clean !== '' && clean !== 'off' && clean !== 'none'
  }
  if (isPlainRecord(active)) {
    return active.enabled !== false && active.name !== 'off' && active.name !== 'none'
  }
  return false
}

export async function isExternalSkinActive($: EngineInterface): Promise<boolean> {
  const [plugins, claudeSkin, plainSkin] = await Promise.all([
    read($, enginePluginsAtom).catch(() => undefined),
    read($, claudeSkinsActiveAtom as never).catch(() => null),
    read($, skinsActiveAtom as never).catch(() => null),
  ])
  if (Array.isArray(plugins)) {
    for (const item of plugins) {
      if (
        isPlainRecord(item) &&
        item.state === 'enabled' &&
        typeof item.name === 'string' &&
        /(^|\/|-)(claude-skins|skins)$/i.test(item.name.trim())
      ) {
        return true
      }
    }
  }
  if (isTruthySkinValue(claudeSkin)) return true
  if (isTruthySkinValue(plainSkin)) return true
  return false
}

export async function shouldRenderArcTranscript(
  $: EngineInterface,
  options: PluginOptions,
): Promise<{ active: boolean; mode: ArcSkinMode; palette: ArcPaletteMode }> {
  const cfg = await readArcConfig($, options)
  if (cfg.mode !== 'full') {
    cachedTranscriptActive = false
    return { active: false, mode: cfg.mode, palette: cfg.palette }
  }
  if (!cfg.explicit && (await isExternalSkinActive($))) {
    cachedTranscriptActive = false
    return { active: false, mode: cfg.mode, palette: cfg.palette }
  }
  cachedTranscriptActive = true
  return { active: true, mode: cfg.mode, palette: cfg.palette }
}

export async function arcSessionStart($: EngineInterface, options: PluginOptions): Promise<void> {
  const [engineNow, cfg, extSkin] = await Promise.all([
    $.clock.now().catch(() => Date.now()),
    readArcConfig($, options),
    isExternalSkinActive($),
  ])
  useWallClock = Math.abs(engineNow - Date.now()) <= 5_000
  const yielded = !cfg.explicit && extSkin
  cachedTranscriptActive = cfg.mode === 'full' && !yielded
  if (cfg.mode !== 'off' && !yielded) {
    await applyArcTheme($, { mode: cfg.mode, palette: cfg.palette })
  }
}

export function extractThinkingSnippet(raw: string): string {
  const lines = sanitizeMultiline(raw).split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = lines[i]!
      .replace(/^\s{0,3}(?:#{1,6}\s+|[-*•>]\s+|\d+\.\s+)/, '')
      .replace(/[*_`]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned.length > 0) return clipText(cleaned, 84)
  }
  return ''
}

export async function noteThinkingChunk($: EngineInterface, text: string): Promise<void> {
  if (text.length === 0) return
  const safeChunk = sanitizeMultiline(text)
  if (safeChunk.length === 0) return
  thinkingBuffer = `${thinkingBuffer}${safeChunk}`
  if (thinkingBuffer.length > MAX_THINKING_BUFFER) {
    thinkingBuffer = thinkingBuffer.slice(-MAX_THINKING_BUFFER)
  }
  const now = await $.clock.now().catch(() => Date.now())
  if (thinkingStartedAt === 0) thinkingStartedAt = now
  const snippet = extractThinkingSnippet(thinkingBuffer)
  if (snippet === '') return
  if (
    snippet === lastThinkingSnippet &&
    lastThinkingPushAt !== 0
  ) {
    return
  }
  if (
    lastThinkingPushAt > 0 &&
    now > lastThinkingPushAt &&
    now - lastThinkingPushAt < THINKING_THROTTLE_MS &&
    Math.abs(snippet.length - lastThinkingSnippet.length) < 32
  ) {
    return
  }
  lastThinkingPushAt = now
  lastThinkingSnippet = snippet
  await update($, arcThinkingAtom, () => ({ text: snippet, startedAt: thinkingStartedAt }))
}

export async function clearThinking($: EngineInterface): Promise<void> {
  thinkingBuffer = ''
  thinkingStartedAt = 0
  lastThinkingPushAt = 0
  lastThinkingSnippet = ''
  const existing = await read($, arcThinkingAtom).catch(() => null)
  if (existing !== null) {
    await update($, arcThinkingAtom, () => null)
  }
}

export async function* watchMainThinking(
  $: EngineInterface,
  options: PluginOptions,
  source: AsyncGenerator<TurnStepChunk, TurnStepResult>,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  for (;;) {
    const step = await source.next()
    if (step.done) return step.value
    const chunk = step.value
    if (chunk.kind === 'thinking') {
      const cfg = await readArcConfig($, options).catch(() => ({
        mode: 'full' as ArcSkinMode,
        palette: 'dark' as ArcPaletteMode,
        explicit: false,
      }))
      if (cfg.mode !== 'off') {
        await noteThinkingChunk($, chunk.text).catch(() => undefined)
      }
    }
    yield chunk
  }
}

export function formatArcToolLabel(
  tool: string,
  input: unknown,
  isRunning: boolean,
): { action: string; target: string } {
  const args = isPlainRecord(input) ? input : {}
  const normalized = tool.trim().replace(/^mcp__[^_]+__/i, '').toLowerCase()

  if (
    normalized === 'todowrite' ||
    normalized === 'enterplanmode' ||
    normalized === 'exitplanmode' ||
    normalized === 'harness_plan'
  ) {
    return { action: isRunning ? 'Planning the change' : 'Planned the change', target: '' }
  }
  if (normalized === 'read' || normalized === 'notebookread') {
    return {
      action: isRunning ? 'Reading' : 'Read',
      target: shortPath(args.file_path ?? args.notebook_path ?? args.path),
    }
  }
  if (normalized === 'edit' || normalized === 'multiedit' || normalized === 'notebookedit') {
    return {
      action: isRunning ? 'Editing' : 'Edited',
      target: shortPath(args.file_path ?? args.notebook_path ?? args.path),
    }
  }
  if (normalized === 'write') {
    return {
      action: isRunning ? 'Writing' : 'Wrote',
      target: shortPath(args.file_path ?? args.path),
    }
  }
  if (normalized === 'grep') {
    return {
      action: isRunning ? 'Searching for' : 'Searched for',
      target: clipText(String(args.pattern ?? ''), 44),
    }
  }
  if (normalized === 'glob') {
    return {
      action: isRunning ? 'Finding files' : 'Found files',
      target: clipText(String(args.pattern ?? ''), 44),
    }
  }
  if (normalized === 'bash') {
    return {
      action: isRunning ? 'Running' : 'Ran',
      target: clipText(firstLine(String(args.command ?? '')), 52),
    }
  }
  if (normalized === 'websearch') {
    return {
      action: isRunning ? 'Searching web' : 'Searched web',
      target: clipText(String(args.query ?? ''), 48),
    }
  }
  if (normalized === 'webfetch') {
    return {
      action: isRunning ? 'Fetching' : 'Fetched',
      target: clipText(String(args.url ?? ''), 48),
    }
  }
  if (normalized === 'agent') {
    return {
      action: isRunning ? 'Delegating' : 'Delegated',
      target: clipText(String(args.description ?? args.subagent_type ?? ''), 48),
    }
  }
  const fallbackTarget =
    typeof args.file_path === 'string'
      ? shortPath(args.file_path)
      : typeof args.path === 'string'
        ? shortPath(args.path)
        : typeof args.command === 'string'
          ? clipText(firstLine(args.command), 48)
          : typeof args.pattern === 'string'
            ? clipText(args.pattern, 44)
            : typeof args.query === 'string'
              ? clipText(args.query, 44)
              : ''
  return { action: cleanToolDisplayName(tool), target: fallbackTarget }
}

function buildDesktopStepSvg(tool: string, color: string, isRunning: boolean): string {
  const icon = toolStepIcon(tool, 'desktop')
  const animStyle = isRunning
    ? '<style>@keyframes arcPulse{0%,100%{opacity:0.55}50%{opacity:1}}.m{animation:arcPulse 1.4s ease-in-out infinite}</style>'
    : ''
  let body = `<polygon class="m" points="8,2 14,8 8,14 2,8" fill="none" stroke="${color}" stroke-width="1.4"/>`
  if (icon === '✦') {
    body = `<path class="m" d="M8 2L9.4 6.6L14 8L9.4 9.4L8 14L6.6 9.4L2 8L6.6 6.6Z" fill="none" stroke="${color}" stroke-width="1.3" stroke-linejoin="round"/>`
  } else if (icon === '▤') {
    body = `<rect class="m" x="3" y="2" width="10" height="12" rx="1.5" fill="none" stroke="${color}" stroke-width="1.3"/><line x1="5.5" y1="6" x2="10.5" y2="6" stroke="${color}" stroke-width="1.2"/><line x1="5.5" y1="9" x2="10.5" y2="9" stroke="${color}" stroke-width="1.2"/>`
  } else if (icon === '⌕') {
    body = `<circle class="m" cx="7" cy="7" r="4" fill="none" stroke="${color}" stroke-width="1.4"/><line x1="10" y1="10" x2="13.5" y2="13.5" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`
  } else if (icon === '✎') {
    body = `<path class="m" d="M3 13L5.5 12.4L12.5 5.4L10.6 3.5L3.6 10.5Z" fill="none" stroke="${color}" stroke-width="1.3" stroke-linejoin="round"/>`
  } else if (icon === '⌘') {
    body = `<polyline class="m" points="3.5,5 6.8,8 3.5,11" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><line x1="8.2" y1="11" x2="12.5" y2="11" stroke="${color}" stroke-width="1.4" stroke-linecap="round"/>`
  } else if (icon === '⊕') {
    body = `<circle class="m" cx="8" cy="8" r="5.5" fill="none" stroke="${color}" stroke-width="1.3"/><line x1="2.5" y1="8" x2="13.5" y2="8" stroke="${color}" stroke-width="1.1"/><ellipse cx="8" cy="8" rx="2.6" ry="5.5" fill="none" stroke="${color}" stroke-width="1.1"/>`
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="14" height="14">${animStyle}${body}</svg>`
}

function buildDesktopSpinnerSvg(mode: string, color: string): string {
  if (mode === 'thinking') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="14" height="14"><style>@keyframes arcBreathe{0%,100%{opacity:0.45}50%{opacity:1}}.b{animation:arcBreathe 1.6s ease-in-out infinite}</style><circle class="b" cx="8" cy="8" r="4.5" fill="none" stroke="${color}" stroke-width="1.5"/><circle cx="8" cy="8" r="1.5" fill="${color}"/></svg>`
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="14" height="14"><style>@keyframes arcSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}.s{transform-origin:8px 8px;animation:arcSpin 1.1s linear infinite}</style><circle cx="8" cy="8" r="5" fill="none" stroke="${color}" stroke-opacity="0.25" stroke-width="1.5"/><path class="s" d="M8 3A5 5 0 0 1 13 8" fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/></svg>`
}

function summarizeInputLines(tool: string, input: unknown): string[] {
  if (!isPlainRecord(input)) {
    return typeof input === 'string' && input.trim() !== '' ? [clipText(input, 120)] : []
  }
  const lines: string[] = []
  const skip = new Set(['tool', 'tool_use_id', 'agentId'])
  if (tool === 'Bash' && typeof input.command === 'string') {
    const cmd = clipText(input.command, 120)
    if (cmd !== '') lines.push(`$ ${cmd}`)
    return lines
  }
  for (const [key, val] of Object.entries(input)) {
    if (skip.has(key) || val === undefined || val === null || val === '') continue
    const safeKey = sanitizeInline(key)
    if (typeof val === 'string') {
      lines.push(`${safeKey}: ${clipText(val, 100)}`)
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      lines.push(`${safeKey}: ${String(val)}`)
    } else {
      try {
        lines.push(`${safeKey}: ${clipText(JSON.stringify(val), 100)}`)
      } catch {
        lines.push(`${safeKey}: [object]`)
      }
    }
    if (lines.length >= 6) break
  }
  return lines
}

function summarizeOutputLines(output: unknown): string[] {
  if (output === undefined || output === null) return []
  if (typeof output === 'string') {
    return sanitizeMultiline(output)
      .split('\n')
      .map(l => l.trimEnd())
      .filter((l, idx, arr) => l !== '' || (idx > 0 && idx < arr.length - 1))
  }
  if (isPlainRecord(output)) {
    if (typeof output.stdout === 'string' || typeof output.stderr === 'string') {
      const combined = [
        typeof output.stdout === 'string' ? output.stdout : '',
        typeof output.stderr === 'string' ? output.stderr : '',
      ]
        .filter(s => s.trim() !== '')
        .join('\n')
      if (combined !== '') return sanitizeMultiline(combined).split('\n')
    }
    if (typeof output.content === 'string' && output.content.trim() !== '') {
      return sanitizeMultiline(output.content).split('\n')
    }
    if (typeof output.filePath === 'string' && typeof output.numLines === 'number') {
      return [`${sanitizeInline(output.filePath)} (${output.numLines} lines)`]
    }
    if (typeof output.text === 'string' && output.text.trim() !== '') {
      return sanitizeMultiline(output.text).split('\n')
    }
    try {
      return sanitizeMultiline(JSON.stringify(output, null, 2)).split('\n')
    } catch {
      return [sanitizeInline(String(output))]
    }
  }
  return [sanitizeInline(String(output))]
}

function sanitizeStructuredPatch(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return raw.map(item => {
      if (!isPlainRecord(item)) return item
      const lines = Array.isArray(item.lines)
        ? item.lines.map(l => (typeof l === 'string' ? sanitizeMultiline(l) : l))
        : item.lines
      return { ...item, lines }
    })
  }
  if (isPlainRecord(raw)) {
    return {
      ...raw,
      ...(typeof raw.filePath === 'string' ? { filePath: sanitizeInline(raw.filePath) } : {}),
      ...(typeof raw.content === 'string' ? { content: sanitizeMultiline(raw.content) } : {}),
      ...(raw.structuredPatch !== undefined ? { structuredPatch: sanitizeStructuredPatch(raw.structuredPatch) } : {}),
    }
  }
  return raw
}

function sanitizeArcDiffFile(file: ArcDiffFile | null): ArcDiffFile | null {
  if (file === null) return null
  return {
    path: sanitizeInline(file.path),
    added: file.added,
    removed: file.removed,
    diff: sanitizeMultiline(file.diff),
  }
}

function extractDiffFromToolCall(tool: string, input: unknown, result: unknown): ArcDiffFile | null {
  if (!DIFF_EDIT_TOOLS.has(tool)) return null
  const args = isPlainRecord(input) ? input : {}
  const resObj = isPlainRecord(result) ? result : null
  const filePath = sanitizeInline(String(args.file_path ?? args.path ?? resObj?.filePath ?? ''))
  if (filePath === '') return null

  const safeResult = sanitizeStructuredPatch(result)
  const fromResult = sanitizeArcDiffFile(buildDiffFromStructuredPatch(filePath, safeResult))
  if (fromResult !== null) return fromResult

  if (resObj?.structuredPatch !== undefined) {
    const fromPatch = sanitizeArcDiffFile(
      buildDiffFromStructuredPatch(filePath, sanitizeStructuredPatch(resObj.structuredPatch)),
    )
    if (fromPatch !== null) return fromPatch
  }

  if (tool === 'Write' && typeof args.content === 'string') {
    return sanitizeArcDiffFile(
      buildDiffFromStructuredPatch(filePath, { type: 'create', content: sanitizeMultiline(args.content) }),
    )
  }

  if (tool === 'Edit' && typeof args.old_string === 'string' && typeof args.new_string === 'string') {
    const oldLines = sanitizeMultiline(args.old_string).split('\n')
    const newLines = sanitizeMultiline(args.new_string).split('\n')
    const lines = [...oldLines.map(l => `-${l}`), ...newLines.map(l => `+${l}`)]
    return sanitizeArcDiffFile(
      buildDiffFromStructuredPatch(filePath, [
        {
          oldStart: 1,
          oldLines: oldLines.length,
          newStart: 1,
          newLines: newLines.length,
          lines,
        },
      ]),
    )
  }

  return null
}

function mergeArcDiff(existing: ArcDiffFile | undefined, incoming: ArcDiffFile): ArcDiffFile {
  if (existing === undefined) return incoming
  const incomingHunks = incoming.diff
    .split('\n')
    .filter(line => !line.startsWith('--- ') && !line.startsWith('+++ '))
    .join('\n')
    .trim()
  const mergedDiff = incomingHunks !== '' ? `${existing.diff}\n${incomingHunks}` : existing.diff
  return {
    path: existing.path,
    added: existing.added + incoming.added,
    removed: existing.removed + incoming.removed,
    diff: mergedDiff,
  }
}

function recordToolTiming(id: string, entry: ToolTimingEntry): void {
  if (toolTimings.size >= MAX_TIMING_ENTRIES && !toolTimings.has(id)) {
    const firstKey = toolTimings.keys().next().value
    if (firstKey !== undefined) toolTimings.delete(firstKey)
  }
  toolTimings.set(id, entry)
}

function pruneDiffCards(cards: Record<string, ArcPlacedDiffState>): Record<string, ArcPlacedDiffState> {
  const keys = Object.keys(cards)
  if (keys.length <= MAX_DIFF_CARDS) return cards
  const keep = keys.slice(-MAX_DIFF_CARDS)
  const next: Record<string, ArcPlacedDiffState> = {}
  for (const k of keep) {
    const item = cards[k]
    if (item !== undefined) next[k] = item
  }
  return next
}

function formatCollapsedDiffSummary(files: readonly ArcDiffFileEntry[]): string {
  const countLabel = files.length === 1 ? 'Review changes to 1 file' : `Review changes to ${files.length} files`
  const fileParts = files.slice(0, 4).map(file => {
    const name = baseFileName(file.path)
    const stats = [
      file.added > 0 ? `+${file.added}` : '',
      file.removed > 0 ? `-${file.removed}` : '',
    ]
      .filter(Boolean)
      .join(' ')
    return stats !== '' ? `${name} ${stats}` : name
  })
  const overflow = files.length > 4 ? ` +${files.length - 4} more` : ''
  return `${countLabel} · ${fileParts.join(' · ')}${overflow} ⌄`
}

function renderStepDetailDrawer(
  ui: { Box: any; Text: any; Code?: any },
  palette: ArcPalette,
  keyPrefix: string,
  tool: string,
  input: unknown,
  output: unknown,
  showDiff = true,
): RenderElement {
  const { Box, Text, Code } = ui
  const inputLines = summarizeInputLines(tool, input)
  const diffFile = showDiff ? extractDiffFromToolCall(tool, input, output) : null
  const outputLines = diffFile === null ? summarizeOutputLines(output) : []
  const shownOutput = outputLines.slice(0, MAX_DETAIL_LINES)
  const extraOutput = Math.max(0, outputLines.length - shownOutput.length)

  return (
    <Box
      key={`${keyPrefix}-drawer`}
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.borderSubtle}
      backgroundColor={palette.surface1}
      paddingX={1}
      marginLeft={2}
    >
      {inputLines.length > 0 && (
        <Box key={`${keyPrefix}-in`} flexDirection="column">
          <Text size="caption" color={palette.textFaint}>
            Input
          </Text>
          {inputLines.map((line, i) => (
            <Text key={`${keyPrefix}-in-${i}`} color={palette.textSecondary} mono wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Box>
      )}
      {diffFile !== null && Code !== undefined ? (
        <Box key={`${keyPrefix}-diff`} flexDirection="column" marginTop={inputLines.length > 0 ? 1 : 0}>
          <Code source={diffFile.diff} format="diff" path={diffFile.path} wrap="truncate-end" />
        </Box>
      ) : shownOutput.length > 0 ? (
        <Box key={`${keyPrefix}-out`} flexDirection="column" marginTop={inputLines.length > 0 ? 1 : 0}>
          <Text size="caption" color={palette.textFaint}>
            Output
          </Text>
          {shownOutput.map((line, i) => (
            <Text key={`${keyPrefix}-out-${i}`} color={palette.textMuted} mono wrap="truncate-end">
              {line === '' ? ' ' : line}
            </Text>
          ))}
          {extraOutput > 0 && (
            <Text size="caption" color={palette.textFaint}>
              {`+${extraOutput} more lines`}
            </Text>
          )}
        </Box>
      ) : null}
    </Box>
  )
}

function renderArcStepRow(params: {
  ui: { Box: any; Text: any; Button: any; Code?: any; Client?: any; Svg?: any }
  surface: string
  paletteMode: ArcPaletteMode
  palette: ArcPalette
  stepKey: string
  tool: string
  input: unknown
  output: unknown
  isRunning: boolean
  isErrored: boolean
  isInterrupted: boolean
  timing: ToolTimingEntry | undefined
  now: number
  isOpen: boolean
  railPrefix?: string
  maxCols: number
  onToggle: () => void | Promise<unknown>
}): RenderElement {
  const {
    ui,
    surface,
    paletteMode,
    palette,
    stepKey,
    tool,
    input,
    output,
    isRunning,
    isErrored,
    isInterrupted,
    timing,
    now,
    isOpen,
    railPrefix,
    maxCols,
    onToggle,
  } = params
  const { Box, Text, Button, Client, Svg } = ui
  const { action, target } = formatArcToolLabel(tool, input, isRunning)
  const fullLabel = target !== '' ? `${action} ${target}` : action
  const iconGlyph = toolStepIcon(tool, surface)
  const iconColor = isRunning
    ? palette.accent
    : isErrored
      ? palette.danger
      : isInterrupted
        ? palette.warning
        : palette.textMuted
  const durationText =
    !isRunning && timing?.durationMs !== undefined ? formatStepDuration(timing.durationMs) : ''
  const useDesktopSvg = surface === 'desktop' && Svg !== undefined
  const shimmerMax = Math.max(18, maxCols - 18)
  const shimmerProps: ArcShimmerProps = {
    text: fullLabel,
    startedAt: timing?.startedAt,
    now,
    phase: 'working',
    palette: paletteMode,
    maxChars: shimmerMax,
  }
  const hasDetails =
    summarizeInputLines(tool, input).length > 0 ||
    output !== undefined ||
    timing?.output !== undefined

  return (
    <Box key={`arc-step-${stepKey}`} flexDirection="column">
      <Box key={`arc-step-row-${stepKey}`} flexDirection="row" alignItems="center" columnGap={1}>
        {railPrefix !== undefined && railPrefix !== '' && (
          <Text color={palette.textFaint}>{railPrefix}</Text>
        )}
        {useDesktopSvg ? (
          <Svg
            source={buildDesktopStepSvg(tool, iconColor, isRunning)}
            alt={iconGlyph}
            width={14}
            height={14}
          />
        ) : (
          <Text color={iconColor}>{iconGlyph}</Text>
        )}
        <Box flexDirection="row" columnGap={1} flexGrow={1} flexShrink={1}>
          {isRunning ? (
            Client !== undefined && (surface === 'terminal' || surface === 'desktop') ? (
              <Client
                key={`arc-tool-shimmer-${stepKey}`}
                module="./arc-shimmer-client.tsx"
                props={shimmerProps}
              />
            ) : (
              renderArcShimmerFallback({ Box, Text }, shimmerProps)
            )
          ) : (
            <Text color={isErrored ? palette.danger : palette.textSecondary} wrap="truncate-end">
              {action}
              {target !== '' ? <Text color={palette.textMuted}>{` ${target}`}</Text> : ''}
            </Text>
          )}
        </Box>
        <Box flexDirection="row" alignItems="center" columnGap={1} flexShrink={0}>
          {durationText !== '' && (
            <Text color={palette.textMuted} tabular>
              {durationText}
            </Text>
          )}
          {isRunning ? (
            <Text color={palette.textMuted}>◔</Text>
          ) : isErrored ? (
            <Text color={palette.danger}>✗</Text>
          ) : isInterrupted ? (
            <Text color={palette.warning}>⊘</Text>
          ) : (
            <Text color={palette.success}>✓</Text>
          )}
          {hasDetails && (
            <Button
              key={`arc-disc-${stepKey}`}
              plain
              dimColor
              label={isOpen ? '⌃' : '⌄'}
              onPress={onToggle}
            />
          )}
        </Box>
      </Box>
      {isOpen &&
        renderStepDetailDrawer(ui, palette, `arc-step-${stepKey}`, tool, input, output ?? timing?.output, !isErrored && !isInterrupted && !isRunning && !timing?.isError)}
    </Box>
  )
}

export async function handleJevSkinCommand(
  $: EngineInterface,
  options: PluginOptions,
  rawArgs: string,
  paneId = 'jev',
): Promise<string> {
  const rest = rawArgs.trim().replace(/^skin\b/i, '').trim()
  const current = await readArcConfig($, options)
  if (rest === '' || rest.toLowerCase() === 'status') {
    const ext = await isExternalSkinActive($)
    const yieldNote =
      ext && current.mode === 'full' && !current.explicit
        ? ' (auto-yielding transcript to active skin; run /jev skin full to force)'
        : ''
    return `Arc skin: ${current.mode} · palette: ${current.palette}${yieldNote}. Usage: /jev skin [off|pane|full|dark|light]`
  }

  const tokens = rest.toLowerCase().split(/\s+/).filter(Boolean)
  let nextMode: ArcSkinMode | null = null
  let nextPalette: ArcPaletteMode | null = null

  for (const token of tokens) {
    if (token === 'off' || token === 'pane' || token === 'full') {
      nextMode = token
    } else if (token === 'dark' || token === 'light') {
      nextPalette = token
    } else {
      return `Unknown Arc skin option "${token}". Usage: /jev skin [off|pane|full|dark|light]`
    }
  }

  const finalMode = nextMode ?? current.mode
  const finalPalette = nextPalette ?? current.palette

  const finalExplicit = nextMode !== null ? nextMode === 'full' : current.explicit
  if (nextMode !== null) {
    await update($, arcSkinAtom, () => nextMode)
    await update($, arcSkinExplicitAtom, () => nextMode === 'full')
  }
  if (nextPalette !== null) {
    await update($, arcPaletteAtom, () => nextPalette)
  }

  if (finalMode === 'full') {
    cachedTranscriptActive = finalExplicit || !(await isExternalSkinActive($))
  } else {
    cachedTranscriptActive = false
  }

  if (finalMode === 'off') {
    await clearArcTheme($).catch(() => undefined)
  } else {
    await applyArcTheme($, { mode: finalMode, palette: finalPalette }).catch(() => undefined)
  }

  try {
    const openPanes = await $.ui.panes()
    if (openPanes.some(p => p.id === paneId)) {
      await $.ui.open({
        id: paneId,
        title: 'Jev',
        closeOnEscape: true,
        ...(finalMode !== 'off' ? { backgroundColor: arcPaneBg(finalPalette) } : {}),
      })
    }
  } catch {
    // Ignore when panes are unavailable (e.g. headless tests).
  }

  try {
    $.ui.invalidate('ui.render')
  } catch {
    // Ignore when invalidate is unavailable.
  }

  if (finalMode === 'off') {
    return 'Arc skin set to off (theme cleared).'
  }
  if (nextMode !== null && nextPalette !== null) {
    return `Arc skin set to ${finalMode} (${finalPalette} palette).`
  }
  if (nextMode !== null) {
    return `Arc skin set to ${finalMode} (${finalPalette} palette).`
  }
  return `Arc palette set to ${finalPalette} (skin: ${finalMode}).`
}

export async function arcToolCallStart(
  $: EngineInterface,
  e: { tool: unknown; tool_use_id?: unknown; agentId?: string },
): Promise<number | null> {
  if (e.agentId !== undefined || !cachedTranscriptActive) return null
  const callId = typeof e.tool_use_id === 'string' ? e.tool_use_id : ''
  if (callId === '') return null
  const toolName = String(e.tool)
  const startedAt = useWallClock ? Date.now() : await $.clock.now().catch(() => Date.now())
  recordToolTiming(callId, { startedAt, tool: toolName, input: e })
  return startedAt
}

export async function arcToolCallFinish(
  $: EngineInterface,
  e: { tool: unknown; tool_use_id?: unknown; agentId?: string },
  startedAt: number | null,
  ran: { result?: unknown; isError?: boolean; deny?: unknown },
): Promise<void> {
  if (e.agentId !== undefined || !cachedTranscriptActive) return
  const toolName = String(e.tool)
  const callId = typeof e.tool_use_id === 'string' ? e.tool_use_id : ''
  if (ran.deny !== undefined) {
    if (callId !== '' && startedAt !== null) {
      recordToolTiming(callId, {
        startedAt,
        endedAt: startedAt,
        durationMs: 0,
        tool: toolName,
        input: e,
        output: ran.result,
        isError: true,
      })
    }
    return
  }
  if (callId !== '' && startedAt !== null) {
    const endedAt = useWallClock ? Date.now() : await $.clock.now().catch(() => Date.now())
    recordToolTiming(callId, {
      startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - startedAt),
      tool: toolName,
      input: e,
      output: ran.result,
      isError: ran.isError === true,
    })
  }
  if (ran.isError !== true && DIFF_EDIT_TOOLS.has(toolName)) {
    const diff = extractDiffFromToolCall(toolName, e, ran.result)
    if (diff !== null) {
      turnDiffFiles.set(diff.path, mergeArcDiff(turnDiffFiles.get(diff.path), diff))
    }
  }
}

export async function arcPromptSubmit($: EngineInterface): Promise<void> {
  turnDiffFiles.clear()
  spinnerStarts.clear()
  await clearThinking($).catch(() => undefined)
}

export function arcTurnStart(e: { agentId?: unknown }): void {
  if (e.agentId === undefined) {
    turnDiffFiles.clear()
    spinnerStarts.clear()
  }
}

export async function arcTurnAbort($: EngineInterface): Promise<void> {
  spinnerStarts.clear()
  await clearThinking($).catch(() => undefined)
}

export async function arcTurnComplete(
  $: EngineInterface,
  options: PluginOptions,
  e: { agentId?: string },
): Promise<void> {
  if (e.agentId !== undefined) return
  spinnerStarts.clear()
  await clearThinking($).catch(() => undefined)
  if (turnDiffFiles.size === 0) return
  const files: ArcDiffFileEntry[] = [...turnDiffFiles.values()].map(file => ({
    path: sanitizeInline(file.path),
    added: file.added,
    removed: file.removed,
    diff: sanitizeMultiline(file.diff),
  }))
  turnDiffFiles.clear()
  const check = await shouldRenderArcTranscript($, options).catch(() => ({
    active: false,
    mode: 'off' as ArcSkinMode,
    palette: 'dark' as ArcPaletteMode,
  }))
  if (!check.active) return
  const id = `arc-diff-${++diffCardSeq}`
  const card: ArcPlacedDiffState = {
    id,
    files,
    expanded: false,
    activeTab: 0,
    dismissed: false,
  }
  await update($, arcDiffCardsAtom, cur => pruneDiffCards({ ...cur, [id]: card })).catch(() => undefined)
  await $.ui.place({ id }).catch(() => undefined)
}

export async function arcSessionEnd(
  $: EngineInterface,
  e: { reason?: string },
): Promise<void> {
  spinnerStarts.clear()
  turnDiffFiles.clear()
  await clearThinking($).catch(() => undefined)
  if (e.reason === 'clear') {
    toolTimings.clear()
    seenToolUses.clear()
    resetArcMessages()
    await update($, arcToolDisclosureAtom, () => ({})).catch(() => undefined)
    await update($, arcDiffCardsAtom, () => ({})).catch(() => undefined)
  }
}

export function registerArcTranscript(on: On, options: PluginOptions): void {
  registerArcMessages(on, options)

  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const check = await shouldRenderArcTranscript($, options)
    if (!check.active) return next(e)

    const table = $.ui.resolve(e) as unknown as {
      Box: any
      Text: any
      Client?: any
      Svg?: any
    }
    const { Box, Text, Client, Svg } = table
    const palette = arcColors(check.palette)
    const now = await $.clock.now().catch(() => Date.now())
    const thinking = await read($, arcThinkingAtom).catch(() => null)
    const mode = e.props.mode
    const isThinkingSnippet = mode === 'thinking' && thinking !== null && thinking.text !== ''

    let startedAt = spinnerStarts.get(e.requestId)
    if (isThinkingSnippet && thinking !== null) {
      startedAt = thinking.startedAt
    } else if (startedAt === undefined) {
      startedAt = now
      spinnerStarts.set(e.requestId, startedAt)
    }

    const baseWord = sanitizeInline(e.props.message ?? e.props.word ?? 'Working') || 'Working'
    const suffix = sanitizeInline(e.props.suffix ?? '')
    const hasEllipsis = baseWord.endsWith('…') || baseWord.endsWith('...')
    const activeLabel = isThinkingSnippet
      ? sanitizeInline(thinking!.text)
      : suffix !== '' && !hasEllipsis
        ? `${baseWord}${suffix}`
        : baseWord
    const prefix = mode === 'thinking' ? '✦ ' : '◔ '
    const maxChars = Math.max(24, (e.viewport?.columns ?? 80) - 14)
    const shimmerProps: ArcShimmerProps = {
      text: activeLabel,
      prefix,
      startedAt,
      now,
      phase: mode === 'thinking' ? 'thinking' : 'working',
      palette: check.palette,
      maxChars,
    }

    const useClient = Client !== undefined && (e.surface === 'terminal' || e.surface === 'desktop')
    return (
      <Box key="arc-spinner" flexDirection="row" alignItems="center" columnGap={1}>
        {e.surface === 'desktop' && Svg !== undefined && (
          <Svg
            source={buildDesktopSpinnerSvg(mode, mode === 'thinking' ? palette.accent : palette.textMuted)}
            alt={mode === 'thinking' ? '✦' : '◔'}
            width={14}
            height={14}
          />
        )}
        {useClient ? (
          <Client
            key={`arc-spinner-client-${e.requestId}`}
            module="./arc-shimmer-client.tsx"
            props={shimmerProps}
          />
        ) : (
          renderArcShimmerFallback({ Box, Text }, shimmerProps)
        )}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const check = await shouldRenderArcTranscript($, options)
    if (!check.active || e.props.isExpanded === true) return next(e)

    const table = $.ui.resolve(e) as unknown as {
      Box: any
      Text: any
      Button: any
      Code?: any
      Client?: any
      Svg?: any
    }
    const callId = e.props.tool_use_id
    seenToolUses.add(callId)
    const [disclosure, now] = await Promise.all([
      read($, arcToolDisclosureAtom).catch(() => ({} as Record<string, boolean>)),
      $.clock.now().catch(() => Date.now()),
    ])
    const isOpen = disclosure[callId] === true
    const timing = toolTimings.get(callId)
    const palette = arcColors(check.palette)

    return renderArcStepRow({
      ui: table,
      surface: e.surface,
      paletteMode: check.palette,
      palette,
      stepKey: callId,
      tool: e.props.tool,
      input: e.props.input,
      output: e.props.output,
      isRunning: e.props.isRunning,
      isErrored: e.props.isErrored,
      isInterrupted: e.props.isInterrupted,
      timing,
      now,
      isOpen,
      maxCols: e.viewport?.columns ?? 80,
      onToggle: () => update($, arcToolDisclosureAtom, cur => ({ ...cur, [callId]: !cur[callId] })),
    })
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    const check = await shouldRenderArcTranscript($, options)
    if (!check.active || e.props.isExpanded === true || e.props.isCallsOnly === false || e.props.calls.length === 0) {
      return next(e)
    }

    const table = $.ui.resolve(e) as unknown as {
      Box: any
      Text: any
      Button: any
      Code?: any
      Client?: any
      Svg?: any
    }
    const { Box } = table
    const [disclosure, now] = await Promise.all([
      read($, arcToolDisclosureAtom).catch(() => ({} as Record<string, boolean>)),
      $.clock.now().catch(() => Date.now()),
    ])
    const palette = arcColors(check.palette)
    const maxCols = e.viewport?.columns ?? 80

    return (
      <Box key={`arc-group-${e.requestId}`} flexDirection="column">
        {e.props.calls.map((call: ToolGroupCall, idx: number) => {
          const stepKey = call.tool_use_id ?? `${e.requestId}:${idx}`
          if (call.tool_use_id !== undefined) seenToolUses.add(call.tool_use_id)
          const timing = call.tool_use_id !== undefined ? toolTimings.get(call.tool_use_id) : undefined
          const isLast = idx === e.props.calls.length - 1
          return renderArcStepRow({
            ui: table,
            surface: e.surface,
            paletteMode: check.palette,
            palette,
            stepKey,
            tool: call.tool,
            input: call.input,
            output: call.output,
            isRunning: call.isRunning,
            isErrored: call.isErrored,
            isInterrupted: call.isInterrupted,
            timing,
            now,
            isOpen: disclosure[stepKey] === true,
            railPrefix: e.props.calls.length > 1 ? (isLast ? '└' : '│') : undefined,
            maxCols,
            onToggle: () => update($, arcToolDisclosureAtom, cur => ({ ...cur, [stepKey]: !cur[stepKey] })),
          })
        })}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    const check = await shouldRenderArcTranscript($, options)
    if (!check.active || e.props.isExpanded === true) return next(e)

    const table = $.ui.resolve(e) as unknown as {
      Box: any
      Text: any
      Button: any
      Code?: any
    }
    const { Box, Text, Button } = table
    const callId = e.props.tool_use_id
    const palette = arcColors(check.palette)

    if (!e.props.isErrored && seenToolUses.has(callId)) {
      return <Box key={`arc-result-folded-${callId}`} />
    }

    const disclosure = await read($, arcToolDisclosureAtom).catch(() => ({} as Record<string, boolean>))
    const key = `res:${callId}`
    const isOpen = disclosure[key] === true
    const lines = summarizeOutputLines(e.props.output)
    const head = clipText(lines[0] ?? (e.props.isErrored ? 'Tool call failed' : 'Done'), 76)

    if (e.props.isErrored) {
      return (
        <Box key={`arc-result-err-${callId}`} flexDirection="column">
          <Box flexDirection="row" alignItems="center" columnGap={1} paddingLeft={2}>
            <Text color={palette.danger}>✗</Text>
            <Text color={palette.danger} wrap="truncate-end">
              {head}
            </Text>
            {lines.length > 1 && (
              <Button
                key={`arc-res-disc-${callId}`}
                plain
                dimColor
                label={isOpen ? '⌃' : '⌄'}
                onPress={() => update($, arcToolDisclosureAtom, cur => ({ ...cur, [key]: !cur[key] }))}
              />
            )}
          </Box>
          {isOpen && renderStepDetailDrawer(table, palette, `arc-res-${callId}`, e.props.tool, undefined, e.props.output, false)}
        </Box>
      )
    }

    return (
      <Box key={`arc-result-${callId}`} flexDirection="column">
        <Box flexDirection="row" alignItems="center" columnGap={1} paddingLeft={2}>
          <Text color={palette.textFaint}>└</Text>
          <Text color={palette.textMuted} wrap="truncate-end">
            {head}
          </Text>
          {lines.length > 0 && (
            <Button
              key={`arc-res-disc-${callId}`}
              plain
              dimColor
              label={isOpen ? '⌃' : '⌄'}
              onPress={() => update($, arcToolDisclosureAtom, cur => ({ ...cur, [key]: !cur[key] }))}
            />
          )}
        </Box>
        {isOpen && renderStepDetailDrawer(table, palette, `arc-res-${callId}`, e.props.tool, undefined, e.props.output)}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    const check = await shouldRenderArcTranscript($, options)
    if (!check.active || e.props.isExpanded === true || e.props.waitingFor !== undefined) {
      return next(e)
    }

    const { Box, Text } = $.ui.resolve(e)
    const palette = arcColors(check.palette)
    const safeWord = sanitizeInline(e.props.word) || 'Done'
    return (
      <Box key="arc-turn-duration" flexDirection="row" columnGap={1}>
        <Text color={palette.textFaint}>─</Text>
        <Text color={palette.textMuted} tabular>
          {`${safeWord} · ${formatStepDuration(e.props.durationMs)}`}
        </Text>
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'CodeBlock' }, async ($, e, next) => {
    const check = await shouldRenderArcTranscript($, options)
    if (!check.active || !e.props.isClosed) return next(e)

    const table = $.ui.resolve(e) as unknown as ArcMessageKit
    if (table.Code === undefined) return next(e)
    const palette = arcColors(check.palette)
    const uiState = await read($, arcToolDisclosureAtom).catch(() => ({} as Record<string, boolean>))
    const blockKey = sanitizeInline(e.requestId).replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 48) || 'cb'
    const copyStateKey = `msgcopy:cb:${blockKey}`
    const foldStateKey = `msgfold:cb:${blockKey}`

    return renderArcCodeCard({
      ui: table,
      palette,
      cardKey: 'arc-codeblock',
      copyButtonKey: 'arc-codeblock-copy',
      foldButtonKey: 'arc-codeblock-fold',
      language: e.props.language,
      source: e.props.source,
      isDiff: isDiffLanguage(e.props.language),
      isCopied: uiState[copyStateKey] === true,
      isExpanded: uiState[foldStateKey] === true,
      onCopy: createCopyHandler($, copyStateKey, e.props.source),
      onToggleFold: createFoldToggleHandler($, foldStateKey),
    })
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Ask' }, async ($, e, next) => {
    const check = await shouldRenderArcTranscript($, options)
    if (!check.active) return next(e)

    const engineNode = await next(e)
    const { Box, Text } = $.ui.resolve(e)
    const palette = arcColors(check.palette)
    const { target } = formatArcToolLabel(e.props.tool, e.props.input, false)
    const safeTool = sanitizeInline(e.props.tool) || 'Tool'
    const reason = typeof e.props.reason === 'string' ? clipText(e.props.reason, 60) : ''

    // Strictly read-only preview above engineNode: no Button, no Client, no hover, no side padding on outer Box.
    return (
      <Box flexDirection="column">
        <Box
          flexDirection="row"
          columnGap={1}
          borderStyle="round"
          borderColor={palette.borderSubtle}
          backgroundColor={palette.surface1}
          paddingX={1}
        >
          <Text color={palette.accent}>{toolStepIcon(safeTool, e.surface)}</Text>
          <Text color={palette.textPrimary} weight="medium">
            {safeTool}
          </Text>
          {target !== '' && (
            <Text color={palette.textMuted} wrap="truncate-end">
              {target}
            </Text>
          )}
          {reason !== '' && (
            <Text color={palette.textFaint} wrap="truncate-end">
              {`· ${reason}`}
            </Text>
          )}
        </Box>
        {engineNode}
      </Box>
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    if (e.props.plugin !== 'herdr-jev' || !e.props.id.startsWith('arc-diff-')) return next(e)

    const cards = await read($, arcDiffCardsAtom).catch(() => ({} as Record<string, ArcPlacedDiffState>))
    const card = cards[e.props.id]
    if (card === undefined || card.dismissed || card.files.length === 0) return next(e)

    const check = await shouldRenderArcTranscript($, options)
    if (!check.active) return next(e)

    const table = $.ui.resolve(e) as unknown as {
      Box: any
      Text: any
      Button: any
      Code?: any
    }
    const { Box, Text, Button } = table
    const palette = arcColors(check.palette)
    const cardId = card.id
    const width = e.viewport?.columns !== undefined ? Math.max(36, Math.min(100, e.viewport.columns - 2)) : undefined

    const toggleExpanded = () =>
      update($, arcDiffCardsAtom, cur => {
        const live = cur[cardId]
        return live === undefined ? cur : { ...cur, [cardId]: { ...live, expanded: !live.expanded } }
      })

    const dismissCard = () =>
      update($, arcDiffCardsAtom, cur => {
        const live = cur[cardId]
        return live === undefined ? cur : { ...cur, [cardId]: { ...live, dismissed: true } }
      })

    if (!card.expanded) {
      const summaryLabel = formatCollapsedDiffSummary(card.files)
      const countText =
        card.files.length === 1 ? 'Review changes to 1 file' : `Review changes to ${card.files.length} files`
      const shownFiles = card.files.slice(0, 4)
      const extraFiles = Math.max(0, card.files.length - shownFiles.length)

      return (
        <Box
          key={`arc-placed-collapsed-${cardId}`}
          flexDirection="row"
          justifyContent="space-between"
          alignItems="center"
          columnGap={1}
          borderStyle="round"
          borderColor={palette.borderSubtle}
          backgroundColor={palette.surface1}
          paddingX={1}
          width={width}
        >
          <Button
            key={`arc-diff-expand-${cardId}`}
            plain
            label={summaryLabel}
            onPress={toggleExpanded}
          >
            <Text color={palette.textPrimary} weight="medium">
              {countText}
            </Text>
            {shownFiles.map(file => (
              <Text color={palette.textMuted}>
                {` · ${baseFileName(file.path)}`}
                {file.added > 0 ? <Text color={palette.diffAddText} tabular>{` +${file.added}`}</Text> : ''}
                {file.removed > 0 ? <Text color={palette.diffDelText} tabular>{` -${file.removed}`}</Text> : ''}
              </Text>
            ))}
            {extraFiles > 0 ? <Text color={palette.textFaint}>{` +${extraFiles} more`}</Text> : ''}
            <Text color={palette.textMuted}>{' ⌄'}</Text>
          </Button>
          <Button
            key={`arc-diff-dismiss-${cardId}`}
            plain
            dimColor
            label="×"
            onPress={dismissCard}
          />
        </Box>
      )
    }

    const diffCard = ArcDiffCard({
      ui: table,
      files: card.files,
      activeIndex: card.activeTab,
      onSelectFile: index =>
        update($, arcDiffCardsAtom, cur => {
          const live = cur[cardId]
          return live === undefined ? cur : { ...cur, [cardId]: { ...live, activeTab: index } }
        }),
      footerNote: 'Click tabs to inspect file diffs.',
      palette: check.palette,
      width,
      keyPrefix: `arc-placed-${cardId}`,
      onDismiss: dismissCard,
      dismissLabel: 'Dismiss',
    })

    return (
      <Box key={`arc-placed-expanded-${cardId}`} flexDirection="column">
        <Box flexDirection="row" justifyContent="flex-end" paddingX={1}>
          <Button
            key={`arc-diff-collapse-${cardId}`}
            plain
            dimColor
            label="⌃ Collapse"
            onPress={toggleExpanded}
          />
        </Box>
        {diffCard}
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
