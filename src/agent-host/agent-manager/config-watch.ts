import { realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { signsInWithKeyOnly } from '@shared/agents'
import { antigravityAuthWatchTargets } from '../antigravity-token'
import { antigravityLimitsExpectMultipleModels } from '../vendor-usage/antigravity'
import { validAgyModelChoices } from '../acp/agy-model'
import type { OptionsRefresh } from '@shared/agent-host'
import { resolveEffectiveAgentProxy, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import { hermesConfigWatchTargets } from '../acp/hermes-config'
import { mergeInitConfig } from '../acp/init-models'
import { dshAuthWatchTargets } from '../dsh/credentials'
import { glmCredentialsFile } from '../glm/credentials'
import { zcodeCredentialsFile, zcodeProviderConfigFile } from '../zcode/credentials'
import {
  fingerprintClaudeProjectConfig,
  fingerprintClaudeUserConfig,
} from '../claude/config-fingerprint'
import { fingerprintCodexCatalog, readCodexLocalAuth } from '../codex/originator'
import { binaryProgramOf } from '../catalog'
import type { AgentConnection } from '../connection'
import { notFound } from '../errors'
import { getEnv, type Env } from '../find-command'
import {
  fingerprintOpenCodeProjectConfig,
  fingerprintOpenCodeUserConfig,
  openCodeUserWatchTargets,
} from '../opencode/config-fingerprint'
import { OpenCodeFolders } from '../opencode/folders'
import { pathKey, samePath } from '../paths'
import { watchSettings } from '../prepared'
import type {
  Harness,
  Slot,
  OpenCodeConfigCheck,
  CodexConfigCheck,
  CodexLocalSyncOptions,
  CodexLocalSyncResult,
  ClaudeConfigCheck,
  GenericOptionsCheck,
} from './slot'
import type { AgentTimings, AgentSessionHooks, AgentManagerDeps, AgentRuntime } from './deps'
import { sameEffectiveAgentProxy } from './accounts'
import { activeSessionCount, busySessionCount, liveSessionCount } from './hidden-activity'
import {
  claudeAuthWatchTargets,
  type ClaudeConfiguredSyncOptions,
  type ClaudeConfiguredSyncResult,
} from './claude-auth-sync'
import { cursorAuthWatchTargets } from '../vendor-usage/cursor'
import { codebuddyAuthWatchTargets, type CodebuddyLocalSyncResult } from './harness-auth-sync'
import { runsOnOldAccount } from './limits-owner'
import { CursorModels } from './cursor-models'
import { ModelLists, retryWait } from './model-lists'
import {
  isGenericOptionsFreshness,
  optionsFreshnessOf,
  type OptionsFreshnessCheck,
  type OptionsFreshnessContext,
  type OptionsFreshnessMode,
} from './options-freshness'
import { MAX_CONCURRENT_STALE_OPTIONS_READS, OPENCODE_WATCH_DEBOUNCE_MS } from './timings'
import type { UsageLimits } from './limits'

/** What it needs of the agent manager. */
export interface ConfigWatchHost {
  readonly deps: AgentManagerDeps
  readonly slots: Map<AgentId, Slot>
  readonly timings: AgentTimings
  stopped(): boolean
  hooks(): AgentSessionHooks
  readonly usageLimits: UsageLimits
  has(agentId: AgentId): boolean
  isDisabled(agentId: AgentId): boolean
  detectAll(): Promise<void>
  ensureReady(agentId: AgentId): Promise<AgentRuntime>
  startEnv(slot: Slot): Env
  sessionsChanged(agentId: AgentId): void
  stopProcess(slot: Slot): Promise<void>
  isOfficialDisabled(agentId: AgentId): boolean
  readOptions(agentId: AgentId, folder?: string): Promise<void>
  readFirstOptions(agentId: AgentId, force: boolean): Promise<void>
  detect(h: Harness): Promise<void>
  afterOpenings(slot: Slot): Promise<void>
  refreshProviders(slot: Slot, force: boolean): Promise<void>
  refreshBalance(slot: Slot, force: boolean): Promise<void>
  dshFolder(slot: Slot): string
  readGlmSignIn(slot: Slot): Promise<void>
  chosenFolder(slot: Slot): string | null
  codexHome(slot: Slot, env: Env): string
  claudeHome(env: Env): string
  syncCodexLocalAccount(slot: Slot, options?: CodexLocalSyncOptions): Promise<CodexLocalSyncResult>
  syncClaudeConfiguredAccount(
    slot: Slot,
    options?: ClaudeConfiguredSyncOptions,
  ): Promise<ClaudeConfiguredSyncResult>
  readClaudeAuthStatus(
    slot: Slot,
    options?: { force?: boolean; reportSignedOut?: boolean },
  ): Promise<void>
  readZCodeSignIn(slot: Slot): Promise<void>
  syncCodebuddyLocalCredentials(slot: Slot): Promise<CodebuddyLocalSyncResult>
  emit(slot: Slot): void
}

/** Noticing that an agent's own configuration changed, and restarting or reading it again. */
export class ConfigWatch {
  openCodeWatchEnabled = false
  readonly openCodeWatchers = new Map<AgentId, () => void>()

  readonly lists: ModelLists
  readonly cursor: CursorModels
  /** Agents whose stale options are read once their turn comes. */
  private readonly staleSlots = new Set<Slot>()
  private staleReads = 0
  private listTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly host: ConfigWatchHost) {
    this.lists = new ModelLists({
      timings: host.timings,
      hooks: () => host.hooks(),
      programOf: async (slot) => (await this.computeGenericOptionsFingerprint(slot)).fingerprint,
    })
    this.cursor = new CursorModels({
      lists: this.lists,
      reportsDir: host.deps.reportsDir,
      hooks: () => host.hooks(),
      list: (...args) => host.usageLimits.listCursorModels(...args),
    })
  }

  freshnessContext(): OptionsFreshnessContext {
    return { watch: this, host: this.host }
  }

  /** Looks for stale model lists now and then, since the app may stay open for days. */
  startListWatch(): void {
    if (this.listTimer || this.host.stopped()) return
    this.listTimer = setInterval(() => {
      void this.refreshStaleConfigOptions()
    }, this.host.timings.optionsWatchMs)
    this.listTimer.unref?.()
  }

  stopListWatch(): void {
    if (this.listTimer) clearInterval(this.listTimer)
    this.listTimer = null
  }

  /**
   * Computes a lightweight runtime/binary fingerprint for a generic agent so updates to the
   * installed binary, Windows shim, or adapter invalidate cached options.
   */
  async computeGenericOptionsFingerprint(
    slot: Slot,
    options?: { waitForBinaryVersion?: boolean },
  ): Promise<{ fingerprint: string | null; binaryMtimeMs: number }> {
    const detection = slot.h.detection
    if (detection?.state !== 'available' || !detection.spec) {
      return { fingerprint: null, binaryMtimeMs: 0 }
    }
    const program = binaryProgramOf(slot.def, detection)
    const adapter = detection.adapter
    const adapterVersion = adapter?.current?.version ?? adapter?.fallback?.version ?? null
    if (
      options?.waitForBinaryVersion === true &&
      slot.h.binaryVersion === null &&
      !detection.cli?.version &&
      slot.h.binaryVersionAsked
    ) {
      await slot.h.binaryVersionAsked
    }
    const version =
      slot.h.binaryVersion ??
      detection.cli?.version ??
      slot.h.installedCli ??
      adapterVersion ??
      slot.init?.version ??
      null

    let binaryPart = ''
    let binaryMtimeMs = 0
    if (program) {
      const resolved = await realpath(program).catch(() => program)
      const info = await stat(resolved, { bigint: true }).catch(() => null)
      if (info) {
        binaryMtimeMs =
          Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000
        binaryPart = `bin:${pathKey(resolved, this.host.deps.platform)}:${info.ino}:${info.size}:${info.mtimeNs}`
      } else {
        binaryPart = `cmd:${pathKey(program, this.host.deps.platform)}`
      }
    } else if (adapterVersion) {
      binaryPart = `adapter:${adapterVersion}`
    }
    const fingerprint = version || binaryPart ? `runtime:${version ?? ''}|${binaryPart}` : null
    return { fingerprint, binaryMtimeMs }
  }

  /**
   * Computes a lightweight runtime/binary fingerprint for a generic agent and checks whether its
   * persisted options cache is stale due to a CLI/adapter update, age past `optionsStaleMs`, or
   * cold-start absence for agents that support safe unprompted option probing (Devin).
   */
  async inspectGenericOptions(slot: Slot): Promise<GenericOptionsCheck> {
    if (!isGenericOptionsFreshness(slot.def)) {
      return { fingerprint: null, stale: false }
    }
    const meta = this.host.hooks().optionsMeta?.(slot.id) ?? null
    const known = meta !== null && this.host.hooks().optionsKnown(slot.id)
    if (!known && slot.def.id !== 'devin') {
      return { fingerprint: null, stale: false }
    }
    if (slot.h.detection === null) await this.host.detectAll()
    const detection = slot.h.detection
    if (detection?.state !== 'available' || !detection.spec) {
      return { fingerprint: null, stale: false }
    }
    const storedHasVersion =
      known && meta.configFingerprint !== null && /^runtime:[^|]+\|/.test(meta.configFingerprint)
    const { fingerprint, binaryMtimeMs } = await this.computeGenericOptionsFingerprint(slot, {
      waitForBinaryVersion: storedHasVersion,
    })

    const now = Date.now()
    const coldUncached = !known
    const versionChanged =
      !coldUncached &&
      fingerprint !== null &&
      (slot.genericOptionsFingerprint !== null
        ? fingerprint !== slot.genericOptionsFingerprint
        : meta.configFingerprint !== null
          ? fingerprint !== meta.configFingerprint
          : binaryMtimeMs > 0 && meta.observedAt > 0 && binaryMtimeMs > meta.observedAt)
    const ageStale =
      !coldUncached &&
      meta.observedAt > 0 &&
      now - meta.observedAt >= this.host.timings.optionsStaleMs
    const missingModel = !coldUncached && meta.hasModelOption === false
    const missingGrokLevels =
      !coldUncached &&
      slot.def.id === 'grok' &&
      slot.init === null &&
      this.hasIncompleteGrokLevels(meta)
    const agyCatalogContradictsLimits =
      !coldUncached &&
      slot.def.id === 'antigravity' &&
      meta.config !== undefined &&
      antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
      validAgyModelChoices(meta.config).length <= 1
    if (
      !coldUncached &&
      !versionChanged &&
      !ageStale &&
      !missingModel &&
      !missingGrokLevels &&
      !agyCatalogContradictsLimits
    ) {
      if (
        fingerprint !== null &&
        slot.genericOptionsFingerprint === null &&
        meta.configFingerprint === null &&
        meta.observedAt > 0
      ) {
        slot.genericOptionsFingerprint = fingerprint
        this.host.hooks().optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      return { fingerprint, stale: false }
    }
    if (
      slot.genericOptionsUnsupportedFingerprint !== null &&
      slot.genericOptionsUnsupportedFingerprint === fingerprint
    ) {
      return { fingerprint, stale: false }
    }
    if (
      slot.genericOptionsProbedAt > 0 &&
      now - slot.genericOptionsProbedAt < retryWait(this.host.timings, slot.optionsFailures) &&
      slot.genericOptionsProbedFingerprint === fingerprint
    ) {
      return { fingerprint, stale: false }
    }
    return { fingerprint, stale: true }
  }

  /** A read of a generic agent's stale options gave nothing, so the next one waits. */
  genericOptionsUnread(slot: Slot, fingerprint: string | null): void {
    slot.optionsFailures++
    slot.genericOptionsProbedAt = Date.now()
    slot.genericOptionsProbedFingerprint = fingerprint
  }

  /** What kept its options from being read is over, as after a sign-in. */
  forgetOptionsFailures(slot: Slot): void {
    slot.optionsFailures = 0
    slot.genericOptionsProbedAt = 0
    slot.genericOptionsProbedFingerprint = null
  }

  /**
   * The slot as it is before a start only for its kept options. The answer puts it back when that
   * start failed: nobody asked for it, and `failed` keeps every later read and start away.
   */
  beforeOptionsStart(slot: Slot): () => void {
    const { state, detail } = slot
    const failures = [...slot.failures]
    return () => {
      if (slot.runtime || state === 'failed' || slot.state !== 'failed') return
      slot.failures = failures
      slot.state = slot.h.detection?.state ?? 'available'
      slot.detail = detail
      this.host.emit(slot)
    }
  }

  async recordGenericOptionsObserved(
    slot: Slot,
    check: GenericOptionsCheck | null,
    hasModel = true,
  ): Promise<void> {
    if (!isGenericOptionsFreshness(slot.def)) return
    let fingerprint = check?.fingerprint ?? null
    if (fingerprint === null || /^runtime:\|/.test(fingerprint)) {
      const computed = await this.computeGenericOptionsFingerprint(slot, {
        waitForBinaryVersion: true,
      })
      fingerprint = computed.fingerprint ?? fingerprint
    }
    if (hasModel) {
      if (fingerprint !== null) {
        slot.genericOptionsFingerprint = fingerprint
        this.host.hooks().optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      this.forgetOptionsFailures(slot)
    } else {
      if (fingerprint !== null && this.host.hooks().optionsKnown(slot.id)) {
        slot.genericOptionsFingerprint = fingerprint
        this.host.hooks().optionsFingerprintSeen?.(slot.id, fingerprint)
      }
      // Throttle retries when a live probe still reports no model option.
      this.genericOptionsUnread(slot, fingerprint)
    }
    slot.genericOptionsUnsupportedFingerprint = null
  }

  /**
   * Returns true when `agentId`'s cached model options are stale because an external config file
   * changed (OpenCode/Codex/Claude/Hermes) or a non-config-watched agent's binary/cache aged out.
   */
  async hasStaleConfigOptions(agentId: AgentId, folder?: string): Promise<boolean> {
    const slot = this.host.slots.get(agentId)
    if (!slot) return false
    if (
      !this.host.has(agentId) ||
      this.host.stopped() ||
      this.host.isDisabled(agentId) ||
      this.host.isOfficialDisabled(agentId) ||
      slot.signIn === 'required'
    ) {
      return false
    }
    if (slot.state === 'failed') return false
    return optionsFreshnessOf(slot.def).isStale(this.freshnessContext(), slot, folder)
  }

  /**
   * Reads the agent's options now, however fresh the kept ones are, and rejects with the reason
   * when they cannot be read. `later` when they are read once its running sessions are done, and
   * `unread` when the agent answers none without a session of the user's.
   */
  async refreshOptions(agentId: AgentId): Promise<OptionsRefresh> {
    const slot = this.host.slots.get(agentId)
    if (!slot || !this.host.has(agentId)) throw notFound(`agent ${agentId}`)
    const meta = () => this.host.hooks().optionsMeta?.(agentId) ?? null
    const asked = Date.now()
    await slot.firstOptionsRun?.catch(() => {})
    // The user may have updated the program since it was last looked at.
    await this.host.detect(slot.h)
    // A process that no session uses starts anew, so that nothing it kept is listed again.
    if (slot.runtime && liveSessionCount(slot, this.host.hooks()) === 0) {
      await this.host.stopProcess(slot)
    }
    const before = meta()?.observedAt ?? 0
    await this.host.readFirstOptions(agentId, true)
    if (
      slot.agyOptionsRefreshPending ||
      slot.codexRestartPending ||
      slot.openCodeRestartPending ||
      slot.claudeRestartPending ||
      slot.claudeRefreshPending
    ) {
      return 'later'
    }
    if ((meta()?.observedAt ?? 0) > before) return 'read'
    return optionsFreshnessOf(slot.def).manualRefreshRead?.(this.freshnessContext(), slot, asked)
      ? 'read'
      : 'unread'
  }

  /**
   * Records `initialize`-advertised config options (such as Grok's `_meta.modelState`) without
   * opening a hidden session, preserving richer options learned from earlier live sessions.
   */
  async recordInitOptions(
    slot: Slot,
    runtime: AgentRuntime,
    folder: string | undefined,
    check: OptionsFreshnessCheck | null,
  ): Promise<ConfigOption[] | null> {
    const initial = runtime.init.initialConfig
    if (!initial || initial.length === 0) return null
    const existing = this.host.hooks().optionsMeta?.(slot.id)?.config
    const modelLevels = runtime.init.initialModelLevels
    const config = mergeInitConfig(existing, initial, modelLevels)
    const dir = folder ?? this.host.deps.reportsDir
    this.host.hooks().optionsSeen(slot.id, config, dir, modelLevels, undefined, {
      keepChoices: true,
    })
    await optionsFreshnessOf(slot.def).record?.(
      this.freshnessContext(),
      slot,
      folder,
      check,
      config,
    )
    return config
  }

  private hasIncompleteGrokLevels(meta: {
    config?: readonly ConfigOption[]
    levels?: Readonly<Record<string, ConfigOption>>
    noLevels?: readonly string[]
  }): boolean {
    if (!meta.config) return false
    const hasThoughtLevel = meta.config.some((option) => option.category === 'thought_level')
    const modelOption = meta.config.find(
      (option) => option.category === 'model' && option.type === 'select',
    )
    const activeModel = typeof modelOption?.value === 'string' ? modelOption.value : null
    const choices = modelOption?.choices ?? []
    const knownNoLevels = new Set(meta.noLevels ?? [])
    const activeKnownNoLevels = activeModel !== null && knownNoLevels.has(activeModel)

    if (activeKnownNoLevels) {
      if (hasThoughtLevel) return true
    } else if (!hasThoughtLevel) {
      return true
    }

    if (!meta.levels) return false
    if (choices.length > 0) {
      return choices.some(
        (choice) => !meta.levels![choice.value] && !knownNoLevels.has(choice.value),
      )
    }
    return !activeKnownNoLevels && Object.keys(meta.levels).length === 0
  }

  private sameEffortOption(a: ConfigOption | undefined, b: ConfigOption): boolean {
    if (!a || a.id !== b.id || a.value !== b.value) return false
    const aChoices = a.choices ?? []
    const bChoices = b.choices ?? []
    if (aChoices.length !== bChoices.length) return false
    return aChoices.every(
      (choice, index) =>
        choice.value === bChoices[index]!.value &&
        choice.name === bChoices[index]!.name &&
        (choice.description ?? undefined) === (bChoices[index]!.description ?? undefined),
    )
  }

  private needsInitOptionsBackfill(slot: Slot, runtime: AgentRuntime): boolean {
    const initial = runtime.init.initialConfig
    if (!initial || initial.length === 0) return false
    if (!this.host.hooks().optionsKnown(slot.id)) return true
    const meta = this.host.hooks().optionsMeta?.(slot.id)
    if (!meta) return false
    const initialEffort = initial.find((option) => option.category === 'thought_level')
    const cachedEffort = meta.config?.find((option) => option.category === 'thought_level')
    if (initialEffort && !this.sameEffortOption(cachedEffort, initialEffort)) return true
    const initialLevels = runtime.init.initialModelLevels
    if (initialLevels) {
      const activeModel = initial.find((option) => option.category === 'model')?.value
      if (typeof activeModel === 'string' && initialLevels[activeModel] === null && cachedEffort) {
        return true
      }
      if (meta.levels) {
        const knownNoLevels = new Set(meta.noLevels ?? [])
        for (const [modelId, level] of Object.entries(initialLevels)) {
          if (level) {
            if (!this.sameEffortOption(meta.levels[modelId], level)) return true
          } else if (meta.levels[modelId] || !knownNoLevels.has(modelId)) {
            return true
          }
        }
      }
    }
    return false
  }

  /** Populates options from `initialize` right after a signed-in start when hidden probes are off. */
  async recordStartupInitOptions(slot: Slot, runtime: AgentRuntime): Promise<void> {
    if (
      slot.signIn === 'required' ||
      runtime.connection.unpromptedSessions ||
      !this.needsInitOptionsBackfill(slot, runtime)
    ) {
      return
    }
    await this.recordInitOptions(slot, runtime, undefined, null)
  }

  /** Uses `initialize` options when hidden probing is unavailable, else marks options unsupported. */
  async readInitOrMarkUnread(
    slot: Slot,
    runtime: AgentRuntime,
    folder: string | undefined,
    check: OptionsFreshnessCheck | null,
    mode: OptionsFreshnessMode,
  ): Promise<ConfigOption[] | null> {
    const fromInit = await this.recordInitOptions(slot, runtime, folder, check)
    if (fromInit) return fromInit
    await optionsFreshnessOf(slot.def).unread?.(
      this.freshnessContext(),
      slot,
      check,
      'unsupported',
      mode,
    )
    return null
  }

  /** Whether a running agent can report options either via hidden sessions or `initialize`. */
  canReadRuntimeOptions(runtime: AgentRuntime): boolean {
    return runtime.connection.unpromptedSessions || Boolean(runtime.init.initialConfig?.length)
  }

  /** Whether completing sign-in should schedule a follow-up options refresh. */
  shouldRefreshAfterSignIn(slot: Slot, runtime: AgentRuntime): boolean {
    if (slot.optionsRun) return false
    if (
      (slot.def.id === 'codebuddy' || slot.def.id === 'devin') &&
      runtime.connection.unpromptedSessions
    ) {
      return true
    }
    return this.needsInitOptionsBackfill(slot, runtime)
  }

  /**
   * Triggers non-blocking option refreshes for slots with changed external configs or stale cached
   * model lists. Agents that have to start for it take turns, a few at a time. While the app
   * launches it waits: then the agent new sessions start with is read first, the others after it.
   */
  async refreshStaleConfigOptions(): Promise<void> {
    const { launchWork } = this.host.deps
    if (!launchWork?.holds('options')) return this.readStaleOptions()
    const first = this.host.deps.settings().defaultAgent
    if (first) {
      launchWork.later('options', async () => {
        await this.readStaleOptions(first)
        await this.host.slots.get(first)?.optionsRun
      })
    }
    launchWork.later('options', () => this.readStaleOptions(), true)
  }

  private async readStaleOptions(only?: AgentId): Promise<void> {
    if (this.host.stopped()) return
    for (const slot of this.host.slots.values()) {
      if (!this.host.has(slot.id) || (only !== undefined && slot.id !== only)) continue
      if (slot.optionsRun || slot.firstOptionsRun || this.staleSlots.has(slot)) continue
      const freshness = optionsFreshnessOf(slot.def)
      if (freshness.skipBackgroundWhenBusy) {
        const busyCount = busySessionCount(slot, this.host.hooks())
        if (busyCount > 0) continue
      }
      if (!(await this.hasStaleConfigOptions(slot.id))) continue
      if (freshness.queueBackgroundWhenRunning || !slot.runtime) {
        this.staleSlots.add(slot)
        this.readStaleSlots()
      } else {
        void this.host.readOptions(slot.id)
      }
    }
  }

  private readStaleSlots(): void {
    for (const slot of this.staleSlots) {
      if (this.host.stopped() || this.staleReads >= MAX_CONCURRENT_STALE_OPTIONS_READS) return
      this.staleSlots.delete(slot)
      this.staleReads++
      void this.host.readOptions(slot.id).finally(() => {
        this.staleReads--
        this.readStaleSlots()
      })
    }
  }

  /**
   * 在创建或复用会话前将 `agentId` 的运行态与外部配置变更对齐：
   * 空闲时清理预备草稿并按需重启连接，忙碌时延后刷新/重启并避免打断进行中的会话。
   */
  async syncExternalConfig(agentId: AgentId, folder?: string): Promise<boolean> {
    const slot = this.host.slots.get(agentId)
    if (!slot) return false
    const freshness = optionsFreshnessOf(slot.def)
    if (!freshness.syncExternal) return false
    if (
      !this.host.has(agentId) ||
      this.host.stopped() ||
      this.host.isDisabled(agentId) ||
      slot.signIn === 'required'
    ) {
      return false
    }
    return freshness.syncExternal(this.freshnessContext(), slot, folder)
  }

  /** 在观测到最新会话选项后记录当前外部配置指纹，并持久化到 agent-options.json。 */
  async noteOptionsObserved(agentId: AgentId, folder?: string): Promise<void> {
    const slot = this.host.slots.get(agentId)
    if (!slot) return
    await optionsFreshnessOf(slot.def).noteObserved(this.freshnessContext(), slot, folder)
  }

  /**
   * Watches OpenCode's user config directories for installed OpenCode agents so editing
   * `opencode.json(c)` refreshes cached models automatically even without a prepared session.
   */
  startOpenCodeConfigWatch(): void {
    if (this.host.stopped()) return
    this.openCodeWatchEnabled = true
    this.syncOpenCodeWatchers()
  }

  syncOpenCodeWatchers(): void {
    for (const unwatch of this.openCodeWatchers.values()) unwatch()
    this.openCodeWatchers.clear()
    if (this.host.stopped() || !this.openCodeWatchEnabled) return
    for (const slot of this.host.slots.values()) {
      if (this.host.isDisabled(slot.id)) continue
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) continue
      if (slot.def.id === 'zcode') {
        const ctx = this.host.usageLimits.zcodeConfigContext(slot)
        const configFile = zcodeProviderConfigFile(ctx.env, ctx.home, ctx.platform)
        const credsFile = zcodeCredentialsFile(ctx.env, ctx.home, ctx.platform)
        const p = ctx.platform === 'win32' ? path.win32 : path.posix
        const grouped = new Map<string, string[]>()
        for (const file of [configFile, credsFile]) {
          const dir = p.dirname(file)
          const name = p.basename(file)
          const names = grouped.get(dir) ?? []
          if (!names.includes(name)) names.push(name)
          grouped.set(dir, names)
        }
        const targets = [...grouped.entries()].map(([dir, names]) => ({ dir, names }))
        const unwatch = watchSettings(
          targets,
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.onZCodeProviderConfigChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id === 'glm') {
        const env = this.host.deps.env.agentEnv(slot.id)
        const home = this.host.deps.homeDir ?? os.homedir()
        const file = glmCredentialsFile(env, home, this.host.deps.platform)
        const p = this.host.deps.platform === 'win32' ? path.win32 : path.posix
        const unwatch = watchSettings(
          [{ dir: p.dirname(file), names: [p.basename(file)] }],
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.host.readGlmSignIn(slot).catch(() => {})
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id === 'deepseek') {
        const targets = dshAuthWatchTargets(this.host.dshFolder(slot))
        const unwatch = watchSettings(
          targets,
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.host.refreshBalance(slot, true).catch(() => {})
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id === 'hermes') {
        const targets = hermesConfigWatchTargets(this.host.usageLimits.hermesConfigOptions(slot))
        if (targets.length > 0) {
          const unwatch = watchSettings(
            targets,
            () => {
              if (this.host.stopped() || this.host.isDisabled(slot.id)) return
              void this.onHermesConfigChanged(slot)
            },
            OPENCODE_WATCH_DEBOUNCE_MS,
            (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
          )
          this.openCodeWatchers.set(slot.id, unwatch)
        }
        continue
      }
      if (slot.def.id === 'codex') {
        const env = this.openCodeEnv(slot)
        const codexHome = this.host.codexHome(slot, env)
        const unwatch = watchSettings(
          [{ dir: codexHome, names: ['config.toml', 'auth.json'] }],
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.onCodexConfigOrAuthChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id === 'claude-code') {
        const env = this.openCodeEnv(slot)
        const targets = claudeAuthWatchTargets({
          env,
          home: this.host.claudeHome(env),
          platform: this.host.deps.platform,
          chosen: this.host.chosenFolder(slot),
        })
        const unwatch = watchSettings(
          targets,
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.onClaudeConfigOrAuthChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id === 'antigravity') {
        const { home } = this.host.usageLimits.antigravityHome(slot)
        const targets = antigravityAuthWatchTargets(home, this.host.deps.platform)
        const unwatch = watchSettings(
          targets,
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.onAntigravityAuthChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id === 'codebuddy' && !signsInWithKeyOnly(slot.id)) {
        const env = this.host.deps.env.agentEnv(slot.id)
        const targets = codebuddyAuthWatchTargets({
          env,
          home: this.host.deps.homeDir ?? os.homedir(),
          platform: this.host.deps.platform,
        })
        const unwatch = watchSettings(
          targets,
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.onCodebuddyAuthChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id === 'cursor') {
        const env = this.host.deps.env.agentEnv(slot.id)
        const targets = cursorAuthWatchTargets({
          env,
          home: this.host.deps.homeDir ?? os.homedir(),
          platform: this.host.deps.platform,
        })
        const unwatch = watchSettings(
          targets,
          () => {
            if (this.host.stopped() || this.host.isDisabled(slot.id)) return
            void this.onCursorAuthChanged(slot)
          },
          OPENCODE_WATCH_DEBOUNCE_MS,
          (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
        )
        this.openCodeWatchers.set(slot.id, unwatch)
        continue
      }
      if (slot.def.id !== 'opencode') continue
      const env = this.openCodeEnv(slot)
      const targets = openCodeUserWatchTargets(
        (name) => getEnv(env, name, this.host.deps.platform),
        this.openCodeHome(env),
        this.host.deps.platform,
      )
      if (targets.length === 0) continue
      const unwatch = watchSettings(
        targets,
        () => {
          if (this.host.stopped() || this.host.isDisabled(slot.id)) return
          if (this.host.has(slot.id)) {
            void this.host.refreshProviders(slot, true).catch(() => {})
          }
          if (slot.signIn === 'required') return
          if (!slot.runtime && !this.host.hooks().optionsKnown(slot.id)) return
          void this.host.readOptions(slot.id)
        },
        OPENCODE_WATCH_DEBOUNCE_MS,
        (message) => this.host.deps.diagnostics.log('warn', `${slot.name}: ${message}`),
      )
      this.openCodeWatchers.set(slot.id, unwatch)
    }
  }

  private async onCodexConfigOrAuthChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    const hadRuntime = Boolean(slot.runtime && !slot.runtime.connection.isClosed)
    const sync = await this.host.syncCodexLocalAccount(slot, {
      reconcileRuntime: true,
      skipAutoLimitsRefresh: true,
    })
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    if (slot.codexRestartPending && slot.runtime) {
      return
    }
    if (sync.runtimeRestarted && sync.gateway === null && sync.auth?.account === null) {
      // External logout or opaque credential change stopped the stale app-server: start a fresh
      // one to verify the live auth state before deciding whether limits apply.
      await this.host.ensureReady(slot.id).catch(() => {})
      if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
      if (
        slot.signIn !== 'required' &&
        slot.account?.kind === 'account' &&
        this.host.usageLimits.hasLimits(slot.id)
      ) {
        await this.host.usageLimits
          .refreshLimits(slot.id, { force: false, skipCooldown: true, probePlan: false })
          .catch(() => {})
      }
    } else if (
      (sync.changed || sync.runtimeRestarted) &&
      sync.gateway === null &&
      slot.account?.kind === 'account' &&
      this.host.usageLimits.hasLimits(slot.id)
    ) {
      await this.host.usageLimits
        .refreshLimits(slot.id, { force: false, skipCooldown: true, probePlan: false })
        .catch(() => {})
    }
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    if (slot.signIn === 'required') return
    if (!hadRuntime && !slot.runtime && !this.host.hooks().optionsKnown(slot.id)) return
    if (await this.hasStaleConfigOptions(slot.id)) {
      await this.host.readOptions(slot.id)
    }
  }

  private async onClaudeConfigOrAuthChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    const hadRuntime = Boolean(slot.runtime && !slot.runtime.connection.isClosed)
    const wasSignedInSubscription = slot.account?.kind === 'account' && slot.signIn === 'signed-in'
    const synced = await this.host.syncClaudeConfiguredAccount(slot, {
      clearWhenRemoved: true,
      reconcileRuntime: true,
    })
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    if (!synced.configured) {
      const epochBefore = slot.accountEpoch
      const reportSignedOut = wasSignedInSubscription || synced.cleared
      await this.host.readClaudeAuthStatus(slot, { force: true, reportSignedOut }).catch(() => {})
      if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
      const switched = slot.accountEpoch !== epochBefore
      if (switched) {
        await this.host.hooks().accountChanged(slot.id)
      }
      if (
        (switched || synced.cleared || synced.changed) &&
        slot.signIn !== 'required' &&
        slot.account?.kind === 'account' &&
        this.host.usageLimits.hasLimits(slot.id)
      ) {
        await this.host.usageLimits
          .refreshLimits(slot.id, { force: false, skipCooldown: true })
          .catch(() => {})
      }
    }
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    if (slot.signIn === 'required') return
    if (!hadRuntime && !slot.runtime && !this.host.hooks().optionsKnown(slot.id)) return
    if (await this.hasStaleConfigOptions(slot.id)) {
      await this.host.readOptions(slot.id)
    }
  }

  private async onAntigravityAuthChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    const sync = await this.host.usageLimits.syncAntigravityIdentity(slot).catch(() => null)
    if (!sync || this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) {
      return
    }
    if (sync.accountSwitched) {
      await this.host.usageLimits.releaseAfterAntigravitySwitch(slot)
      if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
      if (
        slot.signIn !== 'required' &&
        this.host.usageLimits.hasLimits(slot.id) &&
        !this.host.usageLimits.antigravityHasNoPlan(slot, sync.method)
      ) {
        await this.host.usageLimits
          .refreshLimits(slot.id, { force: false, skipCooldown: true })
          .catch(() => {})
      }
    }
  }

  private async onCodebuddyAuthChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    const sync = await this.host.syncCodebuddyLocalCredentials(slot).catch(() => null)
    if (!sync || this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) {
      return
    }
    if (sync.renewed && !sync.usesEnvKey && this.host.usageLimits.hasLimits(slot.id)) {
      await this.host.usageLimits
        .refreshLimits(slot.id, { force: false, skipCooldown: true })
        .catch(() => {})
    }
  }

  private async onCursorAuthChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    const epochBefore = slot.accountEpoch
    const signIn = await this.host.usageLimits.readCursorSignIn(slot).catch(() => null)
    if (
      !signIn ||
      this.host.stopped() ||
      !this.host.has(slot.id) ||
      this.host.isDisabled(slot.id)
    ) {
      return
    }
    if (
      slot.accountEpoch !== epochBefore &&
      slot.signIn !== 'required' &&
      this.host.usageLimits.hasLimits(slot.id)
    ) {
      await this.host.usageLimits
        .refreshLimits(slot.id, { force: false, skipCooldown: true })
        .catch(() => {})
    }
  }

  private async onHermesConfigChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    if (slot.runtime && liveSessionCount(slot, this.host.hooks()) === 0) {
      await this.host.stopProcess(slot)
    }
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    if (slot.signIn === 'required') return
    if (!slot.runtime && !this.host.hooks().optionsKnown(slot.id)) return
    await this.host.readOptions(slot.id)
  }

  private async onZCodeProviderConfigChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    await this.host.readZCodeSignIn(slot).catch(() => {})
    if ((slot.signIn as string) === 'required') return
    if (!slot.runtime && !this.host.hooks().optionsKnown(slot.id)) return
    await this.host.readOptions(slot.id)
  }

  clearOpenCodeRuntimeState(slot: Slot): void {
    slot.openCodeRuntimeFingerprint = null
    slot.openCodeRuntimeProjectFingerprints.clear()
    slot.openCodeRestartPending = false
    slot.openCodeProbedFingerprint = null
  }

  clearCodexRuntimeState(slot: Slot): void {
    slot.codexRuntimeFingerprint = null
    slot.codexRuntimeAuthKey = null
    slot.codexRuntimeAuthCredHash = null
    slot.codexRestartPending = false
    slot.codexProbedFingerprint = null
  }

  clearClaudeRuntimeState(slot: Slot): void {
    slot.claudeRuntimeFingerprint = null
    slot.claudeRuntimeConfigDir = null
    slot.claudeRuntimeProjectFingerprints.clear()
    slot.claudeRefreshPending = false
    slot.claudeRestartPending = false
    slot.claudeProbedFingerprint = null
  }

  openCodeHome(env: Env): string {
    if (this.host.deps.homeDir) return this.host.deps.homeDir
    const homeVar = this.host.deps.platform === 'win32' ? 'USERPROFILE' : 'HOME'
    return getEnv(env, homeVar, this.host.deps.platform)?.trim() || os.homedir()
  }

  openCodeEnv(slot: Slot): Env {
    const base = this.host.startEnv(slot)
    const detection = slot.h.detection
    const specEnv =
      slot.launchSpec?.env ?? (detection?.state === 'available' ? detection.spec?.env : undefined)
    return specEnv ? { ...base, ...specEnv } : base
  }

  async canStartOpenCodeForRefresh(slot: Slot): Promise<boolean> {
    if (this.host.stopped() || this.host.isDisabled(slot.id) || slot.signIn === 'required')
      return false
    if (slot.state === 'failed') return false
    if (slot.h.detection === null) await this.host.detectAll()
    return slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
  }

  private invalidateOpenCodeOffers(connection: AgentConnection, folder?: string): void {
    if (connection instanceof OpenCodeFolders) {
      connection.invalidateOffers(folder)
    }
  }

  async inspectOpenCodeConfig(slot: Slot, folder?: string): Promise<OpenCodeConfigCheck> {
    const env = this.openCodeEnv(slot)
    const platform = this.host.deps.platform
    const user = await fingerprintOpenCodeUserConfig({
      getEnv: (name) => getEnv(env, name, platform),
      home: this.openCodeHome(env),
      platform,
    })
    const projectFolder =
      folder && !samePath(folder, this.host.deps.reportsDir, platform) ? folder : null
    const folderKey = projectFolder ? pathKey(projectFolder, platform) : null
    const project = projectFolder
      ? await fingerprintOpenCodeProjectConfig(projectFolder, platform)
      : null
    const projectFp = project?.exists ? project.fingerprint : null
    const meta = this.host.hooks().optionsMeta?.(slot.id) ?? null

    let userOptionsChanged = false
    if (slot.openCodeOptionsFingerprint !== null) {
      userOptionsChanged = user.fingerprint !== slot.openCodeOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        userOptionsChanged = user.fingerprint !== meta.configFingerprint
        if (!userOptionsChanged) slot.openCodeOptionsFingerprint = user.fingerprint
      } else if (meta.observedAt > 0) {
        userOptionsChanged = user.exists && user.latestMtimeMs > meta.observedAt
        if (!userOptionsChanged) {
          slot.openCodeOptionsFingerprint = user.fingerprint
          this.host.hooks().optionsFingerprintSeen?.(slot.id, user.fingerprint)
        }
      } else {
        slot.openCodeOptionsFingerprint = user.fingerprint
      }
    } else if (this.host.hooks().optionsKnown(slot.id)) {
      slot.openCodeOptionsFingerprint = user.fingerprint
    }

    let projectOptionsChanged = false
    if (folderKey !== null) {
      if (slot.openCodeProjectFingerprints.has(folderKey)) {
        projectOptionsChanged = slot.openCodeProjectFingerprints.get(folderKey) !== projectFp
      } else if (
        project?.exists &&
        meta &&
        meta.observedAt > 0 &&
        project.latestMtimeMs > meta.observedAt
      ) {
        projectOptionsChanged = true
      } else {
        slot.openCodeProjectFingerprints.set(folderKey, projectFp)
      }
    }

    let runtimeStale = false
    if (slot.runtime) {
      const userRuntimeChanged =
        slot.openCodeRuntimeFingerprint !== null &&
        user.fingerprint !== slot.openCodeRuntimeFingerprint
      const projectRuntimeChanged =
        folderKey !== null &&
        slot.openCodeRuntimeProjectFingerprints.has(folderKey) &&
        slot.openCodeRuntimeProjectFingerprints.get(folderKey) !== projectFp
      runtimeStale =
        slot.openCodeRestartPending ||
        slot.openCodeOptionsDirty ||
        userRuntimeChanged ||
        projectRuntimeChanged
    }

    const stale =
      userOptionsChanged || projectOptionsChanged || runtimeStale || slot.openCodeOptionsDirty
    const list = await this.lists.check(slot)
    const probeKey = `${user.fingerprint}:${folderKey ?? ''}:${projectFp ?? ''}:${list.program ?? ''}`
    return {
      user,
      project,
      folderKey,
      projectFp,
      userOptionsChanged,
      projectOptionsChanged,
      runtimeStale,
      stale,
      probeKey,
      list,
      needsRead: stale || list.stale,
    }
  }

  async reconcileOpenCodeRuntime(
    slot: Slot,
    folder: string | undefined,
    check: OpenCodeConfigCheck,
  ): Promise<void> {
    if (!slot.runtime || (!check.runtimeStale && !check.list.oldProcess)) return
    const activeCount = activeSessionCount(slot, this.host.hooks())
    if (activeCount === 0) {
      if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
        await this.host.hooks().dropPrepared?.(slot.id)
      }
      if (liveSessionCount(slot, this.host.hooks()) === 0) {
        await this.host.stopProcess(slot)
        return
      }
    }
    // Active user sessions are running: never disrupt them; invalidate offer caches and defer
    // the runtime restart until all live sessions finish.
    slot.openCodeRestartPending = true
    if (slot.runtime) this.invalidateOpenCodeOffers(slot.runtime.connection, folder)
  }

  recordOpenCodeOptionsObserved(
    slot: Slot,
    folder: string | undefined,
    check: OpenCodeConfigCheck | null,
  ): void {
    if (slot.def.id !== 'opencode') return
    if (check && slot.openCodeRestartPending) {
      slot.openCodeProbedFingerprint = check.probeKey
      return
    }
    const observedUserFp = slot.openCodeRuntimeFingerprint ?? check?.user.fingerprint ?? null
    if (observedUserFp !== null) {
      slot.openCodeOptionsFingerprint = observedUserFp
      this.host.hooks().optionsFingerprintSeen?.(slot.id, observedUserFp)
    }
    if (check && check.folderKey !== null) {
      slot.openCodeProjectFingerprints.set(check.folderKey, check.projectFp)
      if (slot.runtime) {
        slot.openCodeRuntimeProjectFingerprints.set(check.folderKey, check.projectFp)
      }
    } else if (folder && !samePath(folder, this.host.deps.reportsDir, this.host.deps.platform)) {
      const folderKey = pathKey(folder, this.host.deps.platform)
      void fingerprintOpenCodeProjectConfig(folder, this.host.deps.platform).then((snap) => {
        const projectFp = snap.exists ? snap.fingerprint : null
        slot.openCodeProjectFingerprints.set(folderKey, projectFp)
        if (slot.runtime) slot.openCodeRuntimeProjectFingerprints.set(folderKey, projectFp)
      })
    }
    slot.openCodeOptionsDirty = false
    slot.openCodeProbedFingerprint = null
    if (check) this.lists.observed(slot, check.list)
  }

  scheduleOpenCodePendingFlush(slot: Slot): void {
    if (slot.openCodeIdleFlush || this.host.stopped()) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.openCodeIdleFlush = Promise.resolve().then(async () => {
      try {
        if (this.host.stopped() || !slot.openCodeRestartPending) return
        if (liveSessionCount(slot, this.host.hooks()) > 0) return
        slot.openCodeOptionsDirty = true
        if (slot.runtime) await this.host.stopProcess(slot)
        if (this.host.stopped() || this.host.isDisabled(slot.id) || slot.signIn === 'required')
          return
        if (liveSessionCount(slot, this.host.hooks()) > 0) return
        if (this.host.hooks().optionsKnown(slot.id) || slot.openCodeOptionsDirty) {
          await this.host.readOptions(slot.id)
        }
      } catch (err) {
        this.host.deps.diagnostics.log('warn', `${slot.name}: pending flush failed: ${String(err)}`)
      } finally {
        slot.openCodeIdleFlush = null
      }
    })
  }

  async inspectCodexConfig(slot: Slot): Promise<CodexConfigCheck> {
    const env = this.openCodeEnv(slot)
    const home = this.openCodeHome(env)
    const codexHome = this.host.codexHome(slot, env)
    const opts = {
      platform: this.host.deps.platform,
      home,
      codexHome,
    }
    const [snapshot, auth] = await Promise.all([
      fingerprintCodexCatalog(env, opts),
      readCodexLocalAuth(env, opts),
    ])
    const meta = this.host.hooks().optionsMeta?.(slot.id) ?? null

    let optionsChanged = false
    if (slot.codexOptionsFingerprint !== null) {
      optionsChanged = snapshot.fingerprint !== slot.codexOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        optionsChanged = snapshot.fingerprint !== meta.configFingerprint
        if (!optionsChanged) slot.codexOptionsFingerprint = snapshot.fingerprint
      } else if (meta.observedAt > 0) {
        optionsChanged = snapshot.exists && snapshot.latestMtimeMs > meta.observedAt
        if (!optionsChanged) {
          slot.codexOptionsFingerprint = snapshot.fingerprint
          this.host.hooks().optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
        }
      } else {
        slot.codexOptionsFingerprint = snapshot.fingerprint
      }
    } else if (this.host.hooks().optionsKnown(slot.id)) {
      slot.codexOptionsFingerprint = snapshot.fingerprint
    }

    let configRuntimeChanged = false
    let authRuntimeChanged = false
    let runtimeStale = false
    if (slot.runtime) {
      configRuntimeChanged =
        slot.codexRuntimeFingerprint !== null &&
        snapshot.fingerprint !== slot.codexRuntimeFingerprint
      const authIdentityChanged =
        auth.authKey !== null &&
        slot.codexRuntimeAuthKey !== null &&
        auth.authKey !== slot.codexRuntimeAuthKey
      const authCredentialRenewed =
        (slot.credentialExpired || slot.signIn === 'required') &&
        auth.credentialHash !== null &&
        auth.credentialHash !== slot.codexRuntimeAuthCredHash
      authRuntimeChanged = authIdentityChanged || authCredentialRenewed
      runtimeStale =
        slot.codexRestartPending ||
        slot.codexOptionsDirty ||
        configRuntimeChanged ||
        authRuntimeChanged
    }

    const stale = optionsChanged || runtimeStale || slot.codexOptionsDirty
    const list = await this.lists.check(slot)
    return {
      snapshot,
      auth,
      authRuntimeChanged,
      configRuntimeChanged,
      optionsChanged,
      runtimeStale,
      stale,
      probeKey: `${snapshot.fingerprint}:${auth.authKey ?? ''}:${list.program ?? ''}`,
      list,
      needsRead: stale || list.stale,
    }
  }

  /**
   * Applies a proxy change for `slot` without interrupting running turns: drops prepared sessions,
   * releases idle sessions and stops an idle process now, or defers process recycling until all
   * busy turns finish.
   */
  async reconcileProxyRuntime(slot: Slot): Promise<void> {
    if (this.host.hooks().liveSessions(slot.id) > 0) {
      await this.host.hooks().accountChanged(slot.id)
    }
    if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
      await this.host.hooks().dropPrepared?.(slot.id)
    }
    if (!slot.runtime) {
      slot.proxyRestartPending = false
      return
    }
    if (liveSessionCount(slot, this.host.hooks()) === 0) {
      slot.proxyRestartPending = false
      await this.host.stopProcess(slot)
      return
    }
    slot.proxyRestartPending = true
  }

  /** Recycles idle processes (and defers busy ones) whose effective proxy changed in settings. */
  async reconcileSettingsProxyChanges(
    previous: HostSettings,
    next: HostSettings,
    skip: ReadonlySet<AgentId>,
  ): Promise<void> {
    const affected = [...this.host.slots.values()].filter((slot) => {
      if (skip.has(slot.id) || this.host.isDisabled(slot.id)) return false
      const before = resolveEffectiveAgentProxy(previous.proxy, previous.agentProxies?.[slot.id])
      const after = resolveEffectiveAgentProxy(next.proxy, next.agentProxies?.[slot.id])
      return !sameEffectiveAgentProxy(before, after)
    })
    await Promise.all(affected.map((slot) => this.reconcileProxyRuntime(slot)))
  }

  /** Recycles idle processes (and defers busy ones) that follow the OS system proxy after a change. */
  async reconcileSystemProxyChange(): Promise<void> {
    if (this.host.stopped()) return
    const affected = [...this.host.slots.values()].filter(
      (slot) =>
        !this.host.isDisabled(slot.id) &&
        slot.runtime !== null &&
        this.host.deps.env.followsSystemProxy(slot.id),
    )
    await Promise.all(affected.map((slot) => this.reconcileProxyRuntime(slot)))
  }

  /**
   * Before reusing an idle process that follows the OS system proxy, checks whether the system
   * proxy changed (e.g. VPN connected or disconnected) and recycles the stale process if so.
   */
  async checkSystemProxyBeforeReuse(slot: Slot): Promise<boolean> {
    if (
      !slot.runtime ||
      this.host.stopped() ||
      !this.host.deps.env.followsSystemProxy(slot.id) ||
      liveSessionCount(slot, this.host.hooks()) > 0
    ) {
      return false
    }
    const changed = await this.host.deps.env.refreshSystemProxy()
    if (!changed || !slot.runtime) return !slot.runtime
    await this.reconcileProxyRuntime(slot)
    return !slot.runtime
  }

  scheduleProxyPendingFlush(slot: Slot): void {
    if (slot.proxyIdleFlush || this.host.stopped()) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.proxyIdleFlush = Promise.resolve().then(async () => {
      try {
        if (this.host.stopped() || !slot.proxyRestartPending) return
        if (busySessionCount(slot, this.host.hooks()) > 0) return
        if (this.host.hooks().liveSessions(slot.id) > 0) {
          await this.host.hooks().accountChanged(slot.id)
        }
        if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
          await this.host.hooks().dropPrepared?.(slot.id)
        }
        if (liveSessionCount(slot, this.host.hooks()) > 0) return
        slot.proxyRestartPending = false
        if (slot.runtime) await this.host.stopProcess(slot)
      } finally {
        slot.proxyIdleFlush = null
      }
    })
  }

  async reconcileCodexRuntime(
    slot: Slot,
    check: CodexConfigCheck,
    options?: { ignoreHidden?: boolean },
  ): Promise<void> {
    if (!slot.runtime || (!check.runtimeStale && !check.list.oldProcess)) return
    // Sign-in refreshes ignore hidden sessions because they run on the old credentials and must
    // not keep the stale app-server alive; config refreshes still wait for hidden sessions.
    const busyCount = options?.ignoreHidden
      ? (this.host.hooks().busySessions ?? this.host.hooks().liveSessions)(slot.id)
      : busySessionCount(slot, this.host.hooks())
    if (busyCount === 0) {
      // 无正在执行的回合/审批/后台任务：优雅释放空闲会话与 prepared 草稿后停止旧 app-server，
      // 以便拉起新进程加载最新的 model_catalog_json。
      if (this.host.hooks().liveSessions(slot.id) > 0) {
        await this.host.hooks().accountChanged(slot.id)
      }
      if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
        await this.host.hooks().dropPrepared?.(slot.id)
      }
      const liveCount = options?.ignoreHidden
        ? this.host.hooks().liveSessions(slot.id)
        : liveSessionCount(slot, this.host.hooks())
      if (liveCount === 0) {
        await this.host.stopProcess(slot)
        return
      }
    }
    // 仍有忙碌会话：绝不打断正在进行的对话，待其全部空闲后再自动重启并刷新模型列表。
    slot.codexRestartPending = true
  }

  recordCodexOptionsObserved(slot: Slot, check: CodexConfigCheck | null): void {
    if (slot.def.id !== 'codex') return
    if (check && slot.codexRestartPending) {
      slot.codexProbedFingerprint = check.probeKey
      return
    }
    const observedFp = slot.codexRuntimeFingerprint ?? check?.snapshot.fingerprint ?? null
    if (observedFp !== null) {
      slot.codexOptionsFingerprint = observedFp
      this.host.hooks().optionsFingerprintSeen?.(slot.id, observedFp)
    }
    slot.codexOptionsDirty = false
    slot.codexProbedFingerprint = null
    if (check) this.lists.observed(slot, check.list)
  }

  scheduleCodexPendingFlush(slot: Slot): void {
    if (slot.codexIdleFlush || this.host.stopped()) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.codexIdleFlush = Promise.resolve().then(async () => {
      try {
        if (this.host.stopped() || !slot.codexRestartPending) return
        if (busySessionCount(slot, this.host.hooks()) > 0) return
        if (this.host.hooks().liveSessions(slot.id) > 0) {
          await this.host.hooks().accountChanged(slot.id)
        }
        if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
          await this.host.hooks().dropPrepared?.(slot.id)
        }
        if (liveSessionCount(slot, this.host.hooks()) > 0) return
        const wasRequired = slot.signIn === 'required'
        const needsAccountOrLimits = wasRequired || slot.limitsPending || runsOnOldAccount(slot)
        if (!needsAccountOrLimits) slot.codexOptionsDirty = true
        if (slot.runtime) await this.host.stopProcess(slot)
        if (this.host.stopped() || this.host.isDisabled(slot.id)) return
        if (needsAccountOrLimits) {
          const sync = await this.host.syncCodexLocalAccount(slot, {
            reconcileRuntime: false,
            skipAutoLimitsRefresh: true,
          })
          if (this.host.stopped() || this.host.isDisabled(slot.id)) return
          if (sync.gateway === null && slot.account?.kind !== 'api_key') {
            // The process that reported the old auth state is gone; start fresh to verify auth
            // and immediately load the switched account's plan limits.
            if (wasRequired || slot.account === null || slot.account.kind === 'none') {
              await this.host.ensureReady(slot.id).catch(() => {})
            }
            if (
              !this.host.stopped() &&
              !this.host.isDisabled(slot.id) &&
              slot.signIn !== 'required' &&
              slot.account?.kind === 'account' &&
              this.host.usageLimits.hasLimits(slot.id)
            ) {
              await this.host.usageLimits
                .refreshLimits(slot.id, { force: false, skipCooldown: true, probePlan: false })
                .catch(() => {})
            }
          }
        }
        if (this.host.stopped() || slot.signIn === 'required') return
        if (liveSessionCount(slot, this.host.hooks()) > 0) return
        if (this.host.hooks().optionsKnown(slot.id) || slot.codexOptionsDirty) {
          await this.host.readOptions(slot.id)
        }
      } finally {
        slot.codexIdleFlush = null
      }
    })
  }

  /** 检查 Claude Code（含附加配置账号）的用户级与可选项目级 settings*.json 指纹是否失效。 */
  async inspectClaudeConfig(slot: Slot, folder?: string): Promise<ClaudeConfigCheck> {
    const env = this.openCodeEnv(slot)
    const platform = this.host.deps.platform
    const user = await fingerprintClaudeUserConfig({
      getEnv: (name) => getEnv(env, name, platform),
      home: this.openCodeHome(env),
      platform,
      chosen: this.host.chosenFolder(slot),
    })
    const projectFolder =
      folder && !samePath(folder, this.host.deps.reportsDir, platform) ? folder : null
    const folderKey = projectFolder ? pathKey(projectFolder, platform) : null
    const project = projectFolder
      ? await fingerprintClaudeProjectConfig(projectFolder, platform)
      : null
    const projectFp = project?.exists ? project.fingerprint : null
    const meta = this.host.hooks().optionsMeta?.(slot.id) ?? null

    let userOptionsChanged = false
    if (slot.claudeOptionsFingerprint !== null) {
      userOptionsChanged = user.fingerprint !== slot.claudeOptionsFingerprint
    } else if (meta) {
      if (meta.configFingerprint !== null) {
        userOptionsChanged = user.fingerprint !== meta.configFingerprint
        if (!userOptionsChanged) slot.claudeOptionsFingerprint = user.fingerprint
      } else if (meta.observedAt > 0) {
        // 首次升级尚无持久化指纹：以 mtime > observedAt 兼容判断是否已变更，未变更则补写指纹基线避免无谓冷启。
        userOptionsChanged = user.exists && user.latestMtimeMs > meta.observedAt
        if (!userOptionsChanged) {
          slot.claudeOptionsFingerprint = user.fingerprint
          this.host.hooks().optionsFingerprintSeen?.(slot.id, user.fingerprint)
        }
      } else {
        slot.claudeOptionsFingerprint = user.fingerprint
      }
    } else if (this.host.hooks().optionsKnown(slot.id)) {
      slot.claudeOptionsFingerprint = user.fingerprint
    }

    let projectOptionsChanged = false
    if (folderKey !== null) {
      if (slot.claudeProjectFingerprints.has(folderKey)) {
        projectOptionsChanged = slot.claudeProjectFingerprints.get(folderKey) !== projectFp
      } else if (
        project?.exists &&
        meta &&
        meta.observedAt > 0 &&
        project.latestMtimeMs > meta.observedAt
      ) {
        projectOptionsChanged = true
      } else {
        slot.claudeProjectFingerprints.set(folderKey, projectFp)
      }
    }

    let runtimeConfigDirChanged = false
    let runtimeStale = false
    if (slot.runtime) {
      runtimeConfigDirChanged =
        slot.claudeRuntimeConfigDir !== null &&
        !samePath(user.configDir, slot.claudeRuntimeConfigDir, platform)
      const userRuntimeChanged =
        slot.claudeRuntimeFingerprint !== null && user.fingerprint !== slot.claudeRuntimeFingerprint
      const projectRuntimeChanged =
        folderKey !== null &&
        slot.claudeRuntimeProjectFingerprints.has(folderKey) &&
        slot.claudeRuntimeProjectFingerprints.get(folderKey) !== projectFp
      runtimeStale =
        slot.claudeRefreshPending ||
        slot.claudeRestartPending ||
        slot.claudeOptionsDirty ||
        runtimeConfigDirChanged ||
        userRuntimeChanged ||
        projectRuntimeChanged
    }

    const stale =
      userOptionsChanged || projectOptionsChanged || runtimeStale || slot.claudeOptionsDirty
    const list = await this.lists.check(slot)
    const probeKey = `${user.fingerprint}:${folderKey ?? ''}:${projectFp ?? ''}:${list.program ?? ''}`
    return {
      user,
      project,
      folderKey,
      projectFp,
      userOptionsChanged,
      projectOptionsChanged,
      runtimeConfigDirChanged,
      runtimeStale,
      stale,
      probeKey,
      list,
      needsRead: stale || list.stale,
    }
  }

  /**
   * 对齐运行中的 Claude Code 连接：
   * - 无活跃会话时先清理预备草稿并停止旧连接，以便拉起干净实例；
   * - 有空闲会话时保留会话不打断，仅清理多余预备草稿（配置目录本身变更时延后重启）；
   * - 有忙碌会话时绝不打断进行中的回合，延后至空闲后刷新。
   */
  async reconcileClaudeRuntime(slot: Slot, check: ClaudeConfigCheck): Promise<void> {
    if (!slot.runtime || !check.runtimeStale) return
    const busyCount = busySessionCount(slot, this.host.hooks())
    const activeCount = activeSessionCount(slot, this.host.hooks())
    if (busyCount > 0) {
      slot.claudeRefreshPending = true
      if (check.runtimeConfigDirChanged) slot.claudeRestartPending = true
      return
    }
    if (activeCount === 0) {
      if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
        await this.host.hooks().dropPrepared?.(slot.id)
      }
      if (liveSessionCount(slot, this.host.hooks()) === 0) {
        await this.host.stopProcess(slot)
        return
      }
    } else if (
      this.host.hooks().liveSessions(slot.id) >
        (this.host.hooks().activeSessions ?? this.host.hooks().liveSessions)(slot.id) &&
      this.host.hooks().dropPrepared
    ) {
      // 保留已打开的用户空闲会话，仅丢弃基于旧配置创建的未采用预备草稿。
      await this.host.hooks().dropPrepared?.(slot.id)
    }
    if (check.runtimeConfigDirChanged) {
      slot.claudeRestartPending = true
    }
  }

  /** 将已成功观测到的 Claude Code 选项对应的配置指纹同步到内存与 agent-options.json。 */
  recordClaudeOptionsObserved(
    slot: Slot,
    folder: string | undefined,
    check: ClaudeConfigCheck | null,
  ): void {
    if (slot.def.id !== 'claude-code') return
    if (
      check &&
      (slot.claudeRestartPending ||
        (slot.claudeRefreshPending && busySessionCount(slot, this.host.hooks()) > 0))
    ) {
      slot.claudeProbedFingerprint = check.probeKey
      return
    }
    const observedUserFp = check?.user.fingerprint ?? slot.claudeRuntimeFingerprint ?? null
    if (observedUserFp !== null) {
      slot.claudeOptionsFingerprint = observedUserFp
      if (slot.runtime) slot.claudeRuntimeFingerprint = observedUserFp
      this.host.hooks().optionsFingerprintSeen?.(slot.id, observedUserFp)
    }
    if (check && check.folderKey !== null) {
      slot.claudeProjectFingerprints.set(check.folderKey, check.projectFp)
      if (slot.runtime) {
        slot.claudeRuntimeProjectFingerprints.set(check.folderKey, check.projectFp)
      }
    } else if (folder && !samePath(folder, this.host.deps.reportsDir, this.host.deps.platform)) {
      const folderKey = pathKey(folder, this.host.deps.platform)
      void fingerprintClaudeProjectConfig(folder, this.host.deps.platform).then((snap) => {
        const projectFp = snap.exists ? snap.fingerprint : null
        slot.claudeProjectFingerprints.set(folderKey, projectFp)
        if (slot.runtime) slot.claudeRuntimeProjectFingerprints.set(folderKey, projectFp)
      })
    }
    slot.claudeRefreshPending = false
    slot.claudeOptionsDirty = false
    slot.claudeProbedFingerprint = null
    if (check) this.lists.observed(slot, check.list)
  }

  /** 忙碌会话归零（或需要重启时活跃会话归零）后自动补刷 Claude Code 模型列表。 */
  scheduleClaudePendingFlush(slot: Slot): void {
    if (slot.claudeIdleFlush || this.host.stopped()) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.claudeIdleFlush = Promise.resolve().then(async () => {
      try {
        if (this.host.stopped() || (!slot.claudeRefreshPending && !slot.claudeRestartPending))
          return
        const busyCount = busySessionCount(slot, this.host.hooks())
        if (busyCount > 0) return
        const activeCount = activeSessionCount(slot, this.host.hooks())
        if (slot.claudeRestartPending) {
          if (activeCount > 0) return
          if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
            await this.host.hooks().dropPrepared?.(slot.id)
          }
          if (liveSessionCount(slot, this.host.hooks()) > 0) return
          if (slot.runtime) await this.host.stopProcess(slot)
          slot.claudeRestartPending = false
          slot.claudeRefreshPending = false
          slot.claudeProbedFingerprint = null
          slot.claudeOptionsDirty = true
        } else {
          if (activeCount === 0) {
            if (this.host.hooks().liveSessions(slot.id) > 0 && this.host.hooks().dropPrepared) {
              await this.host.hooks().dropPrepared?.(slot.id)
            }
            if (liveSessionCount(slot, this.host.hooks()) === 0 && slot.runtime) {
              await this.host.stopProcess(slot)
            }
          }
          slot.claudeRefreshPending = false
          slot.claudeProbedFingerprint = null
          slot.claudeOptionsDirty = true
        }
        if (
          this.host.stopped() ||
          !this.host.has(slot.id) ||
          this.host.isDisabled(slot.id) ||
          slot.signIn === 'required'
        ) {
          return
        }
        if (busySessionCount(slot, this.host.hooks()) > 0) {
          slot.claudeRefreshPending = true
          return
        }
        if (this.host.hooks().optionsKnown(slot.id) || slot.claudeOptionsDirty) {
          await this.host.readOptions(slot.id)
        }
      } catch (err) {
        this.host.deps.diagnostics.log('warn', `${slot.name}: pending flush failed: ${String(err)}`)
      } finally {
        slot.claudeIdleFlush = null
        if (
          !this.host.stopped() &&
          slot.runtime &&
          liveSessionCount(slot, this.host.hooks()) === 0 &&
          busySessionCount(slot, this.host.hooks()) === 0 &&
          !slot.claudeRefreshPending &&
          !slot.claudeRestartPending &&
          !slot.idleTimer
        ) {
          this.host.sessionsChanged(slot.id)
        }
      }
    })
  }
}
