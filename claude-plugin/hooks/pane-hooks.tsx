import type { EngineInterface, On, PluginOptions } from 'claude-code'
import { liveEnabled } from './activity'
import { maybeAutoOpen } from './activity-hooks'
import { crewNow, ensureCrewTimers, recordParent, setProgress, setWaiting } from './pane-crew'

export const PROGRESS_TOOL = /^mcp__herdr-jev__harness_progress$/

export const autoOpenAny = (options: PluginOptions): boolean =>
  options.autoOpenMode === 'any' || options.autoOpenMode === 'always'

export const autoOpenAlways = (options: PluginOptions): boolean => options.autoOpenMode === 'always'

export async function paneSessionStart(
  $: EngineInterface,
  options: PluginOptions,
  isInteractive: boolean,
): Promise<void> {
  if (!isInteractive || !autoOpenAlways(options)) return
  await maybeAutoOpen($, options)
}

export async function registerProgressTool($: EngineInterface, options: PluginOptions): Promise<void> {
  if (!liveEnabled(options)) return
  await $.tool
    .register({
      name: 'harness_progress',
      description:
        'For the main agent only: report the flow to the Jev pane bar. Give a short flow title, the current phase, how many tasks are planned and how many were accepted. Subagents must use harness_step instead. Silent: it only draws a header.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Flow title, a few words.' },
          phase: { type: 'string', description: 'Current phase, one or two words.' },
          planned: { type: 'integer', minimum: 0, description: 'Tasks planned.' },
          accepted: { type: 'integer', minimum: 0, description: 'Tasks accepted so far.' },
        },
        required: ['title'],
      },
      isDeferred: false,
    })
    .catch(() => undefined)
}

const clipWord = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)

export async function paneSpawned($: EngineInterface, options: PluginOptions, parentId: string | undefined, agentId: string | undefined): Promise<void> {
  if (agentId === undefined || !liveEnabled(options)) return
  await recordParent($, agentId, parentId)
  ensureCrewTimers($, options)
  if (autoOpenAny(options)) await maybeAutoOpen($, options)
}

export async function paneToolCall($: EngineInterface, options: PluginOptions, agentId: string | undefined): Promise<void> {
  if (agentId === undefined || !liveEnabled(options)) return
  if (crewNow().waiting[agentId] === true) await setWaiting($, agentId, false)
  ensureCrewTimers($, options)
  if (autoOpenAny(options)) await maybeAutoOpen($, options)
}

export function registerPaneVisual(on: On, options: PluginOptions): void {
  on('tool.call', { tool: PROGRESS_TOOL }, async ($, e) => {
    if (e.agentId !== undefined || !liveEnabled(options)) return { result: 'ignored: only the main agent reports flow progress' }
    const input = e as unknown as Record<string, unknown>
    const planned = count(input.planned)
    const accepted = Math.min(count(input.accepted), planned)
    await setProgress($, { title: clipWord(input.title, 60), phase: clipWord(input.phase, 20), planned, accepted })
    return { result: 'ok' }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'ignored' }))

  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    const agentId = (e as { agentId?: string }).agentId
    if (agentId !== undefined && liveEnabled(options) && (verdict as { decision?: string }).decision === 'ask') await setWaiting($, agentId, true)
    return verdict
  }).catch(($, e, next) => next(e))
}
