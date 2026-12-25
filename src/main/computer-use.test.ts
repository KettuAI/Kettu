import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appIdentity } from '../agent-host/computer/policy'

const electronMock = vi.hoisted(() => ({
  app: {
    isPackaged: false,
    getAppPath: vi.fn(() => '/tmp/kettu'),
    getFileIcon: vi.fn(),
  },
  desktopCapturer: {
    getSources: vi.fn<() => Promise<unknown[]>>(),
  },
  dialog: {
    showOpenDialog: vi.fn(),
  },
  nativeImage: {
    createThumbnailFromPath: vi.fn(),
  },
  shell: {
    openExternal: vi.fn<(url: string) => Promise<void>>(),
  },
  systemPreferences: {
    getMediaAccessStatus: vi.fn<(mediaType: string) => string>(),
    isTrustedAccessibilityClient: vi.fn<(prompt: boolean) => boolean>(),
  },
}))

vi.mock('electron', () => electronMock)

const { pickComputerApp, requestComputerPermission, resolveComputerAppFromPath } =
  await import('./computer-use')

const ACCESSIBILITY_PANE =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
const SCREEN_CAPTURE_PANE =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'

describe('requestComputerPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    electronMock.desktopCapturer.getSources.mockResolvedValue([])
    electronMock.shell.openExternal.mockResolvedValue(undefined)
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('denied')
    electronMock.systemPreferences.isTrustedAccessibilityClient.mockReturnValue(false)
  })

  it('triggers desktopCapturer before opening System Settings when macOS screen status is denied', async () => {
    const order: string[] = []
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('denied')
    electronMock.desktopCapturer.getSources.mockImplementation(async () => {
      order.push('getSources')
      // Electron on macOS rejects getSources() immediately when CGRequestScreenCaptureAccess()
      // returns false after registering Kettu in TCC.
      throw new Error('Failed to get sources.')
    })
    electronMock.shell.openExternal.mockImplementation(async () => {
      order.push('openExternal')
    })

    await requestComputerPermission('screen-recording', { platform: 'darwin' })

    expect(electronMock.systemPreferences.getMediaAccessStatus).toHaveBeenCalledWith('screen')
    expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledWith({
      types: ['screen'],
      thumbnailSize: { width: 0, height: 0 },
    })
    expect(electronMock.shell.openExternal).toHaveBeenCalledWith(SCREEN_CAPTURE_PANE)
    expect(order).toEqual(['getSources', 'openExternal'])
  })

  it.each(['not-determined', 'restricted', 'unknown'] as const)(
    'probes desktopCapturer and opens System Settings when macOS screen status is %s',
    async (status) => {
      electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue(status)
      electronMock.desktopCapturer.getSources.mockRejectedValue(new Error('Failed to get sources.'))

      await requestComputerPermission('screen-recording', { platform: 'darwin' })

      expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledTimes(1)
      expect(electronMock.shell.openExternal).toHaveBeenCalledWith(SCREEN_CAPTURE_PANE)
    },
  )

  it('does not probe or open System Settings when Screen Recording is already granted', async () => {
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('granted')

    await requestComputerPermission('screen-recording', { platform: 'darwin' })

    expect(electronMock.desktopCapturer.getSources).not.toHaveBeenCalled()
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
  })

  it('skips opening System Settings when Screen Recording becomes granted during the probe', async () => {
    electronMock.systemPreferences.getMediaAccessStatus
      .mockReturnValueOnce('denied')
      .mockReturnValueOnce('granted')
    electronMock.desktopCapturer.getSources.mockResolvedValue([])

    await requestComputerPermission('screen-recording', { platform: 'darwin' })

    expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledTimes(1)
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
  })

  it('propagates shell.openExternal failures after probing Screen Recording', async () => {
    electronMock.systemPreferences.getMediaAccessStatus.mockReturnValue('denied')
    electronMock.desktopCapturer.getSources.mockRejectedValue(new Error('Failed to get sources.'))
    electronMock.shell.openExternal.mockRejectedValue(new Error('Settings unavailable'))

    await expect(
      requestComputerPermission('screen-recording', { platform: 'darwin' }),
    ).rejects.toThrow('Settings unavailable')
    expect(electronMock.desktopCapturer.getSources).toHaveBeenCalledTimes(1)
  })

  it('prompts macOS Accessibility and opens System Settings when not trusted', async () => {
    electronMock.systemPreferences.isTrustedAccessibilityClient.mockReturnValue(false)

    await requestComputerPermission('accessibility', { platform: 'darwin' })

    expect(electronMock.systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledWith(true)
    expect(electronMock.desktopCapturer.getSources).not.toHaveBeenCalled()
    expect(electronMock.shell.openExternal).toHaveBeenCalledWith(ACCESSIBILITY_PANE)
  })

  it('skips opening System Settings when Accessibility is already trusted', async () => {
    electronMock.systemPreferences.isTrustedAccessibilityClient.mockReturnValue(true)

    await requestComputerPermission('accessibility', { platform: 'darwin' })

    expect(electronMock.systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledWith(true)
    expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
  })

  it.each(['win32', 'linux'] as const)(
    'is a no-op on %s for both permission kinds',
    async (platform) => {
      await requestComputerPermission('screen-recording', { platform })
      await requestComputerPermission('accessibility', { platform })

      expect(electronMock.systemPreferences.getMediaAccessStatus).not.toHaveBeenCalled()
      expect(electronMock.systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled()
      expect(electronMock.desktopCapturer.getSources).not.toHaveBeenCalled()
      expect(electronMock.shell.openExternal).not.toHaveBeenCalled()
    },
  )
})

describe('resolveComputerAppFromPath and pickComputerApp', () => {
  it('resolves macOS .app bundle id and display name from Info.plist via injected execFile', async () => {
    const execFile = vi.fn(async () => ({
      stdout: JSON.stringify({
        CFBundleIdentifier: 'Com.Example.BankApp',
        CFBundleDisplayName: 'Example Bank',
      }),
    }))
    const app = await resolveComputerAppFromPath('/Applications/Example Bank.app', {
      platform: 'darwin',
      execFile,
    })
    expect(app).toEqual({ id: 'com.example.bankapp', name: 'Example Bank' })
    expect(execFile).toHaveBeenCalledWith(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', '/Applications/Example Bank.app/Contents/Info.plist'],
      expect.any(Object),
    )
  })

  it('rejects macOS .app bundles when Info.plist cannot be read instead of falling back to filename', async () => {
    await expect(
      resolveComputerAppFromPath('/Applications/CustomTool.app', {
        platform: 'darwin',
        execFile: async () => {
          throw new Error('plutil unavailable')
        },
      }),
    ).rejects.toThrow(/identifier/i)

    await expect(
      resolveComputerAppFromPath('/Applications/CustomTool.app', {
        platform: 'darwin',
        execFile: async () => ({ stdout: '{not-json' }),
      }),
    ).rejects.toThrow(/identifier/i)

    await expect(
      resolveComputerAppFromPath('/Applications/CustomTool.app', {
        platform: 'darwin',
        execFile: async () => ({ stdout: 'null' }),
      }),
    ).rejects.toThrow(/identifier/i)

    await expect(
      pickComputerApp(null, {
        platform: 'darwin',
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: ['/Applications/CustomTool.app'],
        }),
        execFile: async () => {
          throw new Error('timed out')
        },
      }),
    ).rejects.toThrow(/identifier/i)
  })

  it('falls back to .app filename on macOS only when Info.plist parses cleanly without CFBundleIdentifier, matching appIdentity', async () => {
    const resolved = await resolveComputerAppFromPath('/Applications/CustomTool.app', {
      platform: 'darwin',
      execFile: async () => ({
        stdout: JSON.stringify({ CFBundleName: 'CustomTool' }),
      }),
    })
    const fromDriver = appIdentity(
      {
        pid: 42,
        name: 'CustomTool',
        bundleId: null,
        launchPath: '/Applications/CustomTool.app',
      },
      'darwin',
    )
    expect(resolved).toEqual({ id: 'customtool.app', name: 'CustomTool' })
    expect(resolved?.id).toBe(fromDriver?.id)
  })

  it('resolves Windows executables and Linux binaries / .desktop entries with env prefixes', async () => {
    expect(
      await resolveComputerAppFromPath('C:\\Program Files\\Bank\\MyBank.exe', {
        platform: 'win32',
      }),
    ).toEqual({ id: 'mybank.exe', name: 'MyBank' })

    expect(
      await resolveComputerAppFromPath('/usr/bin/signal-desktop', {
        platform: 'linux',
      }),
    ).toEqual({ id: 'signal-desktop', name: 'signal-desktop' })

    expect(
      await resolveComputerAppFromPath('/usr/share/applications/mybank.desktop', {
        platform: 'linux',
        readFile: async () => '[Desktop Entry]\nName=My Bank\nExec="/opt/mybank/MyBank" %U\n',
      }),
    ).toEqual({ id: 'mybank', name: 'My Bank' })

    expect(
      await resolveComputerAppFromPath('/usr/share/applications/env-bank.desktop', {
        platform: 'linux',
        readFile: async () =>
          '[Desktop Entry]\nName=My Bank\nExec=env FOO=1 /opt/mybank/MyBank %U\n',
      }),
    ).toEqual({ id: 'mybank', name: 'My Bank' })

    expect(
      await resolveComputerAppFromPath('/usr/share/applications/signal.desktop', {
        platform: 'linux',
        readFile: async () =>
          '[Desktop Entry]\nName=Signal\nExec=/usr/bin/env -u DISPLAY BAR="a b" /usr/bin/signal-desktop --no-sandbox %U\n',
      }),
    ).toEqual({ id: 'signal-desktop', name: 'Signal' })
  })

  it('rejects Linux .desktop wrappers and unreadable entries instead of recording env/flatpak/sh/snap', async () => {
    const wrappers = [
      'Exec=flatpak run com.example.Bank',
      'Exec=sh -c "/opt/mybank/MyBank"',
      'Exec=/bin/bash -c "exec mybank"',
      'Exec=snap run mybank',
      'Exec=env FOO=1 flatpak run com.example.Bank',
      'Exec=env FOO=1',
      'Name=No Exec',
    ]
    for (const line of wrappers) {
      await expect(
        resolveComputerAppFromPath('/usr/share/applications/wrapped.desktop', {
          platform: 'linux',
          readFile: async () => `[Desktop Entry]\nName=Wrapped Bank\n${line}\n`,
        }),
        line,
      ).rejects.toThrow(/identifier/i)
    }

    await expect(
      resolveComputerAppFromPath('/usr/share/applications/broken.desktop', {
        platform: 'linux',
        readFile: async () => {
          throw new Error('EACCES')
        },
      }),
    ).rejects.toThrow(/identifier/i)
  })

  it('returns null when the picker dialog is canceled and resolves when a path is picked', async () => {
    const canceled = await pickComputerApp(null, {
      platform: 'darwin',
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    })
    expect(canceled).toBeNull()

    const picked = await pickComputerApp(null, {
      platform: 'win32',
      showOpenDialog: async () => ({
        canceled: false,
        filePaths: ['C:\\Apps\\VaultClient.exe'],
      }),
    })
    expect(picked).toEqual({ id: 'vaultclient.exe', name: 'VaultClient' })
  })
})
