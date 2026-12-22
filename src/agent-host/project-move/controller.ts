// A change of a project's folder while the host runs: it waits for the work here to end, taking
// no new work meanwhile, then hands the change to the host's next start.

import type {
  ProjectFolderChange,
  ProjectFolderChangeResult,
  ProjectMoveWait,
} from '@shared/project-move'
import { HostError } from '../errors'

const POLL_MS = 1000
/** Long enough for the answer to leave before the host that gives it does. */
const ANSWER_MS = 250

export interface FolderChangeDeps {
  /** What still runs here, in the order it should be named. */
  waiting(): Promise<ProjectMoveWait[]>
  /** Whether runs may start; called with true before the wait and with false when it is over. */
  hold(held: boolean): void
  /** Leaves the change to the next start and ends this one; it must not return to normal work. */
  restart(request: { id: string; from: string; to: string }): Promise<void>
  changed(state: ProjectFolderChange): void
  log(level: 'info' | 'warn', message: string): void
}

interface Pending {
  id: string
  from: string
  to: string
  phase: 'waiting' | 'moving'
  waitingFor: ProjectMoveWait[]
}

export class FolderChange {
  private pending: Pending | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(
    private readonly deps: FolderChangeDeps,
    /** How the change before this start ended. */
    private last: ProjectFolderChangeResult | null = null,
  ) {}

  /** Whether new runs are refused. */
  get held(): boolean {
    return this.pending !== null
  }

  state(): ProjectFolderChange {
    const { pending, last } = this
    return {
      current: pending
        ? {
            id: pending.id,
            path: pending.from,
            to: pending.to,
            phase: pending.phase,
            waitingFor: pending.waitingFor.map((item) => ({ ...item })),
          }
        : null,
      last: last ? { ...last } : null,
    }
  }

  /**
   * Starts the wait and answers before the host starts again, also when there is nothing to wait
   * for. One change at a time, since the host starts again for each.
   */
  async start(id: string, from: string, to: string): Promise<ProjectFolderChange> {
    if (this.pending || this.disposed) throw new HostError('busy', 'A folder is being changed.')
    this.pending = { id, from, to, phase: 'waiting', waitingFor: [] }
    this.deps.hold(true)
    await this.check(this.pending)
    return this.state()
  }

  /** Stops the wait and lets runs start again; false once the change is being made. */
  cancel(): boolean {
    if (!this.pending) return true
    if (this.pending.phase !== 'waiting') return false
    this.end()
    return true
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private end(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.pending = null
    this.deps.hold(false)
    this.deps.changed(this.state())
  }

  private async check(pending: Pending): Promise<void> {
    this.timer = null
    let waitingFor: ProjectMoveWait[]
    try {
      waitingFor = await this.deps.waiting()
    } catch (error) {
      // Work that cannot be read may still run: ask again rather than end it.
      this.deps.log('warn', `Could not read what still runs: ${(error as Error).message}`)
      waitingFor = pending.waitingFor
      if (waitingFor.length === 0) return this.again(pending)
    }
    if (this.pending !== pending || this.disposed) return
    const changed = JSON.stringify(waitingFor) !== JSON.stringify(pending.waitingFor)
    pending.waitingFor = waitingFor
    if (waitingFor.length > 0) {
      if (changed) this.deps.changed(this.state())
      return this.again(pending)
    }
    pending.phase = 'moving'
    this.deps.changed(this.state())
    this.timer = setTimeout(() => void this.restart(pending), ANSWER_MS)
  }

  private async restart(pending: Pending): Promise<void> {
    this.timer = null
    if (this.pending !== pending || this.disposed) return
    try {
      await this.deps.restart({ id: pending.id, from: pending.from, to: pending.to })
    } catch (error) {
      const message = (error as Error).message
      this.deps.log('warn', `Could not change the project's folder: ${message}`)
      this.last = {
        id: pending.id,
        path: pending.from,
        to: pending.to,
        ok: false,
        error: message,
      }
      this.end()
    }
  }

  private again(pending: Pending): void {
    if (this.pending !== pending || this.disposed) return
    this.timer = setTimeout(() => void this.check(pending), POLL_MS)
  }
}
