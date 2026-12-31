// Requests answered with nobody there: Routines, workflow steps and Bot work.

import { effectiveTaskPermissionLevel, effectiveModeOf } from '@shared/permission-modes'
import type { PermissionScope } from '@shared/routines'
import { type ToolEntry, harnessOf, type ThreadEntry } from '@shared/thread'
import { riskyRequest } from '../command-safety'
import type { PermissionRequest } from '../connection'
import { t } from '../i18n'
import { isRanked, modeRank } from '../started-mode'
import {
  resolvedScopeAnswer,
  isOutsideStepAllowedPaths as checkOutsideStepAllowedPaths,
} from '../routines/scope'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps, BotWorkPermissionSnapshot } from './deps'
import { STEP_SCOPE } from './constants'
import { workDir } from './worktree-records'
import { unattendedQuestionReason as evaluateUnattendedQuestionReason } from './unattended-questions'
import { buildBotWorkPermissionSnapshot as buildBotWorkPermissionSnapshotHelper } from './native-caller'

/** What it needs of the session manager. */
export interface UnattendedAnswersHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly autoFixSessions: Set<string>
  scopeExtraRoots(live: Live): { readRoots: string[]; writeRoots: string[] }
}

/** Answers a request from what a Routine or a step was allowed beforehand. */
export class UnattendedAnswers {
  constructor(private readonly host: UnattendedAnswersHost) {}

  // Permissions.

  /**
   * Whether a routine run's unattended permission boundary still governs `live`:
   * active throughout the initial run turn and any subsequent non-user continuation turns
   * (such as background command wakeups, inter-session callbacks, or limit auto-continuations)
   * until the human user explicitly takes over via a prompt or mode change.
   */
  routineRunActive(live: Live): boolean {
    if (live.record.origin !== 'routine') return false
    if (this.host.deps.routine?.current?.isRunActive?.(live.id) === false) {
      live.routineTurnEnded = true
    }
    if (!live.routineTurnEnded) return true
    return !live.routineUserTakenOver
  }

  /** Whether a standalone full-access routine currently permits outside reads/searches. */
  routineAllowsOutsideReads(live: Live): boolean {
    return (
      this.routineRunActive(live) &&
      !live.record.bot &&
      live.record.permissionPolicy?.level === 'full-access'
    )
  }

  /** The `allow_once` option the run's scope allows, or null when the request waits. */
  routineAnswer(live: Live, scope: PermissionScope, request: PermissionRequest): string | null {
    // A plan, user question and an MCP server's request are the user's to answer, whatever the scope.
    if (request.plan !== undefined || request.elicitation || request.questions) return null
    if (request.mustAsk) return null
    const entry = live.thread.byId[request.toolEntryId]
    if (entry?.kind !== 'tool') return null
    if (live.record.origin === 'bot_work' && request.risk === 'destructive') {
      return null
    }
    const { readRoots, writeRoots } = this.host.scopeExtraRoots(live)
    const allowOutsideReads = this.routineAllowsOutsideReads(live)
    return resolvedScopeAnswer(
      scope,
      workDir(live.record),
      {
        toolKind: entry.toolKind,
        locations: entry.locations.map((location) => location.path),
        options: request.options,
      },
      this.host.deps.platform,
      readRoots,
      {
        ...(allowOutsideReads ? { allowOutsideReads: true } : {}),
        ...(writeRoots.length > 0 ? { writeRoots } : {}),
      },
    )
  }

  /** Classifies a pending Bot work session request and whether the Bot is forbidden to self-approve it. */
  buildBotWorkPermissionSnapshot(
    live: Live,
    requestId: string,
    tool: ToolEntry | undefined,
    permission: NonNullable<ToolEntry['permission']>,
    mcpTool?: { server: string; tool: string } | null,
  ): BotWorkPermissionSnapshot | null {
    const { readRoots, writeRoots } = this.host.scopeExtraRoots(live)
    return buildBotWorkPermissionSnapshotHelper({
      live,
      requestId,
      tool,
      permission,
      mcpTool,
      hostId: this.host.deps.hostId ?? null,
      platform: this.host.deps.platform,
      defaultTitle: t('attention.permission'),
      readRoots,
      writeRoots,
    })
  }

  /**
   * Resolves the automatic `allow_once` answer for a workflow step (or policy-governed unranked
   * sub/remote session) according to its unified `WorkflowPermissionMode`:
   * - `full-access`: auto-approves all plain tool requests across every harness.
   * - `auto`: auto-approves non-risky in-workspace edits, commands and web fetches only when the
   *   harness is unranked or clamped below rank 3; native rank-3 harnesses keep their own boundary.
   * - `accept-edits`: auto-approves non-risky in-workspace reads/edits only when the harness is
   *   unranked or clamped below rank 2; never auto-approves shell commands.
   * - `ask`: never auto-approves; always prompts the user.
   * - `null` (legacy task without a policy): falls back to non-risky in-workspace `STEP_SCOPE`.
   */
  stepAnswer(live: Live, request: PermissionRequest): string | null {
    if (
      request.plan !== undefined ||
      request.elicitation ||
      request.questions ||
      request.mustAsk ||
      request.nonBlocking
    ) {
      return null
    }
    const entry = live.thread.byId[request.toolEntryId]
    if (entry?.kind === 'tool' && entry.question !== undefined) return null
    const policy = live.taskPermission ?? live.record.permissionPolicy ?? null
    const level = effectiveTaskPermissionLevel({
      agentId: live.record.agentId,
      config: live.thread.session.config,
      policy,
    })
    if (level === 'full-access') {
      return request.options.find((option) => option.kind === 'allow_once')?.id ?? null
    }
    if (level === 'ask') return null
    if (entry?.kind !== 'tool') return null
    const heuristicRisky = riskyRequest(entry.toolKind, entry.rawInput, request.shell)
    if (request.risk === 'destructive' || request.risk === 'risky' || heuristicRisky) {
      return null
    }
    const harness = harnessOf(live.record.agentId)
    const liveEffective = effectiveModeOf(live.record.agentId, live.thread.session.config)
    const liveRank =
      isRanked(harness) && liveEffective && !liveEffective.planning
        ? modeRank(harness, liveEffective.value)
        : null
    if (level === 'auto') {
      if (liveRank !== null && liveRank >= 3) return null
      return resolvedScopeAnswer(
        { level: 'commands', web: true },
        workDir(live.record),
        {
          toolKind: entry.toolKind,
          locations: entry.locations.map((location) => location.path),
          options: request.options,
        },
        this.host.deps.platform,
      )
    }
    if (level === 'accept-edits') {
      if (liveRank !== null && liveRank >= 2) return null
      return resolvedScopeAnswer(
        { level: 'edit', web: false },
        workDir(live.record),
        {
          toolKind: entry.toolKind,
          locations: entry.locations.map((location) => location.path),
          options: request.options,
        },
        this.host.deps.platform,
      )
    }
    if (live.record.origin !== 'task' || !this.host.deps.task?.current?.working(live.id)) {
      return null
    }
    return resolvedScopeAnswer(
      STEP_SCOPE,
      workDir(live.record),
      {
        toolKind: entry.toolKind,
        locations: entry.locations.map((location) => location.path),
        options: request.options,
      },
      this.host.deps.platform,
    )
  }

  /** Effective workflow `allowed_paths` on `live`, inheriting from parent for native subagents. */
  effectiveStepAllowedPaths(live: Live): readonly string[] | undefined {
    if (live.stepAllowedPaths && live.stepAllowedPaths.length > 0) return live.stepAllowedPaths
    if (live.record.origin !== 'subagent') return undefined
    let current: SessionRecord | undefined = live.record
    const seen = new Set<string>()
    while (current && current.origin === 'subagent' && current.parentId !== null) {
      if (seen.has(current.id)) return undefined
      seen.add(current.id)
      const parentLive = this.host.live.get(current.parentId)
      if (parentLive?.stepAllowedPaths && parentLive.stepAllowedPaths.length > 0) {
        return parentLive.stepAllowedPaths
      }
      const parentRecord: SessionRecord | undefined =
        parentLive?.record ?? this.host.records.get(current.parentId)
      if (parentRecord?.stepAllowedPaths && parentRecord.stepAllowedPaths.length > 0) {
        return parentRecord.stepAllowedPaths
      }
      current = parentRecord
    }
    return undefined
  }

  /** Whether a workflow step's `allowed_paths` constraint blocks auto-approving this tool write. */
  isOutsideStepAllowedPaths(live: Live, entry: ThreadEntry | undefined): boolean {
    const allowed = this.effectiveStepAllowedPaths(live)
    if (!allowed || allowed.length === 0) return false
    // Fail closed when the tool entry is missing or unclassifiable under an active allowlist.
    if (entry?.kind !== 'tool') return true
    return checkOutsideStepAllowedPaths({
      allowedPaths: allowed,
      projectPath: workDir(live.record),
      toolKind: entry.toolKind,
      locations: entry.locations,
      platform: this.host.deps.platform,
    })
  }

  unattendedQuestionReason(live: Live): string | null {
    return evaluateUnattendedQuestionReason(live, {
      autoFix: this.host.autoFixSessions.has(live.id),
      routineRunActive: this.routineRunActive(live),
      servingHandoff: this.host.deps.botMainServingHandoff?.(live.id) === true,
      botChannelChat: this.host.deps.botMainChannelChat?.(live.id) === true,
    })
  }
}
