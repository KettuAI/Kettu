// What the next start needs of the sessions at work: which turns the end of the app cut off, and
// the message of each its agent had not got. A message is on disk before it goes to the agent, and
// noted again right before it goes, so after a restart it is sent as it is or never twice.

import type { FromSession, QueuedPrompt, UserContent } from '@shared/thread'
import type { JsonFile, SessionRecord, SessionsFile } from '../storage'
import type { Live, Turn } from './live'
import type { HeldMessage, RunningSessionSnapshot, RunningSessionsFile } from './running-file'
import { promptAttachmentIds } from './prompt-queue'
import { mayShareTurn } from './outside-turns'
import { agentAddedNothing } from './thread-activity'
import { agentValues } from './config-values'
import { settingsKey } from './kept-settings'
import { backInLine } from './step-messages'
import { turnIsQuietWhileWaiting } from './turn-end-attention'

const UNSURE_NOTE =
  'The last message may not have reached you before that. If the conversation so far lacks it, it follows here and is yours to work on. If you already have it, ignore this copy and do nothing twice.'

const EARLIER_NOTE =
  'Kettu was restarted while the message below was worked on, and it may not have reached you. If the conversation so far has it already, ignore this copy and do nothing twice. A newer message follows it.'

export interface RunningTurnsHost {
  readonly live: ReadonlyMap<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly file: JsonFile<SessionsFile>
  readonly running: JsonFile<RunningSessionsFile> | undefined
  readonly heartbeatMs: number
  now(): number
  stopped(): boolean
  /** Whether the last run's snapshot still waits to be read. */
  unread(): boolean
  active(): RunningSessionSnapshot[]
  /** Drops an entry and all after it from the thread, stored too. */
  cutThread(live: Live, entryId: string): void
  /** Takes an item off the session's queue. */
  unlist(live: Live, item: QueuedPrompt): void
  /** Saves the attachments' records at once. */
  saveAttachments(): Promise<void>
  /** Takes a session the index does not have yet. */
  add(record: SessionRecord): void
}

/** Kettu's own words to go on, which are written anew after another restart. */
function isResume(from: FromSession | undefined): boolean {
  return from?.event?.kind === 'resumed'
}

function openingOf(live: Live, turn: Turn) {
  const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
  return entry?.kind === 'user' ? entry : undefined
}

export class RunningTurns {
  /** The index lacks what was put back, so the last run's snapshot must stay on disk. */
  private unindexed = false
  /** The newest snapshot, held back while `unindexed`. */
  private heldBack: RunningSessionsFile | null = null
  private last: { gracefulShutdown: boolean; key: string } | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null
  /** The shared app's message each session was at work on when the app ended. */
  private readonly cut = new Map<string, string>()
  /** Sessions whose agent had answered in the turn the end of the app cut off. */
  private readonly further = new Set<string>()
  /** How each session's next turn may run, as last written. */
  private readonly settings = new WeakMap<Live, string>()
  private settingsWritten: Promise<unknown> = Promise.resolve()

  /** What the Bots ask of it. */
  readonly forBots = {
    messageState: (sessionId: string, id: string) => this.stateOf(sessionId, id),
    messagesKept: () => this.kept(),
    gotFurther: (sessionId: string) => this.further.has(sessionId),
  }

  constructor(private readonly host: RunningTurnsHost) {}

  /**
   * Writes down every session at work, so that the next start can tell what a restart or a crash
   * cut off.
   */
  sync(options: { gracefulShutdown?: boolean; force?: boolean } = {}): void {
    const { running } = this.host
    if (!running) return
    const gracefulShutdown = options.gracefulShutdown === true
    if (this.host.stopped() && !gracefulShutdown) return
    if (this.host.unread()) return
    const sessions = this.host.active().map((item) => {
      const live = this.host.live.get(item.sessionId)
      return live ? { ...item, ...this.heldBy(live, gracefulShutdown) } : item
    })
    for (const live of this.host.live.values()) {
      const starting = this.startingOf(live)
      if (starting) sessions.push(starting)
    }
    if (gracefulShutdown || sessions.length === 0) this.stopHeartbeat()
    else if (this.heartbeat === null && this.host.heartbeatMs > 0) {
      this.heartbeat = setInterval(() => this.sync({ force: true }), this.host.heartbeatMs)
      this.heartbeat.unref?.()
    }
    const key = JSON.stringify(
      sessions.map((item) => [
        item.sessionId,
        item.waitingForUser,
        item.waitingBackground === true,
        item.scheduled === true,
        item.quietWhileWaiting === true,
        item.origin,
        item.parentId,
        item.message?.entryId,
        item.message?.giving,
        item.took,
        item.unread?.map(({ entryId }) => entryId),
        item.channelMessage,
        item.starting?.config,
      ]),
    )
    const last = this.last
    this.last = { gracefulShutdown, key }
    if (!options.force && !gracefulShutdown) {
      if (last?.gracefulShutdown === gracefulShutdown && last.key === key) return
      if (last === null && sessions.length === 0) return
    }
    // A message is worth nothing without what it refers to.
    if (
      sessions.some(
        ({ message }) =>
          message &&
          [message, ...(message.batch ?? [])].some(
            ({ item }) => promptAttachmentIds(item).length > 0,
          ),
      )
    ) {
      void this.host.saveAttachments()
    }
    const file = { version: 1 as const, updatedAt: this.host.now(), gracefulShutdown, sessions }
    if (this.unindexed) this.heldBack = file
    else running.save(file)
  }

  stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
  }

  /** Nothing ran before this start, and nothing does yet. */
  noneYet(): void {
    this.last = { gracefulShutdown: false, key: '[]' }
  }

  private heldBy(live: Live, quits: boolean): Partial<RunningSessionSnapshot> {
    const { turn } = live
    if (!turn || turn.ended) {
      // A quit puts it in the session's queue.
      const first = quits ? null : (live.first ?? live.heldFirst)
      return first ? { message: this.firstOf(live, first) } : {}
    }
    const entry = openingOf(live, turn)
    const channelMessage = entry?.from?.channelMessage
    const held = !turn.byAgent && turn.autoCompact === undefined && turn.handover !== 'given'
    const quietWhileWaiting = turnIsQuietWhileWaiting(live.thread, turn)
    return {
      ...(quietWhileWaiting ? { quietWhileWaiting: true } : {}),
      ...(turn.took ? { took: turn.took } : {}),
      ...(turn.unread?.length ? { unread: turn.unread } : {}),
      ...(channelMessage ? { channelMessage } : {}),
      ...(held && entry
        ? {
            message: {
              item: {
                id: entry.id,
                content: turn.content,
                at: entry.at ?? turn.startedAt,
                ...(entry.from ? { from: entry.from } : {}),
                ...(entry.device ? { device: entry.device } : {}),
                ...(entry.approval ? { approval: entry.approval } : {}),
                ...(entry.kettu ? { kettu: entry.kettu } : {}),
                ...(entry.channel ? { channel: entry.channel } : {}),
                ...(turn.interSession ? { interSessionKind: turn.interSession } : {}),
              },
              entryId: entry.id,
              ...(turn.handover === 'giving' ? { giving: true as const } : {}),
              ...(live.botTurn ? { botTurn: true as const } : {}),
              // A shared app's message waits where its channel's next one finds it.
              ...(turn.batch && !channelMessage ? { batch: turn.batch } : {}),
            },
          }
        : {}),
    }
  }

  private firstOf(live: Live, first: NonNullable<Live['first']>): HeldMessage {
    const { content, entryId, from, device, kettu } = first
    const at = live.record.createdAt
    return {
      item: {
        id: entryId,
        content,
        at,
        ...(from ? { from } : {}),
        ...(device ? { device } : {}),
        ...(kettu ? { kettu } : {}),
      },
      entryId,
    }
  }

  /** The user's own new session, which the index gets only once its agent has started. */
  private startingOf(live: Live): RunningSessionSnapshot | null {
    const { first, record } = live
    if (live.saved || live.prepared || live.closing || live.removing || !first?.user) return null
    if (record.origin !== 'user') return null
    const config = agentValues(live.thread.session.config)
    return {
      sessionId: live.id,
      startedAt: record.createdAt,
      waitingForUser: false,
      origin: record.origin,
      message: this.firstOf(live, first),
      starting: {
        ...record,
        title: live.thread.session.title,
        config: { ...config, ...live.startValues },
      },
    }
  }

  /** Notes on disk that the turn's message goes to the agent now. */
  async give(live: Live, turn: Turn): Promise<void> {
    if (turn.byAgent || turn.handover !== undefined) return
    turn.handover = 'giving'
    const { running, file, stopped } = this.host
    if (!running || stopped()) return
    this.sync()
    // Lets the snapshot go to disk as well.
    if (this.unindexed) await file.flushWritten()
    const isFirst = live.thread.order.find((id) => live.thread.byId[id]?.kind === 'user')
    await Promise.all([
      running.flushWritten(),
      // The session itself may be new to the index.
      isFirst === turn.entryId ? file.flushWritten() : this.settingsWritten,
    ])
  }

  /** Writes a change of how a session may run at once, so work cut off goes on no other way. */
  keepSettings(live: Live, before: string): void {
    const now = settingsKey(live.record)
    if ((this.settings.get(live) ?? before) === now) return
    this.settings.set(live, now)
    this.settingsWritten = this.host.file.flushWritten()
  }

  /** The agent answers, so it has the message. */
  given(turn: Turn): void {
    if (turn.handover !== 'giving') return
    turn.handover = 'given'
    this.sync()
  }

  /** Resolves once a message the session took is on disk, with what it refers to. */
  async kept(): Promise<void> {
    const { running, file } = this.host
    await Promise.all([running?.flushWritten(), file.flushWritten(), this.host.saveAttachments()])
  }

  /**
   * Puts back in each session what the end of the app kept from its agent, and tells whether that
   * changed a record, which `indexed` has to follow.
   */
  restore(previous: RunningSessionsFile | null): boolean {
    let changed = false
    for (const item of previous?.sessions ?? []) {
      const { message, took, unread, starting, channelMessage, quietWhileWaiting, sessionId } = item
      if (starting && !this.host.records.has(sessionId)) this.host.add(starting)
      const record = this.host.records.get(sessionId)
      if (!record) continue
      if (starting || channelMessage || took || unread || message || quietWhileWaiting) {
        changed = true
      }
      if (quietWhileWaiting) record.interruptedQuietWhileWaiting = true
      if (channelMessage) {
        record.channelMessage = channelMessage
        this.cut.set(sessionId, channelMessage)
      }
      if (took) dropItems(record, (queued) => took.includes(queued.id))
      if (unread) {
        const back = unread.map((held) => ({ ...held.item, steeredEntry: held.entryId }))
        record.pendingInterSession = backInLine(record.pendingInterSession ?? [], back)
      }
      if (message) this.putBack(record, message)
      else this.further.add(sessionId)
    }
    return changed
  }

  /**
   * Writes the index once. No snapshot replaces the last run's before the index is on disk: until
   * then only that one has the messages put back, and a failed write is tried again.
   */
  async indexed(): Promise<void> {
    const { file } = this.host
    this.unindexed = true
    if (await file.flushWritten()) {
      this.release()
      return
    }
    const off = file.onWrite(({ ok }) => {
      if (!ok) return
      off()
      this.release()
    })
  }

  private release(): void {
    this.unindexed = false
    if (this.heldBack) this.host.running?.save(this.heldBack)
    this.heldBack = null
  }

  private putBack(record: SessionRecord, message: HeldMessage): void {
    const { item, giving, botTurn, batch } = message
    if (isResume(item.from)) {
      // Past Kettu's own words comes the message those were not sure of.
      const unsure = item.content.slice(2)
      if (unsure.length > 0) record.unsureMessage = unsure
      return
    }
    if (giving) {
      if (botTurn) return
      record.unsureMessage = item.content
      if (item.from) record.unsureFrom = item.from
      else delete record.unsureFrom
      return
    }
    const back = (batch ?? [message]).map((held): QueuedPrompt => ({
      ...held.item,
      unsentEntry: held.entryId,
    }))
    dropItems(record, (queued) =>
      back.some(({ id, unsentEntry }) => queued.id === id || queued.unsentEntry === unsentEntry),
    )
    // A report that went alone is no message of the user's either.
    if (botTurn || batch || (isReport(item) && !item.from?.channelMessage)) {
      record.pendingInterSession = [...back, ...(record.pendingInterSession ?? [])]
    } else record.queue = [...back, ...(record.queue ?? [])]
  }

  /** Whether reports that wait again may still have entries in the stored thread. */
  takesBack(record: SessionRecord): boolean {
    return (
      record.pendingInterSession?.some(
        (item) => item.steeredEntry || (item.unsentEntry && isReport(item)),
      ) === true
    )
  }

  /** Takes messages that wait again out of the thread they were in. */
  takeBack(live: Live): void {
    const items = waitingAgain(live.record)
    const back = new Set(items.map(entryOf))
    for (const id of items.map(entryOf)) {
      if (!id || !agentAddedNothing(live.thread, id)) continue
      const { order, byId } = live.thread
      const later = order.slice(order.indexOf(id) + 1)
      if (later.some((other) => byId[other]?.kind === 'user' && !back.has(other))) continue
      this.host.cutThread(live, id)
    }
  }

  /**
   * What goes to the agent of a session that was cut off, with the message it may lack: Kettu's
   * words to go on, or the next message in a shared app's thread whose work had stopped.
   */
  resumeWith(live: Live, content: UserContent[], from: FromSession | undefined): UserContent[] {
    const { record } = live
    const resumes = isResume(from)
    if (!resumes && !(record.interrupted && from?.channelMessage)) return content
    const unsure = record.unsureMessage
    if (resumes) {
      return unsure ? [...content, { type: 'text', text: UNSURE_NOTE }, ...unsure] : content
    }
    const { queue } = live.thread.session
    const unsent = queue.find((item) => item.unsentEntry !== undefined)
    const by = unsent?.from ?? record.unsureFrom
    // What someone else asked for does not run at this sender's level.
    if (!by || !mayShareTurn(record, { from: by }, { from })) return content
    if (unsent) {
      this.host.unlist(live, unsent)
      return [...unsent.content, ...content]
    }
    return unsure ? [{ type: 'text', text: EARLIER_NOTE }, ...unsure, ...content] : content
  }

  /** The message to send in place of asking the agent to go on. */
  unsentOf(live: Live, from: FromSession | undefined): QueuedPrompt | undefined {
    if (!isResume(from)) return undefined
    return live.thread.session.queue.find((item) => item.unsentEntry !== undefined)
  }

  /**
   * What became of a shared app's message in a session: `cut` while the end of the app left it
   * unfinished there, `taken` when the session is past it, null when it never got there.
   */
  stateOf(sessionId: string, id: string): 'cut' | 'taken' | null {
    if (this.cut.get(sessionId) === id) return 'cut'
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record) return null
    const waits = [...(record.queue ?? []), ...(record.pendingInterSession ?? [])]
    if (waits.some((item) => item.from?.channelMessage === id)) return 'cut'
    return record.channelMessage === id ? 'taken' : null
  }
}

function waitingAgain(record: SessionRecord): QueuedPrompt[] {
  // In the user's queue it may also be a first message whose entry stays, with a notice.
  return [...(record.queue ?? []), ...(record.pendingInterSession ?? [])].filter(
    (item) => item.steeredEntry || (item.unsentEntry && (record.interrupted || isReport(item))),
  )
}

/** The entry a message that waits again had in the thread. */
const entryOf = (item: QueuedPrompt): string | undefined => item.unsentEntry ?? item.steeredEntry

/** Whether a sub-session's end is what the message tells. */
function isReport(item: QueuedPrompt): boolean {
  return item.from?.ended !== undefined
}

function dropItems(record: SessionRecord, drops: (item: QueuedPrompt) => boolean): void {
  for (const key of ['queue', 'pendingInterSession'] as const) {
    const left = record[key]?.filter((item) => !drops(item))
    if (left && left.length > 0) record[key] = left
    else delete record[key]
  }
}
