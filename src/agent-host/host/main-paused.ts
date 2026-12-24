// Whether macOS suspended the main process because memory ran out, asked when main does not answer.

import { loadProcessControl, pausedForMemory, type ProcessControl } from '@shared/process-control'
import type { LogFn } from '../storage'

/** The check for the process `pid`, through the addon at `file`; it never holds without one. */
export function mainPausedCheck(
  file: string | null | undefined,
  pid: number,
  log: LogFn,
  load: (file: string) => Pick<ProcessControl, 'flags'> = loadProcessControl,
): () => boolean {
  let control: Pick<ProcessControl, 'flags'> | null | undefined
  let was = false
  return () => {
    if (!file) return false
    if (control === undefined) {
      try {
        control = load(file)
      } catch (error) {
        control = null
        log('warn', `Cannot tell whether macOS paused the main process: ${String(error)}`)
      }
    }
    const paused = pausedForMemory(control?.flags(pid) ?? null)
    if (paused && !was) log('warn', 'macOS paused the main process because memory ran out')
    was = paused
    return paused
  }
}
