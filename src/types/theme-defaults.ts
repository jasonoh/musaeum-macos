import type { ThemeTokens } from './theme.types'

/**
 * The built-in default, as tokens: `src/index.css`'s `:root` restated.
 *
 * An explicit constant rather than an absence, so the default goes through the
 * same apply path as any other theme — `windowBackgroundColor` of it is
 * `#0d0b09`, and no literal of that color is left in `electron/main/index.ts`.
 * `theme/store.test.ts` pins it against `:root` itself, so the duplicate cannot
 * drift. `status` is absent on purpose: slice 7a owns `:root`'s status values.
 *
 * **Why it lives under `src/types`.** Both processes read it: main applies it
 * (`theme/store.ts` re-exports it), and `src/lib/theme/reader-palette.test.ts`
 * decides AC5.2 against this object directly. Both tsconfigs include
 * `src/types` (and `@shared` resolves to it in every build), so the import
 * needs no widening of
 * `tsconfig.web.json` — which would also have dropped the only compile-time
 * guard (`TS6307`) keeping renderer code out of `electron/main` (spec A48,
 * triage item 44e). It is still not the renderer's default: that is `:root`.
 */
export const MUSAEUM_DEFAULT_TOKENS: ThemeTokens = {
  ink: {
    '950': '#0d0b09',
    '900': '#14110d',
    '850': '#191511',
    '800': '#201b15',
    '700': '#2b241c',
    '600': '#3b3226',
    '500': '#4f4433'
  },
  parchment: {
    parchment: '#e9e1d2',
    parchment_dim: '#b3a78f',
    parchment_faint: '#7d7260'
  },
  gold: {
    '300': '#e8c987',
    '400': '#d4a24e',
    '500': '#c08f3a',
    '600': '#9c7028'
  },
  // Byte-equal to ink-950 by design, as the veils are pixel-identical until
  // they migrate.
  on_acc: '#0d0b09',
  scrim: '#0d0b09',
  // The engine's own shadow strength for a dark canvas (`derive.ts`), not one of
  // `:root`'s three authored alphas — those belong to slice 5.
  shadow: 0.55,
  dark: true
}
