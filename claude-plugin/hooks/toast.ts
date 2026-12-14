import type { EngineInterface, PluginOptions } from 'claude-code'
import { redactSecrets } from './receipts'

export type ToastMode = 'all' | 'important' | 'off'
export type ToastSeverity = 'info' | 'warn' | 'error' | 'success'

export interface ToastOptions {
  source: string
  text: string
  severity?: ToastSeverity
  dedupeKey?: string
  mode?: ToastMode
  ttlMs?: number
  timeoutMs?: number
  force?: boolean
  nowMs?: number
  options?: PluginOptions | { toastMode?: unknown }
}

export const TOAST_WINDOW_MS = 60_000
export const TOAST_RATE_CAP = 4
export const MAX_TOAST_CHARS = 220

const MAX_DEDUPE_ENTRIES = 512
const MAX_SOURCE_BUCKETS = 128

const ANSI_EXT_RE = new RegExp(
  [
    '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)',
    '\\x1b[PX^_][^\\x1b]*(?:\\x1b\\\\)',
    '\\x1b\\][^\\x07\\x1b\\n]*(?:\\x07|\\x1b\\\\)?',
    '\\x1b[PX^_][^\\x1b\\n]*(?:\\x1b\\\\)?',
    '\\x1b\\[[0-?]*[ -/]*[@-~]',
    '\\x1b[ -/]*[0-~]',
    '\\x1b',
    '[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]',
  ].join('|'),
  'g',
)

const BIDI_INVISIBLE_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g
const HOME_PATH_RE = /(?<![A-Za-z0-9._\-/])\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/|[^A-Za-z0-9._-]|$)/g

type SourceBucket = {
  timestamps: number[]
  suppressed: number
}

let configuredMode: ToastMode = 'all'
let clockFn: () => number = () => Date.now()
let lastMonotonicMs = Number.NEGATIVE_INFINITY
const dedupeMap = new Map<string, number>()
const sourceBuckets = new Map<string, SourceBucket>()

export function normalizeToastMode(raw: unknown): ToastMode {
  if (typeof raw !== 'string') return 'all'
  const clean = raw.trim().toLowerCase()
  if (clean === 'all' || clean === 'important' || clean === 'off') return clean
  return 'all'
}

export function configureToastPolicy(options?: PluginOptions | { toastMode?: unknown } | null): void {
  configuredMode = normalizeToastMode(options?.toastMode)
}

export function setToastClock(fn: () => number): void {
  clockFn = fn
  lastMonotonicMs = Number.NEGATIVE_INFINITY
}

export function resetToastPolicy(options?: PluginOptions | { toastMode?: unknown }): void {
  dedupeMap.clear()
  sourceBuckets.clear()
  clockFn = () => Date.now()
  lastMonotonicMs = Number.NEGATIVE_INFINITY
  configuredMode = options !== undefined ? normalizeToastMode(options.toastMode) : 'all'
}

export function getToastSuppressedCount(source?: string): number {
  if (source !== undefined) {
    return sourceBuckets.get(source.trim() || 'harness')?.suppressed ?? 0
  }
  let total = 0
  for (const bucket of sourceBuckets.values()) total += bucket.suppressed
  return total
}

export function washToastText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  const stripped = raw.replace(ANSI_EXT_RE, '').replace(BIDI_INVISIBLE_RE, '')
  const redacted = redactSecrets(stripped)
  const homeCollapsed = redacted.replace(HOME_PATH_RE, '~')
  const collapsed = homeCollapsed.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return ''
  if (collapsed.length <= MAX_TOAST_CHARS) return collapsed
  let cut = MAX_TOAST_CHARS - 1
  const code = collapsed.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  return `${collapsed.slice(0, cut).trimEnd()}…`
}

function readMonotonicNow(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override)) return override
  const raw = clockFn()
  if (!Number.isFinite(raw)) {
    return lastMonotonicMs === Number.NEGATIVE_INFINITY ? 0 : lastMonotonicMs
  }
  if (raw >= lastMonotonicMs) lastMonotonicMs = raw
  return lastMonotonicMs
}

function pruneDedupe(now: number): void {
  for (const [key, ts] of dedupeMap) {
    if (now - ts >= TOAST_WINDOW_MS) dedupeMap.delete(key)
  }
  while (dedupeMap.size > MAX_DEDUPE_ENTRIES) {
    const oldest = dedupeMap.keys().next().value
    if (oldest === undefined) break
    dedupeMap.delete(oldest)
  }
}

function getBucket(source: string, now: number): SourceBucket {
  let bucket = sourceBuckets.get(source)
  if (bucket === undefined) {
    bucket = { timestamps: [], suppressed: 0 }
    sourceBuckets.set(source, bucket)
    while (sourceBuckets.size > MAX_SOURCE_BUCKETS) {
      const oldest = sourceBuckets.keys().next().value
      if (oldest === undefined || oldest === source) break
      sourceBuckets.delete(oldest)
    }
  }
  const cutoff = now - TOAST_WINDOW_MS
  let keepFrom = 0
  while (keepFrom < bucket.timestamps.length && (bucket.timestamps[keepFrom] ?? 0) <= cutoff) {
    keepFrom += 1
  }
  if (keepFrom > 0) bucket.timestamps.splice(0, keepFrom)
  return bucket
}

function resolveMode(opts: ToastOptions): ToastMode {
  if (opts.mode !== undefined) return normalizeToastMode(opts.mode)
  if (opts.options !== undefined) return normalizeToastMode((opts.options as { toastMode?: unknown }).toastMode)
  return configuredMode
}

function dispatchToUi($: EngineInterface, text: string, timeoutMs: number | undefined): boolean {
  try {
    const res: unknown =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? $.ui.toast(text, { timeoutMs })
        : $.ui.toast(text)
    if (res !== null && typeof res === 'object' && typeof (res as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(res).catch(() => undefined)
    }
    return true
  } catch {
    return false
  }
}

export type ToastOutcome = 'sent' | 'suppressed' | 'failed'

export function notifyToast($: EngineInterface, opts: ToastOptions): boolean {
  return deliverToast($, opts) === 'sent'
}

export function deliverToast($: EngineInterface, opts: ToastOptions): ToastOutcome {
  const severity: ToastSeverity = opts.severity ?? 'info'
  const mode = resolveMode(opts)
  const force = opts.force === true

  if (!force) {
    if (mode === 'off') return 'suppressed'
    if (mode === 'important' && severity !== 'warn' && severity !== 'error') return 'suppressed'
  }

  const text = washToastText(opts.text)
  if (text.length === 0) return 'suppressed'

  const source = opts.source.trim() || 'harness'
  const timeoutMs = opts.timeoutMs ?? opts.ttlMs

  if (force) {
    return dispatchToUi($, text, timeoutMs) ? 'sent' : 'failed'
  }

  const now = readMonotonicNow(opts.nowMs)
  pruneDedupe(now)

  const keyPart = opts.dedupeKey !== undefined && opts.dedupeKey.length > 0 ? opts.dedupeKey : text
  const compositeKey = `${source}\0${keyPart}`
  const prevAt = dedupeMap.get(compositeKey)
  if (prevAt !== undefined && now - prevAt < TOAST_WINDOW_MS) {
    return 'suppressed'
  }

  const bucket = getBucket(source, now)
  if (bucket.timestamps.length >= TOAST_RATE_CAP) {
    bucket.suppressed += 1
    return 'suppressed'
  }

  if (!dispatchToUi($, text, timeoutMs)) return 'failed'

  dedupeMap.set(compositeKey, now)
  bucket.timestamps.push(now)
  return 'sent'
}
