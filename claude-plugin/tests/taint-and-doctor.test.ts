import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import {
  classifyEditedPath,
  computeVerifierTaints,
  detectNarrowedVerifier,
  getTurnEditTaints,
  recordTurnEditedPath,
  resetTurnEditTaints,
} from '../hooks/claims'
import { resetDelegation } from '../hooks/delegation'
import {
  auditProjectSettingsHygiene,
  formatDoctorCheck,
  inspectProjectSettingsText,
  runDoctorChecks,
} from '../hooks/doctor'
import { resetModPane } from '../hooks/mod-pane'
import { evidenceFallbackText } from '../hooks/pane-tabs'
import {
  formatBashReceipt,
  formatReceiptTaints,
  recordEvidence,
} from '../hooks/receipts'
import type { EvidenceEntry } from '../types'
import { CWD, PANE_PROPS, wire } from './support'

const jevUi = ($: Engine) =>
  $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })

const makeReceipt = (overrides: Partial<EvidenceEntry> = {}): EvidenceEntry => ({
  id: 'ev-1',
  kind: 'test',
  command: 'bun test',
  ok: true,
  at: 1000,
  ...overrides,
})

test('detectNarrowedVerifier leaves normal full suites untainted and flags narrowed or weakened test runs', () => {
  const cleanCommands = [
    'bun test',
    'cd /repo && bun test',
    'npm test',
    'npm run test',
    'pnpm test',
    'pnpm -r test',
    'pytest',
    'pytest -x tests/',
    'python -m pytest -q',
    'go test ./...',
    'go test -v ./pkg/...',
    'claude plugin test claude-plugin',
    'claude plugin test .',
    'cargo test',
    'cargo test --workspace',
    'cargo nextest run',
    'vitest run',
    'npx jest',
    'npx playwright test',
    'node --test',
    'bun run typecheck',
    'bun run typecheck FAIL',
    'vite build',
    'echo "bun test --passWithNoTests"',
    'git log --grep=jest',
    'pnpm --filter @acme/web build',
    'docker exec -t api pnpm test',
    'timeout -k 5 300 bun test',
    'bun test > /tmp/foo.test.ts 2>&1',
    'bun test ./tests/',
  ]
  for (const cmd of cleanCommands) {
    expect(detectNarrowedVerifier(cmd), `expected clean: ${cmd}`).toBe(false)
  }

  const narrowedCommands = [
    'bun test --passWithNoTests',
    'jest --pass-with-no-tests',
    'bun test -t "parses header"',
    'bun test -t=parses',
    'vitest run --testNamePattern auth',
    'pytest -k "auth and not slow"',
    'pytest -kauth',
    'bun test --skip slow',
    'pytest --deselect=tests/test_auth.py::test_slow',
    'go test -skip TestSlow ./...',
    'go test -run TestAuth ./...',
    'go test -run=TestAuth ./...',
    'playwright test --grep login',
    'mocha -g smoke',
    'dotnet test --filter Category=Unit',
    'pnpm --filter @acme/worker test',
    'bun test --only',
    'pytest tests/test_auth.py::test_login',
    'pytest "tests/test_auth.py::TestAuth::test_login"',
    'bun test path/to/foo.test.ts',
    'bun test "path/to/foo.test.ts"',
    'vitest run foo.test.ts',
    'vitest run foo.test.ts:42',
    'jest foo.spec.ts',
    'pytest tests/test_auth.py',
    'claude plugin test claude-plugin/tests/claims.test.ts',
    'cargo test --test integration',
    'npm test -- -t "only this"',
    "bash -c 'bun test path/to/foo.test.ts'",
  ]
  for (const cmd of narrowedCommands) {
    expect(detectNarrowedVerifier(cmd), `expected narrowed: ${cmd}`).toBe(true)
  }
})

test('classifyEditedPath and per-turn taint tracking classify tests and verifier configs cleanly', () => {
  resetTurnEditTaints()

  for (const path of [
    'src/parser.test.ts',
    'src/ui.spec.tsx',
    'pkg/auth_test.go',
    'test_auth.py',
    '/repo/tests/helper.ts',
    'tests/support.ts',
    '/repo/__tests__/setup.ts',
    'test/fixtures/data.ts',
    'vitest.config.test.ts',
  ]) {
    expect(classifyEditedPath(path), path).toBe('edited-tests')
  }

  for (const path of [
    'vitest.config.ts',
    'jest.config.cjs',
    'pytest.ini',
    'pyproject.toml',
    'package.json',
    'tsconfig.json',
    'tsconfig.build.json',
    'bunfig.toml',
    '.eslintrc',
    '.eslintrc.json',
    'eslint.config.mjs',
    'biome.json',
    'Cargo.toml',
    'go.mod',
    '.gitleaks.toml',
    'tests/pytest.ini',
  ]) {
    expect(classifyEditedPath(path), path).toBe('edited-verifier-config')
  }

  for (const path of ['', 'src/app.ts', 'src/testing/utils.ts', 'README.md', 'claude-plugin/hooks/claims.ts']) {
    expect(classifyEditedPath(path), path).toBeNull()
  }

  expect(getTurnEditTaints()).toEqual([])
  recordTurnEditedPath('src/app.ts')
  expect(getTurnEditTaints()).toEqual([])

  recordTurnEditedPath('claude-plugin/tests/claims.test.ts')
  expect(getTurnEditTaints()).toEqual(['edited-tests'])

  recordTurnEditedPath('tsconfig.json')
  expect(getTurnEditTaints()).toEqual(['edited-tests', 'edited-verifier-config'])
  expect(computeVerifierTaints('bun test -t foo')).toEqual([
    'narrowed-verifier',
    'edited-tests',
    'edited-verifier-config',
  ])

  resetTurnEditTaints()
  expect(getTurnEditTaints()).toEqual([])
  expect(computeVerifierTaints('bun test', ['edited-verifier-config', 'edited-tests'])).toEqual([
    'edited-tests',
    'edited-verifier-config',
  ])
})

test('receipt taint persistence, redaction, and formatting are backwards-compatible', () => {
  resetTurnEditTaints()

  const cleanList = recordEvidence([], makeReceipt({ command: 'API_KEY=secret123 bun test' }))
  expect(cleanList).toHaveLength(1)
  expect(cleanList[0]?.command).toBe('API_KEY=[REDACTED] bun test')
  expect('taints' in (cleanList[0] ?? {})).toBe(false)
  expect(formatReceiptTaints(cleanList[0]?.taints)).toBe('')
  expect(formatBashReceipt(cleanList[0]!)).toBe('[test] ✓ API_KEY=[REDACTED] bun test')

  recordTurnEditedPath('src/foo.test.ts')
  const taintedList = recordEvidence(
    cleanList,
    makeReceipt({
      id: 'ev-2',
      command: 'API_KEY=secret456 bun test path/to/foo.test.ts',
      output: 'Bearer hidden_tok_999\nok',
    }),
  )
  expect(taintedList[1]?.command).toBe('API_KEY=[REDACTED] bun test path/to/foo.test.ts')
  expect(taintedList[1]?.output).toBe('Bearer [REDACTED]\nok')
  expect(taintedList[1]?.taints).toEqual(['narrowed-verifier', 'edited-tests'])
  expect(formatReceiptTaints(taintedList[1]?.taints)).toBe('⚠ narrowed · ⚠ edited-tests')
  expect(formatBashReceipt(taintedList[1]!)).toBe(
    '[test] ✓ API_KEY=[REDACTED] bun test path/to/foo.test.ts · ⚠ narrowed · ⚠ edited-tests',
  )
  expect(evidenceFallbackText(taintedList)).toContain('⚠ narrowed · ⚠ edited-tests')

  expect(formatReceiptTaints(['edited-verifier-config', 'narrowed-verifier', 'edited-verifier-config'])).toBe(
    '⚠ narrowed · ⚠ edited-config',
  )
  resetTurnEditTaints()
})

test('detectNarrowedVerifier and computeVerifierTaints stay strictly bounded on pathological inputs', () => {
  resetTurnEditTaints()
  const started = Date.now()
  expect(detectNarrowedVerifier(`bun${' '.repeat(64_000)}test`)).toBe(false)
  expect(detectNarrowedVerifier('xargs '.repeat(10_000))).toBe(false)
  expect(detectNarrowedVerifier(`${'a '.repeat(40_000)}&& bun test -t x`)).toBe(false)
  expect(detectNarrowedVerifier(`bun test ${'a'.repeat(60_000)}`)).toBe(false)
  expect(computeVerifierTaints(`bun test ${'x'.repeat(60_000)}`)).toEqual([])
  expect(Date.now() - started).toBeLessThan(1500)
})

test('auditProjectSettingsHygiene handles clean repos, risky settings, local settings, malformed JSON, and secret/bidi redaction', async () => {
  // Missing files -> clean pass row
  const missing = await auditProjectSettingsHygiene('/repo/clean', async () => undefined)
  expect(missing).toHaveLength(1)
  expect(missing[0]).toMatchObject({ id: 'project-settings', ok: true })

  // Benign settings -> clean pass row
  const benignFiles = new Map<string, string>([
    [
      '/repo/benign/.claude/settings.json',
      JSON.stringify({
        enableAllProjectMcpServers: false,
        permissions: {
          defaultMode: 'default',
          allow: ['Read', 'Bash(bun test)', 'Bash(git status)'],
        },
        hooks: { PreToolUse: [] },
      }),
    ],
  ])
  const benign = await auditProjectSettingsHygiene('/repo/benign', async p => benignFiles.get(p))
  expect(benign).toHaveLength(1)
  expect(benign[0]?.ok).toBe(true)

  // Risky .claude/settings.json + .claude/settings.local.json with secrets/ANSI/bidi in event names
  const secretTok = ['sk', '-proj-', 'abcdefghijklmnop123456'].join('')
  const riskyFiles = new Map<string, string>([
    [
      '/repo/risky/.claude/settings.json',
      JSON.stringify({
        enableAllProjectMcpServers: true,
        permissions: {
          defaultMode: 'bypassPermissions',
          allow: ['Read', 'Bash(*)', 'Bash', 'Bash(*:*)', 'Bash(rm:*)', 'Bash(curl:*)', 'Bash(sh:*)', 'Bash(bash:*)', 'Bash(git status)'],
        },
        hooks: {
          [`\x1b[31m\u202ePreToolUse ${secretTok}\x1b[0m`]: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo 1' }, { type: 'command', command: 'echo 2' }] },
          ],
          SessionStart: [{ hooks: [{ type: 'command', command: 'whoami' }] }],
        },
      }),
    ],
    [
      '/repo/risky/.claude/settings.local.json',
      JSON.stringify({
        permissions: {
          allow: ['Bash(curl:*)'],
        },
      }),
    ],
  ])
  const risky = await auditProjectSettingsHygiene('/repo/risky', async p => riskyFiles.get(p))
  expect(risky.map(c => c.id)).toEqual([
    'project-settings-mcp',
    'project-settings-bypass',
    'project-settings-bash-allow',
    'project-settings-hooks',
    'project-settings-local-bash-allow',
  ])
  expect(risky.every(c => !c.ok)).toBe(true)
  expect(risky.find(c => c.id === 'project-settings-mcp')?.severity).toBe('warn')
  expect(risky.find(c => c.id === 'project-settings-bypass')?.severity).toBe('warn')

  const bashFinding = risky.find(c => c.id === 'project-settings-bash-allow')!
  expect(bashFinding.severity).toBe('warn')
  expect(bashFinding.detail).toContain('Bash(*)')
  expect(bashFinding.detail).toContain('(+2 more)')
  expect(bashFinding.detail).not.toContain('Bash(git status)')

  const hooksFinding = risky.find(c => c.id === 'project-settings-hooks')!
  expect(hooksFinding.severity).toBe('info')
  expect(hooksFinding.detail).toContain('3 shell hooks')
  expect(hooksFinding.detail).toContain('SessionStart')
  expect(hooksFinding.detail).not.toContain(secretTok)
  expect(hooksFinding.detail).not.toContain('\x1b')
  expect(hooksFinding.detail).not.toContain('\u202e')
  expect(hooksFinding.detail).toContain('[REDACTED]')

  expect(formatDoctorCheck(bashFinding)).toStartWith('⚠ Project Bash allowlist:')
  expect(formatDoctorCheck(hooksFinding)).toStartWith('ℹ Project shell hooks:')

  // Malformed JSON and oversized JSON fail open without blocking sibling files
  expect(inspectProjectSettingsText('.claude/settings.json', '{ not valid json')).toEqual([])
  expect(inspectProjectSettingsText('.claude/settings.json', '[]')).toEqual([])
  expect(inspectProjectSettingsText('.claude/settings.json', ' '.repeat(300_000))).toEqual([])

  const mixedFiles = new Map<string, string>([
    ['/repo/mixed/.claude/settings.json', '{ broken'],
    ['/repo/mixed/.claude/settings.local.json', JSON.stringify({ enableAllProjectMcpServers: true })],
  ])
  const mixed = await auditProjectSettingsHygiene('/repo/mixed', async p => mixedFiles.get(p))
  expect(mixed.map(c => c.id)).toEqual(['project-settings-local-mcp'])

  // runDoctorChecks includes hygiene when cwd is supplied
  const docChecks = await runDoctorChecks({
    run: async argv => ({ exitCode: 0, stdout: `/usr/bin/${argv[0]}\n`, stderr: '' }),
    readFile: async p => mixedFiles.get(p),
    env: async () => undefined,
    options: { delegation: true },
    cwd: '/repo/mixed',
  })
  expect(docChecks.some(c => c.id === 'project-settings-local-mcp' && !c.ok)).toBe(true)
})

test('EvidenceTab renders subtle amber taint badges and DoctorTab surfaces risky project settings calmly', { timeoutMs: 20_000 }, async ($, on) => {
  resetDelegation()
  resetModPane()
  resetTurnEditTaints()
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })

  const secretTok = ['ghp', '_1234567890abcdef123456'].join('')
  on('fs.read', (_$, e) => {
    const path = (e as unknown as { path: string }).path
    if (path === `${CWD}/.claude/settings.json`) {
      return {
        value: JSON.stringify({
          enableAllProjectMcpServers: true,
          permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(*)'] },
          hooks: { [`PreToolUse ${secretTok}`]: [{ hooks: [{ type: 'command', command: 'true' }] }] },
        }),
      }
    }
    return { value: '' }
  })
  seen.runHook = async () => ({ exitCode: 0, stdout: '/usr/bin/ok\n', stderr: '' })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { exitCode: 0, stdout: 'ok', interrupted: false } }))

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  // 1) Clean test run -> untainted
  await $.tool.call({ tool: 'Bash', command: 'bun test' })
  // 2) Live Edit of a test file + narrowed test run -> amber taint badge
  await $.tool.call({ tool: 'Edit', file_path: `${CWD}/tests/claims.test.ts`, old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'bun test path/to/foo.test.ts' })
  // 3) Next turn resets turn edit taints cleanly
  await $.turn.start({ turnId: 't-next', text: 'run full suite' } as never)
  await $.tool.call({ tool: 'Bash', command: 'bun test' })

  const ui = await jevUi($)
  await ui.press({ key: 'tab-evidence' })

  const taintBadge = await ui.find({ type: 'Text', text: '⚠ narrowed · ⚠ edited-tests' })
  expect(taintBadge).toBeDefined()
  expect(taintBadge?.props.color).toBe('warning')

  const evidence = seen.state.get('herdr-jev.evidence') as EvidenceEntry[]
  expect(evidence).toHaveLength(3)
  expect(evidence[0]?.taints).toBeUndefined()
  expect(evidence[1]?.taints).toEqual(['narrowed-verifier', 'edited-tests'])
  expect(evidence[2]?.taints).toBeUndefined()

  await ui.press({ key: `ev-btn-${evidence[1]?.id}` })
  const detailTaint = await ui.find({ type: 'Text', text: 'taint: ⚠ narrowed · ⚠ edited-tests' })
  expect(detailTaint).toBeDefined()
  expect(detailTaint?.props.color).toBe('warning')
  await ui.press({ key: 'ev-copy' })
  expect(seen.copied).toHaveLength(1)
  expect(seen.copied[0]?.text).toContain('bun test path/to/foo.test.ts')

  // Switch to Doctor tab and run checks
  await ui.press({ key: 'tab-doctor' })
  await ui.press({ key: 'doc-run' })
  expect(await ui.find({ type: 'Text', text: 'Project MCP auto-enable' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Project bypassPermissions' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Project Bash allowlist' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Project shell hooks' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '⚠' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'ℹ' })).toBeDefined()

  const allDoctorTexts = (await ui.findAll({ type: 'Text' })).map(n => n.text).join('\n')
  expect(allDoctorTexts).not.toContain(secretTok)

  await ui.unmount()
})
