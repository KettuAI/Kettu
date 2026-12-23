// Sessions as they change, told to the plugins that listen: a session is made, renamed, archived or
// restored, what it does now, and what its agent writes. The session manager calls this for every
// change, so each call first asks whether anyone listens, which is a lookup, and does nothing else
// when nobody does.

import { isDeepStrictEqual } from 'node:util'
import type { SessionSummary } from '@shared/agent-host'
import type { PluginHookEvent } from '@shared/plugins'
import type { Patch, ThreadState } from '@shared/thread'
import { SessionOutput, type PluginOutputSession, type SessionOutputDeps } from './session-output'

/** How often at most one session's activity is told. */
export const ACTIVITY_EVERY_MS = 400

const CHANGES = [
  'session.activityChanged',
  'session.renamed',
  'session.archived',
  'session.unarchived',
] as const satisfies readonly PluginHookEvent[]

export interface SessionWatchDeps extends SessionOutputDeps {
  wants(event: PluginHookEvent): boolean
  emit(event: PluginHookEvent, session: SessionSummary, payload?: Record<string, unknown>): void
}

interface Told {
  /** What was told last. */
  last: unknown
  /** Set while one was told a moment ago; the session as it is once that is over. */
  timer: ReturnType<typeof setTimeout> | null
  next: SessionSummary | null
}

/** What of a session `session.activityChanged` is about. */
function activityOf(summary: SessionSummary): unknown {
  return [
    summary.status,
    summary.phase ?? null,
    summary.activity ?? null,
    summary.plan ? [summary.plan.done, summary.plan.total, summary.plan.current] : null,
    summary.stillRunning ?? null,
    summary.permissionCount ?? 0,
  ]
}

export class SessionWatch {
  private readonly told = new Map<string, Told>()
  private readonly outputs: SessionOutput

  constructor(private readonly deps: SessionWatchDeps) {
    this.outputs = new SessionOutput(deps)
  }

  wants(event: PluginHookEvent): boolean {
    return this.deps.wants(event)
  }

  /** Whether a plugin hears of anything `changed` finds. */
  wantsChanges(): boolean {
    return CHANGES.some((event) => this.deps.wants(event))
  }

  created(summary: SessionSummary): void {
    this.deps.emit('session.created', summary)
  }

  changed(prev: SessionSummary, next: SessionSummary): void {
    if (prev.title !== next.title) {
      this.deps.emit('session.renamed', next, { previous: prev.title })
    }
    if ((prev.archivedAt === null) !== (next.archivedAt === null)) {
      this.deps.emit(next.archivedAt === null ? 'session.unarchived' : 'session.archived', next)
    }
    if (this.deps.wants('session.activityChanged')) this.activity(prev, next)
  }

  output(session: PluginOutputSession, patch: Patch, thread: ThreadState): void {
    this.outputs.patched(session, patch, thread.byId)
  }

  /** The session's turn is about to be told as ended. */
  settle(sessionId: string): void {
    this.outputs.flush(sessionId)
  }

  removed(sessionId: string): void {
    this.outputs.removed(sessionId)
    const told = this.told.get(sessionId)
    if (told?.timer) clearTimeout(told.timer)
    this.told.delete(sessionId)
  }

  /** Tells the first change at once, and what came of the ones right after it in one more event. */
  private activity(prev: SessionSummary, next: SessionSummary): void {
    const told = this.told.get(next.id)
    if (told) {
      told.next = next
      return
    }
    if (isDeepStrictEqual(activityOf(prev), activityOf(next))) return
    this.tell(next)
  }

  private tell(summary: SessionSummary): void {
    const told: Told = { last: activityOf(summary), timer: null, next: null }
    this.told.set(summary.id, told)
    this.deps.emit('session.activityChanged', summary)
    told.timer = setTimeout(() => {
      this.told.delete(summary.id)
      if (told.next && !isDeepStrictEqual(told.last, activityOf(told.next))) this.tell(told.next)
    }, ACTIVITY_EVERY_MS)
  }
}
