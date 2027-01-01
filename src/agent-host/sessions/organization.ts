import { randomUUID } from 'node:crypto'
import type { SessionOrganizationReceipt, SettleRefusal } from '@shared/session-organization'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'

/** What it needs of the session manager. */
export interface SessionOrganizationHost {
  now(): number
  /** The session's record; throws when there is none. */
  recordOf(sessionId: string): SessionRecord
  /** The session's record, or undefined. */
  find(sessionId: string): SessionRecord | undefined
  descendants(sessionId: string): SessionRecord[]
  /** Whether it waits for the user: a permission, a decision, a question or a suggestion card. */
  waiting(record: SessionRecord): boolean
  /**
   * Whether it works now or has work lined up: a turn, background work, a side chat's run, a
   * starting connection, a transition, or prompts queued in memory or on disk.
   */
  busy(record: SessionRecord): boolean
  saveRecord(sessionId: string): void
  /** Whether the session is in the stored list yet; one being prepared is not written there. */
  listed(sessionId: string): boolean
  /** Whether the session list can be written at all. */
  writable(): boolean
  /** Writes the session list now; whether it reached the disk. */
  durable(): Promise<boolean>
}

/** Who asked: a paired device's id, or this for the app's own windows. */
export const LOCAL_CALLER = 'local'

/** How long an undo stays possible, and how many the host keeps at once. */
const UNDO_MS = 10 * 60_000
const UNDO_KEPT = 256

type Placement = Pick<SessionRecord, 'settledAt' | 'pinnedAt' | 'pinScope'>

interface Undo {
  sessionId: string
  /** Who made the change; only they may undo it. */
  caller: string
  /** The revision the change left; an undo holds only while the session still has it. */
  revision: number
  before: Placement
  at: number
}

const placementOf = (record: SessionRecord): Placement => ({
  ...(record.settledAt === undefined ? {} : { settledAt: record.settledAt }),
  ...(record.pinnedAt === undefined ? {} : { pinnedAt: record.pinnedAt }),
  ...(record.pinScope === undefined ? {} : { pinScope: record.pinScope }),
})

function place(record: SessionRecord, placement: Placement): void {
  delete record.settledAt
  delete record.pinnedAt
  delete record.pinScope
  Object.assign(record, placement)
}

const SETTLE_REFUSAL_KEYS = {
  'not-eligible': 'session.settle.notEligible',
  archived: 'session.settle.archived',
  waiting: 'session.settle.waiting',
  running: 'session.settle.running',
} as const satisfies Record<SettleRefusal, string>

/** Only the user's own top-level sessions are settled; side chats and sub-sessions follow theirs. */
const eligible = (record: SessionRecord): boolean =>
  record.parentId === null && record.origin === 'user' && !record.side

function refuse(reason: SettleRefusal): HostError {
  const code = reason === 'not-eligible' ? 'restricted' : 'conflict'
  return new HostError(code, t(SETTLE_REFUSAL_KEYS[reason]), { reason })
}

/**
 * Settles the user's top-level sessions and makes them active again, for the sidebar's status
 * arrangement. Settling never closes, stops or marks a session read; it only folds it away until
 * the user writes to it, or to one of its sub-sessions or side chats, again.
 */
export class SessionOrganization {
  private readonly undos = new Map<string, Undo>()
  /** Each session's settles and undos in flight, which run one after another. */
  private readonly turns = new Map<string, Promise<unknown>>()

  constructor(private readonly host: SessionOrganizationHost) {}

  /** The summary's fields. */
  view(record: SessionRecord): { settledAt: number | null; organizationRevision: number } {
    return {
      settledAt: record.settledAt ?? null,
      organizationRevision: record.organizationRevision ?? 0,
    }
  }

  /**
   * With `expectedRevision`, refused when the session changed since the caller saw it, so a late
   * request from another device never undoes a newer pin or settle. Answers once the change is on
   * disk; one that could not be written is put back and refused.
   */
  settle(
    sessionId: string,
    settled: boolean,
    expectedRevision?: number,
    caller = LOCAL_CALLER,
  ): Promise<SessionOrganizationReceipt> {
    return this.inTurn(sessionId, async () => {
      this.assertWritable()
      const record = this.listedRecord(sessionId)
      const revision = record.organizationRevision ?? 0
      if (expectedRevision !== undefined && revision !== expectedRevision) {
        throw new HostError('conflict', t('session.settle.undoStale'), { reason: 'stale' })
      }
      if (record.archivedAt !== undefined) throw refuse('archived')
      if (!settled) {
        if (record.settledAt === undefined) return this.receipt(record, null)
        const before = placementOf(record)
        delete record.settledAt
        return this.commit(record, before, caller)
      }
      if (!eligible(record)) throw refuse('not-eligible')
      if (record.settledAt !== undefined) return this.receipt(record, null)
      const blocked = this.blocked(record)
      if (blocked) throw refuse(blocked)
      const before = placementOf(record)
      place(record, { settledAt: this.host.now() })
      return this.commit(record, before, caller)
    })
  }

  /**
   * Puts back the settled and pinned state `operationId` changed. Refused once anything else
   * changed either since, here or on another device, so an old undo never overwrites a newer
   * choice.
   */
  undo(
    sessionId: string,
    operationId: string,
    expectedRevision: number,
    caller = LOCAL_CALLER,
  ): Promise<SessionOrganizationReceipt> {
    return this.inTurn(sessionId, async () => {
      this.assertWritable()
      this.prune()
      const undo = this.undos.get(operationId)
      // Another device's undo reads as gone, so an operation id alone never undoes anything.
      if (!undo || undo.sessionId !== sessionId || undo.caller !== caller) {
        throw new HostError('conflict', t('session.settle.undoExpired'), { reason: 'expired' })
      }
      const record = this.listedRecord(sessionId)
      if (
        (record.organizationRevision ?? 0) !== undo.revision ||
        expectedRevision !== undo.revision
      ) {
        this.undos.delete(operationId)
        throw new HostError('conflict', t('session.settle.undoStale'), { reason: 'stale' })
      }
      if (record.archivedAt !== undefined) throw refuse('archived')
      if (undo.before.settledAt !== undefined) {
        if (!eligible(record)) throw refuse('not-eligible')
        const blocked = this.blocked(record)
        if (blocked) throw refuse(blocked)
      }
      this.undos.delete(operationId)
      const before = placementOf(record)
      place(record, undo.before)
      this.saveRevised(record)
      return this.persisted(record, before, this.receipt(record, null))
    })
  }

  /** The user wrote to `record`: it and every settled session above it are active again. */
  userMessage(record: SessionRecord): void {
    this.wake(record)
  }

  /**
   * The session asks for the user, with a permission, a question or a card, or failed: it and
   * every settled session above it are active again, so what needs the user is never put away.
   */
  needsUser(sessionId: string): void {
    const record = this.host.find(sessionId)
    if (record) this.wake(record)
  }

  private wake(record: SessionRecord): void {
    const seen = new Set<string>()
    for (
      let current: SessionRecord | undefined = record;
      current && !seen.has(current.id);
      current = current.parentId === null ? undefined : this.host.find(current.parentId)
    ) {
      seen.add(current.id)
      // An undo from before the message would put away what the user just turned to.
      this.forget(current.id)
      if (current.settledAt === undefined) continue
      delete current.settledAt
      this.saveRevised(current)
    }
  }

  /**
   * Its pin or archive changes, which takes it out of Settled; the caller saves it. Counted, so an
   * undo from before cannot undo the change.
   */
  placed(record: SessionRecord): void {
    delete record.settledAt
    this.revise(record)
  }

  private forget(sessionId: string): void {
    for (const [id, undo] of this.undos) if (undo.sessionId === sessionId) this.undos.delete(id)
  }

  private blocked(record: SessionRecord): 'waiting' | 'running' | null {
    const tree = [record, ...this.host.descendants(record.id)].filter(
      (item) => item.archivedAt === undefined,
    )
    if (tree.some((item) => this.host.waiting(item))) return 'waiting'
    if (tree.some((item) => this.host.busy(item))) return 'running'
    return null
  }

  private revise(record: SessionRecord): void {
    record.organizationRevision = (record.organizationRevision ?? 0) + 1
  }

  private saveRevised(record: SessionRecord): void {
    this.revise(record)
    this.host.saveRecord(record.id)
  }

  /**
   * Runs after the session's earlier settles and undos, failed ones included, so each reads the
   * record as the one before left it on disk, and no answer comes before an earlier write landed.
   */
  private inTurn<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(sessionId) ?? Promise.resolve()).then(run, run)
    const tail = next.catch(() => {})
    this.turns.set(sessionId, tail)
    void tail.then(() => {
      if (this.turns.get(sessionId) === tail) this.turns.delete(sessionId)
    })
    return next
  }

  /** A session not in the stored list yet would only seem to change, so it is refused. */
  private listedRecord(sessionId: string): SessionRecord {
    const record = this.host.recordOf(sessionId)
    if (!this.host.listed(sessionId)) throw refuse('not-eligible')
    return record
  }

  private assertWritable(): void {
    if (!this.host.writable()) {
      throw new HostError('unavailable', t('session.settle.unsaved'), { reason: 'unsaved' })
    }
  }

  /**
   * Waits for the disk. When the write failed, puts back what the disk still holds, unless the
   * session changed again meanwhile, and refuses, so no receipt or Undo is given for a change a
   * restart would lose.
   */
  private async persisted(
    record: SessionRecord,
    before: Placement,
    receipt: SessionOrganizationReceipt,
  ): Promise<SessionOrganizationReceipt> {
    if (await this.host.durable()) return receipt
    if (receipt.operationId !== null) this.undos.delete(receipt.operationId)
    if ((record.organizationRevision ?? 0) === receipt.revision) {
      place(record, before)
      this.saveRevised(record)
    }
    throw new HostError('unavailable', t('session.settle.unsaved'), { reason: 'unsaved' })
  }

  private commit(
    record: SessionRecord,
    before: Placement,
    caller: string,
  ): Promise<SessionOrganizationReceipt> {
    this.saveRevised(record)
    this.prune()
    const operationId = randomUUID()
    this.undos.set(operationId, {
      sessionId: record.id,
      caller,
      revision: record.organizationRevision ?? 0,
      before,
      at: this.host.now(),
    })
    while (this.undos.size > UNDO_KEPT) {
      const oldest = this.undos.keys().next().value
      if (oldest === undefined) break
      this.undos.delete(oldest)
    }
    return this.persisted(record, before, this.receipt(record, operationId))
  }

  private prune(): void {
    const cutoff = this.host.now() - UNDO_MS
    for (const [id, undo] of this.undos) if (undo.at < cutoff) this.undos.delete(id)
  }

  private receipt(record: SessionRecord, operationId: string | null): SessionOrganizationReceipt {
    return {
      sessionId: record.id,
      revision: record.organizationRevision ?? 0,
      settledAt: record.settledAt ?? null,
      pinnedAt: record.pinnedAt ?? null,
      operationId,
    }
  }
}
