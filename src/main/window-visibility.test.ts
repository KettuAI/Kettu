import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WINDOW_BLUR_GRACE_MS,
  WindowVisibilityTracker,
  type TrackedWindow,
  type WindowVisibilityCommand,
} from './window-visibility'

interface FakeWindow extends TrackedWindow {
  id: number
  destroyed: boolean
  visible: boolean
  minimized: boolean
  focused: boolean
}

function makeWindow(id: number, overrides: Partial<FakeWindow> = {}): FakeWindow {
  const win: FakeWindow = {
    id,
    destroyed: false,
    visible: true,
    minimized: false,
    focused: true,
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    isMinimized: () => win.minimized,
    isFocused: () => win.focused,
    ...overrides,
  }
  return win
}

describe('WindowVisibilityTracker blur grace (#5160)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends window-hidden only after WINDOW_BLUR_GRACE_MS and restores immediately on focus', () => {
    const win = makeWindow(1)
    const sent: Array<{ id: number; command: WindowVisibilityCommand }> = []
    let visibilityChanges = 0
    const tracker = new WindowVisibilityTracker<FakeWindow>({
      getWindows: () => [win],
      isHiddenOnClose: () => false,
      isAppHidden: () => false,
      sendCommand: (w, command) => sent.push({ id: w.id, command }),
      onVisibilityChanged: () => {
        visibilityChanges++
      },
    })

    tracker.registerWindow(win)
    expect(tracker.isWindowHidden(win)).toBe(false)

    // User switches away via Cmd+Tab -> blur fires.
    win.focused = false
    tracker.onWindowBlur(win)

    // Brief glance (< 10s) does not mark hidden.
    vi.advanceTimersByTime(WINDOW_BLUR_GRACE_MS - 1)
    expect(sent).toEqual([])
    expect(tracker.isWindowHidden(win)).toBe(false)

    // At 10s grace expiry, window-hidden is sent so turns ending while away are marked unread.
    vi.advanceTimersByTime(1)
    expect(sent).toEqual([{ id: 1, command: 'window-hidden' }])
    expect(tracker.isWindowHidden(win)).toBe(true)
    expect(visibilityChanges).toBe(1)

    // Regaining focus immediately restores front visibility and notifies renderer.
    win.focused = true
    tracker.onWindowFocus(win)
    expect(sent).toEqual([
      { id: 1, command: 'window-hidden' },
      { id: 1, command: 'window-shown' },
    ])
    expect(tracker.isWindowHidden(win)).toBe(false)
    expect(visibilityChanges).toBe(2)

    tracker.dispose()
  })

  it('cancels the blur grace timer when focus returns before grace expiry', () => {
    const win = makeWindow(1)
    const sent: WindowVisibilityCommand[] = []
    const tracker = new WindowVisibilityTracker<FakeWindow>({
      getWindows: () => [win],
      isHiddenOnClose: () => false,
      isAppHidden: () => false,
      sendCommand: (_w, command) => sent.push(command),
    })

    tracker.registerWindow(win)
    win.focused = false
    tracker.onWindowBlur(win)

    vi.advanceTimersByTime(WINDOW_BLUR_GRACE_MS / 2)
    expect(sent).toEqual([])

    win.focused = true
    tracker.onWindowFocus(win)

    // Advancing well past the original grace window never emits window-hidden.
    vi.advanceTimersByTime(WINDOW_BLUR_GRACE_MS * 2)
    expect(sent).toEqual([])
    expect(tracker.isWindowHidden(win)).toBe(false)

    tracker.dispose()
  })

  it('clears pending blur timer when window closes or hides before grace expiry', () => {
    const winA = makeWindow(1)
    const winB = makeWindow(2)
    const sent: Array<{ id: number; command: WindowVisibilityCommand }> = []
    const tracker = new WindowVisibilityTracker<FakeWindow>({
      getWindows: () => [winA, winB].filter((w) => !w.destroyed),
      isHiddenOnClose: () => false,
      isAppHidden: () => false,
      sendCommand: (w, command) => sent.push({ id: w.id, command }),
    })

    tracker.registerWindow(winA)
    tracker.registerWindow(winB)

    winA.focused = false
    tracker.onWindowBlur(winA)
    winB.focused = false
    tracker.onWindowBlur(winB)

    // Closing winA during grace cancels its timer.
    winA.destroyed = true
    tracker.onWindowClosed(winA)

    // Minimizing winB immediately emits window-hidden once; timer expiry must not duplicate it.
    winB.minimized = true
    tracker.onWindowMinimize(winB)
    expect(sent).toEqual([{ id: 2, command: 'window-hidden' }])

    vi.advanceTimersByTime(WINDOW_BLUR_GRACE_MS * 2)
    expect(sent).toEqual([{ id: 2, command: 'window-hidden' }])

    tracker.dispose()
  })

  it('tracks blur grace per window independently in multi-window setups and across reloads', () => {
    const win1 = makeWindow(1)
    const win2 = makeWindow(2)
    const sent: Array<{ id: number; command: WindowVisibilityCommand }> = []
    const tracker = new WindowVisibilityTracker<FakeWindow>({
      getWindows: () => [win1, win2],
      isHiddenOnClose: () => false,
      isAppHidden: () => false,
      sendCommand: (w, command) => sent.push({ id: w.id, command }),
    })

    tracker.registerWindow(win1)
    tracker.registerWindow(win2)

    // User moves focus to win2 -> win1 blurs past grace while win2 remains focused.
    win1.focused = false
    tracker.onWindowBlur(win1)
    vi.advanceTimersByTime(WINDOW_BLUR_GRACE_MS)

    expect(sent).toEqual([{ id: 1, command: 'window-hidden' }])
    expect(tracker.isWindowHidden(win1)).toBe(true)
    expect(tracker.isWindowHidden(win2)).toBe(false)
    expect(tracker.hasVisibleWindow()).toBe(true)

    // Reloading win1 while blurred-away re-sends window-hidden immediately to the fresh page.
    tracker.onWindowLoaded(win1)
    expect(sent).toEqual([
      { id: 1, command: 'window-hidden' },
      { id: 1, command: 'window-hidden' },
    ])

    tracker.dispose()
  })

  it('keeps the window visible while an attached child WebContentsView holds focus (#7064)', () => {
    const win = makeWindow(1)
    let childFocused = false
    const sent: WindowVisibilityCommand[] = []
    const tracker = new WindowVisibilityTracker<FakeWindow>({
      getWindows: () => [win],
      isHiddenOnClose: () => false,
      isAppHidden: () => false,
      isWindowFocused: (w) => w.isFocused?.() === true || childFocused,
      sendCommand: (_w, command) => sent.push(command),
    })

    tracker.registerWindow(win)

    // Focus moves from BrowserWindow into an embedded child WebContentsView (built-in browser / DevTools).
    win.focused = false
    childFocused = true
    tracker.onWindowBlur(win)
    tracker.onChildViewFocus(win)

    vi.advanceTimersByTime(WINDOW_BLUR_GRACE_MS * 2)
    expect(sent).toEqual([])
    expect(tracker.isWindowHidden(win)).toBe(false)

    // Focus leaves the child view to another OS app -> blur grace now applies normally.
    childFocused = false
    tracker.onChildViewBlur(win)
    vi.advanceTimersByTime(WINDOW_BLUR_GRACE_MS)
    expect(sent).toEqual(['window-hidden'])
    expect(tracker.isWindowHidden(win)).toBe(true)

    // Clicking back into the child view restores visibility immediately.
    childFocused = true
    tracker.onChildViewFocus(win)
    expect(sent).toEqual(['window-hidden', 'window-shown'])
    expect(tracker.isWindowHidden(win)).toBe(false)

    tracker.dispose()
  })
})
