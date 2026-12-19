import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  attachWindowShortcuts,
  resolveWindowShortcutAction,
  type WindowShortcutContext,
  type WindowShortcutEvent,
  type WindowShortcutInput,
  type WindowShortcutTarget,
} from './window-shortcuts'

class FakeWebContents extends EventEmitter implements WindowShortcutTarget {
  destroyed = false
  isDestroyed(): boolean {
    return this.destroyed
  }
}

function keyDown(overrides: Partial<WindowShortcutInput> = {}): WindowShortcutInput {
  return {
    type: 'keyDown',
    key: '',
    code: '',
    control: false,
    meta: false,
    alt: false,
    shift: false,
    isAutoRepeat: false,
    ...overrides,
  }
}

function ctx(overrides: Partial<WindowShortcutContext> = {}): WindowShortcutContext {
  return {
    platform: 'darwin',
    isPackaged: true,
    isDebugRun: false,
    isRevoked: false,
    ...overrides,
  }
}

describe('window-shortcuts (#6855)', () => {
  it('never intercepts Ctrl+R on normal windows across platforms in packaged and dev builds', () => {
    const ctrlR = keyDown({ code: 'KeyR', key: 'r', control: true })
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      for (const isPackaged of [true, false]) {
        for (const isDebugRun of [false, true]) {
          expect(
            resolveWindowShortcutAction(ctrlR, ctx({ platform, isPackaged, isDebugRun })),
          ).toBeNull()
        }
      }
    }
  })

  it('leaves Mod+R, Mod+Alt+R, F5, and zoom keys unintercepted on non-revoked windows', () => {
    const inputs: WindowShortcutInput[] = [
      keyDown({ code: 'KeyR', key: 'r', meta: true }),
      keyDown({ code: 'KeyR', key: 'R', meta: true, shift: true }),
      keyDown({ code: 'KeyR', key: 'R', control: true, shift: true }),
      keyDown({ code: 'KeyR', key: 'r', meta: true, alt: true }),
      keyDown({ code: 'KeyR', key: 'r', control: true, alt: true }),
      keyDown({ code: 'F5', key: 'F5' }),
      keyDown({ code: 'Minus', key: '-', meta: true }),
      keyDown({ code: 'Equal', key: '+', meta: true, shift: true }),
      keyDown({ code: 'Minus', key: '-', control: true }),
      keyDown({ code: 'Equal', key: '+', control: true, shift: true }),
    ]

    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      for (const input of inputs) {
        expect(resolveWindowShortcutAction(input, ctx({ platform, isPackaged: true }))).toBeNull()
        expect(resolveWindowShortcutAction(input, ctx({ platform, isPackaged: false }))).toBeNull()
      }
    }
  })

  it('reloads revoked windows on platform Mod+R and non-macOS F5 only', () => {
    const cmdR = keyDown({ code: 'KeyR', key: 'r', meta: true })
    const cmdShiftR = keyDown({ code: 'KeyR', key: 'R', meta: true, shift: true })
    const cmdAltR = keyDown({ code: 'KeyR', key: 'r', meta: true, alt: true })
    const ctrlR = keyDown({ code: 'KeyR', key: 'r', control: true })
    const ctrlShiftR = keyDown({ code: 'KeyR', key: 'R', control: true, shift: true })
    const ctrlAltR = keyDown({ code: 'KeyR', key: 'r', control: true, alt: true })
    const ctrlCmdR = keyDown({ code: 'KeyR', key: 'r', control: true, meta: true })
    const f5 = keyDown({ code: 'F5', key: 'F5' })
    const shiftF5 = keyDown({ code: 'F5', key: 'F5', shift: true })
    const ctrlF5 = keyDown({ code: 'F5', key: 'F5', control: true })

    // macOS revoked window: Cmd+R / Cmd+Shift+R reload; Ctrl+R and F5 do not.
    const macRevoked = ctx({ platform: 'darwin', isPackaged: true, isRevoked: true })
    expect(resolveWindowShortcutAction(cmdR, macRevoked)).toBe('reload-revoked')
    expect(resolveWindowShortcutAction(cmdShiftR, macRevoked)).toBe('reload-revoked')
    expect(resolveWindowShortcutAction(cmdAltR, macRevoked)).toBeNull()
    expect(resolveWindowShortcutAction(ctrlR, macRevoked)).toBeNull()
    expect(resolveWindowShortcutAction(ctrlCmdR, macRevoked)).toBeNull()
    expect(resolveWindowShortcutAction(f5, macRevoked)).toBeNull()

    // Windows/Linux revoked window: Ctrl+R, Ctrl+Shift+R, F5, Shift+F5 reload; Meta+R does not.
    for (const platform of ['win32', 'linux'] as const) {
      const revoked = ctx({ platform, isPackaged: true, isRevoked: true })
      expect(resolveWindowShortcutAction(ctrlR, revoked)).toBe('reload-revoked')
      expect(resolveWindowShortcutAction(ctrlShiftR, revoked)).toBe('reload-revoked')
      expect(resolveWindowShortcutAction(ctrlAltR, revoked)).toBeNull()
      expect(resolveWindowShortcutAction(cmdR, revoked)).toBeNull()
      expect(resolveWindowShortcutAction(ctrlCmdR, revoked)).toBeNull()
      expect(resolveWindowShortcutAction(f5, revoked)).toBe('reload-revoked')
      expect(resolveWindowShortcutAction(shiftF5, revoked)).toBe('reload-revoked')
      expect(resolveWindowShortcutAction(ctrlF5, revoked)).toBeNull()
    }

    // Fallback to key when code is absent, while preserving physical code precedence.
    expect(
      resolveWindowShortcutAction(
        keyDown({ code: '', key: 'r', meta: true }),
        ctx({ platform: 'darwin', isRevoked: true }),
      ),
    ).toBe('reload-revoked')
    expect(
      resolveWindowShortcutAction(
        keyDown({ code: 'KeyP', key: 'r', meta: true }),
        ctx({ platform: 'darwin', isRevoked: true }),
      ),
    ).toBeNull()
  })

  it('toggles DevTools on plain F12 in development and on F12 / Ctrl+Shift+I in non-macOS debug runs', () => {
    const f12 = keyDown({ code: 'F12', key: 'F12' })
    const ctrlF12 = keyDown({ code: 'F12', key: 'F12', control: true })
    const shiftF12 = keyDown({ code: 'F12', key: 'F12', shift: true })
    const ctrlShiftI = keyDown({ code: 'KeyI', key: 'I', control: true, shift: true })
    const altCmdI = keyDown({ code: 'KeyI', key: 'i', meta: true, alt: true })

    // Development: plain F12 works on every platform; modified F12 and DevTools combos stay untouched.
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const dev = ctx({ platform, isPackaged: false })
      expect(resolveWindowShortcutAction(f12, dev)).toBe('toggle-devtools')
      expect(resolveWindowShortcutAction(ctrlF12, dev)).toBeNull()
      expect(resolveWindowShortcutAction(shiftF12, dev)).toBeNull()
      expect(resolveWindowShortcutAction(ctrlShiftI, dev)).toBeNull()
      expect(resolveWindowShortcutAction(altCmdI, dev)).toBeNull()
    }

    // Normal packaged builds: no DevTools shortcut is intercepted (browser pane DevTools keeps KeyI).
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const prod = ctx({ platform, isPackaged: true, isDebugRun: false })
      expect(resolveWindowShortcutAction(f12, prod)).toBeNull()
      expect(resolveWindowShortcutAction(ctrlShiftI, prod)).toBeNull()
      expect(resolveWindowShortcutAction(altCmdI, prod)).toBeNull()
    }

    // Packaged debug runs: Windows/Linux handle F12 and Ctrl+Shift+I; macOS delegates Alt+Cmd+I to menu.
    const macDebug = ctx({ platform: 'darwin', isPackaged: true, isDebugRun: true })
    expect(resolveWindowShortcutAction(f12, macDebug)).toBeNull()
    expect(resolveWindowShortcutAction(altCmdI, macDebug)).toBeNull()
    expect(resolveWindowShortcutAction(ctrlShiftI, macDebug)).toBeNull()

    for (const platform of ['win32', 'linux'] as const) {
      const debug = ctx({ platform, isPackaged: true, isDebugRun: true })
      expect(resolveWindowShortcutAction(f12, debug)).toBe('toggle-devtools')
      expect(resolveWindowShortcutAction(ctrlShiftI, debug)).toBe('toggle-devtools')
      expect(resolveWindowShortcutAction(ctrlF12, debug)).toBeNull()
      expect(
        resolveWindowShortcutAction(
          keyDown({ code: 'KeyI', key: 'I', control: true, shift: true, meta: true }),
          debug,
        ),
      ).toBeNull()
      expect(resolveWindowShortcutAction(altCmdI, debug)).toBeNull()
    }
  })

  it('ignores non-keyDown input events', () => {
    expect(
      resolveWindowShortcutAction(
        keyDown({ type: 'keyUp', code: 'F12', key: 'F12' }),
        ctx({ isPackaged: false }),
      ),
    ).toBeNull()
    expect(
      resolveWindowShortcutAction(
        keyDown({ type: 'keyUp', code: 'KeyR', key: 'r', meta: true }),
        ctx({ platform: 'darwin', isRevoked: true }),
      ),
    ).toBeNull()
  })

  it('attaches before-input-event, prevents default only when handled, guards repeat, and cleans up', () => {
    const contents = new FakeWebContents()
    let revoked = false
    const reloadWindow = vi.fn<() => void>()
    const toggleDevTools = vi.fn<() => void>()

    const detach = attachWindowShortcuts(contents, {
      platform: 'win32',
      isPackaged: true,
      isDebugRun: true,
      isRevoked: () => revoked,
      reloadWindow,
      toggleDevTools,
    })

    const emit = (input: WindowShortcutInput) => {
      const event: WindowShortcutEvent & { preventDefault: ReturnType<typeof vi.fn<() => void>> } =
        {
          preventDefault: vi.fn<() => void>(),
        }
      contents.emit('before-input-event', event, input)
      return event
    }

    // Normal packaged Windows build: Ctrl+R passes through untouched for terminal ^R search.
    const ctrlR = emit(keyDown({ code: 'KeyR', key: 'r', control: true }))
    expect(ctrlR.preventDefault).not.toHaveBeenCalled()
    expect(reloadWindow).not.toHaveBeenCalled()
    expect(toggleDevTools).not.toHaveBeenCalled()

    // Debug F12 prevents default and toggles DevTools once; auto-repeat prevents default without re-toggling.
    const f12 = emit(keyDown({ code: 'F12', key: 'F12' }))
    expect(f12.preventDefault).toHaveBeenCalledTimes(1)
    expect(toggleDevTools).toHaveBeenCalledTimes(1)

    const f12Repeat = emit(keyDown({ code: 'F12', key: 'F12', isAutoRepeat: true }))
    expect(f12Repeat.preventDefault).toHaveBeenCalledTimes(1)
    expect(toggleDevTools).toHaveBeenCalledTimes(1)

    // Once revoked, Ctrl+R reloads the window.
    revoked = true
    const revokedReload = emit(keyDown({ code: 'KeyR', key: 'r', control: true }))
    expect(revokedReload.preventDefault).toHaveBeenCalledTimes(1)
    expect(reloadWindow).toHaveBeenCalledTimes(1)

    // Destroyed webContents ignores further events.
    contents.destroyed = true
    const afterDestroy = emit(keyDown({ code: 'F5', key: 'F5' }))
    expect(afterDestroy.preventDefault).not.toHaveBeenCalled()
    expect(reloadWindow).toHaveBeenCalledTimes(1)

    // Detach unsubscribes the listener cleanly.
    contents.destroyed = false
    detach()
    const afterDetach = emit(keyDown({ code: 'F5', key: 'F5' }))
    expect(afterDetach.preventDefault).not.toHaveBeenCalled()
    expect(reloadWindow).toHaveBeenCalledTimes(1)
  })
})
