import { isDeepStrictEqual } from 'node:util'
import type { SessionView } from '@shared/thread'
import type { SubagentRecord } from '../claude/subagent-record'
import type { RequestsTarget } from '../model-requests/reader'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

/** What it needs of the session manager. */
export interface SubagentRecordsHost {
  readonly deps: Pick<SessionManagerDeps, 'subagentRecord' | 'diagnostics'>
  readonly live: Map<string, Live>
  readonly delayMs: number
  requestsTarget(sessionId: string): RequestsTarget
  update(live: Live, changes: Partial<SessionView>): void
}

/**
 * The effort and speed of live subagents, read from the agent's own record of them: soon after
 * each response, since the agent writes it a moment later than it reports it.
 */
export class SubagentRecords {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly host: SubagentRecordsHost) {}

  /** `again` waits anew, for what the agent has yet to write of a subagent that just ended. */
  schedule(child: Live, again = false): void {
    const pending = this.timers.get(child.id)
    if (!this.host.deps.subagentRecord || child.replaying || (pending && !again)) return
    clearTimeout(pending)
    const timer = setTimeout(() => {
      this.timers.delete(child.id)
      void this.read(child)
    }, this.host.delayMs)
    timer.unref?.()
    this.timers.set(child.id, timer)
  }

  private async read(child: Live): Promise<void> {
    if (this.host.live.get(child.id) !== child) return
    try {
      const read = await this.host.deps.subagentRecord?.(this.host.requestsTarget(child.id))
      if (read) this.apply(child, read)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${child.id}: could not read the subagent's record: ${(error as Error).message}`,
      )
    }
  }

  apply(child: Live, read: SubagentRecord): void {
    if (child.closing || child.removing || this.host.live.get(child.id) !== child) return
    const { subagent, speed } = child.thread.session
    const changes: Partial<SessionView> = {}
    if (subagent && read.effort && read.effort !== subagent.effort) {
      changes.subagent = { ...subagent, effort: read.effort }
    }
    if (read.speed && !isDeepStrictEqual(read.speed, speed)) changes.speed = read.speed
    if (Object.keys(changes).length > 0) this.host.update(child, changes)
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}
