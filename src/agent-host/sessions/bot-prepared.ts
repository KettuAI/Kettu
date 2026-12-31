// A Bot's chat opened ahead of its first message.

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { SessionSummary } from '@shared/agent-host'
import { isFullAccessMode } from '@shared/agents'
import {
  type SessionStatus,
  type AgentId,
  type ConfigOption,
  type SessionView,
  harnessOf,
} from '@shared/thread'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { mergeStartValues, resolveStartOption } from '../agent-options'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import { agyModelOptionOf, isAgyModelOptionId } from '../acp/agy-model'
import { shouldApplyClaudeStartEffort } from '../claude/config'
import type { SessionOptions, AgentConnection } from '../connection'
import { invalidParams, HostError } from '../errors'
import { t } from '../i18n'
import { pathKey } from '../paths'
import type { SessionRecord } from '../storage'
import type { Live, BotPreparedSlot, Prepared } from './live'
import type { SessionTimings, SessionManagerDeps } from './deps'
import { normalizeTransientAuthError, isCredentialExpiredError } from './notices'
import { removedWhileStarting } from './start-cancelled'
import type { ProviderPins } from './provider-pins'
import type { StartOptions } from './start-options'
import type { FrozenPrefixes } from './frozen-prefixes'
import type { SessionRenewal } from './session-renewal'
import type { PreparedSessions } from './prepared-sessions'
import type { BotMainSessionPrepareParams, BotMainLaunchPlan } from './bot-launch'

/** What it needs of the session manager. */
export interface BotPreparedHost {
  readonly timings: SessionTimings
  readonly preparedSessions: PreparedSessions
  readonly deps: SessionManagerDeps
  readonly startOptions: StartOptions
  readonly now: () => number
  readonly live: Map<string, Live>
  readonly frozenPrefixes: FrozenPrefixes
  readonly renewal: SessionRenewal
  readonly providerPins: ProviderPins
  readonly botPreparedSlots: Map<string, BotPreparedSlot>
  stopped(): boolean
  botSlotOf(portId: string): BotPreparedSlot
  resolveBotMainLaunchPlan(params: BotMainSessionPrepareParams): BotMainLaunchPlan
  serializeConfig<T>(sessionId: string, run: () => Promise<T>): Promise<T>
  touch(sessionId: string): void
  summary(sessionId: string): SessionSummary
  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live
  cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string>
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
  startsInFullAccess(
    live: Pick<Live, 'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'createMaxRank'>,
    values: Record<string, string | boolean>,
  ): boolean
  removeUnlisted(sessionId: string, runtime: AgentRuntime, acpSessionId: string): Promise<void>
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void
  attach(live: Live, connection: AgentConnection): void
  attachedOn(live: Live, version: string | undefined, resumed: boolean): void
  defaultConfigForCache(
    agentId: AgentId,
    own: readonly ConfigOption[],
    cached: readonly ConfigOption[],
    options?: { explicitMode?: boolean; explicitModel?: boolean },
  ): ConfigOption[]
  update(live: Live, changes: Partial<SessionView>): void
}

/** Opens a Bot's next chat before it is needed. */
export class BotPrepared {
  constructor(private readonly host: BotPreparedHost) {}

  /** Arms or refreshes the host-side safety-net idle timer for a Bot prepared session. */
  private armBotPreparedIdle(live: Live, prepared: Prepared): void {
    if (prepared.idleTimer) {
      clearTimeout(prepared.idleTimer)
      prepared.idleTimer = null
    }
    const ms = this.host.timings.botPreparedIdleMs
    if (this.host.stopped() || ms <= 0) return
    const timer = setTimeout(() => {
      if (prepared.idleTimer === timer) prepared.idleTimer = null
      if (this.host.stopped() || live.prepared !== prepared || prepared.adopting) return
      void this.host.preparedSessions.dropPrepared(live).catch(() => {})
    }, ms)
    timer.unref?.()
    prepared.idleTimer = timer
  }

  /**
   * Pre-warms a `bot_main` session for a blank Bot chat on `portId`, isolated from New session's
   * `preparedSlots`. Reuses an existing matching Bot prepared session (applying updated model,
   * effort, or compatible native mode options in place) unless `replace` is true or the launch
   * configuration changed.
   */
  async prepareBotMainSession(
    params: BotMainSessionPrepareParams & { replace?: boolean },
    portId: string,
  ): Promise<SessionSummary> {
    const { agents } = this.host.deps
    if (!agents.has(params.bot.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.bot.agentId }))
    }
    agents.assertEnabled(params.bot.agentId)
    await mkdir(params.workspaceDir, { recursive: true })
    const slot = this.host.botSlotOf(portId)
    const externalConfigChanged =
      (await agents.syncExternalConfig?.(params.bot.agentId, params.workspaceDir)) === true
    if (externalConfigChanged) {
      slot.stale = true
    }
    const plan = this.host.resolveBotMainLaunchPlan(params)
    const held = slot.next ?? (slot.stale ? null : slot.current)
    if (!params.replace && held?.prepared?.bot && held.prepared.key === plan.key) {
      await held.prepared.opening
      if (held.prepared?.bot && held.connection && !held.closing) {
        this.armBotPreparedIdle(held, held.prepared)
        await this.host.serializeConfig(held.id, async () => {
          if (!held.prepared?.bot || !held.connection || held.closing) return
          const ownConfig = held.thread.session.config
          const mergedWanted = mergeStartValues(ownConfig, plan.startValues)
          const changedOptions: Record<string, string | boolean> = {}
          const isClaude = harnessOf(held.record.agentId) === 'claude-code'
          for (const [id, value] of Object.entries(mergedWanted)) {
            const resolved = resolveStartOption(ownConfig, id, value)
            if (
              !resolved ||
              resolved.option.value !== resolved.value ||
              (isClaude && shouldApplyClaudeStartEffort(resolved.option, resolved.value))
            ) {
              changedOptions[id] = value
            }
          }
          if (Object.keys(changedOptions).length > 0) {
            await this.host.startOptions.applyStartOptions(held, held.connection, changedOptions, {
              remember: false,
              skipRemember: plan.skipRememberKeys.size > 0 ? plan.skipRememberKeys : undefined,
              stop: () =>
                !held.prepared || held.closing || !held.connection || held.connection.isClosed,
            })
          }
          if (held.prepared?.bot) {
            held.prepared.bot.model = params.bot.model
            held.prepared.bot.effort = params.bot.effort
            held.prepared.bot.mode = params.mode ?? null
            held.startValues = { ...plan.startValues }
            held.explicitStartCategories =
              plan.explicitStartCategories.size > 0
                ? new Set(plan.explicitStartCategories)
                : undefined
            held.skipRememberKeys =
              plan.skipRememberKeys.size > 0 ? new Set(plan.skipRememberKeys) : undefined
            this.host.touch(held.id)
          }
        })
      }
      return this.host.summary(held.id)
    }
    if (
      slot.current?.prepared?.bot &&
      slot.current.prepared.bot.botId !== params.bot.id &&
      !slot.current.prepared.adopting
    ) {
      void this.host.preparedSessions.dropPrepared(slot.current)
    }
    const live = this.openBotPrepared(params, plan, portId, externalConfigChanged)
    if (slot.next && slot.next !== live) void this.host.preparedSessions.dropPrepared(slot.next)
    slot.next = live
    try {
      await live.prepared!.opening
    } catch (error) {
      if (slot.next === live) slot.next = null
      throw error
    }
    if (live.prepared?.adopting) {
      await live.prepared.adopting
    }
    if (slot.next === live && live.prepared) {
      const previous = slot.current
      slot.current = live
      slot.next = null
      slot.stale = false
      this.armBotPreparedIdle(live, live.prepared)
      if (previous && previous !== live) void this.host.preparedSessions.dropPrepared(previous)
    }
    return this.host.summary(live.id)
  }

  private openBotPrepared(
    params: BotMainSessionPrepareParams,
    plan: BotMainLaunchPlan,
    portId: string,
    externalConfigChanged = false,
  ): Live {
    const now = this.host.now()
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.bot.agentId,
      acpSessionId: '',
      projectPath: params.workspaceDir,
      title: null,
      ...(plan.autoTitle ? {} : { titleSource: 'written' as const }),
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'bot_main',
      ...(plan.initialNativeMode ? { botModeChosen: true as const } : {}),
      bot: {
        botId: params.bot.id,
        role: 'main',
        homeHostId: null,
        botName: params.bot.name,
        botHandle: params.bot.handle,
        ...(params.outside ? { sourceKind: 'channel' as const } : {}),
      },
      description: null,
      branch: null,
      ...(plan.resolvedProvider.provider ? { provider: plan.resolvedProvider.provider } : {}),
      ...(plan.resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const live = this.host.makeLive(record, false, 'starting')
    if (params.chatId) live.botChatId = params.chatId
    live.unread = false
    if (plan.initialNativeMode) {
      live.routineScope = null
      live.routineMode = null
    } else {
      this.host.startOptions.configureBotLevel(live, params.bot.agentId, plan.effectiveLevel, null)
    }
    if (plan.explicitStartCategories.size > 0) {
      live.explicitStartCategories = new Set(plan.explicitStartCategories)
    }
    if (plan.skipRememberKeys.size > 0) {
      live.skipRememberKeys = new Set(plan.skipRememberKeys)
    }
    live.startValues = { ...plan.startValues }
    const prepared: Prepared = {
      portId,
      key: plan.key,
      params: {
        agentId: params.bot.agentId,
        projectPath: params.workspaceDir,
        provider: plan.resolvedProvider.provider,
        explicitOfficial: plan.resolvedProvider.explicitOfficial,
      },
      bot: {
        botId: params.bot.id,
        chatId: params.chatId ?? null,
        workspaceDir: params.workspaceDir,
        workspaceScoped: params.workspaceScoped,
        level: plan.effectiveLevel,
        inheritAgentMode: params.inheritAgentMode ?? params.level === undefined,
        mode: params.mode ?? null,
        outside: Boolean(params.outside),
        autoTitle: plan.autoTitle,
        botModeChosen: Boolean(plan.initialNativeMode),
        model: params.bot.model,
        effort: params.bot.effort,
      },
      openedAt: now,
      notices: [],
      opening: Promise.resolve(),
      scratch: false,
      fullAccess: plan.startsFullAccess,
      ...(externalConfigChanged ? { externalConfigChanged: true } : {}),
      adopting: null,
      unwatch: null,
      idleTimer: null,
    }
    live.prepared = prepared
    this.armBotPreparedIdle(live, prepared)
    prepared.opening = this.host.deps.agents
      .whileOpening(record.agentId, this.runBotPrepare(live))
      .catch(async (error: unknown) => {
        if (live.prepared === prepared) await this.host.preparedSessions.dropPrepared(live)
        throw error
      })
    prepared.opening.catch((error: unknown) => {
      if (error instanceof HostError && error.code === 'not_found') return
      this.host.deps.diagnostics.log(
        'warn',
        `Could not prepare a Bot ${record.agentId} session: ${agentError(error).message}`,
      )
    })
    return live
  }

  /** Runs `session/new` and Bot start option setup for a prepared `bot_main` session. */
  private async runBotPrepare(live: Live): Promise<void> {
    const { agentId } = live.record
    const gone = (): boolean => live.closing || this.host.live.get(live.id) !== live
    await this.host.deps.agentProviders?.ensureAddedAgentConfig?.(agentId)
    await this.host.deps.agentProviders?.ensureOpenCodeProviderCached?.(
      agentId,
      live.record.provider,
    )
    if (gone()) throw removedWhileStarting()
    let runtime = await this.host.deps.agents.ensureReady(agentId)
    void this.host.preparedSessions.removeLeftovers(runtime)
    if (gone()) throw removedWhileStarting()
    const mapPrepareError = (error: unknown): HostError => {
      if (gone()) return removedWhileStarting()
      this.host.deps.agents.noteNetworkError?.(agentId, error)
      const mapped = normalizeTransientAuthError(
        agentId,
        error,
        agentError(error),
        this.host.deps.agents.isProxyUnreachable?.(agentId) === true,
      )
      if (mapped.code === 'auth_required' && !live.record.provider) {
        this.host.deps.agents.authRequired(
          agentId,
          isCredentialExpiredError(error, mapped) ? { credentialExpired: true } : undefined,
        )
      }
      return mapped
    }
    let cwd: string
    try {
      cwd = await this.host.cwdOf(live)
    } catch (error) {
      throw mapPrepareError(error)
    }
    if (gone()) throw removedWhileStarting()
    const openPrepareOnce = async (currentRuntime: AgentRuntime) => {
      let nextAttach = await this.host.attachOptions(live.id, live.record, currentRuntime)
      const startsFullAccess = this.host.startsInFullAccess(live, live.startValues)
      if (live.prepared) live.prepared.fullAccess = startsFullAccess
      if (startsFullAccess) {
        nextAttach = { ...nextAttach, fullAccess: true }
      }
      try {
        if (gone()) throw removedWhileStarting()
        const nextSetup = await currentRuntime.connection.newSession(cwd, nextAttach)
        return { setup: nextSetup, attach: nextAttach }
      } catch (error) {
        nextAttach.providerLaunch?.bridgeLease?.release()
        throw error
      }
    }
    let setup
    let attach: SessionOptions
    try {
      const opened = await openPrepareOnce(runtime)
      setup = opened.setup
      attach = opened.attach
    } catch (error) {
      throw mapPrepareError(error)
    }
    this.host.deps.prepared?.add({
      agentId,
      acpSessionId: setup.sessionId,
      cwd,
    })
    if (gone()) {
      attach.providerLaunch?.bridgeLease?.release()
      await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
      this.host.deps.prepared?.remove(agentId, setup.sessionId)
      throw removedWhileStarting()
    }
    const cachedBeforePrepare = this.host.deps.options?.get(agentId)?.config ?? []
    const expectsAgyModel =
      !live.record.provider &&
      harnessOf(agentId) === 'antigravity' &&
      (agyModelOptionOf(cachedBeforePrepare) !== undefined ||
        Object.keys(live.startValues).some((id) => isAgyModelOptionId(id, cachedBeforePrepare)))
    const isPoisonedAgySetup = (
      currentRuntime: AgentRuntime,
      currentSetup: { sessionId: string; config: ConfigOption[] },
    ): boolean =>
      this.host.startOptions.isDegradedAgyConfig(agentId, currentSetup.config, {
        provider: live.record.provider,
        connection: currentRuntime.connection,
        acpSessionId: currentSetup.sessionId,
        requireModelOption: expectsAgyModel,
      })
    if (expectsAgyModel && isPoisonedAgySetup(runtime, setup) && !this.host.stopped()) {
      this.host.deps.diagnostics.log(
        'warn',
        `Prepared Bot session ${live.id} (${agentId}): session/new returned an empty or missing model table; retrying once with a fresh connection`,
      )
      this.host.deps.diagnostics.event(
        agentId,
        'agy poisoned process evicted',
        `${live.id}: empty model table on bot prepare session/new`,
      )
      attach.providerLaunch?.bridgeLease?.release()
      await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
      this.host.deps.prepared?.remove(agentId, setup.sessionId)
      if (!runtime.init.capabilities.closeSession) {
        await this.host.deps.agents
          .recycleUnhealthy?.(agentId, 'empty model table on session/new')
          .catch(() => {})
      }
      if (gone()) throw removedWhileStarting()
      try {
        runtime = await this.host.deps.agents.ensureReady(agentId)
        if (gone()) throw removedWhileStarting()
        const retried = await openPrepareOnce(runtime)
        setup = retried.setup
        attach = retried.attach
      } catch (error) {
        throw mapPrepareError(error)
      }
      this.host.deps.prepared?.add({
        agentId,
        acpSessionId: setup.sessionId,
        cwd,
      })
      if (gone()) {
        attach.providerLaunch?.bridgeLease?.release()
        await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
        this.host.deps.prepared?.remove(agentId, setup.sessionId)
        throw removedWhileStarting()
      }
    }
    if (expectsAgyModel && isPoisonedAgySetup(runtime, setup)) {
      this.host.deps.diagnostics.log(
        'warn',
        `Prepared Bot session ${live.id} (${agentId}): session/new still missing model table after retry; aborting prepare to preserve cached models`,
      )
      attach.providerLaunch?.bridgeLease?.release()
      await this.host.removeUnlisted(live.id, runtime, setup.sessionId)
      this.host.deps.prepared?.remove(agentId, setup.sessionId)
      if (!runtime.init.capabilities.closeSession) {
        await this.host.deps.agents
          .recycleUnhealthy?.(agentId, 'empty model table on session/new')
          .catch(() => {})
      }
      throw new HostError(
        'agent_error',
        t('antigravity.model.notSpecified', { agent: this.host.deps.agents.name(agentId) }),
      )
    }
    if (live.startedMode) this.host.startOptions.holdStartedMode(live, setup.config)
    this.host.adoptBridgeLease(live, attach.providerLaunch)
    if (
      live.prepared &&
      harnessOf(agentId) === 'antigravity' &&
      runtime.connection.offersFullAccess?.() === true
    ) {
      const openedMode = setup.config.find(
        (item) => item.category === 'mode' && item.type === 'select',
      )?.value
      live.prepared.fullAccess =
        typeof openedMode === 'string' && isFullAccessMode(openedMode, live.record.agentId)
    }
    live.record.acpSessionId = setup.sessionId
    this.host.frozenPrefixes.noteSystemPrompt(live.record, attach, setup.sessionId, runtime)
    this.host.renewal.stampConfig(live.record)
    this.host.attach(live, runtime.connection)
    this.host.attachedOn(live, setup.harnessVersion, false)
    const pinnedOnNew = await this.host.providerPins.pinCodexProviderFromSetup(live, setup)
    if (gone()) throw removedWhileStarting()
    if (pinnedOnNew && live.record.provider) {
      if (!live.explicitStartCategories?.has('model')) {
        live.startValues = this.host.providerPins.withoutRememberedModels(
          live.record.agentId,
          live.startValues,
          setup.config,
        )
      }
      const skip = new Set(live.skipRememberKeys ?? [])
      for (const modelId of this.host.providerPins.modelOptionIdsOf(
        live.record.agentId,
        setup.config,
      )) {
        skip.add(modelId)
      }
      live.skipRememberKeys = skip
    }
    const cached = this.host.deps.options?.get(agentId)?.config ?? []
    const own = setup.config
    const cacheConfig = attach.fullAccess
      ? this.host.defaultConfigForCache(agentId, own, cached)
      : own
    const poisonedAgyNew = isPoisonedAgySetup(runtime, setup)
    const replaced = poisonedAgyNew
      ? []
      : (this.host.deps.options?.started(
          agentId,
          cacheConfig,
          pathKey(live.record.projectPath, this.host.deps.platform),
          setup.modelLevels,
          setup.modelSpeeds,
          {
            externalConfigChanged: live.prepared?.externalConfigChanged === true,
            onProvider: live.record.provider !== undefined,
          },
        ) ?? [])
    if (own.length > 0 && !poisonedAgyNew && live.record.provider === undefined) {
      this.host.startOptions.noteSessionOptionsObserved(
        agentId,
        live.record.projectPath,
        cached,
        own,
      )
    }
    for (const { option, wanted, rememberedId } of replaced) {
      if (live.explicitStartCategories?.has(option.category)) continue
      if (rememberedId && rememberedId !== option.id && rememberedId in live.startValues) {
        delete live.startValues[rememberedId]
      }
      if (live.startValues[option.id] === wanted) delete live.startValues[option.id]
    }
    this.host.update(live, {
      acpSessionId: setup.sessionId,
      config: setup.config,
      provider: live.record.provider ? { ...live.record.provider } : null,
      error: null,
    })
    live.agyPoisonedProcess = poisonedAgyNew
    const mergedStart = mergeStartValues(setup.config, live.startValues)
    await this.host.startOptions.applyStartOptions(live, runtime.connection, mergedStart, {
      remember: false,
      skipRemember: live.skipRememberKeys ?? undefined,
      stop: () => gone() || runtime.connection.isClosed,
    })
    if (gone()) throw removedWhileStarting()
    if (live.routineMode !== null)
      await this.host.startOptions.applyRoutineMode(live, runtime.connection)
    if (live.startedMode) await this.host.startOptions.applyStartedMode(live, runtime.connection)
    if (gone()) throw removedWhileStarting()
    if (live.prepared) {
      this.host.preparedSessions.watchPrepared(live)
    }
    this.host.update(live, { status: 'ready' })
    if (!live.record.provider) this.host.deps.agents.signedIn(agentId)
  }

  /** Discards an un-adopted Bot prepared session on `portId` (specific id or any slot entry for `botId`). */
  async discardPreparedBotSession(
    botId: string,
    portId: string,
    preparedId?: string,
  ): Promise<void> {
    if (preparedId !== undefined) {
      const live = this.host.live.get(preparedId)
      if (
        live?.prepared?.bot?.botId === botId &&
        live.prepared.portId === portId &&
        !live.prepared.adopting
      ) {
        await this.host.preparedSessions.dropPrepared(live)
      }
      return
    }
    const slot = this.host.botPreparedSlots.get(portId)
    if (!slot) return
    const waits: Promise<void>[] = []
    for (const live of [slot.current, slot.next]) {
      if (live?.prepared?.bot?.botId === botId && !live.prepared.adopting) {
        waits.push(this.host.preparedSessions.dropPrepared(live).catch(() => {}))
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Drops every un-adopted Bot prepared session owned by `botId` across all ports. */
  async dropPreparedForBot(botId: string): Promise<void> {
    const waits: Promise<void>[] = []
    for (const live of [...this.host.live.values()]) {
      if (live.prepared?.bot?.botId === botId && !live.prepared.adopting) {
        waits.push(this.host.preparedSessions.dropPrepared(live).catch(() => {}))
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }
}
