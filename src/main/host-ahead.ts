// A host's process forked before anything is known that its first message needs, so that it loads
// its code while main gets there. Until its host takes it, it is told nothing and does nothing
// else.

import type { UtilityProcess } from 'electron'
import { createLogger, type Logger } from './log'

export interface TakenProcess {
  child: UtilityProcess
  /** What it said so far, which nobody has heard yet. */
  said: unknown[]
}

export class HostAhead {
  private process: TakenProcess | null = null
  private readonly log: Logger
  private readonly hear = (message: unknown): void => void this.process?.said.push(message)
  private readonly fail = (type: string, location: string): void =>
    this.log.error(`${type} at ${location}`)

  constructor(label: string, fork: () => UtilityProcess) {
    this.log = createLogger(label)
    let child: UtilityProcess
    try {
      child = fork()
    } catch (error) {
      // The host forks one itself, and says so should that fail as well.
      this.log.warn(`Could not start ahead: ${String(error)}`)
      return
    }
    this.process = { child, said: [] }
    child.on('message', this.hear)
    child.on('error', this.fail)
    child.once('exit', (code) => {
      if (!this.process) return
      this.process = null
      this.log.warn(`Exited with code ${code} before it was needed`)
    })
  }

  /** Hands the process over, once; null when there is none any more. */
  take(): TakenProcess | null {
    const taken = this.process
    this.process = null
    taken?.child.off('message', this.hear)
    taken?.child.off('error', this.fail)
    return taken
  }

  /** Ends a process that is not going to be needed. */
  drop(): void {
    const dropped = this.process
    this.process = null
    dropped?.child.kill()
  }
}
