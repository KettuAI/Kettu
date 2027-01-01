// The options that carry over to another agent or a reopened session.

import type { SessionProviderSwitchResult } from '@shared/agent-providers'
import { type ProviderSwitchEffort, buildMergedTakeoverValues } from './remembered-efforts'
import type { HarnessId } from '@shared/agents'
import { resolveWorkflowStepPermission } from '@shared/permission-modes'
import {
  type AgentId,
  type ConfigOption,
  type Patch,
  type ThreadEntry,
  type SessionView,
  type SessionProviderView,
  harnessOf,
} from '@shared/thread'
import { isValueOf, resolveStartOption } from '../agent-options'
import { agentError } from '../agent-manager/errors'
import { restoreOrder, mergePreservedConfig } from '../acp/agy-access'
import {
  isValidAgyModelId,
  isAgyPoisonedModelError,
  agyModelOptionOf,
  pickFallbackAgyModel,
} from '../acp/agy-model'
import { carryMode } from '../config-notice'
import type { AgentConnection } from '../connection'
import type { RankedHarness } from '../started-mode'
import type { PendingCarry } from '../storage'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { contextAfterSwitch } from './model-window'
import {
  modeOptionId,
  isSyntheticOnlyConfig,
  agentValues,
  resolveRestoredModelValues,
} from './config-values'
import { resentOnResume } from './resume'
import type { SideSessions } from './side-sessions'
import { applyRecordConfigFallback, refusedChoices } from './kept-choices'
import {
  resolveTakeoverTargetMode,
  resolveAttachFullAccess,
  reconcileTakeoverPreviewConfig,
  type HandoffModeDeps,
  resolveTakeoverConfigValues,
  type TakeoverModeGuardState,
  prepareTakeoverModeGuard,
  enforceTakeoverModeAfterApply,
} from './handoff-mode'
import type { PendingSwitchHost } from './pending-switch'
import type { ProviderPins } from './provider-pins'
import type { StartOptions } from './start-options'
import type { FrozenPrefixes } from './frozen-prefixes'

/** What it needs of the session manager. */
export interface TakeoverConfigHost {
  readonly deps: SessionManagerDeps
  readonly sides: SideSessions
  readonly live: Map<string, Live>
  readonly providerPins: ProviderPins
  readonly frozenPrefixes: FrozenPrefixes
  readonly startOptions: StartOptions
  startModeOf(agentId: AgentId): Record<string, string>
  allowsAgentFullAccess(agentId: AgentId): boolean
  isRankedTarget(harness: HarnessId): harness is RankedHarness
  modeOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string>
  knownOptionsOf(agentId: AgentId): ConfigOption[]
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  emitNotice(live: Live, notice: Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'>): void
  update(live: Live, changes: Partial<SessionView>): void
  save(live: Live): void
  persist(live: Live): void
  touch(sessionId: string): void
  pauseQueue(live: Live): void
  restartSoon(live: Live): void
  syncPendingModelView(live: Live, restoredBaseThoughtLevel?: ConfigOption | null): void
  applyProviderSwitch(
    live: Live,
    provider: SessionProviderView | null,
    sameProtocol: boolean,
  ): Promise<SessionProviderSwitchResult>
  setConfigOptionInternal(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    opts: {
      remember: boolean
      fromBotLevel?: boolean
      fromPendingSwitch?: boolean
      providerSwitchEffort?: ProviderSwitchEffort
      /** A turn is open but its prompt has not gone out, so the agent itself is idle. */
      beforePrompt?: true
      /** The owner picked it, for what they write themselves. */
      byOwner?: true
    },
  ): Promise<void>
  setOptionLocally(
    live: Live,
    option: ConfigOption,
    value: string | boolean,
    remember: boolean,
    from?: { previousConfig?: ConfigOption[]; pickedEffort?: string | null },
  ): void
  rememberOption(
    live: Live,
    option: ConfigOption,
    value: string | boolean,
    config: readonly ConfigOption[],
  ): void
}

/** Restores and carries over the options of a session. */
export class TakeoverConfig {
  constructor(private readonly host: TakeoverConfigHost) {}

  /**
   * Computes the ordered start-option map for a pending takeover: lowest-precedence fallbacks
   * (`carry.fallbackValues`), then target `rememberedOf`, then target `startModeOf`, then explicit
   * `carry.values`, and finally any explicit `targetMode` override.
   */
  private mergedTakeoverValues(
    agentId: AgentId,
    config: readonly ConfigOption[],
    carry: PendingCarry,
    targetMode?: string,
  ): Record<string, string | boolean> {
    return buildMergedTakeoverValues({
      optionsStore: this.host.deps.options,
      agentId,
      config,
      carry,
      startMode: this.host.startModeOf(agentId),
      targetOverride:
        targetMode !== undefined ? { [modeOptionId(agentId) ?? 'mode']: targetMode } : undefined,
    })
  }

  /**
   * Resolves the effective permission mode a takeover requests on attach, clamped fail-closed to
   * `carry.maxRank` when present.
   */
  takeoverTargetMode(
    agentId: AgentId,
    carry: PendingCarry,
    targetMode?: string,
  ): string | undefined {
    const knownConfig = this.host.deps.options?.get(agentId)?.config ?? []
    return resolveTakeoverTargetMode({
      deps: this.handoffModeDeps(),
      agentId,
      knownConfig,
      merged: this.mergedTakeoverValues(agentId, knownConfig, carry, targetMode),
      maxRank: carry.maxRank,
    })
  }

  /**
   * Computes the permission mode and `fullAccess` launch flag for `attachStored` / `reconnect`,
   * supporting both regular resumes and takeovers while honoring scope and ceiling restrictions.
   */
  attachResumeModeAndFullAccess(
    live: Live,
    own: readonly ConfigOption[],
    takeover: boolean,
    carry: PendingCarry | undefined,
    targetMode: string | undefined,
    hasOutside: boolean,
  ): { resumeMode: string | undefined; resumeFullAccess: boolean } {
    const resumeMode = hasOutside
      ? undefined
      : takeover
        ? this.takeoverTargetMode(live.record.agentId, carry!, targetMode)
        : (targetMode ?? this.savedModeOf(live, own))
    const resumeFullAccess = resolveAttachFullAccess({
      live,
      resumeMode,
      takeover,
      maxRank: carry?.maxRank,
      hasOutside,
      settings: this.host.deps.settings(),
      allowsAgentFullAccess: (agentId) => this.host.allowsAgentFullAccess(agentId),
      sideAllowsFullAccess: this.host.sides.allowsFullAccess(live.record),
    })
    return { resumeMode, resumeFullAccess }
  }

  /**
   * Builds the preview config emitted immediately on `handOver` before the incoming agent
   * attaches: reconciles per-model cached `levels`/`speeds` for the resolved target model, then
   * applies `takeoverValues` (merging fallback, remembered, startMode, explicit values, and cap).
   */
  previewTakeoverConfig(
    agentId: AgentId,
    baseConfig: readonly ConfigOption[],
    carry: PendingCarry,
  ): ConfigOption[] {
    if (baseConfig.length === 0) return []
    const merged = this.mergedTakeoverValues(agentId, baseConfig, carry)
    const reconciled = reconcileTakeoverPreviewConfig(
      this.host.deps.options,
      agentId,
      baseConfig,
      merged,
    )
    return this.takeoverValues(agentId, reconciled, carry)
  }

  handoffModeDeps(): HandoffModeDeps {
    return {
      options: this.host.deps.options,
      settings: () => this.host.deps.settings(),
      botChatCeiling: this.host.deps.botChatCeiling,
      isRankedTarget: (harness) => this.host.isRankedTarget(harness),
      allowsAgentFullAccess: (agentId) => this.host.allowsAgentFullAccess(agentId),
      modeOptionIdsOf: (agentId, config) => this.host.modeOptionIdsOf(agentId, config),
      knownOptionsOf: (agentId) => this.host.knownOptionsOf(agentId),
      onWarn: (msg) => this.host.deps.diagnostics.log('warn', msg),
    }
  }

  pendingSwitchHost(): PendingSwitchHost {
    return {
      options: this.host.deps.options,
      agentProviders: this.host.deps.agentProviders,
      agents: this.host.deps.agents,
      isCurrent: (live) => this.host.live.get(live.id) === live,
      isCodexExplicitOfficialAllowed: (agentId) =>
        this.host.providerPins.isCodexExplicitOfficialAllowed(agentId),
      shouldIsolateOfficial: (agentId) => this.host.providerPins.shouldIsolateOfficial(agentId),
      clearPromptPrefix: (record) => this.host.frozenPrefixes.clearPromptPrefix(record),
      contextAfterSwitch: (live) => contextAfterSwitch(this.host.deps, live),
      nextId: (live) => this.host.nextId(live),
      emit: (live, patches) => this.host.emit(live, patches),
      emitNotice: (live, notice) => this.host.emitNotice(live, notice),
      update: (live, changes) => this.host.update(live, changes),
      save: (live) => this.host.save(live),
      persist: (live) => this.host.persist(live),
      touch: (sessionId) => this.host.touch(sessionId),
      pauseQueue: (live) => this.host.pauseQueue(live),
      restartSoon: (live) => this.host.restartSoon(live),
      syncPendingModelView: (live, base) => this.host.syncPendingModelView(live, base),
      applyProviderSwitch: (live, provider, sameProtocol) =>
        this.host.applyProviderSwitch(live, provider, sameProtocol),
      setConfigOptionFromPending: (sessionId, optionId, value, remember) =>
        this.host.setConfigOptionInternal(sessionId, optionId, value, {
          remember,
          fromPendingSwitch: true,
        }),
      setOptionLocally: (live, option, value, remember, from) =>
        this.host.setOptionLocally(live, option, value, remember, from),
      rememberOption: (live, option, value, config) =>
        this.host.rememberOption(live, option, value, config),
    }
  }

  /**
   * The options a takeover's agent starts with, as a new session's would: its fallback values,
   * remembered values, start mode, then what was chosen with the switch. When `carry.maxRank` is
   * set (from `switch_session_agent`), every mode value is clamped fail-closed to that ceiling.
   */
  private takeoverValues(
    agentId: AgentId,
    config: readonly ConfigOption[],
    carry: PendingCarry,
    targetMode?: string,
  ): ConfigOption[] {
    return resolveTakeoverConfigValues({
      deps: this.handoffModeDeps(),
      agentId,
      config,
      merged: this.mergedTakeoverValues(agentId, config, carry, targetMode),
      maxRank: carry.maxRank,
    })
  }

  /** Returns the session's saved permission mode from `own` config, `record.config`, or task policy. */
  savedModeOf(live: Live, own: readonly ConfigOption[]): string | undefined {
    const mode = own.find((option) => option.category === 'mode')?.value
    if (typeof mode === 'string') return mode
    const saved = live.record.config
    if (saved) {
      const knownId = modeOptionId(live.record.agentId)
      if (knownId !== null && typeof saved[knownId] === 'string') return saved[knownId]
      if (typeof saved[SYNTHETIC_MODE_ID] === 'string') return saved[SYNTHETIC_MODE_ID]
      const cached = this.host.deps.options?.get(live.record.agentId)?.config ?? []
      const cachedMode = cached.find((option) => option.category === 'mode')
      const cachedValue = cachedMode ? saved[cachedMode.id] : undefined
      if (typeof cachedValue === 'string') return cachedValue
    }
    const policy = live.taskPermission ?? live.record.permissionPolicy ?? null
    if (policy && live.record.origin === 'task') {
      return resolveWorkflowStepPermission({
        policy,
        targetAgentId: live.record.agentId,
        allowFullAccess: this.host.allowsAgentFullAccess(live.record.agentId),
      }).mode?.value
    }
    return undefined
  }

  /**
   * Restores saved (or takeover) config values onto a freshly resumed, loaded, or renewed agent
   * session, falling back to `record.config` when the stored thread had no real config options.
   */
  async restoreAttachedConfig(
    live: Live,
    connection: AgentConnection,
    own: ConfigOption[],
    initialConfig: ConfigOption[],
    options: {
      takeover: boolean
      carry: PendingCarry | undefined
      resumed: boolean
      targetMode?: string
      gone: () => boolean
    },
  ): Promise<{ config: ConfigOption[]; wanted: ConfigOption[] }> {
    const { record } = live
    const { takeover, carry, resumed, targetMode, gone } = options
    let config = initialConfig
    const effectiveOwn =
      isSyntheticOnlyConfig(own) && record.config && Object.keys(record.config).length > 0
        ? []
        : own
    const desiredOwn =
      !takeover && targetMode !== undefined
        ? effectiveOwn.map((option) =>
            option.category === 'mode' && option.type === 'select' && isValueOf(option, targetMode)
              ? { ...option, value: targetMode }
              : option,
          )
        : effectiveOwn
    const baseWanted = takeover ? [] : carryMode(desiredOwn, config)
    const isAgyResumed = resumed && !takeover && harnessOf(record.agentId) === 'antigravity'
    const attemptedOmitted = new Set<string>()
    let agyOmittedModelFailed = false
    if (isAgyResumed) {
      const missingNonMode = restoreOrder(
        desiredOwn.filter(
          (option) =>
            option.category !== 'mode' && !config.some((candidate) => candidate.id === option.id),
        ),
      )
      if (missingNonMode.length > 0) {
        this.host.deps.diagnostics.log(
          'warn',
          `Session ${live.id} (${record.agentId}): session/resume omitted config options (${missingNonMode.map((o) => o.id).join(', ')}); attempting restore`,
        )
        if (typeof connection.setConfigOption === 'function') {
          for (const option of missingNonMode) {
            if (gone() || connection.isClosed) break
            if (config.some((candidate) => candidate.id === option.id)) continue
            if (option.category === 'model' && !isValidAgyModelId(option.value)) continue
            attemptedOmitted.add(option.id)
            try {
              const updated = await connection.setConfigOption(
                record.acpSessionId,
                option.id,
                option.value,
              )
              config = mergePreservedConfig(config, updated)
            } catch (error) {
              const mappedRestoreError = agentError(error)
              if (
                option.category === 'model' &&
                isAgyPoisonedModelError(mappedRestoreError.message)
              ) {
                agyOmittedModelFailed = true
              }
              this.host.deps.diagnostics.log(
                'warn',
                `Session ${live.id} (${record.agentId}): could not restore omitted ${option.id}: ${mappedRestoreError.message}`,
              )
            }
          }
        }
      }
    }
    const useRecordFallback = !takeover && effectiveOwn.length === 0 && record.config !== undefined
    let values: Record<string, string | boolean>
    let skipRemember: Set<string> | undefined
    let modeGuard: TakeoverModeGuardState | undefined
    if (takeover) {
      // Pass raw merged takeover values so applyStartOptions switches `model` before resolving
      // per-model `thought_level` / speed choices against the updated config.
      const effectiveCarry = carry!
      values = this.mergedTakeoverValues(record.agentId, config, effectiveCarry, targetMode)
      const modeIds = this.host.modeOptionIdsOf(record.agentId, config)
      skipRemember = new Set<string>()
      const explicitCarryValues = effectiveCarry.values ?? {}
      const carrySkipRemember = new Set(effectiveCarry.skipRemember ?? [])
      const hasExplicitCarryMode = Object.keys(explicitCarryValues).some(
        (key) => key === 'mode' || key === SYNTHETIC_MODE_ID || modeIds.has(key),
      )
      const skipCarryMode =
        carrySkipRemember.has('mode') ||
        carrySkipRemember.has(SYNTHETIC_MODE_ID) ||
        [...modeIds].some((id) => carrySkipRemember.has(id))
      const blockModeRemember =
        effectiveCarry.maxRank !== undefined ||
        targetMode !== undefined ||
        live.routineScope !== null ||
        live.routineMode !== null ||
        record.origin === 'task' ||
        record.origin === 'bot_work' ||
        (record.origin === 'bot_main' && !record.botModeChosen)
      for (const key of Object.keys(values)) {
        const isModeKey = key === 'mode' || key === SYNTHETIC_MODE_ID || modeIds.has(key)
        const explicitlyChosen = isModeKey
          ? hasExplicitCarryMode && !skipCarryMode
          : key in explicitCarryValues && !carrySkipRemember.has(key)
        if ((isModeKey && blockModeRemember) || !explicitlyChosen) {
          skipRemember.add(key)
        }
      }
      modeGuard = prepareTakeoverModeGuard({
        deps: this.handoffModeDeps(),
        agentId: record.agentId,
        config,
        own,
        values,
        skipRemember,
        maxRank: effectiveCarry.maxRank,
      })
    } else {
      values = useRecordFallback ? {} : agentValues(baseWanted)
    }
    if (!takeover && record.config) {
      applyRecordConfigFallback({
        record,
        offeredConfig: config,
        effectiveOwn,
        values,
        useRecordFallback,
        knownModeId: modeOptionId(record.agentId),
        syntheticModeId: SYNTHETIC_MODE_ID,
        targetMode,
      })
    }
    for (const id of attemptedOmitted) {
      if (!config.some((candidate) => candidate.id === id)) delete values[id]
    }
    if (record.provider) {
      // Custom provider launches own the session model on attach/resume; never let a stale saved
      // model option revert a switched provider model.
      for (const modelId of this.host.providerPins.modelOptionIdsOf(record.agentId, [
        ...config,
        ...own,
      ])) {
        delete values[modelId]
      }
    }
    if (!takeover && !useRecordFallback) {
      resolveRestoredModelValues(baseWanted, config, values)
    }
    const refused = new Map<string, string>()
    if (Object.keys(values).length > 0) {
      config = await this.host.startOptions.applyStartOptions(live, connection, values, {
        refused,
        restore: !takeover,
        ...(skipRemember && skipRemember.size > 0 ? { skipRemember } : {}),
        from: config,
        stop: () => gone() || connection.isClosed,
        resend: resumed || !takeover ? resentOnResume(record.agentId, values) : undefined,
      })
    }
    if (modeGuard) {
      config = await enforceTakeoverModeAfterApply({
        deps: this.handoffModeDeps(),
        live,
        connection,
        config,
        own,
        guard: modeGuard,
        maxRank: carry?.maxRank,
        gone,
      })
    }
    if (record.keptChoices && !gone() && !connection.isClosed) {
      for (const notice of refusedChoices(record, values, config, refused)) {
        this.host.emitNotice(live, notice)
      }
    }
    if (!record.provider && harnessOf(record.agentId) === 'antigravity') {
      const modelOption = agyModelOptionOf(config)
      const brokenModelOption =
        modelOption !== undefined &&
        !isValidAgyModelId(modelOption.value) &&
        pickFallbackAgyModel(modelOption) === null
      live.agyPoisonedProcess =
        agyOmittedModelFailed ||
        connection.isAgySessionPoisoned?.(record.acpSessionId) === true ||
        brokenModelOption
    }
    if (isAgyResumed) {
      // Preserve previously known non-mode options (such as model and thought_level) if upstream
      // still omits them, while keeping mode loss detection intact.
      const preservedBase = desiredOwn.filter(
        (option) =>
          option.category !== 'mode' || config.some((candidate) => candidate.id === option.id),
      )
      if (preservedBase.some((option) => !config.some((candidate) => candidate.id === option.id))) {
        config = mergePreservedConfig(preservedBase, config)
      }
    }
    let wanted = takeover
      ? this.takeoverValues(record.agentId, config, carry!, targetMode).filter(
          (option) => !record.provider || option.category !== 'model',
        )
      : baseWanted
    if (modeGuard && modeGuard.unsatisfied.length > 0) {
      wanted = [...wanted]
      for (const unsat of modeGuard.unsatisfied) {
        const idx = wanted.findIndex((o) => o.id === unsat.id)
        if (idx >= 0) wanted[idx] = unsat
        else wanted.push(unsat)
      }
    }
    if (useRecordFallback) {
      const cached = this.host.deps.options?.get(record.agentId)?.config ?? []
      const extra: ConfigOption[] = []
      for (const [id, value] of Object.entries(values)) {
        const resolved =
          resolveStartOption(config, id, value, { carryThoughtLevel: false }) ??
          resolveStartOption(initialConfig, id, value, { carryThoughtLevel: false }) ??
          resolveStartOption(cached, id, value, { carryThoughtLevel: false })
        if (resolved && !extra.some((option) => option.id === resolved.option.id)) {
          extra.push({ ...resolved.option, value: resolved.value })
        }
      }
      wanted = extra
    }
    return { config, wanted }
  }
}
