import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { resetDelegation } from '../hooks/delegation'
import { approve, whereFor } from '../hooks/improve-core'
import type { Ports } from '../hooks/improve-core'
import { resetModPane } from '../hooks/mod-pane'
import { resetOdd } from '../hooks/odd'
import { CWD, PANE_PROPS, wire } from './support'

const HOME = '/home/user'
const STATE = `${HOME}/.local/state/herdr-jev`
const DAY = 86400
const fail = (ts: number, cwd: string) =>
  JSON.stringify({ ts: String(ts), tool: 'Bash', input: "{'command': 'ssh app-prod uptime'}", error: 'Exit code 1\nssh: connect to host x port 22: Connection timed out', project: 'acme', cwd })
const FAILED = [fail(1_700_000_000, '/a'), fail(1_700_000_100, '/a'), fail(1_700_000_000 + DAY, '/b')].join('\n')

function world(on: On, files: Record<string, string>) {
  const fs = new Map(Object.entries(files))
  const seen = wire(on)
  mock.env(on, { HOME })
  on('fs.read', (_$, e) => {
    const text = fs.get(e.path)
    if (text === undefined) throw new Error('ENOENT')
    return { value: text } as never
  })
  on('fs.write', (_$, e) => {
    fs.set(e.path, e.text)
    return { value: undefined } as never
  })
  on('fs.list', (_$, e) => {
    const names = [...fs.keys()].filter(p => p.startsWith(`${e.path}/`) && !p.slice(e.path!.length + 1).includes('/')).map(p => p.slice(e.path!.length + 1))
    if (names.length === 0) throw new Error('ENOENT')
    return { value: names.map(name => ({ name, kind: 'file', size: 0, mtimeMs: 1, isLink: false })) } as never
  })
  on('tool.call', { tool: 'Agent' }, () => ({ result: 'ok' }) as never)
  seen.runHook = async (argv, init) => {
    if (argv[0] === 'rm') fs.delete(argv[2] as string)
    if (argv[0] === 'mv') {
      fs.set(argv[3] as string, fs.get(argv[2] as string) as string)
      fs.delete(argv[2] as string)
    }
    if (argv[0] === 'tee') fs.set(argv[2] as string, (fs.get(argv[2] as string) ?? '') + String(init?.stdin ?? ''))
    if (argv[0] === 'sh' && argv[1] === '-c' && typeof argv[2] === 'string' && argv[2].includes('cat >> "$2"') && typeof argv[5] === 'string') {
      fs.set(argv[5], (fs.get(argv[5]) ?? '') + String(init?.stdin ?? ''))
    }
    return argv[0] === 'git' ? undefined : { exitCode: 0, stdout: '', stderr: '' }
  }
  return { fs, seen }
}
const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
const pane = ($: Engine) => $.ui.mount({ plugin: 'herdr-jev', surface: 'terminal', component: 'Pane', requestId: 'jev', props: { ...PANE_PROPS, title: 'Jev' } })
const reset = () => {
  resetOdd()
  resetModPane()
  resetDelegation()
}
const pending = (fs: Map<string, string>) => [...fs.keys()].filter(k => /\/proposals\/p-[0-9a-f]+\.json$/.test(k))

test('improve: flag off mines nothing', { options: { improve: false } }, async ($, on) => {
  reset()
  const w = world(on, { [`${HOME}/.claude/failed-attempts.jsonl`]: FAILED })
  await start($)
  expect(pending(w.fs)).toEqual([])
})

test('improve: one proposal, nothing applied until approve, then the file is written', { options: { improve: true } }, async ($, on) => {
  reset()
  const w = world(on, { [`${HOME}/.claude/failed-attempts.jsonl`]: FAILED })
  await start($)
  const [file] = pending(w.fs)
  expect(pending(w.fs).length).toBe(1)
  const id = file!.split('/').pop()!.slice(0, -5)
  const ui = await pane($)
  expect(await ui.find({ type: 'Text', text: /recover-/ })).toBeDefined()
  expect([...w.fs.keys()].some(k => k.includes('/runbooks/'))).toBe(false)
  await ui.press({ key: `df-${id}` })
  const code = await ui.find({ type: 'Code' })
  expect(code).toBeDefined()
  expect(code?.props.format).toBe('diff')
  expect(String(code?.props.source)).toContain('+++ ')
  await ui.press({ key: `ok-${id}` })
  expect([...w.fs.keys()].some(k => k.includes('/runbooks/recover-'))).toBe(true)
})

test('improve: approve finishes a proposal whose target was already written', { options: { improve: true } }, async ($, on) => {
  reset()
  const w = world(on, { [`${HOME}/.claude/failed-attempts.jsonl`]: FAILED })
  await start($)
  const [file] = pending(w.fs)
  const id = file!.split('/').pop()!.slice(0, -5)
  const proposal = JSON.parse(w.fs.get(file!)!) as { target: string; content: string }
  w.fs.set(proposal.target, proposal.content)
  const ui = await pane($)
  await ui.press({ key: `ok-${id}` })
  expect(JSON.parse(w.fs.get(file!)!).status).toBe('approved')
  expect(w.fs.get(proposal.target)).toBe(proposal.content)
})

test('improve: approve can be retried after the status write fails', async () => {
  const where = whereFor({}, HOME)
  const id = 'p-0123abcd'
  const file = `${where.state}/proposals/${id}.json`
  const content = 'name: recover-demo\nsteps: []\n'
  const files = new Map<string, string>([
    [
      file,
      JSON.stringify({
        id,
        kind: 'runbook',
        name: 'recover-demo',
        project: 'acme',
        pattern: 'p',
        count: 3,
        sessions: 2,
        evidence: [],
        target: '',
        content,
        diff: '',
        status: 'pending',
        createdAt: 1,
      }),
    ],
  ])
  let failStatus = true
  const ports: Ports = {
    read: async path => files.get(path),
    write: async (path, text) => {
      if (failStatus && path === file) {
        failStatus = false
        throw new Error('disk full')
      }
      files.set(path, text)
    },
    list: async () => [],
    run: async () => ({ code: 0, out: '' }),
  }
  let threw = false
  try {
    await approve(ports, where, id)
  } catch {
    threw = true
  }
  const target = `${where.harnessRoot}/runbooks/recover-demo.yml`
  expect(threw).toBe(true)
  expect(files.get(target)).toBe(content)
  expect(JSON.parse(files.get(file)!).status).toBe('pending')
  const retry = await approve(ports, where, id)
  expect(retry.ok).toBe(true)
  expect(JSON.parse(files.get(file)!).status).toBe('approved')
  expect(files.get(target)).toBe(content)
})

test('improve: reject quarantines', { options: { improve: true } }, async ($, on) => {
  reset()
  const w = world(on, { [`${HOME}/.claude/failed-attempts.jsonl`]: FAILED })
  await start($)
  const id = pending(w.fs)[0]!.split('/').pop()!.slice(0, -5)
  const ui = await pane($)
  await ui.press({ key: `no-${id}` })
  expect(w.fs.has(`${STATE}/proposals/quarantine/${id}.json`)).toBe(true)
  expect(pending(w.fs)).toEqual([])
})

test('router: external mode records a shadow decision with why; default harness mode does not', { options: { router: 'external' } }, async ($, on) => {
  reset()
  const w = world(on, {})
  await start($)
  await $.tool.call({ tool: 'Agent', tool_use_id: 'a1', subagent_type: 'general-purpose', description: 'find config', prompt: 'search the repo for the config loader' } as never)
  const log = w.fs.get(`${STATE}/route-shadow.jsonl`) ?? ''
  expect(log).toContain('"kind":"shadow"')
  expect(JSON.parse(log.trim().split('\n')[0]!).why.length).toBeGreaterThan(0)
  expect(w.seen.runs.some(argv => argv[0] === 'tee')).toBe(false)
  const shadowWrite = w.seen.runs.find(argv => argv[0] === 'sh' && argv[1] === '-c' && argv[5] === `${STATE}/route-shadow.jsonl`)
  expect(shadowWrite).toBeDefined()
  expect(shadowWrite![2]).toContain('umask 077')
  expect(shadowWrite![2]).toContain('chmod 700 "$1"')
  expect(shadowWrite![2]).toContain('chmod 600 "$2"')
})

test('router: default harness mode keeps the shadow off', { options: {} }, async ($, on) => {
  reset()
  const w = world(on, {})
  await start($)
  await $.tool.call({ tool: 'Agent', tool_use_id: 'a1', subagent_type: 'general-purpose', prompt: 'search the repo' } as never)
  expect(w.fs.has(`${STATE}/route-shadow.jsonl`)).toBe(false)
})

test('router: shadow log redacts secrets before writing to route-shadow.jsonl', { options: { router: 'external' } }, async ($, on) => {
  reset()
  const w = world(on, {})
  await start($)
  const skTok = ['sk', '-proj-', 'abcdefghijklmnop123456'].join('')
  const bearerTok = ['Bea', 'rer ', 'shadow-secret-tok-123'].join('')
  const urlCred = ['https://alice', ':', 'secretpw@api.example.com/v1'].join('')
  const pemBlock = ['-----BEGIN ', 'RSA PRIVATE KEY-----\r\n', 'MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn\r\n', '-----END ', 'RSA PRIVATE KEY-----'].join('')

  await $.tool.call({
    tool: 'Agent',
    tool_use_id: 'a2',
    subagent_type: 'general-purpose',
    description: `Check ${bearerTok} with ${skTok}`,
    prompt: `Fetch ${urlCred} using ${pemBlock}`,
  } as never)

  const log = w.fs.get(`${STATE}/route-shadow.jsonl`) ?? ''
  expect(log).toContain('[REDACTED]')
  expect(log).not.toContain('shadow-secret-tok-123')
  expect(log).not.toContain(skTok)
  expect(log).not.toContain('secretpw')
  expect(log).not.toContain('MIIEpAIBAAKCAQEA')
})

test('improve: failed attempts are redacted before mining proposals and state files use 0600', { options: { improve: true } }, async ($, on) => {
  reset()
  const skTok = ['sk', '-proj-', 'abcdefghijklmnop123456'].join('')
  const bearerTok = ['Bea', 'rer ', 'failed-attempt-secret-777'].join('')
  const urlCred = ['https://bob', ':', 'topsecret99@db.example.com/app'].join('')
  const pemBlock = ['-----BEGIN ', 'PRIVATE KEY-----\n', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAAS\n', '-----END ', 'PRIVATE KEY-----'].join('')
  const secretFail = (ts: number, cwd: string) =>
    JSON.stringify({
      ts: String(ts),
      tool: 'Bash',
      input: `{'command': 'API_KEY=${skTok} ssh app-prod uptime'}`,
      error: `Exit code 1\nssh: connect to host x port 22: Connection timed out ${bearerTok} ${urlCred}\n${pemBlock}`,
      project: 'acme',
      cwd,
    })
  const secretFailed = [secretFail(1_700_000_000, '/a'), secretFail(1_700_000_100, '/a'), secretFail(1_700_000_000 + DAY, '/b')].join('\n')
  const w = world(on, { [`${HOME}/.claude/failed-attempts.jsonl`]: secretFailed })
  await start($)

  const [proposalFile] = pending(w.fs)
  expect(proposalFile).toBeDefined()
  const proposalText = w.fs.get(proposalFile!) ?? ''
  expect(proposalText).toContain('[REDACTED]')
  expect(proposalText).not.toContain(skTok)
  expect(proposalText).not.toContain('failed-attempt-secret-777')
  expect(proposalText).not.toContain('topsecret99')
  expect(proposalText).not.toContain('MIIEvQIBADANBgkq')
  expect(w.seen.runs.some(argv => argv[0] === 'chmod' && argv[1] === '600' && argv[2] === proposalFile)).toBe(true)
})
