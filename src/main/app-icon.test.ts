import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppDetailsOptions, NativeImage } from 'electron'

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

const { AppIconController, APP_USER_MODEL_ID } = await import('./app-icon')
const { AppStateStore } = await import('./app-state')
const {
  appBundlePathFromExecPath,
  dockPinStatusFromPlistXml,
  parseApplePlistXml,
  readMacDockIconStatus,
} = await import('./mac-dock-status')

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
