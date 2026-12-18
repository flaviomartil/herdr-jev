import { expect, test } from 'claude-code/testing'
import { finishedMeta } from '../hooks/pane-finished'
import { clampLines, clipCells, clipUnits, graphemeWidth, splitGraphemes, textWidth } from '../hooks/pane-text'

const FAMILY = '\u{1F469}\u200D\u{1F469}\u200D\u{1F467}'
const FACE = '\u{1F600}'

function wellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

const hasSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'

test('splitGraphemes keeps emoji whole and falls back to code points without Intl.Segmenter', () => {
  expect(splitGraphemes('')).toEqual([])
  expect(splitGraphemes(`a${FACE}b`, null)).toEqual(['a', FACE, 'b'])
  expect(splitGraphemes(`a${FACE}b`).every(wellFormed)).toBe(true)
  if (hasSegmenter) {
    expect(splitGraphemes(`a${FAMILY}b`)).toEqual(['a', FAMILY, 'b'])
    expect(splitGraphemes('e\u0301x')).toEqual(['e\u0301', 'x'])
  }
  const fake = { segment: (text: string) => [{ segment: text.slice(0, 1) }, { segment: text.slice(1) }] }
  expect(splitGraphemes('ab', fake)).toEqual(['a', 'b'])
})

test('graphemeWidth and textWidth count terminal columns for wide characters', () => {
  expect(graphemeWidth('a')).toBe(1)
  expect(graphemeWidth('日')).toBe(2)
  expect(graphemeWidth('가')).toBe(2)
  expect(graphemeWidth(FACE)).toBe(2)
  expect(graphemeWidth(FAMILY)).toBe(2)
  expect(graphemeWidth('❤\ufe0f')).toBe(2)
  expect(graphemeWidth('e\u0301')).toBe(1)
  expect(graphemeWidth('\u0007')).toBe(0)
  expect(textWidth('')).toBe(0)
  expect(textWidth('abc')).toBe(3)
  expect(textWidth('日本語')).toBe(6)
  expect(textWidth(`ab${FACE}`)).toBe(4)
})

test('clipCells cuts at whole characters and never exceeds the column budget', () => {
  expect(clipCells('short', 10)).toBe('short')
  expect(clipCells('anything', 0)).toBe('')
  const cjk = clipCells('日本語テキスト', 8)
  expect(cjk).toBe('日本語…')
  expect(textWidth(cjk)).toBeLessThanOrEqual(8)
  const emoji = clipCells(`ab${FACE}${FACE}${FACE}`, 5)
  expect(emoji).toBe(`ab${FACE}…`)
  expect(wellFormed(emoji)).toBe(true)
  expect(textWidth(emoji)).toBeLessThanOrEqual(5)
  for (let width = 1; width <= 9; width += 1) {
    const clipped = clipCells(`x${FACE}日${FACE}本${FACE}`, width)
    expect(wellFormed(clipped), `width ${width}`).toBe(true)
    expect(textWidth(clipped), `width ${width}`).toBeLessThanOrEqual(width)
  }
})

test('clipUnits never leaves half of a surrogate pair at the cut', () => {
  expect(clipUnits('short', 10)).toBe('short')
  expect(clipUnits('abc', 0)).toBe('')
  expect(clipUnits(`a${FACE}${FACE}`, 3)).toBe('a…')
  for (let max = 1; max <= 8; max += 1) {
    const clipped = clipUnits(`a${FACE}b${FACE}c${FACE}`, max)
    expect(wellFormed(clipped), `max ${max}`).toBe(true)
    expect(clipped.length, `max ${max}`).toBeLessThanOrEqual(max)
  }
})

test('clampLines wraps CJK text by columns and keeps every line inside the width', () => {
  const text = '日本語のテキストが長い'
  const lines = clampLines(text, 6, 2)
  expect(lines).toHaveLength(2)
  expect(lines[0]).toBe('日本語')
  expect(lines[1]?.endsWith('…')).toBe(true)
  for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(6)
  expect(clampLines(text, 12, 2)).toEqual(['日本語のテキ', 'ストが長い'])
  const mixed = clampLines('Plan · 日本語のタイトル is long', 10, 3)
  for (const line of mixed) expect(textWidth(line)).toBeLessThanOrEqual(10)
})

test('clampLines keeps emoji whole at the edge and clips the last line by columns', () => {
  const faces = clampLines(FACE.repeat(5), 5, 2)
  expect(faces).toEqual([`${FACE}${FACE}`, `${FACE}${FACE}…`])
  for (const line of faces) {
    expect(wellFormed(line)).toBe(true)
    expect(textWidth(line)).toBeLessThanOrEqual(5)
  }
  expect(clampLines(`ab ${FAMILY} cd`, 3, 3).filter(line => line.includes('\u200D'))).toEqual(hasSegmenter ? [FAMILY] : [])
  for (const width of [3, 4, 5, 7]) {
    for (const line of clampLines(`Ship ${FACE} the 日本 plan ${FAMILY} bars into the pane`, width, 3)) {
      expect(wellFormed(line), `width ${width}: ${line}`).toBe(true)
      expect(textWidth(line), `width ${width}: ${line}`).toBeLessThanOrEqual(width)
    }
  }
})

test('finishedMeta clips the footer by columns and keeps wide characters whole', () => {
  expect(finishedMeta(['sonnet', '40m', ''], 30)).toBe('sonnet · 40m')
  const clipped = finishedMeta(['日本語モデル', '40m', '↓337k'], 9)
  expect(textWidth(clipped)).toBeLessThanOrEqual(9)
  expect(clipped.endsWith('…')).toBe(true)
  expect(wellFormed(finishedMeta([`${FACE}${FACE}${FACE}`, '1m'], 5))).toBe(true)
})
