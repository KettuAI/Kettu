// The options, mode and permission a new session starts with.

import {
  hasExplicitThoughtLevelOption,
  applyRememberedEffortStart,
  needsRememberUpdate,
  rememberMetaFor,
} from './remembered-efforts'
import { isFullAccessMode } from '@shared/agents'
import {
  type WorkflowPermissionMode,
  type TaskPermissionPolicy,
  resolveWorkflowStepPermission,
  workflowPermissionRank,
  workflowPermissionForRank,
  effectiveModeOf,
} from '@shared/permission-modes'
import { isPluginStarter } from '@shared/plugins'
import { isExternalStarter } from '@shared/external-mcp'
import { type BotGrantLevel, BOT_GATED_HARNESSES } from '@shared/bots'
import {
  scopeOfLevel,
  isTrustedBotWorkSource,
  scopeLevelOf,
  grantLevelOfWorkflowPermission,
} from '@shared/bot-grants'
import type { PermissionScope } from '@shared/routines'
import { type AgentId, type ConfigOption, type SessionView, harnessOf } from '@shared/thread'
import { startOrder, resolveStartOption, isValueOf, startModeIn } from '../agent-options'
import { agentError } from '../agent-manager/errors'
import { agyModelOptionOf, hasEmptyAgyModelTable, isValidAgyModelId } from '../acp/agy-model'
import { isKiroCollapsedModelList } from '../acp/kiro-models'
import { shouldApplyClaudeStartEffort } from '../claude/config'
import type { AgentConnection } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { samePath } from '../paths'
import {
  type ModeRank,
  isRanked,
  unrankedCeiling,
  unrankedModeAllowed,
  normalizeModeAlias,
  modeRank,
  startedMode,
  startableModes,
  FULL_ACCESS_RANK,
  type StartedScope,
  resolveStartedScope,
  STARTED_MAX,
  safeUnrankedModeFrom,
  defaultMode,
  heldCeiling,
  inheritedMode,
} from '../started-mode'
import { askingModeForScope } from '../routines/scope'
import type { SessionRecord } from '../storage'
import { SYNTHETIC_MODE_ID, mergeConfig } from '../session-updates'
import type { Live, StartedModeAsk, StartedModeHold } from './live'
import type { SessionManagerDeps } from './deps'
import { isSyntheticOnlyConfig, modeOptionId } from './config-values'
import { modelOf } from './usage-values'
import { isOutsideWork } from './read-hold'
import type { ProviderPins } from './provider-pins'

/** What it needs of the session manager. */
export interface StartOptionsHost {
  readonly deps: SessionManagerDeps
  readonly providerPins: ProviderPins
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly hostId: string
  isOwnRecord(record: SessionRecord): boolean
  knownOptionsOf(agentId: AgentId): ConfigOption[]
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  touch(sessionId: string): void
  configForOptionRemember(live: Live, config: readonly ConfigOption[]): ConfigOption[]
  shouldRecreateEmptyAgyMode(
    live: Live,
    connection: AgentConnection,
    option: ConfigOption,
    value: string | boolean,
  ): value is string
  recreateEmptyAgyMode(
    live: Live,
    connection: AgentConnection,
    modeOption: ConfigOption,
    targetMode: string,
  ): Promise<ConfigOption[]>
  save(live: Live): void
  workflowPermissionOfBotLevel(level: BotGrantLevel): WorkflowPermissionMode
  allowsAgentFullAccess(agentId: AgentId): boolean
  isDirectUserSessionTurn(sessionId: string): boolean
  starterRank(sessionId: string): ModeRank | null
}

/** Applies what a session starts with, and what holds it there. */
export class StartOptions {
  constructor(private readonly host: StartOptionsHost) {}

  /** Whether `record` belongs to a headless background session with no interactive composer. */
  isNonInteractiveStart(record: SessionRecord): boolean {
    return (
      record.origin === 'bot_work' ||
      record.origin === 'routine' ||
      record.origin === 'task' ||
      record.startedBy !== undefined ||
      record.remoteStartedBy !== undefined
    )
  }

  /** Whether an official Antigravity config snapshot indicates a degraded/poisoned model table. */
  isDegradedAgyConfig(
    agentId: AgentId,
    config: readonly ConfigOption[],
    options?: {
      provider?: unknown
      connection?: AgentConnection | null
      acpSessionId?: string
      requireModelOption?: boolean
    },
  ): boolean {
    if (options?.provider || harnessOf(agentId) !== 'antigravity') return false
    const requireModelOption =
      options?.requireModelOption ??
      agyModelOptionOf(this.host.deps.options?.get(agentId)?.config ?? []) !== undefined
    return (
      hasEmptyAgyModelTable(config, { requireModelOption }) ||
      (options?.acpSessionId !== undefined &&
        options.acpSessionId !== '' &&
        options.connection?.isAgySessionPoisoned?.(options.acpSessionId) === true)
    )
  }

  /**
   * Sets the values New session chose, in `startOrder`, each against the options as they stand
   * after the one before. A level the model then set lacks goes to the nearest lower one it
   * offers, which is not remembered as the user's. A value the session does not offer, or one the
   * agent refuses, is logged and left at the agent's value, so the start itself never fails on it.
   * With `restore` the values are ones a session already had, a fork's source's or its own as it
   * attaches again: they are not the user's latest choice, and the model is sent again while an
   * option is missing, since an agent can list an option only once a model is set. With `from`,
   * the options are worked on apart from the session's and returned, for the caller to report once
   * all are set; `stop` ends it before the next value.
   */
  /**
   * Records observed options for a freshly opened session, or triggers a background options probe
   * when Kiro returned a collapsed single-model fallback against a cached multi-model list.
   */
  noteSessionOptionsObserved(
    agentId: AgentId,
    folder: string,
    cached: readonly ConfigOption[],
    own: readonly ConfigOption[],
  ): void {
    if (harnessOf(agentId) === 'kiro' && isKiroCollapsedModelList(cached, own)) {
      void this.host.deps.agents.readOptions?.(agentId, folder)?.catch(() => {})
      return
    }
    void this.host.deps.agents.noteOptionsObserved?.(agentId, folder)
  }

  async applyStartOptions(
    live: Live,
    connection: AgentConnection,
    options: Record<string, string | boolean>,
    {
      restore = false,
      remember = true,
      skipRemember,
      applyRememberedEffort = false,
      from,
      stop,
      resend,
      refused,
    }: {
      restore?: boolean
      /** Whether the values count as the user's choice; not those an agent picked for a session. */
      remember?: boolean
      /** Specific option ids populated from defaults/inheritance that must not overwrite remembered values. */
      skipRemember?: ReadonlySet<string>
      /** Whether to restore per-model remembered reasoning effort when no explicit effort was passed. */
      applyRememberedEffort?: boolean
      from?: ConfigOption[]
      stop?: () => boolean
      /** Options sent even when they look unchanged, since the agent may not have kept them. */
      resend?: ReadonlySet<string>
      /** Takes why the agent refused a value, by the id it was asked under. */
      refused?: Map<string, string>
    } = {},
  ): Promise<ConfigOption[]> {
    const { agentId } = live.record
    const own = this.host.isOwnRecord(live.record)
    const canRemember = (id: string, option: ConfigOption): boolean =>
      !restore && remember && !skipRemember?.has(id) && (own || option.category === 'mode')
    let held = from
    const current = (): ConfigOption[] => held ?? live.thread.session.config
    const hasExplicitThoughtLevel = hasExplicitThoughtLevelOption(options, [
      ...current(),
      ...this.host.knownOptionsOf(agentId),
    ])
    let appliedRememberedEffort = false
    const maybeApplyRememberedEffort = async (): Promise<void> => {
      if (appliedRememberedEffort || !applyRememberedEffort || hasExplicitThoughtLevel || restore) {
        return
      }
      appliedRememberedEffort = true
      const next = await applyRememberedEffortStart({
        live,
        connection,
        config: current(),
        optionsStore: this.host.deps.options,
        stop,
        onWarn: (msg) => this.host.deps.diagnostics.log('warn', msg),
      })
      if (!next) return
      if (held) held = next
      else this.host.update(live, { config: next })
    }
    for (const id of startOrder(current(), Object.keys(options))) {
      if (stop?.()) break
      const asked = options[id]
      const initialConfig = current()
      let resolved = asked !== undefined ? resolveStartOption(initialConfig, id, asked) : null
      if (
        resolved &&
        (resolved.option.category === 'mode' || resolved.option.category === 'other')
      ) {
        await maybeApplyRememberedEffort()
        if (stop?.()) break
        if (current() !== initialConfig && asked !== undefined) {
          resolved = resolveStartOption(current(), id, asked)
        }
      }
      const activeConfig = current()
      const activeOption = resolved?.option
      const targetId = activeOption?.id ?? id
      const value = resolved ? resolved.value : asked
      const mapped = resolved?.mapped ?? false
      // When the session is already running on its Kettu-managed custom provider model (such as
      // `kettu_<id>/<model>` on OpenCode or Pi), keep it active instead of mapping the bare model
      // id onto a colliding native model choice. OpenCode and Pi list a native model of the same
      // name without that prefix, so there the bare id itself is not the provider's model.
      const harness = harnessOf(agentId)
      const alreadyOnProviderModel =
        activeOption?.category === 'model' &&
        typeof asked === 'string' &&
        live.record.provider !== undefined &&
        this.host.providerPins.providerModelFromConfig(live.record, activeConfig) === asked &&
        !(
          (harness === 'opencode' || harness === 'pi' || harness === 'omp') &&
          modelOf(activeConfig)?.trim() === asked
        )
      const offerMissing =
        restore &&
        activeOption?.category === 'model' &&
        Object.keys(options).some((wanted) => !activeConfig.some((o) => o.id === wanted))
      const forceClaudeEffort =
        harness === 'claude-code' && shouldApplyClaudeStartEffort(activeOption, value)
      if (
        value === undefined ||
        ((activeOption?.value === value || alreadyOnProviderModel) &&
          !offerMissing &&
          !resend?.has(targetId) &&
          !forceClaudeEffort)
      ) {
        if (
          !restore &&
          !alreadyOnProviderModel &&
          activeOption?.category === 'model' &&
          value !== undefined &&
          value === asked
        ) {
          const syncedProvider = this.host.providerPins.syncProviderModelFromConfig(
            live,
            activeConfig,
          )
          if (syncedProvider) {
            this.host.update(live, { provider: syncedProvider })
            if (live.saved) {
              this.host.persist(live)
              this.host.touch(live.id)
            }
          }
        }
        // An explicit choice that matches the agent's own default (e.g. switching permission mode
        // back from Full access to default) still needs to update the remembered value.
        if (
          value !== undefined &&
          activeOption &&
          canRemember(id, activeOption) &&
          !mapped &&
          !alreadyOnProviderModel &&
          value === asked &&
          needsRememberUpdate(
            this.host.deps.options,
            live.record,
            activeConfig,
            activeOption,
            value,
          )
        ) {
          this.host.deps.options?.chose(
            agentId,
            activeOption,
            value,
            this.host.configForOptionRemember(live, activeConfig),
            rememberMetaFor(live.record),
          )
        }
        continue
      }
      if (!activeOption || !isValueOf(activeOption, value)) {
        this.host.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} does not offer ${id} = ${String(value)}; keeping the agent's value`,
        )
        continue
      }
      if (
        activeOption.category === 'mode' &&
        typeof value === 'string' &&
        !isRanked(harnessOf(agentId)) &&
        live.startedMode !== null
      ) {
        const ceiling =
          live.startedMode.ceiling ??
          unrankedCeiling(live.startedMode.starter, live.startedMode.scope)
        if (!unrankedModeAllowed(value, ceiling)) {
          this.host.deps.diagnostics.log(
            'warn',
            `${agentId} session ${live.id} blocked unranked mode ${targetId} = ${value} above caller ceiling`,
          )
          continue
        }
      }
      if (
        harnessOf(agentId) === 'antigravity' &&
        (activeOption.category === 'model' || targetId === 'model') &&
        !isValidAgyModelId(value)
      ) {
        this.host.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} skipped invalid model start option ${targetId} = ${String(value)}`,
        )
        continue
      }
      try {
        let next: ConfigOption[]
        if (targetId === SYNTHETIC_MODE_ID) {
          await connection.setMode(live.record.acpSessionId, value as string)
          next = activeConfig.map((o): ConfigOption => (o.id === targetId ? { ...o, value } : o))
        } else if (this.host.shouldRecreateEmptyAgyMode(live, connection, activeOption, value)) {
          next = mergeConfig(
            activeConfig,
            await this.host.recreateEmptyAgyMode(live, connection, activeOption, value),
          )
        } else {
          next = mergeConfig(
            activeConfig,
            await connection.setConfigOption(live.record.acpSessionId, targetId, value),
          )
        }
        // Gone meanwhile: what the agent answered no longer belongs to a session.
        if (stop?.()) break
        const syncedProvider =
          activeOption.category === 'model'
            ? this.host.providerPins.syncProviderModelFromConfig(live, next)
            : null
        if (held) {
          held = next
          if (syncedProvider) {
            this.host.update(live, { provider: syncedProvider })
            if (live.saved) {
              this.host.persist(live)
              this.host.touch(live.id)
            }
          }
        } else {
          this.host.update(live, {
            config: next,
            ...(syncedProvider ? { provider: syncedProvider } : {}),
          })
          if (syncedProvider && live.saved) {
            this.host.persist(live)
            this.host.touch(live.id)
          }
        }
        if (canRemember(id, activeOption) && !mapped && value === asked) {
          this.host.deps.options?.chose(
            agentId,
            activeOption,
            value,
            this.host.configForOptionRemember(live, next),
            rememberMetaFor(live.record),
          )
        } else if (!restore && !live.record.provider) this.host.deps.options?.seen(agentId, next)
      } catch (error) {
        refused?.set(id, agentError(error).message)
        this.host.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} refused ${targetId} = ${String(value)}: ${agentError(error).message}`,
        )
      }
    }
    await maybeApplyRememberedEffort()
    return current()
  }

  /**
   * A run's session starts in the mode its level names; one that cannot be set fails the run
   * before anything is sent, so it never starts in a broader mode than its scope.
   */
  async applyRoutineMode(live: Live, connection: AgentConnection): Promise<void> {
    const wanted = live.routineMode
    if (wanted === null) return
    const option = live.thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    // An agent that offers no modes has no broader one to choose, and its own rules ask.
    if (!option) return
    const choice = option.choices?.find((candidate) => candidate.value === wanted)
    if (!choice) {
      throw new HostError(
        'restricted',
        t('routines.noScopeMode', { agent: this.host.deps.agents.name(live.record.agentId) }),
      )
    }
    if (option.value === wanted) return
    try {
      await this.setModeBeforeStart(live, connection, option, wanted)
      if (option.id in live.startValues) live.startValues[option.id] = wanted
    } catch {
      throw new HostError(
        'restricted',
        t('routines.modeFailed', { agent: this.host.deps.agents.name(live.record.agentId) }),
      )
    }
  }

  /** Sets a starting session's mode option before its first prompt; the agent's refusal throws. */
  private async setModeBeforeStart(
    live: Live,
    connection: AgentConnection,
    option: ConfigOption,
    value: string,
  ): Promise<void> {
    let config: ConfigOption[]
    if (option.id === SYNTHETIC_MODE_ID) {
      await connection.setMode(live.record.acpSessionId, value)
      config = live.thread.session.config.map((current) =>
        current.id === option.id ? { ...current, value } : current,
      )
    } else {
      config = mergeConfig(
        live.thread.session.config,
        await connection.setConfigOption(live.record.acpSessionId, option.id, value),
      )
    }
    this.host.update(live, { config })
    this.host.save(live)
  }

  /**
   * 按 Bot 权限级别配置会话初始模式与作用域：
   * - full：启用完全访问；
   * - 主人个人对话或受信任交接发起的 bot_work（write/commands）：支持原生模式分级的 Agent 直接走对应原生模式（不再把 Claude Code / Codex / Pi 锁回 default 询问模式）；
   * - 其他场景（bot_main、外部渠道/Webhook/定时任务 bot_work、read 只读）下 Claude Code / Codex / Pi 保持询问模式并由 Kettu 在对应作用域内把关；
   * - 其他具备原生模式分级的 Agent（如 Antigravity、DeepSeek）：映射到对应原生模式（read→ask、write→accept-edits、commands→auto）；
   * - 无分级 Agent：回退至默认询问模式。
   */
  configureBotLevel(
    live: Pick<
      Live,
      'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'sessionAlwaysAllow'
    >,
    agentId: AgentId,
    level: BotGrantLevel,
    requestedMode: string | null,
    fromOutside = false,
  ): void {
    if (level === 'full') {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel('commands'),
        permissionMode: 'full-access',
        requestedMode,
      })
      return
    }
    const harness = harnessOf(agentId)
    const isTrustedNativeWork =
      live.record.origin === 'bot_work' &&
      !fromOutside &&
      !isOutsideWork(live.record.bot) &&
      isTrustedBotWorkSource(live.record.bot?.sourceKind)
    if (isTrustedNativeWork && level !== 'read' && isRanked(harness)) {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel(level),
        permissionMode: this.host.workflowPermissionOfBotLevel(level),
        requestedMode,
      })
      return
    }
    if (BOT_GATED_HARNESSES.has(harness)) {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel(level),
        permissionMode: null,
        requestedMode,
      })
      return
    }
    if (isRanked(harness)) {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel(level),
        permissionMode: this.host.workflowPermissionOfBotLevel(level),
        requestedMode,
      })
      return
    }
    // 无分级且非 Kettu 把关的 Agent：回退至默认询问模式。
    live.routineScope = null
    live.routineMode = askingModeForScope(agentId, scopeLevelOf(level))
  }

  /**
   * Configures either a legacy scope-gated asking mode or an explicit 4-tier permission policy
   * (used by routines and owner-initiated Bot work sessions). External/non-main callers must pass
   * `permissionMode: null` so they stay locked inside `scope`.
   */
  configureScopedOrTieredPermission(
    live: Pick<
      Live,
      'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'sessionAlwaysAllow'
    >,
    params: {
      agentId: AgentId
      scope: PermissionScope
      permissionMode: WorkflowPermissionMode | null
      requestedMode: string | null
    },
  ): void {
    const { agentId, scope, permissionMode, requestedMode } = params
    const harness = harnessOf(agentId)
    if (permissionMode === null) {
      live.routineScope = scope
      let asking = askingModeForScope(agentId, scope.level)
      // Allow an explicit narrower mode (e.g. read-only or plan) requested inside a scope-gated dispatch.
      if (asking !== null && requestedMode !== null && isRanked(harness)) {
        const normalized = normalizeModeAlias(harness, requestedMode)
        const askingRank = modeRank(harness, asking) ?? 1
        const wantedRank = modeRank(harness, normalized)
        if (wantedRank !== null && wantedRank <= askingRank) {
          asking =
            normalized === 'plan'
              ? 'plan'
              : startedMode(harness, normalized, askingRank, { allowFullAccess: false })
        }
      }
      live.routineMode = asking
      return
    }
    const policy: TaskPermissionPolicy = { source: 'explicit', level: permissionMode }
    if (live.record.origin !== 'bot_main') live.record.permissionPolicy = policy
    const allowFullAccess = this.host.allowsAgentFullAccess(agentId)
    const resolved = resolveWorkflowStepPermission({
      policy,
      targetAgentId: agentId,
      allowFullAccess,
    })
    if (isRanked(harness)) {
      if (
        permissionMode === 'ask' &&
        requestedMode !== null &&
        normalizeModeAlias(harness, requestedMode) === 'plan' &&
        modeRank(harness, 'plan') === 1
      ) {
        live.startedMode = null
        live.routineScope = scopeOfLevel('read')
        live.routineMode = 'plan'
        return
      }
      if (resolved.mode !== null) {
        const ceilingRank = modeRank(harness, resolved.mode.value) ?? 1
        let wanted = resolved.mode.value
        if (requestedMode !== null) {
          const normalized = normalizeModeAlias(harness, requestedMode)
          if (startableModes(harness, FULL_ACCESS_RANK).includes(normalized)) {
            wanted = startedMode(harness, normalized, ceilingRank, { allowFullAccess })
          }
        }
        live.startedMode = {
          starter: ceilingRank,
          wanted,
          scope: 'same-scope',
          ceiling: ceilingRank,
        }
        const effectiveRank = modeRank(harness, wanted) ?? ceilingRank
        if (
          live.record.origin !== 'bot_main' &&
          effectiveRank < workflowPermissionRank(permissionMode)
        ) {
          live.record.permissionPolicy = {
            source: 'explicit',
            level: workflowPermissionForRank(effectiveRank),
          }
        }
        live.routineScope = null
        live.routineMode = null
        if (harness === 'pi' && isFullAccessMode(wanted)) {
          live.sessionAlwaysAllow = true
          live.record.sessionAlwaysAllow = true
        }
      } else {
        live.routineScope = scope
        live.routineMode = askingModeForScope(agentId, scope.level)
      }
      return
    }
    // Unranked harnesses (e.g. OpenCode, ZCode, Cline): full-access lifts the asking lock, while
    // narrower explicit tiers keep a matching asking/read-only mode ceiling so they cannot widen.
    if (permissionMode === 'full-access') {
      live.startedMode = null
      live.routineScope = null
      live.routineMode = null
      return
    }
    const tierRank = workflowPermissionRank(permissionMode)
    const tierScopeLevel = scopeLevelOf(
      grantLevelOfWorkflowPermission(permissionMode) as Exclude<BotGrantLevel, 'full'>,
    )
    const asking = askingModeForScope(agentId, tierScopeLevel)
    live.routineScope = null
    live.routineMode = asking
    live.startedMode =
      permissionMode === 'ask' || asking === null
        ? { starter: tierRank, wanted: null, scope: 'same-scope', ceiling: tierRank }
        : null
  }

  /**
   * Resolves the effective inheritance scope and ceiling rank for a verified caller session:
   * - Top-level user sessions, regular user sessions during a direct human user turn (including
   *   adopted child/derived user sessions), and personal Bot main chats inherit up to their
   *   current effective rank (or Full access when unranked and not planning).
   * - Workflow step sessions (`task`), routines with `allowSubsessions` + explicit `permissionMode`,
   *   and owner-initiated `bot_work` sessions with an explicit `permissionPolicy` inherit up to
   *   their policy ceiling (never exceeding their live effective mode).
   * - Everything else (plugins, external Bot threads, scope-gated routines, and derived user
   *   sessions outside a direct human user turn) stays `cross-scope`.
   */
  resolveStarterGrant(starterRecord: SessionRecord | undefined): {
    scope: StartedScope
    starter: ModeRank | null
    inheritsFromPolicy: boolean
  } {
    if (!starterRecord || this.host.live.get(starterRecord.id)?.prepared) {
      return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
    }
    const isTopUser =
      starterRecord.origin === 'user' &&
      starterRecord.startedBy === undefined &&
      starterRecord.remoteStartedBy === undefined
    const isDirectUserTurn =
      starterRecord.origin === 'user' && this.host.isDirectUserSessionTurn(starterRecord.id)
    const isPersonalBotMain =
      starterRecord.origin === 'bot_main' && starterRecord.bot?.sourceKind !== 'channel'
    if (isTopUser || isDirectUserTurn || isPersonalBotMain) {
      return {
        scope: 'same-scope',
        starter: this.host.starterRank(starterRecord.id),
        inheritsFromPolicy: false,
      }
    }
    const live = this.host.live.get(starterRecord.id)
    const policy = live?.taskPermission ?? starterRecord.permissionPolicy ?? null
    if (starterRecord.origin === 'task') {
      const liveConfig = live?.thread.session.config ?? []
      const liveEffective =
        liveConfig.length > 0 && !isSyntheticOnlyConfig(liveConfig)
          ? effectiveModeOf(starterRecord.agentId, liveConfig)
          : null
      if (liveEffective?.planning) {
        return { scope: 'same-scope', starter: 1, inheritsFromPolicy: true }
      }
      if (policy?.level) {
        return {
          scope: 'same-scope',
          starter: workflowPermissionRank(policy.level),
          inheritsFromPolicy: true,
        }
      }
      const liveRank = this.host.starterRank(starterRecord.id)
      if (liveRank !== null) {
        return { scope: 'same-scope', starter: liveRank, inheritsFromPolicy: true }
      }
      return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
    }
    const canInheritPolicy =
      policy !== null &&
      policy.level !== null &&
      ((starterRecord.origin === 'routine' && starterRecord.routineAllowSubsessions === true) ||
        starterRecord.origin === 'bot_work')
    if (canInheritPolicy && policy?.level) {
      const policyRank = workflowPermissionRank(policy.level)
      const liveRank = this.host.starterRank(starterRecord.id)
      const effectiveRank =
        liveRank !== null ? (Math.min(policyRank, liveRank) as ModeRank) : policyRank
      return {
        scope: 'same-scope',
        starter: effectiveRank,
        inheritsFromPolicy: true,
      }
    }
    return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
  }

  /**
   * Resolves the server-authoritative permission hold for an agent-, plugin-, or workflow-started
   * session from the real parent session record, host identity, and canonical target project path.
   * Never trusts caller-supplied parent rank or scope claims.
   */
  resolveStartedHold(
    params: {
      agentId: AgentId
      parentId?: string
      startedBy?: string
      modeStarterId?: string
      startedMode: StartedModeAsk
      parentHostId?: string
      targetHostId?: string
    },
    targetProjectPath: string,
  ): StartedModeHold {
    const starterId = params.startedBy ?? params.modeStarterId
    const starterRecord =
      starterId !== undefined && !isPluginStarter(starterId) && !isExternalStarter(starterId)
        ? (this.host.live.get(starterId)?.record ?? this.host.records.get(starterId))
        : undefined
    if (
      starterId !== undefined &&
      isPluginStarter(starterId) &&
      params.startedMode.toAuto !== true
    ) {
      const { starter, wanted } = params.startedMode
      return { starter, wanted, scope: 'same-scope', ceiling: null, byPlugin: true }
    }
    const parentHostId = params.parentHostId ?? (starterRecord ? this.host.hostId : null)
    const targetHostId = params.targetHostId ?? this.host.hostId
    const parentMatches =
      starterRecord !== undefined &&
      (params.parentId === undefined || params.parentId === starterRecord.id)
    const grant = parentMatches
      ? this.resolveStarterGrant(starterRecord)
      : { scope: 'cross-scope' as StartedScope, starter: null, inheritsFromPolicy: false }
    const scope: StartedScope =
      grant.scope === 'same-scope'
        ? 'same-scope'
        : resolveStartedScope(
            {
              verifiedParent: false,
              parentHostId,
              targetHostId,
              parentProject: null,
              targetProject: targetProjectPath,
            },
            (a, b) => samePath(a, b, this.host.deps.platform),
          )
    const realCrossRank =
      parentMatches && starterRecord ? this.host.starterRank(starterRecord.id) : null
    const starter =
      grant.scope === 'same-scope'
        ? grant.starter
        : realCrossRank !== null
          ? (Math.min(realCrossRank, STARTED_MAX) as ModeRank)
          : params.startedMode.starter !== null
            ? (Math.min(params.startedMode.starter, STARTED_MAX) as ModeRank)
            : null
    return {
      starter,
      wanted: params.startedMode.wanted,
      scope,
      ceiling: null,
    }
  }

  /**
   * Sets the start value of a started session's mode once the agent's own is known:
   * - In `same-scope` with a ranked parent, inherits the parent's current effective permission
   *   tier directly (including Full access) unless a narrower mode was explicitly asked.
   * - In `same-scope` with an unranked top-level owner parent (`starter === null`), respects the
   *   explicitly requested mode or falls back to the target agent's configured/remembered mode
   *   without imposing an artificial Auto cap.
   * - In `cross-scope`, uses the agent's start/default mode capped below Full access.
   * - On unranked harnesses below `FULL_ACCESS_RANK`, strips disallowed elevated modes from
   *   `startValues` and clamps any elevated default mode down to a safe asking/read-only choice.
   */
  holdStartedMode(live: Live, config: readonly ConfigOption[]): void {
    const hold = live.startedMode
    const { agentId } = live.record
    const harness = harnessOf(agentId)
    if (!hold) return
    if (!isRanked(harness)) {
      const ceiling = hold.ceiling ?? unrankedCeiling(hold.starter, hold.scope)
      hold.ceiling = ceiling
      if (ceiling >= FULL_ACCESS_RANK) return
      const modeOptions = config.filter(
        (option) => option.category === 'mode' && option.type === 'select',
      )
      const modeIds = new Set<string>(['mode', ...modeOptions.map((option) => option.id)])
      for (const id of modeIds) {
        const raw = live.startValues[id]
        if (typeof raw === 'string' && !unrankedModeAllowed(raw, ceiling)) {
          delete live.startValues[id]
        }
      }
      for (const option of modeOptions) {
        const effective =
          typeof live.startValues[option.id] === 'string'
            ? (live.startValues[option.id] as string)
            : typeof option.value === 'string'
              ? option.value
              : null
        if (effective !== null && !unrankedModeAllowed(effective, ceiling)) {
          const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
          if (safe !== null) {
            live.startValues[option.id] = safe
            live.skipRememberKeys = new Set([...(live.skipRememberKeys ?? []), option.id])
          }
        }
      }
      return
    }
    const optionId = modeOptionId(agentId)
    if (optionId === null) return
    // Native Pi (when Kettu-managed permission modes are off) and Pi < 1.0.0 omit the `mode`
    // option; never inject a phantom start mode into `startValues`.
    if (
      harness === 'pi' &&
      !config.some((option) => option.id === optionId && option.type === 'select')
    ) {
      return
    }
    const own = config.find((option) => option.id === optionId)?.value
    const rememberedRaw = this.host.deps.options?.rememberedOf(agentId)?.[optionId]
    const configuredOrDefault =
      startModeIn(this.host.deps.settings(), agentId) ??
      (typeof own === 'string' ? own : defaultMode(harness))
    const agentMode =
      hold.byPlugin || (hold.scope === 'same-scope' && hold.starter === null)
        ? (startModeIn(this.host.deps.settings(), agentId) ??
          (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
          (typeof own === 'string' ? own : defaultMode(harness)))
        : configuredOrDefault
    const allowFullAccess = this.host.allowsAgentFullAccess(agentId)
    hold.ceiling = heldCeiling(hold, harness, agentMode)
    const inherits = hold.scope === 'same-scope' && hold.starter !== null && !hold.byPlugin
    const fallback = inherits
      ? inheritedMode(harness, hold.ceiling, { allowFullAccess })
      : agentMode
    live.startValues[optionId] = startedMode(harness, hold.wanted ?? fallback, hold.ceiling, {
      allowFullAccess,
    })
    // 由 startedMode 自动派生的初始权限模式不写入全局 remembered 记忆，避免污染普通会话默认配置。
    live.skipRememberKeys = new Set([...(live.skipRememberKeys ?? []), optionId])
  }

  /**
   * A started session keeps a mode under its ceiling and no wider than the mode held for it,
   * falling back to the widest allowed mode the agent takes when the one held is refused; one it
   * leaves wider fails the start before anything is sent.
   */
  async applyStartedMode(live: Live, connection: AgentConnection): Promise<void> {
    const ceiling = live.startedMode?.ceiling ?? null
    const { agentId } = live.record
    const harness = harnessOf(agentId)
    if (ceiling === null) return
    if (!isRanked(harness)) {
      if (ceiling >= FULL_ACCESS_RANK) return
      const modeOptions = live.thread.session.config.filter(
        (candidate) => candidate.category === 'mode' && candidate.type === 'select',
      )
      for (const option of modeOptions) {
        if (typeof option.value !== 'string' || unrankedModeAllowed(option.value, ceiling)) continue
        const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
        if (safe !== null) {
          try {
            await this.setModeBeforeStart(live, connection, option, safe)
            const latest = live.thread.session.config.find(
              (candidate) => candidate.id === option.id && candidate.type === 'select',
            )?.value
            if (typeof latest === 'string' && unrankedModeAllowed(latest, ceiling)) {
              live.startValues[option.id] = latest
              continue
            }
          } catch {
            // Fall through to fail-closed rejection below.
          }
        }
        throw new HostError(
          'restricted',
          t('session.startedModeFailed', { agent: this.host.deps.agents.name(agentId) }),
        )
      }
      return
    }
    const optionId = modeOptionId(agentId)
    if (optionId === null) return
    const option = live.thread.session.config.find(
      (candidate) => candidate.id === optionId && candidate.type === 'select',
    )
    // Legacy Pi (< 1.0.0) and minimal Pi test connections omit the `mode` option and govern
    // permissions via `enforcePermissions`, `routineScope`, or `sessionAlwaysAllow` instead.
    if (harness === 'pi' && !option) return
    const held = live.startValues[optionId]
    const limit = Math.min(
      ceiling,
      typeof held === 'string' ? (modeRank(harness, held) ?? 1) : ceiling,
    ) as ModeRank
    const allowed = startableModes(harness, limit, {
      allowFullAccess: this.host.allowsAgentFullAccess(agentId),
    })
    const currentValue = (): string | null => {
      const latest = live.thread.session.config.find(
        (candidate) => candidate.id === optionId && candidate.type === 'select',
      )?.value
      return typeof latest === 'string' ? latest : null
    }
    const offered = option?.choices?.map((choice) => choice.value) ?? []
    if (option && typeof option.value === 'string' && allowed.includes(option.value)) {
      if (option.value === held) return
      // `held` was refused or not offered during `applyStartOptions` while the session stayed at a
      // narrower allowed mode; try any wider allowed mode up to `limit`, then keep `startValues`
      // synced with the mode that actually took effect so `lostValues` does not hold the prompt.
      const currentRank = modeRank(harness, option.value) ?? 1
      for (const mode of [...allowed].reverse()) {
        if (mode === held || mode === option.value) continue
        if ((modeRank(harness, mode) ?? 1) <= currentRank) break
        if (!offered.includes(mode)) continue
        try {
          await this.setModeBeforeStart(live, connection, option, mode)
          const actual = currentValue()
          if (
            actual !== null &&
            allowed.includes(actual) &&
            (modeRank(harness, actual) ?? 1) > currentRank
          ) {
            live.startValues[optionId] = actual
            return
          }
        } catch {
          // The next narrower mode may still be taken.
        }
      }
      const settled = currentValue()
      if (settled !== null && allowed.includes(settled)) {
        live.startValues[optionId] = settled
        return
      }
    }
    for (const mode of [...allowed].reverse()) {
      if (!option || !offered.includes(mode)) continue
      try {
        await this.setModeBeforeStart(live, connection, option, mode)
        const actual = currentValue()
        if (actual !== null && allowed.includes(actual)) {
          live.startValues[optionId] = actual
          return
        }
      } catch {
        // The next narrower mode may still be taken.
      }
    }
    throw new HostError(
      'restricted',
      t('session.startedModeFailed', { agent: this.host.deps.agents.name(agentId) }),
    )
  }
}
