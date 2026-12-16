import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { resetArcTranscript } from '../hooks/arc-transcript'
import { CWD, PANE_PROPS, wire } from './support'

function runJev($: Engine, args: string) {
  return $.command.run({
    command: 'jev',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  } as never)
}

function wireThemeAndPlace(on: Parameters<typeof wire>[0]) {
  const themeSets: unknown[] = []
  let themeClears = 0
  const placedIds: string[] = []
  const openedArgs: Array<{ id: string; backgroundColor?: unknown }> = []

  on('theme.set', (_$, e) => {
    themeSets.push(e)
    return { value: { isDrawn: true, requestId: `theme-${themeSets.length}` } } as never
  })
  on('theme.clear', () => {
    themeClears += 1
    return { value: { isDrawn: false, hadTheme: themeSets.length > 0 } } as never
  })
  on('ui.place', (_$, e) => {
    placedIds.push(e.id)
    return { value: { isPlaced: true, requestId: `placed:${e.id}` } } as never
  })
  on('ui.open', { id: 'jev' }, (_$, e) => {
    openedArgs.push({ id: e.id, backgroundColor: e.backgroundColor })
    return { value: { isPlaced: true as const } }
  })
  on('ui.panes', () => ({ value: [] }))

  return {
    themeSets,
    get themeClears() {
      return themeClears
    },
    placedIds,
    openedArgs,
  }
}

test('arc-transcript: Spinner renders shimmer + live TurnStepThinkingChunk snippet and clears on turn.complete / turn.abort', async ($, on) => {
  resetArcTranscript()
  wireThemeAndPlace(on)
  on('turn.step', async function* (_$, e) {
    const usage = {
      model: 'sonnet',
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }
    yield { kind: 'thinking', index: 0, text: 'Checking rate-limit middleware bounds' } as never
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  const seen = wire(on)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  // Consume main turn.step to capture live thinking chunk
  const stream = $.turn.step({ turnId: 'turn-think-1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })
  for (;;) {
    const next = await stream.next()
    if (next.done) break
  }
  expect(seen.state.get('herdr-jev.arcThinking')).toMatchObject({
    text: 'Checking rate-limit middleware bounds',
  })

  // Advance clock by 3s so live timer reads 0:03
  await seen.clock.advance(3000)

  // Terminal uses Client shimmer island
  const termUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'thinking' },
  })
  expect(await termUi.find({ type: 'Box', key: 'arc-spinner' })).toBeDefined()
  expect(await termUi.find({ type: 'Client', key: 'arc-spinner-client-main' })).toBeDefined()
  await termUi.unmount()

  // Desktop renders vector Svg icon + Client shimmer island
  const deskUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'desktop',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'thinking' },
  })
  expect(await deskUi.find({ type: 'Svg' })).toBeDefined()
  expect(await deskUi.find({ type: 'Client', key: 'arc-spinner-client-main' })).toBeDefined()
  await deskUi.unmount()

  // VS Code falls back to static shimmer text with live thinking snippet and 0:03 timer
  const vscodeUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'vscode',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'thinking' },
  })
  expect(await vscodeUi.find({ type: 'Text', text: /Checking rate-limit middleware bounds/ })).toBeDefined()
  expect(await vscodeUi.find({ type: 'Text', text: /0:03/ })).toBeDefined()
  await vscodeUi.unmount()

  // turn.complete clears live thinking snippet so Spinner returns to active action word
  await $.turn.complete({
    turnId: 'turn-think-1',
    reason: 'answer',
    answer: 'Done.',
    durationMs: 3000,
    isAborted: false,
  })
  expect(seen.state.get('herdr-jev.arcThinking')).toBeNull()

  const afterComplete = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'vscode',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'thinking' },
  })
  expect(await afterComplete.find({ type: 'Text', text: /Sauteing…/ })).toBeDefined()
  expect(await afterComplete.find({ type: 'Text', text: /Checking rate-limit/ })).toBeUndefined()
  await afterComplete.unmount()

  // Aborted turn.complete also clears live thinking snippet
  const stream2 = $.turn.step({ turnId: 'turn-think-2', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })
  for (;;) {
    const next = await stream2.next()
    if (next.done) break
  }
  expect(seen.state.get('herdr-jev.arcThinking')).not.toBeNull()
  await $.turn.complete({
    turnId: 'turn-think-2',
    reason: 'aborted',
    answer: '',
    durationMs: 200,
    isAborted: true,
  })
  expect(seen.state.get('herdr-jev.arcThinking')).toBeNull()
})

test('arc-transcript: ToolUse / ToolGroup / ToolResult timeline rows show 0.9s ✓ ⌄ timing, click-to-expand disclosure, and Desktop Svg icon', async ($, on) => {
  resetArcTranscript()
  let advanceMs: (ms: number) => Promise<void> = async () => {}
  wireThemeAndPlace(on)
  on('tool.call', { tool: 'Read' }, async () => {
    await advanceMs(900)
    return { result: { filePath: '/work/demo/src/api/routes.ts', numLines: 42, content: 'export const routes = []' } }
  })
  const seen = wire(on)
  advanceMs = ms => seen.clock.advance(ms)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.tool.call({
    tool: 'Read',
    tool_use_id: 'tu-read-1',
    file_path: '/work/demo/src/api/routes.ts',
  } as never)

  // Terminal ToolUse row with 0.9s ✓ ⌄ and click-to-expand input/output
  const ui = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'tu-read-1',
    props: {
      tool_use_id: 'tu-read-1',
      tool: 'Read',
      input: { file_path: '/work/demo/src/api/routes.ts' },
      output: { filePath: '/work/demo/src/api/routes.ts', numLines: 42, content: 'export const routes = []' },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
    },
  })
  expect(await ui.find({ type: 'Text', text: '▤' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Read/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /src\/api\/routes\.ts/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '0.9s' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '✓' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'arc-disc-tu-read-1' }))?.props.label).toBe('⌄')
  expect(await ui.find({ type: 'Box', key: 'arc-step-tu-read-1-drawer' })).toBeUndefined()

  await ui.press({ key: 'arc-disc-tu-read-1' })
  expect((await ui.find({ type: 'Button', key: 'arc-disc-tu-read-1' }))?.props.label).toBe('⌃')
  expect(await ui.find({ type: 'Box', key: 'arc-step-tu-read-1-drawer' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /export const routes = \[\]/ })).toBeDefined()
  await ui.unmount()

  // Desktop ToolUse renders vector Svg step icon
  const deskUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'desktop',
    component: 'ToolUse',
    requestId: 'tu-read-1',
    props: {
      tool_use_id: 'tu-read-1',
      tool: 'Read',
      input: { file_path: '/work/demo/src/api/routes.ts' },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
    },
  })
  expect(await deskUi.find({ type: 'Svg' })).toBeDefined()
  expect(await deskUi.find({ type: 'Text', text: '0.9s' })).toBeDefined()
  await deskUi.unmount()

  // Errored ToolUse renders semantic red ✗
  const errUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'tu-err-1',
    props: {
      tool_use_id: 'tu-err-1',
      tool: 'Bash',
      input: { command: 'exit 1' },
      output: 'command failed',
      isRunning: false,
      isErrored: true,
      isInterrupted: false,
    },
  })
  expect(await errUi.find({ type: 'Text', text: '✗' })).toBeDefined()
  await errUi.unmount()

  const failedWrite = await $.ui.mount({
    plugin: 'herdr-jev', surface: 'terminal', component: 'ToolUse', requestId: 'failed-write',
    props: {
      tool_use_id: 'failed-write', tool: 'Write', input: { file_path: 'empty', content: '' },
      output: 'EACCES: permission denied', isRunning: false, isErrored: true, isInterrupted: false,
    },
  })
  await failedWrite.press({ key: 'arc-disc-failed-write' })
  expect(await failedWrite.find({ type: 'Text', text: /EACCES: permission denied/ })).toBeDefined()
  await failedWrite.unmount()

  // isExpanded passes through so ctrl+o shows native full view
  const expandedUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'tu-read-1',
    props: {
      tool_use_id: 'tu-read-1',
      tool: 'Read',
      input: { file_path: '/work/demo/src/api/routes.ts' },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
      isExpanded: true,
    },
  })
  expect(await expandedUi.find({ type: 'engine' })).toBeDefined()
  await expandedUi.unmount()

  // ToolGroup renders stacked vertical rail timeline with clickable disclosure
  const groupUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolGroup',
    requestId: 'grp-1',
    props: {
      isActive: false,
      isExpanded: false,
      isCallsOnly: true,
      calls: [
        {
          tool_use_id: 'tu-plan-1',
          tool: 'TodoWrite',
          input: { todos: [{ content: 'Add limiter' }] },
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
        },
        {
          tool_use_id: 'tu-read-1',
          tool: 'Read',
          input: { file_path: '/work/demo/src/api/routes.ts' },
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
        },
        {
          tool_use_id: 'call-3',
          tool: 'Grep',
          input: { pattern: 'rateLimit' },
          output: 'src/api/routes.ts:12',
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
        },
      ],
    },
  })
  expect(await groupUi.find({ type: 'Text', text: /Planned the change/ })).toBeDefined()
  expect(await groupUi.find({ type: 'Text', text: /Searched for/ })).toBeDefined()
  expect(await groupUi.find({ type: 'Text', text: '0.9s' })).toBeDefined()
  expect(await groupUi.find({ type: 'Text', text: '│' })).toBeDefined()
  expect(await groupUi.find({ type: 'Text', text: '└' })).toBeDefined()
  await groupUi.press({ key: 'arc-disc-call-3' })
  expect(await groupUi.find({ type: 'Text', text: /src\/api\/routes\.ts:12/ })).toBeDefined()
  await groupUi.unmount()

  // ToolResult folds away duplicate output for a skinned ToolUse, but surfaces errors clearly
  const foldedRes = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolResult',
    requestId: 'tu-read-1',
    props: {
      tool_use_id: 'tu-read-1',
      tool: 'Read',
      output: 'file contents',
      isErrored: false,
    },
  })
  expect(await foldedRes.find({ type: 'Box', key: 'arc-result-folded-tu-read-1' })).toBeDefined()
  await foldedRes.unmount()

  const errRes = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolResult',
    requestId: 'tu-err-res',
    props: {
      tool_use_id: 'tu-err-res',
      tool: 'Bash',
      output: 'ENOENT: missing config\nline 2 detail',
      isErrored: true,
    },
  })
  expect(await errRes.find({ type: 'Text', text: '✗' })).toBeDefined()
  expect(await errRes.find({ type: 'Text', text: /ENOENT: missing config/ })).toBeDefined()
  await errRes.press({ key: 'arc-res-disc-tu-err-res' })
  expect(await errRes.find({ type: 'Text', text: /line 2 detail/ })).toBeDefined()
  await errRes.unmount()
})

test('arc-transcript: TurnDuration, CodeBlock, and read-only Ask preview obey v2.1.337 SDK rules', async ($, on) => {
  resetArcTranscript()
  wireThemeAndPlace(on)
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  // TurnDuration
  const durUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'TurnDuration',
    requestId: 'td-1',
    props: { word: 'Baked', durationMs: 1200 },
  })
  expect(await durUi.find({ type: 'Text', text: 'Baked · 1.2s' })).toBeDefined()
  await durUi.unmount()

  // CodeBlock passes through while streaming (isClosed: false) and wraps with Arc border when closed
  const openBlock = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'CodeBlock',
    requestId: 'cb-open',
    props: { language: 'ts', source: '', isClosed: false },
  })
  expect(await openBlock.find({ type: 'engine' })).toBeDefined()
  await openBlock.unmount()

  const closedBlock = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'CodeBlock',
    requestId: 'cb-closed',
    props: { language: 'ts', source: 'export const ok = true\n', isClosed: true },
  })
  expect(await closedBlock.find({ type: 'Box', key: 'arc-codeblock' })).toBeDefined()
  expect(await closedBlock.find({ type: 'Text', text: 'ts' })).toBeDefined()
  expect(await closedBlock.find({ type: 'Code' })).toBeDefined()
  await closedBlock.unmount()

  // Ask prepends calm read-only preview strictly above native consent (zero Buttons, zero Client)
  const askUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Ask',
    requestId: 'site:ask:ask-1',
    props: {
      tool: 'Bash',
      tool_use_id: 'ask-1',
      input: { command: 'bun test' },
      reason: 'Verify unit tests',
    },
  })
  expect(await askUi.keepsBeneath()).toBe(true)
  expect(await askUi.find({ type: 'Text', text: 'Bash' })).toBeDefined()
  expect(await askUi.find({ type: 'Text', text: /bun test/ })).toBeDefined()
  expect(await askUi.find({ type: 'Text', text: /Verify unit tests/ })).toBeDefined()
  expect(await askUi.findAll({ type: 'Button' })).toHaveLength(0)
  expect(await askUi.findAll({ type: 'Client' })).toHaveLength(0)
  await askUi.unmount()
})

test('arc-transcript: post-turn Placed collapsible multi-file ArcDiffCard expands, switches tabs, and dismisses', async ($, on) => {
  resetArcTranscript()
  const hooks = wireThemeAndPlace(on)

  on('tool.call', { tool: 'Edit' }, (_$, e) => {
    const filePath = String((e as unknown as Record<string, unknown>).file_path ?? '')
    if (filePath.endsWith('rate-limit.ts')) {
      return {
        result: {
          filePath,
          structuredPatch: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 3,
              lines: [' export const limit = 60', '+export const burst = 10', '+export const windowMs = 60_000'],
            },
          ],
        },
      }
    }
    return {
      result: {
        filePath,
        structuredPatch: [
          {
            oldStart: 10,
            oldLines: 1,
            newStart: 10,
            newLines: 2,
            lines: ['-app.get("/v1", oldHandler)', '+app.use(rateLimiter)', '+app.get("/v1", handler)'],
          },
        ],
      },
    }
  })
  wire(on)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Edit', tool_use_id: 'ed-1', file_path: 'src/rate-limit.ts' } as never)
  await $.tool.call({ tool: 'Edit', tool_use_id: 'ed-2', file_path: 'src/api/routes.ts' } as never)
  await $.turn.complete({
    turnId: 'turn-diff-1',
    reason: 'answer',
    answer: 'Updated rate limiting.',
    durationMs: 2500,
    isAborted: false,
  })

  expect(hooks.placedIds).toEqual(['arc-diff-1'])

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'herdr-jev',
      surface,
      component: 'Placed',
      requestId: 'placed:arc-diff-1',
      props: { id: 'arc-diff-1', plugin: 'herdr-jev' },
    })

    // Collapsed by default
    expect(await ui.find({ type: 'Box', key: 'arc-placed-collapsed-arc-diff-1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Review changes to 2 files/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /rate-limit\.ts/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /routes\.ts/ })).toBeDefined()

    // Click to expand into full ArcDiffCard with clickable tabs + Code format="diff"
    await ui.press({ key: 'arc-diff-expand-arc-diff-1' })
    expect(await ui.find({ type: 'Box', key: 'arc-placed-expanded-arc-diff-1' })).toBeDefined()
    const code = await ui.find({ type: 'Code', text: /export const burst = 10/ })
    expect(code).toBeDefined()
    expect(code?.props.path).toBe('src/rate-limit.ts')

    // Switch to second file tab
    await ui.press({ key: 'arc-placed-arc-diff-1-tab-1' })
    const code2 = await ui.find({ type: 'Code', text: /app\.use\(rateLimiter\)/ })
    expect(code2).toBeDefined()
    expect(code2?.props.path).toBe('src/api/routes.ts')

    // Switch back to tab 0 and collapse cleanly so next surface starts on tab 0 collapsed
    await ui.press({ key: 'arc-placed-arc-diff-1-tab-0' })
    await ui.press({ key: 'arc-diff-collapse-arc-diff-1' })
    expect(await ui.find({ type: 'Box', key: 'arc-placed-collapsed-arc-diff-1' })).toBeDefined()
    await ui.unmount()
  }

  // Dismiss hides the placed card
  const dismissUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Placed',
    requestId: 'placed:arc-diff-1',
    props: { id: 'arc-diff-1', plugin: 'herdr-jev' },
  })
  await dismissUi.press({ key: 'arc-diff-dismiss-arc-diff-1' })
  expect(await dismissUi.find({ type: 'engine' })).toBeDefined()
  await dismissUi.unmount()
})

test('arc-transcript: /jev skin [off|pane|full|dark|light], session.start theme apply, pane backgroundColor, and no duplicate × on Tasks tab', async ($, on) => {
  resetArcTranscript()
  const hooks = wireThemeAndPlace(on)
  wire(on)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect(hooks.themeSets.length).toBe(1)
  expect((hooks.themeSets[0] as { overrideColorScheme?: string }).overrideColorScheme).toBe('dark')

  // Opening via /harness passes dark Arc pane backgroundColor and Tasks tab has no duplicate × button
  await $.command.run({
    command: 'harness',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  } as never)
  expect(hooks.openedArgs.at(-1)).toMatchObject({ id: 'jev', backgroundColor: '#111113' })

  const tasksUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'jev',
    props: PANE_PROPS,
  })
  expect(await tasksUi.find({ type: 'Button', key: 'close' })).toBeUndefined()
  await tasksUi.unmount()

  // /jev skin light switches palette to light and updates pane backgroundColor
  const lightOut = await runJev($, 'skin light')
  expect(lightOut.text).toMatch(/light/)
  expect((hooks.themeSets.at(-1) as { overrideColorScheme?: string }).overrideColorScheme).toBe('light')

  await $.command.run({
    command: 'harness',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  } as never)
  expect(hooks.openedArgs.at(-1)).toMatchObject({ id: 'jev', backgroundColor: '#fafafa' })

  // /jev skin pane yields transcript hooks while keeping theme
  const paneOut = await runJev($, 'skin pane')
  expect(paneOut.text).toMatch(/pane/)
  const spinnerInPane = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'tool-use' },
  })
  expect(await spinnerInPane.find({ type: 'engine' })).toBeDefined()
  await spinnerInPane.unmount()

  // /jev skin off clears theme and opens pane without Arc backgroundColor
  const offOut = await runJev($, 'skin off')
  expect(offOut.text).toMatch(/off/)
  expect(hooks.themeClears).toBeGreaterThanOrEqual(1)

  await $.command.run({
    command: 'harness',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  } as never)
  expect(hooks.openedArgs.at(-1)?.backgroundColor).toBeUndefined()

  // /jev skin full re-enables full transcript skin
  const fullOut = await runJev($, 'skin full')
  expect(fullOut.text).toMatch(/full/)
  const spinnerInFull = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'responding' },
  })
  expect(await spinnerInFull.find({ type: 'Box', key: 'arc-spinner' })).toBeDefined()
  await spinnerInFull.unmount()
})

test('arc-transcript: auto-yields transcript hooks, session theme, and Placed diff cards when claude-skins is active unless forced with /jev skin full', async ($, on) => {
  resetArcTranscript()
  const hooks = wireThemeAndPlace(on)
  on('tool.call', { tool: 'Edit' }, (_$, e) => {
    const filePath = String((e as unknown as Record<string, unknown>).file_path ?? '')
    return {
      result: {
        filePath,
        structuredPatch: [
          { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' const a = 1', '+const b = 2'] },
        ],
      },
    }
  })
  on('state.get', { plugin: 'engine', key: 'plugins' } as never, () => {
    return { value: { value: [{ name: 'claude-skins', scope: 'user', state: 'enabled' }], version: 1 } } as never
  })
  wire(on)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  // session.start skips applyArcTheme when claude-skins is active
  expect(hooks.themeSets).toHaveLength(0)

  // Transcript hooks gracefully yield to claude-skins by default
  const spin = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'thinking' },
  })
  expect(await spin.find({ type: 'engine' })).toBeDefined()
  await spin.unmount()

  const tool = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'tu-yield',
    props: {
      tool_use_id: 'tu-yield',
      tool: 'Read',
      input: { file_path: 'src/app.ts' },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
    },
  })
  expect(await tool.find({ type: 'engine' })).toBeDefined()
  await tool.unmount()

  const code = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'CodeBlock',
    requestId: 'cb-yield',
    props: { language: 'ts', source: 'const a = 1', isClosed: true },
  })
  expect(await code.find({ type: 'engine' })).toBeDefined()
  await code.unmount()

  // Post-turn Placed diff card is also skipped while auto-yielding
  await $.tool.call({ tool: 'Edit', tool_use_id: 'ed-yield', file_path: 'src/app.ts' } as never)
  await $.turn.complete({
    turnId: 'turn-yield-1',
    reason: 'answer',
    answer: 'Edited.',
    durationMs: 500,
    isAborted: false,
  })
  expect(hooks.placedIds).toHaveLength(0)

  // Status mentions auto-yield
  const statusOut = await runJev($, 'skin')
  expect(statusOut.text).toMatch(/auto-yielding/)

  // Explicitly running /jev skin full overrides auto-yield for theme, transcript, and Placed cards
  await runJev($, 'skin full')
  expect(hooks.themeSets.length).toBeGreaterThanOrEqual(1)
  const forcedSpin = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'thinking' },
  })
  expect(await forcedSpin.find({ type: 'Box', key: 'arc-spinner' })).toBeDefined()
  await forcedSpin.unmount()

  await $.tool.call({ tool: 'Edit', tool_use_id: 'ed-forced', file_path: 'src/app.ts' } as never)
  await $.turn.complete({
    turnId: 'turn-forced-1',
    reason: 'answer',
    answer: 'Edited.',
    durationMs: 500,
    isAborted: false,
  })
  expect(hooks.placedIds).toEqual(['arc-diff-1'])
  const placedUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Placed',
    requestId: 'placed:arc-diff-1',
    props: { id: 'arc-diff-1', plugin: 'herdr-jev' },
  })
  expect(await placedUi.find({ type: 'Box', key: 'arc-placed-collapsed-arc-diff-1' })).toBeDefined()
  await placedUi.unmount()
})

test('arc-transcript: redacts secrets and strips ANSI/bidi control chars across thinking, Spinner, ToolUse, Ask, and Placed diffs', async ($, on) => {
  resetArcTranscript()
  const syntheticBearer = ['Bearer', ' ', 'top', 'secret', '987654'].join('')
  const syntheticApiKey = ['API', '_KEY=', 'demo', 'value', '4321'].join('')
  const syntheticToken = ['ghp', '_', 'abcd1234', 'efgh5678'].join('')
  const ansiWrap = (s: string) => `\x1b[31m${s}\x1b[0m`

  const hooks = wireThemeAndPlace(on)
  on('turn.step', async function* (_$, e) {
    const usage = {
      model: 'sonnet',
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }
    yield {
      kind: 'thinking',
      index: 0,
      text: `${ansiWrap('Inspecting')}\u202e auth ${syntheticBearer} ok`,
    } as never
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  on('tool.call', { tool: 'Edit' }, (_$, e) => {
    const filePath = String((e as unknown as Record<string, unknown>).file_path ?? '')
    return {
      result: {
        filePath,
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 2,
            lines: [' export const env = true', `\x1b[32m+export const tok = "${syntheticToken}"\x1b[0m`],
          },
        ],
      },
    }
  })
  const seen = wire(on)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  // 1. Thinking chunk & Spinner sanitize ANSI, bidi, and secrets
  const stream = $.turn.step({ turnId: 'turn-sec-1', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 })
  for (;;) {
    const step = await stream.next()
    if (step.done) break
  }
  const thinkingState = seen.state.get('herdr-jev.arcThinking') as { text: string } | null
  expect(thinkingState?.text).toContain('Inspecting auth Bearer [REDACTED] ok')
  expect(thinkingState?.text).not.toContain('topsecret987654')
  expect(thinkingState?.text).not.toMatch(/\x1b|\[31m|\u202e/)

  const spinUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'vscode',
    component: 'Spinner',
    requestId: 'sec',
    props: { word: `${ansiWrap('Working')} ${syntheticApiKey}`, message: null, suffix: '…', mode: 'responding' },
  })
  expect(await spinUi.find({ type: 'Text', text: /Working API_KEY=\[REDACTED\]/ })).toBeDefined()
  expect(await spinUi.find({ type: 'Text', text: /demovalue4321|\[31m/ })).toBeUndefined()
  await spinUi.unmount()

  // 2. ToolUse label + expanded drawer redact Bash command and output secrets & strip ANSI
  const toolUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'call-sec-1',
    props: {
      tool_use_id: 'call-sec-1',
      tool: 'Bash',
      input: { command: `${ansiWrap(syntheticApiKey)} echo ok` },
      output: { stdout: `${ansiWrap('Header:')} ${syntheticBearer}\n` },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
    },
  })
  expect(await toolUi.find({ type: 'Text', text: /API_KEY=\[REDACTED\]/ })).toBeDefined()
  expect(await toolUi.find({ type: 'Text', text: /demovalue4321|\[31m/ })).toBeUndefined()
  await toolUi.press({ key: 'arc-disc-call-sec-1' })
  expect(await toolUi.find({ type: 'Text', text: /Bearer \[REDACTED\]/ })).toBeDefined()
  expect(await toolUi.find({ type: 'Text', text: /topsecret987654|\[31m/ })).toBeUndefined()
  await toolUi.unmount()

  // 3. Ask preview redacts command & reason and strips ANSI
  const askUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Ask',
    requestId: 'site:ask:sec-1',
    props: {
      tool: 'Bash',
      tool_use_id: 'sec-1',
      input: { command: `${syntheticApiKey} curl` },
      reason: `${ansiWrap('Check')} ${syntheticBearer}`,
    },
  })
  expect(await askUi.keepsBeneath()).toBe(true)
  expect(await askUi.find({ type: 'Text', text: /API_KEY=\[REDACTED\]/ })).toBeDefined()
  expect(await askUi.find({ type: 'Text', text: /Bearer \[REDACTED\]/ })).toBeDefined()
  expect(await askUi.find({ type: 'Text', text: /demovalue4321|topsecret987654|\[31m/ })).toBeUndefined()
  await askUi.unmount()

  // 4. Placed diff card strips ANSI and redacts secrets before persisting and rendering
  await $.tool.call({ tool: 'Edit', tool_use_id: 'ed-sec', file_path: 'src/auth.ts' } as never)
  await $.turn.complete({
    turnId: 'turn-sec-1',
    reason: 'answer',
    answer: 'Updated auth.',
    durationMs: 400,
    isAborted: false,
  })
  expect(hooks.placedIds).toEqual(['arc-diff-1'])
  const storedCards = seen.state.get('herdr-jev.arcDiffCards') as Record<string, { files: Array<{ diff: string }> }>
  const storedDiff = storedCards?.['arc-diff-1']?.files[0]?.diff ?? ''
  expect(storedDiff).toContain('[REDACTED]')
  expect(storedDiff).not.toContain(syntheticToken)
  expect(storedDiff).not.toMatch(/\x1b|\[32m/)

  const placedUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Placed',
    requestId: 'placed:arc-diff-1',
    props: { id: 'arc-diff-1', plugin: 'herdr-jev' },
  })
  await placedUi.press({ key: 'arc-diff-expand-arc-diff-1' })
  expect(await placedUi.find({ type: 'Code', text: /\[REDACTED\]/ })).toBeDefined()
  expect(await placedUi.find({ type: 'Code', text: /abcd1234efgh5678|\[32m/ })).toBeUndefined()
  await placedUi.unmount()
})

test('arc-transcript: auto-yields when skins.skin state reports another active skin', async ($, on) => {
  resetArcTranscript()
  wireThemeAndPlace(on)
  on('state.get', { plugin: 'skins', key: 'skin' } as never, () => {
    return { value: { value: 'paper', version: 1 } } as never
  })
  wire(on)

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const spin = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'Spinner',
    requestId: 'main',
    props: { word: 'Sauteing', message: null, suffix: '…', mode: 'responding' },
  })
  expect(await spin.find({ type: 'engine' })).toBeDefined()
  await spin.unmount()
})
