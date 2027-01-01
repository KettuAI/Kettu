// Which provider and permission mode a session starts with and stays on.

import {
  routeUpstreamProtocol,
  resolveProviderRoute,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import {
  type WorkflowPermissionMode,
  workflowPermissionForRank,
  effectiveModeOf,
  type TaskPermissionPolicy,
} from '@shared/permission-modes'
import { isPluginStarter } from '@shared/plugins'
import { isExternalStarter } from '@shared/external-mcp'
import { piPermissionModesEnabled } from '@shared/settings'
import {
  type AgentId,
  type ConfigOption,
  type SessionView,
  harnessOf,
  type SessionProviderView,
} from '@shared/thread'
import { parseCodexResumeProviderError } from '../codex/connection'
import { managedProviderKey } from '../providers/backup'
import {
  providerModelFromConfig as normalizeProviderModelFromConfig,
  extractStartProviderModel,
} from './provider-switch'
import type { PreparedSessionProviderLaunch, AgentProvidersChangeMeta } from '../providers/manager'
import { CONFIG as PI_CONFIG, isPiMode } from '../pi/options'
import { startModeIn } from '../agent-options'
import type { SessionSetup } from '../connection'
import {
  type ModeRank,
  isRanked,
  defaultMode,
  heldCeiling,
  inheritedMode,
  startedMode,
  modeRank,
} from '../started-mode'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import type { Live, StartedModeAsk, StartedModeHold } from './live'
import type { SessionManagerDeps } from './deps'
import { modeOptionId } from './config-values'
import { modelOf } from './usage-values'
import { isDanglingProvider, type DanglingProviderHost } from './dangling-provider'

/** What it needs of the session manager. */
export interface ProviderPinsHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  allowsAgentFullAccess(agentId: AgentId): boolean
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
  ): StartedModeHold
  savedModeRankOfRecord(record: SessionRecord): {
    hasMode: boolean
    rank: ModeRank | null
  }
  toolConfig(record: SessionRecord): Promise<ConfigOption[]>
  starterRankFromConfig(agentId: AgentId, config: readonly ConfigOption[]): ModeRank | null
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  letGo(live: Live, restarting?: boolean): Promise<void>
  clearPromptPrefix(record: SessionRecord, scheduleSweep?: boolean): boolean
  update(live: Live, changes: Partial<SessionView>): void
  save(live: Live): void
  dropPreparedFor(agentId: AgentId, predicate?: (live: Live) => boolean): Promise<void>
}

/** Resolves the provider a session starts with and pins it. */
export class ProviderPins {
  constructor(private readonly host: ProviderPinsHost) {}

  /**
   * Computes the authoritative workflow permission tier from a resolved `StartedModeHold` for a
   * ranked target harness.
   */
  private enforcedModeFromStartedHold(
    record: SessionRecord,
    hold: StartedModeHold,
  ): WorkflowPermissionMode {
    const harness = harnessOf(record.agentId)
    if (!isRanked(harness)) return 'ask'
    const allowFullAccess = this.host.allowsAgentFullAccess(record.agentId)
    const configured = startModeIn(this.host.deps.settings(), record.agentId)
    const rememberedRaw = this.host.deps.options?.rememberedOf(record.agentId)?.[
      modeOptionId(record.agentId) ?? ''
    ]
    const agentMode =
      hold.byPlugin || (hold.scope === 'same-scope' && hold.starter === null)
        ? harness === 'pi' && !piPermissionModesEnabled(this.host.deps.settings())
          ? (configured ?? hold.wanted ?? 'full-access')
          : (configured ??
            (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
            defaultMode(harness))
        : (configured ?? defaultMode(harness))
    const ceiling = hold.ceiling ?? heldCeiling(hold, harness, agentMode)
    const inherits = hold.scope === 'same-scope' && hold.starter !== null && !hold.byPlugin
    const fallback = inherits ? inheritedMode(harness, ceiling, { allowFullAccess }) : agentMode
    const effective = startedMode(harness, hold.wanted ?? fallback, ceiling, { allowFullAccess })
    return workflowPermissionForRank(modeRank(harness, effective) ?? 1)
  }

  /**
   * Resolves a same-scope `StartedModeHold` for a legacy pre-v0.1.78 `startedBy` Pi user
   * sub-session that lacks a persisted `permissionPolicy`. Returns `null` (fail-closed to `'ask'`)
   * whenever the starter session is missing, non-local, mismatched, or cross-scope.
   */
  private resolveLegacyPiStartedHold(
    record: SessionRecord,
  ): { starterRecord: SessionRecord; hold: StartedModeHold } | null {
    if (
      harnessOf(record.agentId) !== 'pi' ||
      record.origin !== 'user' ||
      record.startedBy === undefined ||
      record.permissionPolicy !== undefined
    ) {
      return null
    }
    const starterId = record.startedBy
    if (isPluginStarter(starterId) || isExternalStarter(starterId)) return null
    const starterRecord = this.host.live.get(starterId)?.record ?? this.host.records.get(starterId)
    if (!starterRecord) return null
    const modeId = modeOptionId(record.agentId) ?? PI_CONFIG.mode
    const rawSavedMode = record.config?.[modeId]
    const savedMode =
      typeof rawSavedMode === 'string' && isPiMode(rawSavedMode) ? rawSavedMode : null
    const hold = this.host.resolveStartedHold(
      {
        agentId: record.agentId,
        ...(record.parentId !== null ? { parentId: record.parentId } : {}),
        startedBy: starterId,
        startedMode: { starter: null, wanted: savedMode },
      },
      record.projectPath,
    )
    if (hold.scope !== 'same-scope') return null
    return { starterRecord, hold }
  }

  /**
   * Lazily backfills `permissionPolicy` on reload for legacy pre-v0.1.78 `startedBy` Pi user
   * sub-sessions whose same-scope parent still exists locally, checking the parent's stored thread
   * config when its index record lacks a saved mode. Fails closed without widening when the parent
   * is gone or cross-scope.
   */
  async backfillLegacyPiStartedPolicy(
    live: Live | undefined,
    record: SessionRecord,
  ): Promise<void> {
    if ((live?.routineScope ?? null) !== null || live?.startedMode) return
    if ((live?.taskPermission ?? record.permissionPolicy ?? null) !== null) return
    const resolved = this.resolveLegacyPiStartedHold(record)
    if (!resolved) return
    let { hold } = resolved
    const { starterRecord } = resolved
    const starterHarness = harnessOf(starterRecord.agentId)
    const starterPiNative =
      starterHarness === 'pi' && !piPermissionModesEnabled(this.host.deps.settings())
    if (
      !this.host.live.has(starterRecord.id) &&
      isRanked(starterHarness) &&
      !starterPiNative &&
      !this.host.savedModeRankOfRecord(starterRecord).hasMode &&
      (starterRecord.origin === 'user' ||
        (starterRecord.origin === 'bot_main' && starterRecord.botModeChosen))
    ) {
      const storedConfig = await this.host.toolConfig(starterRecord)
      if (effectiveModeOf(starterRecord.agentId, storedConfig) !== null) {
        hold = {
          ...hold,
          starter: this.host.starterRankFromConfig(starterRecord.agentId, storedConfig),
        }
      }
    }
    const level = this.enforcedModeFromStartedHold(record, hold)
    const policy: TaskPermissionPolicy = { source: 'inherited', level }
    record.permissionPolicy = policy
    if (live) live.taskPermission = { ...policy }
    if (this.host.records.get(record.id) === record) {
      this.host.saveIndex(record.id)
    }
  }

  /**
   * Computes the authoritative permission tier enforced inside adapters such as Pi when
   * `enforcePermissions` is active and opt-in interactive permission modes are off.
   * Returns `undefined` when an outer `routineScope` is active so every tool call defers to
   * `withinResolvedScope` in `askPermission`.
   */
  enforcedPermissionModeOf(
    live: Live | undefined,
    record: SessionRecord,
  ): WorkflowPermissionMode | undefined {
    if ((live?.routineScope ?? null) !== null) return undefined
    const harness = harnessOf(record.agentId)
    if (live?.startedMode && isRanked(harness)) {
      return this.enforcedModeFromStartedHold(record, live.startedMode)
    }
    const policy = live?.taskPermission ?? record.permissionPolicy ?? null
    if (policy?.level) return policy.level
    const legacy = this.resolveLegacyPiStartedHold(record)
    if (legacy) return this.enforcedModeFromStartedHold(record, legacy.hold)
    if (record.startedBy !== undefined || record.remoteStartedBy !== undefined) return 'ask'
    return undefined
  }

  /**
   * Determines whether a Claude Code session selecting the default/native slot (`provider: null`)
   * should enable `explicitOfficial` endpoint isolation (clearing terminal `ANTHROPIC_*` env vars):
   * - Non-`claude-code` harnesses keep existing semantics;
   * - If the native `settings.json` / `settings.local.json` or shell env has no custom
   *   `ANTHROPIC_BASE_URL`, official isolation is allowed (and is a no-op when unconfigured);
   * - If a custom `ANTHROPIC_BASE_URL` is configured externally and Kettu has NOT written terminal
   *   config (`terminal.enabled` is false across all bindings), never enable official isolation so
   *   external proxy managers (e.g. local proxies writing `~/.claude/settings.json`) keep working
   *   with zero-intrusion passthrough even when Kettu model providers are bound for per-session use;
   * - If Kettu terminal write IS enabled alongside a native `apiKeyHelper`, only isolate when an
   *   official Anthropic OAuth subscription account is confirmed (preventing permanent 401s).
   */
  shouldIsolateOfficialClaude(agentId: AgentId): boolean {
    if (harnessOf(agentId) !== 'claude-code') return true
    const agentProviders = this.host.deps.agentProviders
    if (!agentProviders) return true
    const cfg = agentProviders.getConfig(agentId)
    const hasKettuTerminalWrite = cfg.bindings.some((b) => b.terminal?.enabled) === true
    const native = agentProviders.inspectClaudeNativeEndpoint(agentId)
    if (!native.customBaseUrl) return true
    if (!hasKettuTerminalWrite) {
      return false
    }
    if (native.hasApiKeyHelper) {
      const account = this.host.deps.agents.status(agentId).account ?? null
      return account?.kind === 'account'
    }
    return true
  }

  /**
   * Whether an explicit official Codex session (`provider: null`) should pass `modelProvider: 'openai'`
   * to override a Kettu-managed `kettu_*` provider written into `config.toml` (leaving user-authored
   * external providers untouched).
   */
  shouldIsolateOfficialCodex(agentId: AgentId): boolean {
    if (harnessOf(agentId) !== 'codex') return false
    const agentProviders = this.host.deps.agentProviders
    if (!agentProviders) return false
    const cfg = agentProviders.getConfig(agentId)
    if (cfg.bindings.some((b) => b.terminal?.enabled)) return true
    return agentProviders.inspectCodexManagedProvider(agentId) !== null
  }

  shouldIsolateOfficial(agentId: AgentId): boolean {
    const harness = harnessOf(agentId)
    if (harness === 'claude-code') return this.shouldIsolateOfficialClaude(agentId)
    if (harness === 'codex') return this.shouldIsolateOfficialCodex(agentId)
    return true
  }

  /**
   * Whether an explicit switch to official/native models on Codex may mark `explicitOfficial`
   * so recovery treats the target as official `'openai'` rather than a removed `kettu_*` provider.
   */
  isCodexExplicitOfficialAllowed(agentId: AgentId): boolean {
    if (harnessOf(agentId) !== 'codex') return false
    return this.host.deps.agentProviders?.getConfig(agentId)?.officialDisabled !== true
  }

  isCodexProviderFailure(live: Live): boolean {
    if (harnessOf(live.record.agentId) !== 'codex') return false
    return (
      live.failure?.codexProvider === true ||
      parseCodexResumeProviderError(live.thread.session.error?.message) !== null
    )
  }

  isDanglingProvider(record: Pick<SessionRecord, 'provider'>): Promise<boolean> {
    return isDanglingProvider(this.host.deps.agentProviders, record)
  }

  danglingProviderHost(): DanglingProviderHost {
    return {
      agentProviders: this.host.deps.agentProviders,
      isCurrent: (live) => !live.closing && this.host.live.get(live.id) === live,
      letGo: (live) => this.host.letGo(live),
      isCodexExplicitOfficialAllowed: (agentId) => this.isCodexExplicitOfficialAllowed(agentId),
      shouldIsolateOfficial: (agentId) => this.shouldIsolateOfficial(agentId),
      clearPromptPrefix: (record) => this.host.clearPromptPrefix(record),
      update: (live, changes) => this.host.update(live, changes),
      save: (live) => this.host.save(live),
    }
  }

  /**
   * Pins `record.provider` when Codex starts or resumes an unpinned thread on a Kettu-managed
   * `kettu_<id>` provider so later default-provider changes or external `config.toml` edits cannot
   * drift or break future resumes.
   */
  async pinCodexProviderFromSetup(
    live: Live,
    setup: Pick<SessionSetup, 'config' | 'modelProvider'>,
  ): Promise<boolean> {
    const { record } = live
    if (record.provider || record.explicitOfficial === true) return false
    if (harnessOf(record.agentId) !== 'codex') return false
    const key = setup.modelProvider?.trim()
    if (!key || !key.toLowerCase().startsWith('kettu_')) return false
    const agentProviders = this.host.deps.agentProviders
    if (!agentProviders) return false
    const matched = await agentProviders.findProviderByCodexKey(record.agentId, key)
    if (!matched) return false
    const model =
      modelOf(setup.config)?.trim() ||
      record.model?.trim() ||
      matched.binding?.mainModel?.trim() ||
      matched.provider.models.find((m) => m.enabled)?.id ||
      matched.provider.models[0]?.id ||
      ''
    const modelMeta = matched.provider.models.find((m) => m.id === model) ?? null
    const protocol =
      routeUpstreamProtocol(
        resolveProviderRoute('codex', matched.provider, matched.binding, modelMeta),
      ) ?? 'responses'
    record.provider = {
      providerId: matched.provider.id,
      model,
      protocol,
    }
    if (model) record.model = model
    this.host.update(live, { provider: { ...record.provider } })
    if (this.host.records.has(record.id)) {
      this.host.saveIndex(record.id)
    }
    return true
  }

  async prepareCodexProviderLaunchByKey(
    record: SessionRecord,
    modelProviderKey: string,
    projectTrusted?: boolean,
  ): Promise<PreparedSessionProviderLaunch | null> {
    const agentProviders = this.host.deps.agentProviders
    if (!agentProviders) return null
    const matched = await agentProviders.findProviderByCodexKey(record.agentId, modelProviderKey)
    if (!matched) return null
    const model =
      record.model?.trim() ||
      matched.binding?.mainModel?.trim() ||
      matched.provider.models.find((m) => m.enabled)?.id ||
      matched.provider.models[0]?.id ||
      ''
    return agentProviders.prepareSessionLaunch({
      agentId: record.agentId,
      providerId: matched.provider.id,
      model,
      projectTrusted,
    })
  }

  /**
   * 当智能体的模型服务商绑定变动（如断开最后一个服务商或关闭终端直写）时，
   * 清理已失效的 `explicitOfficial` 标记并回收空闲中的隔离进程，避免既有会话永久卡在 401。
   */
  reconcileAgentProvidersChanged(
    agentId: AgentId,
    config: AgentProvidersConfig,
    meta?: AgentProvidersChangeMeta,
  ): void {
    this.host.deps.options?.purgeSyntheticModels(agentId)
    const defaultSelectionOnly = meta?.defaultSelectionOnly === true
    if (harnessOf(agentId) !== 'claude-code') {
      if (meta?.providerDefinitionChanged === true) {
        void this.host.dropPreparedFor(agentId, (live) => live.record.provider !== undefined)
      } else if (!defaultSelectionOnly) {
        void this.host.dropPreparedFor(agentId)
      }
      return
    }
    if (meta?.providerDefinitionChanged === true) {
      // A bound provider definition changed: drop only prepared sessions using a custom provider.
      void this.host.dropPreparedFor(agentId, (live) => live.record.provider !== undefined)
      return
    }
    const shouldClear = config.bindings.length === 0 || !this.shouldIsolateOfficialClaude(agentId)
    if (!shouldClear) {
      if (!defaultSelectionOnly) {
        void this.host.dropPreparedFor(agentId)
      }
      return
    }
    const changedIds: string[] = []
    const resetLive: Live[] = []
    for (const record of this.host.records.values()) {
      if (record.agentId !== agentId || record.explicitOfficial !== true || record.provider) {
        continue
      }
      delete record.explicitOfficial
      changedIds.push(record.id)
      const live = this.host.live.get(record.id)
      if (live && live.record !== record && live.record.explicitOfficial === true) {
        delete live.record.explicitOfficial
      }
      if (live && !live.prepared) resetLive.push(live)
    }
    for (const live of this.host.live.values()) {
      if (
        live.prepared ||
        live.record.agentId !== agentId ||
        live.record.explicitOfficial !== true ||
        live.record.provider
      ) {
        continue
      }
      delete live.record.explicitOfficial
      if (!resetLive.includes(live)) resetLive.push(live)
    }
    if (changedIds.length > 0) {
      this.host.saveIndex(changedIds)
    }
    for (const live of resetLive) {
      if (live.closing || live.opening || live.turn || live.handoff) continue
      if (live.connection) {
        void this.host
          .letGo(live)
          .then(() => {
            if (live.closing || this.host.live.get(live.id) !== live) return
            live.failure = null
            if (live.thread.session.status !== 'closed' || live.thread.session.error !== null) {
              this.host.update(live, { status: 'closed', error: null })
            }
          })
          .catch(() => {})
      } else if (
        live.thread.session.status === 'failed' ||
        live.thread.session.status === 'auth_required'
      ) {
        live.failure = null
        this.host.update(live, { status: 'closed', error: null })
      }
    }
    if (!defaultSelectionOnly) {
      void this.host.dropPreparedFor(agentId)
    } else {
      // Changing only the remembered default selection leaves bindings and isolation unchanged;
      // only drop prepared sessions whose explicitOfficial isolation is actually invalidated.
      void this.host.dropPreparedFor(
        agentId,
        (live) => live.record.explicitOfficial === true && !live.record.provider,
      )
    }
  }

  private resolveProviderForBareModel(
    agentId: AgentId,
    bareModel: string,
    preferredProviderId: string | null | undefined,
    fallbackProviderId?: string | null,
  ): SessionProviderView | null {
    const trimmed = bareModel.trim()
    if (!trimmed) return null
    if (harnessOf(agentId) === 'claude-code' && trimmed === 'default') return null
    const agentProviders = this.host.deps.agentProviders
    if (!agentProviders) return null
    const matched = agentProviders.resolveBoundProviderForModelSync(
      agentId,
      trimmed,
      preferredProviderId,
    )
    if (matched) return matched
    if (
      fallbackProviderId &&
      agentProviders.canPassThroughBareModelSync(agentId, fallbackProviderId)
    ) {
      const prefix = `${managedProviderKey(fallbackProviderId)}/`
      const model = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed
      if (model) return { providerId: fallbackProviderId, model }
    }
    return null
  }

  providerModelFromConfig(
    record: Pick<SessionRecord, 'agentId' | 'provider'>,
    config: readonly ConfigOption[],
  ): string | null {
    return normalizeProviderModelFromConfig(record, config)
  }

  /**
   * Keeps `live.record.provider.model` and `live.record.model` synchronized with runtime
   * `session.config` model updates on provider-backed sessions. Returns the updated provider view
   * when changed, or `null` when unchanged or inapplicable.
   */
  syncProviderModelFromConfig(
    live: Live,
    config: readonly ConfigOption[],
  ): SessionProviderView | null {
    const current = live.record.provider
    if (!current) return null
    const running = this.providerModelFromConfig(live.record, config)
    if (!running) return null
    // An agent that started before its model got another id still says the old one.
    const nextModel =
      this.host.deps.agentProviders?.listedModelSync?.({ ...current, model: running }) ?? running
    if (nextModel === current.model) return null
    const updated: SessionProviderView = { ...current, model: nextModel }
    live.record.provider = updated
    live.record.model = nextModel
    return { ...updated }
  }

  /**
   * 解析新建/预建会话的初始模型服务商目标：
   * - `explicit === null`：用户主动显式选回官方账号，仅当允许官方隔离时置 `explicitOfficial: true`；
   * - `explicit` 为对象：直接使用指定模型服务商；
   * - `explicit === undefined`：先检查模型选项是否编码了服务商选项，否则遵循智能体默认选择；
   *   若默认选择为空（或官方但未开启 Kettu 终端直写），返回 `explicitOfficial: false`，保持默认零侵入透传。
   */
  resolveInitialProvider(
    agentId: AgentId,
    explicit: SessionProviderView | null | undefined,
    options?: Record<string, string | boolean>,
  ): {
    provider: SessionProviderView | null
    explicitOfficial: boolean
    options: Record<string, string | boolean>
  } {
    const cleanOptions: Record<string, string | boolean> = options ? { ...options } : {}
    const { decodedFromOption, bareModelFromOption } = extractStartProviderModel(
      agentId,
      this.modelOptionIdsOf(agentId),
      cleanOptions,
      this.host.deps.agentProviders,
    )
    const cfg = this.host.deps.agentProviders?.getConfig(agentId)
    const officialDisabled = cfg?.officialDisabled === true
    if (explicit !== undefined) {
      if (explicit) {
        const explicitModel = explicit.model?.trim() ?? ''
        // Strip conflicting bare model keys when an explicit provider+model is chosen so stale
        // remembered models from startValues never overwrite the chosen provider model.
        if (explicitModel) {
          for (const modelId of this.modelOptionIdsOf(agentId)) {
            if (modelId in cleanOptions) delete cleanOptions[modelId]
          }
        }
        const fallbackModel =
          bareModelFromOption ??
          (decodedFromOption?.providerId === explicit.providerId ? decodedFromOption.model : null)
        return {
          provider: {
            ...explicit,
            model: explicitModel || fallbackModel || '',
          },
          explicitOfficial: false,
          options: cleanOptions,
        }
      }
      return {
        provider: null,
        explicitOfficial: !officialDisabled && this.shouldIsolateOfficial(agentId),
        options: cleanOptions,
      }
    }
    if (decodedFromOption) {
      return { provider: decodedFromOption, explicitOfficial: false, options: cleanOptions }
    }
    // A provider whose models the user unticked is no default: only an explicit choice names it.
    const cleared = (providerId: string): boolean =>
      this.host.deps.agentProviders?.isProviderClearedSync?.(providerId) === true
    const def =
      cfg?.defaultSelection?.kind === 'provider' && cleared(cfg.defaultSelection.providerId)
        ? undefined
        : cfg?.defaultSelection
    if (def?.kind === 'provider') {
      const binding = cfg?.bindings.find((b) => b.providerId === def.providerId)
      const model = def.model?.trim() || binding?.mainModel?.trim() || ''
      if (binding || model) {
        const matched = bareModelFromOption
          ? this.resolveProviderForBareModel(
              agentId,
              bareModelFromOption,
              def.providerId,
              def.providerId,
            )
          : null
        return {
          provider: matched ?? { providerId: def.providerId, model },
          explicitOfficial: false,
          options: cleanOptions,
        }
      }
    }
    if (officialDisabled && cfg && cfg.bindings.length > 0) {
      // Never fall back to the official account when officialDisabled is set, even if signed in.
      const picked =
        this.host.deps.agentProviders?.pickUsableBindingSync(agentId) ??
        (() => {
          const offering = cfg.bindings.filter((b) => !cleared(b.providerId))
          const binding = offering.find((b) => Boolean(b.mainModel?.trim())) ?? offering[0]
          if (binding) {
            return { providerId: binding.providerId, model: binding.mainModel?.trim() || '' }
          }
          // Naming no model makes the start fail with the reason instead of using an unticked one.
          return { providerId: cfg.bindings[0]!.providerId, model: '' }
        })()
      if (picked) {
        const matched = bareModelFromOption
          ? this.resolveProviderForBareModel(
              agentId,
              bareModelFromOption,
              picked.providerId,
              picked.providerId,
            )
          : null
        return {
          provider: matched ?? picked,
          explicitOfficial: false,
          options: cleanOptions,
        }
      }
    }
    if (!def && cfg && cfg.bindings.length > 0) {
      const status = this.host.deps.agents.status(agentId)
      const isAdded = status.isDefault === false
      const nativeClaudeCustom =
        harnessOf(agentId) === 'claude-code' &&
        this.host.deps.agentProviders?.inspectClaudeNativeEndpoint(agentId).customBaseUrl === true
      const missingNativeSignIn =
        status.signIn === 'required' ||
        status.account?.kind === 'none' ||
        (isAdded && !nativeClaudeCustom && status.signIn !== 'signed-in' && status.account === null)
      if (missingNativeSignIn) {
        const picked =
          this.host.deps.agentProviders?.pickUsableBindingSync(agentId) ??
          (() => {
            const offering = cfg.bindings.filter((b) => !cleared(b.providerId))
            const binding = offering.find((b) => Boolean(b.mainModel?.trim())) ?? offering[0]
            return binding
              ? { providerId: binding.providerId, model: binding.mainModel?.trim() || '' }
              : null
          })()
        if (picked) {
          const matched = bareModelFromOption
            ? this.resolveProviderForBareModel(
                agentId,
                bareModelFromOption,
                picked.providerId,
                picked.providerId,
              )
            : null
          return {
            provider: matched ?? picked,
            explicitOfficial: false,
            options: cleanOptions,
          }
        }
      }
    }
    const hasKettuTerminalWrite = cfg?.bindings.some((b) => b.terminal?.enabled) === true
    return {
      provider: null,
      explicitOfficial:
        !officialDisabled &&
        def?.kind === 'official' &&
        hasKettuTerminalWrite &&
        this.shouldIsolateOfficial(agentId),
      options: cleanOptions,
    }
  }

  /** 返回某智能体配置中 `category === 'model'` 的选项 ID 集合（含兜底 `'model'`）。 */
  modelOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string> {
    const ids = new Set<string>(['model'])
    const list = config ?? this.host.deps.options?.get(agentId)?.config ?? []
    for (const option of list) {
      if (option.category === 'model') ids.add(option.id)
    }
    return ids
  }

  /** 当会话使用模型服务商时，从历史记忆选项中剔除模型键，防止官方记忆模型覆写服务商模型。 */
  withoutRememberedModels(
    agentId: AgentId,
    remembered: Record<string, string | boolean>,
    config?: readonly ConfigOption[],
  ): Record<string, string | boolean> {
    const modelIds = this.modelOptionIdsOf(agentId, config)
    const filtered: Record<string, string | boolean> = {}
    for (const [k, v] of Object.entries(remembered)) {
      if (!modelIds.has(k)) filtered[k] = v
    }
    return filtered
  }
}
