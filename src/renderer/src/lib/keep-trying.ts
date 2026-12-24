// Reads that must work in the end: each is tried again after a growing pause until it does, or
// until whoever started it stops it.

import { errorCode } from '@renderer/lib/host'

const FIRST_PAUSE_MS = 1_000
const LONGEST_PAUSE_MS = 30_000

/** The pause after a read failed `misses` times; uneven, so many hosts are not asked at once. */
function pauseAfter(misses: number): number {
  const pause = Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** Math.min(misses, 10))
  return Math.round(pause * (0.6 + Math.random() * 0.4))
}

/** Whether a host did not answer in time, while its connection may be fine. */
export const timedOut = (error: unknown): boolean => errorCode(error) === 'timeout'

export interface TryOptions {
  /** Called once, after the read worked. */
  done?: () => void
  /** Called after each failure, before the pause. */
  failed?: (error: unknown) => void
  /** Whether trying again is of use; always when left out. */
  again?: (error: unknown) => boolean
}

interface Task {
  stopped: boolean
  misses: number
  timer: ReturnType<typeof setTimeout> | null
  flight: Promise<void> | null
  go: () => Promise<void>
}

/** Tasks by key. One that starts takes the place of the one before it with the same key. */
export class KeepTrying {
  private readonly tasks = new Map<string, Task>()

  /**
   * Tries `read` until it works. `current` says whether what it read still counts. The promise
   * settles after the first try, whichever way it went.
   */
  start(
    key: string,
    read: (current: () => boolean) => Promise<unknown>,
    options: TryOptions = {},
  ): Promise<void> {
    this.stop(key)
    const task: Task = {
      stopped: false,
      misses: 0,
      timer: null,
      flight: null,
      go: () => {
        if (task.timer !== null) clearTimeout(task.timer)
        task.timer = null
        task.flight ??= attempt().finally(() => (task.flight = null))
        return task.flight
      },
    }
    const attempt = async (): Promise<void> => {
      try {
        await read(() => !task.stopped)
      } catch (error) {
        if (task.stopped) return
        options.failed?.(error)
        if (task.stopped) return
        if (options.again && !options.again(error)) this.stop(key)
        else task.timer = setTimeout(() => void task.go(), pauseAfter(task.misses++))
        return
      }
      if (task.stopped) return
      this.stop(key)
      options.done?.()
    }
    this.tasks.set(key, task)
    return task.go()
  }

  /** Tries now instead of after the pause, and starts the pauses over. */
  now(key: string): Promise<void> {
    const task = this.tasks.get(key)
    if (!task) return Promise.resolve()
    if (task.flight === null) task.misses = 0
    return task.go()
  }

  stop(key: string): void {
    const task = this.tasks.get(key)
    if (!task) return
    task.stopped = true
    if (task.timer !== null) clearTimeout(task.timer)
    this.tasks.delete(key)
  }
}
