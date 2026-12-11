import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, PluginOptions } from 'claude-code'
import type { EvidenceEntry } from '../types'
import { classifyCommand } from './claims'
import { EVIDENCE_KINDS, evidenceSummaryBadges, latestByKind } from './receipts'
import { compact } from './visual'

export type TurnTally = { files: string[]; passed: number; failed: number; commits: number; delegated: number }

export type TurnCardView = {
  text: string
  tally: TurnTally
  tokens: number
  evidence: readonly EvidenceEntry[]
  extra: string | null
}

const cardAtom = atom({ plugin: 'herdr-jev', key: 'turnCard' } as const, null)
const evidenceAtom = atom({ plugin: 'herdr-jev', key: 'evidence' } as const, [] as EvidenceEntry[])
const jevTabAtom = atom({ plugin: 'herdr-jev', key: 'jevTab' } as const, 'agents')
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const COMMIT = /(^|[\s;&|(])git\s+(?:-C\s+\S+\s+)?commit(\s|$)/

export const emptyTally = (): TurnTally => ({ files: [], passed: 0, failed: 0, commits: 0, delegated: 0 })

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

export function testSummaryText(passed: number, failed: number): string | null {
  if (passed + failed === 0) return null
  if (failed === 0) return `tests ✓${passed}`
  if (passed === 0) return `tests ✗${failed}`
  return `tests ✓${passed} ✗${failed}`
}

export function cardText(tally: TurnTally): string | null {
  const parts: string[] = []
  if (tally.files.length > 0) parts.push(plural(tally.files.length, 'file', 'files'))
  const tests = testSummaryText(tally.passed, tally.failed)
  if (tests !== null) parts.push(tests)
  if (tally.commits > 0) parts.push(plural(tally.commits, 'commit', 'commits'))
  if (tally.delegated > 0) parts.push(`${tally.delegated} delegated`)
  return parts.length === 0 ? null : ['Turn', ...parts].join(' · ')
}

export function cardExtras(tokens: number, evidence: readonly EvidenceEntry[]): string | null {
  const parts: string[] = []
  if (tokens > 0) parts.push(`${compact(tokens)} tok`)
  const badges = evidenceSummaryBadges(evidence)
  if (badges !== null) parts.push(badges)
  return parts.length === 0 ? null : `· ${parts.join(' · ')}`
}

export function tallyCall(tally: TurnTally, tool: string, input: Record<string, unknown>, ran: { isError?: boolean; result?: unknown }): TurnTally {
  if (EDIT_TOOLS.has(tool)) {
    const path = String(input.file_path ?? input.notebook_path ?? '')
    return ran.isError === true || path === '' || tally.files.includes(path) ? tally : { ...tally, files: [...tally.files, path] }
  }
  if (tool !== 'Bash') return tally
  const command = String(input.command ?? '')
  const result = typeof ran.result === 'object' && ran.result !== null ? (ran.result as { interrupted?: unknown }) : {}
  const isOk = ran.isError !== true && result.interrupted !== true
  const isTest = classifyCommand(command).includes('test')
  return {
    ...tally,
    passed: tally.passed + (isTest && isOk ? 1 : 0),
    failed: tally.failed + (isTest && !isOk ? 1 : 0),
    commits: tally.commits + (isOk && COMMIT.test(command) ? 1 : 0),
  }
}

let tally = emptyTally()
let turnTokens = 0
let turnExtra: string | null = null
let turnEvidence: readonly EvidenceEntry[] = []

export const resetTurnCard = (): void => {
  tally = emptyTally()
  turnTokens = 0
  turnExtra = null
  turnEvidence = []
}

export const noteTurnCall = (tool: string, input: Record<string, unknown>, ran: { isError?: boolean; result?: unknown }): void => {
  tally = tallyCall(tally, tool, input, ran)
}

export const noteTurnSpawn = (): void => {
  tally = { ...tally, delegated: tally.delegated + 1 }
}

export const noteTurnTokens = (tokens: number): void => {
  if (Number.isFinite(tokens) && tokens > 0) turnTokens += Math.round(tokens)
}

export async function hideTurnCard($: EngineInterface): Promise<void> {
  turnExtra = null
  turnEvidence = []
  if ((await read($, cardAtom)) !== null) await update($, cardAtom, () => null)
}

export async function showTurnCard($: EngineInterface, options: PluginOptions): Promise<void> {
  if (options.turnCard === false) return
  const text = cardText(tally)
  if (text === null) {
    turnExtra = null
    turnEvidence = []
    await update($, cardAtom, () => null)
    return
  }
  const evidence = await read($, evidenceAtom).catch(() => [])
  turnEvidence = evidence
  turnExtra = cardExtras(turnTokens, evidence)
  await update($, cardAtom, () => text)
}

export async function readTurnCardView($: EngineInterface, options: PluginOptions): Promise<TurnCardView | null> {
  if (options.turnCard === false) return null
  const text = await read($, cardAtom)
  if (text === null) return null
  return {
    text,
    tally: { ...tally, files: [...tally.files] },
    tokens: turnTokens,
    evidence: turnEvidence,
    extra: turnExtra,
  }
}

export function renderTurnCardRow(
  kit: { Box: any; Button: any; Text: any },
  $: EngineInterface,
  view: TurnCardView,
) {
  const { Box, Button, Text } = kit
  const parts: unknown[] = []
  const pushSep = (key: string) => {
    if (parts.length > 0) parts.push(<Text key={key} dimColor>{' · '}</Text>)
  }

  parts.push(<Text key="tc-head" dimColor>Turn</Text>)

  if (view.tally.files.length > 0) {
    pushSep('tc-s-files')
    parts.push(<Text key="tc-files" dimColor tabular>{plural(view.tally.files.length, 'file', 'files')}</Text>)
  }

  if (view.tally.passed + view.tally.failed > 0) {
    pushSep('tc-s-tests')
    parts.push(<Text key="tc-tests-lbl" dimColor>tests </Text>)
    if (view.tally.passed > 0) {
      parts.push(<Text key="tc-pass" color="success" tabular>{`✓${view.tally.passed}`}</Text>)
    }
    if (view.tally.failed > 0) {
      if (view.tally.passed > 0) parts.push(<Text key="tc-test-sp" dimColor> </Text>)
      parts.push(<Text key="tc-fail" color="error" tabular>{`✗${view.tally.failed}`}</Text>)
    }
  }

  if (view.tally.commits > 0) {
    pushSep('tc-s-commits')
    parts.push(<Text key="tc-commits" dimColor tabular>{plural(view.tally.commits, 'commit', 'commits')}</Text>)
  }

  if (view.tally.delegated > 0) {
    pushSep('tc-s-del')
    parts.push(<Text key="tc-del" dimColor tabular>{`${view.tally.delegated} delegated`}</Text>)
  }

  if (view.tokens > 0) {
    pushSep('tc-s-tok')
    parts.push(<Text key="tc-tok" dimColor tabular>{`${compact(view.tokens)} tok`}</Text>)
  }

  const latest = latestByKind(view.evidence)
  for (const kind of EVIDENCE_KINDS) {
    const entry = latest[kind]
    if (entry === undefined) continue
    pushSep(`tc-s-${kind}`)
    parts.push(
      <Text key={`tc-ev-${kind}`} color={entry.ok ? 'success' : 'error'}>
        {`${kind} ${entry.ok ? '✓' : '✗'}`}
      </Text>,
    )
  }

  const fullLabel = view.extra !== null ? `${view.text} ${view.extra}` : view.text

  return (
    <Box key="turn-card" flexDirection="row" columnGap={1} marginX={1}>
      <Button
        key="turn-card-open"
        plain
        label={fullLabel}
        onPress={async () => {
          await update($, jevTabAtom, () => 'evidence')
          await $.ui.open({ id: 'jev', title: 'Jev', focus: true, closeOnEscape: true })
        }}
      >
        {parts}
      </Button>
    </Box>
  )
}

export function registerTurnCard(_on: On): void {
  // Rendered through the unified AbovePrompt orchestrator in register.tsx.
}
