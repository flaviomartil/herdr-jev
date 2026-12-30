import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import {
  agentReason,
  AUTO_SWEEP_MAX_AGE_MS,
  AUTO_SWEEP_TERMINAL_AGE_MS,
  detectDomain,
  filterSkillListing,
  invokedSkill,
  isUsableCachedScope,
  listOption,
  parseRoute,
  parseSkillSelect,
  SCOPE_CACHE_TTL_MS,
  scopeCacheKey,
  shouldSweepAutoEntry,
  skillReason,
  sweepAutoStore,
  EMPTY_SCOPE,
} from '../hooks/scope'
import { BAND_PROPS, CWD, makePlan, PANE_PROPS, settle, wire } from './support'
import type { Seen } from './support'

const HEADER = 'The following skills are available for use with the Skill tool:'

const LISTING = [
  HEADER,
  '',
  '- tdd: Test driven development.',
  '- code-review: Review code changes.',
  '- repo-skill: Only for this repo.',
  '- demo-skill: Run a sample workflow.',
  'TRIGGER — read BEFORE opening the target file.',
  '- claude-api: Reference for the Claude API.',
  '- hookify:configure: Configure hooks',
  '- promote: Promote rules.',
].join('\n')

const NAMES = ['tdd', 'code-review', 'repo-skill', 'demo-skill', 'claude-api', 'hookify:configure', 'promote']

const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

function listed(text: string | null | undefined): string[] {
  return (text ?? '')
    .split('\n')
    .filter(line => line.startsWith('- '))
    .map(line => line.slice(2).split(': ')[0] ?? '')
}

async function listing($: Engine, text = LISTING): Promise<string | null> {
  const out = await $.prompt.attachment({ type: 'skill_listing', text, origin: { kind: 'engine' } } as never)
  return out.text
}

function ready(seen: Seen): void {
  seen.skills = [
    { name: 'repo-skill', source: 'projectSettings' },
    ...NAMES.filter(one => one !== 'repo-skill').map(name => ({ name, source: 'userSettings' })),
  ]
}

const offer = ($: Engine, agent: string, source = 'userSettings') =>
  $.agent.offer({ agent, description: '', source, provider: { plugin: 'engine', tier: 'core' } } as never)

test('filterSkillListing keeps what the predicate keeps byte for byte and ignores unknown formats', async () => {
  const out = filterSkillListing(LISTING, name => name === 'tdd' || name === 'claude-api')
  expect(out?.removed).toEqual(['code-review', 'repo-skill', 'demo-skill', 'hookify:configure', 'promote'])
  expect(out?.text).toContain('- tdd: Test driven development.')
  expect(out?.text).not.toContain('TRIGGER')
  expect(out?.text).not.toContain('code-review')
  const kept = filterSkillListing(LISTING, name => name !== 'repo-skill')
  expect(kept?.text).toContain('TRIGGER — read BEFORE opening the target file.\n- claude-api')
  expect(filterSkillListing('Something else entirely', () => false)).toBeNull()
  expect(filterSkillListing(`${HEADER}\nnothing`, () => false)).toBeNull()
})

test('skillReason ranks project, invoked, always, skill-select and route-turn', async () => {
  const state = { ...EMPTY_SCOPE, status: 'ready' as const, selected: ['tdd'], clis: ['sample-cli'], turn: ['refactor'], invoked: ['demo-skill'] }
  const ctx = { own: new Map([['repo-skill', 'project' as const]]), always: ['code-review'], state }
  expect(skillReason('repo-skill', ctx)).toBe('project')
  expect(skillReason('demo-skill', ctx)).toBe('invoked')
  expect(skillReason('code-review', ctx)).toBe('always')
  expect(skillReason('plug:code-review', ctx)).toBe('always')
  expect(skillReason('tdd', ctx)).toBe('skill-select')
  expect(skillReason('sample-cli', ctx)).toBe('skill-select')
  expect(skillReason('refactor', ctx)).toBe('route-turn')
  expect(skillReason('claude-api', ctx)).toBeNull()
})

test('agentReason keeps built-ins, harness agents, project agents and the allowlist', async () => {
  const always = ['software-engineer']
  expect(agentReason('Explore', 'built-in', always)).toBe('built-in')
  expect(agentReason('PlanChecker', 'userSettings', always)).toBe('built-in')
  expect(agentReason('herdr-jev:reviewer', 'plugin', always)).toBe('harness')
  expect(agentReason('mine', 'projectSettings', always)).toBe('project')
  expect(agentReason('software-engineer', 'userSettings', always)).toBe('always')
  expect(agentReason('unused-agent', 'userSettings', always)).toBeNull()
  expect(agentReason('extra-agent', 'userSettings', always)).toBeNull()
})

test('parsers and helpers read the CLI JSON, the slash command and the config lists', async () => {
  expect(parseSkillSelect({ selected: [{ name: 'a' }], cliSelected: [{ name: 'b' }], totalEligible: 74 })).toEqual({ skills: ['a'], clis: ['b'], total: 74 })
  expect(parseSkillSelect({ nope: 1 })).toBeNull()
  expect(parseRoute({ decision: { skill: 'tdd' } })).toBe('tdd')
  expect(parseRoute({ decision: { skill: null } })).toBeNull()
  expect(invokedSkill('/demo-skill make it')).toBe('demo-skill')
  expect(invokedSkill('  /ns:skill')).toBe('ns:skill')
  expect(invokedSkill('plain text /not')).toBeNull()
  expect(listOption('a, b\nc', ['x'])).toEqual(['a', 'b', 'c'])
  expect(listOption(undefined, ['x'])).toEqual(['x'])
})

test('enforce hides skills nothing selected, keeps project, always, selected and invoked ones', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  expect(seen.runs.some(argv => argv[0] === 'ai-harness' && argv[1] === 'skill-select' && argv.includes('--no-shadow-relevance'))).toBe(true)

  const names = listed(await listing($))
  expect(names).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])

  await $.prompt.submit({ text: '/demo-skill make a clip' } as never)
  await settle()
  expect(listed(await listing($))).toContain('demo-skill')
})

test('report mode hides nothing but still computes the receipt', { options: { scopeMode: 'report' } }, async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  expect(listed(await listing($))).toEqual(listed(LISTING))
  const ran = await $.command.run({ command: 'harness', args: 'scope', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect(ran.text).toBeUndefined()
  const log = seen.logs.find(line => line.startsWith('Scope · report'))
  expect(log).toContain('would hide 3')
  expect(log).toContain('project: repo-skill')
  expect(seen.logs.some(line => line.includes('hookify:configure'))).toBe(true)
})

test('off mode leaves everything alone', { options: { scopeMode: 'off' } }, async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  expect(seen.runs.some(argv => argv[1] === 'skill-select')).toBe(false)
  expect(await listing($)).toBe(LISTING)
  expect((await offer($, 'unused-agent')).isOffered).toBe(true)
})

test('a failing skill-select marks the scope partial and hides no skill', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  seen.failSelect = true
  await start($)
  await settle()
  expect(await listing($)).toBe(LISTING)
  expect(seen.state.get('herdr-jev.scope')).toMatchObject({ status: 'partial' })
  expect(seen.logs.some(line => line.includes('skill-select unavailable'))).toBe(true)
  expect(seen.logs.filter(line => line.includes('skill-select unavailable'))).toHaveLength(1)
  await listing($)
  expect(seen.logs.filter(line => line.includes('skill-select unavailable'))).toHaveLength(1)
})

test('an unknown listing format or unreadable project skills pass through with one note', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  expect(await listing($, 'A different listing\n- tdd: x')).toBe('A different listing\n- tdd: x')
  seen.failUsage = true
  expect(await listing($)).toBe(LISTING)
  expect(seen.logs.some(line => line.includes('unexpected format'))).toBe(true)
  expect(seen.logs.some(line => line.includes('could not tell project skills apart'))).toBe(true)
})

test('only engine listings are filtered', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  const out = await $.prompt.attachment({ type: 'skill_listing', text: LISTING, origin: { kind: 'plugin', name: 'x' } } as never)
  expect(out.text).toBe(LISTING)
  const other = await $.prompt.attachment({ type: 'todo_reminder', text: LISTING, origin: { kind: 'engine' } } as never)
  expect(other.text).toBe(LISTING)
})

test('route-turn adds its skill to the allowlist without blocking the prompt', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  seen.routeSkill = 'claude-api'
  await start($)
  await settle()
  expect(listed(await listing($))).not.toContain('claude-api')
  const out = await $.prompt.submit({ text: 'call the claude api' } as never)
  expect(out.text).toBe('call the claude api')
  await settle()
  expect(seen.runs.some(argv => argv[1] === 'route-turn')).toBe(true)
  expect(listed(await listing($))).toContain('claude-api')
})

test('harness_plan refreshes the selection with the objective as the query', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  seen.skillSelect = { selected: [{ name: 'claude-api' }], cliSelected: [], totalEligible: 74 }
  await makePlan($, { objective: 'Wire the Claude API client', tasks: [{ title: 'Add client' }] })
  await settle()
  const run = [...seen.runs].reverse().find(argv => argv[1] === 'skill-select')
  expect(run).toContain('Wire the Claude API client')
  expect(listed(await listing($))).toContain('claude-api')
  expect(listed(await listing($))).not.toContain('tdd')
})

test('a configured runbook is passed to skill-select', { options: { runbook: 'develop-typescript-javascript' } }, async ($, on) => {
  const seen = wire(on)
  await start($)
  await settle()
  const run = seen.runs.find(argv => argv[1] === 'skill-select')
  expect(run).toContain('--runbook')
  expect(run).toContain('develop-typescript-javascript')
})

test('agent.offer hides agents outside the allowlist in enforce and keeps them in report', async ($, on) => {
  wire(on)
  await start($)
  expect((await offer($, 'unused-agent')).isOffered).toBe(false)
  expect((await offer($, 'extra-agent')).isOffered).toBe(false)
  expect((await offer($, 'pr-review-toolkit:code-reviewer', 'plugin')).isOffered).toBe(false)
  expect((await offer($, 'Explore', 'built-in')).isOffered).toBe(true)
  expect((await offer($, 'software-engineer')).isOffered).toBe(true)
  expect((await offer($, 'quality-reviewer')).isOffered).toBe(true)
  expect((await offer($, 'mine', 'projectSettings')).isOffered).toBe(true)
})

test('agent.offer in report mode hides nothing', { options: { scopeMode: 'report' } }, async ($, on) => {
  wire(on)
  await start($)
  expect((await offer($, 'unused-agent')).isOffered).toBe(true)
})

test('the scope resets on clear and resume', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  await listing($)
  expect(seen.state.get('herdr-jev.scope')).toMatchObject({ status: 'ready' })
  seen.failSelect = true
  await $.classic.SessionStart({ source: 'clear' } as never)
  await settle()
  expect(seen.state.get('herdr-jev.scope')).toMatchObject({ status: 'partial' })
  expect(await listing($)).toBe(LISTING)
})

test('the pane has a folded Scope section that lists kept items with reasons on unfold', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  await listing($)
  await offer($, 'unused-agent')
  await offer($, 'software-engineer')
  await makePlan($, { objective: 'One', tasks: [{ title: 'Add parser' }] })
  await settle()
  await listing($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'herdr-jev', surface, component: 'Pane', requestId: 'jev', props: PANE_PROPS })
    await ui.press({ key: 'tab-tasks' })
    const heading = await ui.find({ type: 'Text', text: /^Scope · enforce · \d+ of \d+ skills · \d+ of \d+ agents$/ })
    expect(heading).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'section-scope' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /project: repo-skill/ })).toBeUndefined()
    await ui.press({ key: 'section-scope' })
    expect(await ui.find({ type: 'Text', text: /repo-skill/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /software-engineer/ })).toBeDefined()
    await ui.press({ key: 'section-scope' })
    await ui.unmount()
  }
})

test('the scope band is unaffected and the Skill tool is never denied', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  await start($)
  await settle()
  await listing($)
  const out = await $.tool.call({ tool: 'Skill', skill: 'demo-skill' } as never)
  expect(out.deny).toBeUndefined()
  expect(BAND_PROPS.hasSurvey).toBe(false)
  expect(CWD).toBe('/work/demo')
})

function mockScopeContext(
  on: Parameters<typeof wire>[0],
  opts: { home?: string; generationId?: string; ledgerMtimeMs?: number } = {},
) {
  const home = opts.home ?? '/mock/home'
  mock.env(on, { HOME: home })
  on('fs.read', (_$, e) => {
    if (e.path === `${home}/.local/share/ai-harness/generated/generation.json` && opts.generationId !== undefined) {
      return { value: JSON.stringify({ generationId: opts.generationId }) }
    }
    return { value: '' }
  })
  on('fs.stat', (_$, e) => {
    if (e.path === `${home}/.local/state/ai-harness/skill-catalog/ledger.jsonl` && opts.ledgerMtimeMs !== undefined) {
      return { value: { kind: 'file', size: 100, mtimeMs: opts.ledgerMtimeMs, isLink: false } }
    }
    return { value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false } }
  })
}

test('detectDomain and cache invalidation reject mismatched domain, manifestSig, ledgerMtimeMs and TTL', async () => {
  expect(detectDomain('/home/user/projects/alpha-org/api')).toBe('org:alpha-org')
  expect(detectDomain('/home/user/projects/beta-org/web')).toBe('org:beta-org')
  expect(detectDomain('/work/demo')).toBe('path:/work/demo')
  expect(detectDomain('')).toBeNull()

  const baseExpected = {
    query: 'demo session',
    runbook: null,
    domain: 'org:alpha-org',
    manifestSig: 'gen-1',
    ledgerMtimeMs: 5000,
  }
  const valid = {
    v: 1,
    selected: ['tdd'],
    clis: ['sample-cli'],
    total: 74,
    ...baseExpected,
    savedAt: 1_000_000,
  }
  expect(isUsableCachedScope(valid, baseExpected, 1_000_000 + SCOPE_CACHE_TTL_MS)).not.toBeNull()
  expect(isUsableCachedScope(valid, { ...baseExpected, domain: 'org:beta-org' }, 1_000_000)).toBeNull()
  expect(isUsableCachedScope(valid, { ...baseExpected, domain: 'path:/work/demo' }, 1_000_000)).toBeNull()
  expect(isUsableCachedScope(valid, { ...baseExpected, manifestSig: 'gen-2' }, 1_000_000)).toBeNull()
  expect(isUsableCachedScope(valid, { ...baseExpected, ledgerMtimeMs: 5001 }, 1_000_000)).toBeNull()
  expect(isUsableCachedScope(valid, baseExpected, 1_000_000 + SCOPE_CACHE_TTL_MS + 1)).toBeNull()
  expect(scopeCacheKey('a b', 'rb1', 'org:beta-org')).not.toBe(scopeCacheKey('a b', 'rb1', 'org:alpha-org'))
})

test('seeded cache filters listing on skill-select timeout and exit-0 non-JSON while keeping ownSkills and /invoked live', async ($, on) => {
  const seen = wire(on)
  let ledgerMtime = 2000
  mock.env(on, { HOME: '/mock/home' })
  on('fs.read', (_$, e) =>
    e.path === '/mock/home/.local/share/ai-harness/generated/generation.json'
      ? { value: JSON.stringify({ generationId: 'gen-v1' }) }
      : { value: '' },
  )
  on('fs.stat', (_$, e) =>
    e.path === '/mock/home/.local/state/ai-harness/skill-catalog/ledger.jsonl'
      ? { value: { kind: 'file', size: 100, mtimeMs: ledgerMtime, isLink: false } }
      : { value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false } },
  )

  const key = scopeCacheKey('demo session', null, detectDomain(CWD))
  seen.saved.set(key, {
    v: 1,
    selected: ['tdd'],
    clis: [],
    total: 74,
    query: 'demo session',
    runbook: null,
    domain: detectDomain(CWD),
    manifestSig: 'gen-v1',
    ledgerMtimeMs: 2000,
    savedAt: 1_000_000,
  })
  ready(seen)

  // Case 1: timeout
  seen.runHook = async argv => {
    if (argv[1] === 'skill-select') throw new Error('timed out')
    return undefined
  }
  await start($)
  await settle()
  expect(listed(await listing($))).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])
  expect(seen.logs.some(line => line.includes('reused cached skill-select'))).toBe(true)

  // Case 2: ownSkills + /invoked stay live when falling back to cache
  seen.skills = [
    { name: 'repo-skill', source: 'projectSettings' },
    { name: 'claude-api', source: 'built-in' },
  ]
  await $.prompt.submit({ text: '/demo-skill run now' } as never)
  await settle()
  expect(listed(await listing($))).toEqual(['tdd', 'code-review', 'repo-skill', 'demo-skill', 'claude-api', 'promote'])

  // Case 3: exit 0 with non-JSON stdout
  seen.skills = [{ name: 'repo-skill', source: 'projectSettings' }]
  seen.runHook = async argv => (argv[1] === 'skill-select' ? { exitCode: 0, stdout: 'not-json', stderr: '' } : undefined)
  await $.classic.SessionStart({ source: 'resume', cwd: CWD } as never)
  await settle()
  expect(listed(await listing($))).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])

  // Case 4: changed ledger mtime invalidates cache -> passthrough with state.note
  ledgerMtime = 3000
  seen.logs.length = 0
  await $.classic.SessionStart({ source: 'resume', cwd: CWD } as never)
  await settle()
  expect(await listing($)).toBe(LISTING)
  expect(seen.logs.some(line => line.includes('skill-select unavailable') && !line.includes('partial: skill-select'))).toBe(true)
})

const seedWarmCache = (seen: Seen) => {
  seen.saved.set(scopeCacheKey('demo session', null, detectDomain(CWD)), {
    v: 1,
    selected: ['tdd'],
    clis: [],
    total: 74,
    query: 'demo session',
    runbook: null,
    domain: detectDomain(CWD),
    manifestSig: 'gen-v1',
    ledgerMtimeMs: 2000,
    savedAt: 1_000_000,
  })
}

const never = Symbol('never')
const within = (work: Promise<unknown>, ms: number) =>
  Promise.race([work, new Promise<symbol>(resolve => setTimeout(() => resolve(never), ms))])

test('a warm cache answers the first listing without waiting for a pending skill-select', async ($, on) => {
  const seen = wire(on)
  mockScopeContext(on, { generationId: 'gen-v1', ledgerMtimeMs: 2000 })
  seedWarmCache(seen)
  ready(seen)
  seen.runHook = argv => (argv[1] === 'skill-select' ? new Promise(() => {}) : Promise.resolve(undefined))
  await start($)
  await settle()
  const out = await within(listing($), 1000)
  expect(out).not.toBe(never)
  expect(listed(out as string)).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])
  expect(seen.logs.some(line => line.includes('reused cached skill-select'))).toBe(true)
})

test('a cold cache waits for a quick selection', async ($, on) => {
  const seen = wire(on)
  mockScopeContext(on, { generationId: 'gen-v1', ledgerMtimeMs: 2000 })
  ready(seen)
  let release: (value: { exitCode: number; stdout: string; stderr: string }) => void = () => {}
  seen.runHook = argv =>
    argv[1] === 'skill-select'
      ? new Promise(resolve => {
          release = resolve
        })
      : Promise.resolve(undefined)
  await start($)
  await settle()
  const waiting = listing($)
  expect(await within(waiting, 100)).toBe(never)
  release({ exitCode: 0, stdout: JSON.stringify(seen.skillSelect), stderr: '' })
  expect(listed(await waiting)).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])
})

test('a slow cold selection passes the listing through and can finish later', async ($, on) => {
  const seen = wire(on)
  mockScopeContext(on, { generationId: 'gen-v1', ledgerMtimeMs: 2000 })
  ready(seen)
  let release: (value: { exitCode: number; stdout: string; stderr: string }) => void = () => {}
  seen.runHook = argv => argv[1] === 'skill-select' ? new Promise(resolve => { release = resolve }) : Promise.resolve(undefined)
  await start($)
  await settle()
  const waiting = listing($)
  await settle()
  await seen.clock.advance(1001)
  expect(await within(waiting, 500)).toBe(LISTING)
  release({ exitCode: 0, stdout: JSON.stringify(seen.skillSelect), stderr: '' })
  await settle()
  expect(listed(await listing($))).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])
})

test('cache from another domain is rejected and store write failures log without breaking filtering', async ($, on) => {
  let failStoreSet = false
  on('store.set', { key: /^harness:scope:/ }, (_$, e, next) => {
    if (failStoreSet) throw new Error('store size limit exceeded')
    return next(e)
  })
  const seen = wire(on)
  mockScopeContext(on, { generationId: 'gen-a', ledgerMtimeMs: 100 })
  seen.saved.set(scopeCacheKey('alpha session', null, 'org:alpha-org'), {
    v: 1,
    selected: ['tdd'],
    clis: [],
    total: 74,
    query: 'alpha session',
    runbook: null,
    domain: 'org:alpha-org',
    manifestSig: 'gen-a',
    ledgerMtimeMs: 100,
    savedAt: 1_000_000,
  })
  ready(seen)
  seen.failSelect = true
  await $.session.start({ cwd: '/home/user/projects/beta-org', surface: 'terminal', isInteractive: true })
  await settle()
  expect(await listing($)).toBe(LISTING)

  seen.failSelect = false
  failStoreSet = true
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await settle()
  expect(listed(await listing($))).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])
  expect(seen.logs.some(line => line.includes('harness: store write failed'))).toBe(true)
})

test('sweepAutoStore deletes only qualifying keys under cap, and turn.complete sweeps after listing while session.end cleans terminal self-key', async ($, on) => {
  const now = 10_000_000_000
  const expiredQueued = { turn: 't1', cwd: CWD, task: 'a', model: 'm', state: 'working', reason: 'r', stages: [], queuedAt: now - AUTO_SWEEP_MAX_AGE_MS - 1 }
  const terminalOld = { turn: 't2', cwd: CWD, task: 'b', model: 'm', state: 'direct', reason: 'r', stages: [], queuedAt: now - AUTO_SWEEP_TERMINAL_AGE_MS - 1 }
  const terminalFresh = { turn: 't3', cwd: CWD, task: 'c', model: 'm', state: 'failed', reason: 'r', stages: [], queuedAt: now - 1000 }
  const activeFresh = { turn: 't4', cwd: CWD, task: 'd', model: 'm', state: 'working', reason: 'r', stages: [], queuedAt: now - 2000 }

  expect(shouldSweepAutoEntry(expiredQueued, now)).toBe(true)
  expect(shouldSweepAutoEntry(terminalOld, now)).toBe(true)
  expect(shouldSweepAutoEntry(terminalFresh, now)).toBe(false)
  expect(shouldSweepAutoEntry(activeFresh, now)).toBe(false)

  const backing = new Map<string, unknown>([
    ['harness:auto:self:current', expiredQueued],
    ['harness:auto:s1:current', expiredQueued],
    ['harness:auto:s2:current', terminalOld],
    ['harness:auto:s3:current', terminalFresh],
    ['harness:auto:s4:current', activeFresh],
    ['harness:scope:v1:global:abc', expiredQueued],
  ])
  const capped = await sweepAutoStore(
    { keys: async () => [...backing.keys()], get: async k => backing.get(k), delete: async k => void backing.delete(k) },
    now,
    'harness:auto:self:current',
    { maxScan: 10, maxDeletes: 1 },
  )
  expect(capped).toEqual({ scanned: 1, deleted: 1 })
  expect(backing.has('harness:auto:self:current')).toBe(true)
  expect(backing.has('harness:scope:v1:global:abc')).toBe(true)

  const baseNow = 1_000_000
  const targetNow = baseNow + AUTO_SWEEP_MAX_AGE_MS + 10_000
  const store: Record<string, unknown> = {
    'harness:auto:sess-1:current': { turn: 'self-turn', cwd: CWD, task: 'x', model: 'm', state: 'verified', reason: 'r', stages: [], queuedAt: targetNow - 500 },
    'harness:auto:old-1:current': { turn: 'o1', cwd: CWD, task: 'a', model: 'm', state: 'working', reason: 'r', stages: [], queuedAt: 100 },
    'harness:auto:old-2:current': { turn: 'o2', cwd: CWD, task: 'b', model: 'm', state: 'direct', reason: 'r', stages: [], queuedAt: targetNow - AUTO_SWEEP_TERMINAL_AGE_MS - 1 },
    'harness:auto:fresh:current': { turn: 'f1', cwd: CWD, task: 'c', model: 'm', state: 'working', reason: 'r', stages: [], queuedAt: targetNow - 1000 },
    'harness:scope:keep': { v: 1 },
  }
  const seen = wire(on, { store })
  await seen.clock.advance(targetNow - baseNow)
  ready(seen)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await settle()
  await listing($)
  // Sweep never runs before turn.complete
  expect(seen.saved.has('harness:auto:old-1:current')).toBe(true)
  expect(seen.saved.has('harness:auto:old-2:current')).toBe(true)

  await $.turn.complete({ answer: 'ok', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await settle()
  expect(seen.saved.has('harness:auto:old-1:current')).toBe(false)
  expect(seen.saved.has('harness:auto:old-2:current')).toBe(false)
  expect(seen.saved.has('harness:auto:fresh:current')).toBe(true)
  expect(seen.saved.has('harness:auto:sess-1:current')).toBe(true)
  expect(seen.saved.has('harness:scope:keep')).toBe(true)
})

test('session.end deletes terminal auto run key only when pending queue is empty', { options: { autoDelegate: true } }, async ($, on) => {
  const seen = wire(on, {
    store: {
      'harness:auto:sess-1:current': {
        turn: 't-done',
        cwd: CWD,
        task: 'x',
        model: 'm',
        state: 'verified',
        reason: 'r',
        stages: [],
        queuedAt: 500_000,
      },
    },
  })
  mockScopeContext(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  await settle()
  await $.session.end({ reason: 'exit', sessionId: 'sess-1' } as never)
  await settle()
  expect(seen.saved.has('harness:auto:sess-1:current')).toBe(false)

  // Non-empty pending queue keeps the key on session.end
  seen.saved.set('harness:auto:sess-2:current', {
    turn: 't-queued',
    cwd: CWD,
    task: 'y',
    model: 'm',
    state: 'verified',
    reason: 'r',
    stages: [],
    queuedAt: 500_000,
    pending: [{ turn: 'next', task: 'z', cwd: CWD, model: 'm' }],
  })
  seen.sessionId = 'sess-2'
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  await settle()
  await $.session.end({ reason: 'exit', sessionId: 'sess-2' } as never)
  await settle()
  expect(seen.saved.has('harness:auto:sess-2:current')).toBe(true)
})

test('older selectors retry once only on explicit rejection of the shadow flag', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  seen.runHook = async argv => argv[1] === 'skill-select' && argv.includes('--no-shadow-relevance')
    ? { exitCode: 1, stdout: '', stderr: 'unknown_option:--no-shadow-relevance' }
    : undefined
  await start($)
  await settle()
  expect(listed(await listing($))).toEqual(['tdd', 'code-review', 'repo-skill', 'promote'])
  expect(seen.runs.filter(argv => argv[1] === 'skill-select')).toHaveLength(2)
})
