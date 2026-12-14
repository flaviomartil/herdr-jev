import { expect, test } from 'claude-code/testing'
import { ROSTER_KEY, noteAgents } from '../hooks/jev-state'

test('jev state: overlapping noteAgents keep every agent id in the atom and the store', async () => {
  let value: unknown
  let version = 0
  const saved = new Map<string, unknown>()
  const fake = {
    state: {
      get: async () => ({ value, version }),
      set: async (_ref: unknown, next: unknown, opts?: { ifVersion?: number }) => {
        if (opts?.ifVersion !== undefined && opts.ifVersion !== version) return { isSet: false, version }
        value = next
        version += 1
        return { isSet: true, version }
      },
    },
    store: {
      get: async (key: string) => saved.get(key),
      set: async (key: string, next: unknown) => {
        saved.set(key, next)
      },
    },
  } as never
  await Promise.all([noteAgents(fake, ['race-a']), noteAgents(fake, ['race-b'])])
  expect(Object.keys(saved.get(ROSTER_KEY) as Record<string, number>).sort()).toEqual(['race-a', 'race-b'])
  expect(Object.keys((value as { value: Record<string, number> }).value).sort()).toEqual(['race-a', 'race-b'])
})
