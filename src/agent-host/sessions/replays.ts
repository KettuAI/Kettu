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
import {
  cardsOver,
  joinScopes,
  OwnChanges,
  recordBefore,
  restoreRecord,
  restoreState,
  setActivityAside,
  subagentBefore,
  waitingCards,
  withArrived,
  withOwnChanges,
  type SubagentBefore,
} from './replay-restore'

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

/** What the replay of its parent may change of a subagent's view, beside what it sends itself. */
const SUBAGENT_VIEW = [
  'title',
  'status',
  'error',
  'subagent',
  'updatedAt',
] as const satisfies readonly (keyof SessionView)[]

/** The work beside a turn, which goes on when only the replay failed. */
const BACKGROUND_VIEW = [
  'background',
  'waitingBackground',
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

/** A thread as it was before a replay, and the subagents below it. */
export interface BeforeReplay {
  entries: ThreadEntry[]
  view: SessionView
  titleSource: SessionRecord['titleSource']
  cards: Set<string>
  work: Pick<Live, 'scope' | 'background' | 'backgroundListed' | 'scheduled' | 'scheduledRecurring'>
  /** Every subagent there was, by its id: `live` for one in memory. */
  subagents: Map<string, { record: RecordBefore; missing: boolean; live: SubagentBefore | null }>
}

type RecordBefore = ReturnType<typeof recordBefore>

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
  unloadLater(child: Live): void
  /** Settles a subagent whose agent is gone. */
  stopSubagent(child: Live): void
  /** How many requests hold up the session's work. */
  blocking(live: Live): number
  /** Withdraws the requests whose calls the thread shows as over. */
  reconcileRequests(live: Live): void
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
  /** What Kettu itself changes in each thread while a replay goes into it. */
  private readonly own = new WeakMap<Live, OwnChanges>()
  /** Set while what an agent sent is applied, which may be history. */
  private fromAgent = false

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

  /** Applies what an agent sent, whose changes are not Kettu's own. */
  applied(apply: () => void): void {
    const outer = this.fromAgent
    this.fromAgent = true
    try {
      apply()
    } finally {
      this.fromAgent = outer
    }
  }

  /** Notes changes to a thread a replay goes into, unless the agent sent them. */
  note(live: Live, patches: readonly Patch[]): void {
    if (!this.fromAgent) this.own.get(live)?.note(patches)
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
      let loading: Promise<SessionSetup> | undefined
      try {
        this.prepare(live, connection)
        loading = run(signal)
        const setup = await raceAbort(loading, signal)
        // A detached OMP fallback did not complete a live replay, so its thread is not checked.
        this.finish(live, !setup.modelFallback?.detached, kept)
        return setup
      } catch (error) {
        this.abandon(live, before)
        if (signal.aborted && loading) {
          await this.leave(key, live, connection, loading, closes)
        }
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
    // An agent that cannot stop a load goes on sending the subagents' history as well.
    const children = this.host.harnessIsAgy(live) ? [] : this.liveSubagents(live, connection)
    for (const child of children) connection.unregister(child.record.acpSessionId, child.target)
    const left = loading
      .catch(() => {})
      .then(async () => {
        for (const child of children) {
          if (this.host.live.get(child.id) !== child || child.connection !== connection) continue
          if (!child.closing) connection.register(child.record.acpSessionId, child.target)
        }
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

  private liveSubagents(live: Live, connection: AgentConnection): Live[] {
    return this.host.subagents(live.id).flatMap(({ id }) => {
      const child = this.host.live.get(id)
      return child?.connection === connection ? [child] : []
    })
  }

  /** The session and its subagents as they are, which `abandon` puts back. */
  remember(live: Live): BeforeReplay {
    const { host } = this
    const { scope, background, backgroundListed, scheduled, scheduledRecurring } = live
    const subagents: BeforeReplay['subagents'] = new Map()
    for (const record of host.subagents(live.id)) {
      const child = host.live.get(record.id)
      subagents.set(record.id, {
        record: recordBefore(record),
        missing: host.missing.has(record.id),
        live: child ? subagentBefore(child) : null,
      })
    }
    return {
      entries: threadEntries(live.thread),
      view: { ...live.thread.session },
      titleSource: live.record.titleSource,
      cards: waitingCards(live),
      work: { scope, background, backgroundListed, scheduled, scheduledRecurring },
      subagents,
    }
  }

  /** Resets the parent's thread and every known subagent below it for a replay. */
  prepare(live: Live, connection: AgentConnection): void {
    const { host } = this
    host.endBackground(live)
    live.replaying = true
    live.partial = false
    live.emptyReplay = false
    live.historyTo = 0
    live.scope = newTurnScope()
    host.emit(live, [{ op: 'thread.reset' }])
    this.own.set(live, new OwnChanges())
    const isAgy = host.harnessIsAgy(live)
    for (const record of host.subagents(live.id)) {
      const existing = host.live.get(record.id)
      // agy 全量回放不再把已完成的历史子代理强行灌回内存或清空其既有缓存，仅处理当前已在内存中的子代理。
      if (isAgy && !existing) continue
      const child = existing ?? host.makeLive(record, host.records.has(record.id), 'starting')
      child.replaying = true
      child.mentioned = false
      child.historyTo = 0
      child.scope = newTurnScope()
      if (!isAgy) {
        setActivityAside(child)
        host.emit(child, [{ op: 'thread.reset' }])
      }
      this.own.set(child, new OwnChanges())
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
    this.own.delete(live)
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
    live.historyTo = live.nextPos
    if (whole) {
      host.reconcileRequests(live)
      host.closeOpenEntries(live)
    }
    if (whole && live.thread.order.length === 0) {
      live.emptyReplay = true
      host.deps.diagnostics.log(
        'warn',
        `Replay of ${live.record.agentId} session ${live.id} (${live.record.acpSessionId}) returned 0 entries; skipping empty thread cache`,
      )
    }
    this.settle(live, whole)
  }

  /**
   * A replay that was stopped or failed: the thread and the subagents there were are again as
   * `before`, with what really happened since, and the subagents the replay brought go.
   */
  abandon(live: Live, before: BeforeReplay): void {
    const { host } = this
    const own = this.own.get(live)
    this.own.delete(live)
    const { entries, added } = withOwnChanges(
      before.entries,
      live.thread.byId,
      own,
      cardsOver(before.cards, live),
    )
    this.refill(live, [...entries, ...added])
    live.replaying = false
    live.partial = true
    const scope = joinScopes(before.work.scope, live.scope, live)
    const view = { ...before.view, ...own?.view }
    if (live.connection) {
      Object.assign(live, before.work, { scope })
      this.restoreView(live, view, [...REPLAYED_VIEW, ...BACKGROUND_VIEW])
    } else {
      // The agent exited meanwhile, and what it ran ended with it.
      live.scope = scope
      this.restoreView(live, view, REPLAYED_VIEW)
      host.closeOpenEntries(live)
    }
    if (!own || !('title' in own.view)) {
      if (before.titleSource === undefined) delete live.record.titleSource
      else live.record.titleSource = before.titleSource
    }
    if (this.owed.delete(live)) host.persist(live)
    const children = host.subagents(live.id)
    for (const { id } of children) this.abandonSubagent(id, before)
    if (host.live.get(live.id) === live) {
      host.reconcileRequests(live)
      host.touch(live.id)
    }
    if (children.length > 0) host.writeIndexNow()
    host.syncRunningSnapshot()
  }

  private abandonSubagent(id: string, before: BeforeReplay): void {
    const { host } = this
    const child = host.live.get(id)
    const known = before.subagents.get(id)
    if (known?.missing) host.missing.add(id)
    if (child && known?.live?.live === child) {
      this.restoreSubagent(child, known.live)
      return
    }
    if (child) {
      this.own.delete(child)
      this.owed.delete(child)
      child.replaying = false
      if (known) restoreRecord(child.record, known.record)
      host.dropLive(child)
    }
    if (!known) host.forget(id)
    else if (child) host.touch(id)
  }

  /** A subagent there was: its thread, requests and state again, still attached and watched. */
  private restoreSubagent(child: Live, before: SubagentBefore): void {
    const { host } = this
    const own = this.own.get(child)
    this.own.delete(child)
    // agy's history never went into the subagents it had: all their threads got since is new.
    const reset = !host.harnessIsAgy(child)
    if (reset) {
      const { entries, changed, added } = withArrived(
        withOwnChanges(before.entries, child.thread.byId, own, cardsOver(before.cards, child)),
        threadEntries(child.thread),
        before,
        own,
      )
      this.refill(child, entries)
      const since = child.scope
      restoreState(child, before, changed)
      if (added.length > 0) host.emit(child, entryAdds(added))
      // Only now are the entries that came meanwhile there for what they are known by.
      child.scope = joinScopes(before.state.scope, since, child)
    } else {
      child.scope = joinScopes(before.state.scope, child.scope, child)
      child.mentioned = before.state.mentioned
      child.childRunning = before.state.childRunning
      child.childStartedAt = before.state.childStartedAt
    }
    const gone = child.connection === null
    if (gone) {
      child.childRunning = false
      child.childStartedAt = null
    }
    const view = { ...before.view, ...own?.view, status: before.view.status }
    if (gone && own?.view.status) view.status = own.view.status
    if (view.status === 'awaiting_permission' && host.blocking(child) === 0) {
      view.status = child.childRunning ? 'running' : 'ready'
    } else if ((view.status === 'running' || view.status === 'ready') && host.blocking(child) > 0) {
      view.status = 'awaiting_permission'
    }
    this.restoreView(child, view, reset ? [...REPLAYED_VIEW, ...SUBAGENT_VIEW] : SUBAGENT_VIEW)
    child.errorSeen = before.state.errorSeen
    if (reset && !(own && 'lastRequest' in own.view)) {
      child.lastCompletedRequest = before.state.lastCompletedRequest
    }
    restoreRecord(child.record, before.record, own !== undefined && 'title' in own.view)
    child.replaying = false
    if (this.owed.delete(child)) host.persist(child)
    host.reconcileRequests(child)
    // The agent exited meanwhile, which ended the subagent while its thread was empty.
    if (gone) host.stopSubagent(child)
    host.touch(child.id)
    // Their timers may have run out during the replay, which holds both back.
    host.checkpoint(child)
    if (before.unloading) host.unloadLater(child)
  }

  /** Empties a thread and puts these entries in, still as part of the replay. */
  private refill(live: Live, entries: readonly ThreadEntry[]): void {
    const { host } = this
    if (live.thread.order.length > 0) host.emit(live, [{ op: 'thread.reset' }])
    live.keeper = null
    live.replayWorkflowResults = null
    live.replayPlanItems = null
    live.replayCompactions = null
    live.replayUserTurns = 0
    if (entries.length === 0) return
    for (const entry of entries) host.noteId(live, entry.id)
    host.emit(live, entryAdds(entries))
  }

  private restoreView(live: Live, view: SessionView, keys: readonly (keyof SessionView)[]): void {
    const now = live.thread.session
    const changed = keys.filter((key) => now[key] !== view[key])
    if (changed.length === 0) return
    this.host.update(live, Object.fromEntries(changed.map((key) => [key, view[key]])))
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
      this.own.delete(child)
      child.replaying = false
      this.restoreKept(child)
      child.historyTo = child.nextPos
      if (this.owed.delete(child)) host.persist(child)
      if (whole && child.mentioned) {
        host.reconcileRequests(child)
        host.closeOpenEntries(child)
        if (child.thread.session.status === 'starting') host.update(child, { status: 'ready' })
        host.touch(child.id)
        host.checkpoint(child)
        // 回放结束后，所有 harness 已结束且无人观看的子代理立即排期从宿主内存卸载。
        host.unloadSoon(child)
        continue
      }
      if (whole && isAgy && host.records.has(child.id)) {
        // agy may leave out one it still has: it stays until the usual rules let it go, once stored.
        host.touch(child.id)
        host.checkpoint(child)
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
    live.replayCompactions = null
    live.replayUserTurns = 0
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

function entryAdds(entries: readonly ThreadEntry[]): Patch[] {
  return entries.map((entry) => ({ op: 'entry.add', entry }))
}
