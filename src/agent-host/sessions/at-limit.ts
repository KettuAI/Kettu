// Per-agent quota-exhausted relay, waiting, pre-send switching, and restart recovery.

import { harnessOf, isExternalAgent, type AgentId } from '@shared/agents'
import type {
  AgentStatus,
  LastTurn,
  LastTurnLimit,
  PlanLimit,
  SessionSummary,
} from '@shared/agent-host'
import {
  AT_LIMIT_FALLBACK_WAIT_MS,
  atLimitStandInChoices,
  chooseAtLimitTakeover,
  chooseAtLimitWait,
  isQuotaLimitLastTurn,
  resolveAtLimitRule,
  type AtLimitCandidate,
  type AtLimitSkippedStep,
  type AtLimitTakeoverChoice,
  type AtLimitTakeoverDetails,
  type ResolvedAtLimitRule,
  type SessionHome,
} from '@shared/at-limit'
import {
  evaluatePreSendAccountSwitch,
  normalizeCanonicalModelId,
  resolveSourceModelIdentity,
  type PreSendAccountSwitchDecision,
  type PreSendAccountSwitchReason,
  type SelectedLimitBackupAccount,
} from '@shared/limit-account-fallback'
import { effectiveModeOf, type ModeRank } from '@shared/permission-modes'
import { isWorktreeUnreadable } from '@shared/git'
import { isNonLimitTurnError, resetTimeText } from '@shared/plan-limits'
import { reachedLimit } from '@shared/session-groups'
import { sanitizeRetryAt } from '@shared/session-failure'
import type { HostSettings } from '@shared/settings'
import {
  failedAfterTurnEnd,
  retryableTurn,
  sortAgentIds,
  type ConfigOption,
  type InterSessionKind,
  type Patch,
  type SessionProviderView,
  type SessionView,
  type ThreadEntry,
  type ThreadState,
  type UserContent,
} from '@shared/thread'
import type { BotSessionRef } from '@shared/bots'
import type { PortDevice } from '@shared/remote/device'
import { mergeStartValues } from '../agent-options'
import { agentEntryBefore } from '../artifacts/entries'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { PluginRoute } from '../plugin-runtime/hooks'
import { sanitizeModelRetryError } from '../session-updates'
import type { CancelledLimitWindow, SessionRecord } from '../storage'
import type { ThreadPage } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import { canSend } from './agent-tasks'
import { chosenConfig } from './config-values'
import {
  CONTINUE_AFTER_RESET_MS,
  CONTINUE_AFTER_START_MS,
  CONTINUE_RETRIES,
  CONTINUE_RETRY_MS,
  CONTINUE_STAGGER_MS,
} from './constants'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import { lastTurnLimit, limitWindowOf, sameLimitWindow } from './limit-windows'
import type { PluginRouting, RoutedAccount } from './plugin-routing'
import { CONTINUE_PROMPT, RETRY_CONTINUE_PROMPT, retryContinueFrom } from './resume'
import { agentAddedNothing } from './thread-activity'

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>
type MessageFrom = UserEntry['from']

/** Maximum automatic limit relays in a single exhaustion round before waiting or stopping. */
const MAX_LIMIT_AUTO_SWITCHES = 8

/** Whether any host setting that affects per-agent at-limit rules changed. */
export function atLimitSettingsChanged(previous: HostSettings, next: HostSettings): boolean {
  return (
    previous.continueAfterLimit !== next.continueAfterLimit ||
    previous.autoSwitchAccountOnLimit !== next.autoSwitchAccountOnLimit ||
    JSON.stringify(previous.atLimit ?? {}) !== JSON.stringify(next.atLimit ?? {}) ||
    JSON.stringify(previous.agentOrder ?? []) !== JSON.stringify(next.agentOrder ?? [])
  )
}

/** Formats an agent name for zh-CN copy where ASCII word endings take a trailing space. */
function spacedName(name: string, locale: string | undefined): string {
  if ((locale ?? 'en').startsWith('zh') && /[\w]$/.test(name)) return `${name} `
  return name
}

function effectiveEffortValue(
  config: readonly ConfigOption[] | undefined,
  fallback?: string | null,
): string | null {
  const opt = config?.find((o) => o.category === 'thought_level')
  if (opt && typeof opt.value === 'string' && opt.value.trim()) return opt.value.trim()
  return fallback?.trim() || null
}

function modelLabelOf(
  config: readonly ConfigOption[] | undefined,
  fallback?: string | null,
): { value: string | null; name: string | null } {
  const opt = config?.find((o) => o.category === 'model' && o.type === 'select')
  const raw =
    (typeof opt?.value === 'string' && opt.value.trim() ? opt.value.trim() : null) ??
    fallback?.trim() ??
    null
  if (!raw) return { value: null, name: null }
  const choice = opt?.choices?.find((c) => c.value === raw || c.modelId === raw)
  return {
    value: raw,
    name: choice?.name?.trim() || choice?.modelId || raw,
  }
}

function modeValueOf(
  agentId: AgentId,
  config: readonly ConfigOption[] | undefined,
  recordConfig?: Readonly<Record<string, string | boolean>>,
): string | null {
  const eff = config ? effectiveModeOf(agentId, config) : null
  if (eff) return eff.value
  const raw = recordConfig?.mode
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

function toSelectedBackup(choice: AtLimitTakeoverChoice): SelectedLimitBackupAccount {
  const modelValue = choice.modelValue ?? ''
  return {
    agentId: choice.agentId,
    name: choice.name,
    canonicalModelId: normalizeCanonicalModelId(modelValue) || modelValue,
    modelValue,
    modelName: choice.modelName ?? modelValue,
    remainingPercent: choice.remainingPercent,
    options: choice.options,
  }
}

export interface CreateSwitch {
  fromAgentId: AgentId
  fromName: string
  home: SessionHome
  backup: SelectedLimitBackupAccount
  takeover?: AtLimitTakeoverChoice
  skipped?: AtLimitSkippedStep[]
  why:
    | PluginRoute
    | {
        reason: PreSendAccountSwitchReason
        limit: LastTurnLimit | null
        preSend: true
      }
}

export interface AtLimitHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly nonLimitFailedTurns: Set<string>
  readonly pluginRouting: () => PluginRouting
  isStopped(): boolean
  now(): number
  isArchived(record: SessionRecord): boolean
  isLiveCurrent(sessionId: string, live: Live): boolean
  hasActiveTransition(live: Live): boolean
  isTeardownPending(sessionId: string): boolean
  blockingWaitingCount(live: Live): number
  recordOf(sessionId: string): SessionRecord
  assertRegistered(sessionId: string): void
  knownOptionsOf(agentId: AgentId): ConfigOption[]
  startModeOf(agentId: AgentId): Record<string, string>
  resolveInitialProvider(
    agentId: AgentId,
    provider: SessionProviderView | null | undefined,
    options?: Record<string, string | boolean>,
  ): {
    provider: SessionProviderView | null
    options: Record<string, string | boolean>
    explicitOfficial: boolean
  }
  modelOptionOf(
    config: readonly ConfigOption[],
    summaryModel: string | null | undefined,
  ): ConfigOption | undefined
  allowsAgentFullAccess(agentId: AgentId): boolean
  titleOf(liveOrRecord: Live | SessionRecord): string
  summary(sessionId: string): SessionSummary
  nextId(live: Live): string
  emit(live: Live, patches: Patch[]): void
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  saveIndex(sessionId?: string): void
  touch(sessionId: string): void
  tellStepLimit(record: SessionRecord): void
  beginHandoff(live: Live): { token: symbol; generation: number }
  isHandoffOwned(live: Live, token: symbol, generation: number): boolean
  applyRewind(live: Live): Promise<void>
  handOver(
    live: Live,
    agentId: AgentId,
    values: Record<string, string | boolean>,
    summarize: boolean,
    provider?: SessionProviderView | null,
    handoff?: { token: symbol; generation: number },
    roleTransition?: undefined,
    maxRank?: ModeRank,
    atLimit?: AtLimitTakeoverDetails,
  ): Promise<void>
  applyBotChatLevelToTakeover(live: Live): void
  refreshRelease(live: Live): void
  resumeDeferredDispatch(live: Live): void
  startTurn(
    live: Live,
    content: UserContent[],
    startedAt: number,
    entryId: string | null,
    portId: string | null,
    interSession: false | InterSessionKind,
  ): void
  sendPrompt(
    live: Live,
    content: UserContent[],
    from?: MessageFrom,
    portId?: string,
    device?: PortDevice,
    approval?: true,
    kettu?: true,
  ): void
  sendFromKettu(sessionId: string, text: string, guard: () => boolean): Promise<unknown>
  drainQueue(live: Live, chosen?: boolean): void
  pauseQueue(live: Live): void
  cancelInterSessionTimer(live: Live): void
  giveBack(live: Live, turn: Turn): void
  reportRun(
    live: Live,
    result: {
      stopReason: null
      error: { message: string; detail?: string }
      usage: null
      turn: Turn
    },
  ): boolean
  reportStep(live: Live, turn: Turn, ok: boolean, error: string): boolean
  resolveAutoFixTurn(sessionId: string, result: { ok: boolean; error: string | null }): void
  revive(sessionId: string): Promise<Live>
  readPage(
    record: SessionRecord,
    fn: (store: ThreadStore) => Promise<ThreadPage | null>,
  ): Promise<ThreadPage | null>
  interSessionKindOfEntry(thread: ThreadState, entry: UserEntry): false | InterSessionKind
  descendantSubagentCount(sessionId: string): number
}

export class AtLimitController {
  /** Active timers scheduled to carry sessions on once a quota resets, keyed by session id. */
  private readonly continues = new Map<string, ReturnType<typeof setTimeout>>()
  /** Scheduled wake-up timestamps (epoch ms) for active timers, keyed by session id. */
  private readonly continueDue = new Map<string, number>()
  /** Target agent each active timer wakes up on, for per-agent staggering. */
  private readonly continueTarget = new Map<string, AgentId>()
  /** Retry counts when a wake-up reads the limit as still reached. */
  private readonly continueRetries = new Map<string, number>()
  /** Per-session concurrency lock while an automatic relay is in flight. */
  private readonly autoSwitchingLimit = new Set<string>()
  /** Agents already tried in the current exhaustion round per session (at most once per round). */
  private readonly limitRelayChain = new Map<string, Set<AgentId>>()

  constructor(private readonly host: AtLimitHost) {}

  shutdown(): void {
    for (const timer of this.continues.values()) clearTimeout(timer)
    this.continues.clear()
    this.continueDue.clear()
    this.continueTarget.clear()
    this.continueRetries.clear()
    this.limitRelayChain.clear()
    this.autoSwitchingLimit.clear()
  }

  clearSession(sessionId: string): void {
    this.clearTimer(sessionId)
    this.continueRetries.delete(sessionId)
    this.limitRelayChain.delete(sessionId)
  }

  clearRelayChain(sessionId: string): void {
    this.limitRelayChain.delete(sessionId)
  }

  clearTimer(sessionId: string): void {
    const timer = this.continues.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.continues.delete(sessionId)
    }
    this.continueDue.delete(sessionId)
    this.continueTarget.delete(sessionId)
  }

  recordRelayAttempt(sessionId: string, fromAgentId: AgentId, toAgentId: AgentId): void {
    const chain = this.limitRelayChain.get(sessionId) ?? new Set<AgentId>()
    chain.add(fromAgentId)
    chain.add(toAgentId)
    this.limitRelayChain.set(sessionId, chain)
  }

  /** Ordered registered agent ids matching the user's configured `agentOrder`. */
  private orderedAgentIds(): AgentId[] {
    if (typeof this.host.deps.agents.statuses !== 'function') return []
    const statuses = this.host.deps.agents
      .statuses()
      .filter((s) => s.registered !== false && !s.hidden && !s.uninstalled)
    const ids = statuses.map((s) => s.id)
    const order = this.host.deps.settings().agentOrder
    return order && order.length > 0 ? sortAgentIds(ids, order) : ids
  }

  /** Resolves the effective rule for `homeAgentId` from `atLimit` or the legacy global flags. */
  ruleFor(homeAgentId: AgentId): ResolvedAtLimitRule {
    const settings = this.host.deps.settings()
    return resolveAtLimitRule({
      agentId: homeAgentId,
      atLimit: settings.atLimit,
      continueAfterLimit: settings.continueAfterLimit,
      autoSwitchAccountOnLimit: settings.autoSwitchAccountOnLimit,
      agentOrder: this.orderedAgentIds(),
    })
  }

  /** Captures the session's home agent and options (existing `record.home`, or current state). */
  homeOf(record: SessionRecord, config?: readonly ConfigOption[]): SessionHome {
    if (record.home) return record.home
    const model = modelLabelOf(config, record.model).value
    const effort = effectiveEffortValue(config, record.effort)
    const mode = modeValueOf(record.agentId, config, record.config)
    return {
      agentId: record.agentId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
    }
  }

  /** Builds ordered candidates for pure at-limit evaluation, optionally filtered by task pool. */
  private candidates(
    checkTaskPool: ((agentId: AgentId, model: string) => boolean) | null = null,
  ): AtLimitCandidate[] {
    if (typeof this.host.deps.agents.statuses !== 'function') return []
    const statuses = this.host.deps.agents.statuses()
    const order = this.host.deps.settings().agentOrder
    const orderedIds =
      order && order.length > 0
        ? sortAgentIds(
            statuses.map((s) => s.id),
            order,
          )
        : statuses.map((s) => s.id)
    const byId = new Map<AgentId, AgentStatus>(statuses.map((s) => [s.id, s]))

    const list: AtLimitCandidate[] = []
    for (const id of orderedIds) {
      const status = byId.get(id)
      if (!status) continue
      const opts = this.host.deps.options?.get(status.id)
      const filteredConfig =
        checkTaskPool && opts?.config
          ? opts.config.map((option) => {
              if (option.category !== 'model' || option.type !== 'select') return option
              if (option.choices && option.choices.length > 0) {
                const choices = option.choices.filter((choice) =>
                  checkTaskPool(status.id, choice.value),
                )
                const value =
                  typeof option.value === 'string' && checkTaskPool(status.id, option.value)
                    ? option.value
                    : ''
                return { ...option, choices, value }
              }
              if (typeof option.value === 'string' && !checkTaskPool(status.id, option.value)) {
                return { ...option, value: '' }
              }
              return option
            })
          : opts?.config
      list.push({
        id: status.id,
        name: status.name,
        state: status.state,
        registered: status.registered,
        disabled: status.disabled,
        officialDisabled: status.officialDisabled,
        hidden: status.hidden,
        uninstalled: status.uninstalled,
        signIn: status.signIn,
        credentialExpired: status.credentialExpired,
        startable: status.cli?.installed?.problem?.kind !== 'too-old',
        config: filteredConfig,
        levels: opts?.levels,
        limits: status.limits,
      })
    }
    return list
  }

  private taskPoolCheck(
    record: SessionRecord,
  ): ((agentId: AgentId, model: string) => boolean) | null {
    const taskHooks = record.origin === 'task' ? this.host.deps.task?.current : null
    if (!taskHooks?.allowsAutoFallback) return null
    return (agentId: AgentId, model: string) =>
      taskHooks.allowsAutoFallback!(record.id, agentId, model)
  }

  private mayAutoSwitchRecord(record: SessionRecord, heldOutside: boolean): boolean {
    if (this.host.isStopped()) return false
    if (record.origin === 'subagent' || record.origin === 'bot_work') return false
    if (this.host.isArchived(record) || record.provider || heldOutside) return false
    if (isExternalAgent(record.agentId)) return false
    if (record.worktree && isWorktreeUnreadable(record.worktree)) return false
    if (this.autoSwitchingLimit.has(record.id)) return false
    if (typeof this.host.deps.agents.statuses !== 'function') return false
    return true
  }

  /** Evaluates `[home, ...steps]` and returns the first usable takeover step plus skipped steps. */
  selectTakeover(
    record: SessionRecord,
    config: readonly ConfigOption[] | undefined,
    heldOutside: boolean,
  ): { target: AtLimitTakeoverChoice | null; skipped: AtLimitSkippedStep[]; home: SessionHome } {
    const home = this.homeOf(record, config)
    if (!this.mayAutoSwitchRecord(record, heldOutside)) {
      return { target: null, skipped: [], home }
    }
    const rule = this.ruleFor(home.agentId)
    if (rule.mode !== 'swap') return { target: null, skipped: [], home }

    const tried = this.limitRelayChain.get(record.id)
    if (tried && tried.size >= MAX_LIMIT_AUTO_SWITCHES) {
      return { target: null, skipped: [], home }
    }
    const excludeAgentIds = new Set<AgentId>(tried ?? [])
    excludeAgentIds.add(record.agentId)

    const checkTaskPool = this.taskPoolCheck(record)
    const homeConfig =
      home.agentId === record.agentId ? config : this.host.deps.options?.get(home.agentId)?.config
    const result = chooseAtLimitTakeover({
      home,
      currentAgentId: record.agentId,
      rule,
      homeConfig,
      currentConfig: config,
      candidates: this.candidates(checkTaskPool),
      now: this.host.now(),
      excludeAgentIds,
      allowFullAccess: (id) => this.host.allowsAgentFullAccess(id),
    })
    if (
      result.target &&
      checkTaskPool &&
      result.target.modelValue &&
      !checkTaskPool(result.target.agentId, result.target.modelValue)
    ) {
      return { target: null, skipped: result.skipped, home }
    }
    return { target: result.target, skipped: result.skipped, home }
  }

  /** All currently usable stand-ins in chain order (used by plugin routing and pre-send rescue). */
  standInAccounts(
    record: SessionRecord,
    config: readonly ConfigOption[] | undefined,
    heldOutside: boolean,
  ): SelectedLimitBackupAccount[] {
    if (!this.mayAutoSwitchRecord(record, heldOutside)) return []
    const home = this.homeOf(record, config)
    const rule = this.ruleFor(home.agentId)
    if (rule.mode !== 'swap') return []

    const tried = this.limitRelayChain.get(record.id)
    if (tried && tried.size >= MAX_LIMIT_AUTO_SWITCHES) return []
    const excludeAgentIds = new Set<AgentId>(tried ?? [])
    excludeAgentIds.add(record.agentId)

    const checkTaskPool = this.taskPoolCheck(record)
    const homeConfig =
      home.agentId === record.agentId ? config : this.host.deps.options?.get(home.agentId)?.config
    const choices = atLimitStandInChoices({
      home,
      currentAgentId: record.agentId,
      rule,
      homeConfig,
      currentConfig: config,
      candidates: this.candidates(checkTaskPool),
      now: this.host.now(),
      excludeAgentIds,
      allowFullAccess: (id) => this.host.allowsAgentFullAccess(id),
    })
    const filtered = checkTaskPool
      ? choices.filter((c) => !c.modelValue || checkTaskPool(c.agentId, c.modelValue))
      : choices
    return filtered.map(toSelectedBackup)
  }

  /** Stand-ins for `sessions.create` before a prompt runs, following the agent's own rule & order. */
  createStandIns(params: {
    agentId: AgentId
    options?: Record<string, string | boolean>
    provider?: SessionProviderView | null
    prompt?: UserContent[]
    bot?: BotSessionRef
  }): {
    home: SessionHome
    sourceConfig: ConfigOption[]
    model: ConfigOption | undefined
    takeover: () => { target: AtLimitTakeoverChoice | null; skipped: AtLimitSkippedStep[] }
    accounts: () => SelectedLimitBackupAccount[]
  } | null {
    if (this.host.isStopped()) return null
    if (!params.prompt || params.prompt.length === 0) return null
    if (params.bot !== undefined) return null
    if (typeof this.host.deps.agents.statuses !== 'function') return null
    if (!this.host.deps.agents.has(params.agentId)) return null

    const rule = this.ruleFor(params.agentId)
    if (rule.mode !== 'swap' || rule.to.length === 0) return null

    const resolvedProvider = this.host.resolveInitialProvider(
      params.agentId,
      params.provider,
      params.options,
    )
    if (resolvedProvider.provider) return null

    const knownOptions = this.host.knownOptionsOf(params.agentId)
    const remembered = this.host.deps.options?.rememberedForStart(params.agentId) ?? {}
    const startMode = this.host.startModeOf(params.agentId)
    const mergedStart = mergeStartValues(
      knownOptions,
      remembered,
      startMode,
      resolvedProvider.options,
    )
    const sourceConfig = chosenConfig(knownOptions, mergedStart)
    const explicitModel =
      typeof mergedStart.model === 'string' && mergedStart.model.trim() !== ''
        ? mergedStart.model.trim()
        : null
    const model = this.host.modelOptionOf(sourceConfig, explicitModel)
    const resolvedModel =
      (typeof model?.value === 'string' && model.value.trim() ? model.value.trim() : null) ??
      explicitModel
    const effort = effectiveEffortValue(sourceConfig)
    const mode = modeValueOf(params.agentId, sourceConfig)
    const home: SessionHome = {
      agentId: params.agentId,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
    }

    const common = {
      home,
      currentAgentId: params.agentId,
      rule,
      homeConfig: sourceConfig,
      currentConfig: sourceConfig,
      now: this.host.now(),
      excludeAgentIds: new Set<AgentId>([params.agentId]),
      allowFullAccess: (id: AgentId) => this.host.allowsAgentFullAccess(id),
    }

    return {
      home,
      sourceConfig,
      model,
      takeover: () =>
        chooseAtLimitTakeover({
          ...common,
          candidates: this.candidates(),
        }),
      accounts: () =>
        atLimitStandInChoices({
          ...common,
          candidates: this.candidates(),
        }).map(toSelectedBackup),
    }
  }

  /** Pre-send evaluation for `sessions.create` when the requested account is exhausted/disabled/revoked. */
  resolveCreatePreSendSwitch(params: {
    agentId: AgentId
    options?: Record<string, string | boolean>
    provider?: SessionProviderView | null
    prompt?: UserContent[]
    bot?: BotSessionRef
  }): CreateSwitch | null {
    const found = this.createStandIns(params)
    if (!found) return null
    const currentStatus = this.host.deps.agents.status(params.agentId)
    const decision = evaluatePreSendAccountSwitch({
      registered: true,
      disabled: this.host.deps.agents.isDisabled?.(params.agentId) === true,
      status: currentStatus,
      model: found.model,
      now: this.host.now(),
    })
    if (!decision) return null
    const { target, skipped } = found.takeover()
    if (!target) return null
    return {
      fromAgentId: params.agentId,
      fromName: this.host.deps.agents.name(params.agentId),
      home: found.home,
      backup: toSelectedBackup(target),
      takeover: target,
      skipped,
      why: {
        reason: decision.reason,
        limit: decision.limit ? lastTurnLimit(currentStatus, decision.limit) : null,
        preSend: true,
      },
    }
  }

  /** Plugin routing on `sessions.create`, offering stand-ins in rule order. */
  async routeCreate(params: {
    agentId: AgentId
    options?: Record<string, string | boolean>
    provider?: SessionProviderView | null
    prompt?: UserContent[]
    bot?: BotSessionRef
  }): Promise<CreateSwitch | null> {
    const found = this.createStandIns(params)
    if (!found) return null
    const { agentId } = params
    const model = typeof found.model?.value === 'string' ? found.model.value : null
    const routed = await this.host
      .pluginRouting()
      .choose(null, { agentId, model }, found.accounts())
    if (!routed || !this.host.deps.agents.has(routed.backup.agentId)) return null
    const fromName = this.host.deps.agents.name(agentId)
    return {
      fromAgentId: agentId,
      fromName,
      home: found.home,
      backup: routed.backup,
      why: routed.route,
    }
  }

  /**
   * Like `assertRegistered`, but lets a disabled agent through to pre-send evaluation when the
   * session's home rule is `'swap'` and a usable target exists.
   */
  assertRegisteredOrPreSendRescuable(sessionId: string): void {
    const record = this.host.recordOf(sessionId)
    if (!this.host.deps.agents.has(record.agentId)) {
      this.host.assertRegistered(sessionId)
      return
    }
    if (
      typeof this.host.deps.agents.isDisabled !== 'function' ||
      !this.host.deps.agents.isDisabled(record.agentId)
    ) {
      this.host.deps.agents.assertEnabled(record.agentId)
      return
    }
    if (!this.mayAutoSwitchRecord(record, false)) {
      this.host.deps.agents.assertEnabled(record.agentId)
      return
    }
    const live = this.host.live.get(sessionId)
    const config =
      live && live.thread.session.config.length > 0
        ? live.thread.session.config
        : this.host.deps.options?.get(record.agentId)?.config
    const home = this.homeOf(record, config)
    const rule = this.ruleFor(home.agentId)
    if (rule.mode !== 'swap' || rule.to.length === 0) {
      this.host.deps.agents.assertEnabled(record.agentId)
      return
    }
    if (this.selectTakeover(record, config, live?.thread.session.heldOutside === true).target) {
      return
    }
    // Cold session whose model lives only in stored thread config: allow revive to inspect it
    // if any step in the swap rule is enabled; tryPreSendAutoSwitch + assertEnabled still gate send.
    if (!live && !config && !record.model) {
      const hasStep = rule.to.some(
        (step) =>
          step.agent !== record.agentId &&
          this.host.deps.agents.has(step.agent) &&
          !this.host.deps.agents.isDisabled?.(step.agent),
      )
      if (hasStep) return
    }
    this.host.deps.agents.assertEnabled(record.agentId)
  }

  /** Checks whether an idle/auth_required/failed live session needs a pre-send switch. */
  evaluatePreSendSwitchForLive(live: Live): {
    decision: PreSendAccountSwitchDecision
    target: AtLimitTakeoverChoice
    skipped: AtLimitSkippedStep[]
    home: SessionHome
  } | null {
    const { record } = live
    if (!this.mayAutoSwitchRecord(record, live.thread.session.heldOutside === true)) return null
    if (!this.host.deps.agents.has(record.agentId)) return null

    const config =
      live.thread.session.config.length > 0
        ? live.thread.session.config
        : this.host.deps.options?.get(record.agentId)?.config
    const home = this.homeOf(record, config)
    const rule = this.ruleFor(home.agentId)
    if (rule.mode !== 'swap' || rule.to.length === 0) return null

    const model = this.host.modelOptionOf(config ?? [], record.model)
    const decision = evaluatePreSendAccountSwitch({
      registered: true,
      disabled: this.host.deps.agents.isDisabled?.(record.agentId) === true,
      status: this.host.deps.agents.status(record.agentId),
      sessionStatus: live.thread.session.status,
      model,
      now: this.host.now(),
    })
    if (!decision) return null
    const { target, skipped } = this.selectTakeover(record, config, false)
    if (!target) return null
    return { decision, target, skipped, home }
  }

  mayPreSendSwitch(live: Live): boolean {
    const { status } = live.thread.session
    if (
      this.host.isStopped() ||
      this.autoSwitchingLimit.has(live.id) ||
      !this.host.isLiveCurrent(live.id, live) ||
      live.closing ||
      live.removing ||
      live.turn ||
      live.opening ||
      this.host.hasActiveTransition(live) ||
      this.host.isTeardownPending(live.id) ||
      this.host.blockingWaitingCount(live) > 0 ||
      !(canSend(status) || status === 'auth_required' || status === 'failed')
    ) {
      return false
    }
    const home = this.homeOf(live.record, live.thread.session.config)
    const rule = this.ruleFor(home.agentId)
    return rule.mode === 'swap' && rule.to.length > 0
  }

  routesNext(live: Live): boolean {
    return (
      live.record.origin === 'user' &&
      this.host.pluginRouting().due(live.id) &&
      this.mayPreSendSwitch(live)
    )
  }

  private async routeLive(live: Live): Promise<RoutedAccount | null> {
    const { record } = live
    const { config, heldOutside } = live.thread.session
    if (record.origin !== 'user' || !this.host.deps.agents.has(record.agentId)) return null
    const known = config.length > 0 ? config : this.host.deps.options?.get(record.agentId)?.config
    const model = this.host.modelOptionOf(known ?? [], record.model)
    return this.host
      .pluginRouting()
      .choose(
        this.host.summary(live.id),
        { agentId: record.agentId, model: typeof model?.value === 'string' ? model.value : null },
        this.standInAccounts(record, known, heldOutside === true),
      )
  }

  emitRouteNotice(live: Live, to: SelectedLimitBackupAccount, route: PluginRoute): void {
    this.host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.host.nextId(live),
          severity: 'info',
          title: t('notice.pluginRouted', { plugin: route.plugin, to: to.name }),
          description: route.reason,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Emits the single takeover entry for a pre-send switch during `sessions.create`. */
  recordCreatePreSendSwitch(live: Live, preSendSwitch: CreateSwitch): void {
    const { fromAgentId, fromName, home, backup, takeover, skipped, why } = preSendSwitch
    if ('pluginId' in why) {
      this.emitRouteNotice(live, backup, why)
      return
    }
    if (backup.agentId !== home.agentId) {
      live.record.home = { ...home }
    }
    this.recordRelayAttempt(live.id, fromAgentId, backup.agentId)
    const crossHarness = harnessOf(backup.agentId) !== harnessOf(fromAgentId)
    const details: AtLimitTakeoverDetails = {
      reason: why.reason,
      preSend: true,
      at: this.host.now(),
      fromAgentId,
      fromAgentName: fromName,
      fromModel: home.model ?? null,
      fromModelName: home.model ?? null,
      fromEffort: home.effort ?? null,
      toModel: takeover?.modelValue ?? (backup.modelValue || null),
      toModelName: takeover?.modelName ?? (backup.modelName || null),
      toEffort: takeover?.effortValue ?? home.effort ?? null,
      fromMode: home.mode ?? null,
      toMode: takeover?.modeValue ?? (crossHarness ? null : (home.mode ?? null)),
      skipped: skipped ?? [],
      crossHarness,
    }
    const entry: ThreadEntry = {
      kind: 'takeover',
      id: this.host.nextId(live),
      agentId: backup.agentId,
      turns: 0,
      omitted: 0,
      carried: '',
      atLimit: details,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.notifyTookOver(live, fromName, backup.agentId, backup.name, why.reason)
  }

  private buildTakeoverDetails(
    live: Live,
    fromAgentId: AgentId,
    fromName: string,
    target: AtLimitTakeoverChoice,
    skipped: AtLimitSkippedStep[],
    reason: PreSendAccountSwitchReason,
    preSend?: boolean,
  ): AtLimitTakeoverDetails {
    const config =
      live.thread.session.config.length > 0
        ? live.thread.session.config
        : this.host.deps.options?.get(fromAgentId)?.config
    const fromModel = modelLabelOf(config, live.record.model)
    const fromEffort = effectiveEffortValue(config, live.record.effort)
    const fromMode = modeValueOf(fromAgentId, config, live.record.config)
    const crossHarness = harnessOf(target.agentId) !== harnessOf(fromAgentId)
    const droppedSubagents = crossHarness ? this.host.descendantSubagentCount(live.id) : 0
    return {
      reason,
      ...(preSend ? { preSend: true } : {}),
      at: this.host.now(),
      fromAgentId,
      fromAgentName: fromName,
      fromModel: fromModel.value,
      fromModelName: fromModel.name,
      fromEffort,
      toModel: target.modelValue,
      toModelName: target.modelName,
      toEffort: target.effortValue,
      fromMode,
      toMode: target.modeValue ?? (crossHarness ? null : fromMode),
      skipped,
      ...(droppedSubagents > 0 ? { droppedSubagents } : {}),
      crossHarness,
    }
  }

  private updateHomeForRelay(record: SessionRecord, home: SessionHome, toAgentId: AgentId): void {
    if (toAgentId === home.agentId) {
      delete record.home
    } else {
      record.home = { ...home }
    }
  }

  /** Hands a live session over to a usable target before sending when current is exhausted/disabled/revoked. */
  async tryPreSendAutoSwitch(live: Live): Promise<{
    switched: true
    fromAgentId: AgentId
    toAgentId: AgentId
  } | null> {
    const sessionId = live.id
    if (!this.mayPreSendSwitch(live)) return null
    const evaluated = this.evaluatePreSendSwitchForLive(live)
    const routed = this.host.pluginRouting().due(sessionId) ? await this.routeLive(live) : null
    const backup = routed?.backup ?? (evaluated ? toSelectedBackup(evaluated.target) : null)
    if (!backup || (routed && !this.mayPreSendSwitch(live))) return null

    const fromAgentId = live.record.agentId
    const fromName = this.host.deps.agents.name(fromAgentId)
    const home = evaluated?.home ?? this.homeOf(live.record, live.thread.session.config)

    this.autoSwitchingLimit.add(sessionId)
    if (!routed) {
      this.recordRelayAttempt(sessionId, fromAgentId, backup.agentId)
    }
    const activeHandoff = this.host.beginHandoff(live)
    let handedOver = false
    try {
      const rule = this.ruleFor(home.agentId)
      if (
        this.host.isStopped() ||
        !this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation) ||
        live.turn ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        rule.mode !== 'swap' ||
        !this.host.deps.agents.has(backup.agentId) ||
        this.host.deps.agents.isDisabled?.(backup.agentId) === true
      ) {
        throw new HostError('busy', 'pre-send auto-switch preconditions no longer met')
      }
      if (live.record.rewound) {
        await this.host.applyRewind(live)
        if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
          throw new HostError('busy', 'pre-send auto-switch interrupted during rewind')
        }
      }
      let atLimitDetails: AtLimitTakeoverDetails | undefined
      if (routed) {
        this.emitRouteNotice(live, backup, routed.route)
      } else if (evaluated) {
        atLimitDetails = this.buildTakeoverDetails(
          live,
          fromAgentId,
          fromName,
          evaluated.target,
          evaluated.skipped,
          evaluated.decision.reason,
          true,
        )
        this.updateHomeForRelay(live.record, home, evaluated.target.agentId)
      }
      await this.host.handOver(
        live,
        backup.agentId,
        backup.options,
        false,
        null,
        activeHandoff,
        undefined,
        evaluated?.target.maxRank,
        atLimitDetails,
      )
      if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
        throw new HostError('busy', 'pre-send auto-switch interrupted during handoff')
      }
      this.host.applyBotChatLevelToTakeover(live)
      live.failure = null
      delete live.record.cancelledLimit
      delete live.record.manualContinue
      this.host.nonLimitFailedTurns.delete(sessionId)
      handedOver = true
      if (!routed && evaluated) {
        this.notifyTookOver(live, fromName, backup.agentId, backup.name, evaluated.decision.reason)
      }
      return { switched: true, fromAgentId, toAgentId: backup.agentId }
    } catch (error) {
      const detail = sanitizeModelRetryError((error as Error)?.message ?? String(error))
      this.host.deps.diagnostics.log(
        'warn',
        `Pre-send auto-switch for session ${sessionId} (${fromAgentId} -> ${backup.agentId}, ${routed ? routed.route.pluginId : evaluated?.decision.reason}) failed: ${detail || 'unknown error'}`,
      )
      if (!handedOver && this.host.isLiveCurrent(sessionId, live) && !live.turn && !live.closing) {
        this.host.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.host.nextId(live),
              severity: 'error',
              title: t('notice.accountAutoSwitchFailed.title', { to: backup.name }),
              description: t('notice.accountAutoSwitchFailed.description', {
                from: fromName,
                to: backup.name,
                detail: detail || t('notice.turnFailed'),
              }),
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        this.host.persist(live)
        this.host.touch(sessionId)
      }
      if (error instanceof HostError) throw error
      throw new HostError(
        'agent_error',
        t('notice.accountAutoSwitchFailed.description', {
          from: fromName,
          to: backup.name,
          detail: detail || t('notice.turnFailed'),
        }),
      )
    } finally {
      if (live.handoff === activeHandoff.token) live.handoff = null
      if (this.host.isLiveCurrent(sessionId, live)) {
        this.host.refreshRelease(live)
        this.host.resumeDeferredDispatch(live)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  async runPreSendSwitchAndDrainQueue(live: Live, chosen: boolean): Promise<void> {
    try {
      const routing = this.routesNext(live)
      const switched = await this.tryPreSendAutoSwitch(live)
      if ((switched || routing) && this.host.isLiveCurrent(live.id, live)) {
        this.host.drainQueue(live, chosen)
      }
    } catch {
      // Error notice and diagnostic log were already emitted by tryPreSendAutoSwitch.
    }
  }

  /**
   * Upgrades a `failed` turn, or enriches a `limit` turn that lacked a reset time, once a live
   * quota reading confirms exhaustion. Returns true when this controller handled notification.
   */
  turnLimited(sessionId: string, status: AgentStatus, limit: PlanLimit): boolean {
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    const last = record?.lastTurn
    const canUpgrade =
      last?.reason === 'failed' ||
      (last?.reason === 'limit' &&
        last.limit?.resetsAt == null &&
        (last.continuesAt === undefined || limit.resetsAt !== null) &&
        limit.resetsAt !== null)
    if (
      !record ||
      !last ||
      live?.thread.session.status === 'auth_required' ||
      !canUpgrade ||
      this.host.nonLimitFailedTurns.has(sessionId) ||
      isNonLimitTurnError(last.error) ||
      live?.turn
    ) {
      return false
    }
    const retryAt = sanitizeRetryAt(limit.resetsAt, this.host.now())
    record.lastTurn = {
      ...last,
      reason: 'limit',
      limit: lastTurnLimit(status, limit),
      failureReason: 'usage_limit',
      ...(retryAt !== undefined ? { retryAt } : {}),
    }
    const config =
      live?.thread.session.config ?? this.host.deps.options?.get(record.agentId)?.config
    const { target, skipped, home } = this.selectTakeover(
      record,
      config,
      live?.thread.session.heldOutside === true,
    )
    if (target) {
      if (live) this.host.persist(live)
      else this.host.saveIndex(sessionId)
      this.host.touch(sessionId)
      void this.runDelayedAutoSwitchOnLimit(sessionId, target, skipped, home, {
        reason: 'limit',
        limit: record.lastTurn.limit ?? null,
      })
      return true
    }
    const outcome = this.planContinue(record, { notify: true })
    if (live) this.host.persist(live)
    else this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    this.host.tellStepLimit(record)
    return outcome !== 'none'
  }

  /** Executes an automatic relay immediately after `failTurn` hit a limit or account error. */
  async runInlineAutoSwitchOnLimit(
    live: Live,
    target: AtLimitTakeoverChoice,
    skipped: AtLimitSkippedStep[],
    home: SessionHome,
    ctx: {
      turn: Turn
      canReplayDirect: boolean
      reason: PreSendAccountSwitchReason
      limit: LastTurnLimit | null
      mapped: { message: string; detail?: string }
      cutNotice: { title: string; description?: string; cause: 'agent_stopped' } | null
      authRequired?: boolean
    },
  ): Promise<void> {
    const sessionId = live.id
    if (this.autoSwitchingLimit.has(sessionId)) return
    const fromAgentId = live.record.agentId
    const fromName = this.host.deps.agents.name(fromAgentId)
    this.autoSwitchingLimit.add(sessionId)
    this.recordRelayAttempt(sessionId, fromAgentId, target.agentId)
    let handedOver = false
    let activeHandoff: { token: symbol; generation: number } | null = null
    try {
      const rule = this.ruleFor(home.agentId)
      if (
        this.host.isStopped() ||
        live.closing ||
        live.removing ||
        this.host.live.get(sessionId) !== live ||
        live.turn ||
        this.host.hasActiveTransition(live) ||
        this.host.isTeardownPending(sessionId) ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        rule.mode !== 'swap' ||
        !this.host.deps.agents.has(target.agentId) ||
        this.host.deps.agents.isDisabled?.(target.agentId) === true
      ) {
        throw new Error('auto-switch preconditions no longer met')
      }
      activeHandoff = this.host.beginHandoff(live)
      if (live.record.rewound) {
        await this.host.applyRewind(live)
        if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
          throw new Error('auto-switch preconditions no longer met')
        }
      }
      const details = this.buildTakeoverDetails(
        live,
        fromAgentId,
        fromName,
        target,
        skipped,
        ctx.reason,
      )
      this.updateHomeForRelay(live.record, home, target.agentId)
      await this.host.handOver(
        live,
        target.agentId,
        target.options,
        false,
        null,
        activeHandoff,
        undefined,
        target.maxRank,
        details,
      )
      if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
        throw new Error('auto-switch preconditions no longer met')
      }
      this.host.applyBotChatLevelToTakeover(live)
      live.failure = null
      handedOver = true
      if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) return
      if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
      live.used = true
      delete live.record.cancelledLimit
      delete live.record.manualContinue
      this.notifyTookOver(live, fromName, target.agentId, target.name, ctx.reason)
      if (ctx.canReplayDirect && ctx.turn.entryId !== null) {
        this.host.startTurn(
          live,
          ctx.turn.content,
          this.host.now(),
          ctx.turn.entryId,
          ctx.turn.portId,
          ctx.turn.interSession,
        )
      } else {
        this.host.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          ctx.turn.portId ?? undefined,
          undefined,
          undefined,
          true,
        )
      }
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Auto-switch backup handoff for session ${sessionId} (${fromAgentId} -> ${target.agentId}) fell back: ${(error as Error).message}`,
      )
      if (!handedOver && !live.closing && this.host.live.get(sessionId) === live && !live.turn) {
        const handoffDetail = sanitizeModelRetryError((error as Error)?.message ?? String(error))
        const noticeDetails = ctx.authRequired
          ? {
              title: t('notice.signInNeeded', { agent: fromName }),
              description: handoffDetail
                ? `${ctx.mapped.message}\n${t('notice.accountAutoSwitchFailed.description', { from: fromName, to: target.name, detail: handoffDetail })}`
                : ctx.mapped.message,
            }
          : (ctx.cutNotice ?? {
              title: t('notice.turnFailed'),
              description: ctx.mapped.message,
              ...(ctx.turn.byAgent ? {} : { cause: 'turn_failed' as const }),
            })
        const fallbackNoticeId = this.host.nextId(live)
        if (ctx.authRequired) live.signInNotices.push(fallbackNoticeId)
        this.host.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: fallbackNoticeId,
              severity: 'error',
              ...noticeDetails,
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        let notified = false
        if (ctx.authRequired) {
          live.failure = ctx.turn.byAgent
            ? null
            : {
                action: 'prompt',
                content: ctx.turn.content,
                entryId: ctx.turn.entryId,
                ...(ctx.turn.interSession ? { interSession: ctx.turn.interSession } : {}),
              }
          this.host.update(live, {
            status: 'auth_required',
            turnStartedAt: null,
            turnStartUsed: null,
            updatedAt: this.host.now(),
          })
        } else {
          notified = this.planContinue(live.record, { notify: true }) !== 'none'
        }
        this.host.pauseQueue(live)
        this.host.cancelInterSessionTimer(live)
        this.host.persist(live)
        this.host.touch(live.id)
        if (!ctx.authRequired && ctx.canReplayDirect) this.host.giveBack(live, ctx.turn)
        const runError = ctx.cutNotice
          ? {
              message: ctx.cutNotice.title,
              ...(ctx.cutNotice.description ? { detail: ctx.cutNotice.description } : {}),
            }
          : ctx.mapped
        const stepError =
          'detail' in runError && runError.detail
            ? `${runError.message}: ${runError.detail}`
            : runError.message
        const routineTurn =
          this.host.reportRun(live, {
            stopReason: null,
            error: runError,
            usage: null,
            turn: ctx.turn,
          }) || this.host.reportStep(live, ctx.turn, false, stepError)
        this.host.resolveAutoFixTurn(live.id, { ok: false, error: runError.message })
        if (!routineTurn && !notified) {
          this.host.deps.events.attention(
            live.id,
            'error',
            this.host.titleOf(live),
            ctx.cutNotice?.description ?? ctx.cutNotice?.title ?? ctx.mapped.message,
          )
        }
      }
    } finally {
      if (activeHandoff && live.handoff === activeHandoff.token) live.handoff = null
      if (this.host.isLiveCurrent(sessionId, live)) {
        this.host.refreshRelease(live)
        this.host.resumeDeferredDispatch(live)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  /** Executes an automatic relay after `turnLimited` or `failConnect`. */
  async runDelayedAutoSwitchOnLimit(
    sessionId: string,
    target: AtLimitTakeoverChoice,
    skipped: AtLimitSkippedStep[],
    home: SessionHome,
    info: { reason: PreSendAccountSwitchReason; limit: LastTurnLimit | null },
  ): Promise<void> {
    if (this.autoSwitchingLimit.has(sessionId)) return
    const initialRecord = this.host.records.get(sessionId)
    if (!initialRecord) return
    const fromAgentId = initialRecord.agentId
    const fromName = this.host.deps.agents.name(fromAgentId)
    this.autoSwitchingLimit.add(sessionId)
    this.recordRelayAttempt(sessionId, fromAgentId, target.agentId)
    let handedOver = false
    let handoffLive: Live | null = null
    let activeHandoff: { token: symbol; generation: number } | null = null
    try {
      const live = this.host.live.get(sessionId) ?? (await this.host.revive(sessionId))
      const rule = this.ruleFor(home.agentId)
      if (
        this.host.isStopped() ||
        live.closing ||
        live.removing ||
        this.host.live.get(sessionId) !== live ||
        live.turn ||
        this.host.hasActiveTransition(live) ||
        this.host.isTeardownPending(sessionId) ||
        live.opening ||
        live.record.agentId !== fromAgentId ||
        (info.reason === 'limit' && !isQuotaLimitLastTurn(live.record.lastTurn)) ||
        rule.mode !== 'swap' ||
        !this.host.deps.agents.has(target.agentId) ||
        this.host.deps.agents.isDisabled?.(target.agentId) === true
      ) {
        throw new Error('delayed auto-switch preconditions no longer met')
      }
      const status = live.thread.session.status
      if (!canSend(status) && status !== 'failed' && status !== 'auth_required') {
        throw new Error(`session status ${status} cannot auto-switch`)
      }
      const failed = canSend(status) ? retryableTurn(live.thread) : null
      const failedAfterEnd = failed ? failedAfterTurnEnd(live.thread, failed) : false
      const prevFailure = live.failure
      const hadNoAgentOutput = failed
        ? agentAddedNothing(live.thread, failed.prompt.id)
        : prevFailure?.action === 'prompt'
          ? agentAddedNothing(live.thread, prevFailure.entryId)
          : false
      const isInterSession: false | InterSessionKind = failed
        ? this.host.interSessionKindOfEntry(live.thread, failed.prompt)
        : prevFailure?.action === 'prompt'
          ? (prevFailure.interSession ?? false)
          : false

      handoffLive = live
      activeHandoff = this.host.beginHandoff(live)
      if (live.record.rewound) {
        await this.host.applyRewind(live)
        if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
          throw new Error('delayed auto-switch preconditions no longer met')
        }
      }
      const details = this.buildTakeoverDetails(
        live,
        fromAgentId,
        fromName,
        target,
        skipped,
        info.reason,
      )
      this.updateHomeForRelay(live.record, home, target.agentId)
      await this.host.handOver(
        live,
        target.agentId,
        target.options,
        false,
        null,
        activeHandoff,
        undefined,
        target.maxRank,
        details,
      )
      if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) {
        throw new Error('delayed auto-switch preconditions no longer met')
      }
      this.host.applyBotChatLevelToTakeover(live)
      live.failure = null
      handedOver = true
      if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) return
      if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
      live.used = true
      delete live.record.cancelledLimit
      delete live.record.manualContinue
      this.notifyTookOver(live, fromName, target.agentId, target.name, info.reason)
      if (failed && hadNoAgentOutput && !failedAfterEnd) {
        this.host.startTurn(
          live,
          failed.prompt.content,
          this.host.now(),
          failed.prompt.id,
          null,
          isInterSession,
        )
      } else if (prevFailure?.action === 'prompt' && hadNoAgentOutput) {
        this.host.startTurn(
          live,
          prevFailure.content,
          this.host.now(),
          prevFailure.entryId,
          null,
          isInterSession,
        )
      } else {
        this.host.sendPrompt(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          retryContinueFrom(),
          undefined,
          undefined,
          undefined,
          true,
        )
      }
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Delayed auto-switch backup handoff for session ${sessionId} (${fromAgentId} -> ${target.agentId}) fell back: ${(error as Error).message}`,
      )
      if (!handedOver) {
        const live = this.host.live.get(sessionId)
        const record = live?.record ?? this.host.records.get(sessionId)
        if (record && isQuotaLimitLastTurn(record.lastTurn)) {
          this.planContinue(record, { notify: true })
          if (live) this.host.persist(live)
          else this.host.saveIndex(sessionId)
          this.host.touch(sessionId)
          this.host.tellStepLimit(record)
        }
      }
    } finally {
      if (handoffLive && activeHandoff && handoffLive.handoff === activeHandoff.token) {
        handoffLive.handoff = null
      }
      if (handoffLive && this.host.isLiveCurrent(sessionId, handoffLive)) {
        this.host.refreshRelease(handoffLive)
        this.host.resumeDeferredDispatch(handoffLive)
      }
      this.autoSwitchingLimit.delete(sessionId)
    }
  }

  /**
   * Plans waiting for a quota reset (known limit reset, else error `retryAt`, else +30 min) across
   * `[home, ...steps]` for `'swap'` or on the current agent for `'wait'` / `bot_work`.
   */
  planContinue(
    record: SessionRecord,
    options?: { forceWait?: boolean; notify?: boolean },
  ): 'waiting' | 'stopped' | 'none' {
    const turn = record.lastTurn
    if (!isQuotaLimitLastTurn(turn)) return 'none'
    const now = this.host.now()

    const currentWindow: CancelledLimitWindow | null =
      turn.limit?.resetsAt != null
        ? { window: turn.limit.window, resetsAt: turn.limit.resetsAt }
        : { window: 'usage_limit', resetsAt: turn.retryAt ?? turn.endedAt }

    if (options?.forceWait) {
      delete record.cancelledLimit
      record.manualContinue = true
    } else if (record.cancelledLimit && currentWindow) {
      if (sameLimitWindow(record.cancelledLimit, currentWindow)) {
        if (record.origin !== 'subagent' && !this.host.isArchived(record)) {
          turn.continuesAt = null
          delete turn.continuesBy
          delete turn.continuePaused
        }
        this.clearTimer(record.id)
        this.continueRetries.delete(record.id)
        return 'none'
      }
      delete record.cancelledLimit
    }

    if (
      record.origin === 'subagent' ||
      this.host.isArchived(record) ||
      (record.origin === 'bot_work' && this.host.deps.botWorkSuperseded?.(record.id))
    ) {
      if (record.origin === 'bot_work') {
        turn.continuesAt = null
        delete turn.continuesBy
        delete turn.continuePaused
        this.clearTimer(record.id)
        this.continueRetries.delete(record.id)
      }
      return 'none'
    }

    const live = this.host.live.get(record.id)
    const config =
      live && live.thread.session.config.length > 0
        ? live.thread.session.config
        : this.host.deps.options?.get(record.agentId)?.config
    const home = this.homeOf(record, config)
    const ownRule = this.ruleFor(home.agentId)

    // Sessions bound to a custom provider or bot_work never swap; bot_work keeps waiting on its
    // own agent unless its rule is set to `stop`.
    const effectiveRule: ResolvedAtLimitRule =
      record.origin === 'bot_work' || record.provider || isExternalAgent(record.agentId)
        ? {
            mode: ownRule.mode === 'stop' ? 'stop' : 'wait',
            to: [],
            waitWhenAllExhausted: ownRule.mode !== 'stop' && ownRule.waitWhenAllExhausted,
            legacy: ownRule.legacy,
          }
        : ownRule

    const checkTaskPool = this.taskPoolCheck(record)
    const homeConfig =
      home.agentId === record.agentId ? config : this.host.deps.options?.get(home.agentId)?.config

    const wait = chooseAtLimitWait({
      home,
      currentAgentId: record.agentId,
      rule: effectiveRule,
      homeConfig,
      currentConfig: config,
      candidates: this.candidates(checkTaskPool),
      now,
      currentLimitResetsAt: turn.limit?.resetsAt ?? null,
      currentRetryAt: turn.retryAt ?? null,
      triedAgentIds: this.limitRelayChain.get(record.id),
      forceWait: options?.forceWait || record.manualContinue === true,
      allowFullAccess: (id) => this.host.allowsAgentFullAccess(id),
    })

    if (!wait) {
      turn.continuesAt = null
      delete turn.continuesBy
      delete turn.continuePaused
      delete record.manualContinue
      this.clearTimer(record.id)
      this.continueRetries.delete(record.id)
      if (options?.notify) {
        this.notifyStopped(record)
      }
      return 'stopped'
    }

    delete turn.continuePaused
    turn.continuesAt = wait.resetsAt
    if (wait.agentId !== record.agentId) {
      turn.continuesBy = wait.agentId
    } else {
      delete turn.continuesBy
    }
    this.continueRetries.delete(record.id)
    const wakeAt =
      wait.source === 'fallback_30m' ? wait.resetsAt : wait.resetsAt + CONTINUE_AFTER_RESET_MS
    this.scheduleContinue(record.id, wait.agentId, wakeAt)
    if (options?.notify) {
      this.notifyWaiting(record, wait.agentId, wait.name, wait.resetsAt)
    }
    return 'waiting'
  }

  /** Restores continuation timers on host startup after a restart. */
  restoreOnLoad(): void {
    let dropped = false
    for (const record of this.host.records.values()) {
      const turn = record.lastTurn
      if (!isQuotaLimitLastTurn(turn) || typeof turn.continuesAt !== 'number') continue
      if (
        record.origin === 'subagent' ||
        this.host.isArchived(record) ||
        (record.origin === 'bot_work' && this.host.deps.botWorkSuperseded?.(record.id))
      ) {
        this.dropContinue(record.id)
        continue
      }
      const home = this.homeOf(record)
      const rule = this.ruleFor(home.agentId)
      const mayWait =
        record.manualContinue === true ||
        (record.origin === 'bot_work'
          ? rule.mode !== 'stop' && rule.waitWhenAllExhausted
          : rule.waitWhenAllExhausted)
      if (!mayWait) {
        record.lastTurn = { ...turn, continuesAt: null }
        delete record.lastTurn.continuesBy
        dropped = true
        continue
      }
      const targetAgent = turn.continuesBy ?? record.agentId
      this.scheduleContinue(
        record.id,
        targetAgent,
        Math.max(
          turn.continuesAt + CONTINUE_AFTER_RESET_MS,
          this.host.now() + CONTINUE_AFTER_START_MS,
        ),
      )
    }
    if (dropped) this.host.saveIndex()
  }

  private scheduleContinue(sessionId: string, targetAgentId: AgentId, at: number): void {
    this.clearTimer(sessionId)
    if (this.host.isStopped()) return
    const scheduledAt = this.staggerContinueAt(sessionId, targetAgentId, at)
    const delay = Math.min(Math.max(scheduledAt - this.host.now(), 0), 2 ** 31 - 1)
    const timer = setTimeout(() => {
      this.continues.delete(sessionId)
      this.continueDue.delete(sessionId)
      this.continueTarget.delete(sessionId)
      void this.continueSession(sessionId)
    }, delay)
    timer.unref?.()
    this.continues.set(sessionId, timer)
    this.continueDue.set(sessionId, scheduledAt)
    this.continueTarget.set(sessionId, targetAgentId)
  }

  private staggerContinueAt(sessionId: string, agentId: AgentId, baseAt: number): number {
    const existing: number[] = []
    for (const [otherId, dueAt] of this.continueDue) {
      if (otherId === sessionId) continue
      const otherAgent = this.continueTarget.get(otherId) ?? this.host.records.get(otherId)?.agentId
      if (otherAgent === agentId) existing.push(dueAt)
    }
    if (existing.length === 0) return baseAt
    existing.sort((a, b) => a - b)
    let candidate = Math.max(baseAt, this.host.now())
    for (const otherDue of existing) {
      if (
        candidate >= otherDue - CONTINUE_STAGGER_MS &&
        candidate < otherDue + CONTINUE_STAGGER_MS
      ) {
        candidate = otherDue + CONTINUE_STAGGER_MS
      }
    }
    return candidate
  }

  /**
   * Carries a waiting session on once its target agent resets. Re-checks limits through
   * `refreshLimits`, respects weekly windows behind 5-hour windows, relays when a different step
   * reset first, and drains queued user messages before sending `CONTINUE_PROMPT`.
   */
  async continueSession(sessionId: string): Promise<void> {
    const record = this.host.records.get(sessionId)
    const turn = record?.lastTurn
    if (!record || !isQuotaLimitLastTurn(turn) || typeof turn.continuesAt !== 'number') return
    if (
      this.host.isArchived(record) ||
      (record.origin === 'bot_work' && this.host.deps.botWorkSuperseded?.(sessionId))
    ) {
      this.dropContinue(sessionId)
      return
    }

    const home = this.homeOf(record)
    const rule = this.ruleFor(home.agentId)
    const mayWait =
      record.manualContinue === true ||
      (record.origin === 'bot_work'
        ? rule.mode !== 'stop' && rule.waitWhenAllExhausted
        : rule.waitWhenAllExhausted)
    if (!mayWait) {
      this.dropContinue(sessionId)
      return
    }

    const targetAgentId = turn.continuesBy ?? record.agentId
    if (
      !this.host.deps.agents.has(targetAgentId) ||
      this.host.deps.agents.isDisabled?.(targetAgentId)
    ) {
      this.replanOrDrop(record)
      return
    }

    await this.host.deps.agents.refreshLimits(targetAgentId).catch(() => {})
    if (!this.host.deps.agents.has(targetAgentId)) return

    const page = await this.host.readPage(record, (store) =>
      store.page(sessionId, null, null, 'refs'),
    )
    const pageConfig = page?.session.config ?? []
    const checkConfig =
      targetAgentId === record.agentId
        ? pageConfig
        : (this.host.deps.options?.get(targetAgentId)?.config ?? [])
    const targetModelValue =
      targetAgentId === record.agentId
        ? record.model
        : targetAgentId === home.agentId
          ? home.model
          : (rule.to.find((s) => s.agent === targetAgentId)?.model ?? home.model)
    const model = this.host.modelOptionOf(checkConfig, targetModelValue)
    const agentStatus = this.host.deps.agents.status(targetAgentId)
    const held = reachedLimit(agentStatus, model, this.host.now())
    if (held) {
      // Another step in the swap rule may already be usable even though this one hit a weekly cap.
      if (rule.mode === 'swap' && record.origin !== 'bot_work' && !record.provider) {
        this.limitRelayChain.delete(sessionId)
        const { target, skipped } = this.selectTakeover(
          record,
          pageConfig.length > 0 ? pageConfig : undefined,
          false,
        )
        if (target && target.agentId !== targetAgentId) {
          void this.runDelayedAutoSwitchOnLimit(sessionId, target, skipped, home, {
            reason: 'limit',
            limit: lastTurnLimit(agentStatus, held),
          })
          return
        }
      }
      if (held.resetsAt !== null && held.resetsAt > this.host.now()) {
        if (targetAgentId === record.agentId) {
          this.setContinue(sessionId, held.resetsAt, {
            limit: lastTurnLimit(agentStatus, held),
          })
        } else {
          // Re-plan across `[home, ...steps]` so the earliest still-waiting step wins.
          this.replanOrDrop(record)
        }
        return
      }
      const tried = (this.continueRetries.get(sessionId) ?? 0) + 1
      if (tried <= CONTINUE_RETRIES) {
        this.continueRetries.set(sessionId, tried)
        this.scheduleContinue(sessionId, targetAgentId, this.host.now() + CONTINUE_RETRY_MS)
        return
      }
      this.dropContinue(sessionId)
      return
    }

    let live: Live
    try {
      live = await this.host.revive(sessionId)
    } catch {
      this.dropContinue(sessionId)
      return
    }
    const current = live.record.lastTurn
    if (!isQuotaLimitLastTurn(current) || current.continuesAt !== turn.continuesAt) return
    if (live.record.origin === 'bot_work' && this.host.deps.botWorkSuperseded?.(sessionId)) {
      this.dropContinue(sessionId)
      return
    }
    const { status, queue, queuePaused } = live.thread.session
    if (!canSend(status)) {
      this.dropContinue(sessionId)
      return
    }

    // If a different agent in `[home, ...steps]` reset first, hand the session over to it now.
    if (targetAgentId !== live.record.agentId) {
      this.limitRelayChain.delete(sessionId)
      const fullHome = this.homeOf(live.record, live.thread.session.config)
      const checkTaskPool = this.taskPoolCheck(live.record)
      const homeConfig =
        fullHome.agentId === live.record.agentId
          ? live.thread.session.config
          : this.host.deps.options?.get(fullHome.agentId)?.config
      const stepChoices = atLimitStandInChoices({
        home: fullHome,
        currentAgentId: live.record.agentId,
        rule: this.ruleFor(fullHome.agentId),
        homeConfig,
        currentConfig: live.thread.session.config,
        candidates: this.candidates(checkTaskPool),
        now: this.host.now(),
        allowFullAccess: (id) => this.host.allowsAgentFullAccess(id),
      })
      const chosen = stepChoices.find((c) => c.agentId === targetAgentId) ?? stepChoices[0] ?? null
      if (!chosen) {
        this.replanOrDrop(live.record)
        return
      }
      const fromAgentId = live.record.agentId
      const fromName = this.host.deps.agents.name(fromAgentId)
      const activeHandoff = this.host.beginHandoff(live)
      try {
        const details = this.buildTakeoverDetails(live, fromAgentId, fromName, chosen, [], 'limit')
        this.updateHomeForRelay(live.record, fullHome, chosen.agentId)
        await this.host.handOver(
          live,
          chosen.agentId,
          chosen.options,
          false,
          null,
          activeHandoff,
          undefined,
          chosen.maxRank,
          details,
        )
        if (!this.host.isHandoffOwned(live, activeHandoff.token, activeHandoff.generation)) return
        this.host.applyBotChatLevelToTakeover(live)
        live.failure = null
        delete live.record.cancelledLimit
        delete live.record.manualContinue
        this.notifyTookOver(live, fromName, chosen.agentId, chosen.name, 'limit')
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not hand session ${sessionId} over to ${chosen.agentId} at reset: ${(error as Error).message}`,
        )
        this.dropContinue(sessionId)
        return
      } finally {
        if (live.handoff === activeHandoff.token) live.handoff = null
        if (this.host.isLiveCurrent(sessionId, live)) {
          this.host.refreshRelease(live)
          this.host.resumeDeferredDispatch(live)
        }
      }
      if (live.thread.session.queue.length > 0) {
        if (live.thread.session.queuePaused) this.host.update(live, { queuePaused: false })
        this.host.drainQueue(live)
        if (live.turn) return
      }
      try {
        await this.host.sendFromKettu(sessionId, CONTINUE_PROMPT, () => {
          const last = this.host.records.get(sessionId)?.lastTurn
          return !last || (isQuotaLimitLastTurn(last) && last.endedAt === current.endedAt)
        })
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not carry session ${sessionId} on after reset takeover: ${(error as Error).message}`,
        )
      }
      return
    }

    // Same agent reset: queued user messages go first.
    delete live.record.manualContinue
    if (queue.length > 0) {
      if (queuePaused) this.host.update(live, { queuePaused: false })
      this.host.drainQueue(live)
      if (live.turn) {
        this.notifyResumed(live)
        return
      }
    }
    try {
      let sent = false
      await this.host.sendFromKettu(sessionId, CONTINUE_PROMPT, () => {
        const last = this.host.records.get(sessionId)?.lastTurn
        const ok = isQuotaLimitLastTurn(last) && last.endedAt === current.endedAt
        if (ok) sent = true
        return ok
      })
      if (sent) this.notifyResumed(live)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not carry session ${sessionId} on: ${(error as Error).message}`,
      )
      this.dropContinue(sessionId)
    }
  }

  private replanOrDrop(record: SessionRecord): void {
    const live = this.host.live.get(record.id)
    const outcome = this.planContinue(record)
    if (outcome === 'none') {
      this.dropContinue(record.id)
      return
    }
    if (live) this.host.persist(live)
    else this.host.saveIndex(record.id)
    this.host.touch(record.id)
    this.host.tellStepLimit(record)
  }

  private setContinue(
    sessionId: string,
    resetsAt: number,
    options: { limit?: LastTurnLimit } = {},
  ): void {
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record?.lastTurn || !isQuotaLimitLastTurn(record.lastTurn)) return
    const nextLimit =
      options.limit ?? (record.lastTurn.limit ? { ...record.lastTurn.limit, resetsAt } : undefined)
    const nextLastTurn: LastTurn = {
      ...record.lastTurn,
      ...(nextLimit ? { limit: nextLimit } : {}),
      continuesAt: resetsAt,
    }
    delete nextLastTurn.continuePaused
    delete nextLastTurn.continuesBy
    record.lastTurn = nextLastTurn
    if (live) this.host.persist(live)
    else this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    this.continueRetries.delete(sessionId)
    this.scheduleContinue(sessionId, record.agentId, resetsAt + CONTINUE_AFTER_RESET_MS)
    this.host.tellStepLimit(record)
  }

  dropContinue(sessionId: string): void {
    this.clearTimer(sessionId)
    this.continueRetries.delete(sessionId)
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record?.lastTurn || record.lastTurn.continuesAt == null) return
    const nextLastTurn: LastTurn = {
      ...record.lastTurn,
      continuesAt: null,
    }
    delete nextLastTurn.continuesBy
    delete nextLastTurn.continuePaused
    record.lastTurn = nextLastTurn
    delete record.manualContinue
    if (live) this.host.persist(live)
    else this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    this.host.tellStepLimit(record)
  }

  /** Drops the continuation planned for a single session without changing any setting. */
  async cancelContinue(sessionId: string): Promise<void> {
    this.host.assertRegistered(sessionId)
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (record) {
      const cancelled =
        limitWindowOf(record.lastTurn) ??
        (live?.turn?.byAgent && typeof live.turn.priorLimit?.resetsAt === 'number'
          ? {
              window: live.turn.priorLimit.window,
              resetsAt: live.turn.priorLimit.resetsAt,
            }
          : isQuotaLimitLastTurn(record.lastTurn)
            ? {
                window: 'usage_limit',
                resetsAt:
                  record.lastTurn.retryAt ??
                  (typeof record.lastTurn.continuesAt === 'number'
                    ? record.lastTurn.continuesAt
                    : record.lastTurn.endedAt),
              }
            : null)
      const needsRecord =
        cancelled !== null &&
        (!record.cancelledLimit || !sameLimitWindow(record.cancelledLimit, cancelled))
      if (needsRecord) record.cancelledLimit = cancelled
      delete record.manualContinue
      const hadPlanned = record.lastTurn?.continuesAt != null
      this.dropContinue(sessionId)
      if (needsRecord && !hadPlanned) {
        if (live) this.host.persist(live)
        else this.host.saveIndex(sessionId)
      }
      return
    }
    this.dropContinue(sessionId)
  }

  /** Reverse of `cancelContinue`: arms continuation at reset for one stopped session, changing no setting. */
  async resumeContinue(sessionId: string): Promise<void> {
    this.host.assertRegistered(sessionId)
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record || !isQuotaLimitLastTurn(record.lastTurn)) return
    const outcome = this.planContinue(record, { forceWait: true })
    if (outcome === 'none') return
    if (live) this.host.persist(live)
    else this.host.saveIndex(sessionId)
    this.host.touch(sessionId)
    this.host.tellStepLimit(record)
  }

  /** Reconciles waiting/stopped sessions after per-agent `atLimit` or legacy settings change. */
  settingChanged(): void {
    let indexDirty = false
    for (const record of this.host.records.values()) {
      const turn = record.lastTurn
      if (!isQuotaLimitLastTurn(turn)) continue
      if (record.origin === 'subagent' || this.host.isArchived(record)) continue
      if (record.origin === 'bot_work' && this.host.deps.botWorkSuperseded?.(record.id)) continue

      const live = this.host.live.get(record.id)
      const config = live?.thread.session.config
      const home = this.homeOf(record, config)
      const rule = this.ruleFor(home.agentId)
      const shouldWait =
        record.manualContinue === true ||
        (record.origin === 'bot_work'
          ? rule.mode !== 'stop' && rule.waitWhenAllExhausted
          : rule.waitWhenAllExhausted)

      if (!shouldWait) {
        if (turn.continuesAt == null) continue
        record.lastTurn = { ...turn, continuesAt: null }
        delete record.lastTurn.continuesBy
        delete record.lastTurn.continuePaused
        this.clearTimer(record.id)
        this.continueRetries.delete(record.id)
        if (live) this.host.persist(live)
        else indexDirty = true
        this.host.touch(record.id)
        this.host.tellStepLimit(record)
      } else {
        const beforeAt = turn.continuesAt
        const beforeBy = turn.continuesBy
        const outcome = this.planContinue(record)
        if (
          outcome === 'waiting' &&
          (record.lastTurn?.continuesAt !== beforeAt || record.lastTurn?.continuesBy !== beforeBy)
        ) {
          if (live) this.host.persist(live)
          else indexDirty = true
          this.host.touch(record.id)
          this.host.tellStepLimit(record)
        }
      }
    }
    if (indexDirty) this.host.saveIndex()
  }

  private notifyTookOver(
    live: Live,
    fromName: string,
    toAgentId: AgentId,
    toName: string,
    reason: PreSendAccountSwitchReason,
  ): void {
    const locale = this.host.deps.settings().locale ?? 'en'
    const session = this.host.titleOf(live)
    const to = spacedName(toName, locale)
    const from = spacedName(fromName, locale)
    const bodyKey =
      reason === 'disabled'
        ? 'notice.atLimit.tookOverDisabledBody'
        : reason === 'revoked'
          ? 'notice.atLimit.tookOverRevokedBody'
          : 'notice.atLimit.tookOverBody'
    this.host.deps.events.planLimitNotice?.({
      sessionId: live.id,
      agentId: toAgentId,
      level: 'reached',
      key: `at-limit:${live.id}:swap`,
      title: t('notice.atLimit.tookOverTitle', { to }),
      body: t(bodyKey, { session, from }),
    })
  }

  private notifyWaiting(
    record: SessionRecord,
    waitAgentId: AgentId,
    waitAgentName: string,
    resetsAt: number,
  ): void {
    const locale = this.host.deps.settings().locale ?? 'en'
    const session = this.host.titleOf(record)
    const time = resetTimeText(resetsAt, this.host.now(), locale)
    const fromName = spacedName(this.host.deps.agents.name(record.agentId), locale)
    const whoName = spacedName(waitAgentName, locale)
    this.host.deps.events.planLimitNotice?.({
      sessionId: record.id,
      agentId: waitAgentId,
      level: 'reached',
      key: `at-limit:${record.id}:wait`,
      title: t('notice.atLimit.waitTitle', { time }),
      body:
        waitAgentId !== record.agentId
          ? t('notice.atLimit.waitOtherBody', { session, who: whoName })
          : t('notice.atLimit.waitOwnBody', { session, from: fromName }),
    })
  }

  private notifyStopped(record: SessionRecord): void {
    const locale = this.host.deps.settings().locale ?? 'en'
    const session = this.host.titleOf(record)
    const fromName = spacedName(this.host.deps.agents.name(record.agentId), locale)
    this.host.deps.events.planLimitNotice?.({
      sessionId: record.id,
      agentId: record.agentId,
      level: 'reached',
      key: `at-limit:${record.id}:stop`,
      title: t('notice.atLimit.stopTitle'),
      body: t('notice.atLimit.stopBody', { session, from: fromName }),
    })
  }

  private notifyResumed(live: Live): void {
    const locale = this.host.deps.settings().locale ?? 'en'
    const session = this.host.titleOf(live)
    const agent = spacedName(this.host.deps.agents.name(live.record.agentId), locale)
    this.host.deps.events.planLimitNotice?.({
      sessionId: live.id,
      agentId: live.record.agentId,
      level: 'reset',
      key: `at-limit:${live.id}:resumed`,
      title: t('notice.atLimit.resumedTitle', { agent }),
      body: t('notice.atLimit.resumedBody', { session }),
    })
  }
}

export { AT_LIMIT_FALLBACK_WAIT_MS, resolveSourceModelIdentity }
