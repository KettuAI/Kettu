import { describe, expect, it } from 'vitest'
import {
  appIdentity,
  blockedApp,
  refusedMenuItem,
  refusedShortcut,
  shortcut,
  type SelfApp,
} from './policy'

const self: SelfApp = { pids: [100, 101], ids: ['sh.kettu.app', 'kettu.exe'] }

describe('appIdentity', () => {
  it('names an app by its bundle id on macOS and its executable elsewhere', () => {
    const app = {
      pid: 5,
      name: 'TextEdit',
      bundleId: 'com.apple.TextEdit',
      launchPath: '/System/Applications/TextEdit.app',
    }
    expect(appIdentity(app, 'darwin')).toEqual({ id: 'com.apple.textedit', name: 'TextEdit' })
    expect(
      appIdentity(
        { pid: 6, name: 'Notepad', bundleId: null, launchPath: 'C:\\Windows\\notepad.exe' },
        'win32',
      ),
    ).toEqual({ id: 'notepad.exe', name: 'Notepad' })
    expect(
      appIdentity({ pid: 7, name: 'gedit', bundleId: null, launchPath: '/usr/bin/gedit' }, 'linux'),
    ).toEqual({ id: 'gedit', name: 'gedit' })
  })

  it('falls back to the name, and has none without one', () => {
    expect(
      appIdentity({ pid: 8, name: 'Thing', bundleId: null, launchPath: null }, 'linux'),
    ).toEqual({
      id: 'thing',
      name: 'Thing',
    })
    expect(appIdentity({ pid: 9, name: ' ', bundleId: null, launchPath: null }, 'linux')).toBeNull()
  })
})

describe('blockedApp', () => {
  const app = (id: string, name = id) => ({ id, name })

  it('blocks Kettu by its process and its identity', () => {
    expect(blockedApp(app('com.github.electron', 'Electron'), 100, self)).toBe('kettu')
    expect(blockedApp(app('sh.kettu.app', 'Kettu'), 5, self)).toBe('kettu')
    expect(blockedApp(app('kettu.exe', 'Kettu'), 5, self)).toBe('kettu')
  })

  it.each([
    ['com.1password.1password', '1Password', 'password_manager'],
    ['com.apple.keychainaccess', 'Keychain Access', 'password_manager'],
    ['unknown.vault', 'Bitwarden', 'password_manager'],
    ['com.apple.systempreferences', 'System Settings', 'system'],
    ['com.apple.securityagent', 'SecurityAgent', 'system'],
    ['consent.exe', 'Consent', 'system'],
    ['com.apple.terminal', 'Terminal', 'terminal'],
    ['com.googlecode.iterm2', 'iTerm2', 'terminal'],
    ['windowsterminal.exe', 'Windows Terminal', 'terminal'],
    ['gnome-terminal-server', 'Terminal', 'terminal'],
    ['com.google.chrome', 'Google Chrome', 'browser'],
    ['com.apple.safari', 'Safari', 'browser'],
    ['msedge.exe', 'Microsoft Edge', 'browser'],
    ['firefox', 'Firefox', 'browser'],
  ])('blocks %s', (id, name, reason) => {
    expect(blockedApp(app(id, name), 5, self)).toBe(reason)
  })

  it('lets the user decide on other apps', () => {
    expect(blockedApp(app('com.apple.textedit', 'TextEdit'), 5, self)).toBeNull()
    expect(blockedApp(app('com.figma.desktop', 'Figma'), 5, self)).toBeNull()
    expect(blockedApp(app('notepad.exe', 'Notepad'), 5, self)).toBeNull()
  })

  it('checks built-in denylist before user blockedApps and matches user entries by normalized identity', () => {
    const userBlocked = [
      app('com.apple.terminal', 'Terminal'),
      app('Com.Example.Bank', 'Old Bank Name'),
      app('Bank.EXE', 'Bank'),
    ]
    // Built-in denylist takes precedence over user blockedApps and cannot be removed.
    expect(blockedApp(app('com.apple.terminal', 'Terminal'), 5, self, userBlocked)).toBe('terminal')
    expect(blockedApp(app('com.apple.terminal', 'Terminal'), 5, self, [])).toBe('terminal')

    // Renamed app with the same bundle id still matches user blockedApps.
    const renamed = appIdentity(
      {
        pid: 20,
        name: 'New Bank Name',
        bundleId: 'com.example.bank',
        launchPath: '/Applications/New Bank Name.app',
      },
      'darwin',
    )!
    expect(blockedApp(renamed, 20, self, userBlocked)).toBe('user')

    // Case-insensitive match on Windows executable identity.
    const winApp = appIdentity(
      {
        pid: 21,
        name: 'Bank',
        bundleId: null,
        launchPath: 'C:\\Program Files\\Bank\\bank.exe',
      },
      'win32',
    )!
    expect(blockedApp(winApp, 21, self, userBlocked)).toBe('user')

    // A different app that shares only the display name is not matched by user blockedApps.
    const sameNameOtherApp = appIdentity(
      {
        pid: 22,
        name: 'Old Bank Name',
        bundleId: 'com.other.unrelated',
        launchPath: '/Applications/Old Bank Name.app',
      },
      'darwin',
    )!
    expect(blockedApp(sameNameOtherApp, 22, self, userBlocked)).toBeNull()
  })
})

describe('refused shortcuts', () => {
  it('normalises modifiers and their order', () => {
    expect(shortcut(['Shift', 'Command', 'Q'])).toBe('cmd+shift+q')
    expect(shortcut(['option', 'cmd', 'Esc'])).toBe('cmd+alt+escape')
    expect(shortcut(['ctrl', 'alt', 'Del'])).toBe('ctrl+alt+delete')
  })

  it.each([
    [['cmd', 'q'], 'darwin'],
    [['cmd', 'shift', 'q'], 'darwin'],
    [['ctrl', 'cmd', 'q'], 'darwin'],
    [['cmd', 'option', 'escape'], 'darwin'],
    [['cmd', 'shift', 'backspace'], 'darwin'],
    [['alt', 'f4'], 'win32'],
    [['win', 'l'], 'win32'],
    [['ctrl', 'alt', 'delete'], 'win32'],
    [['ctrl', 'shift', 'esc'], 'win32'],
    [['super', 'l'], 'linux'],
    [['ctrl', 'q'], 'linux'],
  ] as const)('refuses %j on %s', (keys, platform) => {
    expect(refusedShortcut(keys, platform)).toBe(true)
  })

  it('lets other shortcuts through', () => {
    expect(refusedShortcut(['cmd', 's'], 'darwin')).toBe(false)
    expect(refusedShortcut(['cmd', 'l'], 'darwin')).toBe(false)
    expect(refusedShortcut(['ctrl', 'q'], 'darwin')).toBe(false)
    expect(refusedShortcut(['ctrl', 's'], 'win32')).toBe(false)
    expect(refusedShortcut(['q'], 'darwin')).toBe(false)
  })
})

describe('refused menu items', () => {
  it.each([
    [['TextEdit', 'Quit TextEdit']],
    [['Apple', 'Log Out Kettu…']],
    [['Finder', 'Empty Trash...']],
    [['Apple', 'Force Quit…']],
    [['Apple', 'Shut Down…']],
    [['TextEdit', '退出 TextEdit']],
  ])('refuses %j', (path) => {
    expect(refusedMenuItem(path)).toBe(true)
  })

  it('lets other items through', () => {
    expect(refusedMenuItem(['Format', 'Make Plain Text'])).toBe(false)
    expect(refusedMenuItem(['File', 'Export as PDF…'])).toBe(false)
    expect(refusedMenuItem([])).toBe(false)
  })
})

describe('Computer Use & Bot guide boundaries (Module 4)', () => {
  it('clarifies Codex uses Kettu built-in computer_* MCP tools and Kettu/System Settings are denylisted', async () => {
    const { guideText } = await import('../guide/guide')
    const flags = {
      computer: true,
      market: false,
      suggest: false,
      memory: true,
      passwords: false,
    }
    const computerDoc = guideText('computer', flags) ?? ''
    expect(computerDoc).toContain('computer_*')
    expect(computerDoc).toContain('@Computer')
    expect(computerDoc).toContain('change_settings')
    expect(computerDoc).toMatch(/Kettu.*System Settings|System Settings.*Kettu/i)

    const botsDoc = guideText('bots', flags) ?? ''
    expect(botsDoc).toContain('change_settings')
    expect(botsDoc).toContain('set_session_visibility')
    expect(botsDoc).toContain('bot_private')
  })
})
