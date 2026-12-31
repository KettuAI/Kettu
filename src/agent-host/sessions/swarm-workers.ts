// Antigravity's swarm workers, opened on their own.

import type { SessionStatus, StopReason, Patch, SessionView, SessionSnapshot } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { AgentRuntime } from '../agent-manager/deps'
import type { AgentConnection, SessionOptions } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { StoredThread, ImageMode, ThreadPage } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { isEmptyStoredThread } from './stored-entries'
import type { Replays } from './replays'
import type { ThreadPages } from './thread-pages'
import type { Subagents } from './subagents'
import type { Checkpoints } from './checkpoints'
import type { StoredReads } from './stored-reads'

/** What it needs of the session manager. */
export interface SwarmWorkersHost {
  readonly live: Map<string, Live>
  readonly threadPages: ThreadPages
  readonly deps: SessionManagerDeps
  readonly storedReads: StoredReads
  readonly records: Map<string, SessionRecord>
  readonly replays: Replays
  readonly subagents: Subagents
  readonly checkpoints: Checkpoints
  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live
  attach(live: Live, connection: AgentConnection): void
  cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string>
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
  closeOpenEntries(live: Live, stopReason?: StopReason | null): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  nextId(live: Live, prefix?: string): string
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  dropLive(live: Live, options?: { unload?: boolean }): void
  touch(sessionId: string): void
  recordOf(sessionId: string): SessionRecord
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  revive(sessionId: string): Promise<Live>
  connect(
    live: Live,
    targetMode?: string,
    options?: {
      recoverMissingHistory?: boolean
      recoverGoneWorktree?: boolean
      worktreeHintText?: string
      fallbackModel?: string
    },
  ): Promise<AgentConnection>
}

/** Loads a worker of a swarm so that it can be written to. */
export class SwarmWorkers {
  /** 正在通过独立临时 agy 进程单条回放的未缓存历史子代理，按会话 ID 去重。 */
  private readonly loadingSubagents = new Map<string, Promise<SessionSnapshot | null>>()

  constructor(private readonly host: SwarmWorkersHost) {}

  /**
   * 仅针对未缓存的已结束 agy 历史子代理：通过不带父会话标记的独立临时 agy 进程单条回放，
   * 写入本地 threads SQLite 后立刻关闭临时进程并卸载内存对象，绝不把老子代理灌入父进程。
   */
  async loadAgySubagentStandalone(
    record: SessionRecord,
    images: ImageMode,
    digest = false,
    priorPage: ThreadPage | null = null,
  ): Promise<SessionSnapshot | null> {
    let inflight = this.loadingSubagents.get(record.id)
    if (!inflight) {
      inflight = this.runLoadAgySubagentStandalone(record, images, priorPage).finally(() =>
        this.loadingSubagents.delete(record.id),
      )
      this.loadingSubagents.set(record.id, inflight)
    }
    const captured = await inflight
    if (this.host.live.has(record.id))
      return this.host.threadPages.snapshot(record.id, undefined, images, digest)
    if (this.host.deps.threads) {
      const page = await this.host.storedReads.readPage(record, (store) =>
        store.page(record.id, null, null, images, digest),
      )
      if (page && !isEmptyStoredThread(record, page.entries, page.from, page.older)) {
        return this.host.threadPages.storedSnapshot(
          record,
          await this.host.storedReads.hydratePage(record.id, page),
        )
      }
    }
    return captured
  }

  private async runLoadAgySubagentStandalone(
    record: SessionRecord,
    images: ImageMode,
    priorPage: ThreadPage | null = null,
  ): Promise<SessionSnapshot | null> {
    if (this.host.live.has(record.id)) return null
    let runtime: AgentRuntime
    try {
      runtime = await this.host.deps.agents.ensureReady(record.agentId)
    } catch {
      return null
    }
    const { connection } = runtime
    if (!connection.loadStandaloneSubagent) return null
    if (this.host.live.has(record.id)) return null
    const temp = this.host.makeLive(record, this.host.records.has(record.id), 'closed')
    if (priorPage) {
      // Preserve completed subagent metadata (stopReason, stateKnown, description, model, usage)
      // persisted before the subagent was ever opened, and rewrite the lifecycle-only stored rows.
      if (record.origin === 'subagent' && priorPage.session.subagent) {
        temp.thread.session.subagent = { ...priorPage.session.subagent, canCancel: false }
      }
      if (priorPage.session.usage) {
        temp.thread.session.usage = priorPage.session.usage
      }
      temp.rewrite = true
    }
    temp.replaying = true
    temp.unread = false
    this.host.attach(temp, connection)
    const replay = this.host.replays.begin(temp)
    let loaded = false
    let attach: SessionOptions | undefined
    try {
      const projectPath = await this.host.cwdOf(temp)
      attach = await this.host.attachOptions(temp.id, record, runtime)
      attach = { ...attach, signal: replay.signal }
      await connection.loadStandaloneSubagent(record.acpSessionId, projectPath, attach)
      replay.signal.throwIfAborted()
      loaded = true
      temp.replaying = false
      this.host.closeOpenEntries(temp)
      const priorTurnEnd = priorPage?.entries.findLast((entry) => entry.kind === 'turn_end')
      const lastEntryId = temp.thread.order[temp.thread.order.length - 1]
      const lastEntry = lastEntryId ? temp.thread.byId[lastEntryId] : undefined
      if (priorTurnEnd && lastEntry?.kind !== 'turn_end') {
        this.host.emit(temp, [
          {
            op: 'entry.add',
            entry: {
              ...priorTurnEnd,
              id: priorTurnEnd.id in temp.thread.byId ? this.host.nextId(temp) : priorTurnEnd.id,
              after: agentEntryBefore(temp.thread),
            },
          },
        ])
      } else if (
        !priorTurnEnd &&
        temp.thread.session.subagent?.stopReason === null &&
        this.host.subagents.hasUnendedWork(temp)
      ) {
        this.host.emit(temp, [
          {
            op: 'entry.add',
            entry: {
              kind: 'turn_end',
              id: this.host.nextId(temp),
              stopReason: 'cancelled',
              durationMs: 0,
              after: agentEntryBefore(temp.thread),
            },
          },
        ])
        temp.thread.session.subagent = {
          ...temp.thread.session.subagent,
          canCancel: false,
          stateKnown: true,
          stopReason: 'cancelled',
        }
      }
      this.host.update(temp, { status: 'closed', error: null })
      this.host.persist(temp)
      if (this.host.deps.threads) {
        this.host.checkpoints.checkpoint(temp, { final: true })
        await temp.lastWrite.catch(() => false)
      }
      return await this.host.threadPages.snapshot(temp.id, undefined, images)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not load historical agy subagent ${record.id} standalone: ${(error as Error).message}`,
      )
      return null
    } finally {
      attach?.providerLaunch?.bridgeLease?.release()
      temp.replaying = false
      connection.unregister(record.acpSessionId, temp.target)
      if (loaded && runtime.init.capabilities.closeSession && !connection.isClosed) {
        await connection.closeSession(record.acpSessionId).catch((error: unknown) => {
          this.host.deps.diagnostics.log(
            'warn',
            `Could not close standalone agy subagent ${record.id}: ${(error as Error).message}`,
          )
        })
      }
      if (this.host.live.get(record.id) === temp) {
        this.host.dropLive(temp)
        this.host.touch(record.id)
      }
      replay.end()
    }
  }

  /** 同步判断活跃内存中的子代理是否为允许直连私信的未移除 Swarm Worker。 */
  isLiveDirectPromptableSwarmWorker(sessionId: string): boolean {
    const live = this.host.live.get(sessionId)
    const member = live?.thread.session.subagent?.swarmMember
    return member?.directPromptable === true && member.killed !== true
  }

  /**
   * 校验子代理会话是否允许直接发送私信：
   * 仅当 `subagent.swarmMember.directPromptable === true && !killed` 时放行，
   * 普通子代理与已 `killed` 的 Worker 继续严格保持只读拒绝。
   */
  async assertSubagentCanPrompt(sessionId: string): Promise<void> {
    const record = this.host.recordOf(sessionId)
    if (record.origin !== 'subagent') return
    if (this.host.live.has(sessionId)) {
      if (this.isLiveDirectPromptableSwarmWorker(sessionId)) return
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    const stored = await this.host.readThread(record, true)
    const member = stored?.session.subagent?.swarmMember
    if (member?.directPromptable === true && member.killed !== true) return
    throw new HostError('restricted', t('session.subagent.noPrompt'))
  }

  /**
   * 将未移除的 Swarm Worker 按需挂入其父会话的同一底层 ACP 进程，供直连私信直接执行 `prompt`。
   */
  async attachSwarmWorker(live: Live): Promise<AgentConnection> {
    if (!this.isLiveDirectPromptableSwarmWorker(live.id)) {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    let parentRecord: SessionRecord | undefined = live.record
    const seen = new Set<string>()
    while (
      parentRecord &&
      parentRecord.origin === 'subagent' &&
      parentRecord.parentId &&
      !seen.has(parentRecord.id)
    ) {
      seen.add(parentRecord.id)
      parentRecord =
        this.host.live.get(parentRecord.parentId)?.record ??
        this.host.records.get(parentRecord.parentId)
    }
    if (!parentRecord || parentRecord.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    const parentLive = await this.host.revive(parentRecord.id)
    const connection = await this.host.connect(parentLive)
    if (live.connection !== connection) {
      this.host.attach(live, connection)
    }
    if (live.record.acpSessionId && parentLive.record.acpSessionId) {
      // 用户私信发出前已写入线程，加载到父进程时必须静默（quiet=true），避免历史回放插队到新私信之后。
      await connection.ensureSubagentLoaded?.(
        live.record.acpSessionId,
        parentLive.record.acpSessionId,
        true,
      )
    }
    if (live.thread.session.status === 'closed') {
      this.host.update(live, { status: 'ready' })
    }
    return connection
  }
}
