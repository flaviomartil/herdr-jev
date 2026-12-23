import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetDelegation } from '../hooks/delegation'
import { crossHarnessFallbackFor, resetFailover, tierBelow } from '../hooks/failover'
import { resetModPane } from '../hooks/mod-pane'
import {
  formatPinnedLine,
  invalidateRoutingCache,
  lookupPin,
  normalizePinKey,
  parseModelsLocalJson,
  parseRoutingConfig,
  resolveModelAlias,
} from '../hooks/routing-config'
import { formatDelegationRouteBlock, parseTurnRoute, TURN_ROUTE_TIMEOUT_MS } from '../hooks/scope'
import { resetAutoOpen } from '../hooks/activity-hooks'
import { resetWait } from '../hooks/wait'
import { CWD, PANE_PROPS, wire } from './support'

const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

function fsHarness(on: Parameters<typeof wire>[0], initial: Record<string, string> = {}, env: Record<string, string> = {}) {
  resetDelegation()
  resetModPane()
  resetFailover()
  resetWait()
  invalidateRoutingCache()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user', ...env })
  const files = new Map<string, string>(Object.entries(initial))
  const links = new Set<string>()
  const renames: { from: string; to: string }[] = []

  on('fs.read', (_$, e) => {
    const p = (e as unknown as { path: string }).path
    if (!files.has(p)) throw new Error(`ENOENT: ${p}`)
    return { value: files.get(p)! }
  })
  on('fs.write', (_$, e) => {
    const raw = e as unknown as { path: string; text?: string; data?: string }
    files.set(raw.path, String(raw.text ?? raw.data ?? ''))
    return { value: undefined }
  })
  on('fs.rename', (_$, e) => {
    const raw = e as unknown as { from: string; to: string }
    renames.push({ from: raw.from, to: raw.to })
    const body = files.get(raw.from)
    if (body !== undefined) {
      files.set(raw.to, body)
      files.delete(raw.from)
    }
    return { value: undefined }
  })
  on('fs.remove', (_$, e) => {
    const p = (e as unknown as { path: string }).path
    files.delete(p)
    return { value: undefined }
  })
  on('fs.stat', (_$, e) => {
    const p = (e as unknown as { path: string }).path
    if (links.has(p)) return { value: { kind: 'file', size: 0, mtimeMs: 0, isLink: true } }
    const body = files.get(p)
    if (body === undefined) throw new Error(`ENOENT: ${p}`)
    return { value: { kind: 'file', size: body.length, mtimeMs: 0, isLink: false } }
  })

  return { seen, files, links, renames }
}

test('natural prompt.submit routing: direct injects nothing, delegate injects cache-safe <delegation_route> and scopes skill in one call', async ($, on) => {
  const { seen } = fsHarness(on)
  let routePayload: Record<string, unknown> = {
    decision: {
      tier: 'fast',
      skill: null,
      delegation: { mode: 'direct', workShape: 'direct' },
    },
  }
  seen.runHook = async argv => {
    if (argv[1] === 'route-turn') return { exitCode: 0, stdout: JSON.stringify(routePayload), stderr: '' }
    return undefined
  }
  await start($)

  // 1. Direct prompt -> zero <delegation_route> injection
  await $.prompt.submit({ text: 'what does this constant mean?', origin: { kind: 'composer' } } as never)
  const directCtx = seen.promptContext[seen.promptContext.length - 1] ?? []
  expect(directCtx.some(c => c.includes('<delegation_route>'))).toBe(false)
  const routeCall = seen.runs.find(argv => argv[1] === 'route-turn')
  expect(routeCall?.slice(1, 4)).toEqual(['route-turn', '--client', 'claude'])

  // 2. Delegate prompt -> injects <delegation_route> with pin/reviewer/fallback and updates skill scope in ONE call
  const beforeCalls = seen.runs.filter(argv => argv[1] === 'route-turn').length
  routePayload = {
    decision: {
      tier: 'balanced',
      skill: 'claude-api',
      delegation: {
        mode: 'delegate',
        workShape: 'implement',
        role: 'implementer',
        tier: 'implementer',
        target: { client: 'codex', model: 'gpt-6-luna', effort: 'xhigh' },
        reviewer: { client: 'claude', model: 'claude-opus-5-5', effort: 'high' },
        pinned: true,
        fallbackReason: 'claude sonnet quota tight',
      },
    },
  }
  await $.prompt.submit({ text: 'Implement OAuth refresh in src/auth.ts', origin: { kind: 'composer' } } as never)
  const afterCalls = seen.runs.filter(argv => argv[1] === 'route-turn').length
  expect(afterCalls - beforeCalls).toBe(1)

  const delCtx = seen.promptContext[seen.promptContext.length - 1] ?? []
  const block = delCtx.find(c => c.includes('<delegation_route>'))
  expect(block).toBeDefined()
  expect(block).toContain('codex/gpt-6-luna (xhigh)')
  expect(block).toContain('pinned')
  expect(block).toContain('fallback: claude sonnet quota tight')
  expect(block).toContain('Reviewer: claude/claude-opus-5-5 (high)')
  expect(block).toContain('harness_delegate')
  expect((seen.state.get('herdr-jev.scope') as { turn?: string[] })?.turn).toContain('claude-api')

  // 3. Slash command skips route-turn entirely
  const beforeSlash = seen.runs.filter(argv => argv[1] === 'route-turn').length
  await $.prompt.submit({ text: '/jev pins', origin: { kind: 'composer' } } as never)
  expect(seen.runs.filter(argv => argv[1] === 'route-turn').length).toBe(beforeSlash)
})

test('natural prompt.submit routing uses 1200ms budget (accepts 600ms response, fails open at 1200ms without stalling)', async ($, on) => {
  expect(TURN_ROUTE_TIMEOUT_MS).toBe(1200)
  const { seen } = fsHarness(on)

  // 1. A 600ms route-turn response (which previously timed out at 450ms) succeeds and injects <delegation_route>
  let release600: () => void = () => undefined
  seen.runHook = async argv => {
    if (argv[1] === 'route-turn') {
      await new Promise<void>(resolve => {
        release600 = resolve
      })
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          decision: {
            skill: null,
            delegation: { mode: 'delegate', workShape: 'implement', tier: 'implementer', target: { client: 'codex', model: 'gpt-6-luna', effort: 'xhigh' } },
          },
        }),
        stderr: '',
      }
    }
    return undefined
  }
  await start($)

  const okPending = $.prompt.submit({ text: 'Implement rate limiter across 4 files', origin: { kind: 'composer' } } as never)
  await seen.clock.advance(600)
  release600()
  await okPending
  const okInit = [...seen.inits].reverse().find(i => i.argv[1] === 'route-turn')
  expect(okInit?.timeoutMs).toBe(1200)
  const okCtx = seen.promptContext[seen.promptContext.length - 1] ?? []
  expect(okCtx.some(c => c.includes('<delegation_route>'))).toBe(true)

  // 2. A hung route-turn still fails open cleanly at 1200ms without stalling the prompt
  let releaseHang: () => void = () => undefined
  seen.runHook = async argv => {
    if (argv[1] === 'route-turn') {
      await new Promise<void>(resolve => {
        releaseHang = resolve
      })
      return {
        exitCode: 0,
        stdout: JSON.stringify({ decision: { skill: null, delegation: { mode: 'delegate', target: { client: 'codex', model: 'gpt-6-luna' } } } }),
        stderr: '',
      }
    }
    return undefined
  }

  const pending = $.prompt.submit({ text: 'Refactor the parser module', origin: { kind: 'composer' } } as never)
  await seen.clock.advance(1200)
  const out = await pending
  expect(out.text).toBe('Refactor the parser module')
  const ctx = seen.promptContext[seen.promptContext.length - 1] ?? []
  expect(ctx.some(c => c.includes('<delegation_route>'))).toBe(false)
  releaseHang()
})

test('autoOpenMode always opens the Jev pane on interactive session.start with Arc backgroundColor', { options: { delegation: true, autoOpenPane: true, autoOpenMode: 'always', arcSkin: 'full', arcPalette: 'dark' } }, async ($, on) => {
  resetAutoOpen()
  const openArgs: Array<{ id?: string; backgroundColor?: string }> = []
  on('ui.open', { id: 'jev' }, (_$, e, next) => {
    openArgs.push({ id: e.id, backgroundColor: e.backgroundColor })
    return next(e)
  })
  const { seen } = fsHarness(on)

  await start($)
  expect(seen.opened).toContain('jev')
  expect(openArgs.some(a => a.id === 'jev' && a.backgroundColor === '#111113')).toBe(true)
})

test('autoOpenMode always skips non-interactive sessions and respects autoOpenPane false', { options: { delegation: true, autoOpenPane: true, autoOpenMode: 'always' } }, async ($, on) => {
  resetAutoOpen()
  const { seen } = fsHarness(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  expect(seen.opened).not.toContain('jev')
})

test('autoOpenMode always respects autoOpenPane false on interactive session.start', { options: { delegation: true, autoOpenPane: false, autoOpenMode: 'always' } }, async ($, on) => {
  resetAutoOpen()
  const { seen } = fsHarness(on)
  await start($)
  expect(seen.opened).not.toContain('jev')
})

test('autoOpenMode delegated does not auto-open the Jev pane on plain session.start', { options: { delegation: true, autoOpenPane: true, autoOpenMode: 'delegated' } }, async ($, on) => {
  resetAutoOpen()
  const { seen } = fsHarness(on)
  await start($)
  expect(seen.opened).not.toContain('jev')
})

test('/jev pin, /jev pins, /jev unpin persist routing.json (0o600), render calm 1-line pane indicator, and drive cross-harness routing even with failover off', { options: { delegation: true, failover: false } }, async ($, on) => {
  const { seen, files, renames } = fsHarness(on)
  const starts: string[][] = []
  seen.runHook = async argv => {
    if (argv[0] === 'sh' && argv[2]?.startsWith('command -v')) return { exitCode: 0, stdout: '/usr/bin/ok', stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      starts.push([...argv])
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: '/ev/pin.jsonl', host: 'background', paneId: null }), stderr: '' }
    }
    return undefined
  }
  await start($)

  const runJev = (args: string) =>
    $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as never)

  // Empty pins -> no Pinned line in /jev pane
  expect((await runJev('pins')).text).toContain('No routing pins set')
  const emptyPane = await $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: PANE_PROPS })
  expect(await emptyPane.find({ type: 'Text', text: /^Pinned:/ })).toBeUndefined()
  await emptyPane.unmount()

  // Set cross-harness pin using alias "luna" -> resolves to "gpt-6-luna"
  const pinnedRes = await runJev('pin implementer codex/luna xhigh')
  expect(pinnedRes.text).toBe('Pinned claude.implementer -> codex/gpt-6-luna (xhigh).')

  const routingPath = '/home/user/.config/herdr-jev/routing.json'
  expect(files.has(routingPath)).toBe(true)
  expect(renames.some(r => r.to === routingPath)).toBe(true)
  expect(seen.runs.some(argv => argv[0] === 'sh' && argv[2]?.includes('chmod 700 "$1"') && argv[4] === '/home/user/.config/herdr-jev')).toBe(true)
  expect(seen.runs.some(argv => argv[0] === 'chmod' && argv[1] === '600' && argv[2] === routingPath)).toBe(true)
  const saved = JSON.parse(files.get(routingPath)!)
  expect(saved.pins['claude.implementer']).toEqual({ client: 'codex', model: 'gpt-6-luna', effort: 'xhigh', fallback: 'auto' })

  expect((await runJev('pins')).text).toContain('claude.implementer -> codex/gpt-6-luna (xhigh)')

  // Pane shows 1 subtle dim line when pin is active
  const pinnedPane = await $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: PANE_PROPS })
  const pinnedText = await pinnedPane.find({ type: 'Text', text: 'Pinned: implementer -> codex/gpt-6-luna · xhigh' })
  expect(pinnedText).toBeDefined()
  expect(pinnedText?.props.dimColor).toBe(true)
  await pinnedPane.unmount()

  // harness_delegate honors pin even with failover: false
  const delegated = await $.tool.call({
    tool: 'mcp__herdr-jev__harness_delegate',
    tool_use_id: 'd-pin',
    tasks: [{ task: 'Implement pagination in api.ts' }],
  } as never)
  const body = JSON.parse(String(delegated.result)) as { runs: { worker: string; model: string; effort: string; reason: string }[] }
  expect(body.runs[0]).toMatchObject({ worker: 'codex', model: 'gpt-6-luna', effort: 'xhigh' })
  expect(body.runs[0]!.reason).toContain('pinned claude.implementer -> codex/gpt-6-luna')
  expect(starts).toHaveLength(1)
  expect(starts[0]).toContain('gpt-6-luna')
  expect(starts[0]).toContain('xhigh')

  // Direct Agent tool spawn for a cross-harness pinned role is guided to harness_delegate
  const denied = await $.agent.spawn({ subagentType: 'general-purpose', model: 'sonnet', prompt: 'Implement pagination', description: 'implement pagination' } as never)
  expect(denied.deny).toContain('pinned to codex/gpt-6-luna')
  expect(denied.deny).toContain('harness_delegate')

  // Unpin clears routing.json and removes pane indicator
  expect((await runJev('unpin implementer')).text).toBe('Unpinned claude.implementer.')
  expect(JSON.parse(files.get(routingPath)!).pins).toEqual({})
  const clearedPane = await $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: PANE_PROPS })
  expect(await clearedPane.find({ type: 'Text', text: /^Pinned:/ })).toBeUndefined()
  await clearedPane.unmount()
})

test('delegation accepts kimi and opencode workers and reads models.local.json overrides', { options: { delegation: true, failover: false } }, async ($, on) => {
  const { seen } = fsHarness(on, {
    '/home/user/.config/herdr-jev/models.local.json': JSON.stringify({
      updatedAt: '2026-12-05T00:00:00.000Z',
      clients: {
        kimi: { implementer: { model: 'kimi-code/kimi-for-coding-v2', fallbackChain: [] } },
        opencode: { bulk: { model: 'opencode-go/glm-5.4-flash', fallbackChain: [] } },
      },
    }),
  })
  const starts: string[][] = []
  seen.runHook = async argv => {
    if (argv[0] === 'sh' && argv[2]?.startsWith('command -v')) return { exitCode: 0, stdout: '/usr/bin/ok', stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      starts.push([...argv])
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: '/ev/ext.jsonl', host: 'background', paneId: null }), stderr: '' }
    }
    return undefined
  }
  await start($)

  const res = await $.tool.call({
    tool: 'mcp__herdr-jev__harness_delegate',
    tool_use_id: 'd-5cli',
    tasks: [
      { task: 'Implement sync handler', prefer: 'kimi' },
      { task: 'Find config files', prefer: 'opencode' },
    ],
  } as never)
  const parsed = JSON.parse(String(res.result)) as { runs: { worker: string; model: string }[] }
  expect(parsed.runs[0]).toMatchObject({ worker: 'kimi', model: 'kimi-code/kimi-for-coding-v2' })
  expect(parsed.runs[1]).toMatchObject({ worker: 'opencode', model: 'opencode-go/glm-5.4-flash' })
  expect(starts).toHaveLength(2)
})

test('failover steps fable -> opus and offers same-tier cross-harness fallback when configured', { options: { failover: true }, timeoutMs: 30_000 }, async ($, on) => {
  expect(tierBelow('claude-fable-5-2')).toBe('opus')
  expect(tierBelow('claude-opus-5-5')).toBe('sonnet')
  expect(tierBelow('claude-sonnet-5-5')).toBe('haiku')
  expect(tierBelow('claude-haiku-5-5')).toBeNull()

  // Unit check for crossHarnessFallbackFor honoring disabled, peers, and pins
  expect(crossHarnessFallbackFor({ pins: {}, overrides: {}, crossHarness: { mode: 'disabled' } }, 'claude-sonnet-5-5')).toBeNull()
  expect(crossHarnessFallbackFor({ pins: {}, overrides: {}, crossHarness: { mode: 'auto', peers: ['antigravity'] } }, 'claude-sonnet-5-5')).toMatchObject({
    client: 'antigravity',
    worker: 'agy',
    model: 'gemini-4-neon',
  })
  expect(
    crossHarnessFallbackFor(
      { pins: { 'claude.implementer': { client: 'codex', model: 'gpt-6-luna', effort: 'xhigh' } }, overrides: {} },
      'claude-sonnet-5-5',
    ),
  ).toMatchObject({ client: 'codex', model: 'gpt-6-luna', effort: 'xhigh' })

  // End-to-end empty step on fable swaps to opus, and locked fable toasts healthy cross-harness peer
  const { seen } = fsHarness(on, {
    '/home/user/.config/herdr-jev/routing.json': JSON.stringify({
      pins: {},
      overrides: {},
      crossHarness: { mode: 'auto', peers: ['codex'] },
    }),
  })
  const models: string[] = []
  on('turn.step', async function* (_$, e) {
    models.push(e.model)
    const ok = e.model === 'opus'
    return { turnId: e.turnId, index: e.index, answer: ok ? 'from opus' : '', toolUses: [], stopReason: ok ? 'end_turn' : null, usage: null } as never
  })
  seen.runHook = async argv => {
    if (argv[1] === 'health' && argv[2] === 'check') {
      const key = String(argv[4] ?? '')
      return { exitCode: 0, stdout: JSON.stringify({ locked: key === 'claude/fable', until: seen.clock.now() + 60_000 }), stderr: '' }
    }
    return undefined
  }
  await start($)

  const stream = $.turn.step({ turnId: 't-fable', index: 0, model: 'claude-fable-5-2' } as never)
  let answer = ''
  for (;;) {
    const next = await stream.next()
    if (next.done) {
      answer = String((next.value as { answer?: string })?.answer ?? '')
      break
    }
  }
  expect(models).toEqual(['claude-fable-5-2', 'opus'])
  expect(answer).toBe('from opus')

  await $.turn.complete({ answer: '', durationMs: 10, isAborted: false, turnId: 't-fable', reason: 'error' } as never)
  await seen.clock.advance(10)
  expect(seen.toasts.some(t => t.includes('Cross-harness fallback ready: codex/gpt-6.2-astra'))).toBe(true)
})

test('session.measure persists usage-claude.json atomically (0o600, 0o700 dir) and refuses symlinks', async ($, on) => {
  const { seen, files, links, renames } = fsHarness(on, {}, { HERDR_JEV_STATE_DIR: '/state/herdr-jev' })
  await start($)

  await $.session.measure({
    context: { tokens: 80_000, window: 200_000, percent: 40 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 32 },
      { kind: 'seven_day', percentUsed: 78 },
    ],
    changed: ['context', 'rateLimits'],
  })

  const target = '/state/herdr-jev/usage-claude.json'
  expect(files.has(target)).toBe(true)
  expect(renames.some(r => r.to === target)).toBe(true)
  expect(seen.runs.some(argv => argv[0] === 'sh' && argv[2]?.includes('chmod 700 "$1"') && argv[4] === '/state/herdr-jev')).toBe(true)
  expect(seen.runs.some(argv => argv[0] === 'chmod' && argv[1] === '600' && argv[2] === target)).toBe(true)
  const snap = JSON.parse(files.get(target)!)
  expect(snap).toMatchObject({
    client: 'claude',
    fiveHourPercent: 32,
    sevenDayPercent: 78,
    maxPercent: 78,
    context: { tokens: 80_000, window: 200_000, percent: 40 },
  })
  expect(snap.rateLimits).toEqual([
    { kind: 'five_hour', percentUsed: 32 },
    { kind: 'seven_day', percentUsed: 78 },
  ])

  // Symlink at target path is refused without throwing or overwriting
  files.delete(target)
  links.add(target)
  await $.session.measure({
    context: { tokens: 90_000, window: 200_000, percent: 45 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 95 }],
    changed: ['rateLimits'],
  })
  expect(files.has(target)).toBe(false)
})

test('wildcard pins (*.implementer, *.bulk, *.reader) work in lookupPin, formatPinnedLine, /jev pane, and harness_delegate', { options: { delegation: true, failover: false } }, async ($, on) => {
  expect(normalizePinKey('*.implementer')).toBe('*.implementer')
  expect(normalizePinKey('*:reader')).toBe('*.bulk')

  const wildcardCfg = parseRoutingConfig(JSON.stringify({
    pins: {
      '*.implementer': { client: 'codex', model: 'luna', effort: 'xhigh' },
      '*.reader': { client: 'antigravity', model: 'hydrogen', effort: 'xhigh' },
    },
    overrides: {},
  }))
  expect(lookupPin(wildcardCfg, 'feature', 'claude')).toEqual({
    key: '*.implementer',
    pin: { client: 'codex', model: 'gpt-6-luna', effort: 'xhigh' },
  })
  expect(lookupPin(wildcardCfg, 'explore', 'claude')).toEqual({
    key: '*.reader',
    pin: { client: 'antigravity', model: 'gemini-4-hydrogen', effort: 'xhigh' },
  })
  expect(formatPinnedLine(wildcardCfg, 'claude')).toBe(
    'Pinned: *.implementer -> codex/gpt-6-luna · xhigh · *.reader -> antigravity/gemini-4-hydrogen · xhigh',
  )

  // Client-specific pin takes precedence over wildcard pin
  const layeredCfg = parseRoutingConfig(JSON.stringify({
    pins: {
      '*.implementer': { client: 'codex', model: 'luna', effort: 'xhigh' },
      'claude.implementer': { client: 'codex', model: 'terra', effort: 'xhigh' },
    },
    overrides: {},
  }))
  expect(lookupPin(layeredCfg, 'fix', 'claude')?.key).toBe('claude.implementer')
  expect(lookupPin(layeredCfg, 'fix', 'claude')?.pin.model).toBe('gpt-6.1-terra')

  // End-to-end: wildcard pin in routing.json drives harness_delegate and /jev pane display
  const { seen } = fsHarness(on, {
    '/home/user/.config/herdr-jev/routing.json': JSON.stringify({
      pins: { '*.implementer': { client: 'codex', model: 'gpt-6-luna', effort: 'xhigh', fallback: 'auto' } },
      overrides: {},
    }),
  })
  seen.runHook = async argv => {
    if (argv[0] === 'sh' && argv[2]?.startsWith('command -v')) return { exitCode: 0, stdout: '/usr/bin/ok', stderr: '' }
    if (argv[1] === 'panes' && argv[2] === 'start') {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'started', eventsFile: '/ev/wild.jsonl', host: 'background', paneId: null }), stderr: '' }
    }
    return undefined
  }
  await start($)

  const pane = await $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: PANE_PROPS })
  expect(await pane.find({ type: 'Text', text: 'Pinned: *.implementer -> codex/gpt-6-luna · xhigh' })).toBeDefined()
  await pane.unmount()

  const res = await $.tool.call({
    tool: 'mcp__herdr-jev__harness_delegate',
    tool_use_id: 'd-wild',
    tasks: [{ task: 'Implement wildcard cache' }],
  } as never)
  const parsed = JSON.parse(String(res.result)) as { runs: { worker: string; model: string; effort: string; reason: string }[] }
  expect(parsed.runs[0]).toMatchObject({ worker: 'codex', model: 'gpt-6-luna', effort: 'xhigh' })
  expect(parsed.runs[0]!.reason).toContain('pinned *.implementer -> codex/gpt-6-luna')
})

test('bare researcher pin is found by lookupPin for bulk classes', () => {
  const cfg = parseRoutingConfig(JSON.stringify({
    pins: {
      researcher: { client: 'codex', model: 'luna', effort: 'xhigh' },
    },
    overrides: {},
  }))
  expect(lookupPin(cfg, 'reader', 'claude')).toEqual({
    key: 'researcher',
    pin: { client: 'codex', model: 'gpt-6-luna', effort: 'xhigh' },
  })
})

test('routing-config & scope parsers handle aliases, local models and blocks cleanly', () => {
  expect(resolveModelAlias('codex', 'luna')).toBe('gpt-6-luna')
  expect(resolveModelAlias('claude', 'fable')).toBe('claude-fable-5-2')
  expect(resolveModelAlias('antigravity', 'neon')).toBe('gemini-4-neon')
  expect(formatPinnedLine(parseRoutingConfig(''))).toBeNull()
  expect(parseModelsLocalJson('invalid')).toEqual({})
  expect(parseTurnRoute({ decision: { skill: 'tdd' } })).toEqual({ skill: 'tdd', delegation: null })
  expect(formatDelegationRouteBlock({ mode: 'direct' })).toBeNull()
})

const WORK_ACCOUNT = { accounts: { claude: { work: { env: { CLAUDE_CONFIG_DIR: '~/.claude-work' } } } } }
const USAGE_SNAPSHOT = {
  context: { tokens: 80_000, window: 200_000, percent: 40 },
  rateLimits: [{ kind: 'five_hour' as const, percentUsed: 32 }],
  changed: ['context' as const, 'rateLimits' as const],
}

test('session.measure writes usage-claude@<name>.json when CLAUDE_CONFIG_DIR is a declared account directory', async ($, on) => {
  const { files } = fsHarness(on, { '/cfg/routing.json': JSON.stringify(WORK_ACCOUNT) }, {
    HERDR_JEV_STATE_DIR: '/state/herdr-jev',
    HERDR_JEV_CONFIG_DIR: '/cfg',
    CLAUDE_CONFIG_DIR: '/home/user/.claude-work/',
  })
  await start($)
  await $.session.measure(USAGE_SNAPSHOT)
  expect(files.has('/state/herdr-jev/usage-claude@work.json')).toBe(true)
  expect(files.has('/state/herdr-jev/usage-claude.json')).toBe(false)
  expect(JSON.parse(files.get('/state/herdr-jev/usage-claude@work.json')!)).toMatchObject({ client: 'claude', fiveHourPercent: 32 })
})

const STATE_ENV = { HERDR_JEV_STATE_DIR: '/state/herdr-jev', HERDR_JEV_CONFIG_DIR: '/cfg' }
const DECLARED = { '/cfg/routing.json': JSON.stringify(WORK_ACCOUNT) }

test('session.measure treats a bare ~ declared as the account directory like the home directory', async ($, on) => {
  const declared = { accounts: { claude: { main: { env: { CLAUDE_CONFIG_DIR: '~' } } } } }
  const { files } = fsHarness(on, { '/cfg/routing.json': JSON.stringify(declared) }, { ...STATE_ENV, CLAUDE_CONFIG_DIR: '/home/user' })
  await start($)
  await $.session.measure(USAGE_SNAPSHOT)
  expect(files.has('/state/herdr-jev/usage-claude@main.json')).toBe(true)
  expect(files.has('/state/herdr-jev/usage-claude.json')).toBe(false)
})

test('session.measure keeps usage-claude.json when no CLAUDE_CONFIG_DIR is set', async ($, on) => {
  const { files } = fsHarness(on, DECLARED, STATE_ENV)
  await start($)
  await $.session.measure(USAGE_SNAPSHOT)
  expect(files.has('/state/herdr-jev/usage-claude.json')).toBe(true)
  expect([...files.keys()].some(k => k.includes('usage-claude@'))).toBe(false)
})

test('session.measure keeps usage-claude.json when CLAUDE_CONFIG_DIR is not a declared account directory', async ($, on) => {
  const { files } = fsHarness(on, DECLARED, { ...STATE_ENV, CLAUDE_CONFIG_DIR: '/home/user/.claude-other' })
  await start($)
  await $.session.measure(USAGE_SNAPSHOT)
  expect(files.has('/state/herdr-jev/usage-claude.json')).toBe(true)
  expect([...files.keys()].some(k => k.includes('usage-claude@'))).toBe(false)
})

test('session.measure keeps usage-claude.json when no account is declared at all', async ($, on) => {
  const { files } = fsHarness(on, {}, { ...STATE_ENV, CLAUDE_CONFIG_DIR: '/home/user/.claude-work' })
  await start($)
  await $.session.measure(USAGE_SNAPSHOT)
  expect(files.has('/state/herdr-jev/usage-claude.json')).toBe(true)
  expect([...files.keys()].some(k => k.includes('usage-claude@'))).toBe(false)
})

test('parseRoutingConfig keeps a declared accounts block so a pin write never drops it', () => {
  const cfg = parseRoutingConfig(JSON.stringify({ pins: {}, overrides: {}, ...WORK_ACCOUNT }))
  expect(cfg.accounts).toEqual(WORK_ACCOUNT.accounts)
  expect(parseRoutingConfig(JSON.stringify({ pins: {}, overrides: {} })).accounts).toBeUndefined()
})
