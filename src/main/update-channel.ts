import { AsyncLocalStorage } from 'node:async_hooks'
import { lstat, readFile, rm, rmdir } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import type { AppUpdater } from 'electron-updater'
import type { UpdateChannel, UpdateState } from '@shared/updates'
import type { Logger } from './log'
import { DESKTOP_RESUME_DIR_NAME, partFilePaths, removePartEntry } from './update-range-resume'

/** How long a switch waits for the old channel's check or download to end before going on. */
const SETTLE_LIMIT_MS = 30_000

/** A check and the channel it was started for, which alone may take its result. */
export interface ChannelCheck {
  readonly channel: UpdateChannel
  readonly generation: number
}

/** The files of a release the updater was asked to download. */
export interface OwnPackage {
  version: string
  files: readonly { url: string; sha512: string }[]
}

/** Resolves once `promise` ends either way, or after the limit; false when it did not end. */
export async function settles(promise: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), SETTLE_LIMIT_MS)
  })
  const ended = promise.then(
    () => true,
    () => true,
  )
  try {
    return await Promise.race([ended, limit])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Runs electron-updater's checks so that each event and result can be told to belong to the check
 * that caused it. The updater hands out the check in progress to whoever asks for another one, so
 * a check of another channel has to wait for it.
 */
export class ChannelChecks {
  private readonly context = new AsyncLocalStorage<ChannelCheck>()
  private unsettled: Promise<void> | null = null

  constructor(private readonly log: Logger) {}

  /** The check whose code or event is running now. */
  get running(): ChannelCheck | undefined {
    return this.context.getStore()
  }

  /** Whether the updater still works on a check, even one whose result no longer counts. */
  get busy(): boolean {
    return this.unsettled !== null
  }

  run(updater: AppUpdater, check: ChannelCheck): ReturnType<AppUpdater['checkForUpdates']> {
    const result = this.context.run(check, () => updater.checkForUpdates())
    const settled = result
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (this.unsettled === settled) this.unsettled = null
      })
    this.unsettled = settled
    return result
  }

  /** Waits for the check in progress to end; one that does not is left behind. */
  async previousEnded(updater: AppUpdater): Promise<void> {
    const { unsettled } = this
    if (!unsettled || (await settles(unsettled)) || this.unsettled !== unsettled) return
    this.log.warn('The check of the previous update channel did not end; checking without it')
    this.unsettled = null
    // Else the updater would hand out the abandoned check again.
    const internals = updater as unknown as { checkForUpdatesPromise?: Promise<unknown> | null }
    internals.checkForUpdatesPromise = null
  }
}

/**
 * Deletes one downloaded package from the updater's cache, whole or partial, and the record of it.
 * Only regular files right inside the cache's own folders go; everything else there stays.
 */
export async function removeOwnPackage(
  cacheDir: string,
  own: OwnPackage | null,
  downloaded: readonly string[],
  log: Logger,
): Promise<void> {
  const pendingDir = join(cacheDir, 'pending')
  const names = new Set<string>()
  for (const path of downloaded) {
    if (relative(pendingDir, path) === basename(path)) names.add(basename(path))
    else log.warn(`Left ${path} alone: it is not in ${pendingDir}`)
  }
  for (const { url } of own?.files ?? []) names.add(fileName(url))
  names.delete('')

  if (await isKind(pendingDir, 'folder')) {
    const record = join(pendingDir, 'update-info.json')
    const recorded = await recordedName(record)
    for (const name of names) {
      const path = join(pendingDir, name)
      if (!(await isKind(path, 'file'))) continue
      await rm(path, { force: true }).catch((error: unknown) => {
        log.warn(`Could not delete ${path}: ${String(error)}`)
      })
    }
    if (recorded !== null && names.has(recorded)) {
      await rm(record, { force: true }).catch(() => undefined)
    }
    // Only an empty folder goes.
    await rmdir(pendingDir).catch(() => undefined)
  }

  const resumeDir = join(cacheDir, DESKTOP_RESUME_DIR_NAME)
  if (!own || !(await isKind(resumeDir, 'folder'))) return
  for (const { url, sha512 } of own.files) {
    const { partPath, metaPath } = partFilePaths(resumeDir, {
      version: own.version,
      fileName: fileName(url),
      expectedHash: sha512,
    })
    await removePartEntry(partPath, metaPath).catch(() => undefined)
  }
}

/** The name electron-updater saves a release file under. */
function fileName(url: string): string {
  try {
    return basename(decodeURIComponent(new URL(url, 'https://localhost/').pathname))
  } catch {
    return ''
  }
}

async function isKind(path: string, kind: 'file' | 'folder'): Promise<boolean> {
  try {
    const found = await lstat(path)
    return kind === 'file' ? found.isFile() : found.isDirectory()
  } catch {
    return false
  }
}

async function recordedName(record: string): Promise<string | null> {
  try {
    const { fileName: name } = JSON.parse(await readFile(record, 'utf8')) as { fileName?: unknown }
    return typeof name === 'string' ? name : null
  } catch {
    return null
  }
}

export interface SquirrelEmitter {
  on(event: 'update-downloaded' | 'error', listener: (...args: unknown[]) => void): unknown
  off(event: 'update-downloaded' | 'error', listener: (...args: unknown[]) => void): unknown
  prependListener?: (event: 'error', listener: (...args: unknown[]) => void) => unknown
}

/**
 * Tracks the macOS package handed to Squirrel.Mac. Once Squirrel.Mac prepares an update it cannot
 * be unstaged and installs on the next quit, so switching channels must keep reporting it until
 * Squirrel fails before preparing it or another update replaces it.
 */
export class SquirrelTracker {
  /** Preparing promise for the active update, or null once done, timed out, or discarded. */
  preparing: Promise<void> | null = null
  /** Version Squirrel.Mac was handed (preparing or prepared), which installs on quit. */
  version: string | null = null
  /** Last version Squirrel.Mac confirmed prepared; restored if a newer handoff fails. */
  private prepared: string | null = null
  private activeCancel: (() => void) | null = null
  private readonly activeErrors = new WeakSet<object>()
  private readonly discardedErrors = new WeakSet<object>()
  private readonly discardedMessages = new Set<string>()

  constructor(
    private readonly emitter: SquirrelEmitter,
    private readonly log: Logger,
    private readonly timeoutMs: number,
  ) {}

  follow(version: string, onChanged: () => void): void {
    this.activeCancel?.()
    let active = true
    const cancel = (): void => {
      active = false
    }
    this.activeCancel = cancel

    const preparing = new Promise<void>((done) => {
      const finish = (message: string): void => {
        clearTimeout(timer)
        this.emitter.off('update-downloaded', onPrepared)
        this.emitter.off('error', onFailed)
        this.log.info(message)
        if (this.preparing === preparing) this.preparing = null
        if (this.activeCancel === cancel) this.activeCancel = null
        done()
      }
      const onPrepared = (): void => {
        this.prepared = version
        if (active || this.version === null) this.version = version
        finish(`Squirrel.Mac prepared ${version}`)
        if (!active) onChanged()
      }
      const onFailed = (error?: unknown): void => {
        if (active) {
          if (typeof error === 'object' && error !== null) this.activeErrors.add(error)
        } else if (typeof error === 'object' && error !== null) {
          this.discardedErrors.add(error)
        } else if (error !== undefined) {
          this.discardedMessages.add(String(error))
        }
        if (this.version === version) this.version = this.prepared
        finish(`Squirrel.Mac could not prepare ${version}`)
        onChanged()
      }
      const timer = setTimeout(
        () => finish(`Squirrel.Mac did not prepare ${version} in ${this.timeoutMs / 1000} s`),
        this.timeoutMs,
      )
      this.emitter.on('update-downloaded', onPrepared)
      if (typeof this.emitter.prependListener === 'function') {
        this.emitter.prependListener('error', onFailed)
      } else {
        this.emitter.on('error', onFailed)
      }
    })
    this.preparing = preparing
    this.version = version
  }

  /** Marks an in-flight handoff as discarded without clearing a version Squirrel already holds. */
  discardPending(): void {
    this.activeCancel?.()
    this.activeCancel = null
    this.preparing = null
  }

  isActiveError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && this.activeErrors.has(error)
  }

  isDiscardedError(error: unknown): boolean {
    if (typeof error === 'object' && error !== null) {
      return this.discardedErrors.has(error)
    }
    if (error !== undefined && this.discardedMessages.has(String(error))) {
      this.discardedMessages.delete(String(error))
      return true
    }
    return false
  }

  /** Version Squirrel.Mac will still install on quit when it is no longer the active ready update. */
  discardedVersion(state: UpdateState): string | null {
    if (!this.version) return null
    if (state.kind === 'ready' && state.version === this.version) return null
    return this.version
  }
}
