import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  On,
  PluginOptions,
  RenderElement,
  RenderSurface,
  Timer,
  UiPressArgument,
} from 'claude-code'

import type { ArcPaletteMode, ArcSkinMode } from '../types'
import { arcColors, normalizeArcPalette, normalizeArcSkinMode } from './arc-theme'
import type { ArcPalette } from './arc-theme'
import { redactSecrets } from './receipts'

export type TableAlign = 'left' | 'center' | 'right'
export type AlertKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION'
export type ChartKind = 'bar' | 'sparkline'

export type ChartDatum = {
  label: string
  value: number
  displayValue: string
  unit?: string
}

export type AssistantBlock =
  | {
      kind: 'prose'
      text: string
    }
  | {
      kind: 'table'
      headers: string[]
      alignments: TableAlign[]
      rows: string[][]
      raw: string
    }
  | {
      kind: 'code'
      language: string
      source: string
      isDiff: boolean
      raw: string
    }
  | {
      kind: 'chart'
      chartKind: ChartKind
      language: string
      title?: string
      items: ChartDatum[]
      source: string
      raw: string
    }
  | {
      kind: 'alert'
      alertKind: AlertKind
      title: string
      body: string
      raw: string
    }

export type ArcMessageKit = {
  Box: any
  Text: any
  Button: any
  Code?: any
  Markdown?: any
  Svg?: any
}

export const ARC_CODE_FOLD_LINES = 24
const COPY_FEEDBACK_MS = 1600
const MAX_STATE_KEYS = 160
const MAX_RENDER_TEXT_CHARS = 96_000
const MAX_CELL_WRAP_LINES = 3
const MICRO_BAR_CELLS = 6

const BAR_STEPS = [' ', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█'] as const
const SPARK_STEPS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const

const CONTROL_INLINE_RE = /[\x00-\x1f\x7f-\x9f]/g
const BIDI_INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/
const ALERT_OPEN_RE = /^[ ]{0,3}>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i
const BLOCKQUOTE_LINE_RE = /^[ ]{0,3}>(.*)$/
const HUNK_HEADER_RE = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m
const DIFF_LANGUAGES = new Set(['diff', 'patch', 'udiff'])
const BAR_CHART_LANGUAGES = new Set(['chart', 'bar', 'barchart'])
const SPARK_CHART_LANGUAGES = new Set(['sparkline', 'spark'])

const PERCENT_RE = /^([+-]?\d+(?:\.\d+)?)\s*%$/
const METRIC_NUM_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|us|µs|kb|mb|gb|req\/s|ops\/s|rps|tok\/s|x)?$/i
const NUMERIC_CELL_RE = /^[+-]?\$?\d[\d,]*(?:\.\d+)?\s*(?:%|ms|s|us|µs|kb|mb|gb|k|m|x|req\/s|ops\/s)?$/i
const SKIP_BAR_HEADER_RE = /^(?:#|id|no\.?|line|row|port|code|year|ano|version|ver)$/i

const arcMessageUiAtom = atom(
  { plugin: 'herdr-jev', key: 'arcToolDisclosure' } as const,
  {} as Record<string, boolean>,
)
const arcSkinModeAtom = atom({ plugin: 'herdr-jev', key: 'arcSkin' } as const, null as ArcSkinMode | null)
const arcSkinExplicitFlagAtom = atom({ plugin: 'herdr-jev', key: 'arcSkinExplicit' } as const, false)
const arcPaletteModeAtom = atom({ plugin: 'herdr-jev', key: 'arcPalette' } as const, null as ArcPaletteMode | null)
const enginePluginsListAtom = atom(
  { plugin: 'engine', key: 'plugins' } as const,
  undefined as { name: string; scope: string; state: 'enabled' | 'disabled' | 'failed' }[] | undefined,
)
const claudeSkinsSkinAtom = atom({ plugin: 'claude-skins', key: 'skin' } as never, null as unknown)
const plainSkinsSkinAtom = atom({ plugin: 'skins', key: 'skin' } as never, null as unknown)

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTruthyExternalSkin(active: unknown): boolean {
  if (typeof active === 'string') {
    const clean = active.trim().toLowerCase()
    return clean !== '' && clean !== 'off' && clean !== 'none'
  }
  if (isPlainObj(active)) {
    return active.enabled !== false && active.name !== 'off' && active.name !== 'none'
  }
  return false
}

async function shouldRenderArcMessages(
  $: EngineInterface,
  options: PluginOptions,
): Promise<{ active: boolean; mode: ArcSkinMode; palette: ArcPaletteMode }> {
  const [storedMode, storedPalette, explicit] = await Promise.all([
    read($, arcSkinModeAtom).catch(() => null),
    read($, arcPaletteModeAtom).catch(() => null),
    read($, arcSkinExplicitFlagAtom).catch(() => false),
  ])
  const mode = normalizeArcSkinMode(storedMode, normalizeArcSkinMode(options.arcSkin, 'full'))
  const palette = normalizeArcPalette(storedPalette, normalizeArcPalette(options.arcPalette, 'dark'))
  if (mode !== 'full') {
    return { active: false, mode, palette }
  }
  if (explicit !== true) {
    const [plugins, claudeSkin, plainSkin] = await Promise.all([
      read($, enginePluginsListAtom).catch(() => undefined),
      read($, claudeSkinsSkinAtom as never).catch(() => null),
      read($, plainSkinsSkinAtom as never).catch(() => null),
    ])
    if (Array.isArray(plugins)) {
      for (const item of plugins) {
        if (
          isPlainObj(item) &&
          item.state === 'enabled' &&
          typeof item.name === 'string' &&
          /(^|\/|-)(claude-skins|skins)$/i.test(item.name.trim())
        ) {
          return { active: false, mode, palette }
        }
      }
    }
    if (isTruthyExternalSkin(claudeSkin) || isTruthyExternalSkin(plainSkin)) {
      return { active: false, mode, palette }
    }
  }
  return { active: true, mode, palette }
}

const copyTimers = new Map<string, Timer>()

export function resetArcMessages(): void {
  for (const timer of copyTimers.values()) {
    try {
      timer.cancel()
    } catch {
      // Ignore already-completed timers.
    }
  }
  copyTimers.clear()
}

export function sanitizeMultilineText(value: string): string {
  if (value === '') return ''
  const cleaned = redactSecrets(value.replace(/\r\n?/g, '\n')).replace(BIDI_INVISIBLE_RE, '')
  return cleaned.length > MAX_RENDER_TEXT_CHARS ? cleaned.slice(0, MAX_RENDER_TEXT_CHARS) : cleaned
}

export function sanitizeInlineText(value: string): string {
  if (value === '') return ''
  return sanitizeMultilineText(value)
    .replace(CONTROL_INLINE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isDiffLanguage(language: string): boolean {
  return DIFF_LANGUAGES.has(language.trim().toLowerCase())
}

function escapeXml(text: string): string {
  return sanitizeInlineText(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function safeStateSegment(raw: string): string {
  const cleaned = sanitizeInlineText(raw).replace(/[^a-zA-Z0-9:_-]/g, '_')
  return cleaned.length > 48 ? cleaned.slice(0, 48) : cleaned || 'site'
}

function splitTableRowCells(line: string): string[] | null {
  if (!line.includes('|')) return null
  const trimmed = line.trim()
  if (trimmed === '') return null

  const rawCells: string[] = []
  let buf = ''
  let inCode = false
  let hasPipe = false

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      buf += '|'
      i += 1
      continue
    }
    if (ch === '`') {
      inCode = !inCode
      buf += ch
      continue
    }
    if (ch === '|' && !inCode) {
      hasPipe = true
      rawCells.push(buf.trim())
      buf = ''
      continue
    }
    buf += ch
  }
  if (!hasPipe) return null
  rawCells.push(buf.trim())

  if (trimmed.startsWith('|') && rawCells.length > 0 && rawCells[0] === '') {
    rawCells.shift()
  }
  if (
    trimmed.endsWith('|') &&
    !trimmed.endsWith('\\|') &&
    rawCells.length > 0 &&
    rawCells[rawCells.length - 1] === ''
  ) {
    rawCells.pop()
  }

  return rawCells.length > 0 ? rawCells : null
}

function parseTableSeparator(line: string, expectedCols: number): TableAlign[] | null {
  const cells = splitTableRowCells(line)
  if (cells === null || cells.length !== expectedCols) return null
  const aligns: TableAlign[] = []
  for (const cell of cells) {
    const clean = cell.trim()
    if (!/^:?-{1,}:?$/.test(clean)) return null
    if (clean.startsWith(':') && clean.endsWith(':')) aligns.push('center')
    else if (clean.endsWith(':')) aligns.push('right')
    else aligns.push('left')
  }
  return aligns
}

function isTableBoundaryLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed === '') return true
  if (FENCE_OPEN_RE.test(line)) return true
  if (ALERT_OPEN_RE.test(line)) return true
  if (/^#{1,6}\s/.test(trimmed)) return true
  if (/^[-*_]{3,}$/.test(trimmed)) return true
  return false
}

function parseNumericToken(raw: string): { value: number; unit?: string; displayValue: string } | null {
  const clean = sanitizeInlineText(raw)
  if (clean === '') return null
  const pct = PERCENT_RE.exec(clean)
  if (pct !== null) {
    const num = Number(pct[1])
    if (!Number.isFinite(num)) return null
    return { value: num, unit: '%', displayValue: `${num}%` }
  }
  const currency = /^\$([+-]?\d+(?:\.\d+)?)$/.exec(clean)
  if (currency !== null) {
    const num = Number(currency[1])
    if (!Number.isFinite(num)) return null
    return { value: num, unit: '$', displayValue: clean }
  }
  const metric = /^([+-]?\d+(?:\.\d+)?)\s*([a-zA-Zµ/%]{1,8})?$/.exec(clean)
  if (metric !== null) {
    const num = Number(metric[1])
    if (!Number.isFinite(num)) return null
    const unit = metric[2] !== undefined && metric[2] !== '' ? metric[2] : undefined
    return { value: num, unit, displayValue: unit !== undefined ? `${num}${unit}` : String(num) }
  }
  return null
}

function parseMermaidXyChart(source: string): { chartKind: ChartKind; title?: string; items: ChartDatum[] } | null {
  const lines = source.split('\n').map(l => l.trim()).filter(Boolean)
  if (lines.length === 0 || !/^xychart-beta\b/i.test(lines[0]!)) return null

  let title: string | undefined
  let labels: string[] = []
  let values: number[] = []
  let chartKind: ChartKind = 'bar'

  for (const line of lines.slice(1)) {
    const titleMatch = /^title\s+"([^"]+)"$|^title\s+(.+)$/i.exec(line)
    if (titleMatch !== null) {
      title = sanitizeInlineText(titleMatch[1] ?? titleMatch[2] ?? '')
      continue
    }
    const xAxisMatch = /^x-axis\s+\[([^\]]+)\]/i.exec(line)
    if (xAxisMatch !== null) {
      labels = xAxisMatch[1]!
        .split(',')
        .map(part => sanitizeInlineText(part.replace(/^["']|["']$/g, '')))
        .filter(Boolean)
      continue
    }
    const barMatch = /^bar\s+\[([^\]]+)\]/i.exec(line)
    if (barMatch !== null) {
      chartKind = 'bar'
      values = barMatch[1]!
        .split(',')
        .map(v => Number(v.trim()))
        .filter(n => Number.isFinite(n))
      continue
    }
    const lineMatch = /^line\s+\[([^\]]+)\]/i.exec(line)
    if (lineMatch !== null && values.length === 0) {
      chartKind = 'sparkline'
      values = lineMatch[1]!
        .split(',')
        .map(v => Number(v.trim()))
        .filter(n => Number.isFinite(n))
    }
  }

  if (values.length === 0) return null
  if (chartKind === 'sparkline' && values.length < 2) return null

  const items: ChartDatum[] = values.slice(0, 24).map((val, idx) => ({
    label: labels[idx] ?? `#${idx + 1}`,
    value: val,
    displayValue: String(val),
  }))

  return { chartKind, title, items }
}

function parseChartBlock(
  language: string,
  source: string,
): { chartKind: ChartKind; title?: string; items: ChartDatum[] } | null {
  const normLang = language.trim().toLowerCase()
  if (normLang === 'mermaid') {
    return parseMermaidXyChart(source)
  }

  const isBar = BAR_CHART_LANGUAGES.has(normLang)
  const isSpark = SPARK_CHART_LANGUAGES.has(normLang)
  if (!isBar && !isSpark) return null

  const lines = source.split('\n').map(l => l.trim()).filter(Boolean)
  if (lines.length === 0) return null

  let title: string | undefined
  const dataLines: string[] = []

  for (const line of lines) {
    const titleMatch = /^(?:title\s*[:=]\s*|#\s+)(.+)$/i.exec(line)
    if (titleMatch !== null && title === undefined && dataLines.length === 0) {
      title = sanitizeInlineText(titleMatch[1]!.replace(/^["']|["']$/g, ''))
      continue
    }
    dataLines.push(line)
  }

  if (dataLines.length === 0) return null

  // Optional JSON object support for chart blocks: {"API": 42, "DB": 18}
  const joined = dataLines.join('\n').trim()
  if (joined.startsWith('{') && joined.endsWith('}')) {
    try {
      const parsed = JSON.parse(joined) as Record<string, unknown>
      const items: ChartDatum[] = []
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          items.push({ label: sanitizeInlineText(k) || 'Item', value: v, displayValue: String(v) })
        }
      }
      if (items.length >= (isSpark ? 2 : 1)) {
        return { chartKind: isSpark ? 'sparkline' : 'bar', title, items: items.slice(0, 24) }
      }
    } catch {
      // Fall through to line parser.
    }
  }

  // Try key: value / key | value / key = value rows
  const labeledItems: ChartDatum[] = []
  for (const line of dataLines) {
    const kvMatch = /^([^:|=\n]+?)\s*(?::|\||=)\s*([^\n]+)$/.exec(line)
    if (kvMatch === null) continue
    const label = sanitizeInlineText(kvMatch[1]!)
    const parsedNum = parseNumericToken(kvMatch[2]!)
    if (label !== '' && parsedNum !== null) {
      labeledItems.push({
        label,
        value: parsedNum.value,
        displayValue: parsedNum.displayValue,
        unit: parsedNum.unit,
      })
    }
  }

  if (labeledItems.length >= (isSpark ? 2 : 1)) {
    return { chartKind: isSpark ? 'sparkline' : 'bar', title, items: labeledItems.slice(0, 24) }
  }

  // For sparkline blocks, also accept comma/space-separated numbers: "12, 18, 15, 29, 44"
  if (isSpark) {
    const tokens = dataLines
      .join(' ')
      .split(/[\s,;]+/)
      .map(t => t.trim())
      .filter(Boolean)
    const series: ChartDatum[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const parsedNum = parseNumericToken(tokens[i]!)
      if (parsedNum === null) return null
      series.push({
        label: `#${i + 1}`,
        value: parsedNum.value,
        displayValue: parsedNum.displayValue,
        unit: parsedNum.unit,
      })
    }
    if (series.length >= 2) {
      return { chartKind: 'sparkline', title, items: series.slice(0, 48) }
    }
  }

  return null
}

function defaultAlertTitle(kind: AlertKind): string {
  switch (kind) {
    case 'NOTE':
      return 'Note'
    case 'TIP':
      return 'Tip'
    case 'IMPORTANT':
      return 'Important'
    case 'WARNING':
      return 'Warning'
    case 'CAUTION':
      return 'Caution'
  }
}

export function splitAssistantMarkdown(text: string): AssistantBlock[] {
  const normalized = text.replace(/\r\n?/g, '\n')
  if (normalized.trim() === '') return []

  const lines = normalized.split('\n')
  const blocks: AssistantBlock[] = []
  let proseBuf: string[] = []

  const flushProse = () => {
    const joined = proseBuf.join('\n').trim()
    proseBuf = []
    if (joined !== '') {
      blocks.push({ kind: 'prose', text: joined })
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!

    // 1. Fenced code / diff / chart blocks (highest priority so pipes/alerts inside are never misparsed)
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!
      const fenceChar = marker[0]!
      const fenceLen = marker.length
      const infoRaw = fenceMatch[2] ?? ''
      const isValidBacktickInfo = fenceChar !== '`' || !infoRaw.includes('`')
      if (isValidBacktickInfo) {
        flushProse()
        const startIdx = i
        const language = (infoRaw.trim().split(/\s+/)[0] ?? '').toLowerCase()
        const bodyLines: string[] = []
        i += 1
        while (i < lines.length) {
          const cur = lines[i]!
          const trimmedCur = cur.trim()
          const closeMatch =
            fenceChar === '`'
              ? /^[ ]{0,3}(`{3,})[ ]*$/.exec(cur)
              : /^[ ]{0,3}(~{3,})[ ]*$/.exec(cur)
          if (closeMatch !== null && closeMatch[1]!.length >= fenceLen && trimmedCur.length >= fenceLen) {
            i += 1
            break
          }
          bodyLines.push(cur)
          i += 1
        }
        const source = bodyLines.join('\n')
        const raw = lines.slice(startIdx, i).join('\n')
        const parsedChart = parseChartBlock(language, source)
        if (parsedChart !== null) {
          blocks.push({
            kind: 'chart',
            chartKind: parsedChart.chartKind,
            language,
            title: parsedChart.title,
            items: parsedChart.items,
            source,
            raw,
          })
        } else {
          blocks.push({
            kind: 'code',
            language,
            source,
            isDiff: isDiffLanguage(language),
            raw,
          })
        }
        continue
      }
    }

    // 2. GFM Pipe Tables
    if (i + 1 < lines.length && line.includes('|') && lines[i + 1]!.includes('|')) {
      const headerCells = splitTableRowCells(line)
      if (headerCells !== null && headerCells.length >= 1) {
        const alignments = parseTableSeparator(lines[i + 1]!, headerCells.length)
        if (alignments !== null) {
          flushProse()
          const startIdx = i
          const colCount = headerCells.length
          const rows: string[][] = []
          i += 2
          while (i < lines.length) {
            const rowLine = lines[i]!
            if (isTableBoundaryLine(rowLine) || !rowLine.includes('|')) break
            const rowCells = splitTableRowCells(rowLine)
            if (rowCells === null) break
            const normalizedRow: string[] = []
            for (let c = 0; c < colCount; c += 1) {
              normalizedRow.push(rowCells[c] ?? '')
            }
            rows.push(normalizedRow)
            i += 1
          }
          blocks.push({
            kind: 'table',
            headers: headerCells,
            alignments,
            rows,
            raw: lines.slice(startIdx, i).join('\n'),
          })
          continue
        }
      }
    }

    // 3. GitHub Alert Callouts (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION])
    const alertMatch = ALERT_OPEN_RE.exec(line)
    if (alertMatch !== null) {
      flushProse()
      const startIdx = i
      const alertKind = alertMatch[1]!.toUpperCase() as AlertKind
      const customTitle = sanitizeInlineText(alertMatch[2] ?? '')
      const title = customTitle !== '' ? customTitle : defaultAlertTitle(alertKind)
      const bodyLines: string[] = []
      i += 1
      while (i < lines.length) {
        const bqMatch = BLOCKQUOTE_LINE_RE.exec(lines[i]!)
        if (bqMatch === null) break
        const content = bqMatch[1]!.startsWith(' ') ? bqMatch[1]!.slice(1) : bqMatch[1]!
        bodyLines.push(content)
        i += 1
      }
      blocks.push({
        kind: 'alert',
        alertKind,
        title,
        body: bodyLines.join('\n').trim(),
        raw: lines.slice(startIdx, i).join('\n'),
      })
      continue
    }

    proseBuf.push(line)
    i += 1
  }

  flushProse()
  return blocks
}

function stripInlineMarkdownCell(raw: string): { text: string; isBold: boolean } {
  const clean = sanitizeInlineText(raw)
  if (clean === '') return { text: '', isBold: false }

  let isBold = false
  let out = clean
  if (/^\*\*([^*]+)\*\*$/.test(out)) {
    isBold = true
    out = out.slice(2, -2)
  }
  out = out
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
  return { text: sanitizeInlineText(out), isBold }
}

type CellTone = 'success' | 'danger' | 'warning' | 'diffAdd' | 'diffDel' | 'number' | 'default'

function classifyCellTone(text: string): { tone: CellTone; isNumeric: boolean } {
  const clean = text.trim()
  if (clean === '') return { tone: 'default', isNumeric: false }

  if (
    /[✓✔✅]/.test(clean) ||
    /^(?:pass|passed|ok|done|ready|active|healthy|success|approved|yes)\b/i.test(clean)
  ) {
    return { tone: 'success', isNumeric: false }
  }
  if (
    /[✗✘✕❌]/.test(clean) ||
    /^(?:fail|failed|error|err|broken|denied|rejected|critical|down)\b/i.test(clean)
  ) {
    return { tone: 'danger', isNumeric: false }
  }
  if (
    /[⚠⚡]/.test(clean) ||
    /^(?:warn|warning|degraded|pending|skip|skipped|partial|stale|slow)\b/i.test(clean)
  ) {
    return { tone: 'warning', isNumeric: false }
  }
  if (/^\+\d+(?:\.\d+)?%?$/.test(clean)) {
    return { tone: 'diffAdd', isNumeric: true }
  }
  if (/^-\d+(?:\.\d+)?%?$/.test(clean)) {
    return { tone: 'diffDel', isNumeric: true }
  }
  if (NUMERIC_CELL_RE.test(clean)) {
    return { tone: 'number', isNumeric: true }
  }
  return { tone: 'default', isNumeric: false }
}

function cellColorForTone(tone: CellTone, pal: ArcPalette): string {
  switch (tone) {
    case 'success':
      return pal.success
    case 'danger':
      return pal.danger
    case 'warning':
      return pal.warning
    case 'diffAdd':
      return pal.diffAddText
    case 'diffDel':
      return pal.diffDelText
    case 'number':
      return pal.textPrimary
    case 'default':
      return pal.textSecondary
  }
}

type TableBarColumn = {
  colIndex: number
  max: number
  isPercent: boolean
  values: (number | null)[]
}

function detectTableMicroBarColumn(
  headers: readonly string[],
  cleanedRows: readonly (readonly string[])[],
): TableBarColumn | null {
  if (cleanedRows.length < 2) return null

  let percentCandidate: TableBarColumn | null = null
  let metricCandidate: TableBarColumn | null = null

  for (let col = 0; col < headers.length; col += 1) {
    const header = headers[col] ?? ''
    if (SKIP_BAR_HEADER_RE.test(header.trim())) continue

    let allPercent = true
    let allMetric = true
    let sharedUnit: string | undefined
    let count = 0
    const values: (number | null)[] = []

    for (const row of cleanedRows) {
      const cell = (row[col] ?? '').trim()
      if (cell === '' || cell === '-' || cell === '—' || cell === 'N/A') {
        values.push(null)
        continue
      }
      const pctMatch = PERCENT_RE.exec(cell)
      if (pctMatch !== null) {
        const val = Number(pctMatch[1])
        if (Number.isFinite(val) && val >= 0) {
          values.push(val)
          count += 1
          allMetric = false
          continue
        }
      }
      allPercent = false

      const metricMatch = METRIC_NUM_RE.exec(cell)
      if (metricMatch !== null) {
        const val = Number(metricMatch[1])
        const unit = (metricMatch[2] ?? '').toLowerCase()
        if (Number.isFinite(val) && val >= 0) {
          if (sharedUnit === undefined) sharedUnit = unit
          else if (sharedUnit !== unit) {
            allMetric = false
            break
          }
          values.push(val)
          count += 1
          continue
        }
      }
      allMetric = false
      break
    }

    if (count < 2) continue
    const nums = values.filter((v): v is number => v !== null)
    const maxVal = Math.max(...nums)
    if (maxVal <= 0) continue

    if (allPercent && percentCandidate === null) {
      percentCandidate = {
        colIndex: col,
        max: Math.max(100, maxVal),
        isPercent: true,
        values,
      }
    } else if (allMetric) {
      const distinct = new Set(nums)
      if (distinct.size >= 2) {
        metricCandidate = {
          colIndex: col,
          max: maxVal,
          isPercent: false,
          values,
        }
      }
    }
  }

  return percentCandidate ?? metricCandidate
}

export function renderUnicodeBar(ratio: number, width: number): string {
  if (width <= 0) return ''
  const clamped = Math.max(0, Math.min(1, ratio))
  const totalEighths = Math.round(clamped * width * 8)
  const fullBlocks = Math.floor(totalEighths / 8)
  const remainder = totalEighths % 8
  let out = '█'.repeat(Math.min(width, fullBlocks))
  if (out.length < width && remainder > 0) {
    out += BAR_STEPS[remainder]!
  }
  if (out.length < width) {
    out += ' '.repeat(width - out.length)
  }
  return out
}

export function renderUnicodeSparkline(values: readonly number[]): string {
  if (values.length === 0) return ''
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min
  return values
    .map(v => {
      if (span <= 0) return SPARK_STEPS[3]!
      const idx = Math.max(0, Math.min(SPARK_STEPS.length - 1, Math.round(((v - min) / span) * (SPARK_STEPS.length - 1))))
      return SPARK_STEPS[idx]!
    })
    .join('')
}

function wrapCellText(text: string, width: number, maxLines = MAX_CELL_WRAP_LINES): string[] {
  if (width <= 0) return ['']
  if (text.length <= width) return [text]
  if (width <= 3) return [text.slice(0, width)]

  const words = text.split(' ')
  const lines: string[] = []
  let current = ''

  for (const word of words) {
    if (word === '') continue
    if (current === '') {
      if (word.length <= width) {
        current = word
      } else {
        let rest = word
        while (rest.length > width && lines.length < maxLines - 1) {
          lines.push(rest.slice(0, width))
          rest = rest.slice(width)
        }
        current = rest
      }
    } else if (current.length + 1 + word.length <= width) {
      current = `${current} ${word}`
    } else {
      lines.push(current)
      if (lines.length >= maxLines) {
        const last = lines[maxLines - 1]!
        lines[maxLines - 1] =
          last.length >= width ? `${last.slice(0, Math.max(1, width - 1))}…` : `${last}…`
        return lines
      }
      current = word
    }
  }

  if (current !== '') {
    if (lines.length < maxLines) {
      if (current.length > width) {
        lines.push(`${current.slice(0, Math.max(1, width - 1))}…`)
      } else {
        lines.push(current)
      }
    } else {
      const last = lines[maxLines - 1]!
      lines[maxLines - 1] =
        last.length >= width ? `${last.slice(0, Math.max(1, width - 1))}…` : `${last}…`
    }
  }

  return lines.length > 0 ? lines : ['']
}

function alignCellText(text: string, width: number, align: TableAlign): string {
  if (text.length >= width) return text.slice(0, width)
  const pad = width - text.length
  if (align === 'right') return `${' '.repeat(pad)}${text}`
  if (align === 'center') {
    const left = Math.floor(pad / 2)
    return `${' '.repeat(left)}${text}${' '.repeat(pad - left)}`
  }
  return `${text}${' '.repeat(pad)}`
}

function fitColumnWidths(desired: readonly number[], innerWidth: number, colGap: number): number[] {
  const colCount = desired.length
  if (colCount === 0) return []
  const widths = [...desired]
  const totalGap = Math.max(0, colCount - 1) * colGap
  const budget = Math.max(colCount * 3, innerWidth - totalGap)
  const minCol = Math.max(3, Math.min(8, Math.floor(budget / colCount)))

  let sum = widths.reduce((acc, w) => acc + w, 0)
  while (sum > budget) {
    let maxIdx = -1
    let maxW = minCol
    for (let i = 0; i < widths.length; i += 1) {
      if (widths[i]! > maxW) {
        maxW = widths[i]!
        maxIdx = i
      }
    }
    if (maxIdx === -1) break
    widths[maxIdx] = widths[maxIdx]! - 1
    sum -= 1
  }
  return widths
}

function pruneDisclosureMap(map: Record<string, boolean>): Record<string, boolean> {
  const keys = Object.keys(map)
  if (keys.length <= MAX_STATE_KEYS) return map
  const keep = keys.slice(-MAX_STATE_KEYS)
  const next: Record<string, boolean> = {}
  for (const k of keep) {
    if (map[k] === true) next[k] = true
  }
  return next
}

export function createCopyHandler(
  $: EngineInterface,
  stateKey: string,
  textToCopy: string,
): (press: UiPressArgument) => Promise<void> {
  return async (press: UiPressArgument) => {
    const safeText = sanitizeMultilineText(textToCopy)
    const result = await $.ui.copy({ text: safeText, surface: press.surface }).catch(() => ({
      isCopied: false as const,
      reason: 'no-clipboard' as const,
    }))
    if (result.isCopied !== true) return

    const existing = copyTimers.get(stateKey)
    if (existing !== undefined) {
      try {
        existing.cancel()
      } catch {
        // Ignore stale timer cancellation error.
      }
      copyTimers.delete(stateKey)
    }

    await update($, arcMessageUiAtom, cur => {
      const next: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(cur)) {
        if (!k.startsWith('msgcopy:') && v === true) next[k] = true
      }
      next[stateKey] = true
      return pruneDisclosureMap(next)
    }).catch(() => undefined)

    try {
      const timer = $.clock.after(COPY_FEEDBACK_MS, () => {
        copyTimers.delete(stateKey)
        void update($, arcMessageUiAtom, cur => {
          if (cur[stateKey] !== true) return cur
          const next = { ...cur }
          delete next[stateKey]
          return next
        }).catch(() => undefined)
      })
      copyTimers.set(stateKey, timer)
    } catch {
      // Ignore when clock timers are unavailable.
    }
  }
}

export function createFoldToggleHandler(
  $: EngineInterface,
  stateKey: string,
): () => Promise<void> {
  return async () => {
    await update($, arcMessageUiAtom, cur => {
      const next = { ...cur }
      if (next[stateKey] === true) delete next[stateKey]
      else next[stateKey] = true
      return pruneDisclosureMap(next)
    }).catch(() => undefined)
  }
}

function summarizeDiffCounts(lines: readonly string[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1
  }
  return { added, removed }
}

function splitSourceLines(source: string): string[] {
  const clean = sanitizeMultilineText(source)
  const trimmed = clean.endsWith('\n') ? clean.slice(0, -1) : clean
  if (trimmed === '') return []
  return trimmed.split('\n')
}

export type ArcCodeCardProps = {
  ui: ArcMessageKit
  palette: ArcPalette
  cardKey: string
  copyButtonKey: string
  foldButtonKey: string
  language: string
  source: string
  isDiff: boolean
  isCopied: boolean
  isExpanded: boolean
  onCopy: (press: UiPressArgument) => void | Promise<unknown>
  onToggleFold: () => void | Promise<unknown>
}

export function renderArcCodeCard(props: ArcCodeCardProps): RenderElement {
  const {
    ui,
    palette,
    cardKey,
    copyButtonKey,
    foldButtonKey,
    language,
    source,
    isDiff,
    isCopied,
    isExpanded,
    onCopy,
    onToggleFold,
  } = props
  const { Box, Text, Button, Code } = ui

  const cleanLang = sanitizeInlineText(language)
  const langLabel = cleanLang !== '' ? cleanLang : isDiff ? 'diff' : 'code'
  const lines = splitSourceLines(source)
  const totalLines = lines.length
  const canFold = totalLines > ARC_CODE_FOLD_LINES
  const hiddenLines = canFold ? totalLines - ARC_CODE_FOLD_LINES : 0
  const visibleLines = canFold && !isExpanded ? lines.slice(0, ARC_CODE_FOLD_LINES) : lines
  const visibleSource = visibleLines.join('\n')
  const diffStats = isDiff ? summarizeDiffCounts(lines) : { added: 0, removed: 0 }
  const useDiffFormat = isDiff && HUNK_HEADER_RE.test(visibleSource)

  return (
    <Box
      key={cardKey}
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.border}
      backgroundColor={palette.surface1}
      paddingX={1}
    >
      <Box
        key={`${cardKey}-head`}
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        columnGap={1}
      >
        <Box flexDirection="row" alignItems="center" columnGap={1} flexShrink={1}>
          <Text color={palette.textMuted}>{langLabel}</Text>
          {isDiff && diffStats.added > 0 && (
            <Text color={palette.diffAddText} tabular>
              {`+${diffStats.added}`}
            </Text>
          )}
          {isDiff && diffStats.removed > 0 && (
            <Text color={palette.diffDelText} tabular>
              {`-${diffStats.removed}`}
            </Text>
          )}
        </Box>
        <Box flexDirection="row" alignItems="center" columnGap={2} flexShrink={0}>
          {canFold && (
            <Button
              key={foldButtonKey}
              plain
              dimColor
              label={isExpanded ? '▴ Less' : `▾ ${hiddenLines} more`}
              onPress={onToggleFold}
            />
          )}
          <Button
            key={copyButtonKey}
            plain
            dimColor={!isCopied}
            label={isCopied ? '✓ Copied' : 'Copy'}
            onPress={onCopy}
          />
        </Box>
      </Box>

      {Code !== undefined ? (
        <Code
          source={visibleSource}
          format={useDiffFormat ? 'diff' : undefined}
          language={!useDiffFormat && cleanLang !== '' ? cleanLang : undefined}
          wrap="wrap"
        />
      ) : (
        <Box key={`${cardKey}-fallback`} flexDirection="column">
          {visibleLines.map((line, idx) => {
            const lineColor = isDiff
              ? line.startsWith('+') && !line.startsWith('+++')
                ? palette.diffAddText
                : line.startsWith('-') && !line.startsWith('---')
                  ? palette.diffDelText
                  : line.startsWith('@@')
                    ? palette.accent
                    : palette.textSecondary
              : palette.textSecondary
            return (
              <Text key={`${cardKey}-line-${idx}`} color={lineColor} mono wrap="wrap">
                {line === '' ? ' ' : line}
              </Text>
            )
          })}
        </Box>
      )}
    </Box>
  )
}

function renderArcTableCard(params: {
  ui: ArcMessageKit
  palette: ArcPalette
  paletteMode: ArcPaletteMode
  cardKey: string
  copyButtonKey: string
  headers: readonly string[]
  alignments: readonly TableAlign[]
  rows: readonly (readonly string[])[]
  innerWidth: number
  isCopied: boolean
  onCopy: (press: UiPressArgument) => void | Promise<unknown>
}): RenderElement {
  const {
    ui,
    palette,
    paletteMode,
    cardKey,
    copyButtonKey,
    headers,
    alignments,
    rows,
    innerWidth,
    isCopied,
    onCopy,
  } = params
  const { Box, Text, Button } = ui

  const colCount = headers.length
  const colGap = 2
  const cleanHeaders = headers.map(h => stripInlineMarkdownCell(h).text)
  const parsedRows = rows.map(row =>
    row.map(cell => {
      const stripped = stripInlineMarkdownCell(cell)
      const classified = classifyCellTone(stripped.text)
      return { ...stripped, ...classified }
    }),
  )
  const cleanTextRows = parsedRows.map(r => r.map(c => c.text))

  // Detect at most one numeric/percentage column for calm inline micro-bars
  const microBar = innerWidth >= 46 ? detectTableMicroBarColumn(cleanHeaders, cleanTextRows) : null
  const barColExtra = MICRO_BAR_CELLS + 1

  // Compute effective alignments (auto right-align predominantly numeric columns when alignment is left)
  const effectiveAligns: TableAlign[] = cleanHeaders.map((_, col) => {
    const explicit = alignments[col] ?? 'left'
    if (explicit !== 'left') return explicit
    let numericCount = 0
    let nonEmpty = 0
    for (const row of parsedRows) {
      const cell = row[col]
      if (cell !== undefined && cell.text !== '') {
        nonEmpty += 1
        if (cell.isNumeric) numericCount += 1
      }
    }
    return nonEmpty > 0 && numericCount === nonEmpty ? 'right' : 'left'
  })

  // Measure desired widths per column
  const desiredWidths = cleanHeaders.map((header, col) => {
    let maxLen = Math.max(1, header.length)
    for (const row of parsedRows) {
      const cellLen = (row[col]?.text ?? '').length
      if (cellLen > maxLen) maxLen = cellLen
    }
    return maxLen
  })

  const usableWidth = microBar !== null ? Math.max(24, innerWidth - barColExtra) : innerWidth
  const colWidths = fitColumnWidths(desiredWidths, usableWidth, colGap)
  const totalRenderedWidth = Math.min(
    innerWidth,
    colWidths.reduce((sum, w) => sum + w, 0) +
      Math.max(0, colCount - 1) * colGap +
      (microBar !== null ? barColExtra : 0),
  )
  const ruleWidth = Math.max(12, totalRenderedWidth)
  const headerColor = paletteMode === 'dark' ? '#fafafa' : palette.textPrimary

  // Compact semantic status summary for header meta (inspired by prismantis statusMatrix)
  let passCount = 0
  let failCount = 0
  let warnCount = 0
  for (const row of parsedRows) {
    for (const cell of row) {
      if (cell.tone === 'success') passCount += 1
      else if (cell.tone === 'danger') failCount += 1
      else if (cell.tone === 'warning') warnCount += 1
    }
  }
  const hasStatusSummary = passCount + failCount + warnCount > 0

  const headerLinesByCol = cleanHeaders.map((h, col) =>
    wrapCellText(h, colWidths[col] ?? 4, 2),
  )
  const headerLineCount = Math.max(1, ...headerLinesByCol.map(lines => lines.length))

  return (
    <Box
      key={cardKey}
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.border}
      backgroundColor={palette.surface1}
      paddingX={1}
    >
      <Box
        key={`${cardKey}-toolbar`}
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        columnGap={1}
      >
        <Box flexDirection="row" alignItems="center" columnGap={1} flexShrink={1}>
          <Text color={palette.textFaint} tabular>
            {rows.length === 1 ? '1 row' : `${rows.length} rows`}
          </Text>
          {hasStatusSummary && passCount > 0 && (
            <Text color={palette.success} tabular>
              {`✓ ${passCount}`}
            </Text>
          )}
          {hasStatusSummary && failCount > 0 && (
            <Text color={palette.danger} tabular>
              {`✗ ${failCount}`}
            </Text>
          )}
          {hasStatusSummary && warnCount > 0 && (
            <Text color={palette.warning} tabular>
              {`⚠ ${warnCount}`}
            </Text>
          )}
        </Box>
        <Button
          key={copyButtonKey}
          plain
          dimColor={!isCopied}
          label={isCopied ? '✓ Copied' : 'Copy'}
          onPress={onCopy}
        />
      </Box>

      {Array.from({ length: headerLineCount }).map((_, subIdx) => (
        <Box key={`${cardKey}-h-${subIdx}`} flexDirection="row" columnGap={colGap}>
          {cleanHeaders.map((_h, col) => {
            const width = colWidths[col] ?? 4
            const lineText = headerLinesByCol[col]?.[subIdx] ?? ''
            const padExtra = microBar !== null && microBar.colIndex === col ? barColExtra : 0
            return (
              <Text
                key={`${cardKey}-h-${subIdx}-${col}`}
                color={headerColor}
                weight="bold"
                mono
              >
                {alignCellText(lineText, width + padExtra, effectiveAligns[col] ?? 'left')}
              </Text>
            )
          })}
        </Box>
      ))}

      <Text color={palette.border} wrap="truncate-end">
        {'─'.repeat(ruleWidth)}
      </Text>

      {parsedRows.map((row, rowIdx) => {
        const wrappedByCol = row.map((cell, col) =>
          wrapCellText(cell.text, colWidths[col] ?? 4, MAX_CELL_WRAP_LINES),
        )
        const rowLineCount = Math.max(1, ...wrappedByCol.map(lines => lines.length))
        return (
          <Box key={`${cardKey}-r-${rowIdx}`} flexDirection="column">
            {Array.from({ length: rowLineCount }).map((_, subIdx) => (
              <Box key={`${cardKey}-r-${rowIdx}-${subIdx}`} flexDirection="row" columnGap={colGap}>
                {row.map((cell, col) => {
                  const width = colWidths[col] ?? 4
                  const lineText = wrappedByCol[col]?.[subIdx] ?? ''
                  const aligned = alignCellText(lineText, width, effectiveAligns[col] ?? 'left')
                  const color = cellColorForTone(cell.tone, palette)
                  const showBar =
                    subIdx === 0 &&
                    microBar !== null &&
                    microBar.colIndex === col &&
                    microBar.values[rowIdx] !== null &&
                    microBar.values[rowIdx] !== undefined

                  if (microBar !== null && microBar.colIndex === col) {
                    const barStr = showBar
                      ? ` ${renderUnicodeBar((microBar.values[rowIdx] ?? 0) / microBar.max, MICRO_BAR_CELLS)}`
                      : ' '.repeat(barColExtra)
                    return (
                      <Box key={`${cardKey}-c-${rowIdx}-${subIdx}-${col}`} flexDirection="row">
                        <Text
                          color={color}
                          weight={cell.isBold || cell.tone === 'success' || cell.tone === 'danger' ? 'semibold' : undefined}
                          mono
                          tabular={cell.isNumeric}
                        >
                          {aligned}
                        </Text>
                        <Text color={palette.accent} mono>
                          {barStr}
                        </Text>
                      </Box>
                    )
                  }

                  return (
                    <Text
                      key={`${cardKey}-c-${rowIdx}-${subIdx}-${col}`}
                      color={color}
                      weight={cell.isBold || cell.tone === 'success' || cell.tone === 'danger' ? 'semibold' : undefined}
                      mono
                      tabular={cell.isNumeric}
                    >
                      {aligned}
                    </Text>
                  )
                })}
              </Box>
            ))}
          </Box>
        )
      })}
    </Box>
  )
}

function buildDesktopChartSvg(
  chartKind: ChartKind,
  items: readonly ChartDatum[],
  palette: ArcPalette,
): { source: string; width: number; height: number; alt: string } {
  if (chartKind === 'sparkline') {
    const width = 360
    const height = 74
    const padX = 12
    const padY = 12
    const plotW = width - padX * 2
    const plotH = height - padY * 2
    const values = items.map(it => it.value)
    const min = Math.min(...values)
    const max = Math.max(...values)
    const span = max - min || 1
    const coords = values.map((v, idx) => {
      const x = padX + (values.length <= 1 ? plotW / 2 : (idx / (values.length - 1)) * plotW)
      const y = padY + plotH - ((v - min) / span) * plotH
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) }
    })
    const pointsAttr = coords.map(pt => `${pt.x},${pt.y}`).join(' ')
    const areaAttr = `${padX},${padY + plotH} ${pointsAttr} ${padX + plotW},${padY + plotH}`
    const last = coords[coords.length - 1]!
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">` +
      `<line x1="${padX}" y1="${padY + plotH}" x2="${padX + plotW}" y2="${padY + plotH}" stroke="${palette.border}" stroke-width="1"/>` +
      `<polygon points="${areaAttr}" fill="${palette.accent}" fill-opacity="0.16"/>` +
      `<polyline points="${pointsAttr}" fill="none" stroke="${palette.accent}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` +
      `<circle cx="${last.x}" cy="${last.y}" r="3" fill="${palette.accent}"/>` +
      `</svg>`
    const alt = `Sparkline (${values.length} points, min ${min}, max ${max}, last ${values[values.length - 1]})`
    return { source: svg, width, height, alt }
  }

  const rowHeight = 24
  const padX = 10
  const padY = 8
  const labelW = 112
  const valueW = 68
  const barW = 190
  const width = padX * 2 + labelW + barW + valueW + 16
  const height = padY * 2 + items.length * rowHeight
  const maxVal = Math.max(1, ...items.map(it => Math.max(0, it.value)))

  const rowsMarkup = items
    .map((item, idx) => {
      const y = padY + idx * rowHeight
      const ratio = Math.max(0, Math.min(1, item.value / maxVal))
      const fillW = Math.max(item.value > 0 ? 3 : 0, Math.round(ratio * barW))
      const shortLabel = item.label.length > 14 ? `${item.label.slice(0, 13)}…` : item.label
      const barX = padX + labelW + 8
      const valX = barX + barW + 8
      return (
        `<text x="${padX}" y="${y + 15}" fill="${palette.textSecondary}" font-family="monospace, sans-serif" font-size="11">${escapeXml(shortLabel)}</text>` +
        `<rect x="${barX}" y="${y + 5}" width="${barW}" height="12" rx="2" fill="${palette.surface2}"/>` +
        `<rect x="${barX}" y="${y + 5}" width="${fillW}" height="12" rx="2" fill="${palette.accent}"/>` +
        `<text x="${valX}" y="${y + 15}" fill="${palette.textPrimary}" font-family="monospace, sans-serif" font-size="11">${escapeXml(item.displayValue)}</text>`
      )
    })
    .join('')

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${rowsMarkup}</svg>`
  const alt = sanitizeInlineText(`Bar chart: ${items.map(it => `${it.label} ${it.displayValue}`).join(', ')}`)
  return { source: svg, width, height, alt }
}

function renderArcChartCard(params: {
  ui: ArcMessageKit
  surface: RenderSurface
  palette: ArcPalette
  cardKey: string
  copyButtonKey: string
  chartKind: ChartKind
  title?: string
  items: readonly ChartDatum[]
  innerWidth: number
  isCopied: boolean
  onCopy: (press: UiPressArgument) => void | Promise<unknown>
}): RenderElement {
  const {
    ui,
    surface,
    palette,
    cardKey,
    copyButtonKey,
    chartKind,
    title,
    items,
    innerWidth,
    isCopied,
    onCopy,
  } = params
  const { Box, Text, Button, Svg } = ui

  const headingText =
    title !== undefined && title !== ''
      ? `${chartKind === 'sparkline' ? 'sparkline' : 'chart'} · ${sanitizeInlineText(title)}`
      : chartKind === 'sparkline'
        ? 'sparkline'
        : 'chart'
  const useDesktopSvg = surface === 'desktop' && Svg !== undefined
  const svgChart = useDesktopSvg ? buildDesktopChartSvg(chartKind, items, palette) : null

  if (chartKind === 'sparkline') {
    const values = items.map(it => it.value)
    const min = Math.min(...values)
    const max = Math.max(...values)
    const avg = Number((values.reduce((acc, v) => acc + v, 0) / values.length).toFixed(1))
    const last = values[values.length - 1] ?? 0
    const sparkText = renderUnicodeSparkline(values)

    return (
      <Box
        key={cardKey}
        flexDirection="column"
        borderStyle="round"
        borderColor={palette.border}
        backgroundColor={palette.surface1}
        paddingX={1}
      >
        <Box
          key={`${cardKey}-head`}
          flexDirection="row"
          justifyContent="space-between"
          alignItems="center"
          columnGap={1}
        >
          <Text color={palette.textMuted} wrap="truncate-end">
            {headingText}
          </Text>
          <Button
            key={copyButtonKey}
            plain
            dimColor={!isCopied}
            label={isCopied ? '✓ Copied' : 'Copy'}
            onPress={onCopy}
          />
        </Box>
        {svgChart !== null ? (
          <Svg
            source={svgChart.source}
            alt={svgChart.alt}
            width={svgChart.width}
            height={svgChart.height}
          />
        ) : (
          <Text color={palette.accent} mono>
            {sparkText}
          </Text>
        )}
        <Text color={palette.textMuted} tabular>
          {`min ${min} · avg ${avg} · max ${max} · last ${last}`}
        </Text>
      </Box>
    )
  }

  const maxLabelLen = Math.min(20, Math.max(4, ...items.map(it => it.label.length)))
  const maxValLen = Math.min(12, Math.max(2, ...items.map(it => it.displayValue.length)))
  const barWidth = Math.max(8, Math.min(36, innerWidth - maxLabelLen - maxValLen - 4))
  const maxVal = Math.max(1, ...items.map(it => Math.max(0, it.value)))

  return (
    <Box
      key={cardKey}
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.border}
      backgroundColor={palette.surface1}
      paddingX={1}
    >
      <Box
        key={`${cardKey}-head`}
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        columnGap={1}
      >
        <Text color={palette.textMuted} wrap="truncate-end">
          {headingText}
        </Text>
        <Button
          key={copyButtonKey}
          plain
          dimColor={!isCopied}
          label={isCopied ? '✓ Copied' : 'Copy'}
          onPress={onCopy}
        />
      </Box>
      {svgChart !== null ? (
        <Svg
          source={svgChart.source}
          alt={svgChart.alt}
          width={svgChart.width}
          height={svgChart.height}
        />
      ) : (
        <Box key={`${cardKey}-bars`} flexDirection="column">
          {items.map((item, idx) => {
            const label =
              item.label.length > maxLabelLen
                ? `${item.label.slice(0, Math.max(1, maxLabelLen - 1))}…`
                : item.label.padEnd(maxLabelLen, ' ')
            const bar = renderUnicodeBar(item.value / maxVal, barWidth)
            const val = item.displayValue.padStart(maxValLen, ' ')
            return (
              <Box key={`${cardKey}-row-${idx}`} flexDirection="row" columnGap={1}>
                <Text color={palette.textSecondary} mono>
                  {label}
                </Text>
                <Text color={palette.accent} mono>
                  {bar}
                </Text>
                <Text color={palette.textPrimary} mono tabular>
                  {val}
                </Text>
              </Box>
            )
          })}
        </Box>
      )}
    </Box>
  )
}

function alertStyleForKind(kind: AlertKind, palette: ArcPalette): { color: string; icon: string } {
  switch (kind) {
    case 'TIP':
      return { color: palette.success, icon: '✦' }
    case 'WARNING':
      return { color: palette.warning, icon: '⚠' }
    case 'CAUTION':
      return { color: palette.danger, icon: '✗' }
    case 'IMPORTANT':
      return { color: palette.accent, icon: '◆' }
    case 'NOTE':
      return { color: palette.accent, icon: 'ℹ' }
  }
}

function renderArcAlertCallout(params: {
  ui: ArcMessageKit
  palette: ArcPalette
  cardKey: string
  alertKind: AlertKind
  title: string
  body: string
}): RenderElement {
  const { ui, palette, cardKey, alertKind, title, body } = params
  const { Box, Text, Markdown } = ui
  const { color, icon } = alertStyleForKind(alertKind, palette)
  const safeTitle = sanitizeInlineText(title) || defaultAlertTitle(alertKind)
  const safeBody = sanitizeMultilineText(body)
  const bodyLineCount = safeBody === '' ? 0 : safeBody.split('\n').length
  const barCount = Math.max(1, Math.min(8, bodyLineCount + 1))

  return (
    <Box
      key={cardKey}
      flexDirection="row"
      columnGap={1}
      backgroundColor={palette.surface1}
      paddingX={1}
    >
      <Box key={`${cardKey}-rail`} flexDirection="column" flexShrink={0}>
        {Array.from({ length: barCount }).map((_, idx) => (
          <Text key={`${cardKey}-bar-${idx}`} color={color} weight="bold">
            ┃
          </Text>
        ))}
      </Box>
      <Box key={`${cardKey}-body`} flexDirection="column" flexGrow={1} flexShrink={1}>
        <Text color={color} weight="semibold">
          {`${icon} ${safeTitle}`}
        </Text>
        {safeBody !== '' &&
          (Markdown !== undefined ? (
            <Markdown text={safeBody} />
          ) : (
            <Text color={palette.textSecondary}>{safeBody}</Text>
          ))}
      </Box>
    </Box>
  )
}

export function registerArcMessages(on: On, options: PluginOptions): void {
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const check = await shouldRenderArcMessages($, options)
    if (!check.active) return next(e)

    // Streaming & summary passthrough for zero flicker
    const maybeStreaming = (e.props as { isStreaming?: boolean }).isStreaming === true
    if (maybeStreaming || e.props.isSummary === true) return next(e)

    const rawText = e.props.text
    if (rawText.trim() === '') return next(e)

    const blocks = splitAssistantMarkdown(rawText)
    if (blocks.length === 0) return next(e)

    const hasRichBlock = blocks.some(b => b.kind !== 'prose')
    const isMultiLine = rawText.trim().includes('\n')
    if (!hasRichBlock && !isMultiLine) return next(e)

    const ui = $.ui.resolve(e) as unknown as ArcMessageKit
    const { Box, Text, Button, Markdown } = ui
    const palette = arcColors(check.palette)
    const uiState = await read($, arcMessageUiAtom).catch(() => ({} as Record<string, boolean>))
    const siteKey = safeStateSegment(e.requestId)
    const columns = e.viewport?.columns ?? 88
    const innerWidth = Math.max(32, Math.min(120, columns - (e.surface === 'terminal' ? 6 : 4)))

    const renderedBlocks: RenderElement[] = blocks.map((block, idx) => {
      if (block.kind === 'prose') {
        const safeText = sanitizeMultilineText(block.text)
        if (Markdown !== undefined) {
          return <Markdown key={`arc-msg-prose-${idx}`} text={safeText} />
        }
        return (
          <Text key={`arc-msg-prose-${idx}`} color={palette.textPrimary}>
            {safeText}
          </Text>
        )
      }

      if (block.kind === 'table') {
        const copyStateKey = `msgcopy:${siteKey}:tbl:${idx}`
        return renderArcTableCard({
          ui,
          palette,
          paletteMode: check.palette,
          cardKey: `arc-msg-table-${idx}`,
          copyButtonKey: `arc-msg-table-${idx}-copy`,
          headers: block.headers,
          alignments: block.alignments,
          rows: block.rows,
          innerWidth,
          isCopied: uiState[copyStateKey] === true,
          onCopy: createCopyHandler($, copyStateKey, block.raw),
        })
      }

      if (block.kind === 'code') {
        const copyStateKey = `msgcopy:${siteKey}:code:${idx}`
        const foldStateKey = `msgfold:${siteKey}:code:${idx}`
        return renderArcCodeCard({
          ui,
          palette,
          cardKey: `arc-msg-code-${idx}`,
          copyButtonKey: `arc-msg-code-${idx}-copy`,
          foldButtonKey: `arc-msg-code-${idx}-fold`,
          language: block.language,
          source: block.source,
          isDiff: block.isDiff,
          isCopied: uiState[copyStateKey] === true,
          isExpanded: uiState[foldStateKey] === true,
          onCopy: createCopyHandler($, copyStateKey, block.source),
          onToggleFold: createFoldToggleHandler($, foldStateKey),
        })
      }

      if (block.kind === 'chart') {
        const copyStateKey = `msgcopy:${siteKey}:chart:${idx}`
        return renderArcChartCard({
          ui,
          surface: e.surface,
          palette,
          cardKey: `arc-msg-chart-${idx}`,
          copyButtonKey: `arc-msg-chart-${idx}-copy`,
          chartKind: block.chartKind,
          title: block.title,
          items: block.items,
          innerWidth,
          isCopied: uiState[copyStateKey] === true,
          onCopy: createCopyHandler($, copyStateKey, block.source),
        })
      }

      return renderArcAlertCallout({
        ui,
        palette,
        cardKey: `arc-msg-alert-${idx}`,
        alertKind: block.alertKind,
        title: block.title,
        body: block.body,
      })
    })

    const msgCopyStateKey = `msgcopy:${siteKey}:full`
    const msgCopied = uiState[msgCopyStateKey] === true
    const contentColumn = (
      <Box key="arc-msg-body" flexDirection="column" rowGap={1} flexGrow={1} flexShrink={1}>
        {renderedBlocks}
        <Box key="arc-msg-footer" flexDirection="row" justifyContent="flex-end">
          <Button
            key="arc-msg-copy"
            plain
            dimColor={!msgCopied}
            label={msgCopied ? '✓ Copied' : 'Copy'}
            onPress={createCopyHandler($, msgCopyStateKey, rawText)}
          />
        </Box>
      </Box>
    )

    if (e.surface === 'terminal') {
      return (
        <Box key="arc-assistant-msg" flexDirection="row">
          <Box width={2} flexShrink={0}>
            <Text color={palette.textMuted}>{e.props.isFirstOfReply ? '●' : ' '}</Text>
          </Box>
          {contentColumn}
        </Box>
      )
    }

    return (
      <Box key="arc-assistant-msg" flexDirection="column">
        {contentColumn}
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
