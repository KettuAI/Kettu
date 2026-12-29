// Regression tests for #12897:
// - Pure tweak edits (colors, options) update active token CSS without bumping `revision` or
//   reloading unchanged package CSS / components.
// - Tweak asset or CSS additions/edits still trigger revision / CSS resync properly.
// - Continuous color picker and range slider drags on ThemeHome coalesce into one debounced
//   `setTweak` IPC call instead of flooding IPC on every input tick.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { ThemeTweakSaveInput, ThemeTweakSaveResult } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID, type InstalledTheme, type ThemesState } from '@shared/themes'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ThemeHome } from '@renderer/features/marketplace/theme-home'
import { useThemeComponentsStore } from '@renderer/features/theme-components/active'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import { receiveThemes, useThemesStore } from '@renderer/stores/themes'
import { seedStores, settle } from './fixtures'

const readCss = vi.fn<(id: string) => Promise<string>>()
const readComponents = vi.fn<() => Promise<Array<{ id: string; html: string; css: string }>>>()
const setTweakMock =
  vi.fn<(id: string, input: ThemeTweakSaveInput) => Promise<ThemeTweakSaveResult>>()

const PACK_THEME: InstalledTheme = {
  id: 'perf-pack',
  theme: {
    format: 2,
    name: 'Perf Pack',
    light: { colors: { 'bg-app': '#ffffff', 'text-primary': '#111111' } },
    dark: { colors: { 'bg-app': '#111111', 'text-primary': '#eeeeee' } },
    options: [
      {
        id: 'blur-amount',
        type: 'range',
        label: 'Surface blur',
        min: 0,
        max: 32,
        step: 1,
        default: 8,
        unit: 'px',
        target: 'tokens.blur-surface',
      },
    ],
  },
  ignored: [],
  hasCss: true,
  components: ['composer.foot'],
  assets: ['assets/bg.png'],
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  useSettingsStore.setState({ settings: DEFAULT_SETTINGS })
  readCss.mockReset().mockResolvedValue('.surface { opacity: 0.9; }')
  readComponents
    .mockReset()
    .mockResolvedValue([{ id: 'composer.foot', html: '<b>ok</b>', css: '' }])
  setTweakMock.mockReset().mockImplementation(async (id, input) => {
    const prev = useThemesStore.getState().state
    const nextState: ThemesState = {
      ...prev,
      tweaks: {
        ...prev.tweaks,
        [id]: {
          tweak: input.tweak,
          ...(input.cssText ? { hasCss: true } : {}),
        },
      },
    }
    return { ok: true, state: nextState }
  })
  Object.defineProperty(window.kettu, 'themes', {
    value: {
      ...window.kettu.themes,
      get: vi.fn(async () => useThemesStore.getState().state),
      readCss,
      readComponents,
      readTweakCss: vi.fn(async () => ''),
      setTweak: setTweakMock,
    },
    configurable: true,
  })
})

afterEach(async () => {
  vi.useRealTimers()
  cleanup()
  await act(async () => receiveThemes({ installed: [], chosen: BUILTIN_THEME_ID, failed: null }))
  vi.restoreAllMocks()
})

describe('Themes customize performance (#12897)', () => {
  it('applies pure tweak edits without bumping asset revision or reloading unchanged CSS/components', async () => {
    const baseState: ThemesState = {
      installed: [PACK_THEME],
      chosen: PACK_THEME.id,
      failed: null,
    }
    await act(async () => receiveThemes(baseState))
    await waitFor(() =>
      expect(useThemeComponentsStore.getState().active['composer.foot']).toBeDefined(),
    )

    const initialRevision = useThemesStore.getState().revision
    const initialCssReads = readCss.mock.calls.length
    const initialComponentReads = readComponents.mock.calls.length

    // Pure color/option tweak: must update token CSS without bumping revision or re-reading CSS/components.
    await act(async () =>
      receiveThemes({
        ...baseState,
        tweaks: {
          [PACK_THEME.id]: {
            tweak: {
              version: 1,
              options: { 'blur-amount': 20 },
              light: { colors: { 'code-inline': '#0055aa', 'bg-code-inline': '#eef5ff' } },
            },
          },
        },
      }),
    )

    expect(useThemesStore.getState().revision).toBe(initialRevision)
    expect(readCss).toHaveBeenCalledTimes(initialCssReads)
    expect(readComponents).toHaveBeenCalledTimes(initialComponentReads)
    const tokenStyle = document.head.querySelector('style[data-kettu-theme-style="tokens"]')
    expect(tokenStyle?.textContent).toContain('#0055aa')

    // Adding a tweak asset bumps revision as expected so the new asset URL resolves cleanly.
    await act(async () =>
      receiveThemes({
        ...baseState,
        tweaks: {
          [PACK_THEME.id]: {
            tweak: { version: 1, options: { 'blur-amount': 20 } },
            assets: ['assets/tweaks/custom.png'],
          },
        },
      }),
    )
    expect(useThemesStore.getState().revision).toBe(initialRevision + 1)
  })

  it('debounces rapid range slider and color picker drags into a single setTweak IPC call', async () => {
    await act(async () =>
      receiveThemes({
        installed: [PACK_THEME],
        chosen: PACK_THEME.id,
        failed: null,
      }),
    )

    render(
      <TooltipProvider>
        <ThemeHome id={PACK_THEME.id} tab="installed" back={() => {}} />
      </TooltipProvider>,
    )
    await settle()

    vi.useFakeTimers()

    // 1. Rapid range slider drag ticks must coalesce into 1 debounced setTweak call.
    const slider = screen.getByRole('slider', { name: 'Surface blur' })
    for (const val of ['10', '14', '18', '22', '26']) {
      fireEvent.change(slider, { target: { value: val } })
      vi.advanceTimersByTime(30)
    }
    expect(setTweakMock).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(200)
      await Promise.resolve()
    })
    expect(setTweakMock).toHaveBeenCalledTimes(1)
    expect(setTweakMock.mock.calls[0]?.[1].tweak.options).toEqual({ 'blur-amount': 26 })

    // 2. Open Custom inline code colors and drag the native <input type="color"> rapidly.
    setTweakMock.mockClear()
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }))
    const fgPicker = document.querySelector<HTMLInputElement>(
      'input[type="color"].mx-theme-ic-picker',
    )
    expect(fgPicker).toBeTruthy()
    for (const hex of ['#112233', '#223344', '#334455', '#445566']) {
      fireEvent.change(fgPicker!, { target: { value: hex } })
      vi.advanceTimersByTime(30)
    }
    // Must NOT flush synchronously on every color picker drag event.
    expect(setTweakMock).not.toHaveBeenCalled()

    // Blurring flushes the final color cleanly.
    await act(async () => {
      fireEvent.blur(fgPicker!)
      await Promise.resolve()
    })
    expect(setTweakMock).toHaveBeenCalledTimes(1)
    const savedTweak = setTweakMock.mock.calls[0]?.[1].tweak
    expect(
      savedTweak?.light?.colors?.['code-inline'] ?? savedTweak?.dark?.colors?.['code-inline'],
    ).toBe('#445566')
  })
})
