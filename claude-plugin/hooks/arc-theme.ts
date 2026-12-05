import type { ThemeColors, ThemeSetArgs, ThemeStyle } from 'claude-code'

export type ArcSkinMode = 'off' | 'pane' | 'full'
export type ArcPaletteMode = 'dark' | 'light'

export type ArcPalette = {
  readonly surface0: string
  readonly surface1: string
  readonly surface2: string
  readonly surface3: string
  readonly border: string
  readonly borderSubtle: string
  readonly textPrimary: string
  readonly textSecondary: string
  readonly textMuted: string
  readonly textFaint: string
  readonly accent: string
  readonly success: string
  readonly warning: string
  readonly danger: string
  readonly diffAddText: string
  readonly diffDelText: string
  readonly diffAddBg: string
  readonly diffDelBg: string
}

export const ARC_PALETTES: Readonly<Record<ArcPaletteMode, ArcPalette>> = {
  dark: {
    surface0: '#0b0b0d',
    surface1: '#111113',
    surface2: '#18181b',
    surface3: '#1d1d22',
    border: '#27272a',
    borderSubtle: '#1f1f23',
    textPrimary: '#f4f4f5',
    textSecondary: '#b4b4bd',
    textMuted: '#8e8e98',
    textFaint: '#52525b',
    accent: '#818cf8',
    success: '#34d399',
    warning: '#fbbf24',
    danger: '#f87171',
    diffAddText: '#34d399',
    diffDelText: '#f87171',
    diffAddBg: '#0c241b',
    diffDelBg: '#2a1215',
  },
  light: {
    surface0: '#f4f4f5',
    surface1: '#fafafa',
    surface2: '#ffffff',
    surface3: '#ffffff',
    border: '#e4e4e7',
    borderSubtle: '#ececef',
    textPrimary: '#18181b',
    textSecondary: '#52525b',
    textMuted: '#66666e',
    textFaint: '#a1a1aa',
    accent: '#4f46e5',
    success: '#16a34a',
    warning: '#d97706',
    danger: '#dc2626',
    diffAddText: '#15803d',
    diffDelText: '#b91c1c',
    diffAddBg: '#ecfdf5',
    diffDelBg: '#fef2f2',
  },
}

export function normalizeArcSkinMode(value: unknown, fallback: ArcSkinMode = 'full'): ArcSkinMode {
  if (value === 'off' || value === 'pane' || value === 'full') return value
  return fallback
}

export function normalizeArcPalette(value: unknown, fallback: ArcPaletteMode = 'dark'): ArcPaletteMode {
  if (value === 'dark' || value === 'light') return value
  return fallback
}

export function arcColors(palette: ArcPaletteMode = 'dark'): ArcPalette {
  return ARC_PALETTES[palette === 'light' ? 'light' : 'dark']
}

export function arcPaneBg(palette: ArcPaletteMode = 'dark'): string {
  return palette === 'light' ? '#fafafa' : '#111113'
}

// Contrast-verified Claude Code v2.1.337 ThemeColors token table (zero Desktop paint blockers).
export const ARC_DESKTOP_COLORS: ThemeColors = {
  v: 1,
  id: 'arc',
  label: 'Arc',
  inputs: {
    light: {
      'gray-0': '#ffffff',
      'gray-10': '#fafafa',
      'gray-20': '#f4f4f5',
      'gray-30': '#f0f0f1',
      'gray-40': '#ececee',
      'gray-50': '#e8e8e9',
      'gray-60': '#e4e4e5',
      'gray-70': '#e0e0e2',
      'gray-80': '#dcdcde',
      'gray-90': '#d8d8da',
      'gray-100': '#d4d4d7',
      'gray-150': '#c1c1c5',
      'gray-200': '#aeaeb3',
      'gray-250': '#9b9ba1',
      'gray-300': '#89898f',
      'gray-350': '#77777e',
      'gray-400': '#66666e',
      'gray-450': '#616169',
      'gray-500': '#5c5c64',
      'gray-550': '#575760',
      'gray-600': '#52525b',
      'gray-650': '#48484f',
      'gray-700': '#3e3e44',
      'gray-750': '#34343a',
      'gray-800': '#2a2a2f',
      'gray-810': '#28282d',
      'gray-820': '#26262b',
      'gray-830': '#252529',
      'gray-840': '#232327',
      'gray-850': '#212125',
      'gray-860': '#1f1f23',
      'gray-870': '#1d1d21',
      'gray-880': '#1b1b1f',
      'gray-890': '#1a1a1d',
      'gray-900': '#18181b',
      'role-accent-50': '#eaf0ff',
      'role-accent-100': '#d6dfff',
      'role-accent-250': '#9dafff',
      'role-accent-300': '#8b9eff',
      'role-accent-400': '#6e79ff',
      'role-accent-450': '#6568f3',
      'role-accent-600': '#4c44ba',
      'role-accent-700': '#362e89',
      'role-accent-800': '#1d1b56',
      'role-accent-850': '#111238',
      'role-accent-fill': '#6568f3',
      'role-accent-fill-hover': '#5d5cde',
      'role-accent-on': '#000000',
      'role-danger-100': '#fcd4d3',
      'role-danger-250': '#f58f8e',
      'role-danger-300': '#f37676',
      'role-danger-400': '#ee4343',
      'role-danger-450': '#de3939',
      'role-danger-600': '#a52225',
      'role-danger-700': '#77181a',
      'role-danger-800': '#480e0f',
      'role-danger-fill': '#ca3536',
      'role-danger-fill-hover': '#b82b2d',
      'role-danger-on': '#ffffff',
      'role-success-100': '#c8ebd8',
      'role-success-250': '#68cea0',
      'role-success-400': '#00a874',
      'role-success-450': '#009d6c',
      'role-success-600': '#006947',
      'role-success-700': '#004c32',
      'role-success-800': '#122a1e',
      'role-success-fill': '#009d6c',
      'role-success-fill-hover': '#00875c',
      'role-success-on': '#000000',
      'role-warning-100': '#fddaa5',
      'role-warning-200': '#ffb035',
      'role-warning-250': '#f9a116',
      'role-warning-300': '#ea9818',
      'role-warning-600': '#7c4a0a',
      'role-warning-700': '#583105',
      'role-warning-800': '#351c01',
      'role-warning-fill': '#ffb035',
      'role-warning-fill-hover': '#ea9818',
      'role-warning-on': '#18181b',
      'role-pro-100': '#e7ddff',
      'role-pro-250': '#bfa7fa',
      'role-pro-300': '#b095f3',
      'role-pro-400': '#936cee',
      'role-pro-450': '#8454ee',
      'role-pro-600': '#5f2bbd',
      'role-pro-700': '#421d88',
      'role-pro-800': '#271053',
      'role-pro-fill': '#8454ee',
      'role-pro-fill-hover': '#773fe8',
      'role-pro-on': '#ffffff',
      'role-tooltip-bg': '#0b0b0d',
      'role-tooltip-fg': '#ffffff',
      'fill-git-added': '#158b3f',
      'fill-git-modified': '#a44b06',
      'text-git-added': '#16a34a',
      'text-git-removed': '#dc2626',
      'text-git-modified': '#b45309',
      'text-git-merged': '#8e6bd9',
      'text-git-closed': '#ff3a30',
      'text-git-conflicting': '#c5621b',
      'text-git-draft': '#737373',
      'bg-user-message': '#ffffff',
      'text-user-message': '#18181b',
      'bg-assistant-message': '#f4f4f5',
      'text-assistant-message': '#18181b',
    },
    dark: {
      'gray-0': '#ffffff',
      'gray-10': '#ffffff',
      'gray-20': '#ffffff',
      'gray-30': '#fefefd',
      'gray-40': '#f9f9fa',
      'gray-50': '#f4f4f5',
      'gray-60': '#f0f0f1',
      'gray-70': '#ebebed',
      'gray-80': '#e7e7ea',
      'gray-90': '#e3e3e6',
      'gray-100': '#dedee2',
      'gray-150': '#c9c9cf',
      'gray-200': '#b4b4bd',
      'gray-250': '#aaaab4',
      'gray-300': '#a1a1aa',
      'gray-350': '#9797a1',
      'gray-400': '#8e8e98',
      'gray-450': '#7f7f88',
      'gray-500': '#6f6f78',
      'gray-550': '#616169',
      'gray-600': '#53535a',
      'gray-650': '#44444b',
      'gray-700': '#37373d',
      'gray-750': '#2a2a30',
      'gray-800': '#1d1d22',
      'gray-810': '#1b1b20',
      'gray-820': '#1a1a1d',
      'gray-830': '#18181b',
      'gray-840': '#151518',
      'gray-850': '#111113',
      'gray-860': '#101012',
      'gray-870': '#0f0f11',
      'gray-880': '#0d0d0f',
      'gray-890': '#0c0c0e',
      'gray-900': '#0b0b0d',
      'role-accent-50': '#eaf0ff',
      'role-accent-100': '#d6dfff',
      'role-accent-250': '#9dafff',
      'role-accent-300': '#8b9eff',
      'role-accent-400': '#6e79ff',
      'role-accent-450': '#6568f3',
      'role-accent-600': '#4c44ba',
      'role-accent-700': '#362e89',
      'role-accent-800': '#1d1b56',
      'role-accent-850': '#111238',
      'role-accent-fill': '#6568f3',
      'role-accent-fill-hover': '#5d5cde',
      'role-accent-on': '#000000',
      'role-danger-100': '#fcd4d3',
      'role-danger-250': '#f58f8e',
      'role-danger-300': '#f37676',
      'role-danger-400': '#ee4343',
      'role-danger-450': '#de3939',
      'role-danger-600': '#a52225',
      'role-danger-700': '#77181a',
      'role-danger-800': '#480e0f',
      'role-danger-fill': '#de3939',
      'role-danger-fill-hover': '#ca3536',
      'role-danger-on': '#000000',
      'role-success-100': '#c8ebd8',
      'role-success-250': '#68cea0',
      'role-success-400': '#00a874',
      'role-success-450': '#009d6c',
      'role-success-600': '#006947',
      'role-success-700': '#004c32',
      'role-success-800': '#122a1e',
      'role-success-fill': '#009d6c',
      'role-success-fill-hover': '#00875c',
      'role-success-on': '#000000',
      'role-warning-100': '#fddaa5',
      'role-warning-200': '#ffb035',
      'role-warning-250': '#f9a116',
      'role-warning-300': '#ea9818',
      'role-warning-600': '#7c4a0a',
      'role-warning-700': '#583105',
      'role-warning-800': '#351c01',
      'role-warning-fill': '#ffb035',
      'role-warning-fill-hover': '#ea9818',
      'role-warning-on': '#0b0b0d',
      'role-pro-100': '#e7ddff',
      'role-pro-250': '#bfa7fa',
      'role-pro-300': '#b095f3',
      'role-pro-400': '#936cee',
      'role-pro-450': '#8454ee',
      'role-pro-600': '#5f2bbd',
      'role-pro-700': '#421d88',
      'role-pro-800': '#271053',
      'role-pro-fill': '#8454ee',
      'role-pro-fill-hover': '#773fe8',
      'role-pro-on': '#ffffff',
      'role-tooltip-bg': '#0b0b0d',
      'role-tooltip-fg': '#ffffff',
      'fill-git-added': '#34d399',
      'fill-git-modified': '#fbbf24',
      'text-git-added': '#34d399',
      'text-git-removed': '#f87171',
      'text-git-modified': '#fbbf24',
      'text-git-merged': '#b796ff',
      'text-git-closed': '#ff6159',
      'text-git-conflicting': '#fa832e',
      'text-git-draft': '#a6a6a6',
      'bg-user-message': '#18181b',
      'text-user-message': '#f4f4f5',
      'bg-assistant-message': '#0b0b0d',
      'text-assistant-message': '#f4f4f5',
    },
  },
  codeTheme: {
    light: 'github-light',
    dark: 'github-dark-dimmed',
  },
}

export const ARC_DESKTOP_STYLE: ThemeStyle = {
  UserMessage: {
    backgroundColor: 'bg-user-message',
    color: 'text-user-message',
    borderColor: 'border',
    borderWidth: 1,
    radius: 12,
    paddingX: 14,
    paddingY: 10,
    shadow: 'none',
  },
  AssistantMessage: {
    backgroundColor: 'bg-assistant-message',
    color: 'text-assistant-message',
    radius: 10,
    paddingX: 4,
    paddingY: 2,
    shadow: 'none',
  },
  ToolUse: {
    backgroundColor: 'surface-1',
    color: 'text-secondary',
    borderColor: 'border',
    borderWidth: 1,
    radius: 10,
    paddingX: 10,
    paddingY: 6,
    shadow: 'none',
  },
}

export function buildArcThemeArgs(palette: ArcPaletteMode = 'dark'): ThemeSetArgs {
  return {
    colors: ARC_DESKTOP_COLORS,
    overrideColorScheme: palette === 'light' ? 'light' : 'dark',
    style: ARC_DESKTOP_STYLE,
  }
}

export async function clearArcTheme($: any): Promise<void> {
  try {
    await $.theme.clear()
  } catch {
    // Fail open on terminal, mocks, or older Claude Code builds without $.theme.
  }
}

const STYLE_REJECT_RE = /\bstyle\b|unknown\s+attribute|unsupported\s+field/i

export async function applyArcTheme(
  $: any,
  opts: { mode: ArcSkinMode; palette: ArcPaletteMode },
): Promise<void> {
  if (opts.mode === 'off') return
  const fullArgs = buildArcThemeArgs(opts.palette)
  try {
    await $.theme.set(fullArgs)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '')
    // Only retry without `style` when an older build specifically rejects `style` / unknown attribute.
    if (!STYLE_REJECT_RE.test(msg)) return
    try {
      await $.theme.set({
        colors: fullArgs.colors,
        overrideColorScheme: fullArgs.overrideColorScheme,
      })
    } catch {
      // Fail open silently on terminal, mocks, or unsupported builds.
    }
  }
}

export function formatStepDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (safe < 10_000) {
    return `${(safe / 1000).toFixed(1)}s`
  }
  const totalSec = Math.round(safe / 1000)
  if (totalSec < 60) {
    return `${totalSec}s`
  }
  const minutes = Math.floor(totalSec / 60)
  const seconds = totalSec % 60
  if (minutes < 60) {
    return `${minutes}m${String(seconds).padStart(2, '0')}s`
  }
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return `${hours}h${String(remMin).padStart(2, '0')}m`
}

export function formatClockTimer(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  const totalSec = Math.floor(safe / 1000)
  const minutes = Math.floor(totalSec / 60)
  const seconds = totalSec % 60
  if (minutes < 60) {
    return `${minutes}:${String(seconds).padStart(2, '0')}`
  }
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return `${hours}:${String(remMin).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function toolStepIcon(toolName: string, _surface?: string): string {
  const normalized = toolName
    .trim()
    .replace(/^mcp__[^_]+__/i, '')
    .toLowerCase()

  if (
    normalized === 'thinking' ||
    normalized === 'plan' ||
    normalized === 'enterplanmode' ||
    normalized === 'exitplanmode' ||
    normalized === 'todowrite' ||
    normalized === 'todoread' ||
    normalized === 'taskcreate' ||
    normalized === 'taskupdate' ||
    normalized === 'harness_plan' ||
    normalized === 'harness_step' ||
    normalized === 'harness_progress' ||
    normalized.includes('plan') ||
    normalized.includes('think')
  ) {
    return '✦'
  }
  if (
    normalized === 'read' ||
    normalized === 'notebookread' ||
    normalized === 'ls' ||
    normalized === 'listdir' ||
    normalized === 'file_read'
  ) {
    return '▤'
  }
  if (
    normalized === 'grep' ||
    normalized === 'glob' ||
    normalized === 'search' ||
    normalized === 'websearch' ||
    normalized === 'toolsearch' ||
    normalized.includes('search') ||
    normalized.includes('find')
  ) {
    return '⌕'
  }
  if (
    normalized === 'edit' ||
    normalized === 'write' ||
    normalized === 'multiedit' ||
    normalized === 'notebookedit' ||
    normalized.includes('edit') ||
    normalized.includes('write')
  ) {
    return '✎'
  }
  if (
    normalized === 'bash' ||
    normalized === 'shell' ||
    normalized === 'powershell' ||
    normalized === 'terminal' ||
    normalized === 'command' ||
    normalized.includes('bash') ||
    normalized.includes('exec')
  ) {
    return '⌘'
  }
  if (
    normalized === 'webfetch' ||
    normalized === 'fetch' ||
    normalized === 'http' ||
    normalized === 'browse' ||
    normalized.includes('web') ||
    normalized.includes('fetch')
  ) {
    return '⊕'
  }
  return '◈'
}
