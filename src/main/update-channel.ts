import { AsyncLocalStorage } from 'node:async_hooks'
import { lstat, readFile, rm, rmdir } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import type { AppUpdater } from 'electron-updater'
import type { UpdateChannel } from '@shared/updates'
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
