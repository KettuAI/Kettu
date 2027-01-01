// Handing work to another agent.

import type { RemoteStarterRef } from '@shared/host-dispatch'
import type {
  SessionSummary,
  DelegateUnavailableReason,
  AgentStatus,
  DelegateAgentsResult,
  DelegateTargetAgent,
  RemoteDelegationRecordParams,
} from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { BotSessionRef } from '@shared/bots'
import type { BotToolSet } from '@shared/bot-tools'
import type { PermissionScope } from '@shared/routines'
import { piPermissionModesEnabled } from '@shared/settings'
import {
  type AgentId,
  type SessionProviderView,
  type UserContent,
  type FromSession,
  type FromDevice,
  type Patch,
  harnessOf,
  type RemoteDelegationEntry,
} from '@shared/thread'
import { startedPatch, agentEntryBefore } from '../artifacts/entries'
import { startModeIn } from '../agent-options'
import { notFound, HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { busyError } from './notices'
import { toolAgentStatus } from '../session-tools/status'
import {
  type StartedScope,
  type ModeRank,
  type RankedHarness,
  isRanked,
  startedCeiling,
  inheritedMode,
  defaultMode,
  startedMode,
  startableModes,
  modeLabel,
  FULL_ACCESS_RANK,
} from '../started-mode'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { Live, StartedModeAsk, TurnSender } from './live'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface DelegationHost {
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  readonly hostId: string
  readonly reportsSent: Map<string, number>
  readonly now: () => number
  recordOf(sessionId: string): SessionRecord
  isArchived(record: SessionRecord): boolean
  isTeardownPending(sessionId: string): boolean
  /** Whether the session is moving to another project, so it cannot take a child now. */
  isMoving(sessionId: string): boolean
  isProjectArchived(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ): boolean
  inheritanceScope(
    callerId: string,
    target?: { projectPath?: string | null; hostId?: string | null },
  ): StartedScope
  resolvedStarterRank(sessionId: string): Promise<ModeRank | null>
  allowsAgentFullAccess(agentId: AgentId): boolean
  revive(sessionId: string): Promise<Live>
  carriedOptions(callerId: string, agentId: AgentId): Record<string, string | boolean>
  startModeOf(agentId: AgentId): Record<string, string>
  toolName(sessionId: string): string
  create(
    params: {
      agentId: AgentId
      projectPath: string | null
      requestedProjectPath?: string
      /** The project it is started from, when others may have the folder too. */
      projectOwner?: string
      parentId?: string
      options?: Record<string, string | boolean>
      /** 显式指定模型服务商；传 null 表示显式切回官方账号；省略时沿用默认配置。 */
      provider?: SessionProviderView | null
      prompt?: UserContent[]
      preparedId?: string
      /** The session whose agent started it through the session tools. */
      startedBy?: string
      /** What the mode of a session an agent starts is held to. */
      startedMode?: StartedModeAsk
      /** Server-side host identity of the parent session when started across hosts. */
      parentHostId?: string
      /** Server-side host identity where the child session will execute. */
      targetHostId?: string
      /** Whose prompt the first message is, when another session's agent sends it. */
      from?: FromSession
      /** The paired device that sent the first message. */
      device?: FromDevice
      /** Its title, when another session's agent starts it; the prompt's first line otherwise. */
      title?: string
      /** Optional BCP 47 UI language tag of the client sending the first message. */
      language?: string
      /** A new worktree to work in (cut from `base`), or `{ path }` for an existing active worktree; omitted on a sub-session to inherit its parent's. */
      worktree?: { base?: string; branch?: string; repositories?: string[] } | { path: string }
      /** 已校验存在的关联 worktree（续用已有 worktree 时显式绑定，优先于父会话继承且不重新 prepare）。 */
      existingWorktree?: WorktreeRecord
      /** A role to start as, by its reference. */
      role?: string
      /** Permission ceiling enforced on this session (e.g. remote Bot work sessions). */
      scope?: PermissionScope
      /** Optional permission preset for remote Bot work sessions (`main`, or `full-access` for trusted `handoff`). */
      permissionMode?: WorkflowPermissionMode | null
      /** Optional relative file/folder allowlist constraining auto-approved edits (e.g. remote workflow steps). */
      allowedPaths?: string[]
      /** Bot ownership metadata for remote Bot work sessions (`origin: 'bot_work'`). */
      bot?: BotSessionRef
      /** What a remote Bot work session is told about delivering its change. */
      botContext?: string
      botTools?: BotToolSet
      /** The Bot asked for the current branch, followed only where the project's setting allows it. */
      currentBranch?: boolean
      /** Set false to skip adding the folder to the main sidebar project list (used by Bot extra folders). */
      registerProject?: boolean
      /** No project was named, so it works where its starter does. */
      inStarterFolder?: boolean
      /**
       * Optional authorized grant roots that must contain the resolved `projectPath` via realpath
       * (enforced for remote Bot subdirectory dispatches to prevent symlink escapes).
       */
      authorizedRoots?: string[]
      /** Cross-host starter reference marking this session as a leaf node (max hop depth = 1). */
      remoteStartedBy?: RemoteStarterRef
      /**
       * Internal non-persisted starter session id used only to resolve the initial permission
       * ceiling of a detached top-level session without persisting `startedBy`.
       */
      modeStarterId?: string
      /** Internal: the desktop app its starter's browser is in, whose browser it uses too. */
      followedBrowser?: TurnSender | null
      /** Internal: the session that starts it came through a channel, read when it asked. */
      startedOutside?: boolean
      /** The client's id of this start: a retry with it gets the same session. */
      requestId?: string
      /** The user took the agent that was set rather than picking one, so a plugin may route it. */
      routable?: true
    },
    portId?: string,
  ): Promise<SessionSummary>
  starterRank(sessionId: string): ModeRank | null
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  nextId(live: Live, prefix?: string): string
  persist(live: Live): void
  touch(sessionId: string): void
  inFrontForUnread(sessionId: string, sender?: TurnSender | null): boolean
  updateBadge(): void
}

/** Starts work with another agent and notes what went to another computer. */
export class Delegation {
  constructor(private readonly host: DelegationHost) {}

  /**
   * Validates that `parentId` can parent a new child session, enforcing the same single-level
   * session-tree depth (`parentId === null`) and archive boundaries as manual delegation.
   */
  assertValidParentForChild(
    parentId: string,
    options: { allowNonUserOrigin: boolean },
  ): SessionRecord {
    const parent = this.host.recordOf(parentId)
    if (this.host.live.get(parentId)?.prepared) throw notFound(t('session.notFound'))
    if (this.host.isMoving(parentId)) throw busyError('closed')
    if (parent.parentId !== null || parent.origin === 'subagent') {
      throw new HostError('restricted', t('session.subSessionNested'))
    }
    if (!options.allowNonUserOrigin && parent.origin !== 'user') {
      throw new HostError('restricted', t('session.subSessionNotUser'))
    }
    if (this.host.isArchived(parent) || this.host.isTeardownPending(parent.id)) {
      throw new HostError('restricted', t('session.archived'))
    }
    if (this.host.isProjectArchived(parent)) {
      throw new HostError('restricted', t('session.projectArchived'))
    }
    return parent
  }

  /**
   * Why a session cannot manually delegate tasks to another agent, or null when allowed.
   * Nesting depth is determined solely by the session tree (`parentId === null`): top-level user
   * sessions launched via `start_session` carry `startedBy` provenance metadata and remain
   * eligible to delegate, while child sessions (`parentId !== null`) cannot nest further.
   */
  private delegateUnavailableReason(record: SessionRecord): DelegateUnavailableReason | null {
    if (record.origin !== 'user') return 'not_user_session'
    if (record.parentId !== null) return 'nested_session'
    if (this.host.isArchived(record)) return 'archived'
    if (this.host.isProjectArchived(record)) return 'project_archived'
    return null
  }

  /** Whether `harness` exposes Kettu's ranked permission modes on this host. */
  isRankedTarget(harness: HarnessId): harness is RankedHarness {
    return (
      isRanked(harness) && (harness !== 'pi' || piPermissionModesEnabled(this.host.deps.settings()))
    )
  }

  /**
   * Lists agents on this host available for manual task delegation from `sessionId`, together with
   * each target agent's #2727 permission ceiling and inherited default mode.
   */
  async delegateAgents(
    sessionId: string,
    agentStatuses: readonly AgentStatus[],
    defaultModeOf?: (agentId: AgentId, callerId: string) => Promise<string | null>,
  ): Promise<DelegateAgentsResult> {
    const record = this.host.recordOf(sessionId)
    if (this.host.live.get(sessionId)?.prepared) throw notFound(t('session.notFound'))
    const reason = this.delegateUnavailableReason(record)
    if (reason !== null) return { canDelegate: false, reason, agents: [] }

    const scope = this.host.inheritanceScope(sessionId, {
      projectPath: record.projectPath,
      hostId: this.host.hostId,
    })
    const starter = await this.host.resolvedStarterRank(sessionId)
    const listed = agentStatuses.flatMap((status) => {
      const state = toolAgentStatus(status)
      return state && state !== 'not_installed' ? [{ status, state }] : []
    })

    const agents: DelegateTargetAgent[] = await Promise.all(
      listed.map(async ({ status, state }) => {
        const harness = harnessOf(status.id)
        if (!this.isRankedTarget(harness)) {
          return {
            id: status.id,
            name: status.name,
            harnessId: status.harnessId,
            harnessName: status.harnessName,
            isCurrent: status.id === record.agentId,
            status: state,
            modes: [],
            inheritedMode: null,
          }
        }
        const allowFullAccess = this.host.allowsAgentFullAccess(status.id)
        let ceiling: ModeRank
        let defaultId: string
        if (scope === 'same-scope' && starter !== null) {
          ceiling = startedCeiling(starter, harness, null, scope)
          defaultId = inheritedMode(harness, ceiling, { allowFullAccess })
        } else {
          const configured =
            startModeIn(this.host.deps.settings(), status.id) ??
            (await defaultModeOf?.(status.id, sessionId)) ??
            defaultMode(harness)
          ceiling = startedCeiling(starter, harness, configured, scope)
          defaultId = startedMode(harness, configured, ceiling, { allowFullAccess })
        }
        const allowed = startableModes(harness, ceiling, { allowFullAccess })
        const modes = allowed.map((id) => ({ id, ...modeLabel(harness, id) }))
        return {
          id: status.id,
          name: status.name,
          harnessId: status.harnessId,
          harnessName: status.harnessName,
          isCurrent: status.id === record.agentId,
          status: state,
          modes,
          inheritedMode: { id: defaultId, name: modeLabel(harness, defaultId).name },
        }
      }),
    )

    return { canDelegate: true, agents }
  }

  /**
   * Manually delegates a user-authored task from `params.sessionId` directly to `params.agentId`
   * in a child session on the same host and project. Enforces #2727 server-authoritative permission
   * inheritance and reports completion or failure back to the parent session.
   */
  async delegate(
    params: {
      sessionId: string
      agentId: AgentId
      content: UserContent[]
      mode?: string
      title?: string
      language?: string
    },
    agentStatuses: readonly AgentStatus[],
    device?: FromDevice,
  ): Promise<SessionSummary> {
    const parent = this.host.recordOf(params.sessionId)
    if (this.host.live.get(params.sessionId)?.prepared) throw notFound(t('session.notFound'))
    const reason = this.delegateUnavailableReason(parent)
    if (reason === 'not_user_session') {
      throw new HostError('restricted', t('session.delegate.notUserSession'))
    }
    if (reason === 'nested_session') {
      throw new HostError('restricted', t('session.delegate.nestedSession'))
    }
    if (reason === 'archived') {
      throw new HostError('restricted', t('session.archived'))
    }
    if (reason === 'project_archived') {
      throw new HostError('restricted', t('session.projectArchived'))
    }

    const targetStatus = agentStatuses.find((status) => status.id === params.agentId)
    const targetState = targetStatus ? toolAgentStatus(targetStatus) : null
    if (!targetStatus || !targetState) {
      throw invalidParams(t('session.delegate.agentUnavailable', { agent: params.agentId }))
    }
    if (targetState === 'not_installed') {
      throw new HostError('restricted', t('agent.notInstalled', { agent: targetStatus.name }))
    }
    if (targetState === 'installing') {
      throw new HostError('busy', t('agent.busyInstalling', { agent: targetStatus.name }))
    }

    if (params.mode !== undefined) {
      const harness = harnessOf(params.agentId)
      if (!this.isRankedTarget(harness)) {
        throw invalidParams(t('session.delegate.modeUnsupported', { agent: targetStatus.name }))
      }
      if (!startableModes(harness, FULL_ACCESS_RANK).includes(params.mode)) {
        throw invalidParams(
          t('session.delegate.modeInvalid', { agent: targetStatus.name, mode: params.mode }),
        )
      }
    }

    const hasContent = params.content.some((item) =>
      item.type === 'text' ? item.text.trim().length > 0 : true,
    )
    if (!hasContent) {
      throw invalidParams(t('session.delegate.emptyPrompt'))
    }

    // Revive a closed parent into memory (without starting its agent) so `starterRank` reads its
    // real persisted config and `session_started` is emitted cleanly into its thread.
    const parentLive =
      this.host.live.get(params.sessionId) ?? (await this.host.revive(params.sessionId))
    // User-initiated delegation resets report pausing so the child's result always returns.
    this.host.reportsSent.delete(params.sessionId)

    const options = {
      ...this.host.carriedOptions(params.sessionId, params.agentId),
      ...this.host.startModeOf(params.agentId),
    }
    const from: FromSession = {
      sessionId: params.sessionId,
      title: this.host.toolName(params.sessionId),
    }
    const summary = await this.host.create({
      agentId: params.agentId,
      projectPath: parent.projectPath,
      parentId: params.sessionId,
      options,
      prompt: params.content,
      startedBy: params.sessionId,
      startedMode: {
        starter: this.host.starterRank(params.sessionId),
        wanted: params.mode ?? null,
      },
      parentHostId: this.host.hostId,
      targetHostId: this.host.hostId,
      from,
      ...(device ? { device } : {}),
      ...(params.title === undefined ? {} : { title: params.title }),
      ...(params.language === undefined ? {} : { language: params.language }),
    })
    this.host.emit(parentLive, [
      startedPatch(parentLive.thread, summary.id, () => this.host.nextId(parentLive)),
    ])
    parentLive.used = true
    this.host.persist(parentLive)
    this.host.touch(parentLive.id)
    return summary
  }

  /**
   * Records a user-initiated cross-host delegation notice (`phase: 'started'`) or its completion
   * or failure report (`phase: 'report'`) in the origin session's thread. Idempotent by
   * `delegationId` and `phase` so reconnects or duplicate events never append duplicate entries.
   */
  async recordRemoteDelegation(params: RemoteDelegationRecordParams): Promise<{ entryId: string }> {
    this.host.recordOf(params.sessionId)
    if (this.host.live.get(params.sessionId)?.prepared) throw notFound(t('session.notFound'))
    const live = this.host.live.get(params.sessionId) ?? (await this.host.revive(params.sessionId))
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const existing = live.thread.byId[live.thread.order[i]!]
      if (
        existing?.kind === 'remote_delegation' &&
        existing.delegationId === params.delegationId &&
        existing.phase === params.phase
      ) {
        return { entryId: existing.id }
      }
    }
    const entry: RemoteDelegationEntry = {
      kind: 'remote_delegation',
      id: this.host.nextId(live),
      delegationId: params.delegationId,
      phase: params.phase,
      targetHostId: params.targetHostId,
      targetHostName: params.targetHostName,
      ...(params.targetHostPlatform !== undefined
        ? { targetHostPlatform: params.targetHostPlatform }
        : {}),
      targetSessionId: params.targetSessionId,
      targetProjectPath: params.targetProjectPath,
      targetProjectName: params.targetProjectName,
      targetAgentId: params.targetAgentId,
      targetAgentName: params.targetAgentName,
      targetTitle: params.targetTitle,
      ...(params.promptPreview !== undefined ? { promptPreview: params.promptPreview } : {}),
      ...(params.outcome !== undefined ? { outcome: params.outcome } : {}),
      ...(params.summary !== undefined ? { summary: params.summary } : {}),
      ...(params.error !== undefined ? { error: params.error } : {}),
      at: params.at ?? this.host.now(),
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    live.used = true
    if (params.phase === 'report' && !this.host.inFrontForUnread(live.id, live.sender)) {
      live.unread = true
    }
    this.host.persist(live)
    this.host.touch(live.id)
    if (params.phase === 'report') this.host.updateBadge()
    return { entryId: entry.id }
  }
}
