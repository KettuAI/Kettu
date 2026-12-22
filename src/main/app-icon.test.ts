import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppDetailsOptions, NativeImage, ShortcutDetails } from 'electron'

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    name: 'Kettu',
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    dock: { setIcon: vi.fn() },
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => false }),
    createEmpty: () => ({ isEmpty: () => true }),
  },
  shell: {
    readShortcutLink: vi.fn(),
    writeShortcutLink: vi.fn(),
  },
}))

const { AppIconController, APP_USER_MODEL_ID, syncWindowsShortcuts } = await import('./app-icon')
const { AppStateStore } = await import('./app-state')
const {
  appBundlePathFromExecPath,
  dockPinStatusFromPlistXml,
  parseApplePlistXml,
  readMacDockIconStatus,
} = await import('./mac-dock-status')
const {
  createMacBundleIconSync,
  isAppTranslocatedPath,
  MAC_CUSTOM_ICON_ENTRY,
  parseMacBundleIconStamp,
  resolveMacAppBundlePath,
} = await import('./mac-bundle-icon')
const { createWindowsThemeIconStore, icoSizes } = await import('./windows-theme-icon')

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function fakeImage(): NativeImage {
  return { isEmpty: () => false } as unknown as NativeImage
}

describe('AppIconController deferred Windows shortcut sync with cached pinnedAppId', () => {
  it('uses initialPinnedAppId before first show and updates cache when pinned state changes', () => {
    const appDetailsCalls: AppDetailsOptions[] = []
    const taskbarChanged = vi.fn()
    const pinnedChanges: Array<string | null> = []
    const fakeWindow = {
      isDestroyed: () => false,
      setIcon: vi.fn(),
      setAppDetails: vi.fn((options: AppDetailsOptions) => {
        appDetailsCalls.push(options)
      }),
    }
    let syncedPinnedId: string | null = 'sh.kettu.pinned'
    const syncWindowsShortcuts = vi.fn(() => ({
      pinnedAppId: syncedPinnedId,
      updated: [],
      iconsInUse: [],
    }))

    const controller = new AppIconController({
      platform: 'win32',
      isPackaged: true,
      resolvePath: (icon) => `C:\\Program Files\\Kettu\\resources\\app-icons\\${icon}.ico`,
      fileExists: () => true,
      loadImage: fakeImage,
      createEmptyImage: fakeImage,
      setDockIcon: vi.fn(),
      getWindows: () => [fakeWindow],
      appUserModelId: APP_USER_MODEL_ID,
      initialPinnedAppId: 'sh.kettu.pinned',
      onPinnedAppIdChanged: (id) => pinnedChanges.push(id),
      appName: 'Kettu',
      execPath: 'C:\\Program Files\\Kettu\\Kettu.exe',
      syncWindowsShortcuts,
      onWindowTaskbarChanged: taskbarChanged,
      warn: vi.fn(),
    })

    // Startup applies non-default icon with shortcut sync deferred: no shortcut I/O yet.
    controller.apply('ink', { deferShortcutSync: true })
    expect(syncWindowsShortcuts).not.toHaveBeenCalled()

    // Window creation before first show must use the cached pinnedAppId instead of `${baseAppId}.ink`.
    appDetailsCalls.length = 0
    controller.applyToWindow(fakeWindow)
    expect(appDetailsCalls.at(-1)?.appId).toBe('sh.kettu.pinned')

    // Deferred sync confirms the same pinnedAppId: no redundant setAppDetails or cache write.
    appDetailsCalls.length = 0
    controller.syncShortcuts()
    expect(syncWindowsShortcuts).toHaveBeenCalledTimes(1)
    expect(pinnedChanges).toEqual([])
    expect(appDetailsCalls).toEqual([])

    // Changing icon when user has unpinned updates pinnedAppId to null and notifies cache callback.
    syncedPinnedId = null
    controller.apply('paper')
    expect(pinnedChanges).toEqual([null])
    expect(appDetailsCalls.at(-1)?.appId).toBe(`${APP_USER_MODEL_ID}.paper`)
    expect(taskbarChanged).toHaveBeenCalled()
  })

  it('persists and reloads windowsPinnedAppId in AppStateStore with legacy file fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-app-state-icon-'))
    tempDirs.push(dir)

    // Legacy app-state.json without windowsPinnedAppId loads cleanly as null.
    await writeFile(
      join(dir, 'app-state.json'),
      JSON.stringify({
        version: 1,
        lastRunVersion: '0.1.60',
        dismissedUpdate: null,
        skippedUpdate: null,
      }),
      'utf8',
    )
    const store1 = await AppStateStore.load(dir)
    expect(store1.get().windowsPinnedAppId).toBeNull()

    store1.update({ windowsPinnedAppId: 'sh.kettu.app' })
    await store1.flush()

    const store2 = await AppStateStore.load(dir)
    expect(store2.get().windowsPinnedAppId).toBe('sh.kettu.app')

    store2.update({ windowsPinnedAppId: null })
    await store2.flush()

    const store3 = await AppStateStore.load(dir)
    expect(store3.get().windowsPinnedAppId).toBeNull()
  })
})

function dockPlistXml(entriesXml: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>persistent-apps</key>
  <array>
    ${entriesXml}
  </array>
</dict>
</plist>`
}

function dockTileEntry(opts: { bundleId?: string; url?: string; dockExtraXml?: string }): string {
  return `<dict>
    <key>tile-data</key>
    <dict>
      <key>book</key>
      <data>Ym9va4ACAAAAAAUQQAAA</data>
      ${opts.bundleId ? `<key>bundle-identifier</key><string>${opts.bundleId}</string>` : ''}
      ${opts.dockExtraXml ?? ''}
      ${
        opts.url
          ? `<key>file-data</key><dict><key>_CFURLString</key><string>${opts.url}</string><key>_CFURLStringType</key><integer>15</integer></dict>`
          : ''
      }
      <key>file-label</key>
      <string>Kettu &amp; Co</string>
    </dict>
    <key>tile-type</key>
    <string>file-tile</string>
  </dict>`
}

describe('macOS com.apple.dock read-only dock-extra detection', () => {
  it('parses XML plists with binary data blobs, entities, and blocks prototype keys', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>__proto__</key><dict><key>polluted</key><true/></dict>
  <key>label</key><string>Kettu &amp; &lt;Dock&gt;</string>
  <key>count</key><integer>42</integer>
  <key>blob</key><data>AAAA</data>
  <key>empty</key><array/>
</dict>
</plist>`
    const parsed = parseApplePlistXml(xml) as Record<string, unknown>
    expect(parsed['label']).toBe('Kettu & <Dock>')
    expect(parsed['count']).toBe(42)
    expect(parsed['blob']).toBe('AAAA')
    expect(parsed['empty']).toEqual([])
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it('detects legacy-pin when dock-extra is false, 0, or omitted, and active when true or 1', () => {
    expect(
      dockPinStatusFromPlistXml(
        dockPlistXml(
          dockTileEntry({
            bundleId: APP_USER_MODEL_ID,
            url: 'file:///Applications/Kettu.app/',
            dockExtraXml: '<key>dock-extra</key><false/>',
          }),
        ),
        { appBundlePath: '/Applications/Kettu.app' },
      ),
    ).toBe('legacy-pin')

    expect(
      dockPinStatusFromPlistXml(
        dockPlistXml(
          dockTileEntry({
            bundleId: APP_USER_MODEL_ID,
            url: 'file:///Applications/Kettu.app/',
            dockExtraXml: '<key>dock-extra</key><integer>0</integer>',
          }),
        ),
      ),
    ).toBe('legacy-pin')

    expect(
      dockPinStatusFromPlistXml(
        dockPlistXml(
          dockTileEntry({
            bundleId: APP_USER_MODEL_ID,
            url: 'file:///Applications/Kettu.app/',
          }),
        ),
      ),
    ).toBe('legacy-pin')

    expect(
      dockPinStatusFromPlistXml(
        dockPlistXml(
          dockTileEntry({
            bundleId: APP_USER_MODEL_ID,
            url: 'file:///Applications/Kettu.app/',
            dockExtraXml: '<key>dock-extra</key><true/>',
          }),
        ),
        { appBundlePath: '/Applications/Kettu.app' },
      ),
    ).toBe('active')

    expect(
      dockPinStatusFromPlistXml(
        dockPlistXml(
          dockTileEntry({
            bundleId: APP_USER_MODEL_ID,
            dockExtraXml: '<key>dock-extra</key><integer>1</integer>',
          }),
        ),
      ),
    ).toBe('active')
  })

  it('prefers the running bundle path over other pinned copies with the same bundle identifier', () => {
    const xml = dockPlistXml(
      dockTileEntry({
        bundleId: APP_USER_MODEL_ID,
        url: 'file:///Users/dev/Downloads/Kettu.app/',
        dockExtraXml: '<key>dock-extra</key><false/>',
      }) +
        dockTileEntry({
          bundleId: APP_USER_MODEL_ID,
          url: 'file:///Applications/Kettu.app/',
          dockExtraXml: '<key>dock-extra</key><true/>',
        }),
    )
    expect(dockPinStatusFromPlistXml(xml, { appBundlePath: '/Applications/Kettu.app' })).toBe(
      'active',
    )
    expect(
      dockPinStatusFromPlistXml(xml, { appBundlePath: '/Users/dev/Downloads/Kettu.app' }),
    ).toBe('legacy-pin')
  })

  it('returns not-pinned when Kettu is absent and unknown on malformed plist', () => {
    expect(
      dockPinStatusFromPlistXml(
        dockPlistXml(
          dockTileEntry({
            bundleId: 'com.apple.Safari',
            url: 'file:///Applications/Safari.app/',
            dockExtraXml: '<key>dock-extra</key><false/>',
          }),
        ),
      ),
    ).toBe('not-pinned')

    expect(dockPinStatusFromPlistXml('not xml')).toBe('unknown')
  })

  it('extracts .app bundle path and handles platform/error guards in readMacDockIconStatus', async () => {
    expect(appBundlePathFromExecPath('/Applications/Kettu.app/Contents/MacOS/Kettu')).toBe(
      '/Applications/Kettu.app',
    )
    expect(appBundlePathFromExecPath('/usr/local/bin/electron')).toBeNull()

    expect(await readMacDockIconStatus({ platform: 'win32' })).toBe('unsupported')

    const warn = vi.fn()
    expect(
      await readMacDockIconStatus({
        platform: 'darwin',
        isPackaged: true,
        execPath: '/Applications/Kettu.app/Contents/MacOS/Kettu',
        exportDockPlist: async () => {
          throw new Error('defaults failed')
        },
        warn,
      }),
    ).toBe('unknown')
    expect(warn).toHaveBeenCalledTimes(1)

    expect(
      await readMacDockIconStatus({
        platform: 'darwin',
        isPackaged: true,
        execPath: '/Applications/Kettu.app/Contents/MacOS/Kettu',
        exportDockPlist: async () =>
          dockPlistXml(
            dockTileEntry({
              bundleId: APP_USER_MODEL_ID,
              url: 'file:///Applications/Kettu.app/',
              dockExtraXml: '<key>dock-extra</key><false/>',
            }),
          ),
      }),
    ).toBe('legacy-pin')
  })
})

describe('macOS opt-in .app bundle icon synchronization', () => {
  it('resolves .app bundle paths and detects App Translocation', () => {
    expect(resolveMacAppBundlePath('/Applications/Kettu.app/Contents/MacOS/Kettu')).toBe(
      '/Applications/Kettu.app',
    )
    expect(resolveMacAppBundlePath('/Users/dev/Applications/Kettu.app/Contents/MacOS/Kettu')).toBe(
      '/Users/dev/Applications/Kettu.app',
    )
    expect(resolveMacAppBundlePath('/usr/local/bin/electron')).toBeNull()
    expect(resolveMacAppBundlePath('')).toBeNull()

    expect(
      isAppTranslocatedPath('/private/var/folders/xx/yy/T/AppTranslocation/1234/d/Kettu.app'),
    ).toBe(true)
    expect(isAppTranslocatedPath('/Applications/Kettu.app')).toBe(false)

    expect(parseMacBundleIconStamp(null)).toBeNull()
    expect(parseMacBundleIconStamp('{bad json')).toBeNull()
    expect(
      parseMacBundleIconStamp(
        JSON.stringify({
          bundlePath: '/Applications/Kettu.app',
          imagePath: '/Applications/Kettu.app/Contents/Resources/app-icons/ink-sheets.png',
          appVersion: '0.1.80',
          imageMtimeMs: 123456,
        }),
      ),
    ).toEqual({
      bundlePath: '/Applications/Kettu.app',
      imagePath: '/Applications/Kettu.app/Contents/Resources/app-icons/ink-sheets.png',
      appVersion: '0.1.80',
      imageMtimeMs: 123456,
    })
  })

  it('never touches unpackaged dev builds or unmanaged bundles when disabled', async () => {
    const runSetIcon = vi.fn(async () => 'set:ok')
    const devSync = createMacBundleIconSync({
      isPackaged: false,
      execPath:
        '/Users/dev/project/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      appVersion: '0.1.80',
      stampPath: '/tmp/stamp.json',
      warn: vi.fn(),
      runSetIcon,
    })
    devSync.sync({ enabled: true, imagePath: '/tmp/ink.png' })
    await devSync.flush()
    expect(devSync.status()).toBe('not-packaged')
    expect(runSetIcon).not.toHaveBeenCalled()

    // Packaged app with opt-in disabled and a user-pasted Icon\r (no Kettu stamp): untouched.
    const disabledSync = createMacBundleIconSync({
      isPackaged: true,
      execPath: '/Applications/Kettu.app/Contents/MacOS/Kettu',
      appVersion: '0.1.80',
      stampPath: '/tmp/stamp.json',
      warn: vi.fn(),
      fileExists: (p) => p === `/Applications/Kettu.app/${MAC_CUSTOM_ICON_ENTRY}`,
      readText: async () => null,
      runSetIcon,
    })
    disabledSync.sync({ enabled: false, imagePath: null })
    await disabledSync.flush()
    expect(disabledSync.status()).toBe('idle')
    expect(runSetIcon).not.toHaveBeenCalled()
  })

  it('applies, skips matching stamps, re-applies after auto-update, and resets cleanly on disable', async () => {
    let stampContent: string | null = null
    let hasCustomIcon = false
    let appVersion = '0.1.80'
    const calls: Array<{ bundle: string; image: string | null }> = []

    const makeSync = () =>
      createMacBundleIconSync({
        isPackaged: true,
        execPath: '/Applications/Kettu.app/Contents/MacOS/Kettu',
        appVersion,
        stampPath: '/tmp/kettu-bundle-icon.json',
        warn: vi.fn(),
        fileExists: (filePath) => {
          if (filePath === `/Applications/Kettu.app/${MAC_CUSTOM_ICON_ENTRY}`) return hasCustomIcon
          return true
        },
        canWrite: async () => true,
        statMtimeMs: async () => 999,
        readText: async () => stampContent,
        writeTextAtomic: async (_path, content) => {
          stampContent = content
        },
        removeFile: async () => {
          stampContent = null
        },
        runSetIcon: async (bundle, image) => {
          calls.push({ bundle, image })
          hasCustomIcon = image !== null
          return image === null ? 'reset:ok' : 'set:ok'
        },
      })

    const sync1 = makeSync()
    const iconA = '/Applications/Kettu.app/Contents/Resources/app-icons/ink-sheets.png'
    sync1.sync({ enabled: true, imagePath: iconA })
    await sync1.flush()
    expect(sync1.status()).toBe('applied')
    expect(calls).toEqual([{ bundle: '/Applications/Kettu.app', image: iconA }])
    expect(stampContent).not.toBeNull()

    // Second startup with same version and Icon\r intact skips osascript.
    const sync2 = makeSync()
    sync2.sync({ enabled: true, imagePath: iconA, startupCheck: true })
    await sync2.flush()
    expect(sync2.status()).toBe('applied')
    expect(calls).toHaveLength(1)

    // Auto-update replaces Kettu.app (new version + Icon\r wiped): startup re-applies automatically.
    appVersion = '0.1.81'
    hasCustomIcon = false
    const sync3 = makeSync()
    sync3.sync({ enabled: true, imagePath: iconA, startupCheck: true })
    await sync3.flush()
    expect(sync3.status()).toBe('applied')
    expect(calls).toHaveLength(2)

    // Disabling the opt-in resets the bundle icon and clears the stamp.
    sync3.sync({ enabled: false, imagePath: null })
    await sync3.flush()
    expect(sync3.status()).toBe('reset')
    expect(calls.at(-1)).toEqual({ bundle: '/Applications/Kettu.app', image: null })
    expect(stampContent).toBeNull()
    expect(hasCustomIcon).toBe(false)
  })

  it('reports unwritable/failed states without writing a stamp and coalesces rapid updates', async () => {
    const warn = vi.fn()
    const unwritableSync = createMacBundleIconSync({
      isPackaged: true,
      execPath: '/Applications/Kettu.app/Contents/MacOS/Kettu',
      appVersion: '0.1.80',
      stampPath: '/tmp/stamp.json',
      warn,
      fileExists: () => true,
      canWrite: async () => false,
      statMtimeMs: async () => 1,
      readText: async () => null,
      writeTextAtomic: vi.fn(),
      runSetIcon: vi.fn(),
    })
    unwritableSync.sync({ enabled: true, imagePath: '/tmp/ink.png' })
    await unwritableSync.flush()
    expect(unwritableSync.status()).toBe('unwritable')
    expect(warn).toHaveBeenCalledTimes(1)

    // Coalescing: rapid calls while first is in-flight only run the first and last request.
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const seen: Array<string | null> = []
    const coalescingSync = createMacBundleIconSync({
      isPackaged: true,
      execPath: '/Applications/Kettu.app/Contents/MacOS/Kettu',
      appVersion: '0.1.80',
      stampPath: '/tmp/stamp.json',
      warn: vi.fn(),
      fileExists: (p) => !p.endsWith(MAC_CUSTOM_ICON_ENTRY),
      canWrite: async () => true,
      statMtimeMs: async () => 1,
      readText: async () => null,
      writeTextAtomic: async () => {},
      removeFile: async () => {},
      runSetIcon: async (_bundle, image) => {
        seen.push(image)
        if (seen.length === 1) await firstGate
        return image === null ? 'reset:ok' : 'set:ok'
      },
    })

    coalescingSync.sync({ enabled: true, imagePath: '/tmp/a.png' })
    coalescingSync.sync({ enabled: true, imagePath: '/tmp/b.png' })
    coalescingSync.sync({ enabled: true, imagePath: '/tmp/c.png' })
    releaseFirst()
    await coalescingSync.flush()
    expect(seen).toEqual(['/tmp/a.png', '/tmp/c.png'])
  })

  it('wires macSyncAppBundleIcon through AppIconController including deferred startup and theme icons', async () => {
    const bundleRequests: Array<{
      enabled: boolean
      imagePath: string | null
      startupCheck?: boolean
    }> = []
    const dockIcons: NativeImage[] = []
    const flushBundle = vi.fn(async () => {})
    const flushDock = vi.fn(async () => {})

    const controller = new AppIconController({
      platform: 'darwin',
      isPackaged: true,
      resolvePath: (icon) => `/Applications/Kettu.app/Contents/Resources/app-icons/${icon}.png`,
      loadImage: fakeImage,
      createEmptyImage: fakeImage,
      setDockIcon: (image) => dockIcons.push(image),
      getWindows: () => [],
      initialMacSyncAppBundleIcon: false,
      syncMacBundleIcon: (req) => bundleRequests.push(req),
      flushMacBundleIcon: flushBundle,
      flushMacDockPlugin: flushDock,
      macBundleIconStatus: () => 'applied',
      warn: vi.fn(),
    })

    // Default disabled: Dock updates, bundle sync is never invoked.
    controller.apply('ink', { deferShortcutSync: true, macSyncAppBundleIcon: false })
    controller.syncShortcuts()
    expect(dockIcons).toHaveLength(1)
    expect(bundleRequests).toEqual([])

    // Opting in immediately syncs the active custom icon to the bundle.
    controller.apply('ink', { macSyncAppBundleIcon: true })
    expect(bundleRequests).toEqual([
      {
        enabled: true,
        imagePath: '/Applications/Kettu.app/Contents/Resources/app-icons/ink.png',
      },
    ])

    // Theme icon overrides the bundle icon path too.
    controller.setThemeIcon('/Users/dev/themes/aurora/icon.png')
    expect(bundleRequests.at(-1)).toEqual({
      enabled: true,
      imagePath: '/Users/dev/themes/aurora/icon.png',
    })

    // Clearing theme icon falls back to selected built-in icon, and disabling resets to null.
    controller.setThemeIcon(null)
    expect(bundleRequests.at(-1)).toEqual({
      enabled: true,
      imagePath: '/Applications/Kettu.app/Contents/Resources/app-icons/ink.png',
    })
    controller.apply('ink', { macSyncAppBundleIcon: false })
    expect(bundleRequests.at(-1)).toEqual({
      enabled: false,
      imagePath: null,
    })

    await controller.flush()
    expect(flushDock).toHaveBeenCalledTimes(1)
    expect(flushBundle).toHaveBeenCalledTimes(1)
    expect(controller.bundleIconStatus()).toBe('applied')

    // Startup with opt-in already enabled defers bundle check until syncShortcuts().
    const startupRequests: Array<{
      enabled: boolean
      imagePath: string | null
      startupCheck?: boolean
    }> = []
    const startupController = new AppIconController({
      platform: 'darwin',
      isPackaged: true,
      resolvePath: (icon) => `/Applications/Kettu.app/Contents/Resources/app-icons/${icon}.png`,
      loadImage: fakeImage,
      createEmptyImage: fakeImage,
      setDockIcon: vi.fn(),
      getWindows: () => [],
      initialMacSyncAppBundleIcon: true,
      syncMacBundleIcon: (req) => startupRequests.push(req),
      warn: vi.fn(),
    })
    startupController.apply('origami-sage', {
      deferShortcutSync: true,
      macSyncAppBundleIcon: true,
    })
    expect(startupRequests).toEqual([])
    startupController.syncShortcuts()
    expect(startupRequests).toEqual([
      {
        enabled: true,
        imagePath: '/Applications/Kettu.app/Contents/Resources/app-icons/origami-sage.png',
        startupCheck: true,
      },
    ])
  })
})

describe('AppIconController Linux window and desktop launcher icon synchronization', () => {
  it('keeps window.setIcon working, defers startup desktop sync, and forwards built-in, theme, and reset updates', async () => {
    const setIcon = vi.fn()
    const fakeWindow = {
      isDestroyed: () => false,
      setIcon,
    }
    const linuxRequests: Array<{
      icon: string
      sourcePath: string | null
      isThemeIcon: boolean
      defaultSourcePath?: string | null
    }> = []
    const flushLinux = vi.fn(async () => {})
    const missingThemePath = '/home/u/.config/Kettu/themes/broken/icon.png'

    const controller = new AppIconController({
      platform: 'linux',
      isPackaged: true,
      resolvePath: (icon) => `/tmp/.mount_Kettu/resources/app-icons/${icon}.png`,
      loadImage: (filePath) =>
        ({ isEmpty: () => filePath === missingThemePath }) as unknown as NativeImage,
      createEmptyImage: fakeImage,
      setDockIcon: vi.fn(),
      getWindows: () => [fakeWindow],
      syncLinuxDesktopIcon: (req) => linuxRequests.push(req),
      flushLinuxDesktopIcon: flushLinux,
      warn: vi.fn(),
    })

    // Startup with deferShortcutSync updates window.setIcon immediately without disk I/O yet.
    controller.apply('ink-sheets', { deferShortcutSync: true })
    expect(setIcon).toHaveBeenCalledTimes(1)
    expect(linuxRequests).toEqual([])

    // Deferred startup sync triggers once after first paint.
    controller.syncShortcuts()
    expect(linuxRequests).toEqual([
      {
        icon: 'ink-sheets',
        sourcePath: '/tmp/.mount_Kettu/resources/app-icons/ink-sheets.png',
        isThemeIcon: false,
        defaultSourcePath: '/tmp/.mount_Kettu/resources/app-icons/kettu.png',
      },
    ])

    // Duplicate syncShortcuts() call is ignored once synced.
    controller.syncShortcuts()
    expect(linuxRequests).toHaveLength(1)

    // Applying a readable theme icon updates both window.setIcon and Linux desktop sync.
    controller.setThemeIcon('/home/u/.config/Kettu/themes/aurora/app-icon.png')
    expect(setIcon).toHaveBeenCalledTimes(2)
    expect(linuxRequests.at(-1)).toEqual({
      icon: 'ink-sheets',
      sourcePath: '/home/u/.config/Kettu/themes/aurora/app-icon.png',
      isThemeIcon: true,
      defaultSourcePath: '/tmp/.mount_Kettu/resources/app-icons/kettu.png',
    })

    // An unreadable theme icon falls back to the built-in selected icon.
    controller.setThemeIcon(missingThemePath)
    expect(linuxRequests.at(-1)).toEqual({
      icon: 'ink-sheets',
      sourcePath: '/tmp/.mount_Kettu/resources/app-icons/ink-sheets.png',
      isThemeIcon: false,
      defaultSourcePath: '/tmp/.mount_Kettu/resources/app-icons/kettu.png',
    })

    // Clearing theme icon and resetting to default triggers a default-icon sync.
    controller.setThemeIcon(null)
    controller.apply('kettu')
    expect(linuxRequests.at(-1)).toEqual({
      icon: 'kettu',
      sourcePath: '/tmp/.mount_Kettu/resources/app-icons/kettu.png',
      isThemeIcon: false,
      defaultSourcePath: '/tmp/.mount_Kettu/resources/app-icons/kettu.png',
    })

    await controller.flush()
    expect(flushLinux).toHaveBeenCalledTimes(1)
  })

  it('updates window.setIcon but skips Linux desktop launcher sync in unpackaged dev builds', () => {
    const setIcon = vi.fn()
    const syncLinuxDesktopIcon = vi.fn()
    const controller = new AppIconController({
      platform: 'linux',
      isPackaged: false,
      resolvePath: (icon) => `/repo/resources/app-icons/${icon}.png`,
      loadImage: fakeImage,
      createEmptyImage: fakeImage,
      setDockIcon: vi.fn(),
      getWindows: () => [{ isDestroyed: () => false, setIcon }],
      syncLinuxDesktopIcon,
      warn: vi.fn(),
    })

    controller.apply('ink-sheets')
    controller.syncShortcuts()
    expect(setIcon).toHaveBeenCalledTimes(1)
    expect(syncLinuxDesktopIcon).not.toHaveBeenCalled()
  })
})

describe('Windows theme app icon on the taskbar and shortcuts', () => {
  const EXEC = 'C:\\Program Files\\Kettu\\Kettu.exe'
  const builtIn = (icon: string): string =>
    `C:\\Program Files\\Kettu\\resources\\app-icons\\${icon}.ico`

  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-theme-ico-'))
    tempDirs.push(dir)
    const icoDir = join(dir, 'icons')
    const source = async (name: string): Promise<string> => {
      const path = join(dir, name)
      await writeFile(path, name)
      return path
    }
    const links = new Map<string, ShortcutDetails>([
      [join(dir, 'desktop', 'Kettu.lnk'), { target: EXEC, icon: EXEC, iconIndex: 0 }],
    ])
    const readOnly = new Set<string>()
    const appDetails: AppDetailsOptions[] = []
    const store = createWindowsThemeIconStore({
      dir: icoDir,
      render: (bytes) =>
        bytes.toString().startsWith('bad')
          ? null
          : [16, 256].map((size) => ({ size, png: Buffer.from(`${size}:${bytes.toString()}`) })),
      warn: vi.fn(),
    })
    const controller = new AppIconController({
      platform: 'win32',
      isPackaged: true,
      resolvePath: builtIn,
      fileExists: () => true,
      loadImage: fakeImage,
      createEmptyImage: fakeImage,
      setDockIcon: vi.fn(),
      getWindows: () => [
        {
          isDestroyed: () => false,
          setIcon: vi.fn(),
          setAppDetails: (options: AppDetailsOptions) => void appDetails.push(options),
        },
      ],
      appName: 'Kettu',
      execPath: EXEC,
      syncWindowsShortcuts: (icon, icoPath) =>
        syncWindowsShortcuts(icon, icoPath, {
          execPath: EXEC,
          appName: 'Kettu',
          baseAppId: APP_USER_MODEL_ID,
          dirs: {
            appData: join(dir, 'appdata'),
            desktop: join(dir, 'desktop'),
            programData: null,
            publicDir: null,
          },
          fileExists: (path) => links.has(path),
          listDir: (path) =>
            path.endsWith('TaskBar')
              ? [...links.keys()]
                  .filter((link) => link.startsWith(path))
                  .map((link) => link.slice(path.length + 1))
              : [],
          readShortcutLink: (path) => ({ ...links.get(path)! }),
          writeShortcutLink: (path, _operation, details) => {
            if (readOnly.has(path)) return false
            links.set(path, { ...links.get(path), ...details })
            return true
          },
          warn: vi.fn(),
        }),
      prepareWindowsThemeIcon: store.prepare,
      pruneWindowsThemeIcons: store.prune,
      flushWindowsThemeIcons: store.flush,
      warn: vi.fn(),
    })
    const settle = async (): Promise<void> => {
      // The first wait ends the prepare, the second the prune its result asks for.
      await controller.flush()
      await new Promise((resolve) => setImmediate(resolve))
      await controller.flush()
    }
    const desktop = join(dir, 'desktop', 'Kettu.lnk')
    const files = (): Promise<string[]> => readdir(icoDir).catch(() => [])
    return { dir, icoDir, source, links, readOnly, appDetails, controller, settle, desktop, files }
  }

  it('uses the theme icon, replaces it with the next one and returns to the built-in one', async () => {
    const t = await setup()
    t.controller.apply('kettu', { deferShortcutSync: true })
    t.controller.setThemeIcon(await t.source('aurora.png'))
    // Startup's deferred sync leaves the shortcuts to the icon that is being made.
    t.controller.syncShortcuts()
    expect(t.links.get(t.desktop)?.icon).toBe(EXEC)
    await t.settle()

    const [first] = await t.files()
    expect(first).toMatch(/^theme-[0-9a-f]{12}\.ico$/)
    const firstPath = join(t.icoDir, first!)
    expect(t.links.get(t.desktop)?.icon).toBe(firstPath)
    expect(t.appDetails.at(-1)?.appIconPath).toBe(firstPath)
    expect(t.appDetails.at(-1)?.appId).toBe(`${APP_USER_MODEL_ID}.${first!.slice(0, -4)}`)
    const ico = await readFile(firstPath)
    expect([ico.readUInt16LE(2), ico.readUInt16LE(4), ico[6], ico[22]]).toEqual([1, 2, 16, 0])
    expect(ico.subarray(ico.readUInt32LE(34)).toString()).toBe('256:aurora.png')

    t.appDetails.length = 0
    t.controller.applyToWindow({
      isDestroyed: () => false,
      setAppDetails: (options) => void t.appDetails.push(options),
    })
    expect(t.appDetails.at(-1)?.appIconPath).toBe(firstPath)

    t.controller.setThemeIcon(await t.source('dusk.png'))
    await t.settle()
    const after = await t.files()
    expect(after).toHaveLength(1)
    expect(after[0]).not.toBe(first)
    expect(t.links.get(t.desktop)?.icon).toBe(join(t.icoDir, after[0]!))

    t.controller.setThemeIcon(null)
    await t.settle()
    expect(t.links.get(t.desktop)?.icon).toBe(EXEC)
    expect(t.appDetails.at(-1)).toMatchObject({
      appId: APP_USER_MODEL_ID,
      appIconPath: builtIn('kettu'),
    })
    expect(await t.files()).toEqual([])
  })

  it('falls back to the chosen built-in icon when the theme icon cannot be used', async () => {
    const t = await setup()
    t.controller.apply('ink')
    t.controller.setThemeIcon(await t.source('aurora.png'))
    await t.settle()
    for (const path of [await t.source('bad.png'), join(t.dir, 'missing.png')]) {
      t.controller.setThemeIcon(path)
      await t.settle()
      expect(t.links.get(t.desktop)?.icon).toBe(builtIn('ink'))
      expect(t.appDetails.at(-1)?.appIconPath).toBe(builtIn('ink'))
      expect(await t.files()).toEqual([])
    }
    expect(icoSizes(31)).toEqual([])
    expect(icoSizes(100)).toEqual([16, 24, 32, 48, 64, 100])
    expect(icoSizes(1024)).toEqual([16, 24, 32, 48, 64, 128, 256])
  })

  it("leaves the user's own shortcuts alone and keeps an icon a shortcut still needs", async () => {
    const t = await setup()
    const pinned = (name: string): string =>
      join(
        t.dir,
        'appdata',
        'Microsoft',
        'Internet Explorer',
        'Quick Launch',
        'User Pinned',
        'TaskBar',
        name,
      )
    const withArgs = { target: EXEC, args: '--profile work', icon: EXEC, iconIndex: 0 }
    const ownIcon = { target: EXEC, icon: 'D:\\icons\\mine.ico', iconIndex: 0 }
    t.links.set(pinned('Work.lnk'), withArgs)
    t.links.set(pinned('Mine.lnk'), ownIcon)

    t.controller.apply('kettu')
    t.controller.setThemeIcon(await t.source('aurora.png'))
    await t.settle()
    const [first] = await t.files()
    expect(t.links.get(pinned('Work.lnk'))).toEqual(withArgs)
    expect(t.links.get(pinned('Mine.lnk'))).toEqual(ownIcon)

    t.readOnly.add(t.desktop)
    t.controller.setThemeIcon(null)
    await t.settle()
    expect(t.links.get(t.desktop)?.icon).toBe(join(t.icoDir, first!))
    expect(await t.files()).toEqual([first])
  })
})
