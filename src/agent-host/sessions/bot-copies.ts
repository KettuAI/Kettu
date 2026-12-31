// Copying a session into a Bot's work, and requests on it.

import type { PermissionRelay } from '@shared/plugin-channels'
import { randomUUID } from 'node:crypto'
import type { SessionSummary } from '@shared/agent-host'
import { isExternalAgent } from '@shared/agents'
import type { BotSessionRef, BotGrantLevel, BotWorkPermissionAnswer } from '@shared/bots'
import {
  type SessionStatus,
  type Patch,
  type SessionView,
  type QuestionAnswer,
  type FormValues,
  type FromDevice,
  type FromSession,
  threadEntries,
  type ThreadEntry,
  type BotWorkRequestEntry,
  type ToolEntry,
} from '@shared/thread'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { agentEntryBefore } from '../artifacts/entries'
import { workRequestNotice } from '../attention'
import { isInBotWorkspace } from '../bots/own-workspace'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import type { AgentConnection, SessionOptions } from '../connection'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import type { ToolStopResult } from '../session-tools/types'
import type { SessionRecord, WorktreeRecord } from '../storage'
import { type StoredBlob, settled, storedBlobs } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { ANSWERS_KEPT } from './constants'
import { workDir } from './worktree-records'
import type { Drawings } from './drawings'
import { idNumber } from './fork'
import { removedWhileStarting } from './start-cancelled'
import { clearCopiedBotWorkKeys } from './bot-sessions'
import type { SessionWorktrees } from './session-worktrees'
import type { FrozenPrefixes } from './frozen-prefixes'
import type { SessionForks } from './session-forks'
import type { SessionRenewal } from './session-renewal'

/** What it needs of the session manager. */
export interface BotCopiesHost {
  readonly deps: SessionManagerDeps
  readonly worktrees: SessionWorktrees
  readonly forks: SessionForks
  readonly now: () => number
  readonly frozenPrefixes: FrozenPrefixes
  readonly renewal: SessionRenewal
  readonly live: Map<string, Live>
  readonly drawings: Drawings
  readonly records: Map<string, SessionRecord>
  recordOf(sessionId: string): SessionRecord
  stopFromTool(sessionId: string, cascade?: boolean): Promise<ToolStopResult>
  revive(sessionId: string): Promise<Live>
  ensureWhole(live: Live): Promise<void>
  findRegisteredProjectOf(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner'>,
  ):
    | { path: string; name: string; folders?: readonly string[]; archivedAt?: number | null }
    | undefined
  attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean; fallbackModel?: string },
  ): Promise<AgentConnection>
  storedBlob(sessionId: string, hash: string): Promise<StoredBlob | null>
  abortProactiveCompact(live: Live): Promise<void>
  keepStart(record: SessionRecord, sourceId: string): void
  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  save(live: Live): void
  touch(sessionId: string): void
  closeUnseen(live: Live, runtime: AgentRuntime): Promise<void>
  has(sessionId: string): boolean
  summary(sessionId: string): SessionSummary
  attach(live: Live, connection: AgentConnection): void
  persist(live: Live): void
  nextId(live: Live, prefix?: string): string
  updateBadge(): void
  titleOf(live: Live): string
  respond(
    sessionId: string,
    requestId: string,
    answer:
      { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues },
    device?: FromDevice,
    relayed?: PermissionRelay,
    options?: { remoteBotMcpPersisted?: boolean },
  ): void | Promise<void>
}

/** Copies sessions to and from Bot work. */
export class BotCopies {
  constructor(private readonly host: BotCopiesHost) {}

  /** Builds `FromSession` metadata for prompts initiated by a Bot inside its work session. */
  botWorkFromSession(bot: BotSessionRef, level: BotGrantLevel = 'commands'): FromSession {
    // Only query local BotManager when the Bot lives on this host; a remote Bot may share a raw
    // botId with a synced local Bot and must never inherit local Bot metadata.
    const resolved = bot.homeHostId == null ? this.host.deps.botWorkFrom?.(bot, level) : null
    if (resolved) return resolved
    const label = bot.botName || bot.botHandle || bot.botId
    return {
      sessionId: '',
      title: label,
      ...(typeof bot.homeHostId === 'string' && bot.homeHostId.length > 0
        ? { hostId: bot.homeHostId }
        : {}),
      bot: {
        id: bot.botId,
        name: label,
        level,
      },
    }
  }

  /**
   * Stops a Bot work session if it is active, keeps it owned by the Bot, and creates a separate
   * user-owned session in the same project carrying its full conversation.
   */
  async copyBotWorkSession(sessionId: string): Promise<SessionSummary> {
    const sourceRecord = this.host.recordOf(sessionId)
    if (sourceRecord.origin !== 'bot_work') {
      throw invalidParams(t('session.botWork.notBotWork'))
    }
    await this.host.stopFromTool(sessionId, true)
    const source = await this.host.revive(sessionId)
    await this.host.ensureWhole(source)
    const sourceTitle = source.record.customTitle ?? source.thread.session.title
    const entries = threadEntries(source.thread)
      .filter((entry) => entry.kind !== 'subagent')
      .map((entry) => settled(entry))

    const copiedAsScratch =
      source.record.scratch === true ||
      (this.host.findRegisteredProjectOf(source.record) === undefined &&
        (await isInBotWorkspace(source.record.projectPath, this.host.deps)))
    const own = await this.host.worktrees.forkWorktree(source.record, 'new')
    let adopted = false
    try {
      // Try native agent fork first when the source has a live ACP session id and the agent supports it.
      if (source.record.acpSessionId) {
        const runtime = await this.host.deps.agents
          .ensureReady(source.record.agentId)
          .catch(() => null)
        if (runtime?.init.capabilities.forkSession) {
          try {
            await this.host.attachClosed(source)
            if (source.thread.session.status === 'ready') {
              return await this.copyBotWorkNative(
                source,
                runtime,
                entries,
                sourceTitle,
                own,
                copiedAsScratch,
                () => {
                  adopted = true
                },
              )
            }
          } catch (error) {
            if (adopted) throw error
            this.host.deps.diagnostics.log(
              'warn',
              `Native fork failed while copying Bot work session ${sessionId}, falling back to carried copy: ${agentError(error).message}`,
            )
          }
        }
      }

      return await this.copyBotWorkCarried(source, entries, sourceTitle, own, copiedAsScratch)
    } catch (error) {
      if (own && !adopted) void this.host.worktrees.discardWorktree(source.record.projectPath, own)
      throw error
    }
  }

  private async copyBotWorkNative(
    source: Live,
    runtime: AgentRuntime,
    entries: ThreadEntry[],
    sourceTitle: string | null,
    own: WorktreeRecord | null,
    copiedAsScratch: boolean,
    onAdopted: () => void,
  ): Promise<SessionSummary> {
    const reading = Promise.all(
      [...storedBlobs(entries)].map((hash) =>
        this.host.storedBlob(source.id, hash).catch(() => null),
      ),
    )
    const copyId = randomUUID()
    let forkAttach: SessionOptions | undefined
    let setup
    try {
      await this.host.abortProactiveCompact(source)
      const forkCwd = own ? (own.cwd ?? own.path) : workDir(source.record)
      forkAttach = await this.host.forks.forkAttachOptions(copyId, source, runtime, { own })
      setup = await runtime.connection.forkSession(source.record.acpSessionId, forkCwd, forkAttach)
    } catch (error) {
      forkAttach?.providerLaunch?.bridgeLease?.release()
      this.host.deps.mcp?.detached(copyId)
      throw error
    }
    const blobs = (await reading).filter((blob) => blob !== null)
    const now = this.host.now()
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      parentId: null,
      id: copyId,
      acpSessionId: setup.sessionId,
      title: sourceTitle,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: own?.branch ?? null,
      ...(own ? { worktree: own } : {}),
    }
    this.host.keepStart(record, source.id)
    if (own) delete record.folders
    else delete record.worktree
    clearCopiedBotWorkKeys(record, false, copiedAsScratch)
    if (record.earlier) {
      record.earlier = record.earlier.map((item) => ({ ...item, acpSessionId: '' }))
    }
    if (sourceTitle === null) delete record.customTitle
    else record.customTitle = sourceTitle
    if (forkAttach) {
      this.host.frozenPrefixes.freezePromptPrefix(
        record,
        forkAttach,
        setup.sessionId,
        Boolean(runtime.connection.systemPromptAppend),
      )
    }
    this.host.renewal.stampConfig(record)
    const live = this.host.makeLive(record, false, 'starting')
    this.host.adoptBridgeLease(live, forkAttach?.providerLaunch)
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    const forkRefs = setup.refs ? new Map(Object.entries(setup.refs)) : null
    const forkedEntries =
      forkRefs && forkRefs.size > 0
        ? entries.map((entry) => {
            if (entry.kind !== 'user' || !entry.agentRef) return entry
            const ref = forkRefs.get(entry.agentRef)
            return ref ? { ...entry, agentRef: ref } : entry
          })
        : entries
    for (const entry of forkedEntries) live.counter = Math.max(live.counter, idNumber(entry.id))
    this.host.emit(
      live,
      forkedEntries.map((entry) => ({ op: 'entry.add', entry })),
    )
    this.host.update(live, {
      acpSessionId: setup.sessionId,
      config: source.thread.session.config,
      usage: source.thread.session.usage,
    })
    onAdopted()
    this.host.save(live)
    this.host.touch(live.id)
    if (own) this.host.worktrees.prepareWorktree(record.projectPath, own)
    const carried = source.thread.session.config
    const { connection } = runtime
    const gone = (): boolean => live.closing || this.host.live.get(live.id) !== live
    const config = await this.host.forks.restoreForkedConfig(
      live,
      connection,
      carried,
      setup.config,
      gone,
    )
    if (gone()) {
      await this.host.closeUnseen(live, runtime)
      if (!live.removing && this.host.has(live.id)) return this.host.summary(live.id)
      throw removedWhileStarting()
    }
    if (connection.isClosed) {
      this.host.update(live, { status: 'closed' })
    } else {
      this.host.attach(live, connection)
      this.host.update(live, { config, status: 'ready' })
    }
    this.host.persist(live)
    this.host.touch(live.id)
    return this.host.summary(live.id)
  }

  private async copyBotWorkCarried(
    source: Live,
    entries: ThreadEntry[],
    sourceTitle: string | null,
    own: WorktreeRecord | null,
    copiedAsScratch: boolean,
  ): Promise<SessionSummary> {
    const agentId = source.record.agentId
    this.host.deps.agents.assertEnabled(agentId)
    const blobs = (
      await Promise.all(
        [...storedBlobs(entries)].map((hash) =>
          this.host.storedBlob(source.id, hash).catch(() => null),
        ),
      )
    ).filter((blob) => blob !== null)
    const now = this.host.now()
    const ids = new Set(entries.map((entry) => entry.id))
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      parentId: null,
      id: randomUUID(),
      agentId,
      acpSessionId: '',
      title: sourceTitle,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: own?.branch ?? null,
      ...(own ? { worktree: own } : {}),
    }
    this.host.keepStart(record, source.id)
    if (own) delete record.folders
    else delete record.worktree
    clearCopiedBotWorkKeys(record, true, copiedAsScratch)
    if (sourceTitle === null) delete record.customTitle
    else record.customTitle = sourceTitle
    const earlier = (source.record.earlier ?? [])
      .filter((item) => ids.has(item.endedAt))
      .map((item) => ({ ...item, acpSessionId: '' }))
    if (earlier.length > 0) record.earlier = earlier
    else delete record.earlier
    const live = this.host.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    for (const entry of entries) live.counter = Math.max(live.counter, idNumber(entry.id))
    const isolated = this.host.drawings.carried(live.id, entries, () => this.host.nextId(live))
    const entryId = this.host.nextId(live)
    record.carry = { entryId, fromTurn: 1 }
    this.host.emit(
      live,
      isolated.map((entry): Patch => ({ op: 'entry.add', entry })),
    )
    this.host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'takeover',
          id: entryId,
          agentId,
          turns: 0,
          omitted: 0,
          carried: '',
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.host.update(live, {
      agentId,
      acpSessionId: '',
      config: this.host.deps.options?.get(agentId)?.config ?? [],
      usage: null,
      status: 'closed',
    })
    this.host.save(live)
    this.host.persist(live)
    this.host.touch(live.id)
    if (own) this.host.worktrees.prepareWorktree(record.projectPath, own)
    return this.host.summary(live.id)
  }

  /** Inserts an escalated work-session request card into a Bot's main chat thread. */
  async addBotWorkRequestEntry(
    mainSessionId: string,
    draft: Omit<BotWorkRequestEntry, 'id' | 'after'>,
  ): Promise<string | null> {
    if (!this.host.records.has(mainSessionId)) return null
    const live = await this.host.revive(mainSessionId)
    const requestId = draft.permission?.requestId
    if (!requestId) return null
    const existing = live.workRequests.get(requestId)
    if (existing) return existing.entryId
    const entryId = this.host.nextId(live)
    const entry: BotWorkRequestEntry = {
      ...draft,
      id: entryId,
      after: agentEntryBefore(live.thread),
    }
    live.workRequests.set(requestId, {
      entryId,
      workSessionId: draft.workSessionId,
      permission: draft.permission!,
    })
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
    this.host.persist(live)
    this.host.updateBadge()
    // Its own chat tells the user already.
    if (isExternalAgent(draft.workAgentId)) return entryId
    const permission = draft.permission!
    const work = this.host.records.get(draft.workSessionId)
    const notice = workRequestNotice(draft, permission, work ? workDir(work) : '')
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      notice.body,
      notice.request,
      undefined,
      notice.parts ? { parts: notice.parts } : undefined,
    )
    return entryId
  }

  /** Settles an escalated work-session request card in a Bot's main chat thread. */
  settleBotWorkRequestEntry(
    mainSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): boolean {
    const live = this.host.live.get(mainSessionId)
    const pending = live?.workRequests.get(requestId)
    if (!live || !pending) return false
    live.workRequests.delete(requestId)
    // 记录已结算的真实审批来源设备，确保工作会话内就地审批后，主对话/总览/手机端晚到的重复点击返回 ALREADY_ANSWERED。
    if (typeof result === 'object') {
      live.answered.set(requestId, result.device ?? null)
      if (live.answered.size > ANSWERS_KEPT) {
        live.answered.delete(live.answered.keys().next().value!)
      }
    }
    if (live.thread.byId[pending.entryId]) {
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: pending.entryId,
          changes: { permission: null, permissionResult: result },
        },
      ])
    }
    this.host.touch(live.id)
    this.host.persist(live)
    this.host.updateBadge()
    return true
  }

  /** Answers a pending permission/question/plan/elicitation on a Bot work session on behalf of the Bot or escalated card. */
  async respondFromBot(
    sessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    const live = this.host.live.get(sessionId)
    const toolEntryId = live?.permissions.get(requestId)?.toolEntryId ?? null
    const remoteBotMcpPersisted = live?.record.bot?.homeHostId != null
    await this.host.respond(sessionId, requestId, answer, device, undefined, {
      remoteBotMcpPersisted,
    })
    const entry = toolEntryId ? this.host.live.get(sessionId)?.thread.byId[toolEntryId] : undefined
    if (entry?.kind === 'tool' && entry.permissionResult) return entry.permissionResult
    if ('optionId' in answer) {
      return {
        optionId: answer.optionId,
        kind: 'allow_once',
        ...(answer.note ? { note: answer.note } : {}),
      }
    }
    return 'cancelled'
  }
}
