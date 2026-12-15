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
