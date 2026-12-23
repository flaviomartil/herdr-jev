import type { EngineInterface } from 'claude-code'
import type { HarnessUsage } from '../types'

export type RoutingClient = 'claude' | 'codex' | 'antigravity' | 'kimi' | 'opencode'
export type RoutingEffort = 'standard' | 'high' | 'xhigh' | 'max'
export type CanonicalRole = 'advisor' | 'reviewer' | 'implementer' | 'bulk'

export type RoutingPin = {
  client: RoutingClient
  model: string
  effort?: RoutingEffort
  fallback?: 'auto' | 'strict'
}

export type CrossHarnessConfig = {
  mode: 'auto' | 'mapped' | 'disabled'
  peers?: RoutingClient[]
}

export type RoutingConfig = {
  pins: Record<string, RoutingPin>
  overrides: Record<string, string>
  crossHarness?: CrossHarnessConfig
  accounts?: Record<string, unknown>
}

export const EMPTY_ROUTING_CONFIG: RoutingConfig = {
  pins: {},
  overrides: {},
}

const VALID_CLIENTS = new Set<RoutingClient>(['claude', 'codex', 'antigravity', 'kimi', 'opencode'])
const VALID_EFFORTS = new Set<RoutingEffort>(['standard', 'high', 'xhigh', 'max'])
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/

const CLIENT_ALIASES: Record<string, RoutingClient> = {
  claude: 'claude',
  'claude-subagent': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  agy: 'antigravity',
  kimi: 'kimi',
  opencode: 'opencode',
}

const ROLE_ALIASES: Record<string, CanonicalRole> = {
  advisor: 'advisor',
  architect: 'advisor',
  architecture: 'advisor',
  reviewer: 'reviewer',
  review: 'reviewer',
  implementer: 'implementer',
  implement: 'implementer',
  feature: 'implementer',
  fix: 'implementer',
  bulk: 'bulk',
  reader: 'bulk',
  researcher: 'bulk',
  explore: 'bulk',
  search: 'bulk',
  summary: 'bulk',
  mechanical: 'bulk',
}

const MODEL_ALIASES: Record<RoutingClient, Record<string, string>> = {
  codex: {
    luna: 'gpt-6-luna',
    terra: 'gpt-6.1-terra',
    sol: 'gpt-6.2-sol',
    astra: 'gpt-6.2-astra',
  },
  claude: {
    fable: 'claude-fable-5-2',
    'fable-5': 'claude-fable-5-2',
    opus: 'claude-opus-5-5',
    'opus-5': 'claude-opus-5-5',
    sonnet: 'claude-sonnet-5-5',
    'sonnet-5': 'claude-sonnet-5-5',
    haiku: 'claude-haiku-5-5',
    'haiku-5': 'claude-haiku-5-5',
  },
  antigravity: {
    orchestrator: 'gemini-pro-orchestrator',
    neon: 'gemini-4-neon',
    carbon: 'gemini-4-carbon',
    hydrogen: 'gemini-4-hydrogen',
    pro: 'gemini-4-neon',
    flash: 'gemini-4-hydrogen',
  },
  kimi: {
    pro: 'kimi-code/k3.1-pro',
    'k3.1-pro': 'kimi-code/k3.1-pro',
    coding: 'kimi-code/kimi-for-coding',
    'kimi-for-coding': 'kimi-code/kimi-for-coding',
    fast: 'kimi-code/kimi-for-coding-highspeed',
    highspeed: 'kimi-code/kimi-for-coding-highspeed',
    'kimi-for-coding-highspeed': 'kimi-code/kimi-for-coding-highspeed',
    k3: 'kimi-code/k3',
  },
  opencode: {
    pro: 'opencode-go/gpt-6-luna',
    coding: 'opencode-go/gpt-6-luna',
    fast: 'opencode-go/glm-5.3-flash',
  },
}

export type WorkerTarget = {
  client: RoutingClient
  worker: 'claude-subagent' | 'codex' | 'agy' | 'kimi' | 'opencode'
  model: string
  effort: RoutingEffort
}

export const PEER_TIER_DEFAULTS: Record<CanonicalRole, readonly WorkerTarget[]> = {
  advisor: [
    { client: 'codex', worker: 'codex', model: 'gpt-6.2-astra', effort: 'max' },
    { client: 'antigravity', worker: 'agy', model: 'gemini-pro-orchestrator', effort: 'high' },
    { client: 'kimi', worker: 'kimi', model: 'kimi-code/k3.1-pro', effort: 'standard' },
  ],
  reviewer: [
    { client: 'codex', worker: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
    { client: 'antigravity', worker: 'agy', model: 'gemini-4-carbon', effort: 'high' },
    { client: 'kimi', worker: 'kimi', model: 'kimi-code/k3.1-pro', effort: 'standard' },
  ],
  implementer: [
    { client: 'codex', worker: 'codex', model: 'gpt-6.1-terra', effort: 'xhigh' },
    { client: 'antigravity', worker: 'agy', model: 'gemini-4-neon', effort: 'xhigh' },
    { client: 'kimi', worker: 'kimi', model: 'kimi-code/kimi-for-coding', effort: 'standard' },
  ],
  bulk: [
    { client: 'codex', worker: 'codex', model: 'gpt-6-luna', effort: 'xhigh' },
    { client: 'antigravity', worker: 'agy', model: 'gemini-4-hydrogen', effort: 'xhigh' },
    { client: 'kimi', worker: 'kimi', model: 'kimi-code/kimi-for-coding-highspeed', effort: 'standard' },
  ],
}

export function normalizeClient(raw: string): RoutingClient | null {
  return CLIENT_ALIASES[raw.trim().toLowerCase()] ?? null
}

export function normalizeRole(raw: string): CanonicalRole | null {
  return ROLE_ALIASES[raw.trim().toLowerCase()] ?? null
}

export function workerForClient(client: RoutingClient): 'claude-subagent' | 'codex' | 'agy' | 'kimi' | 'opencode' {
  if (client === 'claude') return 'claude-subagent'
  if (client === 'antigravity') return 'agy'
  return client
}

export function clientForWorker(worker: string): RoutingClient | null {
  return normalizeClient(worker)
}

export function resolveModelAlias(client: RoutingClient, modelOrAlias: string): string {
  const trimmed = modelOrAlias.trim()
  const mapped = MODEL_ALIASES[client]?.[trimmed.toLowerCase()]
  return mapped ?? trimmed
}

export function claudeTierFromModel(model: string): 'fable' | 'opus' | 'sonnet' | 'haiku' | null {
  const lower = model.toLowerCase()
  if (lower.includes('fable')) return 'fable'
  if (lower.includes('opus')) return 'opus'
  if (lower.includes('sonnet')) return 'sonnet'
  if (lower.includes('haiku')) return 'haiku'
  return null
}

export function roleForClaudeFamily(fam: string): CanonicalRole | null {
  const lower = fam.toLowerCase()
  if (lower === 'fable') return 'advisor'
  if (lower === 'opus') return 'reviewer'
  if (lower === 'sonnet') return 'implementer'
  if (lower === 'haiku') return 'bulk'
  return null
}

export function normalizePinKey(raw: string, defaultSource: RoutingClient = 'claude'): string | null {
  const trimmed = raw.trim().toLowerCase().replace(':', '.')
  if (trimmed === '') return null
  const dot = trimmed.indexOf('.')
  if (dot < 0) {
    const role = normalizeRole(trimmed)
    return role === null ? null : `${defaultSource}.${role}`
  }
  const rawSource = trimmed.slice(0, dot)
  const role = normalizeRole(trimmed.slice(dot + 1))
  if (role === null) return null
  if (rawSource === '*') return `*.${role}`
  const source = normalizeClient(rawSource)
  if (source === null) return null
  return `${source}.${role}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseRoutingConfig(text: string): RoutingConfig {
  if (text.trim() === '') return { pins: {}, overrides: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { pins: {}, overrides: {} }
  }
  if (!isRecord(parsed)) return { pins: {}, overrides: {} }

  const pins: Record<string, RoutingPin> = {}
  if (isRecord(parsed.pins)) {
    for (const [rawKey, rawVal] of Object.entries(parsed.pins)) {
      if (!isRecord(rawVal)) continue
      const client = typeof rawVal.client === 'string' ? normalizeClient(rawVal.client) : null
      const model = typeof rawVal.model === 'string' ? rawVal.model.trim() : ''
      if (client === null || !MODEL_RE.test(model)) continue
      const resolvedModel = resolveModelAlias(client, model)
      const effort = typeof rawVal.effort === 'string' && VALID_EFFORTS.has(rawVal.effort as RoutingEffort)
        ? (rawVal.effort as RoutingEffort)
        : undefined
      const fallback = rawVal.fallback === 'strict' || rawVal.fallback === 'auto' ? rawVal.fallback : undefined
      pins[rawKey.trim().toLowerCase()] = {
        client,
        model: resolvedModel,
        ...(effort === undefined ? {} : { effort }),
        ...(fallback === undefined ? {} : { fallback }),
      }
    }
  }

  const overrides: Record<string, string> = {}
  if (isRecord(parsed.overrides)) {
    for (const [k, v] of Object.entries(parsed.overrides)) {
      if (typeof v === 'string' && MODEL_RE.test(v.trim())) {
        overrides[k.trim().toLowerCase()] = v.trim()
      }
    }
  }

  let crossHarness: CrossHarnessConfig | undefined
  if (isRecord(parsed.crossHarness)) {
    const mode = parsed.crossHarness.mode
    if (mode === 'auto' || mode === 'mapped' || mode === 'disabled') {
      const peers = Array.isArray(parsed.crossHarness.peers)
        ? parsed.crossHarness.peers
            .map(p => (typeof p === 'string' ? normalizeClient(p) : null))
            .filter((p): p is RoutingClient => p !== null && VALID_CLIENTS.has(p))
        : undefined
      crossHarness = { mode, ...(peers === undefined ? {} : { peers }) }
    }
  }

  const accounts = isRecord(parsed.accounts) ? parsed.accounts : undefined

  return {
    pins,
    overrides,
    ...(crossHarness === undefined ? {} : { crossHarness }),
    ...(accounts === undefined ? {} : { accounts }),
  }
}

export function lookupPin(
  cfg: RoutingConfig,
  roleOrClass: string,
  source: RoutingClient = 'claude',
): { key: string; pin: RoutingPin } | null {
  const canonical = normalizeRole(roleOrClass)
  if (canonical === null) return null
  const candidates =
    canonical === 'bulk'
      ? [`${source}.bulk`, `${source}.reader`, `${source}.researcher`, '*.bulk', '*.reader', '*.researcher', 'bulk', 'reader', 'researcher']
      : [`${source}.${canonical}`, `*.${canonical}`, canonical]
  for (const key of candidates) {
    const pin = cfg.pins[key]
    if (pin !== undefined) return { key, pin }
  }
  return null
}

export function formatPinnedLine(cfg: RoutingConfig, source: RoutingClient = 'claude'): string | null {
  const entries = Object.entries(cfg.pins).filter(
    ([key]) => !key.includes('.') || key.startsWith(`${source}.`) || key.startsWith('*.'),
  )
  if (entries.length === 0) return null
  const parts = entries.slice(0, 3).map(([key, pin]) => {
    const role = key.startsWith(`${source}.`) ? key.slice(source.length + 1) : key
    const effort = pin.effort === undefined ? '' : ` · ${pin.effort}`
    return `${role} -> ${pin.client}/${pin.model}${effort}`
  })
  const extra = entries.length > 3 ? ` · +${entries.length - 3}` : ''
  return `Pinned: ${parts.join(' · ')}${extra}`
}

export type LocalModelsPatch = {
  claude?: Partial<Record<'haiku' | 'sonnet' | 'opus' | 'fable', string>>
  codex?: Partial<Record<'luna' | 'terra' | 'sol' | 'astra', string>>
  agy?: Partial<Record<'flash' | 'pro' | 'hydrogen' | 'neon' | 'carbon' | 'orchestrator', string>>
  kimi?: Partial<Record<'fast' | 'coding' | 'pro', string>>
  opencode?: Partial<Record<'fast' | 'coding' | 'pro', string>>
}

export function parseModelsLocalJson(text: string): LocalModelsPatch {
  if (text.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (!isRecord(parsed)) return {}
  const out: LocalModelsPatch = {}
  const clients = isRecord(parsed.clients) ? parsed.clients : parsed

  const extractRoleModel = (roles: unknown, ...names: string[]): string | undefined => {
    if (!isRecord(roles)) return undefined
    for (const name of names) {
      const entry = roles[name]
      if (typeof entry === 'string' && MODEL_RE.test(entry.trim())) return entry.trim()
      if (isRecord(entry) && typeof entry.model === 'string' && MODEL_RE.test(entry.model.trim())) return entry.model.trim()
    }
    return undefined
  }

  const claude = isRecord(clients.claude) ? clients.claude : null
  if (claude !== null) {
    const roles = isRecord(claude.roles) ? claude.roles : claude
    const haiku = extractRoleModel(roles, 'haiku', 'bulk', 'reader')
    const sonnet = extractRoleModel(roles, 'sonnet', 'implementer')
    const opus = extractRoleModel(roles, 'opus', 'reviewer')
    const fable = extractRoleModel(roles, 'fable', 'advisor')
    const patch: NonNullable<LocalModelsPatch['claude']> = {}
    if (haiku !== undefined) patch.haiku = haiku
    if (sonnet !== undefined) patch.sonnet = sonnet
    if (opus !== undefined) patch.opus = opus
    if (fable !== undefined) patch.fable = fable
    if (Object.keys(patch).length > 0) out.claude = patch
  }

  const codex = isRecord(clients.codex) ? clients.codex : null
  if (codex !== null) {
    const roles = isRecord(codex.roles) ? codex.roles : codex
    const luna = extractRoleModel(roles, 'luna', 'bulk', 'reader')
    const terra = extractRoleModel(roles, 'terra', 'implementer')
    const sol = extractRoleModel(roles, 'sol', 'reviewer')
    const astra = extractRoleModel(roles, 'astra', 'advisor')
    const patch: NonNullable<LocalModelsPatch['codex']> = {}
    if (luna !== undefined) patch.luna = luna
    if (terra !== undefined) patch.terra = terra
    if (sol !== undefined) patch.sol = sol
    if (astra !== undefined) patch.astra = astra
    if (Object.keys(patch).length > 0) out.codex = patch
  }

  const agy = isRecord(clients.antigravity) ? clients.antigravity : isRecord(clients.agy) ? clients.agy : null
  if (agy !== null) {
    const roles = isRecord(agy.roles) ? agy.roles : agy
    const flash = extractRoleModel(roles, 'flash', 'hydrogen', 'bulk', 'reader')
    const pro = extractRoleModel(roles, 'pro', 'neon', 'implementer')
    const hydrogen = extractRoleModel(roles, 'hydrogen', 'bulk', 'reader', 'flash')
    const neon = extractRoleModel(roles, 'neon', 'implementer', 'pro')
    const carbon = extractRoleModel(roles, 'carbon', 'reviewer')
    const orchestrator = extractRoleModel(roles, 'orchestrator', 'advisor')
    const patch: NonNullable<LocalModelsPatch['agy']> = {}
    if (flash !== undefined) patch.flash = flash
    if (pro !== undefined) patch.pro = pro
    if (hydrogen !== undefined) patch.hydrogen = hydrogen
    if (neon !== undefined) patch.neon = neon
    if (carbon !== undefined) patch.carbon = carbon
    if (orchestrator !== undefined) patch.orchestrator = orchestrator
    if (Object.keys(patch).length > 0) out.agy = patch
  }

  const kimi = isRecord(clients.kimi) ? clients.kimi : null
  if (kimi !== null) {
    const roles = isRecord(kimi.roles) ? kimi.roles : kimi
    const fast = extractRoleModel(roles, 'fast', 'bulk', 'reader')
    const coding = extractRoleModel(roles, 'coding', 'implementer')
    const pro = extractRoleModel(roles, 'pro', 'reviewer', 'advisor')
    const patch: NonNullable<LocalModelsPatch['kimi']> = {}
    if (fast !== undefined) patch.fast = fast
    if (coding !== undefined) patch.coding = coding
    if (pro !== undefined) patch.pro = pro
    if (Object.keys(patch).length > 0) out.kimi = patch
  }

  const opencode = isRecord(clients.opencode) ? clients.opencode : null
  if (opencode !== null) {
    const roles = isRecord(opencode.roles) ? opencode.roles : opencode
    const fast = extractRoleModel(roles, 'fast', 'bulk', 'reader')
    const coding = extractRoleModel(roles, 'coding', 'implementer')
    const pro = extractRoleModel(roles, 'pro', 'reviewer', 'advisor')
    const patch: NonNullable<LocalModelsPatch['opencode']> = {}
    if (fast !== undefined) patch.fast = fast
    if (coding !== undefined) patch.coding = coding
    if (pro !== undefined) patch.pro = pro
    if (Object.keys(patch).length > 0) out.opencode = patch
  }

  return out
}

export function applyOverridesToLocalPatch(cfg: RoutingConfig, base: LocalModelsPatch): LocalModelsPatch {
  const out: LocalModelsPatch = {
    ...(base.claude ? { claude: { ...base.claude } } : {}),
    ...(base.codex ? { codex: { ...base.codex } } : {}),
    ...(base.agy ? { agy: { ...base.agy } } : {}),
    ...(base.kimi ? { kimi: { ...base.kimi } } : {}),
    ...(base.opencode ? { opencode: { ...base.opencode } } : {}),
  }
  for (const [key, rawModel] of Object.entries(cfg.overrides)) {
    const dot = key.indexOf('.')
    if (dot < 0) continue
    const client = normalizeClient(key.slice(0, dot))
    const role = normalizeRole(key.slice(dot + 1))
    if (client === null || role === null) continue
    const model = resolveModelAlias(client, rawModel)
    if (client === 'claude') {
      out.claude ??= {}
      if (role === 'bulk') out.claude.haiku = model
      else if (role === 'implementer') out.claude.sonnet = model
      else if (role === 'reviewer') out.claude.opus = model
      else if (role === 'advisor') out.claude.fable = model
    } else if (client === 'codex') {
      out.codex ??= {}
      if (role === 'bulk') out.codex.luna = model
      else if (role === 'implementer') out.codex.terra = model
      else if (role === 'reviewer') out.codex.sol = model
      else if (role === 'advisor') out.codex.astra = model
    } else if (client === 'antigravity') {
      out.agy ??= {}
      if (role === 'bulk') {
        out.agy.flash = model
        out.agy.hydrogen = model
      } else if (role === 'implementer') {
        out.agy.pro = model
        out.agy.neon = model
      } else if (role === 'reviewer') {
        out.agy.carbon = model
      } else if (role === 'advisor') {
        out.agy.orchestrator = model
      }
    } else if (client === 'kimi') {
      out.kimi ??= {}
      if (role === 'bulk') out.kimi.fast = model
      else if (role === 'implementer') out.kimi.coding = model
      else out.kimi.pro = model
    } else if (client === 'opencode') {
      out.opencode ??= {}
      if (role === 'bulk') out.opencode.fast = model
      else if (role === 'implementer') out.opencode.coding = model
      else out.opencode.pro = model
    }
  }
  return out
}

export async function resolveConfigDir($: EngineInterface): Promise<string | null> {
  try {
    const explicit = await $.env.get('HERDR_JEV_CONFIG_DIR').catch(() => undefined)
    if (explicit !== undefined && explicit.trim() !== '') return explicit.trim().replace(/\/+$/, '')
    const legacy = await $.env.get('JEV_CONFIG_DIR').catch(() => undefined)
    if (legacy !== undefined && legacy.trim() !== '') return legacy.trim().replace(/\/+$/, '')
    const xdg = await $.env.get('XDG_CONFIG_HOME').catch(() => undefined)
    if (xdg !== undefined && xdg.trim() !== '') return `${xdg.trim().replace(/\/+$/, '')}/herdr-jev`
    const home = await $.env.get('HOME').catch(() => undefined)
    if (home === undefined || home.trim() === '') return null
    return `${home.trim().replace(/\/+$/, '')}/.config/herdr-jev`
  } catch {
    return null
  }
}

export async function resolveStateDir($: EngineInterface): Promise<string | null> {
  try {
    const explicit = await $.env.get('HERDR_JEV_STATE_DIR').catch(() => undefined)
    if (explicit !== undefined && explicit.trim() !== '') return explicit.trim().replace(/\/+$/, '')
    const xdg = await $.env.get('XDG_STATE_HOME').catch(() => undefined)
    if (xdg !== undefined && xdg.trim() !== '') return `${xdg.trim().replace(/\/+$/, '')}/herdr-jev`
    const home = await $.env.get('HOME').catch(() => undefined)
    if (home === undefined || home.trim() === '') return null
    return `${home.trim().replace(/\/+$/, '')}/.local/state/herdr-jev`
  } catch {
    return null
  }
}

let cachedRouting: { path: string; config: RoutingConfig } | null = null

export function invalidateRoutingCache(): void {
  cachedRouting = null
}

export async function readRoutingConfig($: EngineInterface): Promise<RoutingConfig> {
  const dir = await resolveConfigDir($)
  if (dir === null) return { pins: {}, overrides: {} }
  const path = `${dir}/routing.json`
  if (cachedRouting !== null && cachedRouting.path === path) return cachedRouting.config
  try {
    const raw = await $.fs.read(path)
    const config = parseRoutingConfig(typeof raw === 'string' ? raw : '')
    cachedRouting = { path, config }
    return config
  } catch {
    return { pins: {}, overrides: {} }
  }
}

export async function readModelsLocalPatch($: EngineInterface): Promise<LocalModelsPatch> {
  const dir = await resolveConfigDir($)
  if (dir === null) return {}
  try {
    const raw = await $.fs.read(`${dir}/models.local.json`)
    return parseModelsLocalJson(typeof raw === 'string' ? raw : '')
  } catch {
    return {}
  }
}

export async function writePrivateAtomic($: EngineInterface, path: string, content: string): Promise<void> {
  const st = await $.fs.stat(path).catch(() => null)
  if (st?.isLink === true) throw new Error(`Refusing to write symlink: ${path}`)
  const cut = path.lastIndexOf('/')
  const dir = cut > 0 ? path.slice(0, cut) : ''
  if (dir.length > 0) {
    await $.process
      .run(['sh', '-c', 'umask 077 && mkdir -p "$1" && chmod 700 "$1"', 'sh', dir], { timeoutMs: 5000 })
      .catch(() => undefined)
  }
  const tmp = `${path}.tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  await $.fs.write(tmp, content)
  await $.process.run(['chmod', '600', tmp], { timeoutMs: 3000 }).catch(() => undefined)
  try {
    await $.fs.rename(tmp, path)
  } catch {
    await $.fs.write(path, content)
    await $.fs.remove(tmp).catch(() => undefined)
  }
  await $.process.run(['chmod', '600', path], { timeoutMs: 3000 }).catch(() => undefined)
}

export async function saveRoutingConfig($: EngineInterface, config: RoutingConfig): Promise<string> {
  const dir = await resolveConfigDir($)
  if (dir === null) throw new Error('HOME or HERDR_JEV_CONFIG_DIR is not set.')
  const path = `${dir}/routing.json`
  const payload = `${JSON.stringify(config, null, 2)}\n`
  await writePrivateAtomic($, path, payload)
  cachedRouting = { path, config }
  return path
}

export async function setRoutingPin(
  $: EngineInterface,
  rawRole: string,
  rawTarget: string,
  rawEffort?: string,
  strict = false,
): Promise<{ ok: true; key: string; pin: RoutingPin } | { ok: false; error: string }> {
  const key = normalizePinKey(rawRole, 'claude')
  if (key === null) {
    return { ok: false, error: `Unknown role "${rawRole}". Use advisor, reviewer, implementer, or bulk (or <client>.<role>).` }
  }
  const slash = rawTarget.indexOf('/')
  if (slash <= 0 || slash === rawTarget.length - 1) {
    return { ok: false, error: `Target must be <client>/<model> (e.g. codex/luna or codex/gpt-6-luna).` }
  }
  const client = normalizeClient(rawTarget.slice(0, slash))
  if (client === null) {
    return { ok: false, error: `Unknown target client "${rawTarget.slice(0, slash)}". Use claude, codex, antigravity, kimi, or opencode.` }
  }
  const rawModel = rawTarget.slice(slash + 1).trim()
  if (!MODEL_RE.test(rawModel)) {
    return { ok: false, error: `Invalid model identifier "${rawModel}".` }
  }
  const model = resolveModelAlias(client, rawModel)
  let effort: RoutingEffort | undefined
  if (rawEffort !== undefined && rawEffort.trim() !== '') {
    const cleanEffort = rawEffort.trim().toLowerCase()
    if (!VALID_EFFORTS.has(cleanEffort as RoutingEffort)) {
      return { ok: false, error: `Invalid effort "${rawEffort}". Use standard, high, xhigh, or max.` }
    }
    effort = cleanEffort as RoutingEffort
  }
  const pin: RoutingPin = {
    client,
    model,
    ...(effort === undefined ? {} : { effort }),
    fallback: strict ? 'strict' : 'auto',
  }
  invalidateRoutingCache()
  const current = await readRoutingConfig($)
  const next: RoutingConfig = {
    ...current,
    pins: { ...current.pins, [key]: pin },
  }
  await saveRoutingConfig($, next)
  return { ok: true, key, pin }
}

export async function unsetRoutingPin(
  $: EngineInterface,
  rawRole: string,
): Promise<{ ok: true; key: string; removed: boolean } | { ok: false; error: string }> {
  const key = normalizePinKey(rawRole, 'claude')
  if (key === null) {
    return { ok: false, error: `Unknown role "${rawRole}". Use advisor, reviewer, implementer, or bulk.` }
  }
  invalidateRoutingCache()
  const current = await readRoutingConfig($)
  if (!(key in current.pins)) return { ok: true, key, removed: false }
  const pins = { ...current.pins }
  delete pins[key]
  await saveRoutingConfig($, { ...current, pins })
  return { ok: true, key, removed: true }
}

export function formatPinsReport(cfg: RoutingConfig): string {
  const entries = Object.entries(cfg.pins)
  if (entries.length === 0) {
    return 'No routing pins set. Use /jev pin <role> <client>/<model> [effort].'
  }
  const lines = entries.map(([key, pin]) => {
    const effort = pin.effort === undefined ? '' : ` (${pin.effort})`
    const mode = pin.fallback === 'strict' ? ' [strict]' : ''
    return `${key} -> ${pin.client}/${pin.model}${effort}${mode}`
  })
  return `Active routing pins:\n${lines.join('\n')}`
}

export type PersistedClaudeUsage = {
  client: 'claude'
  updatedAt: string
  updatedAtMs: number
  context: { tokens: number; window: number; percent: number } | null
  rateLimits: { kind: 'five_hour' | 'seven_day'; percentUsed: number }[]
  fiveHourPercent: number | null
  sevenDayPercent: number | null
  maxPercent: number | null
}

export function buildClaudeUsageSnapshot(usage: HarnessUsage, nowMs: number): PersistedClaudeUsage {
  const five = usage.limits.find(l => l.kind === 'five_hour')?.percentUsed ?? null
  const seven = usage.limits.find(l => l.kind === 'seven_day')?.percentUsed ?? null
  const values = [five, seven].filter((v): v is number => v !== null)
  const maxPercent = values.length > 0 ? Math.max(...values) : null
  return {
    client: 'claude',
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
    context: usage.tokens !== null && usage.window !== null && usage.percent !== null
      ? { tokens: usage.tokens, window: usage.window, percent: usage.percent }
      : null,
    rateLimits: usage.limits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed })),
    fiveHourPercent: five,
    sevenDayPercent: seven,
    maxPercent,
  }
}

function normalizeDir(value: string, home: string | undefined): string {
  const base = home !== undefined && home !== '' ? home.replace(/\/+$/, '') : undefined
  const expanded = base === undefined ? value : value === '~' ? base : value.startsWith('~/') ? `${base}/${value.slice(2)}` : value
  return expanded.replace(/\/+$/, '')
}

export async function resolveClaudeAccount($: EngineInterface): Promise<string | null> {
  try {
    const active = (await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))?.trim()
    if (active === undefined || active === '') return null
    const declared = (await readRoutingConfig($)).accounts?.claude
    if (!isRecord(declared)) return null
    const home = (await $.env.get('HOME').catch(() => undefined))?.trim()
    const wanted = normalizeDir(active, home)
    for (const [name, entry] of Object.entries(declared)) {
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name) || name === 'default' || !isRecord(entry) || !isRecord(entry.env)) continue
      const dir = entry.env.CLAUDE_CONFIG_DIR
      if (typeof dir === 'string' && dir.trim() !== '' && normalizeDir(dir.trim(), home) === wanted) return name
    }
    return null
  } catch {
    return null
  }
}

export async function persistClaudeUsage($: EngineInterface, usage: HarnessUsage | null): Promise<string | null> {
  if (usage === null) return null
  if (usage.limits.length === 0 && usage.percent === null) return null
  const stateDir = await resolveStateDir($)
  if (stateDir === null) return null
  const nowMs = await $.clock.now().catch(() => Date.now())
  const account = await resolveClaudeAccount($)
  const path = `${stateDir}/usage-claude${account === null ? '' : `@${account}`}.json`
  const payload = `${JSON.stringify(buildClaudeUsageSnapshot(usage, nowMs), null, 2)}\n`
  await writePrivateAtomic($, path, payload)
  return path
}
