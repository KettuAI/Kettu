import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stepZoom, type SettingsPatch } from '@shared/settings'
import { useKeyboardShortcuts } from '@renderer/app/shortcuts'
import {
  isZoomWheel,
  turnWheel,
  zoomsOver,
  type WheelMove,
  type WheelTurn,
} from '@renderer/app/wheel-zoom'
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
      <div data-kettu-region="thread">
        <p data-testid="reply">Reply</p>
        <input data-testid="field" />
      </div>
      <p data-testid="sidebar">Sidebar</p>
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
    const field = screen.getByRole('combobox', { name: 'Window zoom' })
    await act(async () => {
      fireEvent.change(field, { target: { value: '125' } })
      fireEvent.keyDown(field, { key: 'Enter' })
    })
    expect(zoom()).toBe(1.25)
    expect(hints()).toEqual([])
    expect(useZoomHintStore.getState().percent).toBeNull()
  })
})

describe('The wheel over a conversation', () => {
  /** One notch up as Windows sends it; happy-dom has no wheelDeltaY of its own. */
  async function notch(testId: string, init: WheelEventInit = { ctrlKey: true }): Promise<Event> {
    const event = new WheelEvent('wheel', {
      deltaY: -100,
      bubbles: true,
      cancelable: true,
      ...init,
    })
    Object.defineProperty(event, 'wheelDeltaY', { value: 120 / zoom() })
    // happy-dom's constructor may leave out the modifiers.
    Object.defineProperty(event, 'ctrlKey', { value: init.ctrlKey ?? false })
    await act(async () => void screen.getByTestId(testId).dispatchEvent(event))
    return event
  }

  it('zooms a step a notch with Ctrl held, and shows the hint', async () => {
    fireEvent.keyDown(document.body, { key: 'Control', ctrlKey: true })
    expect((await notch('reply')).defaultPrevented).toBe(true)
    expect(shown()).toEqual(['110%'])
    await notch('reply')
    expect(shown()).toEqual(['125%'])
    fireEvent.keyUp(document.body, { key: 'Control', ctrlKey: false })
    expect((await notch('reply', {})).defaultPrevented).toBe(false)
    expect(zoom()).toBe(1.25)
  })

  it('leaves a pinch, which holds no key, and everything outside the thread', async () => {
    expect((await notch('reply')).defaultPrevented).toBe(false)
    fireEvent.keyDown(document.body, { key: 'Control', ctrlKey: true })
    expect((await notch('sidebar')).defaultPrevented).toBe(false)
    expect((await notch('field')).defaultPrevented).toBe(false)
    expect(zoom()).toBe(1)
    fireEvent.keyUp(document.body, { key: 'Control', ctrlKey: false })
  })

  it('tells the modifier from a pinch on each platform', () => {
    const pinch = { ctrlKey: true, metaKey: false }
    expect(isZoomWheel(pinch, false, false)).toBe(false)
    expect(isZoomWheel(pinch, true, false)).toBe(true)
    expect(isZoomWheel(pinch, true, true)).toBe(false)
    expect(isZoomWheel({ ctrlKey: true, metaKey: true }, true, true)).toBe(false)
    expect(isZoomWheel({ ctrlKey: false, metaKey: true }, true, true)).toBe(true)
    expect(zoomsOver(screen.getByTestId('reply'))).toBe(true)
    expect(zoomsOver(screen.getByTestId('sidebar'))).toBe(false)
    expect(zoomsOver(null)).toBe(false)
  })

  /** Runs events of `wheelDeltaY`, `gap` ms apart, and returns the steps. */
  function steps(deltas: number[], gap: number, mac: boolean, over: Partial<WheelMove> = {}) {
    let turn: WheelTurn | null = null
    const taken: number[] = []
    deltas.forEach((wheelDeltaY, i) => {
      const deltaY = -wheelDeltaY / 3
      const move = { deltaY, wheelDeltaY, at: i * gap, pixelRatio: 1, zoom: 1, ...over }
      const result = turnWheel(turn, move, mac)
      turn = result.turn
      if (result.step !== 0) taken.push(result.step)
    })
    return taken
  }
  const times = (count: number, delta: number) => Array.from({ length: count }, () => delta)

  it('takes a step for every notch', () => {
    expect(steps([120, 120, -120], 20, false)).toEqual([1, 1, -1])
    // At 110%, Chromium reports 109 for a notch.
    expect(steps([109, 109], 20, false, { zoom: 1.1 })).toEqual([1, 1])
    // macOS's slow notch is a tenth of a line, on a Retina display too.
    expect(steps([12, 12], 20, true, { deltaY: -4.000244140625 })).toEqual([1, 1])
    expect(steps([12], 20, true, { deltaY: -4.000244140625, pixelRatio: 2 })).toEqual([1])
  })

  it('adds up small moves, and starts again after a pause or a turn back', () => {
    expect(steps(times(7, 15), 10, false)).toEqual([])
    expect(steps(times(8, 15), 10, false)).toEqual([1])
    expect(steps(times(8, 15), 400, false)).toEqual([])
    expect(steps([90, -90, -30], 10, false)).toEqual([-1])
    expect(steps(times(11, 30), 16, true)).toEqual([])
    expect(steps(times(12, 30), 16, true)).toEqual([1])
  })

  it('does not run to the end in one flick', () => {
    // 1,500 px in half a second, on a trackpad.
    const taken = steps(times(30, 150), 16, true)
    expect(taken.length).toBeGreaterThan(0)
    expect(taken.length).toBeLessThanOrEqual(2)
    expect(steps(times(30, 150), 16, true, { momentum: true })).toEqual([])
  })

  it('holds at the ends of the range', () => {
    const end = (from: number, delta: number) =>
      steps(times(12, delta), 20, false).reduce((now, step) => stepZoom(now, step as -1 | 1), from)
    expect(end(1, 120)).toBe(2)
    expect(end(1, -120)).toBe(0.8)
  })
})
