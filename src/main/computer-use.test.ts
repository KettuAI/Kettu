import { execFile as execFileCb } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appIdentity } from '../agent-host/computer/policy'

const execFileAsync = promisify(execFileCb)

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
  const missingKeyError = (key: string) =>
    Object.assign(new Error(`No value at that key path or invalid key path: ${key}`), {
      code: 1,
      stderr: `Could not extract value, error: No value at that key path or invalid key path: ${key}`,
    })

  it('extracts only needed macOS Info.plist fields via plutil with path passed as an argument', async () => {
    const plistPath = '/Applications/Example Bank.app/Contents/Info.plist'
    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === '-extract' && args[1] === 'CFBundleIdentifier') {
        return { stdout: 'Com.Example.BankApp\n' }
      }
      if (args[0] === '-extract' && args[1] === 'CFBundleDisplayName') {
        return { stdout: 'Example Bank\n' }
      }
      throw missingKeyError(args[1] ?? '')
    })
    const app = await resolveComputerAppFromPath('/Applications/Example Bank.app', {
      platform: 'darwin',
      fileExists: async (p) => p === plistPath,
      execFile,
    })
    expect(app).toEqual({ id: 'com.example.bankapp', name: 'Example Bank' })
    expect(execFile).toHaveBeenNthCalledWith(
      1,
      '/usr/bin/plutil',
      ['-extract', 'CFBundleIdentifier', 'raw', '-expect', 'string', '-o', '-', '--', plistPath],
      expect.any(Object),
    )
    expect(execFile).toHaveBeenNthCalledWith(
      2,
      '/usr/bin/plutil',
      ['-extract', 'CFBundleDisplayName', 'raw', '-expect', 'string', '-o', '-', '--', plistPath],
      expect.any(Object),
    )
    expect(execFile).toHaveBeenCalledTimes(2)
  })

  it('falls back to WrappedBundle/Info.plist on macOS when Contents/Info.plist is absent', async () => {
    const wrappedPlist = '/Applications/MobileBank.app/WrappedBundle/Info.plist'
    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === '-extract' && args[1] === 'CFBundleIdentifier') {
        return { stdout: 'Com.Example.MobileBank\n' }
      }
      if (args[0] === '-extract' && args[1] === 'CFBundleName') {
        return { stdout: 'Mobile Bank\n' }
      }
      throw missingKeyError(args[1] ?? '')
    })
    const app = await resolveComputerAppFromPath('/Applications/MobileBank.app', {
      platform: 'darwin',
      fileExists: async (p) => p === wrappedPlist,
      execFile,
    })
    expect(app).toEqual({ id: 'com.example.mobilebank', name: 'Mobile Bank' })
    expect(execFile).toHaveBeenCalledWith(
      '/usr/bin/plutil',
      ['-extract', 'CFBundleIdentifier', 'raw', '-expect', 'string', '-o', '-', '--', wrappedPlist],
      expect.any(Object),
    )
  })

  it('rejects macOS .app bundles when Info.plist is missing, unreadable, or plutil fails instead of falling back to filename', async () => {
    await expect(
      resolveComputerAppFromPath('/Applications/CustomTool.app', {
        platform: 'darwin',
        fileExists: async () => false,
      }),
    ).rejects.toThrow(/identifier/i)

    await expect(
      resolveComputerAppFromPath('/Applications/CustomTool.app', {
        platform: 'darwin',
        fileExists: async () => true,
        execFile: async () => {
          throw new Error('plutil unavailable')
        },
      }),
    ).rejects.toThrow(/identifier/i)

    // Non-missing plutil failure during extraction (e.g. timeout/kill) must reject rather than fall back.
    await expect(
      resolveComputerAppFromPath('/Applications/CustomTool.app', {
        platform: 'darwin',
        fileExists: async () => true,
        execFile: async () => {
          throw Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' })
        },
      }),
    ).rejects.toThrow(/identifier/i)

    await expect(
      pickComputerApp(null, {
        platform: 'darwin',
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: ['/Applications/CustomTool.app'],
        }),
        fileExists: async () => true,
        execFile: async () => {
          throw new Error('timed out')
        },
      }),
    ).rejects.toThrow(/identifier/i)
  })

  it('falls back to .app filename on macOS only when Info.plist parses cleanly without CFBundleIdentifier, matching appIdentity', async () => {
    const resolved = await resolveComputerAppFromPath('/Applications/CustomTool.app', {
      platform: 'darwin',
      fileExists: async (p) => p === '/Applications/CustomTool.app/Contents/Info.plist',
      execFile: async (_file, args) => {
        if (args[0] === '-extract' && args[1] === 'CFBundleName') {
          return { stdout: 'CustomTool\n' }
        }
        throw missingKeyError(args[1] ?? '')
      },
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

  it.runIf(process.platform === 'darwin')(
    'reads real temp macOS .app bundles containing <data>/<date> keys, binary plists, WrappedBundle symlinks, and special path characters',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'kettu-computer-app-picker-'))
      try {
        const xmlWithDataAndDate = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
          '<plist version="1.0">',
          '<dict>',
          '  <key>CFBundleIdentifier</key>',
          '  <string>Com.Example.RichPlist</string>',
          '  <key>CFBundleDisplayName</key>',
          '  <string>Rich Plist App</string>',
          '  <key>OpaqueBlob</key>',
          '  <data>AQIDBA==</data>',
          '  <key>BuildTimestamp</key>',
          '  <date>2026-01-01T00:00:00Z</date>',
          '</dict>',
          '</plist>',
        ].join('\n')

        // 1. Standard .app with XML Info.plist containing <data> and <date> keys.
        const xmlApp = join(root, 'RichPlist.app')
        await mkdir(join(xmlApp, 'Contents'), { recursive: true })
        await writeFile(join(xmlApp, 'Contents', 'Info.plist'), xmlWithDataAndDate)
        expect(await resolveComputerAppFromPath(xmlApp, { platform: 'darwin' })).toEqual({
          id: 'com.example.richplist',
          name: 'Rich Plist App',
        })

        // 2. Binary Info.plist containing <data> and <date> keys.
        const binApp = join(root, 'BinaryPlist.app')
        await mkdir(join(binApp, 'Contents'), { recursive: true })
        const binPlist = join(binApp, 'Contents', 'Info.plist')
        await writeFile(binPlist, xmlWithDataAndDate)
        await execFileAsync('/usr/bin/plutil', ['-convert', 'binary1', '--', binPlist])
        expect(await resolveComputerAppFromPath(binApp, { platform: 'darwin' })).toEqual({
          id: 'com.example.richplist',
          name: 'Rich Plist App',
        })

        // 3. Apple Silicon iOS/iPadOS WrappedBundle app (WrappedBundle symlink -> Wrapper/<name>.app).
        const wrappedApp = join(root, 'MobileBank.app')
        const innerApp = join(wrappedApp, 'Wrapper', 'MobileBank.app')
        await mkdir(innerApp, { recursive: true })
        await writeFile(
          join(innerApp, 'Info.plist'),
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0">',
            '<dict>',
            '  <key>CFBundleIdentifier</key>',
            '  <string>Com.Example.MobileBank</string>',
            '  <key>CFBundleName</key>',
            '  <string>Mobile Bank</string>',
            '  <key>SignatureBlob</key>',
            '  <data>deadbeef</data>',
            '</dict>',
            '</plist>',
          ].join('\n'),
        )
        await symlink(join('Wrapper', 'MobileBank.app'), join(wrappedApp, 'WrappedBundle'))
        expect(await resolveComputerAppFromPath(wrappedApp, { platform: 'darwin' })).toEqual({
          id: 'com.example.mobilebank',
          name: 'Mobile Bank',
        })

        // 4. App path containing spaces, quotes, shell metacharacters, and a leading dash.
        const trickyApp = join(root, "-Tricky 'App' $(id).app")
        await mkdir(join(trickyApp, 'Contents'), { recursive: true })
        await writeFile(join(trickyApp, 'Contents', 'Info.plist'), xmlWithDataAndDate)
        expect(await resolveComputerAppFromPath(trickyApp, { platform: 'darwin' })).toEqual({
          id: 'com.example.richplist',
          name: 'Rich Plist App',
        })

        // 5. Corrupt or non-dictionary Info.plist is rejected rather than falling back to filename.
        const corruptApp = join(root, 'Corrupt.app')
        await mkdir(join(corruptApp, 'Contents'), { recursive: true })
        await writeFile(join(corruptApp, 'Contents', 'Info.plist'), 'not-a-valid-plist')
        await expect(
          resolveComputerAppFromPath(corruptApp, { platform: 'darwin' }),
        ).rejects.toThrow(/identifier/i)

        const arrayPlistApp = join(root, 'ArrayRoot.app')
        await mkdir(join(arrayPlistApp, 'Contents'), { recursive: true })
        await writeFile(
          join(arrayPlistApp, 'Contents', 'Info.plist'),
          '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><array><string>x</string></array></plist>',
        )
        await expect(
          resolveComputerAppFromPath(arrayPlistApp, { platform: 'darwin' }),
        ).rejects.toThrow(/identifier/i)

        // 6. Valid Info.plist without CFBundleIdentifier falls back to .app filename.
        const noIdApp = join(root, 'NoBundleId.app')
        await mkdir(join(noIdApp, 'Contents'), { recursive: true })
        await writeFile(
          join(noIdApp, 'Contents', 'Info.plist'),
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0">',
            '<dict><key>CFBundleName</key><string>No Bundle Id</string></dict>',
            '</plist>',
          ].join('\n'),
        )
        expect(await resolveComputerAppFromPath(noIdApp, { platform: 'darwin' })).toEqual({
          id: 'nobundleid.app',
          name: 'No Bundle Id',
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
