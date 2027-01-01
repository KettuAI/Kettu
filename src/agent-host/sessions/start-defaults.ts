// What a new session starts with when nothing was chosen.

import type { SessionManager } from '../sessions'
import {
  type SessionProviderSwitchResult,
  decodeProviderModelChoice,
} from '@shared/agent-providers'
import { type ProviderSwitchEffort, rememberMetaFor } from './remembered-efforts'
import { isFullAccessMode, isUnrestrictedSandboxMode } from '@shared/agents'
import {
  modeOptionIdFor,
  resolveInheritedParentMode,
  workflowPermissionRank,
} from '@shared/permission-modes'
import { piPermissionModesEnabled } from '@shared/settings'
import { type ConfigOption, type AgentId, harnessOf } from '@shared/thread'
import {
  isValueOf,
  startModeIn,
  startOrder,
  resolveStartOption,
  mergeStartValues,
} from '../agent-options'
import { allowsBypassPermissions as allowsClaudeBypass } from '../claude/config'
import {
  isRanked,
  defaultMode,
  FULL_ACCESS_RANK,
  inheritedMode,
  startedMode,
  heldCeiling,
  STARTED_MAX,
  type ModeRank,
  startedCeiling,
  isUnrankedWidestMode,
  matchUnrankedMode,
} from '../started-mode'
import { unrankedModesOf } from '../started-options'
import { askingModeForScope } from '../routines/scope'
import type { SessionRecord, PendingCarry } from '../storage'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { modeOptionId } from './config-values'

/** What it needs of the session manager. */
export interface StartDefaultsHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  toolConfig(record: SessionRecord): Promise<ConfigOption[]>
  isOwnRecord(record: SessionRecord): boolean
  has(sessionId: string): boolean
  setProvider(
    ...args: Parameters<SessionManager['setProviderNow']>
  ): Promise<SessionProviderSwitchResult>
  save(live: Live): void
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
}

/** Works out the starting options and remembers the chosen ones. */
export class StartDefaults {
  constructor(private readonly host: StartDefaultsHost) {}

  /**
   * Preserves the agent's native default mode value when caching options observed from a session
   * launched directly with `fullAccess: true` or an explicit `initialMode` override, so Kettu-side
   * overrides never overwrite the agent's cached native default for later sessions.
   */
  defaultConfigForCache(
    agentId: AgentId,
    own: readonly ConfigOption[],
    cached: readonly ConfigOption[],
    options?: { explicitMode?: boolean; explicitModel?: boolean },
  ): ConfigOption[] {
    const explicitMode = options?.explicitMode === true
    const explicitModel = options?.explicitModel === true
    const harness = harnessOf(agentId)
    const fallback = isRanked(harness) ? defaultMode(harness) : null
    return own.map((option) => {
      if (explicitModel && option.category === 'model' && typeof option.value === 'string') {
        const prev = cached.find((c) => c.id === option.id)?.value
        if (typeof prev === 'string' && isValueOf(option, prev)) {
          return { ...option, value: prev }
        }
        return option
      }
      if (option.category !== 'mode' || typeof option.value !== 'string') return option
      if (!explicitMode && !isFullAccessMode(option.value, agentId)) return option
      const prevOption = cached.find((c) => c.id === option.id)
      const prev = prevOption?.value
      if (typeof prev === 'string' && (explicitMode || !isFullAccessMode(prev, agentId))) {
        if (isValueOf(option, prev)) {
          return { ...option, value: prev }
        }
        if (
          explicitMode &&
          option.type === 'select' &&
          option.choices &&
          prevOption?.type === 'select' &&
          prevOption.choices
        ) {
          const prevChoice = prevOption.choices.find((c) => c.value === prev)
          if (prevChoice) {
            const insertAt = option.choices.findIndex((c) => isFullAccessMode(c.value, agentId))
            const choices = [...option.choices]
            if (insertAt >= 0) choices.splice(insertAt, 0, prevChoice)
            else choices.push(prevChoice)
            return { ...option, value: prev, choices }
          }
        }
      }
      if (fallback !== null && isValueOf(option, fallback)) {
        return { ...option, value: fallback }
      }
      return option
    })
  }

  /**
   * The mode option set to the start mode the settings name for the agent, for a session the
   * agent starts or the window prepares; nothing when there is none, so the agent's own stays.
   */
  startModeOf(agentId: AgentId): Record<string, string> {
    const mode = startModeIn(this.host.deps.settings(), agentId)
    const optionId = modeOptionId(agentId)
    return mode === undefined || optionId === null ? {} : { [optionId]: mode }
  }

  /** Cached config and per-model level options known for `agentId`. */
  knownOptionsOf(agentId: AgentId): ConfigOption[] {
    const cached = this.host.deps.options?.get(agentId)
    if (!cached) return []
    return [...cached.config, ...Object.values(cached.levels)]
  }

  /** Known permission mode option ids for `agentId`, including cached and synthetic mode ids. */
  modeOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string> {
    const ids = new Set<string>([SYNTHETIC_MODE_ID])
    const canonical = modeOptionIdFor(agentId)
    if (canonical !== null) ids.add(canonical)
    for (const option of config ?? this.host.deps.options?.get(agentId)?.config ?? []) {
      if (option.category === 'mode') ids.add(option.id)
    }
    return ids
  }

  /**
   * Resolves the permission mode a child sub-session inherits from `parentId`, reading live memory
   * or falling back to the persisted thread store when the parent is closed.
   */
  async inheritedParentModeOf(
    parentId: string,
    targetAgentId: AgentId,
    targetConfig?: readonly ConfigOption[],
  ): Promise<Record<string, string>> {
    if (harnessOf(targetAgentId) === 'pi' && !piPermissionModesEnabled(this.host.deps.settings())) {
      return {}
    }
    const parent = this.host.live.get(parentId)?.record ?? this.host.records.get(parentId)
    if (!parent) return {}
    const parentConfig = await this.host.toolConfig(parent)
    const resolved = resolveInheritedParentMode({
      parentAgentId: parent.agentId,
      parentConfig,
      targetAgentId,
      targetConfig,
      allowFullAccess: this.allowsAgentFullAccess(targetAgentId),
    })
    return resolved ? { [resolved.optionId]: resolved.value } : {}
  }

  /** Whether a manual `setConfigOption` on `live` should persist to `AgentOptionsStore.remembered`. */
  shouldRememberOption(live: Live, option: ConfigOption): boolean {
    if (live.record.side) return false
    if (live.record.provider !== undefined && option.category === 'model') return false
    if (option.category !== 'mode') return this.host.isOwnRecord(live.record)
    return (
      live.routineScope === null &&
      live.routineMode === null &&
      live.record.origin !== 'task' &&
      live.record.origin !== 'bot_work'
    )
  }

  /** Records a value the user set, which the next session starts with when this one is their own. */
  rememberOption(
    live: Live,
    option: ConfigOption,
    value: string | boolean,
    config: readonly ConfigOption[],
  ): void {
    const { agentId } = live.record
    if (this.shouldRememberOption(live, option)) {
      this.host.deps.options?.chose(
        agentId,
        option,
        value,
        this.configForOptionRemember(live, config),
        rememberMetaFor(live.record),
      )
    } else if (live.record.provider === undefined) {
      this.host.deps.options?.seen(agentId, config)
    }
  }

  /**
   * Remembers the model and level a takeover the user asked for started with, as a new session's
   * are, so the next one goes on with them too.
   */
  rememberTakeover(live: Live, carry: PendingCarry): void {
    const { record } = live
    if (
      !live.userTurn ||
      record.side ||
      record.provider !== undefined ||
      carry.maxRank !== undefined
    )
      return
    if (!this.host.isOwnRecord(record) || record.role !== undefined) return
    const { config } = live.thread.session
    const asked = { ...carry.fallbackValues, ...carry.values }
    for (const id of startOrder(config, Object.keys(asked))) {
      const option = resolveStartOption(config, id, asked[id]!)?.option
      if (!option || option.category === 'mode' || option.category === 'other') continue
      if (this.host.deps.options?.rememberedOf(record.agentId)[option.id] === option.value) continue
      this.host.deps.options?.chose(record.agentId, option, option.value, config)
    }
  }

  /** Strips provider-session model entries when recording non-model remembered choices. */
  configForOptionRemember(live: Live, config: readonly ConfigOption[]): ConfigOption[] {
    if (live.record.provider === undefined) return [...config]
    return config.filter((option) => option.category !== 'model')
  }

  allowsAgentFullAccess(agentId: AgentId): boolean {
    if (typeof this.host.deps.agents.offersFullAccess === 'function') {
      return this.host.deps.agents.offersFullAccess(agentId)
    }
    return harnessOf(agentId) === 'claude-code' ? allowsClaudeBypass() : true
  }

  /** Has a session on an unranked agent open in its widest mode when `mode` names that. */
  startInWidestMode(live: Live, agentId: AgentId, mode: string): void {
    const offer = unrankedModesOf(this.host.deps.options?.get(agentId) ?? null)
    const named = offer && matchUnrankedMode(agentId, offer.modes, mode)
    if (named && isUnrankedWidestMode(named.id, agentId))
      live.startValues[offer.optionId] = named.id
  }

  /** Strips any permission mode option so scoped sessions never start in a broader mode. */
  scopedStartValues(
    agentId: AgentId,
    values: Record<string, string | boolean>,
  ): Record<string, string | boolean> {
    const modeIds = this.modeOptionIdsOf(agentId)
    let filtered: Record<string, string | boolean> | null = null
    for (const optionId of modeIds) {
      if (!(optionId in values)) continue
      filtered ??= { ...values }
      delete filtered[optionId]
    }
    return filtered ?? values
  }

  /**
   * Synchronizes updated Bot `model` / `effort` settings onto an already-live idle Bot main
   * session without cold-starting closed agents, interrupting active turns, or overwriting the
   * user's global remembered options.
   */
  async syncBotModelOptions(
    sessionId: string,
    changes: { model?: string | null; effort?: string | null },
  ): Promise<void> {
    if (!changes.model && !changes.effort) return
    if (!this.host.has(sessionId)) return
    const live = this.host.live.get(sessionId)
    if (!live || !live.connection || live.thread.session.status !== 'ready' || live.turn !== null) {
      return
    }
    if (changes.model) {
      const decoded = decodeProviderModelChoice(changes.model)
      if (decoded) {
        const current = live.record.provider
        if (current?.providerId !== decoded.providerId || current?.model !== decoded.modelId) {
          await this.host.setProvider(
            sessionId,
            { providerId: decoded.providerId, model: decoded.modelId },
            true,
          )
        }
      } else {
        if (live.record.provider) {
          await this.host.setProvider(sessionId, null, true)
          const updated = this.host.live.get(sessionId)
          if (updated) {
            updated.record.model = changes.model
            this.host.save(updated)
          }
        }
        const latest = this.host.live.get(sessionId)
        if (!latest || !latest.connection || latest.thread.session.status !== 'ready') {
          return
        }
        const resolved = resolveStartOption(latest.thread.session.config, 'model', changes.model)
        if (
          resolved &&
          isValueOf(resolved.option, resolved.value) &&
          resolved.option.value !== resolved.value
        ) {
          await this.host.setConfigOptionInternal(sessionId, resolved.option.id, resolved.value, {
            remember: false,
          })
        }
      }
    }
    if (changes.effort) {
      const latest = this.host.live.get(sessionId)
      if (
        !latest ||
        !latest.connection ||
        latest.thread.session.status !== 'ready' ||
        latest.turn !== null
      ) {
        return
      }
      const resolved = resolveStartOption(
        latest.thread.session.config,
        'thought_level',
        changes.effort,
      )
      if (
        resolved &&
        isValueOf(resolved.option, resolved.value) &&
        resolved.option.value !== resolved.value
      ) {
        await this.host.setConfigOptionInternal(sessionId, resolved.option.id, resolved.value, {
          remember: false,
        })
      }
    }
  }

  /**
   * Effective option values used to decide whether a prepared session opens or can be adopted
   * in full access: remembered options, configured start mode, inherited parent mode, then picks.
   */
  async effectivePrepareOptions(
    live: Live,
    picks: Readonly<Record<string, string | boolean>>,
    targetConfig?: readonly ConfigOption[],
    options?: { ignoreRememberedMode?: boolean },
  ): Promise<Record<string, string | boolean>> {
    const { agentId, parentId } = live.record
    const inherited =
      parentId !== null ? await this.inheritedParentModeOf(parentId, agentId, targetConfig) : {}
    const knownOptions = targetConfig ?? this.knownOptionsOf(agentId)
    const rawRemembered = this.host.deps.options?.rememberedForStart(agentId)
    let remembered = rawRemembered
    if (options?.ignoreRememberedMode && rawRemembered) {
      const modeIds = this.modeOptionIdsOf(agentId, targetConfig)
      const filtered: Record<string, string | boolean> = {}
      for (const [key, value] of Object.entries(rawRemembered)) {
        if (!modeIds.has(key)) filtered[key] = value
      }
      remembered = filtered
    }
    return mergeStartValues(knownOptions, remembered, this.startModeOf(agentId), inherited, picks)
  }

  /**
   * Whether a session takes full access from `values` (or inherits/resolves Full access from a
   * same-scope parent session or task permission policy), so its agent can open it in full access
   * at once without an extra restart; routines, scoped Bot sessions, plugins, and cross-scope
   * starts never do.
   */
  startsInFullAccess(
    live: Pick<Live, 'record' | 'routineScope' | 'routineMode' | 'startedMode' | 'createMaxRank'>,
    values: Record<string, string | boolean>,
  ): boolean {
    if (live.routineMode !== null || live.routineScope !== null) return false
    if (live.createMaxRank != null && live.createMaxRank < FULL_ACCESS_RANK) return false
    const { agentId } = live.record
    if (
      harnessOf(agentId) === 'pi' &&
      live.record.origin !== 'routine' &&
      live.record.origin !== 'task' &&
      live.record.origin !== 'bot_work' &&
      !piPermissionModesEnabled(this.host.deps.settings())
    ) {
      return false
    }
    const optionId = modeOptionId(agentId)
    if (optionId === null) return false
    if (live.startedMode) {
      const harness = harnessOf(agentId)
      if (!isRanked(harness)) return false
      const hold = live.startedMode
      if (hold.scope !== 'same-scope') return false
      if (!this.allowsAgentFullAccess(agentId)) return false
      if (hold.starter === FULL_ACCESS_RANK) {
        const ceiling = hold.ceiling ?? hold.starter
        const desired = hold.wanted ?? inheritedMode(harness, ceiling, { allowFullAccess: true })
        return isFullAccessMode(startedMode(harness, desired, ceiling, { allowFullAccess: true }))
      }
      if (hold.starter === null) {
        const ceiling = hold.ceiling ?? FULL_ACCESS_RANK
        const rememberedRaw = this.host.deps.options?.rememberedOf(agentId)?.[optionId]
        const fallback =
          startModeIn(this.host.deps.settings(), agentId) ??
          (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
          defaultMode(harness)
        const desired = hold.wanted ?? fallback
        return isFullAccessMode(startedMode(harness, desired, ceiling, { allowFullAccess: true }))
      }
      return false
    }
    const mode = values[optionId]
    return (
      this.allowsAgentFullAccess(agentId) &&
      typeof mode === 'string' &&
      isFullAccessMode(mode, agentId)
    )
  }

  /**
   * Resolves an explicit Codex initial permission mode when Kettu has an explicit override or
   * enforced permission ceiling. Returns `undefined` when Codex should follow its own local
   * `config.toml` defaults ("Follow Codex").
   */
  async explicitInitialMode(
    live: Live,
    values: Readonly<Record<string, string | boolean>>,
    cwd: string,
    options?: { ignoreRememberedMode?: boolean },
  ): Promise<string | undefined> {
    const { agentId } = live.record
    if (harnessOf(agentId) !== 'codex') return undefined
    if (live.routineMode !== null) return live.routineMode
    if (live.routineScope !== null) {
      return askingModeForScope(agentId, live.routineScope.level) ?? 'read-only'
    }
    const optionId = modeOptionId(agentId)
    const allowFullAccess = this.allowsAgentFullAccess(agentId)
    if (live.startedMode) {
      const hold = live.startedMode
      if (hold.byPlugin) {
        const remembered =
          optionId !== null ? this.host.deps.options?.rememberedOf(agentId)?.[optionId] : undefined
        const own =
          startModeIn(this.host.deps.settings(), agentId) ??
          (typeof remembered === 'string' ? remembered : null) ??
          (await this.host.deps.agents.defaultMode?.(agentId, cwd)) ??
          defaultMode('codex')
        const ceiling = hold.ceiling ?? heldCeiling(hold, 'codex', own)
        return startedMode('codex', hold.wanted ?? own, ceiling, { allowFullAccess })
      }
      if (hold.scope === 'same-scope' && hold.starter !== null) {
        const ceiling = hold.ceiling ?? hold.starter
        const desired = hold.wanted ?? inheritedMode('codex', ceiling, { allowFullAccess })
        return startedMode('codex', desired, ceiling, { allowFullAccess })
      }
      const configured = startModeIn(this.host.deps.settings(), agentId)
      if (hold.scope === 'same-scope') {
        const ceiling = hold.ceiling ?? FULL_ACCESS_RANK
        const rememberedRaw =
          !options?.ignoreRememberedMode && optionId !== null
            ? this.host.deps.options?.rememberedOf(agentId)?.[optionId]
            : undefined
        const explicit =
          hold.wanted ?? configured ?? (typeof rememberedRaw === 'string' ? rememberedRaw : null)
        if (explicit !== null) {
          return startedMode('codex', explicit, ceiling, { allowFullAccess })
        }
        const ownDefault =
          (await this.host.deps.agents.defaultMode?.(agentId, cwd)) ?? defaultMode('codex')
        const capped = Math.min(ceiling, STARTED_MAX) as ModeRank
        return startedMode('codex', ownDefault, capped, { allowFullAccess: false })
      }
      const ownDefault =
        configured ??
        (await this.host.deps.agents.defaultMode?.(agentId, cwd)) ??
        defaultMode('codex')
      const ceiling = hold.ceiling ?? startedCeiling(hold.starter, 'codex', ownDefault, hold.scope)
      const desired = hold.wanted ?? ownDefault
      return startedMode('codex', desired, ceiling, { allowFullAccess: false })
    }
    const policy = live.taskPermission ?? live.record.permissionPolicy ?? null
    if (policy?.level) {
      const ceiling = workflowPermissionRank(policy.level)
      const raw = optionId !== null ? values[optionId] : undefined
      const desired =
        typeof raw === 'string' ? raw : inheritedMode('codex', ceiling, { allowFullAccess })
      return startedMode('codex', desired, ceiling, { allowFullAccess })
    }
    if (optionId === null) return undefined
    const raw = values[optionId]
    if (live.createMaxRank != null) {
      const cap = live.createMaxRank
      if (typeof raw === 'string') {
        return startedMode('codex', raw, cap, {
          allowFullAccess: allowFullAccess && cap >= FULL_ACCESS_RANK,
        })
      }
      if (cap === 1) return inheritedMode('codex', 1, { allowFullAccess: false })
    }
    if (typeof raw !== 'string') return undefined
    if (options?.ignoreRememberedMode && live.rememberedModeKeys?.has(optionId)) {
      return undefined
    }
    if ((isFullAccessMode(raw, agentId) || isUnrestrictedSandboxMode(raw)) && !allowFullAccess) {
      return startedMode('codex', raw, FULL_ACCESS_RANK, { allowFullAccess: false })
    }
    return raw
  }
}
