// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThemeTokens, ThemeView } from '@shared/theme.types'
import { tokensToCssVars } from '@/lib/theme/css'
import { useThemeStore } from '@/stores/theme.store'
import { TOKENS, themeView } from '../../test/helpers/theme'
import { useTheme } from './useTheme'

/**
 * `useTheme` rendered, rather than read as source text: what the old walk could
 * only assert by its spelling — one subscription, released on unmount, and the
 * active tokens written to the document whenever the view changes — is decided
 * here by a mounted component against a stubbed `window.Musaeum`.
 */

/** The one listener the hook registered, so a case can play main's broadcast. */
let broadcast: ((view: ThemeView) => void) | null
const unsubscribe = vi.fn()
const themeChanged = vi.fn((cb: (view: ThemeView) => void) => {
  broadcast = cb
  return unsubscribe
})

function Probe(): React.JSX.Element {
  useTheme()
  return <p>mounted</p>
}

/** Every CSS custom property the tokens decide, as the document root now holds it. */
function rootHolds(tokens: ThemeTokens): Record<string, string> {
  const style = document.documentElement.style
  return Object.fromEntries(
    Object.keys(tokensToCssVars(tokens)).map((name) => [name, style.getPropertyValue(name)])
  )
}

beforeEach(() => {
  broadcast = null
  unsubscribe.mockClear()
  themeChanged.mockClear()
  document.documentElement.removeAttribute('style')
  useThemeStore.setState({ view: null })
  vi.stubGlobal('Musaeum', { on: { themeChanged } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useTheme', () => {
  it('subscribes once, survives a re-render without a second listener, and lets go on unmount', () => {
    const { rerender, unmount } = render(<Probe />)
    expect(themeChanged).toHaveBeenCalledTimes(1)

    rerender(<Probe />)
    expect(themeChanged).toHaveBeenCalledTimes(1)
    expect(unsubscribe).not.toHaveBeenCalled()

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('writes the active tokens to the document when main broadcasts a theme', () => {
    render(<Probe />)
    // Nothing applied before a view exists: the boot apply is main.tsx's, not this hook's
    expect(document.documentElement.getAttribute('style')).toBeNull()

    act(() => broadcast!(themeView('base16:test')))

    expect(useThemeStore.getState().view?.active.id).toBe('base16:test')
    expect(rootHolds(TOKENS)).toEqual(tokensToCssVars(TOKENS))
  })

  it('re-applies when the active tokens change', () => {
    render(<Probe />)
    act(() => broadcast!(themeView('base16:first')))

    const light: ThemeTokens = {
      ...TOKENS,
      ink: { ...TOKENS.ink, '950': '#f4efe6' },
      dark: false
    }
    const next = themeView('base16:second')
    act(() => broadcast!({ ...next, active: { ...next.active, tokens: light } }))

    expect(rootHolds(light)).toEqual(tokensToCssVars(light))
  })

  it('keeps the palette already showing, and the tree mounted, when a theme cannot be applied', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(<Probe />)
    act(() => broadcast!(themeView('base16:good')))
    const before = document.documentElement.getAttribute('style')

    const broken: ThemeTokens = { ...TOKENS, ink: { ...TOKENS.ink, '950': 'not a color' } }
    const bad = themeView('base16:broken')
    act(() => broadcast!({ ...bad, active: { ...bad.active, tokens: broken } }))

    expect(document.documentElement.getAttribute('style')).toBe(before)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not apply the theme/))
    expect(screen.getByText('mounted')).toBeTruthy()
  })
})
