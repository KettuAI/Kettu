import { EventEmitter } from 'node:events'
import { access, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CancellationToken } from 'electron-updater'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { AppState, AppStateStore } from './app-state'
import { partFilePaths } from './update-range-resume'

type Channel = 'stable' | 'beta'

const STABLE = '0.1.82'
const BETA = '0.1.83-beta.1'
/** Longer than any wait for a check or a download that never ends. */
const LONG = 10 * 60 * 1000

const packageName = (version: string): string => `Kettu-${version}-x64-setup.exe`

interface Feed {
  channel: Channel
  answer(version: string | null): void
  fail(error: Error): void
}

/**
 * Behaves as electron-updater does where channels matter: checks share the one in progress, the
 * feed is asked for its channel as the check starts, and a download takes the last release found.
 */
class FakeAutoUpdater extends EventEmitter {
  logger: unknown = null
  allowPrerelease = false
  allowDowngrade = false
  autoDownload = true
  autoInstallOnAppQuit = true
  disableDifferentialDownload = false
  disableWebInstaller = false
  netSession = { setProxy: vi.fn(async () => {}) }
  setFeedURL = vi.fn()
  quitAndInstall = vi.fn()
  closeServerIfExists = vi.fn()
  downloadedUpdateHelper: { file: string | null } | null = null
  checkForUpdatesPromise: Promise<unknown> | null = null
  updateInfoAndProvider: { info: { version: string } } | null = null
  /** The checks that reached the feed, in order. */
  feeds: Feed[] = []
  downloads: string[] = []
  pendingDir = ''
  /** Leaves a started download running until it is cancelled. */
  holdDownloads = false
  /** Downloads currently parked on `holdDownloads` after creating their pending file. */
  heldDownloads = 0
  ignoreCancel = false
  /** When true, mimics MacUpdater: nativeUpdater errors are re-emitted on autoUpdater. */
  forwardSquirrelErrors = false

  checkForUpdates(): Promise<unknown> {
    if (this.checkForUpdatesPromise) return this.checkForUpdatesPromise
    const clear = (): void => {
      this.checkForUpdatesPromise = null
    }
    this.checkForUpdatesPromise = this.doCheck().then(
      (result) => {
        clear()
        return result
      },
      (error: Error) => {
        clear()
        this.emit('error', error)
        throw error
      },
    )
    return this.checkForUpdatesPromise
  }

  private async doCheck(): Promise<unknown> {
    this.emit('checking-for-update')
    const version = await new Promise<string | null>((resolve, reject) => {
      this.feeds.push({ channel: mockState.feedChannel!(), answer: resolve, fail: reject })
    })
    if (version === null) {
      const info = { version: '0.1.81', files: [], releaseNotes: null }
      this.emit('update-not-available', info)
      return { isUpdateAvailable: false, updateInfo: info }
    }
    const info = {
      version,
      files: [{ url: packageName(version), sha512: `sha-${version}`, size: 1000 }],
      releaseNotes: null,
    }
    this.updateInfoAndProvider = { info }
    this.emit('update-available', info)
    return { isUpdateAvailable: true, updateInfo: info }
  }

  async downloadUpdate(token?: CancellationToken): Promise<string[]> {
    const { version } = this.updateInfoAndProvider!.info
    this.downloads.push(version)
    const file = join(this.pendingDir, packageName(version))
    await mkdir(this.pendingDir, { recursive: true })
    await writeFile(file, version)
    if (this.holdDownloads) {
      this.heldDownloads++
      await new Promise((_resolve, reject) => {
        if (!this.ignoreCancel) token?.once('cancel', () => reject(new Error('cancelled')))
      })
    }
    await writeFile(
      join(this.pendingDir, 'update-info.json'),
      JSON.stringify({ fileName: packageName(version) }),
    )
    this.downloadedUpdateHelper = { file }
    this.emit('update-downloaded', { version, releaseNotes: null, downloadedFile: file })
    return [file]
  }
}

const mockState = vi.hoisted(() => ({
  autoUpdater: null as FakeAutoUpdater | null,
  squirrel: null as EventEmitter | null,
  feedChannel: null as (() => 'stable' | 'beta') | null,
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const squirrel = (mockState.squirrel ??= new Emitter())
  return {
    app: Object.assign(new Emitter(), {
      name: 'Kettu',
      isPackaged: true,
      getVersion: () => '0.1.81',
      getPath: () => '/tmp/kettu-updater-channel-test',
      commandLine: { hasSwitch: () => false, getSwitchValue: () => '' },
    }),
    autoUpdater: squirrel,
    BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
    dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
    shell: { openPath: vi.fn(async () => '') },
  }
})

vi.mock('./auto-updater', () => ({
  loadAutoUpdater: async () => ({
    autoUpdater: mockState.autoUpdater!,
    CancellationToken,
    CancellationError: class CancellationError extends Error {},
    Provider: class {},
  }),
}))

vi.mock('./update-provider', () => ({
  sourcesProvider: (_provider: unknown, _token: unknown, deps: { channel: () => Channel }) => {
    mockState.feedChannel = deps.channel
    return class {}
  },
}))

vi.mock('./events', () => ({ broadcast: vi.fn() }))

vi.stubEnv('MAIN_VITE_UPDATE_MODE', 'install')

const { Updater } = await import('./updater')
const realTimeout = globalThis.setTimeout

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

describe('switching the update channel (#10805)', () => {
  let cacheDir: string
  let userDataDir: string
  let pendingDir: string
  let auto: FakeAutoUpdater

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    mockState.squirrel?.removeAllListeners()
    cacheDir = await mkdtemp(join(tmpdir(), 'kettu-channel-cache-'))
    userDataDir = await mkdtemp(join(tmpdir(), 'kettu-channel-data-'))
    pendingDir = join(cacheDir, 'pending')
    auto = mockState.autoUpdater = new FakeAutoUpdater()
    auto.pendingDir = pendingDir
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(cacheDir, { recursive: true, force: true })
    await rm(userDataDir, { recursive: true, force: true })
  })

  function start(
    channel: Channel,
    automatic: SettingsFile['updates']['automatic'] = 'download',
    platform: 'win32' | 'darwin' | 'linux' = 'win32',
  ) {
    let settings: SettingsFile = {
      ...DEFAULT_SETTINGS,
      onboarding: { done: true, step: 'welcome' },
      updates: { ...DEFAULT_SETTINGS.updates, channel, automatic },
    }
    const state = {
      lastRunVersion: '0.1.81',
      dismissedUpdate: null,
      skippedUpdate: null,
      updateAfterMove: null,
      updateSources: null,
      notifiedUpdate: null,
      stableCheck: null as AppState['stableCheck'],
    }
    const updater = new Updater({
      appState: {
        get: () => state,
        update: (changes: Partial<AppState>) => Object.assign(state, changes),
      } as unknown as AppStateStore,
      settings: () => settings,
      platform,
      checkBundleWritable: async () => {},
      deviceOf: async () => 1,
      userDataDir,
      cacheDir,
      requestRestart: () => true,
      waitableSessions: async () => 0,
      requestMove: () => false,
    })
    const switchTo = (next: Channel): void => {
      settings = { ...settings, updates: { ...settings.updates, channel: next } }
      updater.settingsChanged(settings, new Set(['updates']))
    }
    return { updater, state, switchTo }
  }

  /** Lets the promises and file calls under way finish; the fake clock stands still. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => realTimeout(resolve, 4))
  }

  /**
   * Waits until an expected state transition completes. Under fake timers each poll also advances
   * the fake clock by 10 ms (3 s at most), far below the updater's own timeouts.
   */
  async function waitUntil<T>(assertion: () => T | Promise<T>): Promise<T> {
    return await vi.waitFor(assertion, { timeout: 3_000, interval: 10 })
  }

  /** Waits until the nth check has reached the feed before answering or failing it. */
  async function feedAt(index: number): Promise<Feed> {
    return await waitUntil(() => {
      const feed = auto.feeds[index]
      expect(feed).toBeDefined()
      return feed!
    })
  }

  async function check(updater: InstanceType<typeof Updater>): Promise<void> {
    void updater.check()
    await settle()
  }

  it('drops the result of a check the switch interrupted and checks the new channel', async () => {
    const { updater, state, switchTo } = start('beta')
    await check(updater)
    const first = await feedAt(0)
    switchTo('stable')
    await settle()
    // The user's own check does not take over the old one either.
    await check(updater)
    expect(auto.feeds.map((feed) => feed.channel)).toEqual(['beta'])

    first.answer(BETA)
    const second = await feedAt(1)
    await settle()
    expect(auto.downloads).toEqual([])
    expect(state.stableCheck).toBeNull()
    expect(auto.feeds.map((feed) => feed.channel)).toEqual(['beta', 'stable'])

    second.answer(STABLE)
    await waitUntil(() => {
      expect(auto.downloads).toEqual([STABLE])
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: STABLE })
      expect(state.stableCheck).toMatchObject({ latest: STABLE })
    })
  })

  it('checks only the last channel after switching there and back', async () => {
    const { updater, switchTo } = start('beta')
    await check(updater)
    const first = await feedAt(0)
    switchTo('stable')
    await settle()
    switchTo('beta')
    await settle()
    switchTo('stable')
    await settle()
    first.answer(BETA)
    const second = await feedAt(1)
    expect(auto.feeds.map((feed) => feed.channel)).toEqual(['beta', 'stable'])
    second.answer(STABLE)
    await waitUntil(() => {
      expect(auto.downloads).toEqual([STABLE])
      expect(updater.getStatus()).toMatchObject({
        channel: 'stable',
        state: { kind: 'ready', version: STABLE },
      })
    })
  })

  it('goes on when the interrupted check fails, without showing its error', async () => {
    const { updater, switchTo } = start('beta')
    await check(updater)
    const first = await feedAt(0)
    switchTo('stable')
    first.fail(new Error('beta feed is down'))
    const second = await feedAt(1)
    await settle()
    expect(updater.getStatus().state.kind).toBe('checking')
    expect(auto.feeds.map((feed) => feed.channel)).toEqual(['beta', 'stable'])
    second.answer(STABLE)
    await waitUntil(() => {
      expect(auto.downloads).toEqual([STABLE])
    })
  })

  it('stops waiting for a check that never ends, and still ignores it when it does', async () => {
    const { updater, switchTo } = start('beta', 'notify')
    await check(updater)
    const first = await feedAt(0)
    switchTo('stable')
    await settle()
    expect(auto.feeds).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(LONG)
    const second = await feedAt(1)
    expect(auto.feeds.map((feed) => feed.channel)).toEqual(['beta', 'stable'])

    second.answer(STABLE)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'available', version: STABLE })
    })
    // The Beta feed answers after all: neither its event nor what the updater kept of it counts.
    first.answer(BETA)
    await settle()
    expect(updater.getStatus().state).toMatchObject({ kind: 'available', version: STABLE })
    void updater.download()
    await waitUntil(() => {
      expect(auto.downloads).toEqual([STABLE])
    })
  })

  it.each([
    ['beta', 'stable', BETA, STABLE],
    ['stable', 'beta', STABLE, BETA],
  ] as const)(
    'cancels a %s download on a switch to %s and deletes only that package',
    async (from, to, old, next) => {
      const { updater, switchTo } = start(from)
      auto.holdDownloads = true
      await check(updater)
      ;(await feedAt(0)).answer(old)
      await waitUntil(() => {
        expect(updater.getStatus().state).toMatchObject({ kind: 'downloading', version: old })
        expect(auto.heldDownloads).toBe(1)
      })
      const other = join(pendingDir, 'someone-elses-file.exe')
      await writeFile(other, 'keep')
      const resumeDir = join(cacheDir, 'resume')
      const part = partFilePaths(resumeDir, {
        version: old,
        fileName: packageName(old),
        expectedHash: `sha-${old}`,
      }).partPath
      await mkdir(resumeDir)
      await writeFile(part, 'half')
      await writeFile(join(resumeDir, 'other.part'), 'keep')

      auto.holdDownloads = false
      switchTo(to)
      const second = await feedAt(1)
      expect(await readdir(pendingDir)).toEqual(['someone-elses-file.exe'])
      expect(await readdir(resumeDir)).toEqual(['other.part'])
      expect(auto.feeds.map((feed) => feed.channel)).toEqual([from, to])
      second.answer(next)
      await waitUntil(() => {
        expect(auto.downloads).toEqual([old, next])
        expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: next })
      })
      expect(await exists(other)).toBe(true)
    },
  )

  it('stops waiting for a download that ignores its cancellation', async () => {
    const { updater, switchTo } = start('beta')
    auto.holdDownloads = true
    auto.ignoreCancel = true
    await check(updater)
    ;(await feedAt(0)).answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'downloading', version: BETA })
      expect(auto.heldDownloads).toBe(1)
    })
    switchTo('stable')
    await settle()
    await vi.advanceTimersByTimeAsync(LONG)
    await feedAt(1)
    expect(auto.feeds.map((feed) => feed.channel)).toEqual(['beta', 'stable'])
    await waitUntil(async () => {
      expect(await exists(pendingDir)).toBe(false)
    })
  })

  it('discards a Beta that waits for its restart, but nothing outside its folder', async () => {
    const { updater, switchTo } = start('beta')
    await check(updater)
    ;(await feedAt(0)).answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: BETA })
    })
    expect(auto.autoInstallOnAppQuit).toBe(true)
    // The updater names a file elsewhere: it is not one Kettu downloaded.
    const outside = join(userDataDir, packageName(BETA))
    await writeFile(outside, 'keep')
    auto.downloadedUpdateHelper = { file: outside }

    switchTo('stable')
    expect(auto.autoInstallOnAppQuit).toBe(false)
    const second = await feedAt(1)
    expect(await exists(pendingDir)).toBe(false)
    expect(await exists(outside)).toBe(true)
    expect(auto.downloadedUpdateHelper).toBeNull()
    second.answer(STABLE)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: STABLE })
    })
  })

  it.skipIf(process.platform === 'win32')('deletes nothing through a linked folder', async () => {
    const { updater, switchTo } = start('beta')
    await check(updater)
    ;(await feedAt(0)).answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: BETA })
    })
    const elsewhere = join(userDataDir, 'elsewhere')
    await mkdir(elsewhere)
    await writeFile(join(elsewhere, packageName(BETA)), 'keep')
    await rm(pendingDir, { recursive: true })
    await symlink(elsewhere, pendingDir)
    switchTo('stable')
    await feedAt(1)
    expect(await readdir(elsewhere)).toEqual([packageName(BETA)])
  })

  it('keeps a stable update that waits for its restart until Beta has a newer one', async () => {
    const { updater, switchTo } = start('stable')
    await check(updater)
    ;(await feedAt(0)).answer(STABLE)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: STABLE })
    })
    switchTo('beta')
    const second = await feedAt(1)
    expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: STABLE })
    expect(await exists(join(pendingDir, packageName(STABLE)))).toBe(true)
    expect(auto.feeds.map((feed) => feed.channel)).toEqual(['stable', 'beta'])
    second.answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: BETA })
    })
  })

  it('on macOS, keeps reporting a prepared beta that Squirrel.Mac will still install on quit (#11128)', async () => {
    const { updater, switchTo } = start('beta', 'download', 'darwin')
    await check(updater)
    ;(await feedAt(0)).answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: BETA })
    })
    // Squirrel.Mac finished preparing the beta: switching back to Stable cannot revoke it.
    mockState.squirrel!.emit('update-downloaded')

    switchTo('stable')
    await waitUntil(() => {
      expect(updater.getStatus()).toMatchObject({
        channel: 'stable',
        discardedInstallsOnQuit: BETA,
      })
    })

    // Stable has no newer version: status stays idle, yet still tells the user BETA installs on quit.
    ;(await feedAt(1)).answer(null)
    await waitUntil(() => {
      expect(updater.getStatus()).toMatchObject({
        channel: 'stable',
        state: { kind: 'idle' },
        discardedInstallsOnQuit: BETA,
      })
    })
  })

  it('on macOS, clears the quit-install warning if Squirrel.Mac fails before preparing the discarded beta (#11128)', async () => {
    const { updater, switchTo } = start('beta', 'download', 'darwin')
    // Mimic MacUpdater forwarding nativeUpdater errors to autoUpdater.
    mockState.squirrel!.on('error', (err: Error) => auto.emit('error', err))
    await check(updater)
    ;(await feedAt(0)).answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: BETA })
    })

    // Switch back to Stable while Squirrel.Mac is still preparing.
    switchTo('stable')
    await waitUntil(() => {
      expect(updater.getStatus().discardedInstallsOnQuit).toBe(BETA)
    })

    // Closing the proxy server makes Squirrel.Mac fail before staging: warning clears and Stable check succeeds.
    mockState.squirrel!.emit('error', new Error('Could not read from closed proxy server'))
    await waitUntil(() => {
      expect(updater.getStatus().discardedInstallsOnQuit).toBeUndefined()
    })
    await settle()
    expect(updater.getStatus().state.kind).not.toBe('error')

    ;(await feedAt(1)).answer(null)
    await waitUntil(() => {
      expect(updater.getStatus()).toMatchObject({
        channel: 'stable',
        state: { kind: 'idle' },
      })
    })
    expect(updater.getStatus().discardedInstallsOnQuit).toBeUndefined()
  })

  it('on macOS, does not report quit-install when a beta is cancelled before finishing download (#11128)', async () => {
    const { updater, switchTo } = start('beta', 'download', 'darwin')
    auto.holdDownloads = true
    await check(updater)
    ;(await feedAt(0)).answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'downloading', version: BETA })
      expect(auto.heldDownloads).toBe(1)
    })

    switchTo('stable')
    const second = await feedAt(1)
    expect(updater.getStatus().discardedInstallsOnQuit).toBeUndefined()
    second.answer(null)
    await waitUntil(() => {
      expect(updater.getStatus()).toMatchObject({
        channel: 'stable',
        state: { kind: 'idle' },
      })
    })
    expect(updater.getStatus().discardedInstallsOnQuit).toBeUndefined()
  })

  it('on macOS, clears discardedInstallsOnQuit when a replacement Stable update is handed to Squirrel.Mac (#11128)', async () => {
    const { updater, switchTo } = start('beta', 'download', 'darwin')
    await check(updater)
    ;(await feedAt(0)).answer(BETA)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: BETA })
    })
    mockState.squirrel!.emit('update-downloaded')

    switchTo('stable')
    await waitUntil(() => {
      expect(updater.getStatus().discardedInstallsOnQuit).toBe(BETA)
    })

    ;(await feedAt(1)).answer(STABLE)
    await waitUntil(() => {
      expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: STABLE })
      expect(updater.getStatus().discardedInstallsOnQuit).toBeUndefined()
    })

    // If Squirrel.Mac fails to prepare the replacement Stable package, it still holds BETA.
    mockState.squirrel!.emit('error', new Error('Signature verification failed'))
    await waitUntil(() => {
      expect(updater.getStatus().discardedInstallsOnQuit).toBe(BETA)
    })
  })
})
