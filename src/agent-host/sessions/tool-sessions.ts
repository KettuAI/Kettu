// What an agent's tools see of other sessions.

import type { RemoteSessionPermission, RemoteSessionInspect } from '@shared/host-dispatch'
import type { StillRunning, SessionSummary, RunningWork } from '@shared/agent-host'
import { isExternalAgent } from '@shared/agents'
import type { BotWorkVisibility } from '@shared/bots'
import { threadEntries } from '@shared/thread'
import { notFound } from '../errors'
import { t } from '../i18n'
import { pathKey } from '../paths'
import type { ToolMode, ToolChoices, ToolSession } from '../session-tools/types'
import { readLatestOwnUserText, buildRemoteSessionInspect } from './step-user-text'
import type { TurnOrigin } from '../turn-origin'
import { latestTurnReply } from '../carried-context'
import type { SessionRecord } from '../storage'
import type { StoredThread } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { hasReadableStoredThread } from './stored-entries'
import { formatSessionError } from './notices'
import type { RoutineOwnerTurns } from './routine-owner-turns'

/** What it needs of the session manager. */
export interface ToolSessionsHost {
  readonly now: () => number
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly ownerTurns: RoutineOwnerTurns
  readonly records: Map<string, SessionRecord>
  waitingCountOf(live: Live, now?: number): number
  stillRunning(live: Live): StillRunning | null
  effectiveRecordTitle(
    record: Pick<SessionRecord, 'origin' | 'task' | 'title' | 'routine'>,
    rawTitle?: string | null,
  ): string | null
  isArchived(record: SessionRecord): boolean
  isScratchRecord(
    record: Pick<SessionRecord, 'projectPath' | 'scratch'> &
      Partial<Pick<SessionRecord, 'origin' | 'parentId' | 'projectOwner'>>,
  ): boolean
  botWorkVisibilityOf(
    record: Pick<SessionSummary, 'origin' | 'bot'> &
      Partial<Pick<SessionSummary, 'id' | 'projectPath' | 'projectOwner' | 'scratch'>>,
  ): BotWorkVisibility
  recordOf(sessionId: string): SessionRecord
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  toolMode(sessionId: string): Promise<ToolMode | null>
  toolChoices(sessionId: string): Promise<ToolChoices>
  summary(sessionId: string): SessionSummary
  toolPermission(sessionId: string): RemoteSessionPermission | null
  firstHeld(sessionId: string): boolean
  turnOrigin(sessionId: string): TurnOrigin
  runningWork(sessionIds: readonly string[]): RunningWork[]
  flushPatches(live: Live): void
  isCurrent(record: SessionRecord, head: StoredThread['head']): boolean
}

/** Describes sessions to the tools of an agent. */
export class ToolSessions {
  constructor(private readonly host: ToolSessionsHost) {}

  // The session tools: what the artifacts service calls, under the caller's id.

  /** 提取面向会话工具的具体失败原因，覆盖实时错误、最近失败轮次与已删除工作树。 */
  sessionErrorForTool(record: SessionRecord, live: Live | undefined): string | null {
    const liveError = formatSessionError(live?.thread.session.error)
    if (liveError) return liveError
    if (record.lastTurn?.reason === 'failed' || record.lastTurn?.reason === 'limit') {
      const turnError = record.lastTurn.error ?? null
      if (turnError && turnError.trim() !== '') return turnError
    }
    if (record.worktree?.removed === 'branch') return t('session.worktreeGone')
    return null
  }

  /** Total pending user requests for a session (live waits, persisted decisions, or suggestion cards). */
  waitingRequestsOf(record: SessionRecord, live: Live | undefined, now = this.host.now()): number {
    const persistedDecisions =
      !live && record.archivedAt === undefined ? (record.waitingDecisions?.length ?? 0) : 0
    const waitingCards = this.host.deps.cards?.waiting(record.id) ?? 0
    return (live ? this.host.waitingCountOf(live, now) : persistedDecisions) + waitingCards
  }

  /** A session the tools list: its record and live view, narrowed. */
  toolSession(record: SessionRecord): ToolSession {
    const live = this.host.live.get(record.id)
    const remoteStarter = record.remoteStartedBy
      ? `remote:${record.remoteStartedBy.hostId}:${record.remoteStartedBy.sessionId}`
      : null
    const worktreeGone = record.worktree?.removed === 'branch'
    const activeWorktree =
      record.worktree && record.worktree.path !== '' && record.worktree.removed === undefined
        ? record.worktree
        : null
    const error = this.sessionErrorForTool(record, live)
    const waitingRequests = this.waitingRequestsOf(record, live)
    const stillRunning = live ? this.host.stillRunning(live) : null
    return {
      id: record.id,
      ...(record.acpSessionId ? { acpSessionId: record.acpSessionId } : {}),
      title:
        record.customTitle ??
        this.host.effectiveRecordTitle(record, live?.thread.session.title ?? record.title),
      agentId: record.agentId,
      status: live?.thread.session.status ?? 'closed',
      ...(live?.thread.session.status === 'running' &&
      !live.thread.session.waitingBackground &&
      live.thread.session.modelWait
        ? { modelWait: live.thread.session.modelWait }
        : {}),
      ...(waitingRequests > 0 ? { waitingRequests } : {}),
      ...(stillRunning ? { stillRunning } : {}),
      ...(record.goal ? { goal: record.goal } : {}),
      ...(error ? { error } : {}),
      ...(worktreeGone ? { worktreeGone: true as const } : {}),
      ...(activeWorktree ? { worktreePath: activeWorktree.cwd ?? activeWorktree.path } : {}),
      ...(activeWorktree?.branch ? { worktreeBranch: activeWorktree.branch } : {}),
      updatedAt: live?.thread.session.updatedAt ?? record.updatedAt,
      createdAt: record.createdAt,
      parentId: record.parentId,
      startedBy: record.startedBy ?? remoteStarter,
      archived: this.host.isArchived(record),
      pinned: record.pinnedAt !== undefined,
      projectPath: record.projectPath,
      ...(record.projectOwner ? { projectOwner: record.projectOwner } : {}),
      ...(this.host.isScratchRecord(record) ? { scratch: true } : {}),
      origin: record.origin,
      botId: record.bot?.botId ?? null,
      ...(record.origin === 'bot_work'
        ? { botVisibility: this.host.botWorkVisibilityOf(record) }
        : {}),
      ...this.host.ownerTurns.toolFields(record, live),
    }
  }

  /** The session as a tool sees it; null for one no session list shows. */
  sessionInfo(sessionId: string): ToolSession | null {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record || record.origin === 'subagent' || this.host.live.get(sessionId)?.prepared)
      return null
    // The conversations of an account elsewhere are the user's, not other agents' to read.
    if (isExternalAgent(record.agentId)) return null
    const side = record.side ? { sideOf: record.side.of } : {}
    return { ...this.toolSession(record), ...side }
  }

  /** The project's sessions and their sub-sessions, as the tools list them, newest first. */
  toolSessions(projectPath: string): ToolSession[] {
    const key = pathKey(projectPath, this.host.deps.platform)
    const ids = new Set<string>([...this.host.records.keys(), ...this.host.live.keys()])
    const out: ToolSession[] = []
    for (const id of ids) {
      const info = this.sessionInfo(id)
      if (!info || info.sideOf || pathKey(info.projectPath, this.host.deps.platform) !== key)
        continue
      out.push(info)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 列出本机所有项目中的非隐藏普通会话（用于跨项目 list_sessions 与已有会话协同）。 */
  allToolSessions(): ToolSession[] {
    const ids = new Set<string>([...this.host.records.keys(), ...this.host.live.keys()])
    const out: ToolSession[] = []
    for (const id of ids) {
      const info = this.sessionInfo(id)
      if (!info || info.sideOf) continue
      out.push(info)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 返回会话的身份类型（用于 MCP 按角色裁剪工具暴露）。 */
  sessionOrigin(sessionId: string): SessionRecord['origin'] | null {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    return record?.origin ?? null
  }

  /** 一次性返回单会话摘要、最新回复、权限模式与模型选项（供跨机 sessions.toolInspect 使用）。 */
  async toolInspectSession(sessionId: string): Promise<RemoteSessionInspect> {
    const record = this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    if (live?.prepared || isExternalAgent(record.agentId)) throw notFound(t('session.notFound'))
    const readUser = () =>
      readLatestOwnUserText(
        live ? threadEntries(live.thread) : null,
        record.userTurnAt != null,
        () => this.host.readThread(record),
      )
    const [lastReply, mode, choices, lastUserText] = await Promise.all([
      this.lastReply(sessionId),
      this.host.toolMode(sessionId),
      this.host.toolChoices(sessionId),
      readUser(),
    ])
    return buildRemoteSessionInspect({
      summary: this.host.summary(sessionId),
      lastReply,
      lastUserText,
      mode,
      permission: this.host.toolPermission(sessionId),
      choices,
      held: this.host.firstHeld(sessionId),
      outside: this.host.turnOrigin(sessionId) === 'outside',
      remoteStartedBy: record.remoteStartedBy ?? null,
      runningWork: this.host.runningWork([sessionId]),
    })
  }

  /** The latest agent reply of a session's latest turn, from memory or the stored thread. */
  async lastReply(sessionId: string): Promise<string | null> {
    const live = this.host.live.get(sessionId)
    if (live) {
      this.host.flushPatches(live)
      return latestTurnReply(threadEntries(live.thread))
    }
    const record = this.host.recordOf(sessionId)
    const store = this.host.deps.threads
    if (!store || !hasReadableStoredThread(record)) return null
    if (typeof store.latestTurnReply !== 'function') {
      const stored = await this.host.readThread(record)
      return stored ? latestTurnReply(stored.entries.map((item) => item.entry)) : null
    }
    try {
      const stored = await store.latestTurnReply(record.id)
      if (!stored || !this.host.isCurrent(record, stored.head)) return null
      return stored.reply
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read the latest reply of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * Waits for an active turn on `sessionId` to settle, up to `timeoutMs`, returning immediately
   * when no turn is currently running.
   */
  async waitForTurnIdle(sessionId: string, timeoutMs = 15_000): Promise<void> {
    const live = this.host.live.get(sessionId)
    const activeTurn = live?.turn && !live.turn.ended ? live.turn : null
    if (!activeTurn || timeoutMs <= 0) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      activeTurn.ends.push(done)
    })
  }
}
