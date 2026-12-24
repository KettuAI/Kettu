// Every folder the app watches is watched through here, so one that is deleted ends its watch on
// each system, and a watch that ended that way can wait for its folder to come back.

import { watch, type FSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'

/** What a watch fails with once its folder was deleted. */
export class WatchedFolderGoneError extends Error {
  readonly code = 'ENOENT'

  constructor(target: string) {
    super(`${target} was deleted`)
    this.name = 'WatchedFolderGoneError'
  }
}

/**
 * `fs.watch` that closes itself and fails once the watched folder, or the folder of a watched file,
 * is deleted. Windows reports that as a rename under the folder's full path, and again at once for
 * as long as the watch is open, which keeps a core busy for good. Everything else is named by its
 * path from the folder, so an absolute name means only this.
 */
export function watchUntilGone(
  target: string,
  options: { persistent?: boolean; recursive?: boolean },
  listener: (event: string, name: string | null) => void,
): FSWatcher {
  let gone = false
  const watcher = watch(target, options, (event, name) => {
    if (gone) return
    if (name === null || !path.isAbsolute(name)) {
      listener(event, name)
      return
    }
    gone = true
    watcher.close()
    watcher.emit('error', new WatchedFolderGoneError(target))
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
