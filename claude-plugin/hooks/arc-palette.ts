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
