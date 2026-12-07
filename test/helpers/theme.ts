import type { StoredTheme, ThemeOption, ThemeTokens, ThemeView } from '@shared/theme.types'

/** A complete, valid token set: the default palette's shape with plausible values. */
export const TOKENS: ThemeTokens = {
  ink: {
    '950': '#0d0b09',
    '900': '#14110d',
    '850': '#191511',
    '800': '#201b15',
    '700': '#2b241c',
    '600': '#3b3226',
    '500': '#4f4433'
  },
  parchment: { parchment: '#e9e1d2', parchment_dim: '#b3a78f', parchment_faint: '#7d7260' },
  gold: { '300': '#e8c987', '400': '#d4a24e', '500': '#c08f3a', '600': '#9c7028' },
  on_acc: '#0d0b09',
  scrim: '#0d0b09',
  shadow: 0.55,
  dark: true
}

/** A stored theme with only its id (and, optionally, its tokens) chosen by the case. */
export function storedTheme(id: string, tokens: ThemeTokens = TOKENS): StoredTheme {
  return {
    id,
    name: id,
    author: 'test',
    provider: 'base16',
    variant: 'dark',
    sourcePath: null,
    engineVersion: 1,
    tokens,
    audits: [],
    adjustments: [],
    notes: []
  }
}

/** The picker's view, with `id` active. */
export function themeView(id: string, options: ThemeOption[] = []): ThemeView {
  return {
    active: storedTheme(id),
    defaultId: 'builtin:musaeum',
    stale: false,
    options,
    folder: '/tmp/themes'
  }
}

/** One picker row, with only what a case cares about spelled out. */
export function themeOption(id: string, over: Partial<ThemeOption> = {}): ThemeOption {
  return {
    id,
    name: id,
    author: 'test',
    provider: 'base16',
    variant: 'dark',
    swatches: ['#0d0b09', '#201b15', '#e9e1d2', '#d4a24e', '#c08f3a'],
    active: false,
    stale: false,
    notes: [],
    sourcePath: null,
    ...over
  }
}
