// Switching to full access while requests wait.

import type { StillRunning } from '@shared/agent-host'
import type { ThreadEntry, ToolEntry, QuestionEnd, PermissionOption } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { Live, PendingRequest } from './live'
import type { BotTargetCards } from './bot-target-cards'

/** What it needs of the session manager. */
export interface FullAccessHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly botTargets: BotTargetCards
  isOutsideStepAllowedPaths(live: Live, entry: ThreadEntry | undefined): boolean
  stillRunning(live: Live): StillRunning | null
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  settlePermission(
    live: Live,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
    end?: QuestionEnd | null,
  ): void
  touch(sessionId: string): void
}

/** Allows what waits once a session has full access. */
export class FullAccess {
  constructor(private readonly host: FullAccessHost) {}

  /** 判断原生子代理会话是否沿 `parentId` 链路隶属于指定父会话（不包含独立 `user` 子会话）。 */
  private subagentBelongsTo(candidate: Live, rootId: string): boolean {
    if (candidate.record.origin !== 'subagent') return false
    let current: SessionRecord | undefined = candidate.record
    const seen = new Set<string>()
    while (current && current.origin === 'subagent' && current.parentId !== null) {
      if (seen.has(current.id)) return false
      seen.add(current.id)
      if (current.parentId === rootId) return true
      current =
        this.host.live.get(current.parentId)?.record ?? this.host.records.get(current.parentId)
    }
    return false
  }

  /** Returns `root` together with all live native subagents belonging to it (excluding user sub-sessions). */
  private fullAccessTargets(root: Live): Live[] {
    const targets: Live[] = [root]
    for (const candidate of this.host.live.values()) {
      if (candidate !== root && this.subagentBelongsTo(candidate, root.id)) {
        targets.push(candidate)
      }
    }
    return targets
  }

  /**
   * 返回完全访问可自动放行的普通阻塞式工具权限请求的 `allow_once` 选项；
   * 提问、计划、MCP 表单/链接、非阻塞卡片、回合外请求以及标为 `destructive` 或命中启发式高危判据的
   * 待审批卡片均返回 `null`，留待用户手动确认。
   */
  private autoAllowOptionForFullAccess(
    target: Live,
    pending: PendingRequest,
  ): PermissionOption | null {
    if (
      pending.questions ||
      pending.plan ||
      pending.elicitation ||
      pending.nonBlocking ||
      pending.outsideTurn ||
      pending.heuristicRisky
    ) {
      return null
    }
    const entry = target.thread.byId[pending.toolEntryId]
    if (entry?.kind === 'tool' && entry.question !== undefined) return null
    if (entry?.kind === 'tool' && entry.permission?.risk === 'destructive') return null
    if (entry?.kind !== 'tool' || entry.permission?.mustAsk) return null
    if (this.host.isOutsideStepAllowedPaths(target, entry)) return null
    return pending.options.find((o) => o.kind === 'allow_once') ?? null
  }

  /**
   * 判断 Antigravity 会话及其原生子代理是否存在会阻塞完全访问切换的未处理卡片。
   * 回合中进入完全访问会自动放行普通非 `destructive` 工具权限请求，因此仅需用户手动处理的卡片
   * （提问、计划、MCP 表单/链接、Kettu 审批卡、回合外请求及 `destructive` 高危命令卡）会阻塞进入；
   * 退出完全访问时任意阻塞式卡片均不允许切换。
   */
  hasBlockingPromptForAgyAccessSwitch(root: Live, enteringFullAccess: boolean): boolean {
    const canAutoAllowToolRequests = enteringFullAccess && root.turn !== null && !root.turn.ended
    for (const target of this.fullAccessTargets(root)) {
      this.host.botTargets.reconcileBotTargetAccess(target)
      const blockingOrigins = Math.max(0, target.origins.size - target.lateCards.size)
      if (
        blockingOrigins > 0 ||
        target.apps.size > 0 ||
        target.setups.size > 0 ||
        target.ask !== null
      ) {
        return true
      }
      for (const pending of target.permissions.values()) {
        if (pending.nonBlocking) continue
        if (
          !canAutoAllowToolRequests ||
          pending.outsideTurn ||
          this.autoAllowOptionForFullAccess(target, pending) === null
        ) {
          return true
        }
      }
      if (
        target.thread.session.status === 'awaiting_permission' &&
        (!canAutoAllowToolRequests || target.permissions.size === 0)
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Returns whether an Antigravity session has active background commands, scheduled jobs, or
   * running subagents that would keep a full-access restart pending indefinitely.
   */
  hasBlockingBackgroundForAgyAccessSwitch(live: Live): boolean {
    if (this.host.stillRunning(live) !== null) return true
    if (live.background || live.scheduled > 0) return true
    if (live.thread.session.waitingBackground === true) return true
    if ((live.thread.session.background ?? []).some((task) => task.status === 'running')) {
      return true
    }
    return this.host.workingSubagents(live).length > 0
  }

  /**
   * 在 Kettu 门控会话选择「本会话始终允许」后，自动放行挂起的普通非高危工具权限请求，
   * 跳过提问、计划、MCP 表单/链接、非阻塞、回合外以及 `destructive` / 启发式高危卡片。
   */
  allowPendingForSessionGate(live: Live): void {
    const by =
      live.record.origin === 'routine'
        ? 'routine'
        : live.record.origin === 'bot_work' || live.record.origin === 'bot_main'
          ? 'bot'
          : live.record.origin === 'task'
            ? 'task'
            : undefined
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      if (live.record.origin === 'user') {
        const entry = live.thread.byId[pending.toolEntryId]
        if (entry?.kind === 'tool' && entry.permission?.risk && entry.permission.risk !== 'safe') {
          continue
        }
      }
      const allow = this.autoAllowOptionForFullAccess(live, pending)
      if (!allow) continue
      this.host.settlePermission(live, requestId, {
        optionId: allow.id,
        kind: allow.kind,
        ...(by ? { by } : {}),
      })
      pending.answer({ optionId: allow.id })
      changed = true
    }
    if (changed) this.host.touch(live.id)
  }

  /**
   * 在切换为完全访问时，对齐 `allowPendingForSessionGate()` 的安全口径，仅对 `root` 及其原生子代理中
   * 回合内普通非高危的阻塞式工具权限请求自动用 `allow_once` 结算放行；
   * 跳过提问、计划、MCP 表单/链接、非阻塞卡片、回合外请求以及 `risk === 'destructive'` 或启发式高危的
   * 待审批卡片，留待用户手动确认。
   */
  allowPendingForFullAccess(root: Live): void {
    for (const target of this.fullAccessTargets(root)) {
      let changed = false
      for (const [requestId, pending] of [...target.permissions]) {
        const allow = this.autoAllowOptionForFullAccess(target, pending)
        if (!allow) continue
        this.host.settlePermission(target, requestId, { optionId: allow.id, kind: allow.kind })
        pending.answer({ optionId: allow.id })
        changed = true
      }
      if (changed) this.host.touch(target.id)
    }
  }
}
