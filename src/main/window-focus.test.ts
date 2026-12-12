import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isWindowFocusActive,
  WINDOW_BLUR_SETTLE_MS,
  WindowFocusTracker,
  type FocusableView,
  type FocusableWebContents,
  type FocusableWindow,
} from './window-focus'

interface FakeWebContents extends FocusableWebContents {
  destroyed: boolean
  focused: boolean
}

interface FakeView extends FocusableView {
  webContents?: FakeWebContents | null
  children?: FakeView[]
}

interface FakeWindow extends FocusableWindow {
  id: number
  destroyed: boolean
  focused: boolean
  minimized: boolean
  webContents: FakeWebContents
  contentView: FakeView
}

function makeContents(focused = false): FakeWebContents {
  const contents: FakeWebContents = {
    destroyed: false,
    focused,
    isDestroyed: () => contents.destroyed,
    isFocused: () => contents.focused,
  }
  return contents
}

function makeWindow(id: number, overrides: Partial<FakeWindow> = {}): FakeWindow {
  const webContents = overrides.webContents ?? makeContents(overrides.focused ?? true)
  const contentView = overrides.contentView ?? { children: [] }
  const win: FakeWindow = {
    id,
    destroyed: false,
    focused: true,
    minimized: false,
    webContents,
    contentView,
    isDestroyed: () => win.destroyed,
    isFocused: () => win.focused,
    isMinimized: () => win.minimized,
    ...overrides,
  }
  return win
}

describe('WindowFocusTracker (#5170)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps the window focused when focus moves into an attached child WebContentsView', () => {
    const childContents = makeContents(false)
    const childView: FakeView = { webContents: childContents }
    const win = makeWindow(1, { contentView: { children: [childView] } })
    const sent: boolean[] = []
    const tracker = new WindowFocusTracker<FakeWindow>({
      getWindows: () => [win],
      sendFocus: (_w, focused) => sent.push(focused),
    })

    tracker.registerWindow(win)
    tracker.onWindowLoaded(win)
    expect(sent).toEqual([true])

    // Clicking a built-in browser WebContentsView may blur the top frame while focusing the child.
    win.focused = false
    win.webContents.focused = false
    tracker.onWindowBlur(win)

    childContents.focused = true
    tracker.onChildViewFocus(win)

    vi.advanceTimersByTime(WINDOW_BLUR_SETTLE_MS * 2)
    expect(isWindowFocusActive(win)).toBe(true)
    expect(sent).toEqual([true])

    tracker.dispose()
  })

  it('keeps focus when blur settles with a nested child WebContentsView focused', () => {
    const nestedContents = makeContents(true)
    const win = makeWindow(1, {
      focused: false,
      webContents: makeContents(false),
      contentView: { children: [{ children: [{ webContents: nestedContents }] }] },
    })
    const sent: boolean[] = []
    const tracker = new WindowFocusTracker<FakeWindow>({
      getWindows: () => [win],
      sendFocus: (_w, focused) => sent.push(focused),
    })

    tracker.registerWindow(win)
    tracker.onWindowLoaded(win)
    expect(sent).toEqual([true])

    tracker.onWindowBlur(win)
    vi.advanceTimersByTime(WINDOW_BLUR_SETTLE_MS)
    expect(sent).toEqual([true])

    // Switching away to another OS app blurs both window and child view.
    nestedContents.focused = false
    tracker.onChildViewBlur(win)
    vi.advanceTimersByTime(WINDOW_BLUR_SETTLE_MS)
    expect(sent).toEqual([true, false])

    tracker.dispose()
  })

  it('emits blur after settle when OS focus leaves and immediately restores on child or window focus', () => {
    const childContents = makeContents(false)
    const win = makeWindow(1, { contentView: { children: [{ webContents: childContents }] } })
    const sent: boolean[] = []
    const tracker = new WindowFocusTracker<FakeWindow>({
      getWindows: () => [win],
      sendFocus: (_w, focused) => sent.push(focused),
    })

    tracker.registerWindow(win)
    tracker.onWindowLoaded(win)
    expect(sent).toEqual([true])

    // Switch to another OS app.
    win.focused = false
    win.webContents.focused = false
    tracker.onWindowBlur(win)
    vi.advanceTimersByTime(WINDOW_BLUR_SETTLE_MS - 1)
    expect(sent).toEqual([true])

    vi.advanceTimersByTime(1)
    expect(sent).toEqual([true, false])

    // Return by clicking directly into the built-in browser pane.
    childContents.focused = true
    tracker.onChildViewFocus(win)
    expect(sent).toEqual([true, false, true])

    tracker.dispose()
  })

  it('reconciles focus on app activation, show, restore, and reload while ignoring unregistered windows', () => {
    const win = makeWindow(1, { focused: false, webContents: makeContents(false) })
    const other = makeWindow(2, { focused: true })
    const sent: Array<{ id: number; focused: boolean }> = []
    const tracker = new WindowFocusTracker<FakeWindow>({
      getWindows: () => [win, other],
      sendFocus: (w, focused) => sent.push({ id: w.id, focused }),
    })

    tracker.registerWindow(win)
    tracker.onWindowLoaded(win)
    expect(sent).toEqual([{ id: 1, focused: false }])

    // Unregistered windows (such as popped-out DevTools or panels) never emit.
    tracker.onChildViewFocus(other)
    tracker.onWindowFocus(other)
    expect(sent).toEqual([{ id: 1, focused: false }])

    // App activation reconciles a focused window even if a window focus event was missed.
    win.focused = true
    tracker.onAppBecomeActive()
    expect(sent).toEqual([
      { id: 1, focused: false },
      { id: 1, focused: true },
    ])

    // Reloading a window always re-sends current focus state to the fresh page.
    tracker.onWindowLoaded(win)
    expect(sent).toEqual([
      { id: 1, focused: false },
      { id: 1, focused: true },
      { id: 1, focused: true },
    ])

    // Minimized windows report unfocused even if stale flags remain true.
    win.minimized = true
    expect(isWindowFocusActive(win)).toBe(false)

    tracker.onWindowClosed(win)
    tracker.dispose()
  })
})
