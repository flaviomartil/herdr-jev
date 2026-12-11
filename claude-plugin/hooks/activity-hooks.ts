import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, PluginOptions, TurnStepChunk, TurnStepResult } from 'claude-code'
import type { ArcPaletteMode, ArcSkinMode } from '../types'
import {
  STEP_TOOL, autoOpenEnabled, liveEnabled, noteEnd, noteSelfReport, noteSnippet, noteStep, noteTool, noteToolEnd, noteUsage,
  publishActivity, toastFailureOnce,
} from './activity'
import { buildDiffFromStructuredPatch } from './arc-diff-card'
import { arcPaneBg, normalizeArcPalette, normalizeArcSkinMode } from './arc-theme'
import { describeTool } from './plan'
import { redactSecrets } from './receipts'

const jevHintAtom = atom({ plugin: 'herdr-jev', key: 'jevHint' } as const, '')
const arcSkinAtom = atom({ plugin: 'herdr-jev', key: 'arcSkin' } as const, null as ArcSkinMode | null)
const arcPaletteAtom = atom({ plugin: 'herdr-jev', key: 'arcPalette' } as const, null as ArcPaletteMode | null)

export const JEV_PANE_ID = 'jev'
export const HINT_TEXT = 'Run /jev to inspect'
let userClosed = false

export function resetAutoOpen(): void {
  userClosed = false
}

export function markUserClosed(): void {
  userClosed = true
}

export function paneWanted(): void {
  userClosed = false
}

async function nowOf($: EngineInterface): Promise<number> {
  try {
    return await $.clock.now()
  } catch {
    return Date.now()
  }
}

async function attempt($: EngineInterface, label: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work()
  } catch (error) {
    $.ui.log(`harness: ${label} failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}`, { to: 'debug' })
  }
}

export async function maybeAutoOpen($: EngineInterface, options: PluginOptions): Promise<void> {
  if (!autoOpenEnabled(options) || userClosed) return
  await attempt($, 'auto open jev pane', async () => {
    const panes = await $.ui.panes().catch(() => [])
    if (panes.some(p => p.id === JEV_PANE_ID && p.isPlaced)) return
    const [skinOverride, paletteOverride] = await Promise.all([
      read($, arcSkinAtom).catch(() => null),
      read($, arcPaletteAtom).catch(() => null),
    ])
    const rawOpts = options as Record<string, unknown>
    const skinMode = normalizeArcSkinMode(skinOverride ?? rawOpts.arcSkin, 'full')
    const palette = normalizeArcPalette(paletteOverride ?? rawOpts.arcPalette, 'dark')
    const opened = await $.ui.open({
      id: JEV_PANE_ID,
      title: 'Jev',
      closeOnEscape: true,
      ...(skinMode !== 'off' ? { backgroundColor: arcPaneBg(palette) } : {}),
    })
    if (opened?.isPlaced === false) {
      if ((await read($, jevHintAtom)) !== HINT_TEXT) $.ui.toast(HINT_TEXT)
      await update($, jevHintAtom, () => HINT_TEXT)
    } else await update($, jevHintAtom, () => '')
  })
}

const sanitizeText = (text: string): string => redactSecrets(text.replace(/\r\n?/g, '\n'))

export function toolLine(tool: string, input: Readonly<Record<string, unknown>>): string {
  const str = (v: unknown): string =>
    typeof v === 'string' ? sanitizeText(v).replace(/\s+/g, ' ').trim().slice(0, 50) : ''
  if (tool === 'Bash' && str(input.command) !== '') return `Bash: ${str(input.command)}`
  if ((tool === 'Grep' || tool === 'WebSearch') && str(input.pattern ?? input.query) !== '') return `${tool}: ${str(input.pattern ?? input.query)}`
  return sanitizeText(describeTool(tool, input))
}

function toolInputDetail(tool: string, input: Readonly<Record<string, unknown>>): string | undefined {
  const str = (v: unknown): string => (typeof v === 'string' ? sanitizeText(v).trim() : '')
  if (tool === 'Bash') return str(input.command) || undefined
  if (tool === 'Read' || tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') return str(input.file_path) || undefined
  if (tool === 'Grep' || tool === 'Glob') {
    const parts = [str(input.pattern), str(input.path)].filter(Boolean)
    return parts.length > 0 ? parts.join(' in ') : undefined
  }
  if (tool === 'WebSearch') return str(input.query) || undefined
  return undefined
}

function formatStructuredPatchDiff(filePath: string, structuredPatch: unknown): string | undefined {
  const built = buildDiffFromStructuredPatch(filePath !== '' ? filePath : 'file', structuredPatch)
  return built !== null ? sanitizeText(built.diff) : undefined
}

function synthesizeEditDiff(filePath: string, oldString: string, newString: string): string {
  const safePath = sanitizeText(filePath !== '' ? filePath : 'file')
  const safeOld = sanitizeText(oldString)
  const safeNew = sanitizeText(newString)
  const oldLines = safeOld === '' ? [] : safeOld.split('\n').slice(0, 40)
  const newLines = safeNew === '' ? [] : safeNew.split('\n').slice(0, 40)
  const body = [...oldLines.map(l => `-${l}`), ...newLines.map(l => `+${l}`)].join('\n')
  return `--- a/${safePath}\n+++ b/${safePath}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n${body}`
}

function synthesizeWriteDiff(filePath: string, content: string): string {
  const safePath = sanitizeText(filePath !== '' ? filePath : 'file')
  const safeContent = sanitizeText(content)
  const lines = safeContent === '' ? [] : safeContent.split('\n').slice(0, 40)
  const body = lines.map(l => `+${l}`).join('\n')
  return `--- /dev/null\n+++ b/${safePath}\n@@ -0,0 +1,${lines.length} @@\n${body}`
}

export function extractToolOutcome(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  result: unknown,
): { detail?: string; diff?: string } {
  const resObj = typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : null
  if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') {
    const rawPath =
      typeof resObj?.filePath === 'string' && resObj.filePath !== ''
        ? resObj.filePath
        : typeof input.file_path === 'string'
          ? input.file_path
          : ''
    const filePath = sanitizeText(rawPath)
    const gitDiffObj =
      typeof resObj?.gitDiff === 'object' && resObj.gitDiff !== null ? (resObj.gitDiff as Record<string, unknown>) : null
    let diff: string | undefined
    if (typeof gitDiffObj?.patch === 'string' && gitDiffObj.patch.trim() !== '') {
      diff = sanitizeText(gitDiffObj.patch)
    } else {
      diff = formatStructuredPatchDiff(filePath, resObj?.structuredPatch)
    }
    if (diff === undefined && tool === 'Edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
      diff = synthesizeEditDiff(filePath, input.old_string, input.new_string)
    } else if (diff === undefined && tool === 'Write' && typeof input.content === 'string') {
      diff = synthesizeWriteDiff(filePath, input.content)
    }
    return { detail: filePath !== '' ? filePath : undefined, diff }
  }
  if (tool === 'Bash') {
    const cmd = typeof input.command === 'string' ? sanitizeText(input.command).trim() : ''
    const stdout = typeof result === 'string'
      ? result
      : typeof resObj?.stdout === 'string'
        ? resObj.stdout
        : typeof resObj?.output === 'string'
          ? resObj.output
          : ''
    const stderr = typeof resObj?.stderr === 'string' ? resObj.stderr : ''
    const out = [stdout, stderr].map(s => sanitizeText(s).trim()).filter(s => s !== '' && s !== 'ok').join('\n')
    const detail = [cmd !== '' ? `$ ${cmd}` : '', out].filter(Boolean).join('\n')
    return { detail: detail !== '' ? detail : undefined }
  }
  if (typeof result === 'string') {
    const clean = sanitizeText(result).trim()
    if (clean !== '' && clean !== 'ok') return { detail: clean }
  }
  return { detail: toolInputDetail(tool, input) }
}

export async function registerStepTool($: EngineInterface, options: PluginOptions): Promise<void> {
  if (!liveEnabled(options)) return
  await attempt($, 'register harness_step', () =>
    $.tool.register({
      name: 'harness_step',
      description:
        'For subagents: report progress on your own task to the Jev pane. Call it with total (your plan in 3 to 8 steps) and done 0 after reading the brief, then again as each step finishes. Cheap and silent: it only draws a bar.',
      inputSchema: {
        type: 'object',
        properties: {
          done: { type: 'integer', minimum: 0, description: 'Steps finished so far.' },
          total: { type: 'integer', minimum: 1, description: 'Steps planned; may change.' },
          percent: { type: 'number', minimum: 0, maximum: 100, description: 'Only when steps do not fit.' },
          note: { type: 'string', description: 'The step in progress, a few words.' },
        },
        required: ['done'],
      },
      isDeferred: false,
    }),
  )
}

export async function liveToolCall(
  $: EngineInterface,
  options: PluginOptions,
  e: { tool: unknown; agentId?: string },
): Promise<string | undefined> {
  if (!liveEnabled(options)) return undefined
  const agentId = e.agentId
  const tool = String(e.tool)
  const raw = e as unknown as Record<string, unknown>
  const callId = typeof raw.tool_use_id === 'string' && raw.tool_use_id !== '' ? raw.tool_use_id : undefined
  if (agentId !== undefined && !STEP_TOOL.test(tool)) {
    const stepId = noteTool(agentId, await nowOf($), tool, toolLine(tool, raw), {
      stepId: callId,
      detail: toolInputDetail(tool, raw),
    })
    await attempt($, 'publish tool', () => publishActivity($))
    return stepId
  } else if (agentId === undefined && tool === 'Agent') {
    await maybeAutoOpen($, options)
  }
  return undefined
}

export async function liveToolComplete(
  $: EngineInterface,
  options: PluginOptions,
  e: { tool: unknown; agentId?: string },
  stepId: string | undefined,
  ran: { result?: unknown; isError?: boolean; deny?: unknown },
): Promise<void> {
  if (!liveEnabled(options) || e.agentId === undefined || stepId === undefined) return
  const tool = String(e.tool)
  if (STEP_TOOL.test(tool)) return
  const raw = e as unknown as Record<string, unknown>
  const ok = ran.deny === undefined && ran.isError !== true
  const outcome = extractToolOutcome(tool, raw, ran.result)
  noteToolEnd(e.agentId, stepId, await nowOf($), {
    ok,
    detail: outcome.detail,
    diff: outcome.diff,
  })
  await attempt($, 'publish tool end', () => publishActivity($))
}

export async function* liveStep(
  $: EngineInterface,
  options: PluginOptions,
  agentId: string,
  source: AsyncGenerator<TurnStepChunk, TurnStepResult>,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  if (!liveEnabled(options)) return yield* source
  noteStep(agentId, await nowOf($))
  await attempt($, 'publish step', () => publishActivity($))
  for (;;) {
    const step = await source.next()
    if (step.done) {
      const result = step.value
      const at = await nowOf($)
      if (typeof result.answer === 'string') noteSnippet(agentId, at, result.answer)
      const u = result.usage
      if (u !== null && u !== undefined) noteUsage(agentId, at, (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0))
      await attempt($, 'publish usage', () => publishActivity($))
      return result
    }
    yield step.value
  }
}

export async function liveTurnComplete($: EngineInterface, options: PluginOptions, e: { agentId?: string; reason: string; answer?: string }): Promise<void> {
  if (!liveEnabled(options) || e.agentId === undefined) return
  const agentId = e.agentId
  const ok = e.reason === 'answer'
  noteEnd(agentId, await nowOf($), ok, e.answer ?? '')
  await attempt($, 'publish end', () => publishActivity($))
  if (!ok) await attempt($, 'toast failure', () => toastFailureOnce($, agentId, e.answer || agentId))
}

export function registerActivity(on: On, options: PluginOptions): void {
  on('ui.close', async ($, e, next) => {
    if (e.id === JEV_PANE_ID && e.origin?.kind === 'person') userClosed = true
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: STEP_TOOL }, async ($, e) => {
    const agentId = e.agentId
    if (agentId === undefined || !liveEnabled(options)) return { result: 'ignored: only subagents report steps' }
    noteSelfReport(agentId, await nowOf($), e as unknown as Record<string, unknown>)
    await attempt($, 'publish step', () => publishActivity($))
    return { result: 'ok' }
  }).catch(($, e, next) => (next.called ? next(e) : { result: 'ignored' }))
}

