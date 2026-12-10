import { describe, expect, it } from 'vitest'
import { defaultStopShortcut } from './computer-use'
import {
  findAllShortcutConflicts,
  findShortcutConflict,
  findToggleWindowConflict,
  isValidToggleWindowShortcut,
  sanitizeToggleWindowShortcut,
  toElectronAccelerator,
  validateGlobalShortcut,
} from './shortcuts'

describe('global toggle window shortcut validation and conflict detection (#4242)', () => {
  it('requires at least one non-Shift modifier and rejects reserved system shortcuts', () => {
    expect(validateGlobalShortcut('alt+space', 'darwin')).toEqual({
      ok: true,
      normalized: 'Alt+Space',
      parsed: { mod: false, ctrl: false, alt: true, shift: false, key: 'Space' },
    })
    expect(validateGlobalShortcut('shift+cmd+space', 'darwin')).toMatchObject({
      ok: true,
      normalized: 'Mod+Shift+Space',
    })
    expect(validateGlobalShortcut('ctrl+f12', 'win32')).toMatchObject({
      ok: true,
      normalized: 'Ctrl+F12',
    })

    // Global shortcuts must always include Mod, Ctrl, or Alt (bare keys, Shift-only, and bare
    // function keys are rejected so typing and OS/IDE keys are never hijacked).
    for (const missingMod of ['A', 'Space', 'Shift+A', 'Shift+Space', 'F1', 'F12', 'Shift+F12']) {
      expect(validateGlobalShortcut(missingMod, 'darwin')).toEqual({
        ok: false,
        reason: 'missing-modifier',
      })
    }

    // Reserved system shortcuts are rejected globally and on macOS.
    expect(validateGlobalShortcut('Mod+C', 'win32')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Mod+Q', 'linux')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Alt+F4', 'win32')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Mod+H', 'darwin')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    expect(validateGlobalShortcut('Mod+M', 'darwin')).toEqual({
      ok: false,
      reason: 'reserved-system',
    })
    // Mod+H is not macOS-reserved on Windows/Linux (caught as builtin history conflict separately).
    expect(validateGlobalShortcut('Mod+H', 'win32')).toMatchObject({
      ok: true,
      normalized: 'Mod+H',
    })

    expect(isValidToggleWindowShortcut('')).toBe(true)
    expect(isValidToggleWindowShortcut('Alt+Space')).toBe(true)
    expect(isValidToggleWindowShortcut('F12')).toBe(false)
    expect(sanitizeToggleWindowShortcut('option+space')).toBe('Alt+Space')
    expect(sanitizeToggleWindowShortcut('F12')).toBe('')
    expect(sanitizeToggleWindowShortcut('')).toBe('')
  })

  it('detects conflicts between toggleWindow and in-app customizable shortcuts (including overrides)', () => {
    // Conflicts with default customizable shortcut (Mod+K -> searchSessions).
    expect(findToggleWindowConflict('Mod+K', {}, 'darwin')).toEqual({
      kind: 'custom',
      actionId: 'searchSessions',
      binding: 'Mod+K',
    })

    // Once searchSessions is overridden to Mod+Shift+K, Mod+K is free and Mod+Shift+K conflicts.
    const overrides = { searchSessions: 'Mod+Shift+K' }
    expect(findToggleWindowConflict('Mod+K', overrides, 'darwin')).toBeNull()
    expect(findToggleWindowConflict('Mod+Shift+K', overrides, 'darwin')).toEqual({
      kind: 'custom',
      actionId: 'searchSessions',
      binding: 'Mod+Shift+K',
    })

    // Platform equivalence on Windows/Linux: Mod+` matches Ctrl+` (toggleTerminal).
    expect(findToggleWindowConflict('Mod+`', {}, 'win32')).toEqual({
      kind: 'custom',
      actionId: 'toggleTerminal',
      binding: 'Ctrl+`',
    })
    // On macOS, Cmd+` is distinct from Ctrl+`.
    expect(findToggleWindowConflict('Mod+`', {}, 'darwin')).toBeNull()
  })

  it('detects conflicts between toggleWindow, built-in reserved shortcuts, and Computer use stopShortcut', () => {
    expect(findToggleWindowConflict('Mod+W', {}, 'darwin')).toEqual({
      kind: 'builtin',
      builtinId: 'close',
      binding: 'Mod+W',
    })
    expect(findToggleWindowConflict('Mod+1', {}, 'linux')).toEqual({
      kind: 'builtin',
      builtinId: 'focusPane',
      binding: 'Mod+1',
    })
    expect(findToggleWindowConflict('Mod+H', {}, 'win32')).toEqual({
      kind: 'builtin',
      builtinId: 'history',
      binding: 'Mod+H',
    })

    // Computer use stop shortcut on macOS and Windows/Linux.
    expect(
      findToggleWindowConflict('Mod+Ctrl+Alt+.', {}, 'darwin', {
        stopShortcut: defaultStopShortcut('darwin'),
      }),
    ).toEqual({
      kind: 'stop-shortcut',
      binding: 'Mod+Ctrl+Alt+.',
    })
    expect(
      findToggleWindowConflict('Mod+Alt+Shift+.', {}, 'win32', {
        stopShortcut: defaultStopShortcut('win32'),
      }),
    ).toEqual({
      kind: 'stop-shortcut',
      binding: 'Ctrl+Alt+Shift+.',
    })

    // Super modifier in stopShortcut must not be stripped into a false Alt+K conflict.
    expect(
      findToggleWindowConflict('Alt+K', {}, 'linux', {
        stopShortcut: 'Super+Alt+K',
      }),
    ).toBeNull()

    // Non-desktop clients never report toggleWindow conflicts.
    expect(findToggleWindowConflict('Mod+K', {}, 'darwin', { desktop: false })).toBeNull()
  })

  it('detects conflicts from in-app shortcuts against an active toggleWindow shortcut', () => {
    expect(
      findShortcutConflict('searchSessions', 'Alt+Space', {}, 'darwin', {
        desktop: true,
        toggleWindowShortcut: 'Alt+Space',
      }),
    ).toEqual({
      kind: 'toggle-window',
      binding: 'Alt+Space',
    })

    // Windows/Linux Mod/Ctrl equivalence when scanning all persisted conflicts.
    const all = findAllShortcutConflicts({ searchSessions: 'Ctrl+Alt+K' }, 'win32', {
      desktop: true,
      toggleWindowShortcut: 'Mod+Alt+K',
    })
    expect(all.searchSessions).toEqual({
      kind: 'toggle-window',
      binding: 'Mod+Alt+K',
    })

    // Ignored when desktop is false.
    expect(
      findShortcutConflict('searchSessions', 'Alt+Space', {}, 'darwin', {
        desktop: false,
        toggleWindowShortcut: 'Alt+Space',
      }),
    ).toBeNull()
  })

  it('formats canonical toggleWindow shortcuts into Electron globalShortcut accelerators', () => {
    expect(toElectronAccelerator('Alt+Space', 'darwin')).toBe('Alt+Space')
    expect(toElectronAccelerator('Mod+Shift+Space', 'darwin')).toBe('Shift+Cmd+Space')
    expect(toElectronAccelerator('Mod+Shift+Space', 'win32')).toBe('Control+Shift+Space')
    expect(toElectronAccelerator('Mod+Ctrl+Alt+K', 'darwin')).toBe('Control+Alt+Cmd+K')
  })
})
