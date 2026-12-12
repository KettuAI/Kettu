import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  attachWindowHistoryNavigation,
  historyDirectionFromAppCommand,
  historyDirectionFromSwipe,
  type HistoryDirection,
  type WindowNavigationTarget,
} from './window-navigation'

class FakeWindow extends EventEmitter implements WindowNavigationTarget {
  destroyed = false
  isDestroyed(): boolean {
    return this.destroyed
  }
}

describe('window-navigation (#5164)', () => {
  it('maps macOS swipe directions and Electron app-commands cleanly', () => {
    expect(historyDirectionFromSwipe('left')).toBe('back')
    expect(historyDirectionFromSwipe('right')).toBe('forward')
    expect(historyDirectionFromSwipe('up')).toBeNull()
    expect(historyDirectionFromSwipe('down')).toBeNull()

    expect(historyDirectionFromAppCommand('browser-backward')).toBe('back')
    expect(historyDirectionFromAppCommand('browser-forward')).toBe('forward')
    expect(historyDirectionFromAppCommand('browser-refresh')).toBeNull()
  })

  it('forwards swipe and app-command events and stops after detach or destroy', () => {
    const window = new FakeWindow()
    const seen: HistoryDirection[] = []
    const detach = attachWindowHistoryNavigation(window, (direction) => seen.push(direction))

    window.emit('swipe', {}, 'left')
    window.emit('swipe', {}, 'right')
    window.emit('swipe', {}, 'up')
    window.emit('app-command', {}, 'browser-backward')
    window.emit('app-command', {}, 'browser-forward')
    window.emit('app-command', {}, 'media-play-pause')

    expect(seen).toEqual(['back', 'forward', 'back', 'forward'])

    window.destroyed = true
    window.emit('swipe', {}, 'left')
    window.emit('app-command', {}, 'browser-forward')
    expect(seen).toHaveLength(4)

    window.destroyed = false
    detach()
    window.emit('swipe', {}, 'left')
    window.emit('app-command', {}, 'browser-forward')
    expect(seen).toHaveLength(4)
  })

  it('routes to a focused child browser handler before falling back to app commands', () => {
    const window = new FakeWindow()
    const appCommands: ('go-back' | 'go-forward')[] = []
    const browserNavigate = vi.fn<(direction: HistoryDirection) => boolean>()

    attachWindowHistoryNavigation(window, (direction) => {
      if (browserNavigate(direction)) return
      appCommands.push(direction === 'back' ? 'go-back' : 'go-forward')
    })

    // Focused built-in browser handles swipe -> app does not receive go-back.
    browserNavigate.mockReturnValueOnce(true)
    window.emit('swipe', {}, 'left')
    expect(browserNavigate).toHaveBeenLastCalledWith('back')
    expect(appCommands).toEqual([])

    // Main renderer focused -> handler returns false -> app receives go-forward.
    browserNavigate.mockReturnValueOnce(false)
    window.emit('swipe', {}, 'right')
    expect(browserNavigate).toHaveBeenLastCalledWith('forward')
    expect(appCommands).toEqual(['go-forward'])

    // App-command routes through the exact same path.
    browserNavigate.mockReturnValueOnce(false)
    window.emit('app-command', {}, 'browser-backward')
    expect(appCommands).toEqual(['go-forward', 'go-back'])
  })
})
