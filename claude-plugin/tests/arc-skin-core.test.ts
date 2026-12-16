import { expect, test } from 'claude-code/testing'
import type { ClientSurface, RenderElement } from 'claude-code'
import {
  ARC_DESKTOP_COLORS,
  ARC_DESKTOP_STYLE,
  ARC_PALETTES,
  applyArcTheme,
  arcColors,
  arcPaneBg,
  buildArcThemeArgs,
  clearArcTheme,
  formatClockTimer,
  formatStepDuration,
  normalizeArcPalette,
  normalizeArcSkinMode,
  toolStepIcon,
} from '../hooks/arc-theme'
import ArcShimmerClient, {
  ARC_SHIMMER_TICK_MS,
  computeShimmerRuns,
  fadeColorForStep,
  formatShimmerTimer,
  renderArcShimmerFallback,
} from '../hooks/arc-shimmer-client'
import type { ArcShimmerProps, ArcShimmerState } from '../hooks/arc-shimmer-client'
import {
  ArcDiffCard,
  baseFileName,
  buildDiffFromStructuredPatch,
  parseUnifiedDiffFiles,
} from '../hooks/arc-diff-card'
import type { ArcDiffFile } from '../hooks/arc-diff-card'
import { PANE_PROPS } from './support'

const HEX6 = /^#[0-9a-f]{6}$/i

function collectTexts(node: unknown): Array<{ text: string; color?: string }> {
  const out: Array<{ text: string; color?: string }> = []
  const walk = (item: unknown, inheritedColor?: string): void => {
    if (typeof item === 'string') {
      if (item !== '') out.push({ text: item, color: inheritedColor })
      return
    }
    if (Array.isArray(item)) {
      for (const child of item) walk(child, inheritedColor)
      return
    }
    if (typeof item !== 'object' || item === null) return
    const rec = item as { props?: { color?: string }; children?: unknown[] }
    const color = typeof rec.props?.color === 'string' ? rec.props.color : inheritedColor
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) walk(child, color)
    }
  }
  walk(node)
  return out
}

function makeMockSurface<S>(opts: { reducedMotion?: boolean } = {}) {
  let state: S | undefined
  let intervalMs: number | null = null
  let intervalFn: (() => void) | null = null
  let stopCalls = 0
  let setStateCalls = 0

  const makeEl = (type: string) => (props: Record<string, unknown> = {}) => {
    const { children, ...rest } = props
    const list = children === undefined ? [] : Array.isArray(children) ? children : [children]
    return { type, props: rest, children: list } as unknown as RenderElement
  }

  const surface = {
    elements: {
      Box: makeEl('Box'),
      Text: makeEl('Text'),
      Button: makeEl('Button'),
      Input: makeEl('Input'),
      Select: makeEl('Select'),
      Link: makeEl('Link'),
      Code: makeEl('Code'),
      Markdown: makeEl('Markdown'),
    },
    get state() {
      return state
    },
    setState(next: S) {
      state = next
      setStateCalls += 1
    },
    columns: 60,
    rows: 1,
    beneath: [],
    isWindowFocused: true,
    isMotionReduced: opts.reducedMotion === true,
    every(ms: number, fn: () => void) {
      intervalMs = ms
      intervalFn = fn
      return () => {
        stopCalls += 1
        intervalFn = null
      }
    },
    onPointer: () => () => {},
    onKey: () => () => {},
    post: () => {},
  } as unknown as ClientSurface<S>

  return {
    surface,
    tick(times = 1) {
      for (let i = 0; i < times; i += 1) {
        intervalFn?.()
      }
    },
    get intervalMs() {
      return intervalMs
    },
    get isTicking() {
      return intervalFn !== null
    },
    get stopCalls() {
      return stopCalls
    },
    get setStateCalls() {
      return setStateCalls
    },
  }
}

test('arc-theme: palettes, pane backgrounds, normalizers and ThemeColors schema', () => {
  for (const mode of ['dark', 'light'] as const) {
    const pal = ARC_PALETTES[mode]
    expect(arcColors(mode)).toEqual(pal)
    for (const value of Object.values(pal)) {
      expect(value).toMatch(HEX6)
    }
  }

  expect(arcPaneBg('dark')).toBe('#111113')
  expect(arcPaneBg('light')).toBe('#fafafa')

  expect(normalizeArcSkinMode('off')).toBe('off')
  expect(normalizeArcSkinMode('pane')).toBe('pane')
  expect(normalizeArcSkinMode('full')).toBe('full')
  expect(normalizeArcSkinMode('invalid', 'pane')).toBe('pane')
  expect(normalizeArcPalette('dark')).toBe('dark')
  expect(normalizeArcPalette('light')).toBe('light')
  expect(normalizeArcPalette('nope', 'light')).toBe('light')

  expect(ARC_DESKTOP_COLORS.v).toBe(1)
  expect(ARC_DESKTOP_COLORS.id).toBe('arc')
  expect(ARC_DESKTOP_COLORS.label).toBe('Arc')
  expect(ARC_DESKTOP_COLORS.inputs.dark?.['bg-user-message']).toBe('#18181b')
  expect(ARC_DESKTOP_COLORS.inputs.light?.['bg-user-message']).toBe('#ffffff')
  expect(ARC_DESKTOP_STYLE.ToolUse?.radius).toBe(10)

  const darkArgs = buildArcThemeArgs('dark')
  expect(darkArgs.overrideColorScheme).toBe('dark')
  expect(darkArgs.colors).toBe(ARC_DESKTOP_COLORS)
  expect(darkArgs.style).toBe(ARC_DESKTOP_STYLE)

  const lightArgs = buildArcThemeArgs('light')
  expect(lightArgs.overrideColorScheme).toBe('light')
})

test('arc-theme: applyArcTheme and clearArcTheme handle dark/light, style fallback and missing $.theme', async () => {
  const calls: unknown[] = []
  let cleared = 0
  const mockEngine = {
    theme: {
      set: async (args: unknown) => {
        calls.push(args)
        return { isDrawn: true }
      },
      clear: async () => {
        cleared += 1
        return { isDrawn: true }
      },
    },
  }

  // Off mode must NOT touch $.theme so another theme mod stays intact.
  await applyArcTheme(mockEngine, { mode: 'off', palette: 'dark' })
  expect(calls.length).toBe(0)
  expect(cleared).toBe(0)

  await applyArcTheme(mockEngine, { mode: 'full', palette: 'dark' })
  expect(calls.length).toBe(1)
  expect((calls[0] as { overrideColorScheme?: string }).overrideColorScheme).toBe('dark')
  expect((calls[0] as { style?: unknown }).style).toEqual(ARC_DESKTOP_STYLE)

  await applyArcTheme(mockEngine, { mode: 'pane', palette: 'light' })
  expect(calls.length).toBe(2)
  expect((calls[1] as { overrideColorScheme?: string }).overrideColorScheme).toBe('light')

  await clearArcTheme(mockEngine)
  expect(cleared).toBe(1)

  // Older build rejects `style` -> retries with colors + overrideColorScheme alone.
  const retryCalls: unknown[] = []
  const olderEngine = {
    theme: {
      set: async (args: Record<string, unknown>) => {
        retryCalls.push(args)
        if ('style' in args) throw new Error('unknown attribute: style')
        return { isDrawn: true }
      },
    },
  }
  await applyArcTheme(olderEngine, { mode: 'full', palette: 'dark' })
  expect(retryCalls.length).toBe(2)
  expect('style' in (retryCalls[1] as Record<string, unknown>)).toBe(false)
  expect((retryCalls[1] as Record<string, unknown>).colors).toBe(ARC_DESKTOP_COLORS)

  // Fail-open when $.theme is absent or throws a generic/no-handler error (must NOT waste a 2nd RPC).
  await expect(applyArcTheme({}, { mode: 'full', palette: 'dark' })).resolves.toBeUndefined()
  await expect(applyArcTheme(null, { mode: 'full', palette: 'dark' })).resolves.toBeUndefined()
  await expect(clearArcTheme({})).resolves.toBeUndefined()
  let brokenSetCalls = 0
  const broken = {
    theme: {
      set: async () => {
        brokenSetCalls += 1
        throw new Error('terminal has no theme')
      },
      clear: async () => {
        throw new Error('clear failed')
      },
    },
  }
  await expect(applyArcTheme(broken, { mode: 'full', palette: 'dark' })).resolves.toBeUndefined()
  expect(brokenSetCalls).toBe(1)
  await expect(clearArcTheme(broken)).resolves.toBeUndefined()
})

test('arc-theme: formatStepDuration, formatClockTimer and toolStepIcon', () => {
  expect(formatStepDuration(-50)).toBe('0.0s')
  expect(formatStepDuration(Number.NaN)).toBe('0.0s')
  expect(formatStepDuration(0)).toBe('0.0s')
  expect(formatStepDuration(900)).toBe('0.9s')
  expect(formatStepDuration(1200)).toBe('1.2s')
  expect(formatStepDuration(9940)).toBe('9.9s')
  expect(formatStepDuration(12_400)).toBe('12s')
  expect(formatStepDuration(59_900)).toBe('1m00s')
  expect(formatStepDuration(65_000)).toBe('1m05s')
  expect(formatStepDuration(3_660_000)).toBe('1h01m')

  expect(formatClockTimer(-10)).toBe('0:00')
  expect(formatClockTimer(0)).toBe('0:00')
  expect(formatClockTimer(3200)).toBe('0:03')
  expect(formatClockTimer(6900)).toBe('0:06')
  expect(formatClockTimer(74_000)).toBe('1:14')
  expect(formatClockTimer(3_665_000)).toBe('1:01:05')

  expect(toolStepIcon('Thinking')).toBe('✦')
  expect(toolStepIcon('EnterPlanMode')).toBe('✦')
  expect(toolStepIcon('mcp__herdr-jev__harness_plan')).toBe('✦')
  expect(toolStepIcon('Read')).toBe('▤')
  expect(toolStepIcon('Grep')).toBe('⌕')
  expect(toolStepIcon('Glob')).toBe('⌕')
  expect(toolStepIcon('WebSearch')).toBe('⌕')
  expect(toolStepIcon('Edit')).toBe('✎')
  expect(toolStepIcon('Write')).toBe('✎')
  expect(toolStepIcon('Bash')).toBe('⌘')
  expect(toolStepIcon('WebFetch')).toBe('⊕')
  expect(toolStepIcon('Agent')).toBe('◈')
  expect(toolStepIcon('CustomTool')).toBe('◈')
})

test('arc-shimmer-client: shimmer wave runs, light/dark stops, reduced motion and fade ramp', () => {
  const darkRunsA = computeShimmerRuns('Searching...', 3, 'dark', false)
  const darkRunsB = computeShimmerRuns('Searching...', 6, 'dark', false)
  expect(darkRunsA.map(r => r.text).join('')).toBe('Searching...')
  expect(darkRunsA.some(r => r.color === '#fafafa')).toBe(true)
  expect(darkRunsA.some(r => r.color === '#a1a1aa')).toBe(true)
  expect(darkRunsA.some(r => r.color === '#71717a')).toBe(true)
  expect(darkRunsA).not.toEqual(darkRunsB)

  const lightRuns = computeShimmerRuns('Thinking...', 4, 'light', false)
  expect(lightRuns.some(r => r.color === '#09090b')).toBe(true)
  expect(lightRuns.some(r => r.color === '#52525b')).toBe(true)

  const reduced = computeShimmerRuns('Searching...', 5, 'dark', true)
  expect(reduced).toEqual([{ text: 'Searching...', color: '#a1a1aa' }])

  expect(fadeColorForStep(0, 'dark')).toBe('#fafafa')
  expect(fadeColorForStep(1, 'dark')).toBe('#d4d4d8')
  expect(fadeColorForStep(2, 'dark')).toBe('#a1a1aa')
  expect(fadeColorForStep(3, 'dark')).toBe('#71717a')
  expect(fadeColorForStep(99, 'dark')).toBe('#71717a')
  expect(fadeColorForStep(0, 'light')).toBe('#09090b')
  expect(fadeColorForStep(3, 'light')).toBe('#a1a1aa')
  expect(formatShimmerTimer(3500)).toBe('0:03')
})

test('arc-shimmer-client: ClientModule sweeps frames, ticks clock, respects reduced motion and stops after done fade', () => {
  const host = makeMockSurface<ArcShimmerState>({ reducedMotion: false })
  const baseProps: ArcShimmerProps = {
    text: 'Searching...',
    prefix: '⌕ ',
    startedAt: 10_000,
    now: 13_000,
    phase: 'working',
    palette: 'dark',
  }

  const first = ArcShimmerClient(baseProps, host.surface)
  expect(host.intervalMs).toBe(ARC_SHIMMER_TICK_MS)
  expect(host.isTicking).toBe(true)
  const firstSpans = collectTexts(first)
  expect(firstSpans.map(s => s.text).join('')).toContain('⌕ Searching... 0:03')

  // Advance 13 ticks (1040ms) -> frame advances & timer increments from 0:03 to 0:04.
  host.tick(13)
  const afterTick = ArcShimmerClient(baseProps, host.surface)
  const afterSpans = collectTexts(afterTick)
  expect(afterSpans.map(s => s.text).join('')).toContain('0:04')
  expect(afterSpans.some(s => s.color === '#fafafa')).toBe(true)

  // Transition working -> done: enters stepped fade ramp and stops timer when complete.
  const doneProps: ArcShimmerProps = { ...baseProps, phase: 'done', startedAt: undefined, now: undefined }
  const fade0 = collectTexts(ArcShimmerClient(doneProps, host.surface))
  expect(fade0.find(s => s.text === 'Searching...')?.color).toBe('#fafafa')
  expect(host.isTicking).toBe(true)

  host.tick(1)
  const fade1 = collectTexts(ArcShimmerClient(doneProps, host.surface))
  expect(fade1.find(s => s.text === 'Searching...')?.color).toBe('#d4d4d8')

  host.tick(2)
  const fadeEnd = collectTexts(ArcShimmerClient(doneProps, host.surface))
  expect(fadeEnd.find(s => s.text === 'Searching...')?.color).toBe('#71717a')
  expect(host.isTicking).toBe(false)
  expect(host.stopCalls).toBe(1)

  // Reduced motion without timer: never starts an interval at all.
  const quietHost = makeMockSurface<ArcShimmerState>({ reducedMotion: true })
  const quietTree = ArcShimmerClient({ text: 'Thinking...', phase: 'thinking', palette: 'dark', maxChars: 8 }, quietHost.surface)
  expect(quietHost.isTicking).toBe(false)
  const quietSpans = collectTexts(quietTree)
  expect(quietSpans.map(s => s.text).join('')).toBe('Thinkin…')
  expect(quietSpans[0]?.color).toBe('#a1a1aa')

  // Reduced motion WITH live clock: redraws only on whole-second cadence (every 12 ticks), keeping static color.
  const quietClockHost = makeMockSurface<ArcShimmerState>({ reducedMotion: true })
  const quietClockProps: ArcShimmerProps = {
    text: 'Working',
    startedAt: 1000,
    now: 4000,
    phase: 'working',
    palette: 'light',
  }
  ArcShimmerClient(quietClockProps, quietClockHost.surface)
  expect(quietClockHost.isTicking).toBe(true)
  const callsAfterMount = quietClockHost.setStateCalls
  quietClockHost.tick(11)
  expect(quietClockHost.setStateCalls).toBe(callsAfterMount)
  quietClockHost.tick(1)
  expect(quietClockHost.setStateCalls).toBe(callsAfterMount + 1)

  // Waiting -> working -> done phase re-arming works cleanly.
  const waitHost = makeMockSurface<ArcShimmerState>({ reducedMotion: false })
  const waitTree = collectTexts(
    ArcShimmerClient({ text: 'Waiting for you', phase: 'waiting', palette: 'light', startedAt: 0, now: 6000 }, waitHost.surface),
  )
  expect(waitTree.some(s => s.color === '#d97706')).toBe(true)
  expect(waitTree.map(s => s.text).join('')).toContain('0:06')
})

test('arc-shimmer-client: renderArcShimmerFallback renders cleanly for non-Client surfaces', () => {
  const host = makeMockSurface()
  const tree = renderArcShimmerFallback(host.surface.elements, {
    text: 'Waiting for approval',
    prefix: '✋ ',
    suffix: ' · review',
    startedAt: 1000,
    now: 7200,
    phase: 'waiting',
    palette: 'dark',
  })
  const spans = collectTexts(tree)
  expect(spans.map(s => s.text).join('')).toBe('✋ Waiting for approval · review 0:06')
  expect(spans.some(s => s.color === '#fbbf24')).toBe(true)
})

test('arc-diff-card: parseUnifiedDiffFiles and buildDiffFromStructuredPatch handle multi-file and edge cases', () => {
  expect(parseUnifiedDiffFiles('')).toEqual([])
  expect(parseUnifiedDiffFiles('   \n  ')).toEqual([])

  const multi = [
    'diff --git a/src/api/rate-limit.ts b/src/api/rate-limit.ts',
    '--- a/src/api/rate-limit.ts',
    '+++ b/src/api/rate-limit.ts',
    '@@ -1,2 +1,4 @@',
    ' export const limit = 100',
    '+export const burst = 20',
    '+export const windowMs = 60_000',
    ' export default limit',
    'diff --git a/src/api/routes.ts b/src/api/routes.ts',
    '--- a/src/api/routes.ts',
    '+++ b/src/api/routes.ts',
    '@@ -10,3 +10,4 @@',
    '-app.get("/old", oldHandler)',
    '+app.get("/v2", newHandler)',
    '+app.use(rateLimit)',
    ' app.listen(3000)',
  ].join('\r\n')

  const parsed = parseUnifiedDiffFiles(multi)
  expect(parsed.length).toBe(2)
  expect(parsed[0]).toMatchObject({ path: 'src/api/rate-limit.ts', added: 2, removed: 0 })
  expect(parsed[1]).toMatchObject({ path: 'src/api/routes.ts', added: 2, removed: 1 })
  expect(baseFileName(parsed[0]!.path)).toBe('rate-limit.ts')

  // Structured patch array (Claude Code Edit tool output shape)
  const fromPatch = buildDiffFromStructuredPatch('src/api/routes.ts', [
    {
      oldStart: 10,
      newStart: 10,
      lines: ['-app.get("/old", oldHandler)', '+app.get("/v2", newHandler)', '+app.use(rateLimit)', ' app.listen(3000)'],
    },
  ])
  expect(fromPatch).not.toBeNull()
  expect(fromPatch?.path).toBe('src/api/routes.ts')
  expect(fromPatch?.added).toBe(2)
  expect(fromPatch?.removed).toBe(1)
  expect(fromPatch?.diff).toContain('@@ -10,2 +10,3 @@')
  expect(fromPatch?.diff).toContain('+++ b/src/api/routes.ts')

  // New file creation record (Write tool output shape)
  const fromCreate = buildDiffFromStructuredPatch('src/new.ts', {
    type: 'create',
    content: 'export const ok = true\nexport const n = 1',
  })
  expect(fromCreate).toMatchObject({ path: 'src/new.ts', added: 2, removed: 0 })
  expect(fromCreate?.diff).toContain('@@ -0,0 +1,2 @@')

  expect(buildDiffFromStructuredPatch('', [])).toBeNull()
  expect(buildDiffFromStructuredPatch('src/a.ts', [])).toBeNull()
})

test('arc-diff-card: resolves Git paths without text hunks, including ambiguous spaces and quoted bytes', () => {
  const files = parseUnifiedDiffFiles([
    'diff --git a/a/x b/y b/a/x b/y',
    'index 988b224..747d7fc 100644',
    'Binary files a/a/x b/y and b/a/x b/y differ',
    'diff --git "a/x b/y" "b/x b/y"',
    'old mode 100644',
    'new mode 100755',
    'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
    'index 91149e0..9bc613d 100644',
    'Binary files "a/caf\\303\\251.txt" and "b/caf\\303\\251.txt" differ',
    'diff --git a/old b/dir b/new b/name',
    'similarity index 100%',
    'rename from old b/dir',
    'rename to new b/name',
    'diff --git c/b/empty i/b/empty',
    'new file mode 100644',
  ].join('\n'))
  expect(files.map(file => file.path)).toEqual(['a/x b/y', 'x b/y', 'café.txt', 'new b/name', 'b/empty'])
})

test('arc-diff-card: keeps quoted file headers separate from hunk content in Git and plain unified patches', () => {
  const git = 'diff --git "a/b/caf\\303\\251  1 \\"a\\"\\\\.txt" "b/b/caf\\303\\251  1 \\"a\\"\\\\.txt"'
  const patch = [
    '--- "a/b/caf\\303\\251  1 \\"a\\"\\\\.txt"\t',
    '+++ "b/b/caf\\303\\251  1 \\"a\\"\\\\.txt"\t',
    '@@ -1,2 +1,2 @@',
    '--- a/fake',
    '---foo',
    '+++ b/fake',
    '+++foo',
  ].join('\n')
  const expected = { path: 'b/café  1 "a"\\.txt', added: 2, removed: 2 }
  expect(parseUnifiedDiffFiles([git, patch].join('\n'))[0]).toMatchObject(expected)
  const plain = [
    '--- a/real name.txt\t2026-12-15 10:30:00',
    '+++ b/real name.txt\t2026-12-15 10:31:00',
    '@@ -1 +1 @@',
    '--- a/fake',
    '+++ b/fake',
    patch,
  ].join('\n')
  const files = parseUnifiedDiffFiles(plain)
  expect(files.length).toBe(2)
  expect(files[0]).toMatchObject({ path: 'real name.txt', added: 1, removed: 1 })
  expect(files[1]).toMatchObject(expected)
})

test('arc-diff-card: counts original hunk lines and keeps the next file after multiline redaction', () => {
  const marker = (side: 'BEGIN' | 'END') => `+-----${side} PRIVATE KEY-----`
  const first = [
    '--- /dev/null',
    '+++ b/key.pem',
    '@@ -0,0 +1,3 @@',
    marker('BEGIN'),
    '+dummyKeyMaterial',
    marker('END'),
  ].join('\n')
  const second = '--- a/readme\n+++ b/readme\n@@ -1 +1 @@\n-old\n+new'
  expect(parseUnifiedDiffFiles([first, second].join('\n'))).toEqual([
    { path: 'key.pem', added: 3, removed: 0, diff: '--- /dev/null\n+++ b/key.pem\n@@ -0,0 +1,3 @@\n+[REDACTED]' },
    { path: 'readme', added: 1, removed: 1, diff: second },
  ])
})

test('arc-diff-card: keeps a plain unified patch before the first Git section', () => {
  const plain = '--- a/first\n+++ b/first\n@@ -1 +0,0 @@\n-old'
  const git = 'diff --git a/second b/second\n--- a/second\n+++ b/second\n@@ -0,0 +1 @@\n+new'
  expect(parseUnifiedDiffFiles([plain, git].join('\n'))).toEqual([
    { path: 'first', added: 0, removed: 1, diff: plain },
    { path: 'second', added: 1, removed: 0, diff: git },
  ])
})

test('arc-diff-card: preserves Git creation and deletion paths, zero ranges and trailing spaces', () => {
  const files = parseUnifiedDiffFiles([
    'diff --git a/e/a  b/hello  b/e/a  b/hello ',
    'index e69de29..b9bca01 100644',
    '--- a/e/a  b/hello \t',
    '+++ b/e/a  b/hello \t',
    '@@ -0,0 +1 @@',
    '+plain',
    'diff --git c/b/gone i/b/gone',
    'deleted file mode 100644',
    '--- c/b/gone',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '--- content',
    'diff --git b/new b/new',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new',
    '@@ -0,0 +1 @@',
    '+   ',
    '',
  ].join('\n'))
  expect(files[0]).toMatchObject({ path: 'e/a  b/hello ', added: 1, removed: 0 })
  expect(files[1]).toMatchObject({ path: 'b/gone', added: 0, removed: 1 })
  expect(files[2]).toMatchObject({ path: 'b/new', added: 1, removed: 0 })
  expect(files[2]!.diff.endsWith('+   ')).toBe(true)
  expect(buildDiffFromStructuredPatch('empty', { type: 'create', content: '' })).toEqual({
    path: 'empty', added: 0, removed: 0, diff: '--- /dev/null\n+++ b/empty',
  })
  const created = buildDiffFromStructuredPatch('b/new', { type: 'create', content: '   \n' })
  expect(created).toMatchObject({ path: 'b/new', added: 1, removed: 0 })
  expect(created?.diff).toBe('--- /dev/null\n+++ b/b/new\n@@ -0,0 +1,1 @@\n+   ')
})

test('arc-diff-card: retains real a/ and b/ directories and colors header-like changes in fallback', () => {
  const { Box, Text, Button } = makeMockSurface().surface.elements
  const file = buildDiffFromStructuredPatch('a/dir/note.txt', [{ lines: ['--- a/fake', '+++ b/fake'] }])!
  expect(file.path).toBe('a/dir/note.txt')
  const files = parseUnifiedDiffFiles(file.diff)
  const spans = collectTexts(ArcDiffCard({ ui: { Box, Text, Button }, files }))
  expect(spans.some(s => s.text === 'a/dir/note.txt')).toBe(true)
  expect(spans.some(s => s.text === '--- a/fake' && s.color === '#f87171')).toBe(true)
  expect(spans.some(s => s.text === '+++ b/fake' && s.color === '#34d399')).toBe(true)
  expect(spans.some(s => s.text === '+++ b/a/dir/note.txt' && s.color === '#34d399')).toBe(false)
})

test('arc-diff-card: mounts and switches file tabs + triggers Approve/Reject on terminal and desktop', async ($, on) => {
  const files: ArcDiffFile[] = [
    {
      path: 'src/api/rate-limit.ts',
      added: 2,
      removed: 0,
      diff: [
        '--- a/src/api/rate-limit.ts',
        '+++ b/src/api/rate-limit.ts',
        '@@ -1,1 +1,3 @@',
        ' export const limit = 100',
        '+export const burst = 20',
        '+export const windowMs = 60_000',
      ].join('\n'),
    },
    {
      path: 'src/api/routes.ts',
      added: 2,
      removed: 1,
      diff: [
        '--- a/src/api/routes.ts',
        '+++ b/src/api/routes.ts',
        '@@ -10,2 +10,3 @@',
        '-app.get("/old", oldHandler)',
        '+app.get("/v2", newHandler)',
        '+app.use(rateLimit)',
      ].join('\n'),
    },
  ]

  let activeIndex = 0
  let approved = 0
  let rejected = 0

  on('ui.render', { component: 'Pane', requestId: 'arc-diff-test' }, async (engine, e) => {
    const ui = engine.ui.resolve(e)
    return ArcDiffCard({
      ui,
      files,
      activeIndex,
      width: 68,
      keyPrefix: 'rev',
      onSelectFile: idx => {
        activeIndex = idx
      },
      onApprove: () => {
        approved += 1
      },
      onReject: () => {
        rejected += 1
      },
    })!
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    activeIndex = 0
    approved = 0
    rejected = 0

    const mountCard = () =>
      $.ui.mount({
        plugin: 'test',
        surface,
        component: 'Pane',
        requestId: 'arc-diff-test',
        props: {
          ...PANE_PROPS,
          title: 'Diff',
          isFocused: true,
          bodyColumns: 68,
        },
      })

    const ui = await mountCard()

    expect(await ui.find({ type: 'Text', text: /Review changes to 2 files/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Nothing is written until you approve/ })).toBeDefined()
    expect(await ui.find({ type: 'Code', text: /burst = 20/ })).toBeDefined()

    // Switch to the second file tab (routes.ts +2 -1) and re-mount with updated activeIndex
    await ui.press({ key: 'rev-tab-1' })
    expect(activeIndex).toBe(1)
    await ui.unmount()
    const afterTab = await mountCard()
    expect(await afterTab.find({ type: 'Code', text: /app\.use\(rateLimit\)/ })).toBeDefined()

    await afterTab.press({ key: 'rev-reject' })
    await afterTab.press({ key: 'rev-approve' })
    await afterTab.unmount()
    expect(rejected).toBe(1)
    expect(approved).toBe(1)
  }
})

test('arc-diff-card: renders colored fallback lines when Code element is unavailable or diff has no hunks', () => {
  const host = makeMockSurface()
  const tree = ArcDiffCard({
    ui: {
      Box: host.surface.elements.Box,
      Text: host.surface.elements.Text,
      Button: host.surface.elements.Button,
    },
    files: [{ path: 'README.md', added: 1, removed: 1, diff: '-old line\n+new line\n plain line' }],
    footerNote: 'Preview only',
    onDismiss: () => {},
  })

  expect(tree).not.toBeNull()
  const spans = collectTexts(tree)
  expect(spans.some(s => s.text === '-old line' && s.color === '#f87171')).toBe(true)
  expect(spans.some(s => s.text === '+new line' && s.color === '#34d399')).toBe(true)
  expect(spans.some(s => s.text === 'Preview only')).toBe(true)

  // Empty files list returns null.
  expect(
    ArcDiffCard({
      ui: host.surface.elements,
      files: [],
    }),
  ).toBeNull()
})

test('arc-diff-card: strips full ANSI CSI/OSC sequences and redacts secrets in diffs, paths, titles and notes', () => {
  const esc = String.fromCharCode(0x1b)
  const bel = String.fromCharCode(0x07)
  const fakeTok = ['ghp', '_', 'a'.repeat(16)].join('')
  const fakeAuth = ['Bearer', ' ', 'tok_', '9'.repeat(12)].join('')
  const fakeUrl = ['https://', 'user', ':', 'pass1234', '@example.com/hook'].join('')

  // ANSI CSI green/reset wrapping + lines must not break +/- parsing or leave "[32m" fragments.
  const ansiDiff = [
    `${esc}[1mdiff --git a/src/auth.ts b/src/auth.ts${esc}[0m`,
    `--- a/src/auth.ts`,
    `+++ b/src/auth.ts`,
    `@@ -1,2 +1,3 @@`,
    `${esc}[31m-const old = "x"${esc}[0m`,
    `${esc}[32m+const token = "${fakeTok}"${esc}[0m`,
    `${esc}[32m+const url = "${esc}]8;;https://docs.example.com${bel}${fakeUrl}${esc}]8;;${bel}"${esc}[0m`,
  ].join('\n')

  const parsed = parseUnifiedDiffFiles(ansiDiff)
  expect(parsed.length).toBe(1)
  expect(parsed[0]!.path).toBe('src/auth.ts')
  expect(parsed[0]!.added).toBe(2)
  expect(parsed[0]!.removed).toBe(1)
  expect(parsed[0]!.diff).not.toContain('[32m')
  expect(parsed[0]!.diff).not.toContain('[31m')
  expect(parsed[0]!.diff).not.toContain('[0m')
  expect(parsed[0]!.diff).not.toContain(']8;;')
  expect(parsed[0]!.diff).not.toContain(fakeTok)
  expect(parsed[0]!.diff).not.toContain('pass1234')
  expect(parsed[0]!.diff).toContain('[REDACTED]')
  expect(parsed[0]!.diff).toContain('https://***:***@example.com/hook')

  // Structured patch also strips ANSI CSI and redacts secrets.
  const structured = buildDiffFromStructuredPatch(`src/${esc}[33mconfig.ts${esc}[0m`, [
    {
      oldStart: 1,
      newStart: 1,
      lines: [`${esc}[32m+Authorization: ${fakeAuth}${esc}[0m`],
    },
  ])
  expect(structured).not.toBeNull()
  expect(structured!.path).toBe('src/config.ts')
  expect(structured!.added).toBe(1)
  expect(structured!.diff).not.toContain('[32m')
  expect(structured!.diff).not.toContain(fakeAuth)
  expect(structured!.diff).toContain('Authorization: [REDACTED]')

  // ArcDiffCard sanitizes title, subtitle, path, footerNote and raw fallback diff lines.
  const host = makeMockSurface()
  const card = ArcDiffCard({
    ui: {
      Box: host.surface.elements.Box,
      Text: host.surface.elements.Text,
      Button: host.surface.elements.Button,
    },
    files: [
      {
        path: `src/cfg.ts`,
        added: 1,
        removed: 0,
        diff: `${esc}[32m+api_key=${fakeTok}${esc}[0m`,
      },
    ],
    title: `${esc}[1mReview ${fakeAuth}${esc}[0m`,
    subtitle: `Target ${fakeUrl}`,
    footerNote: `Note ${esc}[31m${fakeTok}${esc}[0m`,
  })

  const renderedText = collectTexts(card).map(s => s.text).join('\n')
  expect(renderedText).not.toContain(fakeTok)
  expect(renderedText).not.toContain(fakeAuth)
  expect(renderedText).not.toContain('pass1234')
  expect(renderedText).not.toContain('[32m')
  expect(renderedText).not.toContain('[31m')
  expect(renderedText).not.toContain('[1m')
  expect(renderedText).toContain('[REDACTED]')
  expect(renderedText).toContain('https://***:***@example.com/hook')
})

test('arc-shimmer-client: fallback mounts cleanly in Pane on terminal and desktop', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'arc-shimmer-fallback-test' }, async (engine, e) => {
    const ui = engine.ui.resolve(e)
    return renderArcShimmerFallback(ui, {
      text: 'Searching...',
      prefix: '⌕ ',
      startedAt: 1000,
      now: 4000,
      phase: 'working',
      palette: 'dark',
    })
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'test',
      surface,
      component: 'Pane',
      requestId: 'arc-shimmer-fallback-test',
      props: {
        ...PANE_PROPS,
        title: 'Shimmer',
        isFocused: false,
        bodyColumns: 50,
      },
    })

    expect(await ui.find({ type: 'Text', text: /Searching\.\.\./ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /0:03/ })).toBeDefined()
  }
})
