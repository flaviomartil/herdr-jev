export type Signal = 'running' | 'waiting' | 'slow' | 'quiet' | 'done' | 'failed' | 'gone'

export type SignalInput = {
  end: 'done' | 'failed' | null
  gone: boolean
  waiting: boolean
  idleMs: number
}

export const SLOW_MS = 30_000
export const QUIET_MS = 120_000

export type SignalView = {
  glyph: string
  color: string
  word: string
  needsAttention: boolean
  toast: ((label: string) => string) | null
}

export const SIGNAL_VIEW: Record<Signal, SignalView> = {
  running: { glyph: '●', color: 'success', word: 'working', needsAttention: false, toast: null },
  waiting: { glyph: '!', color: 'warning', word: 'waiting approval', needsAttention: true, toast: label => `${label} is waiting for approval` },
  slow: { glyph: '…', color: 'warning', word: 'slow', needsAttention: true, toast: label => `${label} is slow` },
  quiet: { glyph: 'z', color: 'inactive', word: 'quiet', needsAttention: true, toast: label => `${label} has been quiet for over 2m` },
  done: { glyph: '✓', color: 'success', word: 'done', needsAttention: false, toast: null },
  failed: { glyph: '✗', color: 'error', word: 'failed', needsAttention: true, toast: label => `${label} failed` },
  gone: { glyph: '○', color: 'inactive', word: 'missing', needsAttention: true, toast: label => `${label} disappeared from agent list` },
}

export function classifySignal(input: SignalInput): Signal {
  if (input.end !== null) return input.end
  if (input.gone) return 'gone'
  if (input.waiting) return 'waiting'
  if (input.idleMs > QUIET_MS) return 'quiet'
  if (input.idleMs > SLOW_MS) return 'slow'
  return 'running'
}
