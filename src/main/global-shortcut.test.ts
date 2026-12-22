import { describe, expect, it, vi } from 'vitest'
import {
  GlobalShortcut,
  isWaylandSession,
  toggleMainWindow,
  type GlobalShortcutRegistry,
  type ToggleableWindow,
} from './global-shortcut'

function makeWindow(
  overrides: Partial<{
    destroyed: boolean
    visible: boolean
    minimized: boolean
    focused: boolean
  }> = {},
): ToggleableWindow & { hide: ReturnType<typeof vi.fn<() => void>> } {
  return {
    isDestroyed: () => overrides.destroyed ?? false,
    isVisible: () => overrides.visible ?? true,
    isMinimized: () => overrides.minimized ?? false,
    isFocused: () => overrides.focused ?? true,
    hide: vi.fn<() => void>(),
  }
}

describe('isWaylandSession', () => {
  it('detects Linux Wayland sessions and ignores non-Linux platforms', () => {
    expect(isWaylandSession('linux', { XDG_SESSION_TYPE: 'wayland' })).toBe(true)
    expect(isWaylandSession('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true)
    expect(
      isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' }),
    ).toBe(false)
    expect(isWaylandSession('linux', { DISPLAY: ':0' })).toBe(false)
    expect(isWaylandSession('darwin', { XDG_SESSION_TYPE: 'wayland' })).toBe(false)
    expect(isWaylandSession('win32', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(false)
  })
})

describe('toggleMainWindow', () => {
  it('calls app.hide() on macOS when visible and focused, and unhides + shows + steals focus otherwise', () => {
    const win = makeWindow({ visible: true, focused: true })
    const hideApp = vi.fn()
    const showApp = vi.fn()
    const focusApp = vi.fn()
    const showMainWindow = vi.fn()

    expect(
      toggleMainWindow({
        platform: 'darwin',
        isQuitting: () => false,
        isAppHidden: () => false,
        currentWindow: () => win,
        hideApp,
        showApp,
        focusApp,
        showMainWindow,
      }),
    ).toBe('hidden')
    expect(hideApp).toHaveBeenCalledTimes(1)
    expect(win.hide).not.toHaveBeenCalled()
    expect(showMainWindow).not.toHaveBeenCalled()

    // While app is hidden on macOS, toggling unhides, shows, and focuses the app.
    hideApp.mockClear()
    expect(
      toggleMainWindow({
        platform: 'darwin',
        isQuitting: () => false,
        isAppHidden: () => true,
        currentWindow: () => win,
        hideApp,
        showApp,
        focusApp,
        showMainWindow,
      }),
    ).toBe('shown')
    expect(showApp).toHaveBeenCalledTimes(1)
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(focusApp).toHaveBeenCalledTimes(1)
    expect(hideApp).not.toHaveBeenCalled()
  })

  it('calls window.hide() on Windows/Linux when visible and focused, and showMainWindow() otherwise', () => {
    const win = makeWindow({ visible: true, focused: true })
    const showMainWindow = vi.fn()

    expect(
      toggleMainWindow({
        platform: 'win32',
        isQuitting: () => false,
        isAppHidden: () => false,
        currentWindow: () => win,
        showMainWindow,
      }),
    ).toBe('hidden')
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(showMainWindow).not.toHaveBeenCalled()

    // Unfocused, hidden, minimized, or absent window calls showMainWindow().
    win.hide.mockClear()
    for (const candidate of [
      makeWindow({ visible: true, focused: false }),
      makeWindow({ visible: false, focused: false }),
      makeWindow({ visible: true, minimized: true, focused: true }),
      null,
    ]) {
      showMainWindow.mockClear()
      expect(
        toggleMainWindow({
          platform: 'linux',
          isQuitting: () => false,
          isAppHidden: () => false,
          currentWindow: () => candidate,
          showMainWindow,
        }),
      ).toBe('shown')
      expect(showMainWindow).toHaveBeenCalledTimes(1)
    }
  })

  it('ignores triggers while the app is quitting', () => {
    const win = makeWindow({ visible: true, focused: true })
    const showMainWindow = vi.fn()
    const hideApp = vi.fn()
    expect(
      toggleMainWindow({
        platform: 'darwin',
        isQuitting: () => true,
        isAppHidden: () => false,
        currentWindow: () => win,
        hideApp,
        showMainWindow,
      }),
    ).toBe('ignored')
    expect(hideApp).not.toHaveBeenCalled()
    expect(showMainWindow).not.toHaveBeenCalled()
  })
})

describe('GlobalShortcut', () => {
  it('registers, replaces, clears, retries conflicts, reports Wayland, and disposes cleanly', () => {
    const callbacks = new Map<string, () => void>()
    let allowRegister = true
    const registry: GlobalShortcutRegistry = {
      register: vi.fn((accelerator: string, cb: () => void) => {
        if (!allowRegister) return false
        callbacks.set(accelerator, cb)
        return true
      }),
      unregister: vi.fn((accelerator: string) => {
        callbacks.delete(accelerator)
      }),
    }
    const onTrigger = vi.fn()
    const onStatusChange = vi.fn()

    const manager = new GlobalShortcut({
      name: 'toggle',
      registry,
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      onTrigger,
      onStatusChange,
    })

    expect(manager.status()).toEqual({ shortcut: '', state: 'disabled', wayland: true })

    // Register initial shortcut.
    expect(manager.sync('Mod+Shift+Space')).toEqual({
      shortcut: 'Mod+Shift+Space',
      state: 'registered',
      wayland: true,
    })
    expect(registry.register).toHaveBeenCalledWith('Control+Shift+Space', expect.any(Function))
    callbacks.get('Control+Shift+Space')?.()
    expect(onTrigger).toHaveBeenCalledTimes(1)

    // Replace with conflicting shortcut unregisters the previous one and reports conflict.
    allowRegister = false
    expect(manager.sync('Alt+Space')).toEqual({
      shortcut: 'Alt+Space',
      state: 'conflict',
      wayland: true,
    })
    expect(registry.unregister).toHaveBeenCalledWith('Control+Shift+Space')
    expect(callbacks.size).toBe(0)

    // Retry once the conflicting app releases the shortcut.
    allowRegister = true
    expect(manager.retry()).toEqual({
      shortcut: 'Alt+Space',
      state: 'registered',
      wayland: true,
    })
    expect(callbacks.has('Alt+Space')).toBe(true)

    // Clear unregisters only its own shortcut.
    expect(manager.sync('')).toEqual({ shortcut: '', state: 'disabled', wayland: true })
    expect(registry.unregister).toHaveBeenCalledWith('Alt+Space')

    // Register again and dispose on quit.
    manager.sync('Alt+Space')
    manager.dispose()
    expect(callbacks.size).toBe(0)
    expect(onStatusChange).toHaveBeenCalled()
  })
})
