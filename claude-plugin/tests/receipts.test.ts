import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import {
  evidenceSummaryBadges,
  formatAgentFinishReceipt,
  formatAgentStartReceipt,
  formatBashReceipt,
  latestByKind,
  recordEvidence,
  redactSecrets,
} from '../hooks/receipts'
import type { EvidenceEntry } from '../types'
import { BAND_PROPS, CWD, wire } from './support'

const entry = (overrides: Partial<EvidenceEntry> = {}): EvidenceEntry => ({
  id: 'ev-1',
  kind: 'test',
  command: 'bun test',
  ok: true,
  at: 1000,
  ...overrides,
})

test('redactSecrets masks tokens, keys, passwords, Bearer headers and URL credentials', () => {
  const bearerHeader = ['curl -H "', 'Auth', 'orization: ', 'Bea', 'rer ', 'secret-tok-12345" https://api.example.com'].join('')
  const bearerTok = ['Bea', 'rer ', 'my-secret-token-value'].join('')
  const urlWithCreds = ['git clone https://alice', ':', 'pass123@github.com/org/repo.git'].join('')
  const openAiCmd = ['OPENAI_API', '_KEY=', 'sk', '-proj-', 'abcdefghijklmnop123456 bun test'].join('')
  const anthropicCmd = ['ANTHROPIC', '_KEY=', 'sk', '-ant-', 'api03-secretvalue123'].join('')
  const ghCmd = ['GH_', 'TOKEN=', 'ghp', '_1234567890abcdef123456 gh pr checks'].join('')
  const flagCmd = ['cli --pass', 'word="my secret" --to', 'ken abcdef123'].join('')
  const jsonPayload = ['{"api_', 'key":"val-123","pass', 'word":"pw"}'].join('')

  expect(redactSecrets(bearerHeader)).toBe('curl -H "Authorization: [REDACTED]" https://api.example.com')
  expect(redactSecrets(bearerTok)).toBe('Bearer [REDACTED]')
  expect(redactSecrets(urlWithCreds)).toBe('git clone https://***:***@github.com/org/repo.git')
  expect(redactSecrets('curl https://x-access-token@github.com/org/repo')).toBe(
    'curl https://***@github.com/org/repo',
  )
  expect(redactSecrets(openAiCmd)).toBe('OPENAI_API_KEY=[REDACTED] bun test')
  expect(redactSecrets(anthropicCmd)).toBe('ANTHROPIC_KEY=[REDACTED]')
  expect(redactSecrets(ghCmd)).toBe('GH_TOKEN=[REDACTED] gh pr checks')
  expect(redactSecrets(flagCmd)).toBe('cli --password=[REDACTED] --token [REDACTED]')
  expect(redactSecrets(jsonPayload)).toBe('{"api_key":[REDACTED],"password":[REDACTED]}')
  expect(redactSecrets('bun test && bun run typecheck')).toBe('bun test && bun run typecheck')
})

test('redactSecrets masks PEM private keys (LF, CRLF, truncated), provider tokens, JWTs, URL credentials and multi-line quoted values', () => {
  const pemLf = [
    'prefix\n',
    '-----BEGIN ',
    'RSA PRIVATE KEY-----\n',
    'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0\n',
    '-----END ',
    'RSA PRIVATE KEY-----\nsuffix',
  ].join('')
  expect(redactSecrets(pemLf)).toBe('prefix\n[REDACTED]\nsuffix')

  const pemCrlf = [
    '-----BEGIN ',
    'EC PRIVATE KEY-----\r\n',
    'MHcCAQEEI1234567890abcdef1234567890\r\n',
    '-----END ',
    'EC PRIVATE KEY-----',
  ].join('')
  expect(redactSecrets(pemCrlf)).toBe('[REDACTED]')

  const pemTruncatedCrlf = [
    'key:\r\n',
    '-----BEGIN ',
    'OPENSSH PRIVATE KEY-----\r\n',
    'Proc-Type: 4,ENCRYPTED\r\n',
    'DEK-Info: AES-128-CBC,0123456789ABCDEF\r\n\r\n',
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ==\r\n',
    'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn\r\n',
    'All checks passed',
  ].join('')
  expect(redactSecrets(pemTruncatedCrlf)).toBe('key:\r\n[REDACTED]\r\nAll checks passed')

  const pemTruncatedEof = ['-----BEGIN ', 'ENCRYPTED PRIVATE KEY-----\r\n', 'MIIE'].join('')
  expect(redactSecrets(pemTruncatedEof)).toBe('[REDACTED]')

  const pemPgp = [
    '-----BEGIN ',
    'PGP PRIVATE KEY BLOCK-----\n',
    'lQOYBGV4YW1wbGUBCAD9aBcDeFgHiJkLmNoPqRsT\n',
    '-----END ',
    'PGP PRIVATE KEY BLOCK-----',
  ].join('')
  expect(redactSecrets(pemPgp)).toBe('[REDACTED]')

  const tokens = [
    ['AS', 'IA', 'IOSFODNN7EXAMPLE'].join(''),
    ['AB', 'IA', 'IOSFODNN7EXAMPLE'].join(''),
    ['AC', 'CA', 'IOSFODNN7EXAMPLE'].join(''),
    ['hf', '_', 'aBcDeFgHiJkLmNoPqRsT'].join(''),
    ['gho', '_', '1234567890abcdef'].join(''),
    ['ghu', '_', '1234567890abcdef'].join(''),
    ['ghs', '_', '1234567890abcdef'].join(''),
    ['ghr', '_', '1234567890abcdef'].join(''),
    ['github_', 'pat_', '11ABCDEFG_1234567890abcd'].join(''),
    ['glp', 'at-', 'abcd1234efgh5678'].join(''),
    ['xox', 'p-', '1234567890-abcdef'].join(''),
    ['xox', 'a-', '1234567890-abcdef'].join(''),
    ['xox', 'r-', '1234567890-abcdef'].join(''),
    ['xox', 's-', '1234567890-abcdef'].join(''),
    ['AIz', 'a', 'SyA1234567890abcdefghijk'].join(''),
    ['npm', '_', '1234567890abcdef1234'].join(''),
    ['pyp', 'i-', 'AgEIcHlwaS5vcmc1234567890'].join(''),
    ['eyJ', 'hbGciOiJub25lIn0', '.', 'eyJ', 'zdWIiOiIxMjM0In0', '.', 'c2lnbmF0dXJlMTIz'].join(''),
    ['eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyI', 'xIjoiYWJjZGVmIn0', '.', 'c2lnMTIzNDU2Nzg'].join(''),
  ]
  for (const tok of tokens) {
    const out = redactSecrets(`leak ${tok} end`)
    expect(out).toBe('leak [REDACTED] end')
  }

  const emptyUserUrl = ['https://', ':', 'secret-pass@api.example.com/hook'].join('')
  expect(redactSecrets(emptyUserUrl)).toBe('https://***:***@api.example.com/hook')

  const multiDouble = ['SE', 'CRET="first-line-secret\nsecond-line-secret" ok'].join('')
  expect(redactSecrets(multiDouble)).toBe('SECRET=[REDACTED] ok')

  const multiSingleCrlf = ['PRIVATE_', "KEY='line-one-secret\r\nline-two-secret' ok"].join('')
  expect(redactSecrets(multiSingleCrlf)).toBe('PRIVATE_KEY=[REDACTED] ok')

  const multiFlag = ['cli --sec', 'ret "flag-line-1\nflag-line-2" run'].join('')
  expect(redactSecrets(multiFlag)).toBe('cli --secret [REDACTED] run')
})

test('formatAgentFinishReceipt redacts full multi-line text before selecting firstNonEmptyLine', () => {
  const multiQuoted = ['SE', 'CRET="first-line-secret\nsecond-line-secret"\nAll done'].join('')
  const outQuoted = formatAgentFinishReceipt('Ada', true, 5000, 1, 500, multiQuoted)
  expect(outQuoted).toBe('✓ Ada · 5s · 1 tool · 500 tok · SECRET=[REDACTED]')
  expect(outQuoted).not.toContain('first-line-secret')

  const pemOutput = [
    '\r\n',
    '-----BEGIN ',
    'RSA PRIVATE KEY-----\r\n',
    'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn\r\n',
    '-----END ',
    'RSA PRIVATE KEY-----\r\n',
    'All done',
  ].join('')
  const outPem = formatAgentFinishReceipt('Ada', true, 5000, 1, 500, pemOutput)
  expect(outPem).toBe('✓ Ada · 5s · 1 tool · 500 tok · [REDACTED]')
  expect(outPem).not.toContain('PRIVATE KEY')
  expect(outPem).not.toContain('MIIEpAIBAAKCAQEA')
})

test('redactSecrets strips ANSI escapes before matching and avoids quadratic ReDoS on 50KB input', () => {
  const ansiSk = ['\x1b[31m', 'sk', '-proj-', '\x1b[0m', 'abcdefghijklmnop123456'].join('')
  expect(redactSecrets(`token ${ansiSk} ok`)).toBe('token [REDACTED] ok')

  const ansiKv = ['\x1b[31mAPI', '_KEY\x1b[0m=\x1b[32mmy-ansi-secret-999\x1b[0m done'].join('')
  expect(redactSecrets(ansiKv)).toBe('API_KEY=[REDACTED] done')

  const ansiPem = [
    '\x1b[33m-----BEGIN ',
    'RSA PRIVATE KEY-----\x1b[0m\n',
    'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn\n',
    '\x1b[33m-----END ',
    'RSA PRIVATE KEY-----\x1b[0m',
  ].join('')
  expect(redactSecrets(ansiPem)).toBe('[REDACTED]')

  const noScheme = 'a'.repeat(50_000)
  const t0 = performance.now()
  expect(redactSecrets(noScheme)).toBe(noScheme)
  expect(performance.now() - t0).toBeLessThan(200)

  const longUrlNoAt = `https://${'a'.repeat(50_000)}`
  const t1 = performance.now()
  expect(redactSecrets(longUrlNoAt)).toBe(longUrlNoAt)
  expect(performance.now() - t1).toBeLessThan(200)
})

test('recordEvidence redacts commands and outputs and caps at max entries', () => {
  let list: EvidenceEntry[] = []
  for (let i = 1; i <= 5; i += 1) {
    list = recordEvidence(
      list,
      entry({
        id: `ev-${i}`,
        command: `TOKEN=tok_${i}_secret bun test`,
        output: `Bearer output_secret_${i}`,
        at: i * 100,
      }),
      3,
    )
  }
  expect(list).toHaveLength(3)
  expect(list.map(e => e.id)).toEqual(['ev-3', 'ev-4', 'ev-5'])
  expect(list[0]?.command).toBe('TOKEN=[REDACTED] bun test')
  expect(list[0]?.output).toBe('Bearer [REDACTED]')
})

test('latestByKind and evidenceSummaryBadges track newest entries per kind', () => {
  const list = [
    entry({ id: '1', kind: 'test', ok: false, at: 1 }),
    entry({ id: '2', kind: 'lint', checks: ['lint', 'test'], ok: true, at: 2 }),
    entry({ id: '3', kind: 'build', ok: false, at: 3 }),
  ]
  const latest = latestByKind(list)
  expect(latest.test?.id).toBe('2')
  expect(latest.lint?.id).toBe('2')
  expect(latest.build?.id).toBe('3')
  expect(latest.ci).toBeUndefined()
  expect(evidenceSummaryBadges(list)).toBe('test ✓ · lint ✓ · build ✗')
  expect(evidenceSummaryBadges([])).toBeNull()
})

test('receipt formatters produce concise redacted single-line receipts', () => {
  expect(formatBashReceipt(entry({ command: 'API_KEY=secret123 bun test', durationMs: 2500 }))).toBe(
    '[test] ✓ API_KEY=[REDACTED] bun test (2s)',
  )
  expect(formatBashReceipt(entry({ kind: 'lint', ok: false, exitCode: 2, command: 'bun run typecheck' }))).toBe(
    '[lint] ✗ bun run typecheck (exit 2)',
  )
  expect(formatBashReceipt(entry({ kind: 'build', ok: false, isInterrupted: true, command: 'vite build' }))).toBe(
    '[build] ✗ vite build (interrupted)',
  )
  expect(formatAgentStartReceipt('Ada', 'claude', 'claude-haiku-4-5-20251001', 'TOKEN=abc Fix parser')).toBe(
    '▶ Ada (claude/haiku-4-5) · TOKEN=[REDACTED] Fix parser',
  )
  expect(formatAgentFinishReceipt('Ada', true, 12_000, 4, 2400, 'Bearer secret123\nAll done')).toBe(
    '✓ Ada · 12s · 4 tools · 2.4k tok · Bearer [REDACTED]',
  )
  expect(formatAgentFinishReceipt('Bo', false, 500, 0, 0, 'error')).toBe('✗ Bo · 0s · error')
})

test('bash verification receipts record redacted evidence, log to transcript and enrich turn card', { options: { agentReceipts: true, bashReceipts: true }, timeoutMs: 20_000 }, async ($, on) => {
  on('tool.call', { tool: 'Bash' }, (_$, e) => {
    const cmd = String((e as { command?: unknown }).command ?? '')
    if (cmd.includes('FAIL')) return { result: { exitCode: 1, stderr: 'Bearer leaked_in_err', interrupted: false }, isError: true }
    return { result: { exitCode: 0, stdout: 'ok', interrupted: false } }
  })
  const seen = wire(on)
  on('turn.step', async function* (_$, e) {
    const usage = { model: 'sonnet', input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'done', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  mock.env(on, { HOME: '/home/user' })

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 't-1', text: 'run checks' } as never)
  await $.tool.call({ tool: 'Bash', command: 'ls -la' })
  await $.tool.call({ tool: 'Bash', command: 'API_KEY=secret99 bun test' })
  await $.tool.call({ tool: 'Bash', command: 'bun run typecheck FAIL' })
  await $.agent.spawn({ prompt: 'inspect logs', description: 'Log reader', subagentType: 'Explore' } as never)
  await $.turn.complete({ agentId: 'agent-1', answer: 'Found 0 errors', durationMs: 20, isAborted: false, turnId: 't-a1', reason: 'answer' } as never)
  const mainStream = $.turn.step({ turnId: 't-1', index: 0, model: 'sonnet', messageCount: 1 })
  for (;;) {
    const step = await mainStream.next()
    if (step.done) break
  }
  await $.turn.complete({ answer: 'done', durationMs: 30, isAborted: false, turnId: 't-1', reason: 'answer' } as never)

  const evidence = seen.state.get('herdr-jev.evidence') as EvidenceEntry[]
  expect(evidence).toHaveLength(2)
  expect(evidence[0]?.kind).toBe('test')
  expect(evidence[0]?.command).toBe('API_KEY=[REDACTED] bun test')
  expect(evidence[0]?.ok).toBe(true)
  expect(evidence[1]?.kind).toBe('lint')
  expect(evidence[1]?.ok).toBe(false)
  expect(evidence[1]?.output).toBe('Bearer [REDACTED]')

  expect(seen.logs.some(l => l === '[test] ✓ API_KEY=[REDACTED] bun test')).toBe(true)
  expect(seen.logs.some(l => l.includes('[lint] ✗ bun run typecheck FAIL'))).toBe(true)
  expect(seen.logs.some(l => l.startsWith('▶ Log reader'))).toBe(true)
  expect(seen.logs.some(l => l.startsWith('✓ Log reader') && l.includes('Found 0 errors'))).toBe(true)

  const band = await $.ui.mount({
    plugin: 'herdr-jev',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: BAND_PROPS,
  })
  const btn = await band.find({ type: 'Button', key: 'turn-card-open' })
  expect(btn).toBeDefined()
  expect(btn?.props.label).toBe('Turn · tests ✓1 · 1 delegated · 1.5k tok · test ✓ · lint ✗')
  expect((await band.find({ type: 'Text', text: '✓1' }))?.props.color).toBe('success')
  expect(await band.find({ type: 'Text', text: /✗0/ })).toBeUndefined()
  expect((await band.find({ type: 'Text', text: 'test ✓' }))?.props.color).toBe('success')
  expect((await band.find({ type: 'Text', text: 'lint ✗' }))?.props.color).toBe('error')
  await band.unmount()
})

test('default bashReceipts=false and agentReceipts=false suppress chat logs while keeping evidence and turn card', { timeoutMs: 20_000 }, async ($, on) => {
  on('tool.call', { tool: 'Bash' }, () => ({ result: { exitCode: 0, stdout: 'ok', interrupted: false } }))
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 't-1', text: 'run checks' } as never)
  await $.tool.call({ tool: 'Bash', command: 'bun test' })
  await $.agent.spawn({ prompt: 'inspect logs', description: 'Log reader', subagentType: 'Explore' } as never)
  await $.turn.complete({ agentId: 'agent-1', answer: 'Found 0 errors', durationMs: 20, isAborted: false, turnId: 't-a1', reason: 'answer' } as never)

  const evidence = seen.state.get('herdr-jev.evidence') as EvidenceEntry[]
  expect(evidence).toHaveLength(1)
  expect(evidence[0]?.kind).toBe('test')
  expect(evidence[0]?.command).toBe('bun test')
  expect(seen.logs.some(l => l === '[test] ✓ bun test')).toBe(false)
  expect(seen.logs.some(l => l.startsWith('▶ Log reader'))).toBe(false)
  expect(seen.logs.some(l => l.startsWith('✓ Log reader'))).toBe(false)
})

test('explicit bashReceipts=true logs bash verification lines while agentReceipts=false suppresses subagent logs', { options: { bashReceipts: true }, timeoutMs: 20_000 }, async ($, on) => {
  on('tool.call', { tool: 'Bash' }, () => ({ result: { exitCode: 0, stdout: 'ok', interrupted: false } }))
  const seen = wire(on)
  mock.env(on, { HOME: '/home/user' })

  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 't-1', text: 'run checks' } as never)
  await $.tool.call({ tool: 'Bash', command: 'bun test' })
  await $.agent.spawn({ prompt: 'inspect logs', description: 'Log reader', subagentType: 'Explore' } as never)
  await $.turn.complete({ agentId: 'agent-1', answer: 'Found 0 errors', durationMs: 20, isAborted: false, turnId: 't-a1', reason: 'answer' } as never)

  expect(seen.logs.some(l => l === '[test] ✓ bun test')).toBe(true)
  expect(seen.logs.some(l => l.startsWith('▶ Log reader'))).toBe(false)
  expect(seen.logs.some(l => l.startsWith('✓ Log reader'))).toBe(false)
})
