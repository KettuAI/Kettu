// What open sessions do when the skills and servers they would start with change: an ordinary one
// is told and offers a restart, while a Bot's, and one whose project turned a skill on or off, take
// them with their next message by themselves.

import type { AgentId, SessionView } from '@shared/thread'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionRecord } from '../storage'

const BOT_TOOLS_CHANGED_REASON = 'Bot tools changed'
const PROJECT_SKILLS_CHANGED_REASON = 'project skills changed'

export interface LibraryChangesHost {
  readonly deps: SessionManagerDeps
  readonly live: ReadonlyMap<string, Live>
  recordOf(sessionId: string): SessionRecord
  /** The Bot session a session belongs to, itself or one it was started from. */
  botAbove(record: SessionRecord): SessionRecord | null
  update(live: Live, changes: Partial<SessionView>): void
  restartRefusal(agentId: AgentId): string | null
  canReopen(live: Live): boolean
  holdReason(live: Live): string | null
  release(live: Live, why: string): void
  refreshRelease(live: Live): void
  dropPrepared(live: Live): Promise<void>
  forgetCommands(agentId: AgentId): void
}

export class LibraryChanges {
  constructor(private readonly host: LibraryChangesHost) {}

  /**
   * The library, a sign-in or a Bot's list changed: each open session does what is its way.
   * `switched` tells the ones whose project's switches gave them other skills.
   */
  changed(switched?: (record: SessionRecord) => boolean): void {
    const mcp = this.host.deps.mcp
    for (const live of [...this.host.live.values()]) {
      if (this.host.botAbove(live.record)) this.renew(live, BOT_TOOLS_CHANGED_REASON)
      else if (!switched?.(live.record) || !this.renew(live, PROJECT_SKILLS_CHANGED_REASON)) {
        this.hint(live)
      }
    }
    if (!mcp?.libraryPrint) return
    for (const live of this.host.live.values()) {
      if (live.prepared || !live.libraryPrint || !live.connection) continue
      if (this.host.botAbove(live.record)) continue
      const before = live.libraryPrint
      const now = mcp.libraryPrint(live.record)
      const changed = Object.keys(now).filter((name) => before[name] !== now[name])
      const shown = live.thread.session.mcpChanged ?? []
      if (changed.join('\0') !== shown.join('\0')) this.host.update(live, { mcpChanged: changed })
    }
  }

  /**
   * A session whose agent started with another set lets go of it, now when it is idle and otherwise
   * once its turn ends, so the next message goes to one that has the set as it is. False when it
   * has that already, or cannot come back.
   */
  private renew(live: Live, reason: string): boolean {
    const attached = live.extensionPrint
    if (!attached || live.record.origin === 'subagent') return false
    if (this.host.deps.mcp?.extensionPrint?.(live.record) === attached) {
      // Changed back before the agent was let go.
      if (live.releaseAfterIdle === reason) live.releaseAfterIdle = null
      return false
    }
    this.host.forgetCommands(live.record.agentId)
    if (live.prepared) {
      void this.host.dropPrepared(live).catch(() => {})
      return true
    }
    if (!live.saved || live.closing || !live.connection || !this.host.canReopen(live)) return false
    if (this.host.holdReason(live) === null) {
      live.releaseAfterIdle = null
      this.host.release(live, reason)
    } else {
      live.releaseAfterIdle ??= reason
      this.host.refreshRelease(live)
    }
    return true
  }

  /** Offers a restart while the agent runs with other extensions than it would start with now. */
  private hint(live: Live): void {
    const attached = live.extensionPrint
    if (live.prepared || live.record.origin === 'subagent' || !live.connection || !attached) return
    const now = this.host.deps.mcp?.extensionPrint?.(live.record)
    const shown =
      live.releaseAfterIdle !== PROJECT_SKILLS_CHANGED_REASON &&
      now !== undefined &&
      now !== attached &&
      now !== live.restartHintDismissed &&
      this.host.restartRefusal(live.record.agentId) === null
    if (shown !== (live.thread.session.restartHint === true)) {
      this.host.update(live, { restartHint: shown })
    }
  }

  clearHint(live: Live): void {
    if (live.thread.session.restartHint) this.host.update(live, { restartHint: false })
  }

  /** The user goes on with the old extensions: this change is not mentioned again. */
  dismissHint(sessionId: string): void {
    const live = this.host.live.get(sessionId)
    if (!live) return void this.host.recordOf(sessionId)
    live.restartHintDismissed = this.host.deps.mcp?.extensionPrint?.(live.record)
    this.clearHint(live)
  }
}
