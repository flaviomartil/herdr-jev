import type { DelegationRow, DoctorCheck, EvidenceEntry, HarnessPlan, JevTab } from '../types'
import { elapsedWord } from './activity'
import { formatDoctorSummary, visibleDoctorChecks } from './doctor'
import { ROW_MARK, countTasks, fit, shortModel } from './plan'
import type { Hue } from './plan'
import { EVIDENCE_KINDS, latestByKind } from './receipts'

export type TabKit = {
  Box: any
  Button: any
  Text: any
}

export const JEV_TABS: readonly { id: JevTab; label: string; hotkey: string }[] = [
  { id: 'agents', label: '1:Agents', hotkey: '1' },
  { id: 'evidence', label: '2:Evidence', hotkey: '2' },
  { id: 'tasks', label: '3:Tasks', hotkey: '3' },
  { id: 'doctor', label: '4:Doctor', hotkey: '4' },
]

function hueProps(hue: Hue): { color?: string; dimColor?: boolean } {
  if (hue === 'dim') return { dimColor: true }
  if (hue === 'plain') return {}
  return { color: hue }
}

export function TabBar(
  kit: TabKit,
  activeTab: JevTab,
  onSelectTab: (tab: JevTab) => void,
) {
  const { Box, Button } = kit
  return (
    <Box key="tab-bar" flexDirection="row" columnGap={1}>
      {JEV_TABS.map(tab => (
        <Button
          key={`tab-${tab.id}`}
          plain
          dimColor={activeTab !== tab.id}
          hotkey={tab.hotkey}
          label={tab.label}
          onPress={() => onSelectTab(tab.id)}
        />
      ))}
    </Box>
  )
}

export function EvidenceTab(
  kit: TabKit,
  props: {
    evidence: readonly EvidenceEntry[]
    selectedId: string | null
    columns: number
    onSelect: (id: string | null) => void
  },
) {
  const { Box, Button, Text } = kit
  const { evidence, selectedId, columns, onSelect } = props
  const latest = latestByKind(evidence)
  const shown = evidence.slice(-14)
  const hidden = evidence.length - shown.length
  const selected = selectedId === null ? undefined : evidence.find(e => e.id === selectedId)
  const cmdRoom = Math.max(16, columns - 22)

  return (
    <Box key="tab-evidence-body" flexDirection="column" rowGap={1}>
      <Text bold dimColor>── Evidencias</Text>
      <Box key="ev-summary" flexDirection="row" columnGap={2}>
        {EVIDENCE_KINDS.map(kind => {
          const item = latest[kind]
          if (item === undefined) {
            return <Text key={`sum-${kind}`} dimColor>{`${kind}: -`}</Text>
          }
          return (
            <Text key={`sum-${kind}`} color={item.ok ? 'success' : 'error'}>
              {`${kind}: ${item.ok ? '✓' : '✗'}`}
            </Text>
          )
        })}
        <Text dimColor>{`${evidence.length} total`}</Text>
      </Box>
      {hidden > 0 && <Text dimColor>{`+${hidden} anteriores`}</Text>}
      {shown.length === 0 ? (
        <Text dimColor>Nenhuma evidencia registrada nesta sessao.</Text>
      ) : (
        <Box key="ev-list" flexDirection="column">
          {shown.map(entry => {
            const mark = entry.ok ? '✓' : '✗'
            const color = entry.ok ? 'success' : 'error'
            const isSelected = selected?.id === entry.id
            const dur = entry.durationMs !== undefined ? elapsedWord(entry.durationMs) : ''
            const label = `${isSelected ? '▾' : '▸'} [${entry.kind}] ${fit(entry.command, cmdRoom)}`
            return (
              <Box key={`ev-${entry.id}`} flexDirection="row" columnGap={1}>
                <Text color={color}>{mark}</Text>
                <Button
                  key={`ev-btn-${entry.id}`}
                  plain
                  dimColor={!isSelected}
                  label={label}
                  onPress={() => onSelect(isSelected ? null : entry.id)}
                />
                <Box flexGrow={1} />
                {dur !== '' && <Text dimColor>{dur}</Text>}
              </Box>
            )
          })}
        </Box>
      )}
      {selected !== undefined && (
        <Box key="ev-detail" flexDirection="column" borderStyle="round" borderDimColor paddingX={1}>
          <Box flexDirection="row" columnGap={1}>
            <Text bold color={selected.ok ? 'success' : 'error'}>
              {`${selected.ok ? '✓ passou' : selected.isInterrupted ? '✗ interrompido' : '✗ falhou'} · ${selected.kind}`}
            </Text>
            <Box flexGrow={1} />
            <Button key="ev-close" plain dimColor label="fechar" onPress={() => onSelect(null)} />
          </Box>
          <Text wrap="truncate-end">{`comando: ${selected.command}`}</Text>
          <Box flexDirection="row" columnGap={2}>
            {selected.exitCode !== undefined && selected.exitCode !== null && (
              <Text dimColor>{`exit: ${selected.exitCode}`}</Text>
            )}
            {selected.durationMs !== undefined && (
              <Text dimColor>{`duracao: ${elapsedWord(selected.durationMs)}`}</Text>
            )}
            <Text dimColor>{`origem: ${selected.agentId ?? 'principal'}`}</Text>
          </Box>
          {selected.output !== undefined && selected.output !== '' && (
            <Box flexDirection="column" marginTop={1}>
              {selected.output
                .split('\n')
                .slice(0, 6)
                .map((line, i) => (
                  <Text key={`ev-out-${i}`} dimColor wrap="truncate-end">
                    {fit(line, Math.max(20, columns - 6))}
                  </Text>
                ))}
            </Box>
          )}
        </Box>
      )}
    </Box>
  )
}

export function TasksTab(
  kit: TabKit,
  props: {
    plan: HarnessPlan | null
    delegations: readonly DelegationRow[]
    columns: number
  },
) {
  const { Box, Text } = kit
  const { plan, delegations, columns } = props
  const room = Math.max(16, columns - 12)

  if (plan !== null && plan.tasks.length > 0) {
    const counts = countTasks(plan)
    return (
      <Box key="tab-tasks-body" flexDirection="column" rowGap={1}>
        <Box flexDirection="row" columnGap={1}>
          <Text bold dimColor>── Tarefas</Text>
          <Text dimColor>{`${counts.settled}/${counts.total}`}</Text>
        </Box>
        <Text bold wrap="truncate-end">{plan.objective}</Text>
        <Box flexDirection="column" rowGap={1}>
          {plan.tasks.map((task, idx) => {
            const mark = ROW_MARK[task.state]
            const roleMeta = `${task.role}${task.writes ? '*' : ''} · ${shortModel(task.model)}${task.effort ? ` · ${task.effort}` : ''}`
            return (
              <Box key={`t-${task.id}`} flexDirection="column">
                <Box flexDirection="row" columnGap={1}>
                  <Text {...hueProps(mark.hue)}>{mark.glyph}</Text>
                  <Text dimColor>{`${idx + 1}.`}</Text>
                  <Text bold wrap="truncate-end">{fit(task.title, room)}</Text>
                  <Box flexGrow={1} />
                  <Text {...hueProps(mark.hue)}>{task.state}</Text>
                </Box>
                <Box paddingLeft={3} flexDirection="column">
                  <Text dimColor wrap="truncate-end">{`${task.id} · ${roleMeta}`}</Text>
                  {task.deps.length > 0 && (
                    <Text dimColor wrap="truncate-end">{`deps: ${task.deps.join(', ')}`}</Text>
                  )}
                  {task.checks.length > 0 && (
                    <Text dimColor wrap="truncate-end">{`checks: ${task.checks.join('; ')}`}</Text>
                  )}
                  {task.verdict !== undefined && (
                    <Text color={task.verdict === 'CHANGES_REQUIRED' ? 'error' : 'success'}>
                      {`verdict: ${task.verdict}`}
                    </Text>
                  )}
                  {task.note !== undefined && task.note !== '' && (
                    <Text color={task.state === 'failed' ? 'error' : 'warning'} wrap="truncate-end">
                      {`nota: ${task.note}`}
                    </Text>
                  )}
                </Box>
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  }

  if (delegations.length > 0) {
    return (
      <Box key="tab-tasks-body" flexDirection="column" rowGap={1}>
        <Text bold dimColor>── Delegacoes</Text>
        {delegations.map((row, idx) => {
          const color = row.state === 'done' ? 'success' : row.state === 'failed' ? 'error' : row.state === 'running' ? 'claude' : 'dim'
          return (
            <Box key={`del-${row.id}`} flexDirection="column">
              <Box flexDirection="row" columnGap={1}>
                <Text {...hueProps(color)}>{row.state === 'done' ? '✓' : row.state === 'failed' ? '✗' : '●'}</Text>
                <Text dimColor>{`${idx + 1}.`}</Text>
                <Text bold wrap="truncate-end">{fit(row.task, room)}</Text>
                <Box flexGrow={1} />
                <Text {...hueProps(color)}>{row.state}</Text>
              </Box>
              <Box paddingLeft={3}>
                <Text dimColor wrap="truncate-end">{`${row.class} · ${row.worker} · ${row.model} · ${row.effort}`}</Text>
              </Box>
            </Box>
          )
        })}
      </Box>
    )
  }

  return (
    <Box key="tab-tasks-body" flexDirection="column" rowGap={1}>
      <Text bold dimColor>── Tarefas</Text>
      <Text dimColor>Nenhuma tarefa planejada.</Text>
    </Box>
  )
}

export function DoctorTab(
  kit: TabKit,
  props: {
    checks: readonly DoctorCheck[]
    showPassing: boolean
    columns: number
    onRun: () => void
    onTogglePassing: () => void
  },
) {
  const { Box, Button, Text } = kit
  const { checks, showPassing, columns, onRun, onTogglePassing } = props
  const { shown, passingCount } = visibleDoctorChecks(checks, showPassing)
  const toggleLabel = showPassing ? `o: Ocultar OK (${passingCount})` : `o: Mostrar OK (${passingCount})`

  return (
    <Box key="tab-doctor-body" flexDirection="column" rowGap={1}>
      <Text bold dimColor>── Doctor</Text>
      <Box key="doc-actions" flexDirection="row" columnGap={2}>
        <Button key="doc-run" label="Check/Refresh" variant="primary" hotkey="r" onPress={onRun} />
        <Button key="doc-toggle-ok" plain hotkey="o" label={toggleLabel} onPress={onTogglePassing} />
      </Box>
      {checks.length === 0 ? (
        <Text dimColor>Nenhum check executado. Clique Check/Refresh ou rode /jev doctor.</Text>
      ) : (
        <Box flexDirection="column" rowGap={1}>
          <Text dimColor>{formatDoctorSummary(checks)}</Text>
          {shown.length === 0 ? (
            <Text color="success">{`✓ Todos os ${passingCount} checks passaram.`}</Text>
          ) : (
            shown.map(check => (
              <Box key={`doc-${check.id}`} flexDirection="column">
                <Box flexDirection="row" columnGap={1}>
                  <Text color={check.ok ? 'success' : 'error'}>{check.ok ? '✓' : '✗'}</Text>
                  <Text bold>{check.label}</Text>
                  <Text dimColor wrap="truncate-end">{fit(check.detail, Math.max(16, columns - check.label.length - 6))}</Text>
                </Box>
                {!check.ok && check.fix !== undefined && (
                  <Box paddingLeft={2}>
                    <Text color="warning" wrap="truncate-end">{`fix: ${check.fix}`}</Text>
                  </Box>
                )}
              </Box>
            ))
          )}
        </Box>
      )}
    </Box>
  )
}

export function evidenceFallbackText(evidence: readonly EvidenceEntry[]): string {
  const latest = latestByKind(evidence)
  const summary = EVIDENCE_KINDS.map(k => `${k}:${latest[k] === undefined ? '-' : latest[k]?.ok ? '✓' : '✗'}`).join(' ')
  if (evidence.length === 0) return `${summary}\nNenhuma evidencia registrada.`
  const lines = evidence.slice(-10).map(e => `${e.ok ? '✓' : '✗'} [${e.kind}] ${e.command}`)
  return [summary, ...lines].join('\n')
}

export function tasksFallbackText(plan: HarnessPlan | null, delegations: readonly DelegationRow[]): string {
  if (plan !== null && plan.tasks.length > 0) {
    return plan.tasks
      .map((t, i) => `${i + 1}. [${t.state}] ${t.title} (${t.role}/${shortModel(t.model)}${t.effort ? `/${t.effort}` : ''})`)
      .join('\n')
  }
  if (delegations.length > 0) {
    return delegations.map((d, i) => `${i + 1}. [${d.state}] ${d.task} (${d.worker}/${d.model}/${d.effort})`).join('\n')
  }
  return 'Nenhuma tarefa planejada.'
}
