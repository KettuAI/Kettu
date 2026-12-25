// A `kettu run` that ends before the daemon started must not look like a success: a service manager
// takes exit code 0 for a daemon that was stopped, and does not start it again.

import { echoesStderr, writeLog } from '@shared/log/process-log'

const UNFINISHED = 'The daemon stopped before it had started'

export interface StartGuardProcess {
  exitCode?: number | string | null | undefined
  once(event: 'exit', listener: (code: number) => void): unknown
  off(event: 'exit', listener: (code: number) => void): unknown
  stderr: { write(text: string): unknown }
}

/**
 * Until the returned function is called, an exit with code 0, as when nothing is left to wait for,
 * becomes code 1 with a line on stderr and in the log. Call it before the log opens, whose own
 * exit listener writes out what is buffered.
 */
export function guardStart(target: StartGuardProcess = process): () => void {
  const onExit = (code: number): void => {
    if (code !== 0) return
    writeLog('error', 'daemon', UNFINISHED)
    // Avoid duplicating the error line when the process log already writes errors to process.stderr.
    if (target !== process || !echoesStderr('error')) {
      try {
        target.stderr.write(`kettu: ${UNFINISHED}\n`)
      } catch {
        // Ignore output failures during exit so exitCode still becomes 1.
      }
    }
    target.exitCode = 1
  }
  target.once('exit', onExit)
  return () => void target.off('exit', onExit)
}
