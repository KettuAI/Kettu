// Watches the themes folder, so a theme someone is writing shows as soon as a file is saved.

import type { FSWatcher } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { WatchedFolderGoneError, watchUntilGone, whenBack } from '../agent-host/watch-until-gone'
import { createLogger, describeError } from './log'

const log = createLogger('themes')

/** An editor saves in several steps: what follows within this time counts as one change. */
const SETTLE_MS = 200

/** Runs `read` once files under `dir` have settled; the answer stops it. */
export function watchThemeFolder(dir: string, read: () => Promise<unknown>): () => void {
  let watcher: FSWatcher | null = null
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  const warn = (error: unknown): void =>
    log.warn(`Could not follow the themes folder: ${describeError(error)}`)
  const stop = (): void => {
    stopped = true
    if (timer) clearTimeout(timer)
    watcher?.close()
  }
  const readSoon = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void read().catch(warn), SETTLE_MS)
  }
  const follow = (): void => {
    watcher = watchUntilGone(dir, { recursive: true, persistent: false }, readSoon)
    watcher.on('error', (error) => {
      warn(error)
      if (!(error instanceof WatchedFolderGoneError)) {
        stop()
        return
      }
      readSoon()
      whenBack(
        dir,
        () => !stopped,
        () => {
          try {
            follow()
            readSoon()
          } catch (failure) {
            warn(failure)
          }
        },
      )
    })
  }
  mkdir(dir, { recursive: true })
    .then(() => {
      if (!stopped) follow()
    })
    .catch(warn)
  return stop
}
