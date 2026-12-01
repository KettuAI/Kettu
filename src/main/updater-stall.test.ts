import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { AppStateStore } from './app-state'
import type { FeedDeps } from './update-provider'
import { GITHUB_SOURCE, SourceRun, type UpdateSource } from './update-sources'

class FakeCancellationToken extends EventEmitter {
  cancelled = false
  disposed = false
  private readonly parentCancelHandler: (() => void) | null = null

  constructor(private readonly parent?: FakeCancellationToken) {
    super()
    if (parent) {
      this.parentCancelHandler = () => this.cancel()
      if (parent.cancelled) {
        this.cancel()
      } else {
        parent.once('cancel', this.parentCancelHandler)
      }
    }
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.emit('cancel')
  }

  dispose(): void {
    this.disposed = true
    if (this.parent && this.parentCancelHandler) {
      this.parent.off('cancel', this.parentCancelHandler)
    }
    this.removeAllListeners()
  }
}

class FakeAutoUpdater extends EventEmitter {
  logger: unknown = null
  allowPrerelease = false
  allowDowngrade = false
  autoDownload = true
  autoInstallOnAppQuit = true
  disableDifferentialDownload = false
  disableWebInstaller = false
  downloadPromise: Promise<string[]> | null = null
  netSession = { setProxy: vi.fn(async () => {}) }
  setFeedURL = vi.fn()
  checkForUpdates = vi.fn(async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: '0.1.39', files: [] },
  }))
  downloadUpdate = vi.fn<(token?: FakeCancellationToken) => Promise<string[]>>(async () => [])
  quitAndInstall = vi.fn()
}

const mockState = vi.hoisted(() => ({
  appEmitter: null as EventEmitter | null,
  squirrel: null as EventEmitter | null,
  autoUpdater: null as FakeAutoUpdater | null,
  feedDeps: null as FeedDeps | null,
  broadcast: vi.fn(),
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const emitter = (mockState.appEmitter ??= new Emitter())
  const squirrel = (mockState.squirrel ??= new Emitter())
  const app = Object.assign(emitter, {
    name: 'Kettu',
    isPackaged: true,
    getVersion: () => '0.1.38',
    getPath: () => '/tmp/kettu-stall-test',
    quit: vi.fn(),
    relaunch: vi.fn(),
    commandLine: {
      hasSwitch: () => false,
      getSwitchValue: () => '',
    },
  })
  return {
    app,
    autoUpdater: squirrel,
    shell: {
      openPath: vi.fn(async () => ''),
    },
  }
})

vi.mock('./auto-updater', () => ({
  loadAutoUpdater: async () => ({
    autoUpdater: mockState.autoUpdater!,
    CancellationToken: FakeCancellationToken,
    Provider: class {},
  }),
}))

vi.mock('./update-provider', () => ({
  sourcesProvider: (_Base: unknown, _Token: unknown, deps: FeedDeps) => {
    mockState.feedDeps = deps
    return class {}
  },
}))

vi.mock('./update-http', () => ({
  guardUpdaterHttpExecutor: vi.fn(),
}))

vi.mock('./events', () => ({
  broadcast: (...args: unknown[]) => mockState.broadcast(...args),
}))

vi.stubEnv('MAIN_VITE_UPDATE_MODE', 'install')
vi.stubEnv('APPIMAGE', '/tmp/Kettu.AppImage')

const { Updater } = await import('./updater')

const KETTU_SOURCE: UpdateSource = { id: 'kettu', url: 'https://download.kettu.sh' }

function makeSettings(automatic: SettingsFile['updates']['automatic'] = 'notify'): SettingsFile {
  return {
    ...DEFAULT_SETTINGS,
    updates: {
      ...DEFAULT_SETTINGS.updates,
      automatic,
      source: 'auto',
    },
  }
}

function makeAppState(): AppStateStore {
  return {
    get: () => ({
      lastRunVersion: '0.1.38',
      dismissedUpdate: null,
      updateAfterMove: null,
      updateSources: null,
      notifiedUpdate: null,
      askedClients: [],
    }),
    update: vi.fn(),
  } as unknown as AppStateStore
}

function createUpdater(automatic: SettingsFile['updates']['automatic'] = 'notify') {
  return new Updater({
    appState: makeAppState(),
    settings: () => makeSettings(automatic),
    requestRestart: () => true,
    waitableSessions: async () => 0,
    requestMove: vi.fn(),
    platform: 'linux',
  })
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

describe('Updater download stall watchdog and recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockState.appEmitter?.removeAllListeners()
    mockState.squirrel?.removeAllListeners()
    mockState.autoUpdater = new FakeAutoUpdater()
    mockState.feedDeps = null
    mockState.broadcast.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('completes a smooth download whose total duration exceeds the stall threshold without false abort', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    mockState.feedDeps!.checked(new SourceRun([KETTU_SOURCE, GITHUB_SOURCE], 0, 15_000))
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    const tokens: FakeCancellationToken[] = []
    let finishDownload!: () => void
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((resolve, reject) => {
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
          finishDownload = () => resolve(['/tmp/Kettu-0.1.39.AppImage'])
        }),
    )

    const downloadPromise = updater.download()
    await flushMicrotasks()
    expect(tokens).toHaveLength(1)

    // Steady byte progress every 10s for 40s (total > 15s stall threshold).
    for (let step = 1; step <= 4; step++) {
      await vi.advanceTimersByTimeAsync(10_000)
      mockState.autoUpdater!.emit('download-progress', {
        total: 100_000_000,
        transferred: step * 20_000_000,
        delta: 20_000_000,
        percent: step * 20,
        bytesPerSecond: 2_000_000,
      })
    }

    expect(tokens[0]!.cancelled).toBe(false)
    expect(updater.getStatus().state).toMatchObject({ kind: 'downloading', percent: 80 })

    // Even when integer percent stays flat on a slow connection, advancing bytes keeps it alive.
    await vi.advanceTimersByTimeAsync(10_000)
    mockState.autoUpdater!.emit('download-progress', {
      total: 100_000_000,
      transferred: 80_050_000,
      delta: 50_000,
      percent: 80.05,
      bytesPerSecond: 5_000,
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tokens[0]!.cancelled).toBe(false)

    mockState.autoUpdater!.emit('download-progress', {
      total: 100_000_000,
      transferred: 100_000_000,
      delta: 19_950_000,
      percent: 100,
      bytesPerSecond: 2_000_000,
    })
    mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.39', releaseNotes: null })
    finishDownload()
    await downloadPromise

    expect(tokens[0]!.cancelled).toBe(false)
    expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: '0.1.39' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a stalled download across sources, transitions to a recoverable error state, and clears timers', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    mockState.feedDeps!.checked(new SourceRun([KETTU_SOURCE, GITHUB_SOURCE], 0, 15_000))
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    const attemptedSources: string[] = []
    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementation(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          attemptedSources.push(mockState.feedDeps!.downloadSource()?.id ?? 'none')
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    const downloadPromise = updater.download().catch((error: unknown) => error)
    await flushMicrotasks()
    expect(attemptedSources).toEqual(['kettu'])

    // Initial progress arrives, then the network switches and bytes stop advancing.
    mockState.autoUpdater!.emit('download-progress', {
      total: 10_000_000,
      transferred: 3_000_000,
      delta: 3_000_000,
      percent: 30,
      bytesPerSecond: 1_000_000,
    })
    await vi.advanceTimersByTimeAsync(15_000)

    expect(tokens[0]!.cancelled).toBe(true)
    expect(attemptedSources).toEqual(['kettu', 'github'])

    // Second source stalls as well -> exhausts sources and enters recoverable error state.
    await vi.advanceTimersByTimeAsync(15_000)
    const caught = await downloadPromise

    expect(tokens[1]!.cancelled).toBe(true)
    expect(caught).toBeInstanceOf(Error)
    const status = updater.getStatus()
    expect(status.state).toMatchObject({ kind: 'error', manual: true })
    expect(status.phase).toBe('failed')
    expect(status.outcome).toMatchObject({ kind: 'failed', code: 'download_failed' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('enforces stall watchdog even when no SourceRun was recorded for the check', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    // Intentionally do not invoke feedDeps.checked(...) so updater falls back to default stall watchdog.
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    const downloadPromise = updater.download().catch((error: unknown) => error)
    await flushMicrotasks()
    expect(tokens).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(15_000)
    const caught = await downloadPromise

    expect(tokens[0]!.cancelled).toBe(true)
    expect(caught).toBeInstanceOf(Error)
    expect(updater.getStatus().state).toMatchObject({ kind: 'error', manual: true })
    expect(updater.getStatus().outcome).toMatchObject({
      kind: 'failed',
      code: 'download_failed',
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not reset the stall watchdog on duplicate zero-advance progress events', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    const downloadPromise = updater.download().catch((error: unknown) => error)
    await flushMicrotasks()

    // One real byte advance to 25%.
    await vi.advanceTimersByTimeAsync(3_000)
    mockState.autoUpdater!.emit('download-progress', {
      total: 10_000_000,
      transferred: 2_500_000,
      delta: 2_500_000,
      percent: 25,
      bytesPerSecond: 800_000,
    })

    // Repeated zero-advance ticks every 5s must NOT keep the watchdog alive past 15s.
    await vi.advanceTimersByTimeAsync(5_000)
    mockState.autoUpdater!.emit('download-progress', {
      total: 10_000_000,
      transferred: 2_500_000,
      delta: 0,
      percent: 25,
      bytesPerSecond: 0,
    })
    await vi.advanceTimersByTimeAsync(5_000)
    mockState.autoUpdater!.emit('download-progress', {
      total: 10_000_000,
      transferred: 2_500_000,
      delta: 0,
      percent: 25,
      bytesPerSecond: 0,
    })
    expect(tokens[0]!.cancelled).toBe(false)

    // Crossing 15s since the last actual byte advance must cancel the stalled attempt.
    await vi.advanceTimersByTimeAsync(5_000)
    const caught = await downloadPromise

    expect(tokens[0]!.cancelled).toBe(true)
    expect(caught).toBeInstanceOf(Error)
    expect(updater.getStatus().state).toMatchObject({ kind: 'error', manual: true })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('recovers cleanly when retrying directly after a stall or via check()', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    // First download stalls.
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    const firstAttempt = updater.download().catch((error: unknown) => error)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await firstAttempt).toBeInstanceOf(Error)
    expect(updater.getStatus().state).toMatchObject({ kind: 'error', manual: true })

    // Retry directly via download() succeeds cleanly.
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(async () => {
      mockState.autoUpdater!.emit('download-progress', {
        total: 10_000_000,
        transferred: 10_000_000,
        delta: 10_000_000,
        percent: 100,
        bytesPerSecond: 5_000_000,
      })
      mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.39', releaseNotes: null })
      return ['/tmp/Kettu-0.1.39.AppImage']
    })

    await updater.download()
    expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: '0.1.39' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('breaks out of a hung downloadUpdate that ignores cancellation and clears stale downloadPromise', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) => {
        if (token) tokens.push(token)
        // Simulate an inner downloadUpdate that never settles even after token.cancel().
        const hung = new Promise<string[]>(() => {})
        mockState.autoUpdater!.downloadPromise = hung
        return hung
      },
    )

    const firstAttempt = updater.download().catch((error: unknown) => error)
    await flushMicrotasks()

    // Stall timer fires cancel, then grace timer forces recovery.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(tokens[0]!.cancelled).toBe(true)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(await firstAttempt).toBeInstanceOf(Error)
    expect(mockState.autoUpdater!.downloadPromise).toBeNull()
    expect(updater.getStatus().state).toMatchObject({ kind: 'error', manual: true })
    expect(vi.getTimerCount()).toBe(0)

    // Subsequent retry via check() + download() succeeds cleanly.
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(async () => {
      mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.39', releaseNotes: null })
      return ['/tmp/Kettu-0.1.39.AppImage']
    })
    await updater.download()
    expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: '0.1.39' })
  })

  it('recovers from an automatic download stall into available so future checks or manual updates work', async () => {
    const updater = createUpdater('download')
    mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
      mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
      mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.1.39', files: [] },
      }
    })

    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    // Trigger background automatic check via start() -> 30s timer.
    updater.start()
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()

    expect(updater.getStatus().state).toMatchObject({
      kind: 'downloading',
      version: '0.1.39',
      manual: false,
    })
    expect(tokens).toHaveLength(1)

    // Network drops -> stall timer cancels automatic download -> state falls back to available.
    await vi.advanceTimersByTimeAsync(15_000)
    await flushMicrotasks()

    expect(tokens[0]!.cancelled).toBe(true)
    expect(updater.getStatus().state).toEqual({
      kind: 'available',
      version: '0.1.39',
      mode: 'install',
    })

    // User can now retry via download() and complete.
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(async () => {
      mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.39', releaseNotes: null })
      return ['/tmp/Kettu-0.1.39.AppImage']
    })
    await updater.download()
    expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: '0.1.39' })
  })

  it('still enforces a finalization timeout if 100% progress arrives without update-downloaded', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    const downloadPromise = updater.download().catch((error: unknown) => error)
    await flushMicrotasks()

    // Differential phase hits 100%, then stalls before update-downloaded (e.g., fallback hangs).
    mockState.autoUpdater!.emit('download-progress', {
      total: 5_000_000,
      transferred: 5_000_000,
      delta: 5_000_000,
      percent: 100,
      bytesPerSecond: 5_000_000,
    })

    // Must not clear the watchdog permanently: advancing past finalization grace cancels it.
    await vi.advanceTimersByTimeAsync(60_000)
    const caught = await downloadPromise

    expect(tokens[0]!.cancelled).toBe(true)
    expect(caught).toBeInstanceOf(Error)
    expect(updater.getStatus().state).toMatchObject({ kind: 'error', manual: true })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('tracks differential-to-full fallback progress changes and stalls normally if the fallback hangs', async () => {
    const updater = createUpdater('notify')
    await updater.check()
    mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
    mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })

    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    const downloadPromise = updater.download().catch((error: unknown) => error)
    await flushMicrotasks()

    // Differential download completes 100% of its 5 MB patch, then falls back to a 50 MB full stream.
    mockState.autoUpdater!.emit('download-progress', {
      total: 5_000_000,
      transferred: 5_000_000,
      delta: 5_000_000,
      percent: 100,
      bytesPerSecond: 5_000_000,
    })

    // Full download starts with a different total and makes steady progress -> stays alive.
    await vi.advanceTimersByTimeAsync(10_000)
    mockState.autoUpdater!.emit('download-progress', {
      total: 50_000_000,
      transferred: 1_000_000,
      delta: 1_000_000,
      percent: 2,
      bytesPerSecond: 100_000,
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tokens[0]!.cancelled).toBe(false)

    // Full download stalls mid-way -> normal 15s stall timeout triggers (5s more = 15s total).
    await vi.advanceTimersByTimeAsync(5_000)
    const caught = await downloadPromise

    expect(tokens[0]!.cancelled).toBe(true)
    expect(caught).toBeInstanceOf(Error)
    expect(updater.getStatus().state).toMatchObject({ kind: 'error', manual: true })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('allows cancelling an in-flight automatic download and ignores late errors from an aborted attempt', async () => {
    const updater = createUpdater('download')
    mockState.autoUpdater!.checkForUpdates.mockImplementationOnce(async () => {
      mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
      mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.1.39', files: [] },
      }
    })

    const tokens: FakeCancellationToken[] = []
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          if (token) tokens.push(token)
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    await updater.check()
    await flushMicrotasks()
    expect(updater.getStatus().state).toMatchObject({ kind: 'downloading', version: '0.1.39' })

    updater.cancel('local')
    await flushMicrotasks()
    expect(tokens[0]!.cancelled).toBe(true)
    expect(updater.getStatus().state).toEqual({
      kind: 'available',
      version: '0.1.39',
      mode: 'install',
    })
    expect(vi.getTimerCount()).toBe(0)

    // A late error emitted by the cancelled download outside any active check/download must not corrupt state.
    mockState.autoUpdater!.emit('error', new Error('late ERR_CONNECTION_RESET'))
    expect(updater.getStatus().state).toEqual({
      kind: 'available',
      version: '0.1.39',
      mode: 'install',
    })
  })

  it('recovers via check() Try again after a manual-check automatic download stalls', async () => {
    const updater = createUpdater('download')
    mockState.autoUpdater!.checkForUpdates.mockImplementation(async () => {
      mockState.feedDeps!.checked(new SourceRun([GITHUB_SOURCE], 0, 15_000))
      mockState.autoUpdater!.emit('update-available', { version: '0.1.39', files: [] })
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.1.39', files: [] },
      }
    })

    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(
      (token?: FakeCancellationToken) =>
        new Promise<string[]>((_, reject) => {
          token?.once('cancel', () => reject(new Error('cancelled')))
        }),
    )

    // Manual check kicks off automatic download, then network stalls -> enters error state.
    await updater.check()
    await flushMicrotasks()
    expect(updater.getStatus().state).toMatchObject({ kind: 'downloading', version: '0.1.39' })

    await vi.advanceTimersByTimeAsync(15_000)
    await flushMicrotasks()
    expect(updater.getStatus().state).toMatchObject({ kind: 'error', manual: true })

    // User clicks Try again -> check() re-checks and downloads cleanly to ready.
    mockState.autoUpdater!.downloadUpdate.mockImplementationOnce(async () => {
      mockState.autoUpdater!.emit('download-progress', {
        total: 10_000_000,
        transferred: 10_000_000,
        delta: 10_000_000,
        percent: 100,
        bytesPerSecond: 10_000_000,
      })
      mockState.autoUpdater!.emit('update-downloaded', { version: '0.1.39', releaseNotes: null })
      return ['/tmp/Kettu-0.1.39.AppImage']
    })

    await updater.check()
    await flushMicrotasks()
    expect(updater.getStatus().state).toMatchObject({ kind: 'ready', version: '0.1.39' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
