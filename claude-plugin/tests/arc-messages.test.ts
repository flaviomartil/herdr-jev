import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import {
  ARC_CODE_FOLD_LINES,
  renderUnicodeBar,
  renderUnicodeSparkline,
  sanitizeInlineText,
  sanitizeMultilineText,
  splitAssistantMarkdown,
} from '../hooks/arc-messages'
import { resetArcTranscript } from '../hooks/arc-transcript'
import { CWD, wire } from './support'

function wireThemeAndPlugins(
  on: Parameters<typeof wire>[0],
  plugins?: { name: string; scope: string; state: 'enabled' | 'disabled' | 'failed' }[],
) {
  on('theme.set', () => ({ value: { isDrawn: true, requestId: 'theme-1' } }) as never)
  on('theme.clear', () => ({ value: { isDrawn: false, hadTheme: true } }) as never)
  on('ui.panes', () => ({ value: [] }))
  if (plugins !== undefined) {
    on('state.get', { plugin: 'engine', key: 'plugins' } as never, () => ({ value: { value: plugins, version: 1 } }) as never)
  }
}

function runJev($: Engine, args: string) {
  return $.command.run({
    command: 'jev',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  } as never)
}

test('splitAssistantMarkdown: parses prose, GFM tables, code/diff fences, charts, and alerts while ignoring pipes in code', () => {
  const sample = [
    'Here is the check report:',
    '',
    '| Check | Latency | Coverage | Status |',
    '| :--- | ---: | :---: | :--- |',
    '| API `a | b` | 18ms | 92% | PASS |',
    '| Worker \\| Queue | 64ms | 45% | WARN |',
    '| Auth | 110ms | 30% | FAIL |',
    '',
    '```ts',
    '| not | a | table |',
    '| --- | --- | --- |',
    '> [!WARNING]',
    'export const ok = true',
    '```',
    '',
    '```diff',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,2 @@',
    '-const mode = "old"',
    '+const mode = "new"',
    '```',
    '',
    '```chart',
    'title: Stage timings',
    'Build: 42ms',
    'Tests: 18ms',
    'Lint: 6ms',
    '```',
    '',
    '```sparkline',
    'title: CPU load',
    '12, 18, 15, 29, 44, 38, 52',
    '```',
    '',
    '```mermaid',
    'xychart-beta',
    '  title "Requests"',
    '  x-axis [Mon, Tue, Wed]',
    '  bar [10, 25, 18]',
    '```',
    '',
    '```mermaid',
    'graph LR',
    '  A --> B',
    '```',
    '',
    '> [!WARNING]',
    '> Cache warm-up adds 2s on cold start.',
    '> Monitor p95 latency.',
    '',
    'All done.',
  ].join('\n')

  const blocks = splitAssistantMarkdown(sample)
  expect(blocks.map(b => b.kind)).toEqual([
    'prose',
    'table',
    'code',
    'code',
    'chart',
    'chart',
    'chart',
    'code',
    'alert',
    'prose',
  ])

  const table = blocks[1]!
  expect(table.kind).toBe('table')
  if (table.kind === 'table') {
    expect(table.headers).toEqual(['Check', 'Latency', 'Coverage', 'Status'])
    expect(table.alignments).toEqual(['left', 'right', 'center', 'left'])
    expect(table.rows).toHaveLength(3)
    expect(table.rows[0]![0]).toBe('API `a | b`')
    expect(table.rows[1]![0]).toBe('Worker | Queue')
    expect(table.raw).toContain('| Check | Latency | Coverage | Status |')
  }

  const tsCode = blocks[2]!
  expect(tsCode.kind).toBe('code')
  if (tsCode.kind === 'code') {
    expect(tsCode.language).toBe('ts')
    expect(tsCode.isDiff).toBe(false)
    expect(tsCode.source).toContain('| not | a | table |')
    expect(tsCode.source).toContain('> [!WARNING]')
  }

  const diffCode = blocks[3]!
  expect(diffCode.kind).toBe('code')
  if (diffCode.kind === 'code') {
    expect(diffCode.language).toBe('diff')
    expect(diffCode.isDiff).toBe(true)
  }

  const barChart = blocks[4]!
  expect(barChart.kind).toBe('chart')
  if (barChart.kind === 'chart') {
    expect(barChart.chartKind).toBe('bar')
    expect(barChart.title).toBe('Stage timings')
    expect(barChart.items).toHaveLength(3)
    expect(barChart.items[0]).toMatchObject({ label: 'Build', value: 42, displayValue: '42ms' })
  }

  const spark = blocks[5]!
  expect(spark.kind).toBe('chart')
  if (spark.kind === 'chart') {
    expect(spark.chartKind).toBe('sparkline')
    expect(spark.title).toBe('CPU load')
    expect(spark.items).toHaveLength(7)
  }

  const mermaidChart = blocks[6]!
  expect(mermaidChart.kind).toBe('chart')
  if (mermaidChart.kind === 'chart') {
    expect(mermaidChart.chartKind).toBe('bar')
    expect(mermaidChart.title).toBe('Requests')
    expect(mermaidChart.items.map(it => it.label)).toEqual(['Mon', 'Tue', 'Wed'])
  }

  const mermaidGraph = blocks[7]!
  expect(mermaidGraph.kind).toBe('code')
  if (mermaidGraph.kind === 'code') {
    expect(mermaidGraph.language).toBe('mermaid')
  }

  const alert = blocks[8]!
  expect(alert.kind).toBe('alert')
  if (alert.kind === 'alert') {
    expect(alert.alertKind).toBe('WARNING')
    expect(alert.title).toBe('Warning')
    expect(alert.body).toBe('Cache warm-up adds 2s on cold start.\nMonitor p95 latency.')
  }

  expect(renderUnicodeBar(0.5, 6)).toHaveLength(6)
  expect(renderUnicodeSparkline([10, 20, 30, 40])).toHaveLength(4)
  expect(sanitizeInlineText('Hi\x1b[31m\u202eWorld\x07')).toBe('HiWorld')
})

test('arc-messages: streaming and single-line prose pass through; tables render Arc card with aligned columns, micro-bars, semantic status, and 1-click Copy on terminal + desktop', async ($, on) => {
  resetArcTranscript()
  wireThemeAndPlugins(on)
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const rawTable = [
    '| Service | Coverage | Status |',
    '| :--- | ---: | :--- |',
    '| API | 95% | PASS |',
    '| Worker | 60% | WARN |',
    '| Billing | 20% | FAIL |',
  ].join('\n')
  const fullMessage = `Summary below:\n\n${rawTable}`

  for (const surface of ['terminal', 'desktop'] as const) {
    // 1. Streaming passthrough for zero flicker
    const streamingUi = await $.ui.mount({
      plugin: 'herdr-jev',
      surface,
      component: 'AssistantMessage',
      requestId: `msg-stream-${surface}`,
      viewport: { columns: 100, rows: 30 },
      props: {
        text: fullMessage,
        isFirstOfReply: true,
        isStreaming: true,
      } as never,
    })
    expect(await streamingUi.find({ type: 'engine' })).toBeDefined()
    await streamingUi.unmount()

    // 2. Single-line plain prose passes through cleanly
    const plainUi = await $.ui.mount({
      plugin: 'herdr-jev',
      surface,
      component: 'AssistantMessage',
      requestId: `msg-plain-${surface}`,
      viewport: { columns: 100, rows: 30 },
      props: {
        text: 'Done.',
        isFirstOfReply: true,
      },
    })
    expect(await plainUi.find({ type: 'engine' })).toBeDefined()
    await plainUi.unmount()

    // 3. Completed table message renders sleek Arc Table card + clickable Copy
    seen.copied.length = 0
    const ui = await $.ui.mount({
      plugin: 'herdr-jev',
      surface,
      component: 'AssistantMessage',
      requestId: `msg-table-${surface}`,
      viewport: { columns: 100, rows: 30 },
      props: {
        text: fullMessage,
        isFirstOfReply: true,
      },
    })
    expect(await ui.find({ type: 'Box', key: 'arc-assistant-msg' })).toBeDefined()
    expect(await ui.find({ type: 'Box', key: 'arc-msg-table-1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Service/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Coverage/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /PASS/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /FAIL/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /WARN/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /─{8,}/ })).toBeDefined()
    // Inline micro-bar rendered for numeric percentage column
    expect(await ui.find({ type: 'Text', text: /[█▏▎▍▌▋▊▉]/ })).toBeDefined()
    expect((await ui.find({ type: 'Button', key: 'arc-msg-table-1-copy' }))?.props.label).toBe('Copy')

    await ui.press({ key: 'arc-msg-table-1-copy' })
    expect(seen.copied).toHaveLength(1)
    expect(seen.copied[0]).toEqual({ text: rawTable, surface })
    expect((await ui.find({ type: 'Button', key: 'arc-msg-table-1-copy' }))?.props.label).toBe('✓ Copied')

    // After feedback timeout, label resets cleanly to Copy
    await seen.clock.advance(2000)
    expect((await ui.find({ type: 'Button', key: 'arc-msg-table-1-copy' }))?.props.label).toBe('Copy')

    // Message-level Copy footer copies full message text
    await ui.press({ key: 'arc-msg-copy' })
    expect(seen.copied).toHaveLength(2)
    expect(seen.copied[1]).toEqual({ text: fullMessage, surface })
    expect((await ui.find({ type: 'Button', key: 'arc-msg-copy' }))?.props.label).toBe('✓ Copied')

    await ui.unmount()
  }
})

test('arc-messages: code/diff fold toggle (>24 lines), Copy button, alert callout, and chart/sparkline (terminal Unicode + desktop Svg)', async ($, on) => {
  resetArcTranscript()
  wireThemeAndPlugins(on)
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const longLines = Array.from({ length: ARC_CODE_FOLD_LINES + 6 }, (_, i) => `const line${i + 1} = ${i + 1}`)
  const longCode = longLines.join('\n')
  const diffBody = [
    '--- a/src/demo.ts',
    '+++ b/src/demo.ts',
    '@@ -1,2 +1,2 @@',
    '-export const a = 1',
    '+export const a = 2',
  ].join('\n')
  const message = [
    '```ts',
    longCode,
    '```',
    '',
    '```diff',
    diffBody,
    '```',
    '',
    '```chart',
    'title: Latency',
    'API: 40ms',
    'DB: 15ms',
    '```',
    '',
    '```sparkline',
    'title: Throughput',
    '10, 22, 18, 35, 48',
    '```',
    '',
    '> [!TIP]',
    '> Run `bun test` before shipping.',
  ].join('\n')

  for (const surface of ['terminal', 'desktop'] as const) {
    seen.copied.length = 0
    const ui = await $.ui.mount({
      plugin: 'herdr-jev',
      surface,
      component: 'AssistantMessage',
      requestId: `msg-rich-${surface}`,
      viewport: { columns: 100, rows: 40 },
      props: {
        text: message,
        isFirstOfReply: true,
      },
    })

    // Long code block starts folded with ▾ 6 more button
    expect((await ui.find({ type: 'Button', key: 'arc-msg-code-0-fold' }))?.props.label).toBe('▾ 6 more')
    await ui.press({ key: 'arc-msg-code-0-fold' })
    expect((await ui.find({ type: 'Button', key: 'arc-msg-code-0-fold' }))?.props.label).toBe('▴ Less')
    await ui.press({ key: 'arc-msg-code-0-fold' })
    expect((await ui.find({ type: 'Button', key: 'arc-msg-code-0-fold' }))?.props.label).toBe('▾ 6 more')

    // Copy code copies exact raw code source (without fences)
    await ui.press({ key: 'arc-msg-code-0-copy' })
    expect(seen.copied[0]).toEqual({ text: longCode, surface })

    // Diff card renders with +1 / -1 stats and Code element
    expect(await ui.find({ type: 'Box', key: 'arc-msg-code-1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '+1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '-1' })).toBeDefined()

    // Chart + sparkline: terminal uses Unicode bars/sparkline, desktop uses pure-vector Svg
    expect(await ui.find({ type: 'Box', key: 'arc-msg-chart-2' })).toBeDefined()
    expect(await ui.find({ type: 'Box', key: 'arc-msg-chart-3' })).toBeDefined()
    if (surface === 'desktop') {
      expect(await ui.find({ type: 'Svg' })).toBeDefined()
    } else {
      expect(await ui.find({ type: 'Text', text: /[▁▂▃▄▅▆▇█]{5}/ })).toBeDefined()
    }
    expect(await ui.find({ type: 'Text', text: /min 10 · avg 26\.6 · max 48 · last 48/ })).toBeDefined()

    // Alert callout renders vertical accent bar ┃ + title + Markdown body
    expect(await ui.find({ type: 'Box', key: 'arc-msg-alert-4' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '┃' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Tip/ })).toBeDefined()
    expect(await ui.find({ type: 'Markdown' })).toBeDefined()

    await ui.unmount()
  }

  // Standalone CodeBlock hook also gets Copy button + fold toggle while preserving arc-codeblock key
  seen.copied.length = 0
  const cbUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'CodeBlock',
    requestId: 'cb-long-1',
    props: { language: 'ts', source: longCode, isClosed: true },
  })
  expect(await cbUi.find({ type: 'Box', key: 'arc-codeblock' })).toBeDefined()
  expect((await cbUi.find({ type: 'Button', key: 'arc-codeblock-fold' }))?.props.label).toBe('▾ 6 more')
  await cbUi.press({ key: 'arc-codeblock-fold' })
  expect((await cbUi.find({ type: 'Button', key: 'arc-codeblock-fold' }))?.props.label).toBe('▴ Less')
  await cbUi.press({ key: 'arc-codeblock-copy' })
  expect(seen.copied[0]).toEqual({ text: longCode, surface: 'terminal' })
  expect((await cbUi.find({ type: 'Button', key: 'arc-codeblock-copy' }))?.props.label).toBe('✓ Copied')
  await cbUi.unmount()
})

test('arc-messages: strips unsafe control/bidi chars from table labels and auto-yields when arcSkin !== full or claude-skins is active', async ($, on) => {
  resetArcTranscript()
  wireThemeAndPlugins(on, [{ name: 'claude-skins', scope: 'user', state: 'enabled' }])
  wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  const tableMsg = '| Name\x1b[31m | Result |\n| --- | --- |\n| \u202eCheck\x07 | PASS |'

  // Auto-yields to active claude-skins without explicit override
  const yieldedUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'AssistantMessage',
    requestId: 'msg-yield-1',
    props: { text: tableMsg, isFirstOfReply: true },
  })
  expect(await yieldedUi.find({ type: 'engine' })).toBeDefined()
  await yieldedUi.unmount()

  // Explicit /jev skin full overrides yield and renders sanitized table
  await runJev($, 'skin full')
  const forcedUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'AssistantMessage',
    requestId: 'msg-forced-1',
    props: { text: tableMsg, isFirstOfReply: true },
  })
  expect(await forcedUi.find({ type: 'Box', key: 'arc-msg-table-0' })).toBeDefined()
  expect(await forcedUi.find({ type: 'Text', text: /Name/ })).toBeDefined()
  expect(await forcedUi.find({ type: 'Text', text: /Check/ })).toBeDefined()
  expect(await forcedUi.find({ type: 'Text', text: /\x1b|\u202e|\x07/ })).toBeUndefined()
  await forcedUi.unmount()

  // Switching to pane mode yields AssistantMessage back to engine
  await runJev($, 'skin pane')
  const paneModeUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'AssistantMessage',
    requestId: 'msg-pane-1',
    props: { text: tableMsg, isFirstOfReply: true },
  })
  expect(await paneModeUi.find({ type: 'engine' })).toBeDefined()
  await paneModeUi.unmount()
})

test('arc-messages: redacts secrets and strips DCS/unterminated OSC/CSI/bidi across prose, tables, code/diff, charts/Svg, callouts, CodeBlock, and Copy payloads', async ($, on) => {
  resetArcTranscript()
  wireThemeAndPlugins(on)
  const seen = wire(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  // Runtime-assembled synthetic secret shapes (zero real credentials, gitleaks-clean)
  const bearerHeader = ['Authorization: ', 'Bearer ', 'topsecret', '987654'].join('')
  const apiKeyPair = ['api', '_key=', 'demovalue', '4321'].join('')
  const knownTok = ['sk-', 'ant-', 'demotoken', '123456'].join('')
  const urlCred = ['https://', 'demoUser', ':', 'demoPass99', '@example.test/api'].join('')
  const dcsSeq = '\x1bP+q544e\x1b\\'
  const unterminatedOsc = '\x1b]0;spoofed-title'

  // Direct sanitizer unit assertions (DCS + unterminated OSC + bidi + secrets)
  expect(sanitizeInlineText(`ok ${dcsSeq}${bearerHeader}\u202e`)).toBe('ok Authorization: [REDACTED]')
  expect(sanitizeInlineText(`ok ${unterminatedOsc}\n${apiKeyPair}`)).toBe('ok api_key=[REDACTED]')
  expect(sanitizeMultilineText(`tok=${knownTok}\nurl=${urlCred}`)).toBe(
    'tok=[REDACTED]\nurl=https://***:***@example.test/api',
  )

  const secretTable = [
    `| Endpoint | Header |`,
    `| :--- | :--- |`,
    `| ${urlCred} | ${bearerHeader} |`,
  ].join('\n')
  const secretCode = `export const hdr = "${bearerHeader}"\nexport const key = "${knownTok}"`
  const secretChart = [`title: ${apiKeyPair}`, `${dcsSeq}API ${knownTok}: 42ms`, `DB: 18ms`].join('\n')
  const secretMsg = [
    `Prose note: ${apiKeyPair}`,
    '',
    secretTable,
    '',
    '```ts',
    secretCode,
    '```',
    '',
    '```chart',
    secretChart,
    '```',
    '',
    '> [!WARNING]',
    `> Never log ${bearerHeader} or ${knownTok}.`,
  ].join('\n')

  for (const surface of ['terminal', 'desktop'] as const) {
    seen.copied.length = 0
    const ui = await $.ui.mount({
      plugin: 'herdr-jev',
      surface,
      component: 'AssistantMessage',
      requestId: `msg-redact-${surface}`,
      viewport: { columns: 100, rows: 40 },
      props: { text: secretMsg, isFirstOfReply: true },
    })

    // Secrets never appear anywhere in rendered Markdown, Text, Code, or Desktop Svg
    expect(await ui.find({ type: 'Text', text: /topsecret987654|demovalue4321|demotoken123456|demoPass99/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /\[REDACTED\]/ })).toBeDefined()
    const codeNode = await ui.find({ type: 'Code' })
    expect(codeNode).toBeDefined()
    expect(String((codeNode?.props as { source?: string })?.source ?? '')).not.toMatch(/topsecret987654|demotoken123456/)
    expect(String((codeNode?.props as { source?: string })?.source ?? '')).toContain('[REDACTED]')
    if (surface === 'desktop') {
      const svgNode = await ui.find({ type: 'Svg' })
      expect(svgNode).toBeDefined()
      expect(String((svgNode?.props as { source?: string })?.source ?? '')).not.toMatch(/demotoken123456|demovalue4321|\x1b/)
      expect(String((svgNode?.props as { alt?: string })?.alt ?? '')).not.toMatch(/demotoken123456/)
    }

    // Copy buttons redact secrets and strip DCS/bidi before writing to clipboard
    await ui.press({ key: 'arc-msg-table-1-copy' })
    await ui.press({ key: 'arc-msg-code-2-copy' })
    await ui.press({ key: 'arc-msg-chart-3-copy' })
    await ui.press({ key: 'arc-msg-copy' })
    expect(seen.copied).toHaveLength(4)
    for (const item of seen.copied) {
      expect(item.text).not.toMatch(/topsecret987654|demovalue4321|demotoken123456|demoPass99|\x1b/)
      expect(item.text).toContain('[REDACTED]')
    }
    await ui.unmount()
  }

  // Standalone CodeBlock hook redacts both rendered Code and Copy payload
  seen.copied.length = 0
  const cbUi = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'CodeBlock',
    requestId: 'cb-redact-1',
    props: { language: `ts ${apiKeyPair}`, source: secretCode, isClosed: true },
  })
  expect(await cbUi.find({ type: 'Text', text: /demovalue4321/ })).toBeUndefined()
  const cbCode = await cbUi.find({ type: 'Code' })
  expect(String((cbCode?.props as { source?: string })?.source ?? '')).not.toMatch(/topsecret987654|demotoken123456/)
  await cbUi.press({ key: 'arc-codeblock-copy' })
  expect(seen.copied).toHaveLength(1)
  expect(seen.copied[0]!.text).not.toMatch(/topsecret987654|demotoken123456/)
  expect(seen.copied[0]!.text).toContain('[REDACTED]')
  await cbUi.unmount()
})
