import { describe, expect, it, vi } from 'vitest'
import { openingSteps, STUCK_PAGE_MS, WindowOpening } from './window-opening'

describe('openingSteps', () => {
  it('maximizes before showing on Windows and Linux, so no small window flashes', () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect(openingSteps(platform, { maximized: true, minimized: false, focus: true })).toEqual([
        'place',
        'maximize',
        'show',
        'focus',
      ])
      expect(openingSteps(platform, { maximized: false, minimized: false, focus: true })).toEqual([
        'place',
        'show',
        'focus',
      ])
    }
  })

  it('shows before zooming on macOS, which binds the window to its display as it shows', () => {
    expect(openingSteps('darwin', { maximized: true, minimized: false, focus: false })).toEqual([
      'place',
      'show',
      'place',
      'maximize',
    ])
  })

  it('leaves a window that starts minimized without the focus', () => {
    expect(openingSteps('win32', { maximized: false, minimized: true, focus: true })).toEqual([
      'place',
      'show',
      'minimize',
    ])
  })

  it('restores fullScreen after showing on macOS and skips it when minimized', () => {
    expect(
      openingSteps('darwin', {
        maximized: false,
        fullScreen: true,
        minimized: false,
        focus: false,
      }),
    ).toEqual(['place', 'show', 'place', 'fullScreen'])

    expect(
      openingSteps('darwin', {
        maximized: true,
        fullScreen: true,
        minimized: false,
        focus: true,
      }),
    ).toEqual(['place', 'show', 'place', 'fullScreen', 'focus'])

    expect(
      openingSteps('win32', {
        maximized: false,
        fullScreen: true,
        minimized: false,
        focus: false,
      }),
    ).toEqual(['place', 'show', 'fullScreen'])

    expect(
      openingSteps('darwin', {
        maximized: false,
        fullScreen: true,
        minimized: true,
        focus: false,
      }),
    ).toEqual(['place', 'show', 'place', 'minimize'])
  })
})

describe('WindowOpening', () => {
  it('opens once, after the page has drawn, however often the window is asked for', () => {
    const open = vi.fn()
    const opening = new WindowOpening('window', open, () => 0)
    // The tray, the shortcut, a notification and a second start all ask the same way.
    for (let i = 0; i < 4; i++) expect(opening.request()).toBe(true)
    expect(open).not.toHaveBeenCalled()

    opening.pageDrawn()
    opening.pageDrawn()
    expect(open.mock.calls).toEqual([[{ minimized: false, focus: true }]])
    expect(opening.shown()).toBe(false)
    expect(opening.request()).toBe(false)
  })

  it('keeps a window that started in the background hidden until it is asked for', () => {
    const open = vi.fn()
    const opening = new WindowOpening('hidden', open, () => 0)
    opening.pageDrawn()
    expect(open).not.toHaveBeenCalled()

    expect(opening.request()).toBe(true)
    expect(open.mock.calls).toEqual([[{ minimized: false, focus: true }]])
  })

  it('opens a minimized start in full once the user asks for it', () => {
    const minimized = vi.fn()
    new WindowOpening('minimized', minimized, () => 0).pageDrawn()
    expect(minimized.mock.calls).toEqual([[{ minimized: true, focus: false }]])

    const asked = vi.fn()
    const opening = new WindowOpening('minimized', asked, () => 0)
    opening.request()
    opening.pageDrawn()
    expect(asked.mock.calls).toEqual([[{ minimized: false, focus: true }]])
  })

  it('shows a window whose page never draws once it is asked for again', () => {
    let now = 0
    const open = vi.fn()
    const opening = new WindowOpening('hidden', open, () => now)
    now = STUCK_PAGE_MS * 5
    opening.request()
    now += STUCK_PAGE_MS - 1
    opening.request()
    expect(open).not.toHaveBeenCalled()
    now += 1
    opening.request()
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('leaves a window that came up by itself to be placed once', () => {
    const open = vi.fn()
    const opening = new WindowOpening('hidden', open, () => 0)
    expect(opening.shown()).toBe(true)
    expect(opening.shown()).toBe(false)
    expect(opening.request()).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })
})
