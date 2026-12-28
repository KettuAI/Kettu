import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import type { HostAttention } from '@shared/remote/host-admin'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'

const mockNotificationShow = vi.fn()
const mockNotificationOn = vi.fn()
const mockNotificationOptions: unknown[] = []
const mockPlayFile = vi.fn<(...args: unknown[]) => Promise<boolean>>()
const mockPreview = vi.fn<(...args: unknown[]) => Promise<boolean>>()
const mockPlay = vi.fn<(...args: unknown[]) => Promise<boolean>>()

class FakeBrowserWindow {
  static focused: FakeBrowserWindow | null = null
  static all: FakeBrowserWindow[] = []
  static getFocusedWindow = () => FakeBrowserWindow.focused
  static getAllWindows = () => FakeBrowserWindow.all

  private destroyed = false
  private webContentsDestroyed = false
  readonly webContents = {
    send: vi.fn(),
    isDestroyed: () => this.webContentsDestroyed,
    isOffscreen: () => false,
    isLoadingMainFrame: () => false,
  }

  constructor() {
    FakeBrowserWindow.all.push(this)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isMinimized(): boolean {
    return false
  }

  restore = vi.fn()
  show = vi.fn()
  focus = vi.fn()

  destroyWebContents(): void {
    this.webContentsDestroyed = true
  }
}

class FakeNotification {
  static isSupported = () => true
  on = mockNotificationOn
  show = mockNotificationShow
  close = vi.fn()

  constructor(options?: unknown) {
    mockNotificationOptions.push(options)
  }
}

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  BrowserWindow: FakeBrowserWindow,
  Notification: FakeNotification,
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

vi.mock('./notification-sound', () => ({
  notificationSoundPlayer: {
    play: (...args: unknown[]) => mockPlay(...args),
    playFile: (...args: unknown[]) => mockPlayFile(...args),
    preview: (...args: unknown[]) => mockPreview(...args),
    dispose: vi.fn(),
  },
}))

const { createDevToolsWindow, markPanel } = await import('./window')
const {
  configureThemeSoundResolver,
  notifyAttention,
  notifyDiscovery,
  notifyNotice,
  notifyTest,
  previewNotificationSound,
} = await import('./notifications')

function settingsWith(overrides: Partial<SettingsFile['notifications']> = {}): SettingsFile {
  return {
    ...DEFAULT_SETTINGS,
    notifications: {
      ...DEFAULT_SETTINGS.notifications,
      ...overrides,
    },
  }
}

function discoveryConfirmEvent(requestId: number): DiscoveryRequestEvent {
  const now = Date.now()
  return {
    requestId,
    request: {
      state: 'confirm',
      code: '123456',
      device: {
        name: 'My Phone',
        model: 'iPhone 16',
        kind: 'phone',
        platform: 'ios',
        known: false,
      },
      startedAt: now,
      expiresAt: now + 60_000,
      deviceConfirmed: false,
      transcript: {
        hash: 'hash',
        hostNonce: 'host-nonce',
        deviceNonce: 'device-nonce',
      },
    },
  }
}

afterEach(() => {
  configureThemeSoundResolver(null)
  FakeBrowserWindow.focused = null
  FakeBrowserWindow.all = []
  mockNotificationShow.mockReset()
  mockNotificationOn.mockReset()
  mockNotificationOptions.length = 0
  mockPlayFile.mockReset()
  mockPreview.mockReset()
  mockPlay.mockReset()
})

describe('previewNotificationSound and notifyTest theme audio integration', () => {
  it('plays the resolved theme sound in preview mode when configured for the scenario', async () => {
    const resolver = vi.fn(async () => '/themes/retro/assets/approval.mp3')
    configureThemeSoundResolver(resolver)
    mockPlayFile.mockResolvedValue(true)

    const ok = await previewNotificationSound('glass', 'approval')

    expect(ok).toBe(true)
    expect(resolver).toHaveBeenCalledWith('approval')
    expect(mockPlayFile).toHaveBeenCalledWith('/themes/retro/assets/approval.mp3', {
      preview: true,
    })
    expect(mockPreview).not.toHaveBeenCalled()
  })

  it('falls back to the built-in preset when the theme has no sound or playback fails', async () => {
    configureThemeSoundResolver(async () => null)
    mockPreview.mockResolvedValue(true)
    expect(await previewNotificationSound('pop', 'turnEnded')).toBe(true)
    expect(mockPreview).toHaveBeenCalledWith('pop')

    mockPreview.mockClear()
    configureThemeSoundResolver(async () => '/themes/retro/assets/bad.ogg')
    mockPlayFile.mockResolvedValue(false)
    expect(await previewNotificationSound('chime', 'bot')).toBe(true)
    expect(mockPlayFile).toHaveBeenCalledWith('/themes/retro/assets/bad.ogg', { preview: true })
    expect(mockPreview).toHaveBeenCalledWith('chime')
  })

  it('keeps muted preset silent without consulting themeSoundResolver', async () => {
    const resolver = vi.fn(async () => '/themes/retro/assets/approval.mp3')
    configureThemeSoundResolver(resolver)
    mockPreview.mockResolvedValue(false)

    expect(await previewNotificationSound('none', 'approval')).toBe(false)
    expect(resolver).not.toHaveBeenCalled()
    expect(mockPreview).toHaveBeenCalledWith('none')
  })

  it('routes notifyTest through themeSoundResolver for the first unmuted scenario', async () => {
    const resolver = vi.fn(async (scenario: string) => `/themes/retro/assets/${scenario}.mp3`)
    configureThemeSoundResolver(resolver)
    mockPlayFile.mockResolvedValue(true)

    const shown = notifyTest(
      settingsWith({
        sound: true,
        sounds: {
          ...DEFAULT_SETTINGS.notifications.sounds,
          approval: 'none',
          turnEnded: 'pop',
        },
      }),
    )

    expect(shown).toBe(true)
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(resolver).toHaveBeenCalledWith('turnEnded')
      expect(mockPlayFile).toHaveBeenCalledWith('/themes/retro/assets/turnEnded.mp3', {
        preview: true,
      })
    })
    expect(mockPreview).not.toHaveBeenCalled()
  })
})

describe('notification focus detection against auxiliary panel windows (#7516)', () => {
  it('emits app:attention, treats sound as focused, and suppresses OS notification when a main window is focused', () => {
    const mainWindow = new FakeBrowserWindow()
    FakeBrowserWindow.focused = mainWindow
    mockPlay.mockResolvedValue(true)

    const message: HostAttention = {
      kind: 'turn-ended',
      sessionId: 'sess-focused',
      title: 'Build finished',
      body: 'All checks passed',
    }

    notifyAttention(
      message,
      settingsWith({ turnEnded: true, sound: true, soundTiming: 'background' }),
      () => false,
    )

    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:attention', {
      sessionId: 'sess-focused',
      kind: 'turn-ended',
      title: 'Build finished',
      body: 'All checks passed',
    })
    expect(mockNotificationShow).not.toHaveBeenCalled()
    // soundTiming: 'background' suppresses playback only when { focused: true } is passed.
    expect(mockPlay).not.toHaveBeenCalled()

    // With soundTiming: 'always', focused playback still runs.
    notifyAttention(
      message,
      settingsWith({ turnEnded: true, sound: true, soundTiming: 'always' }),
      () => false,
    )
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).toHaveBeenCalledWith('pop')
  })

  it('shows OS notification and plays background sound when a detached DevTools window is focused', () => {
    const mainWindow = new FakeBrowserWindow()
    const devtoolsWindow = createDevToolsWindow('DevTools') as unknown as FakeBrowserWindow
    FakeBrowserWindow.focused = devtoolsWindow
    mockPlay.mockResolvedValue(true)

    const message: HostAttention = {
      kind: 'turn-ended',
      sessionId: 'sess-devtools',
      title: 'Session completed',
      body: 'Ready for review',
    }

    notifyAttention(
      message,
      settingsWith({ turnEnded: true, sound: true, soundTiming: 'background' }),
      () => false,
    )

    expect(FakeBrowserWindow.getFocusedWindow()).toBe(devtoolsWindow)
    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
    expect(devtoolsWindow.webContents.send).not.toHaveBeenCalled()
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockNotificationOptions[0]).toMatchObject({
      title: 'Session completed',
      body: 'Ready for review',
      silent: true,
    })
    // soundTiming: 'background' plays only when { focused: false } is passed.
    expect(mockPlay).toHaveBeenCalledWith('pop')
  })

  it('shows OS notification and plays background sound when a tray panel window is focused', () => {
    const mainWindow = new FakeBrowserWindow()
    const trayPanel = new FakeBrowserWindow()
    markPanel(trayPanel as unknown as Electron.BrowserWindow)
    FakeBrowserWindow.focused = trayPanel
    mockPlay.mockResolvedValue(true)

    const message: HostAttention = {
      kind: 'permission',
      sessionId: 'sess-tray-panel',
      title: 'Approval required',
      body: 'Run pnpm test',
      allowOnce: { requestId: 'req-1', optionId: 'opt-allow' },
    }

    notifyAttention(
      message,
      settingsWith({ permission: true, sound: true, soundTiming: 'background' }),
      () => true,
    )

    expect(FakeBrowserWindow.getFocusedWindow()).toBe(trayPanel)
    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
    expect(trayPanel.webContents.send).not.toHaveBeenCalled()
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockNotificationOptions[0]).toMatchObject({
      title: 'Approval required',
      body: 'Run pnpm test',
      silent: true,
      actions: expect.any(Array),
    })
    expect(mockPlay).toHaveBeenCalledWith('glass')
  })

  it('shows OS notification and plays background sound when no window is focused', () => {
    const mainWindow = new FakeBrowserWindow()
    FakeBrowserWindow.focused = null
    mockPlay.mockResolvedValue(true)

    const message: HostAttention = {
      kind: 'error',
      sessionId: 'sess-unfocused',
      title: 'Command failed',
      body: 'Exit code 1',
    }

    notifyAttention(
      message,
      settingsWith({ error: true, sound: true, soundTiming: 'background' }),
      () => false,
    )

    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockNotificationOptions[0]).toMatchObject({
      title: 'Command failed',
      body: 'Exit code 1',
      silent: true,
    })
    expect(mockPlay).toHaveBeenCalledWith('basso')
  })

  it('falls back to OS notification when the focused main window webContents is destroyed', () => {
    const mainWindow = new FakeBrowserWindow()
    mainWindow.destroyWebContents()
    FakeBrowserWindow.focused = mainWindow
    mockPlay.mockResolvedValue(true)

    notifyAttention(
      {
        kind: 'turn-ended',
        sessionId: 'sess-destroyed-wc',
        title: 'Task done',
        body: 'Finished in background',
      },
      settingsWith({ turnEnded: true, sound: true, soundTiming: 'background' }),
      () => false,
    )

    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('pop')
  })

  it('suppresses OS notification for non-toast kinds when main window is focused, but notifies when a panel is focused', () => {
    const mainWindow = new FakeBrowserWindow()
    const devtoolsWindow = createDevToolsWindow('DevTools') as unknown as FakeBrowserWindow
    mockPlay.mockResolvedValue(true)

    const limitMessage: HostAttention = {
      kind: 'plan-limit',
      agentId: 'codex',
      key: 'codex:5h',
      level: 'reached',
      usedPercent: 100,
      title: 'Limit reached',
      body: '5h quota exhausted',
    }

    FakeBrowserWindow.focused = mainWindow
    notifyAttention(
      limitMessage,
      settingsWith({ planLimits: true, sound: true, soundTiming: 'background' }),
      () => false,
    )
    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).not.toHaveBeenCalled()

    FakeBrowserWindow.focused = devtoolsWindow
    notifyAttention(
      limitMessage,
      settingsWith({ planLimits: true, sound: true, soundTiming: 'background' }),
      () => false,
    )
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('basso')
  })

  it('applies main-window-only focus checks in notifyDiscovery', () => {
    const mainWindow = new FakeBrowserWindow()
    const devtoolsWindow = createDevToolsWindow('DevTools') as unknown as FakeBrowserWindow
    const trayPanel = new FakeBrowserWindow()
    markPanel(trayPanel as unknown as Electron.BrowserWindow)
    mockPlay.mockResolvedValue(true)

    // Main window focused -> suppresses OS notification and treats sound as focused.
    FakeBrowserWindow.focused = mainWindow
    notifyDiscovery(
      discoveryConfirmEvent(101),
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).not.toHaveBeenCalled()

    // Detached DevTools focused -> shows OS notification and plays approval sound as unfocused.
    FakeBrowserWindow.focused = devtoolsWindow
    notifyDiscovery(
      discoveryConfirmEvent(102),
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('glass')

    mockNotificationShow.mockClear()
    mockPlay.mockClear()

    // Tray panel focused -> shows OS notification and plays approval sound as unfocused.
    FakeBrowserWindow.focused = trayPanel
    notifyDiscovery(
      discoveryConfirmEvent(103),
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('glass')

    mockNotificationShow.mockClear()
    mockPlay.mockClear()

    // No window focused -> shows OS notification and plays approval sound as unfocused.
    FakeBrowserWindow.focused = null
    notifyDiscovery(
      discoveryConfirmEvent(104),
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('glass')
  })

  it('notifies a new pairing request that has the number of one that ended', () => {
    FakeBrowserWindow.focused = null
    const settings = settingsWith({ sound: false })
    const notify = (event: DiscoveryRequestEvent): void => notifyDiscovery(event, settings, vi.fn())
    notify(discoveryConfirmEvent(1))
    // Its device confirming the code sends the same request again.
    notify(discoveryConfirmEvent(1))
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)

    // The end of another request leaves the record alone.
    notify({ requestId: 2, request: { state: 'closed', reason: 'cancelled' } })
    notify(discoveryConfirmEvent(1))
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)

    // The remote host stopped; the next one counts from 1 again.
    notify({ requestId: 1, request: { state: 'closed', reason: 'stopped' } })
    notify(discoveryConfirmEvent(1))
    expect(mockNotificationShow).toHaveBeenCalledTimes(2)
    notify({ requestId: 1, request: { state: 'closed', reason: 'stopped' } })
  })

  it('deduplicates pairing request confirmations after the request was seen while focused or without OS notification support', () => {
    const mainWindow = new FakeBrowserWindow()
    mockPlay.mockResolvedValue(true)
    const alwaysSound = settingsWith({ sound: true, soundTiming: 'always' })
    const confirmEvent = (requestId: number, deviceConfirmed: boolean): DiscoveryRequestEvent => {
      const base = discoveryConfirmEvent(requestId)
      if (base.request.state !== 'confirm') return base
      return { ...base, request: { ...base.request, deviceConfirmed } }
    }

    // Scenario A: seen while focused -> device confirms while still focused -> sound plays once.
    FakeBrowserWindow.focused = mainWindow
    notifyDiscovery(confirmEvent(201, false), alwaysSound, vi.fn())
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).toHaveBeenCalledTimes(1)
    notifyDiscovery(confirmEvent(201, true), alwaysSound, vi.fn())
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).toHaveBeenCalledTimes(1)
    notifyDiscovery(
      { requestId: 201, request: { state: 'closed', reason: 'added' } },
      alwaysSound,
      vi.fn(),
    )

    mockNotificationShow.mockClear()
    mockPlay.mockClear()

    // Scenario B: seen while focused -> user blurs window -> device confirms -> no OS notification or extra sound.
    FakeBrowserWindow.focused = mainWindow
    notifyDiscovery(confirmEvent(202, false), alwaysSound, vi.fn())
    expect(mockPlay).toHaveBeenCalledTimes(1)
    FakeBrowserWindow.focused = null
    notifyDiscovery(confirmEvent(202, true), alwaysSound, vi.fn())
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).toHaveBeenCalledTimes(1)
    notifyDiscovery(
      { requestId: 202, request: { state: 'closed', reason: 'added' } },
      alwaysSound,
      vi.fn(),
    )

    mockNotificationShow.mockClear()
    mockPlay.mockClear()

    // Scenario C: unfocused without OS notification support -> sound plays once across ask and confirm.
    const originalSupported = FakeNotification.isSupported
    FakeNotification.isSupported = () => false
    try {
      FakeBrowserWindow.focused = null
      notifyDiscovery(confirmEvent(203, false), alwaysSound, vi.fn())
      notifyDiscovery(confirmEvent(203, true), alwaysSound, vi.fn())
      expect(mockNotificationShow).not.toHaveBeenCalled()
      expect(mockPlay).toHaveBeenCalledTimes(1)
    } finally {
      FakeNotification.isSupported = originalSupported
      notifyDiscovery(
        { requestId: 203, request: { state: 'closed', reason: 'cancelled' } },
        alwaysSound,
        vi.fn(),
      )
    }

    mockNotificationShow.mockClear()
    mockPlay.mockClear()

    // Ending a request that was first seen while focused still clears tracking for reused ids after restart.
    FakeBrowserWindow.focused = mainWindow
    notifyDiscovery(confirmEvent(204, false), alwaysSound, vi.fn())
    expect(mockPlay).toHaveBeenCalledTimes(1)
    notifyDiscovery(
      { requestId: 204, request: { state: 'closed', reason: 'stopped' } },
      alwaysSound,
      vi.fn(),
    )
    FakeBrowserWindow.focused = null
    notifyDiscovery(confirmEvent(204, false), alwaysSound, vi.fn())
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledTimes(2)
    notifyDiscovery(
      { requestId: 204, request: { state: 'closed', reason: 'stopped' } },
      alwaysSound,
      vi.fn(),
    )
  })

  it('applies main-window-only focus checks in notifyNotice', () => {
    const mainWindow = new FakeBrowserWindow()
    const devtoolsWindow = createDevToolsWindow('DevTools') as unknown as FakeBrowserWindow
    const trayPanel = new FakeBrowserWindow()
    markPanel(trayPanel as unknown as Electron.BrowserWindow)
    mockPlay.mockResolvedValue(true)

    const words = { title: 'Update ready', body: 'Restart to install' }

    // Main window focused -> suppresses OS notification and treats sound as focused.
    FakeBrowserWindow.focused = mainWindow
    notifyNotice(
      'update:focused',
      words,
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).not.toHaveBeenCalled()

    // Detached DevTools focused -> shows OS notification and plays sound as unfocused.
    FakeBrowserWindow.focused = devtoolsWindow
    notifyNotice(
      'update:devtools',
      words,
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('pop')

    mockNotificationShow.mockClear()
    mockPlay.mockClear()

    // Tray panel focused -> shows OS notification and plays sound as unfocused.
    FakeBrowserWindow.focused = trayPanel
    notifyNotice(
      'update:tray-panel',
      words,
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('pop')

    mockNotificationShow.mockClear()
    mockPlay.mockClear()

    // No window focused -> shows OS notification and plays sound as unfocused.
    FakeBrowserWindow.focused = null
    notifyNotice(
      'update:unfocused',
      words,
      settingsWith({ sound: true, soundTiming: 'background' }),
      vi.fn(),
    )
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    expect(mockPlay).toHaveBeenCalledWith('pop')
  })

  it('propagates remote hostId on focused app:attention notices and unfocused notification commands', () => {
    const hostA = 'a'.repeat(32)
    const mainWindow = new FakeBrowserWindow()
    FakeBrowserWindow.focused = mainWindow
    mockPlay.mockResolvedValue(true)

    const message: HostAttention = {
      kind: 'turn-ended',
      sessionId: 'same-uuid',
      title: 'Finished',
      body: 'Done on Box A',
    }

    notifyAttention(message, settingsWith({ turnEnded: true, sound: false }), () => false, {
      id: hostA,
      name: 'Box A',
    })

    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:attention', {
      sessionId: 'same-uuid',
      hostId: hostA,
      kind: 'turn-ended',
      title: 'Box A · Finished',
      body: 'Done on Box A',
    })

    // Unfocused: clicking OS notification sends open-session with hostId.
    FakeBrowserWindow.focused = null
    mainWindow.webContents.send.mockClear()
    const listeners = new Map<string, (...args: unknown[]) => void>()
    mockNotificationOn.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
      listeners.set(event, fn)
    })

    notifyAttention(
      {
        kind: 'turn-ended',
        sessionId: 'same-uuid',
        title: 'Reminder',
        body: 'Check build',
        reminder: { id: 'rem-1' },
      },
      settingsWith({ permission: true, sound: false }),
      () => false,
      { id: hostA, name: 'Box A' },
    )

    listeners.get('click')?.()
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:command', {
      kind: 'open-session',
      sessionId: 'same-uuid',
      hostId: hostA,
      reminderId: 'rem-1',
    })

    mainWindow.webContents.send.mockClear()
    listeners.get('action')?.({ actionIndex: 1 })
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:command', {
      kind: 'snooze-reminder',
      sessionId: 'same-uuid',
      hostId: hostA,
      reminder: { id: 'rem-1' },
      title: 'Box A · Reminder',
    })
  })

  it('suppresses side-chat notifications while actively viewed in a focused window and delivers them otherwise (#12214)', () => {
    const mainWindow = new FakeBrowserWindow()
    FakeBrowserWindow.focused = mainWindow
    mockPlay.mockResolvedValue(true)

    const sideMessage: HostAttention = {
      kind: 'turn-ended',
      sessionId: 'main-1',
      sideSessionId: 'side-1',
      title: 'Done: Side question',
      body: 'Here is the answer',
      front: { any: true, local: true, devices: [] },
    }

    // Actively viewing that side chat in the focused window -> completely suppressed.
    notifyAttention(sideMessage, settingsWith({ turnEnded: true, sound: true }), () => false)
    expect(mainWindow.webContents.send).not.toHaveBeenCalled()
    expect(mockNotificationShow).not.toHaveBeenCalled()
    expect(mockPlay).not.toHaveBeenCalled()

    // Focused window on another session (side chat not in front) -> emits app:attention with sideSessionId.
    notifyAttention(
      { ...sideMessage, front: { any: false, local: false, devices: [] } },
      settingsWith({ turnEnded: true, sound: false }),
      () => false,
    )
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:attention', {
      sessionId: 'main-1',
      sideSessionId: 'side-1',
      kind: 'turn-ended',
      title: 'Done: Side question',
      body: 'Here is the answer',
    })

    // Unfocused window -> shows OS notification and click opens parent + sideSessionId.
    FakeBrowserWindow.focused = null
    mainWindow.webContents.send.mockClear()
    const listeners = new Map<string, (...args: unknown[]) => void>()
    mockNotificationOn.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
      listeners.set(event, fn)
    })
    notifyAttention(sideMessage, settingsWith({ turnEnded: true, sound: false }), () => false)
    expect(mockNotificationShow).toHaveBeenCalledTimes(1)
    listeners.get('click')?.()
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:command', {
      kind: 'open-session',
      sessionId: 'main-1',
      sideSessionId: 'side-1',
    })
  })
})
