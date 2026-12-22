import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettingsPatch } from '@shared/settings'
import { useKeyboardShortcuts } from '@renderer/app/shortcuts'
import { ZoomHint } from '@renderer/app/zoom-hint'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { TextCard } from '@renderer/features/settings/font-family'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import { useZoomHintStore } from '@renderer/stores/zoom-hint'
import { seedStores } from './fixtures'

// The page has the zoom keys only where macOS's menu does not.
vi.hoisted(() => Object.assign(window.kettu, { platform: 'win32' }))

// happy-dom rejects an animation's promise when Motion cancels it.
MotionGlobalConfig.skipAnimations = true

function Page() {
  useKeyboardShortcuts()
  return (
    <TooltipProvider>
      <ZoomHint />
      <TextCard />
    </TooltipProvider>
  )
}

const zoom = () => useSettingsStore.getState().settings.appearance.zoom
const hints = () => screen.queryAllByText(/^\d+%$/, { selector: '[aria-hidden]' })
const shown = () => hints().map((hint) => hint.textContent)
const spoken = () => screen.getByRole('status').textContent

async function press(key: string): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(document.body, { key, ctrlKey: true })
  })
}

function wait(ms: number): void {
  act(() => vi.advanceTimersByTime(ms))
}

beforeEach(() => {
  vi.useFakeTimers()
  applyLanguage('en')
  seedStores()
  useZoomHintStore.setState({ percent: null, spoken: null })
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, appearance: { ...s.settings.appearance, zoom: 1 } },
    update: async (patch: SettingsPatch) =>
      useSettingsStore.setState(({ settings }) => ({
        settings: {
          ...settings,
          appearance: {
            ...settings.appearance,
            zoom: patch.appearance?.zoom ?? settings.appearance.zoom,
          },
        },
      })),
  }))
  render(<Page />)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('The zoom hint', () => {
  it('shows the zoom a key chose, then goes', async () => {
    await press('=')
    expect(shown()).toEqual(['110%'])
    wait(1200)
    expect(useZoomHintStore.getState().percent).toBeNull()
    await press('0')
    expect(shown()).toEqual(['100%'])
  })

  it('keeps one hint over repeated presses, timed and read out from the last', async () => {
    await press('=')
    wait(400)
    await press('=')
    wait(400)
    await press('=')
    expect(shown()).toEqual(['150%'])
    expect(spoken()).toBe('')
    wait(1000)
    expect(shown()).toEqual(['150%'])
    expect(spoken()).toBe('150%')
    wait(200)
    expect(useZoomHintStore.getState().percent).toBeNull()
  })

  it('shows at the ends too', async () => {
    for (const [key, end] of [
      ['=', '200%'],
      ['-', '80%'],
    ] as const) {
      for (let i = 0; i < 8; i++) await press(key)
      wait(1200)
      await press(key)
      expect(shown()).toEqual([end])
    }
  })

  it('stays away when Settings changes the zoom', async () => {
    const field = screen.getByRole('combobox', { name: 'Zoom' })
    await act(async () => {
      fireEvent.change(field, { target: { value: '125' } })
      fireEvent.keyDown(field, { key: 'Enter' })
    })
    expect(zoom()).toBe(1.25)
    expect(hints()).toEqual([])
    expect(useZoomHintStore.getState().percent).toBeNull()
  })
})
