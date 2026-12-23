import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { TURN_ROUTE_LATE_ENV, TURN_ROUTE_LATE_KILL_MS, TURN_ROUTE_TIMEOUT_MS } from '../hooks/scope'
import { CWD, settle, wire } from './support'
import type { Seen } from './support'

const HEADER = 'The following skills are available for use with the Skill tool:'
const LISTING = [HEADER, '', '- tdd: Test driven development.', '- claude-api: Reference for the Claude API.'].join('\n')

const start = ($: Engine) => $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

type Spawned = { argv: string[]; env?: Record<string, string>; finished: boolean; closedEarly: boolean; killed: boolean }

type SpawnControl = {
  spawned: Spawned[]
  gate: Promise<void> | null
  fail: boolean
  lingers: Promise<void> | null
  forever: boolean
}

function fakeSpawn(on: Parameters<typeof wire>[0], seen: Seen): SpawnControl {
  const control: SpawnControl = { spawned: [], gate: null, fail: false, lingers: null, forever: false }
  on('process.spawn', async function* (_$, e) {
    if (control.fail) throw new Error('spawn denied')
    const record: Spawned = { argv: [...e.argv], env: e.env, finished: false, closedEarly: true, killed: false }
    control.spawned.push(record)
    try {
      if (control.gate !== null) await control.gate
      const body = JSON.stringify({ decision: { tier: 'deep', skill: seen.routeSkill } })
      yield { stream: 'stdout' as const, text: body.slice(0, 12) }
      yield { stream: 'stdout' as const, text: body.slice(12) }
      if (control.lingers !== null) await control.lingers
      while (control.forever) {
        await seen.clock.sleep(500)
        yield { stream: 'stderr' as const, text: '.' }
      }
      record.closedEarly = false
      record.finished = true
    } finally {
      record.killed = !record.finished
    }
    return { value: { code: 0, signal: null } }
  })
  return control
}

function listed(text: string | null | undefined): string[] {
  return (text ?? '')
    .split('\n')
    .filter(line => line.startsWith('- '))
    .map(line => line.slice(2).split(': ')[0] ?? '')
}

async function listing($: Engine): Promise<string | null> {
  const out = await $.prompt.attachment({ type: 'skill_listing', text: LISTING, origin: { kind: 'engine' } } as never)
  return out.text
}

function ready(seen: Seen): void {
  seen.skills = [
    { name: 'tdd', source: 'userSettings' },
    { name: 'claude-api', source: 'userSettings' },
  ]
}

test('the route is read from the streamed output of a spawned route-turn and applied to the same turn', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  const control = fakeSpawn(on, seen)
  seen.routeSkill = 'claude-api'
  await start($)
  await settle()
  expect(listed(await listing($))).not.toContain('claude-api')
  const out = await $.prompt.submit({ text: 'call the claude api' } as never)
  expect(out.text).toBe('call the claude api')
  await settle()
  expect(control.spawned).toHaveLength(1)
  const spawned = control.spawned[0]!
  expect(spawned.argv).toContain('route-turn')
  expect(spawned.argv).toContain('--json')
  expect(spawned.env?.[TURN_ROUTE_LATE_ENV]).toBe('1')
  expect(seen.runs.some(argv => argv[1] === 'route-turn')).toBe(false)
  expect(listed(await listing($))).toContain('claude-api')
})

test('a route that arrives while the child keeps running is used at once and the child is left to finish', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  const control = fakeSpawn(on, seen)
  let release: () => void = () => {}
  control.lingers = new Promise<void>(resolve => {
    release = resolve
  })
  seen.routeSkill = 'claude-api'
  await start($)
  await settle()
  const out = await $.prompt.submit({ text: 'call the claude api' } as never)
  expect(out.text).toBe('call the claude api')
  await settle()
  expect(listed(await listing($))).toContain('claude-api')
  expect(control.spawned[0]!.finished).toBe(false)
  release()
  await settle()
  expect(control.spawned[0]!.finished).toBe(true)
  expect(control.spawned[0]!.closedEarly).toBe(false)
})

test('when the cap fires the prompt proceeds, the child is not killed and a late route is never attached to the turn', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  const control = fakeSpawn(on, seen)
  let open: () => void = () => {}
  control.gate = new Promise<void>(resolve => {
    open = resolve
  })
  seen.routeSkill = 'claude-api'
  await start($)
  await settle()
  const submitted = $.prompt.submit({ text: 'call the claude api' } as never)
  await settle()
  await seen.clock.advance(TURN_ROUTE_TIMEOUT_MS + 1)
  const out = await submitted
  expect(out.text).toBe('call the claude api')
  expect(listed(await listing($))).not.toContain('claude-api')
  expect(control.spawned[0]!.finished).toBe(false)
  open()
  await settle()
  expect(control.spawned[0]!.finished).toBe(true)
  expect(control.spawned[0]!.closedEarly).toBe(false)
  expect(listed(await listing($))).not.toContain('claude-api')
})

test('a child that keeps running past the cap is stopped after the late window and not before', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  const control = fakeSpawn(on, seen)
  control.forever = true
  seen.routeSkill = 'claude-api'
  await start($)
  await settle()
  const out = await $.prompt.submit({ text: 'call the claude api' } as never)
  expect(out.text).toBe('call the claude api')
  await settle()
  expect(control.spawned[0]!.killed).toBe(false)
  await seen.clock.advance(TURN_ROUTE_TIMEOUT_MS + 1000)
  await settle()
  expect(control.spawned[0]!.killed).toBe(false)
  await seen.clock.advance(TURN_ROUTE_LATE_KILL_MS + 1000)
  await settle()
  expect(control.spawned[0]!.killed).toBe(true)
  expect(control.spawned[0]!.finished).toBe(false)
})

test('when spawning is refused the route comes from the one-shot run as before', async ($, on) => {
  const seen = wire(on)
  ready(seen)
  const control = fakeSpawn(on, seen)
  control.fail = true
  seen.routeSkill = 'claude-api'
  await start($)
  await settle()
  const out = await $.prompt.submit({ text: 'call the claude api' } as never)
  expect(out.text).toBe('call the claude api')
  await settle()
  expect(seen.runs.some(argv => argv[1] === 'route-turn')).toBe(true)
  expect(listed(await listing($))).toContain('claude-api')
})
