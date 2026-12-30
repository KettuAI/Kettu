// Every folder the app watches is watched through here, so one that is deleted ends its watch on
// each system, and a watch that ended that way can wait for its folder to come back.

import fs, { constants, statSync, watch, type FSWatcher, type Stats } from 'node:fs'
import { stat, watch as watchParent } from 'node:fs/promises'
import path from 'node:path'

/** What a watch fails with once its folder was deleted. */
export class WatchedFolderGoneError extends Error {
  readonly code = 'ENOENT'

  constructor(target: string) {
    super(`${target} was deleted`)
    this.name = 'WatchedFolderGoneError'
  }
}

interface WatchedTargetIdentity {
  dev: number
  ino: number
  birthtimeMs: number | null
}

let cachedBirthSupport: boolean | undefined

/**
 * Whether `stat().birthtimeMs > 0` is a real creation time rather than libuv's `ctime` fallback:
 * on Linux `statx` leaves `/proc/self` at 0 and zeroes filesystems without birth time, whereas the
 * legacy `stat` fallback copies `ctime` into `birthtime` even for `/proc/self`.
 */
export function supportsBirthtime(
  platform: NodeJS.Platform = process.platform,
  readStat: (target: string) => Pick<Stats, 'birthtimeMs'> = statSync,
): boolean {
  if (platform === 'darwin' || platform === 'freebsd' || platform === 'netbsd') return true
  if (platform !== 'linux') return false
  try {
    return readStat('/proc/self').birthtimeMs === 0
  } catch {
    return false
  }
}

function platformSupportsBirthtime(): boolean {
  return (cachedBirthSupport ??= supportsBirthtime())
}

function targetIdentityOf(
  info: Pick<Stats, 'dev' | 'ino' | 'birthtimeMs'>,
  trustBirth: boolean,
): WatchedTargetIdentity {
  const birthtimeMs =
    trustBirth && Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0
      ? info.birthtimeMs
      : null
  return { dev: info.dev, ino: info.ino, birthtimeMs }
}

function sameWatchedTarget(origin: WatchedTargetIdentity, current: WatchedTargetIdentity): boolean {
  if (origin.dev !== current.dev || origin.ino !== current.ino) return false
  if (origin.birthtimeMs !== null && current.birthtimeMs !== null) {
    return origin.birthtimeMs === current.birthtimeMs
  }
  return true
}

/**
 * `fs.watch` that closes itself and fails once the watched folder, or the folder of a watched file,
 * is deleted or replaced. Windows reports deletion as repeated renames under the folder's full
 * path; Linux and macOS report empty/null names or the target's own basename without emitting an
 * error, so non-Windows targets verify the watched inode and creation time with a coalesced `stat`.
 */
export function watchUntilGone(
  target: string,
  options: { persistent?: boolean; recursive?: boolean },
  listener: (event: string, name: string | null) => void,
): FSWatcher {
  const baseName = path.basename(path.resolve(target))
  const checkIdentity = process.platform !== 'win32'
  const trustBirth = checkIdentity && platformSupportsBirthtime()
  let gone = false
  let closed = false
  let scheduled = false
  let checking = false
  let recheck = false
  let origin: WatchedTargetIdentity | null = null
  if (checkIdentity) {
    try {
      origin = targetIdentityOf(statSync(target), trustBirth)
    } catch {
      origin = null
    }
  }

  let origClose: () => void = () => {}
  const emitGone = (): void => {
    if (gone || closed) return
    gone = true
    origClose()
    watcher.emit('error', new WatchedFolderGoneError(target))
  }

  const runCheck = (): void => {
    scheduled = false
    if (gone || closed) return
    checking = true
    void stat(target).then(
      (info) => {
        checking = false
        if (gone || closed) return
        if (origin !== null && !sameWatchedTarget(origin, targetIdentityOf(info, trustBirth))) {
          emitGone()
          return
        }
        if (recheck) {
          recheck = false
          scheduleCheck()
        }
      },
      (error: unknown) => {
        checking = false
        if (gone || closed) return
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === undefined || code === 'ENOENT' || code === 'ENOTDIR') {
          emitGone()
          return
        }
        if (recheck) {
          recheck = false
          scheduleCheck()
        }
      },
    )
  }

  const scheduleCheck = (): void => {
    if (gone || closed) return
    if (checking) {
      recheck = true
      return
    }
    if (scheduled) return
    scheduled = true
    queueMicrotask(runCheck)
  }

  const watcher = watch(target, options, (event, name) => {
    if (gone || closed) return
    if (name !== null && path.isAbsolute(name)) {
      emitGone()
      return
    }
    listener(event, name)
    if (checkIdentity && (name === null || name === '' || name === baseName)) {
      scheduleCheck()
    }
  })

  origClose = watcher.close.bind(watcher)
  // Pin the directory so Linux cannot reuse its inode in the same clock tick. An open
  // directory delays IN_DELETE_SELF, and Node can miss a recursive root event, so check
  // the entry on parent renames (which can also mean a harmless chmod).
  if (process.platform === 'linux' && baseName) {
    const controller = new AbortController()
    watcher.once('close', () => controller.abort())
    const parent = path.dirname(path.resolve(target))
    void (async () => {
      let fd: number | undefined
      try {
        fd = fs.openSync(target, constants.O_DIRECTORY | constants.O_NOFOLLOW)
        const events = watchParent(parent, { persistent: false, signal: controller.signal })
        // Recheck setup-time replacements after the first next() arms the parent watch.
        scheduleCheck()
        for await (const { eventType, filename } of events) {
          if (eventType === 'rename' && filename === baseName) scheduleCheck()
        }
      } catch {
        // Closing aborts the watch. Files and unreadable parents keep the original watch.
      } finally {
        if (fd !== undefined) fs.closeSync(fd)
      }
    })()
  }
  watcher.close = () => {
    closed = true
    return origClose()
  }
  watcher.once('close', () => {
    closed = true
  })

  return watcher
}

/** The waits between two looks for a deleted folder, about an hour in all; then it is given up. */
export const RETURN_DELAYS_MS: readonly number[] = [
  1_000,
  2_000,
  5_000,
  10_000,
  30_000,
  60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
  30 * 60_000,
]

/**
 * Calls `back` once `target` exists again, for a watch whose folder was deleted and that nothing
 * else would start anew. It ends without a call when `wanted` says no, or after the last wait.
 */
export function whenBack(target: string, wanted: () => boolean, back: () => void): void {
  const look = (attempt: number): void => {
    const delayMs = RETURN_DELAYS_MS[attempt]
    if (delayMs === undefined) return
    const timer = setTimeout(() => {
      if (!wanted()) return
      void stat(target).then(
        () => {
          if (wanted()) back()
        },
        () => look(attempt + 1),
      )
    }, delayMs)
    timer.unref?.()
  }
  look(0)
}
