import os from 'node:os'
import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import {
  BOT_TERMINAL_STATUSES,
  holdsBotSlot,
  checkBotExtraFolderSafety,
  type Bot,
  type BotGrantLevel,
  type BotRequest,
  type BotSessionRef,
  type BotView,
  type BotGlobalSettings,
} from '@shared/bots'
import {
  botRoutineLevel,
  botWorktreeForLevel,
  grantLevelForTarget,
  grantLevelOfScope,
  grantLevelRank,
} from '@shared/bot-grants'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { RoutineWaitReason } from '@shared/routine-wait'
import { decodeProviderModelChoice, providerEffortOptionId } from '@shared/agent-providers'
import {
  DEFAULT_ROUTINE_REPORT_POLICY,
  DEFAULT_TIME_LIMIT,
  type PermissionScope,
  type Routine,
  type RoutineRun,
} from '@shared/routines'
import type { ConfigOption } from '@shared/thread'
import type { BotChannelManager } from './channels/manager'
import type { BotChildHandoffOutcome, BotStorage, BotRoleSnapshot } from './storage'
import type { BotManagerDeps } from './manager-deps'
import { makeId, cleanText } from './chat-text'
import type { BotTargets } from './bot-targets'
import { settledParentChildFailure } from './handoff-outcome'
import type { SettledWaitingOutcome } from '../routines/subsessions'

/** What it needs of the Bot manager. */
export interface BotRoutineRunsHost {
  readonly deps: BotManagerDeps
  readonly storage: BotStorage
  readonly channels: BotChannelManager
  readonly bots: Map<string, Bot>
  readonly requests: Map<string, BotRequest>
  readonly requestChildHandoffs: ReadonlyMap<string, BotChildHandoffOutcome[]>
  readonly targets: BotTargets
  now(): number
  globalSettings(): BotGlobalSettings
  load(): Promise<void>
  isBotInFront(bot: Bot): boolean
  refreshRole(botId: string, options?: { forceRead?: boolean }): Promise<BotRoleSnapshot>
  setBotUnread(botId: string, unread: boolean, options?: { emit?: boolean }): Promise<void>
  recordBotWork(botId: string, at?: number): void
  todayCount(botId: string, now: number): number
  emitBotChanged(bot: Bot, options?: { refreshRole?: boolean }): Promise<BotView>
  emitRequest(request: BotRequest): void
  persistRequests(): Promise<void>
  scheduleDrainForBots(botIds: Iterable<string>): void
  syncMainDispatchCard(bot: Bot, request: BotRequest): void
  scheduleMainReport(bot: Bot, request: BotRequest): void
  requestGenerationOf(requestId: string): number
  hasOpenOutgoingHandoff(request: BotRequest): boolean
}

export function isRoutineReport(item: BotRequest): boolean {
  return item.source.kind === 'routine' && !item.parentRequestId
}

type ReportClaim = { generation: number; timeoutPending: boolean }

/** Runs of a Routine that a Bot carries out. */
export class BotRoutineRuns {
  private readonly reportClaims = new WeakMap<BotRequest, ReportClaim>()

  constructor(private readonly host: BotRoutineRunsHost) {}

  reportClaimed(item: BotRequest): boolean {
    return this.reportClaims.get(item)?.generation === this.host.requestGenerationOf(item.id)
  }

  /** A failed send releases only its own claims, not a later rework's. */
  claimReports(items: readonly BotRequest[]): () => void {
    const claims = new Map<BotRequest, ReportClaim>()
    for (const item of items) {
      if (!isRoutineReport(item)) continue
      const claim = { generation: this.host.requestGenerationOf(item.id), timeoutPending: false }
      this.reportClaims.set(item, claim)
      claims.set(item, claim)
    }
    return () => {
      for (const [item, claim] of claims) {
        if (this.reportClaims.get(item) !== claim) continue
        this.reportClaims.delete(item)
        if (claim.timeoutPending) this.reportTimeout(item, claim.generation)
      }
    }
  }

  private reportTimeout(request: BotRequest, generation: number): void {
    const bot = this.host.bots.get(request.botId)
    if (
      !bot ||
      this.host.requests.get(request.id) !== request ||
      this.host.requestGenerationOf(request.id) !== generation ||
      request.status !== 'failed' ||
      request.archivedAt !== null ||
      request.supersededBy
    )
      return
    const claim = this.reportClaims.get(request)
    if (claim?.generation === generation) claim.timeoutPending = true
    else this.host.scheduleMainReport(bot, request)
  }

  // ---------------------------------------------------------------------------
  // Routine <-> Bot bridge (Batch 2)
  // ---------------------------------------------------------------------------

  /**
   * Resolves effective agent, model, effort and config options for a Bot-bound Routine.
   * Inherits the Bot's current agent/model/effort when `inheritBotAgent` is set, or fills
   * omitted model/effort from the Bot for legacy routines on the Bot's agent while preserving
   * explicit routine-level overrides.
   */
  private resolveRoutineExecution(
    bot: Bot,
    routine: Pick<Routine, 'agentId' | 'options' | 'inheritBotAgent'>,
  ): {
    agentId: AgentId
    options: Record<string, string | boolean>
    model: string | null
    effort: string | null
  } {
    const inheritsAgent = routine.inheritBotAgent === true
    const agentId: AgentId = inheritsAgent ? bot.agentId : routine.agentId
    const cached = this.host.deps.agentOptions?.(agentId) ?? null
    const knownOptions: ConfigOption[] = [
      ...(cached?.config ?? []),
      ...Object.values(cached?.levels ?? {}),
    ]
    const routineOpts = Array.isArray(routine.options) ? routine.options : []
    const options: Record<string, string | boolean> = {}
    if (!inheritsAgent) {
      for (const opt of routineOpts) options[opt.id] = opt.value
    }

    const isModelOpt = (opt: { id: string; value: string | boolean }): boolean =>
      opt.id === 'model' ||
      (typeof opt.value === 'string' && decodeProviderModelChoice(opt.value) !== null) ||
      knownOptions.some((known) => known.id === opt.id && known.category === 'model')

    const isEffortOpt = (opt: { id: string; value: string | boolean }): boolean =>
      opt.id === 'thought_level' ||
      opt.id === 'effort' ||
      opt.id === 'reasoning_effort' ||
      opt.id === 'thinking' ||
      knownOptions.some((known) => known.id === opt.id && known.category === 'thought_level')

    const hasExplicitModel = !inheritsAgent && routineOpts.some(isModelOpt)
    const hasExplicitEffort = !inheritsAgent && routineOpts.some(isEffortOpt)
    const modelOpt = cached?.config.find((o) => o.category === 'model')
    const modelKey = modelOpt?.id ?? 'model'

    let model: string | null = null
    if (hasExplicitModel) {
      const explicitModel =
        routineOpts.find((opt) => opt.id === modelKey)?.value ??
        routineOpts.find((opt) => opt.id === 'model')?.value ??
        routineOpts.find(isModelOpt)?.value
      model = typeof explicitModel === 'string' ? explicitModel : null
    } else if (agentId === bot.agentId) {
      const botModel = cleanText(bot.model)
      if (botModel) {
        options[modelKey] = botModel
        model = botModel
      }
    }

    let effort: string | null = null
    if (hasExplicitEffort) {
      const explicitEffort = routineOpts.find(isEffortOpt)?.value
      effort = typeof explicitEffort === 'string' ? explicitEffort : null
    } else if (agentId === bot.agentId && (!hasExplicitModel || model === cleanText(bot.model))) {
      const botEffort = cleanText(bot.effort)
      if (botEffort) {
        const providerChoice = model ? decodeProviderModelChoice(model) : null
        const effortKey =
          (providerChoice ? providerEffortOptionId(harnessOf(agentId)) : null) ??
          (model && cached?.levels[model]?.id) ??
          cached?.config.find((o) => o.category === 'thought_level')?.id ??
          knownOptions.find((o) => o.category === 'thought_level')?.id ??
          'thought_level'
        options[effortKey] = botEffort
        effort = botEffort
      }
    }

    return { agentId, options, model, effort }
  }

  /** Synchronously resolves effective agent and model for a Bot-bound routine (used by scheduler). */
  resolveRoutineAgent(
    botId: string,
    routine: Pick<Routine, 'agentId' | 'options' | 'inheritBotAgent'>,
  ): { agentId: AgentId; model: string | null } | null {
    const bot = this.host.bots.get(botId)
    if (!bot) return null
    const resolved = this.resolveRoutineExecution(bot, routine)
    return { agentId: resolved.agentId, model: resolved.model }
  }

  /** Resolves the Bot's effective grant ceiling for a Routine target without side effects. */
  private async resolveRoutineTargetGrant(
    bot: Bot,
    projectPath: string | null,
  ): Promise<
    | { ok: true; grantLevel: BotGrantLevel; isWorkspace: boolean; isExtraFolder: boolean }
    | { ok: false; reason: string }
  > {
    // Bot's own workspace grants full control over the workspace and enabled MCP library.
    if (projectPath === null) {
      return { ok: true, grantLevel: 'full', isWorkspace: true, isExtraFolder: false }
    }
    const [canonical, ...rest] = await this.host.targets.targetPaths(null, projectPath)
    const candidates = [canonical!, ...rest]
    let level: BotGrantLevel | null = null
    let folder: BotGrantLevel | null = null
    const localGrantRoots: string[] = []
    for (const grant of bot.grants) {
      if ((grant.kind === 'folder' || grant.kind === 'project') && grant.hostId === null) {
        localGrantRoots.push(grant.path)
      }
    }
    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx]!
      const projLevel = grantLevelForTarget(
        bot.grants,
        [],
        { hostId: null, path: candidate, source: 'project' },
        this.host.deps.platform,
      )
      if (projLevel && (level === null || grantLevelRank(projLevel) > grantLevelRank(level))) {
        level = projLevel
      }
      const folderLevel = grantLevelForTarget(
        bot.grants,
        [],
        { hostId: null, path: candidate, source: 'extra_folder' },
        this.host.deps.platform,
      )
      if (folderLevel) {
        const contained =
          idx === 0 ||
          (await this.host.targets.isCanonicalPathContainedInRoots(
            canonical!,
            localGrantRoots,
            this.host.deps.platform,
          ))
        const safety = checkBotExtraFolderSafety(canonical!, this.host.deps.platform, {
          homeDir: this.host.deps.homeDir,
          userDataPath: this.host.deps.userDataPath,
        })
        if (
          contained &&
          safety.ok &&
          (folder === null || grantLevelRank(folderLevel) > grantLevelRank(folder))
        ) {
          folder = folderLevel
        }
      }
    }
    const best =
      level && folder
        ? grantLevelRank(level) >= grantLevelRank(folder)
          ? level
          : folder
        : (level ?? folder)
    if (best === null) {
      return {
        ok: false,
        reason: `Bot "${bot.name}" has no grant for ${projectPath}.`,
      }
    }
    return { ok: true, grantLevel: best, isWorkspace: false, isExtraFolder: level === null }
  }

  /** Resolves the Bot's effective grant ceiling for a Routine target (`'full'` for Bot workspace). */
  async routineGrantLevel(
    botId: string,
    projectPath: string | null,
  ): Promise<BotGrantLevel | null> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) return null
    const resolved = await this.resolveRoutineTargetGrant(bot, projectPath)
    return resolved.ok ? resolved.grantLevel : null
  }

  /** Which of its limits on work keeps the Bot from another Routine run now; null when none does. */
  async routineLimit(botId: string): Promise<RoutineWaitReason | null> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    return (bot && this.limitOf(bot)?.wait) ?? null
  }

  private limitOf(bot: Bot): { reason: string; wait: RoutineWaitReason } | null {
    const now = this.host.now()
    if (bot.limits.maxDaily !== null) {
      const todayCount = this.host.todayCount(bot.id, now)
      if (todayCount >= bot.limits.maxDaily) {
        return {
          reason: `Bot "${bot.name}" reached its daily dispatch limit (${bot.limits.maxDaily}).`,
          wait: 'bot_daily',
        }
      }
    }
    const botConcurrentLimit = bot.limits.maxConcurrent
    const globalConcurrentLimit = this.host.globalSettings().maxConcurrent
    if (botConcurrentLimit !== null || globalConcurrentLimit !== null) {
      let botRunning = 0
      let globalRunning = 0
      for (const req of this.host.requests.values()) {
        if (req.archivedAt !== null || req.supersededBy) continue
        if (holdsBotSlot(req)) {
          globalRunning++
          if (req.botId === bot.id) botRunning++
        }
      }
      if (botConcurrentLimit !== null && botRunning >= botConcurrentLimit) {
        return {
          reason: `Bot "${bot.name}" reached its concurrent session limit (${botConcurrentLimit}).`,
          wait: 'bot_slots',
        }
      }
      if (globalConcurrentLimit !== null && globalRunning >= globalConcurrentLimit) {
        return {
          reason: `Host reached its Bot concurrent session limit (${globalConcurrentLimit}).`,
          wait: 'bot_slots',
        }
      }
    }
    return null
  }

  /** Prepares a Routine run assigned to a Bot: enforces pause, guardrails, inheritance & grants. */
  async prepareRoutineRun(
    botId: string,
    routine: Routine,
  ): Promise<
    | {
        ok: true
        scope: PermissionScope
        permissionMode: WorkflowPermissionMode | null
        level: BotGrantLevel
        prompt: string
        agentId: AgentId
        options: Record<string, string | boolean>
        model: string | null
        effort: string | null
        worktree: boolean
        workspace: boolean
        workspaceDir?: string
        registerProject: boolean
        timeLimitMinutes: number
        botTimeLimitMinutes: number | null
        bot: BotSessionRef
      }
    | {
        ok: false
        reason: string
        skipReason?: RoutineRun['reason']
        wait?: RoutineWaitReason
      }
  > {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) {
      return {
        ok: false,
        reason: `Assigned Bot (${botId}) no longer exists.`,
        skipReason: 'bot_unavailable',
      }
    }
    if (bot.paused) {
      return {
        ok: false,
        reason: `Assigned Bot "${bot.name}" is paused.`,
        skipReason: 'bot_unavailable',
      }
    }

    const limit = this.limitOf(bot)
    if (limit) return { ok: false, skipReason: 'bot_limit', ...limit }

    // A run with projectPath === null uses the Bot's own workspace; a project path needs a grant.
    const target = await this.resolveRoutineTargetGrant(bot, routine.projectPath)
    if (!target.ok) {
      return {
        ok: false,
        reason: target.reason,
        skipReason: 'bot_unavailable',
      }
    }
    const { isWorkspace, isExtraFolder, grantLevel } = target
    const workspaceDir = isWorkspace ? await this.host.storage.ensureWorkspace(bot.id) : undefined
    const {
      permissionMode: effectivePermissionMode,
      level: effectiveLevel,
      scope,
    } = botRoutineLevel({
      permissionMode: routine.permissionMode,
      scope: routine.scope,
      grantLevel,
      workspace: isWorkspace,
    })
    const worktree = botWorktreeForLevel(effectiveLevel, {
      workspace: isWorkspace,
      extraFolder: isExtraFolder,
    })
    const resolved = this.resolveRoutineExecution(bot, routine)
    const routineLimit =
      typeof routine.timeLimitMinutes === 'number' && Number.isFinite(routine.timeLimitMinutes)
        ? routine.timeLimitMinutes
        : DEFAULT_TIME_LIMIT
    const botTimeLimitMinutes = bot.limits.timeLimitMinutes
    const timeLimitMinutes =
      botTimeLimitMinutes !== null ? Math.min(routineLimit, botTimeLimitMinutes) : routineLimit
    const role = (await this.host.refreshRole(bot.id)).markdown.trim()
    // The run's session gets the Bot's memory index with its memory, as a work session does.
    const header = [
      `<kettu-bot-routine bot="${bot.name}" handle="@${bot.handle}" routine="${routine.name}">`,
      role ? `Role instructions:\n${role}` : '',
      isWorkspace && routine.allowSubsessions === true
        ? 'Workspace mode: This scheduled run executes in this Bot’s own workspace without a project worktree. Use `list_targets` and `start_session` to dispatch isolated project work sessions within this Bot’s grants.'
        : '',
      'Note: This run was triggered automatically by a scheduled Routine. Any Bot memory writes require user confirmation in Kettu.',
      '</kettu-bot-routine>',
    ]
      .filter(Boolean)
      .join('\n')
    return {
      ok: true,
      scope,
      permissionMode: effectivePermissionMode,
      level: effectiveLevel,
      prompt: `${header}\n\n${routine.prompt}`,
      agentId: resolved.agentId,
      options: resolved.options,
      model: resolved.model,
      effort: resolved.effort,
      worktree,
      workspace: isWorkspace,
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      registerProject: !isWorkspace && !isExtraFolder,
      timeLimitMinutes,
      botTimeLimitMinutes,
      bot: {
        botId: bot.id,
        role: 'work',
        requestId: makeId('req'),
        homeHostId: null,
        botName: bot.name,
        botHandle: bot.handle,
        sourceKind: 'routine',
        ...(isWorkspace ? { visibility: 'bot_private' as const } : {}),
      },
    }
  }

  /** Records a Routine run session inside the Bot ledger so it appears under the Bot subtree. */
  async recordRoutineRun(params: {
    botId: string
    routine: Routine
    run: RoutineRun
    sessionId: string
    projectPath: string
    scope: PermissionScope
    level?: BotGrantLevel
    agentId: AgentId
    model?: string | null
    effort?: string | null
    workspace?: boolean
    worktree?: boolean
    branch?: string | null
    /** The Bot reference the run's session carries; its request ID names the ledger row. */
    bot?: BotSessionRef
  }): Promise<void> {
    await this.host.load()
    const bot = this.host.bots.get(params.botId)
    if (!bot) return
    const now = this.host.now()
    const isWorkspace = params.workspace ?? params.routine.projectPath === null
    const matched = isWorkspace
      ? undefined
      : this.host.deps.projects().find((p) => p.path === params.projectPath)
    const modelValue =
      params.model !== undefined
        ? params.model
        : params.routine.options.find((opt) => opt.id === 'model')?.value
    const request: BotRequest = {
      id: params.bot?.requestId ?? makeId('req'),
      botId: bot.id,
      title: params.routine.name,
      prompt: params.routine.prompt,
      source: {
        kind: 'routine',
        routineId: params.routine.id,
        runId: params.run.id,
        senderLabel: params.routine.name,
        ...(params.routine.hold?.outside ? { outside: true as const } : {}),
        ...(params.routine.reportPolicy &&
        params.routine.reportPolicy !== DEFAULT_ROUTINE_REPORT_POLICY
          ? { reportPolicy: params.routine.reportPolicy }
          : {}),
      },
      targetHostId: null,
      targetHostName: this.host.deps.hostName().trim() || os.hostname(),
      targetPlatform: this.host.deps.platform,
      projectPath: params.projectPath,
      projectName: isWorkspace
        ? bot.name
        : (matched?.name ?? (path.basename(params.projectPath) || params.projectPath)),
      ...(isWorkspace ? { workspace: true, visibility: 'bot_private' as const } : {}),
      agentId: params.agentId,
      model: typeof modelValue === 'string' ? modelValue : null,
      ...(params.effort ? { effort: params.effort } : {}),
      scope: params.scope,
      level: params.level ?? grantLevelOfScope(params.scope.level),
      worktree: params.worktree ?? false,
      branch: params.branch ?? null,
      sessionId: params.sessionId,
      status: 'running',
      summary: null,
      error: null,
      dedupKey: `routine:${params.run.id}`,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      endedAt: null,
      archivedAt: null,
    }
    this.host.requests.set(request.id, request)
    this.host.recordBotWork(bot.id, now)
    await this.host.persistRequests()
    this.host.syncMainDispatchCard(bot, request)
    this.host.emitRequest(request)
    await this.host.emitBotChanged(bot)
  }

  private findRoutineRequest(botId: string, runId: string): BotRequest | undefined {
    return (
      [...this.host.requests.values()].find(
        (r) => r.botId === botId && isRoutineReport(r) && r.dedupKey === `routine:${runId}`,
      ) ??
      [...this.host.requests.values()].find(
        (r) => r.botId === botId && isRoutineReport(r) && r.source.runId === runId,
      )
    )
  }

  /**
   * Whether a Bot-bound routine run still has open `report: true` child requests or outgoing
   * nested hand-offs that will wake the routine session on completion.
   */
  hasOpenRoutineChildWork(botId: string, runId: string): boolean {
    const parent = this.findRoutineRequest(botId, runId)
    if (!parent || parent.archivedAt !== null || BOT_TERMINAL_STATUSES.has(parent.status)) {
      return false
    }
    if (this.host.hasOpenOutgoingHandoff(parent)) return true
    for (const child of this.host.requests.values()) {
      if (
        child.parentRequestId === parent.id &&
        child.archivedAt === null &&
        !child.supersededBy &&
        !BOT_TERMINAL_STATUSES.has(child.status) &&
        child.source.reportPolicy !== 'on_error' &&
        child.source.reportPolicy !== 'never'
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Derives the settled outcome for a waiting Bot-bound routine run from its parent Bot ledger row
   * or, if the routine settles before `settleWorkAfterDroppedHandoff` finishes, directly from its
   * settled child handoffs and child requests.
   */
  settledChildWorkOutcome(botId: string, runId: string): SettledWaitingOutcome | null {
    const parent = this.findRoutineRequest(botId, runId)
    if (!parent) return null
    if (
      parent.status === 'failed' ||
      parent.status === 'expired' ||
      parent.status === 'approval_timeout'
    ) {
      return { status: 'failed', error: parent.error ?? 'Delegated child work failed.' }
    }
    if (parent.status === 'cancelled') return { status: 'cancelled' }
    if (parent.status === 'delivered') return { status: 'succeeded', output: parent.summary }
    return settledParentChildFailure(
      parent.id,
      this.host.requests.values(),
      this.host.requestChildHandoffs.get(parent.id),
    )
  }

  /** Notifies RoutinesManager when a waiting routine parent settles after a dropped child report. */
  onDroppedRoutineParent(parent: BotRequest): void {
    if (
      BOT_TERMINAL_STATUSES.has(parent.status) &&
      parent.source.kind === 'routine' &&
      parent.sessionId
    ) {
      this.host.deps.onRoutineChildWorkSettled?.(parent.sessionId)
    }
  }

  /** Updates the Bot ledger when a bound Routine finishes and alerts the owner on failure/timeout. */
  async notifyRoutineRunEnded(botId: string, routine: Routine, run: RoutineRun): Promise<void> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) return
    const req = this.findRoutineRequest(botId, run.id)
    let preserveFailed = false
    if (req) {
      const prevStatus = req.status
      const generation = this.host.requestGenerationOf(req.id)
      preserveFailed =
        run.status === 'succeeded' &&
        (req.status === 'failed' || req.status === 'expired' || req.status === 'approval_timeout')
      if (!preserveFailed) {
        if (run.status === 'succeeded') {
          req.status = 'delivered'
          req.summary = run.output ?? null
          req.error = null
        } else if (run.status === 'cancelled') {
          req.status = 'cancelled'
        } else {
          req.status = 'failed'
          req.error = run.error?.message ?? req.error ?? `Routine ${run.status}`
          req.summary = run.output ?? null
        }
      }
      req.endedAt = run.endedAt ?? this.host.now()
      req.updatedAt = this.host.now()
      await this.host.persistRequests()
      this.host.syncMainDispatchCard(bot, req)
      this.host.emitRequest(req)
      const latestBot = this.host.bots.get(bot.id)
      if (
        latestBot &&
        req.status === 'delivered' &&
        prevStatus !== 'delivered' &&
        !this.host.isBotInFront(latestBot)
      ) {
        await this.host.setBotUnread(latestBot.id, true, { emit: false })
      }
      await this.host.emitBotChanged(this.host.bots.get(bot.id) ?? bot)
      if (run.status === 'timed_out') this.reportTimeout(req, generation)
      if (holdsBotSlot({ status: prevStatus }) && !holdsBotSlot(req)) {
        const drainIds = new Set([bot.id])
        for (const other of this.host.requests.values()) {
          if (other.status === 'queued') drainIds.add(other.botId)
        }
        this.host.scheduleDrainForBots(drainIds)
      }
    }

    // A dedicated destination replaces the external owner alert, not the Bot's main-chat report.
    if (
      !routine.deliverTo &&
      (run.status === 'failed' || run.status === 'timed_out' || preserveFailed)
    ) {
      const reason =
        (preserveFailed ? req?.error : null) ?? run.error?.message ?? `Routine ${run.status}`
      await this.host.channels.notifyOwnerAlert(
        botId,
        `Routine failed: ${routine.name}`,
        `Scheduled routine "${routine.name}" ended with ${preserveFailed ? 'failed' : run.status}: ${reason}\n\nOpen Kettu to inspect the session.`,
      )
    }
  }
}
