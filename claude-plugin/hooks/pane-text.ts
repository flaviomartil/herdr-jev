type GraphemeSplitter = { segment(text: string): Iterable<{ segment: string }> }

const defaultSegmenter: GraphemeSplitter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

export function splitGraphemes(text: string, splitter: GraphemeSplitter | null = defaultSegmenter): string[] {
  if (text === '') return []
  if (splitter === null) return Array.from(text)
  return Array.from(splitter.segment(text), part => part.segment)
}

type Span = readonly [number, number]

const ZERO_WIDTH: readonly Span[] = [
  [0x0300, 0x036f],
  [0x0483, 0x0489],
  [0x0591, 0x05bd],
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0e31, 0x0e31],
  [0x0e34, 0x0e3a],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x200b, 0x200f],
  [0x2060, 0x2064],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
  [0xe0100, 0xe01ef],
]

const WIDE: readonly Span[] = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f200, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f7e0, 0x1f7eb],
  [0x1f900, 0x1faff],
  [0x20000, 0x3fffd],
]

const ZWJ = 0x200d
const VARIATION_EMOJI = 0xfe0f

const within = (spans: readonly Span[], code: number): boolean => spans.some(([from, to]) => code >= from && code <= to)

function codeWidth(code: number): number {
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0
  if (code < 0x300) return 1
  if (within(ZERO_WIDTH, code)) return 0
  return within(WIDE, code) ? 2 : 1
}

export function graphemeWidth(grapheme: string): number {
  const codes = Array.from(grapheme, char => char.codePointAt(0) ?? 0)
  if (codes.some(code => code === ZWJ || code === VARIATION_EMOJI)) return 2
  return codes.reduce((sum, code) => sum + codeWidth(code), 0)
}

export function textWidth(text: string): number {
  return splitGraphemes(text).reduce((sum, grapheme) => sum + graphemeWidth(grapheme), 0)
}

export function clipUnits(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  let kept = ''
  for (const grapheme of splitGraphemes(text)) {
    if (kept.length + grapheme.length > max - 1) break
    kept += grapheme
  }
  return max === 1 ? kept : `${kept}…`
}

export function clipCells(text: string, width: number): string {
  if (width <= 0) return ''
  if (textWidth(text) <= width) return text
  let kept = ''
  let used = 0
  for (const grapheme of splitGraphemes(text)) {
    const cells = graphemeWidth(grapheme)
    if (used + cells > width - 1) break
    kept += grapheme
    used += cells
  }
  return `${kept}…`
}

function fitEllipsis(line: string, room: number): string {
  const graphemes = splitGraphemes(line)
  let used = graphemes.reduce((sum, grapheme) => sum + graphemeWidth(grapheme), 0)
  while (graphemes.length > 0 && used + 1 > room) {
    used -= graphemeWidth(graphemes.pop() ?? '')
  }
  return `${graphemes.join('')}…`
}

export function clampLines(text: string, width: number, maxLines: number): string[] {
  const room = Math.max(1, width)
  const limit = Math.max(1, maxLines)
  const words = text.split(/\s+/).filter(word => word !== '')
  const lines: string[] = []
  let current = ''
  let used = 0
  let overflow = false

  const flush = (): boolean => {
    if (current === '') return true
    if (lines.length >= limit) {
      overflow = true
      return false
    }
    lines.push(current)
    current = ''
    used = 0
    return true
  }

  for (const word of words) {
    if (overflow) break
    const wordCells = textWidth(word)
    if (current !== '' && used + 1 + wordCells <= room) {
      current += ` ${word}`
      used += 1 + wordCells
      continue
    }
    if (current !== '' && !flush()) break
    if (wordCells <= room) {
      current = word
      used = wordCells
      continue
    }
    for (const grapheme of splitGraphemes(word)) {
      const cells = graphemeWidth(grapheme)
      if (used + cells > room && current !== '' && !flush()) break
      current += grapheme
      used += cells
    }
  }
  if (!overflow && current !== '') flush()
  if (overflow && lines.length > 0) lines[lines.length - 1] = fitEllipsis(lines[lines.length - 1] ?? '', room)
  return lines
}

export function compactElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, '0')}m`
}
