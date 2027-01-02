// Themed HugeiconsIcon wrapper: shares a single store subscription while reacting in real time
// to theme icon pack switches, light/dark changes, safe mode, and Protected Surfaces.

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Settings01Icon } from '@hugeicons/core-free-icons'
import { BUILTIN_THEME_ID, type InstalledTheme, type Theme, type ThemesState } from '@shared/themes'
import { ProtectedPortalContext } from '@renderer/components/ui/protected-surface-context'
import {
  registerThemeIcon,
  themeIconByName,
  themeIconNameOf,
} from '@renderer/lib/theme-icon-registry'
import { HugeiconsIcon, ThemeUiIconsProvider } from '@renderer/lib/themed-hugeicons'
import { receiveThemes, useThemesStore } from '@renderer/stores/themes'

function makeIconPackTheme(id: string): InstalledTheme {
  const theme: Theme = {
    format: 2,
    name: 'Icon Pack',
    icons: { ui: { settings: 'assets/settings-light.svg' } },
    light: { colors: {} },
    dark: {
      colors: {},
      icons: { ui: { settings: 'assets/settings-dark.svg' } },
    },
  }
  return {
    id,
    theme,
    ignored: [],
    assets: ['assets/settings-light.svg', 'assets/settings-dark.svg'],
  }
}

async function applyThemesState(state: ThemesState): Promise<void> {
  await act(async () => receiveThemes(state))
}

beforeEach(() => {
  registerThemeIcon(Settings01Icon, 'Settings01Icon')
  document.documentElement.dataset.theme = 'light'
})

afterEach(async () => {
  cleanup()
  document.documentElement.dataset.theme = 'light'
  await applyThemesState({ installed: [], chosen: BUILTIN_THEME_ID, failed: null })
})

it('reacts to theme icon pack switches, dark mode toggles, safe mode, and Protected Surfaces', async () => {
  const hostEl = document.createElement('div')
  const { container } = render(
    <ThemeUiIconsProvider>
      <div data-testid="normal">
        <HugeiconsIcon icon={Settings01Icon} size={16} />
      </div>
      <ProtectedPortalContext value={hostEl}>
        <div data-testid="protected">
          <HugeiconsIcon icon={Settings01Icon} size={16} />
        </div>
      </ProtectedPortalContext>
    </ThemeUiIconsProvider>,
  )

  const normal = () => container.querySelector('[data-testid="normal"]')!
  const protectedBox = () => container.querySelector('[data-testid="protected"]')!

  // Built-in theme renders the raw icon (no custom theme image).
  expect(normal().querySelector('svg[data-kettu-theme-icon]')).toBeNull()
  expect(protectedBox().querySelector('svg[data-kettu-theme-icon]')).toBeNull()

  // Switching to a theme with UI icons swaps the normal icon immediately, never the protected one.
  const pack = makeIconPackTheme('icon-pack')
  await applyThemesState({ installed: [pack], chosen: 'icon-pack', failed: null })
  await waitFor(() => {
    const img = normal().querySelector('svg[data-kettu-theme-icon="Settings01Icon"] image')
    expect(img?.getAttribute('href')).toContain('settings-light.svg')
  })
  expect(protectedBox().querySelector('svg[data-kettu-theme-icon]')).toBeNull()

  // Toggling dark mode switches to the dark icon variant in real time.
  await act(async () => {
    document.documentElement.dataset.theme = 'dark'
    await Promise.resolve()
  })
  await waitFor(() => {
    const img = normal().querySelector('svg[data-kettu-theme-icon="Settings01Icon"] image')
    expect(img?.getAttribute('href')).toContain('settings-dark.svg')
  })

  // Enabling safe mode reverts to the raw icon immediately; disabling it restores custom icons.
  await applyThemesState({
    installed: [pack],
    chosen: 'icon-pack',
    failed: null,
    safeMode: { active: true, reason: 'flag' },
  })
  await waitFor(() => {
    expect(normal().querySelector('svg[data-kettu-theme-icon]')).toBeNull()
  })

  await applyThemesState({ installed: [pack], chosen: 'icon-pack', failed: null })
  await waitFor(() => {
    const img = normal().querySelector('svg[data-kettu-theme-icon="Settings01Icon"] image')
    expect(img?.getAttribute('href')).toContain('settings-dark.svg')
  })
})

it('keeps a single useThemesStore subscription across many icons under ThemeUiIconsProvider', async () => {
  const originalSubscribe = useThemesStore.subscribe.bind(useThemesStore)
  let subscribeCalls = 0
  useThemesStore.subscribe = ((...args: Parameters<typeof useThemesStore.subscribe>) => {
    subscribeCalls += 1
    return originalSubscribe(...args)
  }) as typeof useThemesStore.subscribe

  try {
    const { container } = render(
      <ThemeUiIconsProvider>
        {Array.from({ length: 40 }, (_, i) => (
          <HugeiconsIcon key={i} icon={Settings01Icon} size={16} />
        ))}
      </ThemeUiIconsProvider>,
    )
    expect(container.querySelectorAll('svg')).toHaveLength(40)
    expect(subscribeCalls).toBe(1)

    // Still updates all 40 icons when a theme pack turns on.
    const pack = makeIconPackTheme('icon-pack-many')
    await applyThemesState({ installed: [pack], chosen: 'icon-pack-many', failed: null })
    await waitFor(() => {
      expect(
        container.querySelectorAll('svg[data-kettu-theme-icon="Settings01Icon"]'),
      ).toHaveLength(40)
    })
  } finally {
    useThemesStore.subscribe = originalSubscribe
  }
})

it('works standalone without ThemeUiIconsProvider using one shared store subscription', async () => {
  const { container } = render(
    <>
      <HugeiconsIcon icon={Settings01Icon} size={16} />
      <HugeiconsIcon icon={Settings01Icon} size={16} />
    </>,
  )
  expect(container.querySelectorAll('svg[data-kettu-theme-icon]')).toHaveLength(0)

  const pack = makeIconPackTheme('icon-pack-standalone')
  await applyThemesState({ installed: [pack], chosen: 'icon-pack-standalone', failed: null })
  await waitFor(() => {
    expect(container.querySelectorAll('svg[data-kettu-theme-icon="Settings01Icon"]')).toHaveLength(
      2,
    )
  })
})

it('finds a drawing by every name it is exported under', () => {
  const drawing: unknown[] = []
  registerThemeIcon(drawing, 'TestAliasFreeIcons')
  registerThemeIcon(drawing, 'TestAliasIcon')
  expect(themeIconByName('TestAliasFreeIcons')).toBe(drawing)
  expect(themeIconByName('TestAliasIcon')).toBe(drawing)
  expect(themeIconNameOf(drawing)).toBe('TestAliasFreeIcons')
})
