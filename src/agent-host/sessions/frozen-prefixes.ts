// The frozen start of a prompt, kept so that a resumed session still hits the cache.

import { leadingGuideReplyCards } from '@shared/reply-cards'
import { harnessOf } from '@shared/thread'
import type { AgentRuntime } from '../agent-manager/deps'
import type { SessionOptions } from '../connection'
import { type PromptPrefixStore, hashPromptPrefixPayload } from '../prompt-prefix-store'
import { mapLimit } from '../map-limit'
import type {
  SessionRecord,
  JsonFileSaveOptions,
  PromptPrefixSnapshot,
  PromptPrefixPayload,
} from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { isFrozenPromptPrefixCompatible } from './worktree-records'

/** What it needs of the session manager. */
export interface FrozenPrefixesHost {
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  readonly promptPrefixes: PromptPrefixStore
  schedulePromptPrefixSweep(): void
  isArchived(record: SessionRecord): boolean
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  sweepPromptPrefixes(): Promise<number>
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
}

/** Keeps, reads and clears the frozen prompt prefixes. */
export class FrozenPrefixes {
  constructor(private readonly host: FrozenPrefixesHost) {}

  private isPayloadCompatible(record: SessionRecord, payload: PromptPrefixPayload): boolean {
    if (!isFrozenPromptPrefixCompatible(record, payload)) return false
    const on = leadingGuideReplyCards(payload.systemPromptAppend)
    if (on === null) return true
    const recorded = record.replyCardsState?.acpSessionId === record.acpSessionId
    if (!recorded && this.host.records.get(record.id) === record)
      record.replyCardsState = { acpSessionId: record.acpSessionId, state: on ? 'on' : 'never' }
    return !on || this.host.deps.settings().replyCards !== 'off'
  }

  referencedPromptPrefixHashes(): Set<string> {
    const hashes = new Set<string>()
    for (const record of this.host.records.values()) {
      if (record.promptPrefixRef?.hash) hashes.add(record.promptPrefixRef.hash)
    }
    for (const live of this.host.live.values()) {
      if (live.record.promptPrefixRef?.hash) hashes.add(live.record.promptPrefixRef.hash)
    }
    return hashes
  }

  hasPromptPrefixFor(record: SessionRecord, acpSessionId: string): boolean {
    return acpSessionId !== '' && record.promptPrefixRef?.acpSessionId === acpSessionId
  }

  clearPromptPrefix(record: SessionRecord, scheduleSweep = true): boolean {
    const had = record.promptPrefixRef !== undefined || record.promptPrefixSnapshot !== undefined
    if (!had) return false
    delete record.promptPrefixRef
    delete record.promptPrefixSnapshot
    if (scheduleSweep) this.host.schedulePromptPrefixSweep()
    return true
  }

  /**
   * Migrates legacy inline `promptPrefixSnapshot` payloads from `sessions.json` into the
   * content-addressed store, drops snapshots/refs on archived or stale records, and sweeps any
   * unreferenced hash files on disk.
   */
  async migrateAndSweepPromptPrefixes(deferSweep = false): Promise<void> {
    if (this.host.deps.file.readOnly) return
    const toMigrate: Array<{ record: SessionRecord; snapshot: PromptPrefixSnapshot }> = []
    const refsToValidate: Array<{ record: SessionRecord; hash: string }> = []
    const dirtyIds: string[] = []
    for (const record of this.host.records.values()) {
      if (this.host.isArchived(record)) {
        if (this.clearPromptPrefix(record, false)) dirtyIds.push(record.id)
        continue
      }
      const snapshot = record.promptPrefixSnapshot
      if (snapshot) {
        if (
          record.acpSessionId !== '' &&
          snapshot.acpSessionId === record.acpSessionId &&
          this.isPayloadCompatible(record, snapshot)
        ) {
          toMigrate.push({ record, snapshot })
        } else {
          delete record.promptPrefixSnapshot
          dirtyIds.push(record.id)
        }
      }
      if (
        record.promptPrefixRef &&
        (record.acpSessionId === '' || record.promptPrefixRef.acpSessionId !== record.acpSessionId)
      ) {
        delete record.promptPrefixRef
        dirtyIds.push(record.id)
      } else if (record.promptPrefixRef && record.origin === 'bot_work') {
        refsToValidate.push({ record, hash: record.promptPrefixRef.hash })
      }
    }
    if (refsToValidate.length > 0) {
      const byHash = new Map<string, SessionRecord[]>()
      for (const { record, hash } of refsToValidate) {
        const list = byHash.get(hash)
        if (list) list.push(record)
        else byHash.set(hash, [record])
      }
      await mapLimit([...byHash.entries()], 8, async ([hash, records]) => {
        const payload = await this.host.promptPrefixes.get(hash)
        if (!payload) return
        for (const record of records) {
          if (!isFrozenPromptPrefixCompatible(record, payload)) {
            delete record.promptPrefixRef
            dirtyIds.push(record.id)
          }
        }
      })
    }
    if (toMigrate.length > 0) {
      const byHash = new Map<
        string,
        {
          payload: PromptPrefixPayload
          entries: Array<{ record: SessionRecord; acpSessionId: string }>
        }
      >()
      for (const { record, snapshot } of toMigrate) {
        const payload: PromptPrefixPayload = {
          memory: snapshot.memory ? { text: snapshot.memory.text } : null,
          botContext: snapshot.botContext,
          ...(snapshot.systemPromptAppend !== undefined
            ? { systemPromptAppend: snapshot.systemPromptAppend }
            : {}),
        }
        const { hash } = hashPromptPrefixPayload(payload)
        let group = byHash.get(hash)
        if (!group) {
          group = { payload, entries: [] }
          byHash.set(hash, group)
        }
        group.entries.push({ record, acpSessionId: snapshot.acpSessionId })
      }
      await mapLimit([...byHash.values()], 8, async (group) => {
        const { hash, persisted } = await this.host.promptPrefixes.put(group.payload)
        if (!persisted) return
        for (const { record, acpSessionId } of group.entries) {
          record.promptPrefixRef = { acpSessionId, hash }
          delete record.promptPrefixSnapshot
          dirtyIds.push(record.id)
        }
      })
    }
    if (dirtyIds.length > 0) {
      this.host.saveIndex(dirtyIds)
    }
    if (deferSweep) this.host.schedulePromptPrefixSweep()
    else await this.host.sweepPromptPrefixes()
  }

  async loadFrozenPromptPrefix(
    record: SessionRecord,
    freshPrefix: boolean,
  ): Promise<PromptPrefixPayload | null> {
    if (freshPrefix || record.acpSessionId === '') return null
    const ref = record.promptPrefixRef
    if (ref && ref.acpSessionId === record.acpSessionId) {
      const payload = await this.host.promptPrefixes.get(ref.hash)
      if (payload) {
        if (this.isPayloadCompatible(record, payload)) return payload
        // Stale or role/worktree-mismatched prefix (e.g. legacy Bot worktree/role cache on an
        // in-place session): drop it so this attach rebuilds and re-freezes a valid prefix.
        this.clearPromptPrefix(record)
        if (this.host.records.get(record.id) === record) this.host.saveIndex(record.id)
        return null
      }
      // Missing or corrupt blob on disk: drop the dangling ref so this attach re-freezes cleanly.
      delete record.promptPrefixRef
      if (this.host.records.get(record.id) === record) this.host.saveIndex(record.id)
    }
    const legacy = record.promptPrefixSnapshot
    if (legacy && legacy.acpSessionId === record.acpSessionId) {
      const payload: PromptPrefixPayload = {
        memory: legacy.memory ? { text: legacy.memory.text } : null,
        botContext: legacy.botContext,
        ...(legacy.systemPromptAppend !== undefined
          ? { systemPromptAppend: legacy.systemPromptAppend }
          : {}),
      }
      if (this.isPayloadCompatible(record, payload)) return payload
      this.clearPromptPrefix(record)
      if (this.host.records.get(record.id) === record) this.host.saveIndex(record.id)
      return null
    }
    return null
  }

  /** Freezes the initial static prompt prefix payload for `acpSessionId` in the external store. */
  freezePromptPrefix(
    record: SessionRecord,
    attach: SessionOptions,
    acpSessionId: string,
    supportsSystemPromptAppend: boolean,
  ): void {
    if (!acpSessionId) return
    const previousHash = record.promptPrefixRef?.hash
    const payload: PromptPrefixPayload = {
      memory: attach.memory ? { text: attach.memory.text } : null,
      botContext: attach.botContext ?? null,
      ...(supportsSystemPromptAppend
        ? { systemPromptAppend: attach.systemPromptAppend ?? null }
        : {}),
    }
    const hash = this.host.promptPrefixes.putQueued(payload)
    record.promptPrefixRef = { acpSessionId, hash }
    delete record.promptPrefixSnapshot
    if (previousHash !== undefined && previousHash !== hash) {
      this.host.schedulePromptPrefixSweep()
    }
  }

  /** Drops any frozen prefix before renewing an underlying session and builds fresh attach options. */
  async freshAttachForRenew(
    live: Live,
    runtime: AgentRuntime,
    previous: SessionOptions,
    options?: { preservePromptPrefix?: boolean },
  ): Promise<SessionOptions> {
    if (
      !options?.preservePromptPrefix &&
      this.clearPromptPrefix(live.record) &&
      this.host.records.get(live.id) === live.record
    ) {
      this.host.saveIndex(live.id)
    }
    const fresh = await this.host.attachOptions(live.id, live.record, runtime, {
      freshPrefix: true,
    })
    return {
      ...fresh,
      ...(previous.fullAccess ? { fullAccess: true } : {}),
      ...(previous.initialMode !== undefined ? { initialMode: previous.initialMode } : {}),
      ...(previous.afterCleanIdleRelease ? { afterCleanIdleRelease: true } : {}),
      ...(previous.signal ? { signal: previous.signal } : {}),
    }
  }

  /** Notes that the agent's new session got Kettu's guide and memory in its system prompt. */
  noteSystemPrompt(
    record: SessionRecord,
    attach: SessionOptions,
    sessionId: string,
    runtime?: AgentRuntime | null,
  ): void {
    if (attach.systemPromptAppend) record.systemPromptSentTo = sessionId
    const conn = runtime?.connection
    if (conn?.systemPromptAppend || (conn?.ownInstructions && !attach.promptAhead)) {
      const on = leadingGuideReplyCards(attach.systemPromptAppend) ?? !!attach.replyCardsEnabled
      record.replyCardsState = { acpSessionId: sessionId, state: on ? 'on' : 'never' }
    }
    this.freezePromptPrefix(
      record,
      attach,
      sessionId,
      Boolean(runtime?.connection.systemPromptAppend || attach.systemPromptAppend !== undefined),
    )
    const harness = harnessOf(record.agentId)
    if (
      harness === 'antigravity' &&
      record.origin !== 'subagent' &&
      attach.agySuggestRoute !== undefined
    ) {
      record.suggestRoute = attach.agySuggestRoute
    } else if (
      harness === 'codex' &&
      record.origin !== 'subagent' &&
      attach.codexSuggestRoute !== undefined
    ) {
      record.suggestRoute = attach.codexSuggestRoute
    }
  }
}
