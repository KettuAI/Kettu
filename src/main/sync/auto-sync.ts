// When cloud sync runs by itself: once at the start, after sleep and when the network is back, every
// half hour, and once local changes have settled. It only decides when; ConfigSyncService syncs.

import type { FSWatcher } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { WatchedFolderGoneError, watchUntilGone, whenBack } from '../../agent-host/watch-until-gone'

/** Between two looks at the cloud while nothing else asks for one. */
export const PULL_INTERVAL_MS = 30 * 60_000
/** How long local changes must have been quiet before they are uploaded. */
export const SETTLE_MS = 30_000
/** Waits after a failure, the last one repeated. */
export const RETRY_DELAYS_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000]
/** The longest a quit waits for changes to upload. */
export const EXIT_FLUSH_MS = 3_000
/** Lets waking up, the network and the sign-in, which come together, ask for one sync. */
const GATHER_MS = 3_000
const NETWORK_POLL_MS = 15_000

/**
 * How a sync ended: `retry` for a failure that may pass, `blocked` for one only the user can
 * settle, `skipped` when none ran.
 */
export type AutoSyncOutcome = 'ok' | 'retry' | 'blocked' | 'skipped'

/** What the process that runs the sync knows about its computer. */
export interface AutoSyncEnvironment {
  /** The agent host answers, without which most of the workspace cannot be read. */
  hostReady(): boolean
  online(): boolean
  /** Has the agent host tell now of changes it holds back for a moment, through `localChanged`. */
  handOver(): Promise<void>
}

export interface AutoSyncDeps extends AutoSyncEnvironment {
  /** Folders whose files are synced and may be edited outside Kettu. */
  readonly folders: readonly string[]
  /** Sync is turned on. While it is not, nothing here reads or asks for anything. */
  enabled(): boolean
  /** This computer has what a sync needs: the sign-in and the master key. */
  ready(): Promise<boolean>
  /** Names the local changes a sync would upload, or null without any; asks the cloud nothing. */
  changes(): Promise<string | null>
  /** Runs one sync, which reports itself through `began` and `ended`. */
  sync(): Promise<void>
  warn(message: string): void
}

type Timer = ReturnType<typeof setTimeout>

/** Whether any network but the computer's own is up, where the system offers no better answer. */
export function hasNetwork(interfaces = networkInterfaces()): boolean {
  return Object.values(interfaces).some((addresses) =>
    addresses?.some((address) => !address.internal),
  )
}

export class AutoSync {
  private active = false
  private stopped = false
  private running: { done: Promise<void>; finish: () => void } | null = null
  private pullTimer: Timer | null = null
  private pullAt = 0
  private changeTimer: Timer | null = null
  private networkTimer: ReturnType<typeof setInterval> | null = null
  private readonly watchers = new Map<string, FSWatcher>()
  private wasOnline = true
  private failures = 0
  /** The last sync, or the last look for one, found something only the user can settle. */
  private blocked = false
  private lastChangeAt = 0
  /** Local changes may still have to be uploaded. */
  private waiting = false
  /** The changes as the last look found them, which it left for having come too recently. */
  private seen: string | null = null
  /** The changes the sync that runs was started for. */
  private uploading: string | null = null
  /** What is left after a sync although it was part of it, so another would not help. */
  private left: string | null = null
  /** The last error that was logged, which is not logged again until a sync goes well. */
  private warned: string | null = null

  constructor(private readonly deps: AutoSyncDeps) {}

  /** Follows the sync switch. */
  update(): void {
    const active = !this.stopped && this.deps.enabled()
    if (active === this.active) return
    this.active = active
    if (!active) {
      this.clearTimers()
      return
    }
    this.failures = 0
    this.blocked = false
    this.wasOnline = this.deps.online()
    this.networkTimer = setInterval(() => this.checkNetwork(), NETWORK_POLL_MS)
    this.networkTimer.unref?.()
    this.watchFolders()
    this.request()
  }

  stop(): void {
    this.stopped = true
    this.update()
  }

  /** Asks for a sync soon, such as after sleep; one that runs or is about to serves as well. */
  request(): void {
    if (!this.active || this.running) return
    this.failures = 0
    this.blocked = false
    if (!this.pullTimer || this.pullAt > performance.now() + GATHER_MS) this.schedule(GATHER_MS)
  }

  /** Only the user can settle what the last sync found, so nothing else may start another. */
  get waitsForUser(): boolean {
    return this.active && this.blocked
  }

  /** The sign-in or the backend changed, which may be what a sync waited for. */
  accountChanged(): void {
    if (this.blocked) this.request()
  }

  /** Something that is synced may have changed here, by the user or by a sync. */
  localChanged(): void {
    if (!this.active) return
    this.lastChangeAt = performance.now()
    this.waiting = true
    if (!this.changeTimer) this.lookLater(SETTLE_MS)
  }

  /** A sync began, whoever asked for it. */
  began(): void {
    if (this.running) return
    let finish!: () => void
    const done = new Promise<void>((resolve) => (finish = resolve))
    this.running = { done, finish }
  }

  /** A sync ended, whoever asked for it: the next one is due a full wait from now. */
  ended(outcome: AutoSyncOutcome): void {
    this.running?.finish()
    this.running = null
    const uploaded = this.uploading
    this.uploading = null
    if (!this.active) return
    this.blocked = outcome === 'blocked'
    if (outcome === 'retry') {
      this.schedule(this.retryDelay())
      this.failures += 1
      return
    }
    this.failures = 0
    if (outcome === 'ok') this.warned = null
    if (this.blocked) {
      if (this.pullTimer) clearTimeout(this.pullTimer)
      this.pullTimer = null
      return
    }
    this.schedule(PULL_INTERVAL_MS)
    this.watchFolders()
    if (outcome === 'ok') void this.lookAtRest(uploaded)
  }

  /** Uploads changes that still wait for their turn, for as long as a quit can wait, then stops. */
  async flush(timeoutMs = EXIT_FLUSH_MS): Promise<void> {
    if (this.active) {
      let timer: Timer | undefined
      const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))
      const work = this.uploadWaiting().catch((error: unknown) => this.warn(error))
      await Promise.race([work, timeout])
      clearTimeout(timer)
    }
    this.stop()
  }

  private async uploadWaiting(): Promise<void> {
    if (this.deps.hostReady()) await this.deps.handOver()
    await this.running?.done
    // Without these it would only fail, and the next start uploads the changes.
    if (!this.waiting || this.failures > 0 || this.blocked) return
    if (!this.deps.hostReady() || !this.deps.online() || !(await this.deps.ready())) return
    const changes = await this.deps.changes()
    if (changes !== null && changes !== this.left && this.active) await this.deps.sync()
  }

  /** Watches the folders that exist; one made later is found after the next sync. */
  private watchFolders(): void {
    for (const folder of this.deps.folders) {
      if (this.watchers.has(folder)) continue
      try {
        const watcher = watchUntilGone(folder, { persistent: false }, () => this.localChanged())
        watcher.on('error', (error) => {
          watcher.close()
          if (this.watchers.get(folder) === watcher) this.watchers.delete(folder)
          if (error instanceof WatchedFolderGoneError) {
            whenBack(
              folder,
              () => this.active && !this.watchers.has(folder),
              () => {
                this.watchFolders()
                this.localChanged()
              },
            )
          }
        })
        this.watchers.set(folder, watcher)
      } catch {
        // Not there yet, or the system has no watches left: the regular sync finds the changes.
      }
    }
  }

  private checkNetwork(): void {
    const online = this.deps.online()
    if (online && !this.wasOnline) this.request()
    this.wasOnline = online
  }

  private schedule(delayMs: number): void {
    if (this.pullTimer) clearTimeout(this.pullTimer)
    this.pullAt = performance.now() + delayMs
    this.pullTimer = setTimeout(() => {
      this.pullTimer = null
      void this.syncIf(() => this.pull())
    }, delayMs)
    this.pullTimer.unref?.()
  }

  private retryDelay(): number {
    return RETRY_DELAYS_MS[Math.min(this.failures, RETRY_DELAYS_MS.length - 1)]!
  }

  /** Syncs if the check says so. A sync reports how it ended; a check that fails is retried here. */
  private async syncIf(check: () => Promise<boolean>): Promise<void> {
    let due: boolean
    try {
      due = await check()
    } catch (error) {
      this.warn(error)
      this.retryCheck()
      return
    }
    if (due) await this.deps.sync().catch((error: unknown) => this.warn(error))
  }

  private retryCheck(): void {
    // A sync that began meanwhile schedules the next one, unless it left that to the user.
    if (!this.active || this.running || this.blocked) return
    const delayMs = this.retryDelay()
    // One that is due sooner serves as well.
    if (this.pullTimer && this.pullAt <= performance.now() + delayMs) return
    this.schedule(delayMs)
    this.failures += 1
  }

  /** Whether the regular sync should run now. */
  private async pull(): Promise<boolean> {
    if (!this.active || this.running) return false
    if (!this.deps.online()) {
      // Once it is back, `checkNetwork` asks again.
      this.wasOnline = false
      return false
    }
    if (!this.deps.hostReady()) {
      this.schedule(GATHER_MS)
      return false
    }
    if (!(await this.deps.ready())) {
      this.blocked = true
      return false
    }
    return this.active && !this.running
  }

  private lookLater(delayMs: number): void {
    if (this.changeTimer) clearTimeout(this.changeTimer)
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null
      void this.syncIf(() => this.look())
    }, delayMs)
    this.changeTimer.unref?.()
  }

  /** Whether there really are local changes to sync, and they have settled. */
  private async look(): Promise<boolean> {
    // Whatever a sync has to be asked for again brings the changes along.
    if (!this.active || this.blocked || this.failures > 0) return false
    if (this.running || !this.deps.hostReady()) {
      this.lookLater(SETTLE_MS)
      return false
    }
    const quietFor = performance.now() - this.lastChangeAt
    const changes = await this.deps.changes()
    if (changes === null || changes === this.left) {
      this.seen = null
      this.waiting = false
      return false
    }
    // Many signals change nothing that is synced; those must not put off an upload for good.
    if (quietFor < SETTLE_MS && changes !== this.seen) {
      this.seen = changes
      this.lookLater(SETTLE_MS - quietFor)
      return false
    }
    this.seen = null
    if (!this.deps.online()) {
      this.wasOnline = false
      return false
    }
    if (!(await this.deps.ready()) || !this.active || this.running) return false
    this.uploading = changes
    return true
  }

  /** Finds what the user changed while the sync ran. */
  private async lookAtRest(uploaded: string | null): Promise<void> {
    const rest = await this.deps.changes().catch(() => null)
    if (!this.active) return
    const settled = rest === null || rest === uploaded
    this.left = settled ? rest : null
    this.waiting = !settled
    if (!settled) this.localChanged()
  }

  private warn(error: unknown): void {
    const message = String(error)
    if (message === this.warned) return
    this.warned = message
    this.deps.warn(`Automatic config sync: ${message}`)
  }

  private clearTimers(): void {
    if (this.pullTimer) clearTimeout(this.pullTimer)
    if (this.changeTimer) clearTimeout(this.changeTimer)
    if (this.networkTimer) clearInterval(this.networkTimer)
    this.pullTimer = null
    this.changeTimer = null
    this.networkTimer = null
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    this.seen = null
    this.left = null
    this.waiting = false
  }
}
