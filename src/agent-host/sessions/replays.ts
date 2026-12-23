import {
  threadEntries,
  type Patch,
  type SessionStatus,
  type SessionView,
  type ThreadEntry,
} from '@shared/thread'
import type { AgentConnection, SessionSetup } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { raceAbort } from '../race-abort'
import { newTurnScope } from '../session-updates'
import type { SessionRecord } from '../storage'
import { restoredOrigins, type StoredOrigin } from '../threads/origins'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

/** How long a stopped replay is waited for before what stopped it goes on. */
const LEAVE_MS = 2_000

/** What a replay may change of a session's view, which one that did not finish puts back. */
const REPLAYED_VIEW = [
  'title',
  'updatedAt',
  'config',
  'commands',
  'usage',
  'context',
  'lastRequest',
  'turnCache',
] as const satisfies readonly (keyof SessionView)[]

/** The session was closed, archived, deleted or stopped while its history came in. */
export class ReplayStopped extends HostError {
  constructor() {
    super('busy', t('session.busy', { status: t('session.status.starting') }))
  }
}

/** Whoever only looks at a session whose replay was stopped is shown it as it is. */
export function unlessStopped(error: unknown): null {
  if (error instanceof ReplayStopped) return null
  throw error
}

/** A thread as it was before a replay. */
export interface BeforeReplay {
  entries: ThreadEntry[]
  view: SessionView
  titleSource: SessionRecord['titleSource']
}

interface Running {
  abort: AbortController
  ended: Promise<void>
}

/** What it needs of the session manager. */
export interface ReplaysHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly missing: Set<string>
  harnessIsAgy(live: Live): boolean
  /** Whether the session, or one above it, is being closed, archived or deleted. */
  tornDown(sessionId: string): boolean
  subagents(sessionId: string): SessionRecord[]
  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live
  attach(live: Live, connection: AgentConnection): void
  emit(live: Live, patches: readonly Patch[]): void
  update(live: Live, changes: Partial<SessionView>): void
  noteId(live: Live, entryId: string): void
  normalizeReplayedEntry(live: Live, entry: ThreadEntry): ThreadEntry
  closeOpenEntries(live: Live): void
  endBackground(live: Live): void
  persist(live: Live): void
  writeIndexNow(): void
  touch(sessionId: string): void
  checkpoint(live: Live): void
  syncRunningSnapshot(): void
  unloadSoon(child: Live): void
  dropLive(live: Live): void
  forget(sessionId: string): void
}

/**
 * Replays of agents' histories into threads. Per entry a replay only builds the thread: the
 * summary, the index and the subagents' own go out once, as it ends. One that is stopped or fails
 * leaves the thread as it was before.
 */
export class Replays {
  private readonly running = new Map<Live, Running>()
  /** Loads that were stopped, by the agent's session, until the agent is done with them. */
  private readonly leaving = new Map<string, Promise<void>>()
  private readonly stopped = new WeakSet<Live>()
  /** Sessions whose records a replay changed, stored once it ends. */
  private readonly owed = new WeakSet<Live>()

  constructor(private readonly host: ReplaysHost) {}

  /** A replay begins: `signal` aborts once it is to stop, and `end` says that it is over. */
  begin(live: Live): { signal: AbortSignal; end: () => void } {
    const abort = new AbortController()
    let finish!: () => void
    const ended = new Promise<void>((resolve) => (finish = resolve))
    const running = { abort, ended }
    this.running.set(live, running)
    if (this.host.tornDown(live.id)) this.abort(live, running)
    return {
      signal: abort.signal,
      end: () => {
        if (this.running.get(live) === running) this.running.delete(live)
        finish()
      },
    }
  }

  /** Stops the replays into these sessions; null when there are none, else settles as they ended. */
  stop(sessionIds: readonly string[]): Promise<unknown> | null {
    const ends: Promise<unknown>[] = []
    for (const [live, running] of this.running) {
      if (!sessionIds.includes(live.id)) continue
      this.abort(live, running)
      ends.push(running.ended.then(() => live.opening))
    }
    return ends.length > 0 ? Promise.all(ends) : null
  }

  private abort(live: Live, { abort }: Running): void {
    this.stopped.add(live)
    if (!abort.signal.aborted) abort.abort(new ReplayStopped())
  }

  /** Refuses to go on with a session whose replay was stopped, as its thread may lack history. */
  refuseStopped(live: Live): void {
    if (this.stopped.has(live)) throw new ReplayStopped()
  }

  /** The session's record changed; while its history comes in, it is stored at the end. */
  record(live: Live): void {
    if (live.replaying) this.owed.add(live)
    else this.host.persist(live)
  }

  /** Has the agent load the session, its history replacing the thread. */
  async load(
    live: Live,
    connection: AgentConnection,
    kept: readonly StoredOrigin[],
    closes: boolean,
    run: (signal: AbortSignal) => Promise<SessionSetup>,
  ): Promise<SessionSetup> {
    const key = `${live.record.agentId}\0${live.record.acpSessionId}`
    const { signal, end } = this.begin(live)
    try {
      // The agent may still be sending a load that was stopped, which must not go into this one.
      const left = this.leaving.get(key)
      if (left) await raceAbort(left, signal)
      signal.throwIfAborted()
      const before = this.remember(live)
      this.prepare(live, connection)
      const loading = run(signal)
      try {
        const setup = await raceAbort(loading, signal)
        // A detached OMP fallback did not complete a live replay, so its thread is not checked.
        this.finish(live, !setup.modelFallback?.detached, kept)
        return setup
      } catch (error) {
        this.abandon(live, before)
        if (signal.aborted) await this.leave(key, live, connection, loading, closes)
        throw error
      }
    } finally {
      end()
    }
  }

  /** Lets go of a stopped load: the agent closes the session once it is done loading it. */
  private async leave(
    key: string,
    live: Live,
    connection: AgentConnection,
    loading: Promise<unknown>,
    closes: boolean,
  ): Promise<void> {
    const { acpSessionId } = live.record
    connection.unregister(acpSessionId, live.target)
    const left = loading
      .catch(() => {})
      .then(async () => {
        if (closes && !connection.isClosed) await connection.closeSession(acpSessionId)
      })
      .catch((error: unknown) => {
        this.host.deps.diagnostics.log(
          'warn',
          `session/close failed for ${live.id}: ${(error as Error).message}`,
        )
      })
      .finally(() => {
        if (this.leaving.get(key) === left) this.leaving.delete(key)
      })
    this.leaving.set(key, left)
    let timer: NodeJS.Timeout | undefined
    const enough = new Promise<void>((resolve) => (timer = setTimeout(resolve, LEAVE_MS)))
    await Promise.race([left, enough])
    clearTimeout(timer)
  }

  remember(live: Live): BeforeReplay {
    return {
      entries: threadEntries(live.thread),
      view: { ...live.thread.session },
      titleSource: live.record.titleSource,
    }
  }

  /** Resets the parent's thread and every known subagent below it for a replay. */
  prepare(live: Live, connection: AgentConnection): void {
    const { host } = this
    host.endBackground(live)
    live.replaying = true
    live.partial = false
    live.emptyReplay = false
    live.scope = newTurnScope()
    host.emit(live, [{ op: 'thread.reset' }])
    const isAgy = host.harnessIsAgy(live)
    for (const record of host.subagents(live.id)) {
      const existing = host.live.get(record.id)
      // agy 全量回放不再把已完成的历史子代理强行灌回内存或清空其既有缓存，仅处理当前已在内存中的子代理。
      if (isAgy && !existing) continue
      const child = existing ?? host.makeLive(record, host.records.has(record.id), 'starting')
      child.replaying = true
      child.mentioned = false
      child.scope = newTurnScope()
      if (!isAgy) host.emit(child, [{ op: 'thread.reset' }])
      host.attach(child, connection)
    }
  }

  /**
   * After a replay, its messages get back the origins Kettu kept for them, and children it did not
   * mention are marked missing. After one that is not `whole`, every child goes back to the index,
   * to come back with the next attempt.
   */
  finish(live: Live, whole: boolean, kept: readonly StoredOrigin[]): void {
    const { host } = this
    live.replaying = false
    live.partial = !whole
    const origins = kept.length > 0 ? [...restoredOrigins(threadEntries(live.thread), kept)] : []
    if (origins.length > 0) {
      host.emit(
        live,
        origins.map(([id, changes]) => ({ op: 'entry.update', id, changes })),
      )
    }
    this.restoreKept(live)
    if (whole) host.closeOpenEntries(live)
    if (whole && live.thread.order.length === 0) {
      live.emptyReplay = true
      host.deps.diagnostics.log(
        'warn',
        `Replay of ${live.record.agentId} session ${live.id} (${live.record.acpSessionId}) returned 0 entries; skipping empty thread cache`,
      )
    }
    this.settle(live, whole)
  }

  /** A replay that was stopped or failed: the thread is again as `before`, and nothing is stored. */
  abandon(live: Live, before: BeforeReplay): void {
    const { host } = this
    live.replaying = false
    live.partial = true
    if (live.thread.order.length > 0) host.emit(live, [{ op: 'thread.reset' }])
    live.keeper = null
    live.replayWorkflowResults = null
    live.replayPlanItems = null
    if (before.entries.length > 0) {
      for (const entry of before.entries) host.noteId(live, entry.id)
      host.emit(
        live,
        before.entries.map((entry) => ({ op: 'entry.add', entry })),
      )
    }
    const now = live.thread.session
    if (REPLAYED_VIEW.some((key) => now[key] !== before.view[key])) {
      host.update(live, Object.fromEntries(REPLAYED_VIEW.map((key) => [key, before.view[key]])))
    }
    if (before.titleSource === undefined) delete live.record.titleSource
    else live.record.titleSource = before.titleSource
    this.settle(live, false)
  }

  /** Sends and stores once what a replay left for its end, and settles its subagents. */
  private settle(live: Live, whole: boolean): void {
    const { host } = this
    if (this.owed.delete(live)) host.persist(live)
    const isAgy = host.harnessIsAgy(live)
    const children = host.subagents(live.id)
    for (const record of children) {
      const child = host.live.get(record.id)
      if (!child) continue
      child.replaying = false
      this.restoreKept(child)
      if (this.owed.delete(child)) host.persist(child)
      if (whole && child.mentioned) {
        host.closeOpenEntries(child)
        if (child.thread.session.status === 'starting') host.update(child, { status: 'ready' })
        host.touch(child.id)
        host.checkpoint(child)
        // 回放结束后，所有 harness 已结束且无人观看的子代理立即排期从宿主内存卸载。
        host.unloadSoon(child)
        continue
      }
      if (whole && !isAgy) host.missing.add(child.id)
      host.dropLive(child)
      if (host.records.has(child.id)) host.touch(child.id)
      else host.forget(child.id)
    }
    if (children.length > 0) host.writeIndexNow()
    host.syncRunningSnapshot()
  }

  /** A replay ended: the kept entries it never came back to go at its end. */
  private restoreKept(live: Live): void {
    const { keeper } = live
    live.replayWorkflowResults = null
    live.replayPlanItems = null
    if (!keeper) return
    live.keeper = null
    this.host.emit(
      live,
      keeper.rest().map((entry) => ({
        op: 'entry.add',
        entry: this.host.normalizeReplayedEntry(live, entry),
      })),
    )
  }
}
