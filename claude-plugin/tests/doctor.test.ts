import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { resetDelegation } from '../hooks/delegation'
import {
  checkPluginOptions,
  checkTmuxConfigText,
  formatDoctorCheck,
  formatDoctorSummary,
  formatDoctorText,
  runDoctorChecks,
  visibleDoctorChecks,
} from '../hooks/doctor'
import { resetModPane } from '../hooks/mod-pane'
import { CWD, PANE_PROPS, wire } from './support'

const jevUi = ($: Engine) =>
  $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })

const runJev = ($: Engine, args: string) =>
  $.command.run({ command: 'jev', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)

test('doctor pure helpers validate plugin options, tmux passthrough and folding', () => {
  expect(checkPluginOptions({ delegation: true, panes: true, scopeMode: 'enforce' }).ok).toBe(true)
  const mismatch = checkPluginOptions({ panes: true, delegation: false })
  expect(mismatch.ok).toBe(false)
  expect(mismatch.fix).toBeDefined()
  expect(checkPluginOptions({ scopeMode: 'bogus' }).ok).toBe(false)

  expect(checkTmuxConfigText('set -g allow-passthrough on\n', true).ok).toBe(true)
  expect(checkTmuxConfigText('set -g mouse on\n', true).ok).toBe(false)
  expect(checkTmuxConfigText(undefined, true).ok).toBe(false)
  expect(checkTmuxConfigText(undefined, false).ok).toBe(true)

  const checks = [
    { id: 'a', label: 'claude', ok: true, detail: '2.0' },
    { id: 'b', label: 'wl-copy', ok: false, detail: 'missing', fix: 'install wl-clipboard' },
  ]
  expect(visibleDoctorChecks(checks, false)).toEqual({
    shown: [checks[1]],
    passingCount: 1,
    failingCount: 1,
  })
  expect(visibleDoctorChecks(checks, true).shown).toHaveLength(2)
  expect(formatDoctorCheck(checks[1]!)).toBe('✗ wl-copy: missing -> install wl-clipboard')
  expect(formatDoctorSummary(checks)).toBe('doctor: 1 failed, 1/2 passed')
  expect(formatDoctorText(checks)).toContain('✗ wl-copy: missing -> install wl-clipboard')
})

test('runDoctorChecks probes required binaries, options and tmux config through ports', async () => {
  const ran: string[][] = []
  const checks = await runDoctorChecks({
    run: async argv => {
      ran.push([...argv])
      const bin = argv[0] === 'sh' ? argv[4] : argv[0]
      if (bin === 'wl-copy') return { exitCode: 1, stdout: '', stderr: '' }
      if (argv[1] === '--version') return { exitCode: 0, stdout: `${bin} 1.0.0\n`, stderr: '' }
      return { exitCode: 0, stdout: `/usr/bin/${bin}\n`, stderr: '' }
    },
    readFile: async path => (path === '/home/user/.tmux.conf' ? 'set -g allow-passthrough on\n' : undefined),
    env: async key => (key === 'HOME' ? '/home/user' : key === 'TMUX' ? '/tmp/tmux-1000/default,1,0' : undefined),
    options: { delegation: true, panes: false, herdrJevBin: 'herdr-jev' },
  })
  expect(ran.length).toBeGreaterThanOrEqual(6)
  expect(checks.map(c => c.id)).toEqual([
    'claude',
    'bun',
    'herdr-jev',
    'ai-harness',
    'rsvg-convert',
    'wl-copy',
    'plugin-options',
    'tmux-passthrough',
  ])
  expect(checks.find(c => c.id === 'claude')?.ok).toBe(true)
  expect(checks.find(c => c.id === 'wl-copy')?.ok).toBe(false)
  expect(checks.find(c => c.id === 'tmux-passthrough')?.ok).toBe(true)
})

test('doctor tab never runs on agents render, runs on Check/Refresh and /jev doctor, and toggles passing checks', { timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user', TMUX: '/tmp/tmux' })
  on('fs.read', (_$, e) => ({ value: e.path === '/home/user/.tmux.conf' ? 'set -g mouse on\n' : '' }))
  const probed: string[] = []
  seen.runHook = async argv => {
    probed.push(argv.join(' '))
    if (argv[0] === 'sh' && argv[4] === 'rsvg-convert') return { exitCode: 1, stdout: '', stderr: '' }
    if (argv[0] === 'sh') return { exitCode: 0, stdout: `/usr/bin/${argv[4]}\n`, stderr: '' }
    if (argv[1] === '--version') return { exitCode: 0, stdout: `${argv[0]} 1.2.3\n`, stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  probed.length = 0

  const ui = await jevUi($)
  expect(probed).toHaveLength(0)

  await ui.press({ key: 'tab-doctor' })
  expect(probed).toHaveLength(0)
  expect(await ui.find({ type: 'Text', text: /No checks run yet/ })).toBeDefined()

  await ui.press({ key: 'doc-run' })
  expect(probed.length).toBeGreaterThan(0)
  expect(await ui.find({ type: 'Text', text: 'rsvg-convert' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '~/.tmux.conf passthrough' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'claude' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'doc-toggle-ok' }))?.props.label).toBe('Show passing (7)')
  expect(await ui.find({ type: 'Text', text: ' !2' })).toBeDefined()

  await ui.press({ key: 'doc-toggle-ok' })
  expect(await ui.find({ type: 'Text', text: 'claude' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Project settings' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'doc-toggle-ok' }))?.props.label).toBe('Hide passing (7)')
  await ui.unmount()

  const cmdRes = await runJev($, 'doctor')
  expect(cmdRes.text).toBe('doctor: 2 failed, 7/9 passed')
  seen.unplaced = true
  const headless = await runJev($, 'doctor')
  expect(headless.text).toContain('doctor: 2 failed, 7/9 passed')
  expect(headless.text).toContain('✗ rsvg-convert:')
})
