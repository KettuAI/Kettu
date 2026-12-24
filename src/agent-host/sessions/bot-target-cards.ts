import { ALREADY_ANSWERED } from '@shared/agent-host'
import {
  normalizeBotProjectPath,
  type BotGrantAsk,
  type BotGrantLevel,
  type BotHostProjectMode,
  type BotTargetAccessDecision,
  type BotTargetAccessOutcome,
} from '@shared/bots'
import { minGrantLevel } from '@shared/bot-grants'
import type { BotSshAnswer } from '../ssh/tools'
import type {
  FromDevice,
  Patch,
  SessionView,
  BotTargetAccessEntry,
  ThreadEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { BotTargetAccessAnswer, BotTargetAccessAsk } from '../bots/tools'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import { settled, type PositionedEntry, type ThreadHead } from '../threads/model'
import type { Live, BotTargetWait } from './live'
import type { SessionEntryMap } from './entry-map'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface BotTargetCardsHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly botTargetWaits: Map<string, BotTargetWait>
  readonly botSshWaits: SessionEntryMap<(answer: BotSshAnswer) => void>
  readonly now: () => number
  stopped(): boolean
  recordOf(sessionId: string): SessionRecord
  has(sessionId: string): boolean
  touch(sessionId: string): void
  updateBadge(): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  botTargetWaitKey(sessionId: string, entryId: string): string
  isActiveBotTargetWait(live: Live, entryId: string, now?: number): boolean
  update(live: Live, changes: Partial<SessionView>): void
  nextId(live: Live, prefix?: string): string
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  readKind(
    record: SessionRecord,
    kind: ThreadEntry['kind'],
  ): Promise<{ head: ThreadHead; entries: PositionedEntry[] } | null>
  persist(live: Live): void
  titleOf(live: Live): string
  stopWaiting(live: Live): void
}

/** Cards that ask the user to let a Bot work on another computer or in another project. */
export class BotTargetCards {
  /** 正在将 SQLite 中未结算的历史 `bot_target_access` 卡片写回终态的去重任务表。 */
  private readonly settlingStoredBotTargets = new Map<string, Promise<void>>()

  constructor(private readonly host: BotTargetCardsHost) {}

  /**
   * 校验并收敛 live 会话中所有 `bot_target_access` 卡片：
   * - 正常存活（存在活跃 waiter 且未过 `expiresAt`）且未强制结束的卡片保持可交互，不破坏回合后答复；
   * - 无活跃 waiter、已超时过期、或会话关闭/卸载/退出强制结算的未决卡片统一结算为终态（`expired`/`ended`），
   *   同步清理 `live.origins` / `live.lateCards` / `botTargetWaits` 定时器，并持久化与刷新 `needsYou`。
   */
  reconcileBotTargetAccess(
    live: Live,
    options: {
      force?: 'ended' | 'expired'
      notify?: boolean
      persistNow?: boolean
    } = {},
  ): boolean {
    const now = this.host.now()
    const force = options.force
    const candidates = new Set<string>()
    for (const [requestId, entryId] of live.origins) {
      if (requestId.startsWith('bot-target:')) candidates.add(entryId)
    }
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'bot_target_access' && entry.outcome === null) candidates.add(entry.id)
    }
    for (const wait of this.host.botTargetWaits.values()) {
      if (wait.sessionId === live.id) candidates.add(wait.entryId)
    }
    if (candidates.size === 0) return false

    let changed = false
    let updatedEntries = false
    const resolves: Array<{
      resolve: (answer: BotTargetAccessAnswer) => void
      decision: 'ended' | 'expired'
    }> = []

    for (const entryId of candidates) {
      const waitKey = this.host.botTargetWaitKey(live.id, entryId)
      const wait = this.host.botTargetWaits.get(waitKey)
      const entry = live.thread.byId[entryId]
      const openEntry = entry?.kind === 'bot_target_access' && entry.outcome === null ? entry : null
      const expiresAt = openEntry?.expiresAt ?? wait?.expiresAt
      const expired = expiresAt !== undefined && now >= expiresAt

      // While a replay goes in, the card is out of the thread until its end.
      const aside = !entry && live.replaying
      if (!force && wait && (openEntry || aside) && !expired) continue

      const decision: 'ended' | 'expired' =
        force === 'expired' || expired ? 'expired' : (force ?? 'ended')

      if (wait) {
        clearTimeout(wait.timer)
        this.host.botTargetWaits.delete(waitKey)
        resolves.push({ resolve: wait.resolve, decision })
        changed = true
      }
      if (live.origins.delete(`bot-target:${entryId}`)) changed = true
      if (live.lateCards.delete(entryId)) changed = true
      if (openEntry) {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { outcome: { decision } },
          },
        ])
        changed = true
        updatedEntries = true
      }
    }

    if (!changed) return false
    this.host.stopWaiting(live)
    if (options.notify !== false) {
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    if (updatedEntries && options.persistNow !== false && !this.host.stopped()) {
      this.host.checkpoint(live)
    }
    for (const item of resolves) item.resolve({ decision: item.decision })
    return true
  }

  /**
   * 非 live 会话从 SQLite 读到未结算的 `bot_target_access` 卡片（无活跃 waiter）时，
   * 将其按超时或会话结束结算为终态并写回 SQLite，避免重启后历史记录持续停留在 `outcome: null`。
   */
  async persistStaleBotTargetCards(
    record: SessionRecord,
    entries?: readonly ThreadEntry[],
  ): Promise<void> {
    if (this.host.stopped() || !this.host.deps.threads || this.host.live.has(record.id)) return
    if (
      entries &&
      !entries.some((entry) => entry.kind === 'bot_target_access' && entry.outcome === null)
    ) {
      return
    }
    const existing = this.settlingStoredBotTargets.get(record.id)
    if (existing) {
      await existing
      return
    }
    const run = (async () => {
      const stored = await this.host.readKind(record, 'bot_target_access')
      if (
        !stored ||
        this.host.stopped() ||
        this.host.live.has(record.id) ||
        !this.host.has(record.id)
      )
        return
      const now = this.host.now()
      const updated: PositionedEntry[] = []
      for (const item of stored.entries) {
        if (item.entry.kind !== 'bot_target_access' || item.entry.outcome !== null) continue
        if (this.host.botTargetWaits.has(this.host.botTargetWaitKey(record.id, item.entry.id)))
          continue
        const next = settled(item.entry, now)
        if (next !== item.entry) updated.push({ pos: item.pos, entry: next })
      }
      if (updated.length === 0) return
      try {
        await this.host.deps.threads!.write(record.id, { head: stored.head, entries: updated })
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not persist settled bot_target_access cards for session ${record.id}: ${(error as Error).message}`,
        )
      }
    })().finally(() => {
      if (this.settlingStoredBotTargets.get(record.id) === run) {
        this.settlingStoredBotTargets.delete(record.id)
      }
    })
    this.settlingStoredBotTargets.set(record.id, run)
    await run
  }

  /** Records an immediately-applied Bot target authorization receipt line (no confirmation wait). */
  botTargetAccessApplied(
    sessionId: string,
    ask: BotTargetAccessAsk,
    outcome: BotTargetAccessOutcome,
  ): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: BotTargetAccessEntry = {
      kind: 'bot_target_access',
      id: this.host.nextId(live),
      ...ask,
      expiresAt: this.host.now(),
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
    if (live.saved) this.host.persist(live)
    return entry.id
  }

  /** Prompts a Just-In-Time target authorization card for a Bot accessing an unassigned host/project. */
  botTargetAccessAsked(
    sessionId: string,
    ask: BotTargetAccessAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotTargetAccessAnswer> } | null {
    if (this.host.stopped()) return null
    const live = this.host.live.get(sessionId)
    // 会话已开始关闭或移除时不再挂入新的授权卡片，避免落盘出无法响应的孤儿卡片。
    if (!live || live.closing || live.removing) return null
    const expiresAt = this.host.now() + waitMs
    const entry: BotTargetAccessEntry = {
      kind: 'bot_target_access',
      id: this.host.nextId(live),
      ...ask,
      expiresAt,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    const waitKey = this.host.botTargetWaitKey(sessionId, entry.id)
    // 先注册活跃 waiter 并将条目写入线程，再登记 live.origins 与触发 touch/badge，
    // 保证任意时刻 live.origins 中存在 bot-target:* 时，thread 条目与 botTargetWaits 均已就绪。
    const answer = new Promise<BotTargetAccessAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBotTargetAccess(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.botTargetWaits.set(waitKey, {
        sessionId,
        entryId: entry.id,
        botId: ask.botId,
        expiresAt,
        timer,
        resolve,
      })
    })
    this.host.emit(live, [{ op: 'entry.add', entry }])
    live.origins.set(`bot-target:${entry.id}`, entry.id)
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    const body = ask.handoff
      ? t('attention.botHandoffAsk', { bot: ask.botName, to: ask.handoff.name })
      : t('attention.botTargetAccess', { bot: ask.botName, host: ask.hostName })
    this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
      id: entry.id,
    })
    return { entryId: entry.id, answer }
  }

  /** Handles a user's allow_once / allow_permanent / decline decision on a Bot target card. */
  answerBotTargetAccess(
    sessionId: string,
    entryId: string,
    decision: BotTargetAccessDecision,
    projectMode?: BotHostProjectMode,
    projectPaths?: string[],
    device?: FromDevice,
    level?: BotGrantLevel,
    registerProject?: boolean,
    unregisterProject?: boolean,
  ): void {
    const record = this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    if (!live) {
      // 会话已不在内存中时，顺带异步收敛 SQLite 中可能残留的未决卡片，再返回 gone。
      void this.persistStaleBotTargetCards(record)
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'bot_target_access') {
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    const waitKey = this.host.botTargetWaitKey(sessionId, entryId)
    const wait = this.host.botTargetWaits.get(waitKey)
    const expired = this.host.now() >= entry.expiresAt
    if (entry.outcome === null && (!wait || expired)) {
      // 卡片已无活跃 waiter 或已过超时时间：立刻收敛为终态并清除 needsYou，避免界面残留可点击按钮。
      this.settleBotTargetAccess(sessionId, entryId, {
        decision: expired ? 'expired' : 'ended',
      })
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.outcome !== null || !wait) {
      if (live.origins.has(`bot-target:${entryId}`) || live.lateCards.has(entryId)) {
        this.reconcileBotTargetAccess(live)
      }
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'decline') {
      this.settleBotTargetAccess(sessionId, entryId, { decision: 'decline' }, device)
      return
    }
    if (entry.handoff) {
      const always = entry.handoff.external?.always === true && decision === 'allow_permanent'
      if (decision !== 'allow_once' && !always) {
        throw invalidParams('Handing on a job can only be allowed once or declined.')
      }
      this.settleBotTargetAccess(
        sessionId,
        entryId,
        { decision, projectMode: 'selected_projects', projectPaths: [] },
        device,
      )
      return
    }
    const promote = registerProject === true
    const unregister = unregisterProject === true
    if (promote && unregister) {
      throw invalidParams('registerProject and unregisterProject cannot both be true.')
    }
    if (
      promote &&
      (decision !== 'allow_permanent' || entry.requestedFolder !== true || entry.hostId !== null)
    ) {
      throw invalidParams('Only an unregistered local folder can be added as a project.')
    }
    if (entry.registerProjectOnly === true && (!promote || decision !== 'allow_permanent')) {
      throw invalidParams('Confirming this card requires adding the folder as a project.')
    }
    if (
      unregister &&
      (decision !== 'allow_permanent' ||
        entry.unregisterProjectOnly !== true ||
        entry.hostId !== null)
    ) {
      throw invalidParams('Only a local project unregistration card can unregister projects.')
    }
    if (entry.unregisterProjectOnly === true && (!unregister || decision !== 'allow_permanent')) {
      throw invalidParams('Confirming this card requires unregistering the selected project(s).')
    }
    if (entry.unregisterProjectOnly === true && projectMode === 'all_projects') {
      throw invalidParams('Unregistering projects requires explicitly selecting project paths.')
    }
    // A plain folder's card grants that folder alone, whatever the answer names.
    const folder = entry.requestedFolder === true ? entry.requestedProjectPath : null
    const resolvedMode: BotHostProjectMode = folder
      ? 'selected_projects'
      : unregister
        ? 'selected_projects'
        : (projectMode ?? 'selected_projects')
    let resolvedPaths: string[] = folder ? [folder] : []
    if (!folder && resolvedMode === 'selected_projects') {
      const wantKeys = new Set(
        (projectPaths ?? [])
          .map((p) => normalizeBotProjectPath(p, entry.platform))
          .filter((k) => k.length > 0),
      )
      resolvedPaths = entry.availableProjects
        .filter((proj) => wantKeys.has(normalizeBotProjectPath(proj.path, entry.platform)))
        .map((proj) => proj.path)
      if (resolvedPaths.length === 0) {
        throw invalidParams(
          unregister
            ? 'Select at least one registered project to unregister.'
            : 'Select at least one registered project to authorize.',
        )
      }
    }
    // The user may lower the level the card asked for, never raise it. The grant it adds is kept
    // as read or write, while this run stays within what was asked.
    const asked = entry.level ?? 'read'
    const allowed = level ? minGrantLevel(asked, level) : asked
    this.settleBotTargetAccess(
      sessionId,
      entryId,
      {
        decision,
        projectMode: resolvedMode,
        projectPaths: resolvedPaths,
        ...(unregister ? { unregisteredProjects: true as const } : { level: allowed }),
        ...(promote ? { promotedProject: true as const } : {}),
      },
      device,
    )
  }

  /** Records an explicit settled outcome on a Bot target authorization card entry. */
  botTargetAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: BotTargetAccessOutcome,
  ): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'bot_target_access') return
    const waitKey = this.host.botTargetWaitKey(sessionId, entryId)
    const wait = this.host.botTargetWaits.get(waitKey)
    if (wait) {
      clearTimeout(wait.timer)
      this.host.botTargetWaits.delete(waitKey)
    }
    live.origins.delete(`bot-target:${entryId}`)
    live.lateCards.delete(entryId)
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
    this.host.stopWaiting(live)
    this.host.touch(live.id)
    this.host.updateBadge()
    if (!this.host.stopped() && !live.closing) this.host.checkpoint(live)
  }

  /** The grant cards still waiting in a Bot's live sessions. */
  pendingBotTargetAsks(botId: string): BotGrantAsk[] {
    const asks: BotGrantAsk[] = []
    const now = this.host.now()
    for (const live of this.host.live.values()) {
      this.reconcileBotTargetAccess(live)
      for (const id of live.thread.order) {
        const entry = live.thread.byId[id]
        if (entry?.kind !== 'bot_target_access' || entry.botId !== botId) continue
        if (!this.host.isActiveBotTargetWait(live, entry.id, now)) continue
        asks.push({
          sessionId: live.id,
          entryId: entry.id,
          projectName: entry.requestedProjectName,
          hostId: entry.hostId,
          hostName: entry.hostName,
          level: entry.level ?? 'read',
          expiresAt: entry.expiresAt,
          ...(entry.handoff ? { handoff: entry.handoff } : {}),
          ...(entry.registerProjectOnly ? { registerProjectOnly: true as const } : {}),
          ...(entry.unregisterProjectOnly
            ? {
                unregisterProjectOnly: true as const,
                unregisterProjectCount: entry.availableProjects.length,
              }
            : {}),
          ...(entry.existingFolderGrantLevel
            ? { existingFolderGrantLevel: entry.existingFolderGrantLevel }
            : {}),
        })
      }
      for (const id of live.thread.order) {
        const entry = live.thread.byId[id]
        if (entry?.kind !== 'bot_ssh_access' || entry.botId !== botId) continue
        if (entry.outcome !== null || !this.host.botSshWaits.has(live.id, entry.id)) continue
        asks.push({
          sessionId: live.id,
          entryId: entry.id,
          projectName: null,
          hostName: entry.endpoint,
          level: 'read',
          expiresAt: entry.expiresAt,
          ssh: { alias: entry.alias, level: entry.level },
        })
      }
    }
    return asks.sort((a, b) => a.expiresAt - b.expiresAt)
  }

  settleBotTargetAccess(
    sessionId: string,
    entryId: string,
    answer: BotTargetAccessAnswer,
    device?: FromDevice,
  ): void {
    const waitKey = this.host.botTargetWaitKey(sessionId, entryId)
    const wait = this.host.botTargetWaits.get(waitKey)
    if (wait) {
      clearTimeout(wait.timer)
      this.host.botTargetWaits.delete(waitKey)
    }
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot-target:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      let updated = false
      if (entry?.kind === 'bot_target_access' && entry.outcome === null) {
        const outcome: BotTargetAccessOutcome =
          answer.decision === 'allow_once' || answer.decision === 'allow_permanent'
            ? {
                decision: answer.decision,
                projectMode: answer.projectMode,
                projectPaths: answer.projectPaths,
                ...(answer.level ? { level: answer.level } : {}),
                ...(answer.promotedProject ? { promotedProject: true as const } : {}),
                ...(answer.unregisteredProjects ? { unregisteredProjects: true as const } : {}),
              }
            : { decision: answer.decision }
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { outcome, ...(device ? { device } : {}) },
          },
        ])
        updated = true
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
      // 终态变更立刻落盘，避免在 checkpoint 防抖窗口内进程强杀导致 SQLite 残留 outcome=null。
      if (updated && !this.host.stopped() && !live.closing) this.host.checkpoint(live)
    } else {
      const record = this.host.records.get(sessionId)
      if (record) void this.persistStaleBotTargetCards(record)
    }
    wait?.resolve(answer)
  }
}
