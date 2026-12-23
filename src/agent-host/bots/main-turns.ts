import { WatchedMap, WatchedSet, type MainTurnSlot } from './manager-state'

/** What it needs of the Bot manager. */
export interface MainTurnsHost {
  isRunning(sessionId: string): boolean
  /** Has the runtime state saved soon. */
  changed(): void
}

/**
 * Which hand-off each turn of a Bot's default chat answers, by the chat's session: a chat that was
 * the default when a turn began still answers it after another chat took over.
 */
export class MainTurns {
  private readonly queues: WatchedMap<string, MainTurnSlot[]>
  /** Sessions with a turn running or just sent, which its end settles. */
  private readonly armed: WatchedSet<string>

  constructor(private readonly host: MainTurnsHost) {
    this.queues = new WatchedMap(() => host.changed())
    this.armed = new WatchedSet(() => host.changed())
  }

  has(sessionId: string): boolean {
    return this.queues.has(sessionId)
  }

  active(sessionId: string | null | undefined): MainTurnSlot | null {
    return (sessionId && this.queues.get(sessionId)?.[0]) || null
  }

  /** The hand-off the session's running turn answers, by its ID. */
  handoffOf(sessionId: string | null | undefined): string | null {
    const slot = this.active(sessionId)
    return slot && slot.kind !== 'other' ? slot.handoffId : null
  }

  /** The session with a turn still to answer the hand-off. */
  answering(handoffId: string): string | null {
    for (const [sessionId, slots] of this.queues) {
      if (slots.some((slot) => slot.kind !== 'other' && slot.handoffId === handoffId)) {
        return sessionId
      }
    }
    return null
  }

  arm(sessionId: string): void {
    this.armed.add(sessionId)
  }

  isArmed(sessionId: string): boolean {
    return this.armed.has(sessionId)
  }

  enqueue(sessionId: string, slot: MainTurnSlot): boolean {
    const queue = this.queues.get(sessionId) ?? []
    const running = this.host.isRunning(sessionId)
    if (slot.kind === 'other' && queue.length === 0 && !running) return false
    if (slot.kind !== 'other' && queue.length === 0 && running) queue.push({ kind: 'other' })
    queue.push(slot)
    this.queues.set(sessionId, queue)
    return true
  }

  /** Ends the session's turn: what it answered, null when nothing noted it. */
  end(sessionId: string): MainTurnSlot | null {
    const queue = this.armed.has(sessionId) ? this.queues.get(sessionId) : undefined
    const slot = queue?.shift() ?? null
    if (queue) this.keep(sessionId, queue)
    if (this.queues.has(sessionId)) this.armed.add(sessionId)
    else this.armed.delete(sessionId)
    return slot
  }

  /** Takes back what `enqueue` noted for a message that was not sent. */
  takeBackOther(sessionId: string, pushed: boolean): void {
    const queue = this.queues.get(sessionId)
    if (pushed && queue?.at(-1)?.kind === 'other') {
      queue.pop()
      this.keep(sessionId, queue)
    }
    this.disarmIdle(sessionId)
  }

  /** Forgets up to `count` turns that would only have told of work, except a running one. */
  dropOthers(sessionId: string, count: number): void {
    const queue = this.queues.get(sessionId)
    if (!queue) return
    const first = this.host.isRunning(sessionId) ? 1 : 0
    for (let i = queue.length - 1; i >= first && count > 0; i--) {
      if (queue[i]!.kind !== 'other') continue
      queue.splice(i, 1)
      count--
    }
    this.keep(sessionId, queue)
  }

  removeHandoff(handoffId: string): void {
    for (const [sessionId, queue] of [...this.queues]) {
      const left = queue.filter((slot) => slot.kind === 'other' || slot.handoffId !== handoffId)
      if (left.length < queue.length) this.keep(sessionId, left)
    }
  }

  /** Disarms a session with nothing left to answer and no turn running. */
  disarmIdle(sessionId: string): void {
    if (!this.queues.has(sessionId) && !this.host.isRunning(sessionId)) this.armed.delete(sessionId)
  }

  drop(sessionId: string): void {
    this.queues.delete(sessionId)
    this.armed.delete(sessionId)
  }

  clear(): void {
    this.queues.clear()
    this.armed.clear()
  }

  /** The state as it is saved, by `<bot>::<session>`. */
  snapshot(botIdOf: (sessionId: string) => string | null): {
    mainTurnQueues: Record<string, MainTurnSlot[]>
    mainTurnArmed: string[]
  } {
    const key = (sessionId: string): string[] => {
      const botId = botIdOf(sessionId)
      return botId === null ? [] : [`${botId}::${sessionId}`]
    }
    return {
      mainTurnQueues: Object.fromEntries(
        [...this.queues].flatMap(([id, slots]) => key(id).map((name) => [name, [...slots]])),
      ),
      mainTurnArmed: [...this.armed].flatMap(key),
    }
  }

  /** `sessionOf` reads a saved key, which earlier versions wrote with the Bot's ID alone. */
  restore(
    saved: { mainTurnQueues: Record<string, MainTurnSlot[]>; mainTurnArmed: readonly string[] },
    sessionOf: (botId: string, sessionId: string | undefined) => string | null,
    keeps: (slot: MainTurnSlot) => boolean,
  ): void {
    const read = (key: string): string | null => {
      const [botId, sessionId] = key.split('::')
      return sessionOf(botId!, sessionId)
    }
    for (const [key, slots] of Object.entries(saved.mainTurnQueues)) {
      const sessionId = read(key)
      const kept = slots.filter(keeps)
      if (sessionId !== null && kept.length > 0) this.queues.set(sessionId, kept)
    }
    for (const key of saved.mainTurnArmed) {
      const sessionId = read(key)
      if (sessionId !== null) this.armed.add(sessionId)
    }
  }

  private keep(sessionId: string, queue: MainTurnSlot[]): void {
    if (queue.length === 0) this.queues.delete(sessionId)
    else this.queues.set(sessionId, queue)
  }
}
