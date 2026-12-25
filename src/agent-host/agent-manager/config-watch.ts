import { realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { antigravityLimitsExpectMultipleModels } from '../vendor-usage/antigravity'
import { fingerprintHermesConfig } from '../acp/hermes-config'
import { validAgyModelChoices } from '../acp/agy-model'
import type { OptionsRefresh } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { fingerprintZCodeProviderConfig, zcodeProviderConfigFile } from '../zcode/credentials'
import {
  fingerprintClaudeProjectConfig,
  fingerprintClaudeUserConfig,
} from '../claude/config-fingerprint'
import { fingerprintCodexCatalog } from '../codex/originator'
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
  ClaudeConfigCheck,
  GenericOptionsCheck,
} from './slot'
import type { AgentTimings, AgentSessionHooks, AgentManagerDeps, AgentRuntime } from './deps'
import { activeSessionCount, busySessionCount, liveSessionCount } from './hidden-activity'
import { CursorModels } from './cursor-models'
import { ModelLists, retryWait } from './model-lists'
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
  usesGenericOptionsFreshness(slot: Slot): boolean
  refreshProviders(slot: Slot, force: boolean): Promise<void>
  chosenFolder(slot: Slot): string | null
  readZCodeSignIn(slot: Slot): Promise<void>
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
    if (!this.host.usesGenericOptionsFreshness(slot)) {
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
    if (!this.host.usesGenericOptionsFreshness(slot)) return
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
    if (slot.def.id === 'cursor') {
      if (!this.host.hooks().optionsKnown(agentId)) return false
      if (slot.h.detection === null) await this.host.detectAll()
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
      return await this.cursor.due(slot)
    }
    if (slot.def.id === 'hermes') {
      return await this.host.usageLimits.hasStaleHermesConfig(slot)
    }
    if (slot.def.id === 'zcode') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.host.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
      }
      const check = await this.host.usageLimits.inspectZCodeConfig(slot)
      return check.stale
    }
    if (this.host.usesGenericOptionsFreshness(slot)) {
      const check = await this.inspectGenericOptions(slot)
      return check.stale
    }
    if (slot.def.id === 'claude-code') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.host.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!this.host.hooks().optionsKnown(agentId) && !slot.claudeOptionsDirty) return false
      }
      const check = await this.inspectClaudeConfig(slot, folder)
      if (!check.needsRead) return false
      const busyCount = busySessionCount(slot, this.host.hooks())
      if (slot.runtime && busyCount > 0 && slot.claudeProbedFingerprint === check.probeKey) {
        return false
      }
      const activeCount = activeSessionCount(slot, this.host.hooks())
      if (
        slot.runtime &&
        check.runtimeConfigDirChanged &&
        activeCount > 0 &&
        slot.claudeProbedFingerprint === check.probeKey
      ) {
        return false
      }
      return true
    }
    if (slot.def.id === 'codex') {
      if (!slot.runtime) {
        if (slot.h.detection === null) await this.host.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!this.host.hooks().optionsKnown(agentId) && !slot.codexOptionsDirty) return false
      }
      const check = await this.inspectCodexConfig(slot)
      if (!check.needsRead) return false
      const busyCount = busySessionCount(slot, this.host.hooks())
      if (slot.runtime && busyCount > 0 && slot.codexProbedFingerprint === check.probeKey) {
        return false
      }
      return true
    }
    if (!slot.runtime) {
      if (slot.h.detection === null) await this.host.detectAll()
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
      if (!this.host.hooks().optionsKnown(agentId) && !slot.openCodeOptionsDirty) return false
    }
    const check = await this.inspectOpenCodeConfig(slot, folder)
    if (!check.needsRead) return false
    const activeCount = activeSessionCount(slot, this.host.hooks())
    if (slot.runtime && activeCount > 0 && slot.openCodeProbedFingerprint === check.probeKey) {
      return false
    }
    return true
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
    if (slot.agyOptionsRefreshPending || slot.codexRestartPending || slot.openCodeRestartPending) {
      return 'later'
    }
    if ((meta()?.observedAt ?? 0) > before) return 'read'
    if (slot.def.id === 'cursor' && this.cursor.comparedSince(slot, asked)) return 'read'
    // These name their models in a file, which was looked at and has not changed.
    const inFile = slot.def.id === 'hermes' || slot.def.id === 'zcode'
    return inFile && this.host.hooks().optionsKnown(agentId) ? 'read' : 'unread'
  }

  /**
   * Triggers non-blocking option refreshes for slots with changed external configs or stale cached
   * model lists. Agents that have to start for it take turns, a few at a time.
   */
  async refreshStaleConfigOptions(): Promise<void> {
    if (this.host.stopped()) return
    for (const slot of this.host.slots.values()) {
      if (!this.host.has(slot.id)) continue
      if (slot.optionsRun || slot.firstOptionsRun || this.staleSlots.has(slot)) continue
      const isGeneric = this.host.usesGenericOptionsFreshness(slot)
      if (isGeneric) {
        const busyCount = busySessionCount(slot, this.host.hooks())
        if (busyCount > 0) continue
      }
      if (!(await this.hasStaleConfigOptions(slot.id))) continue
      if (isGeneric || !slot.runtime) {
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
    if (
      !slot ||
      (slot.def.id !== 'opencode' && slot.def.id !== 'codex' && slot.def.id !== 'claude-code')
    ) {
      return false
    }
    if (
      !this.host.has(agentId) ||
      this.host.stopped() ||
      this.host.isDisabled(agentId) ||
      slot.signIn === 'required'
    ) {
      return false
    }
    if (slot.def.id === 'claude-code') {
      const check = await this.inspectClaudeConfig(slot, folder)
      if (!check.stale) return false
      await this.reconcileClaudeRuntime(slot, check)
      return true
    }
    if (slot.def.id === 'codex') {
      const check = await this.inspectCodexConfig(slot)
      await this.reconcileCodexRuntime(slot, check)
      return check.stale
    }
    const check = await this.inspectOpenCodeConfig(slot, folder)
    await this.reconcileOpenCodeRuntime(slot, folder, check)
    return check.stale
  }

  /** 在观测到最新会话选项后记录当前外部配置指纹，并持久化到 agent-options.json。 */
  async noteOptionsObserved(agentId: AgentId, folder?: string): Promise<void> {
    const slot = this.host.slots.get(agentId)
    if (!slot) return
    if (slot.def.id === 'cursor') {
      this.lists.observed(slot, await this.lists.check(slot))
      return
    }
    if (this.host.usesGenericOptionsFreshness(slot)) {
      const hasModel = this.host.hooks().optionsMeta?.(slot.id)?.hasModelOption !== false
      await this.recordGenericOptionsObserved(slot, null, hasModel)
      return
    }
    if (slot.def.id === 'hermes') {
      const fingerprint = await fingerprintHermesConfig(
        this.host.usageLimits.hermesConfigOptions(slot),
      )
      slot.hermesConfigFingerprint = fingerprint
      this.host.hooks().optionsFingerprintSeen?.(slot.id, fingerprint)
      return
    }
    if (slot.def.id === 'zcode') {
      const snapshot = await fingerprintZCodeProviderConfig(
        this.host.usageLimits.zcodeConfigContext(slot),
      )
      slot.zcodeConfigFingerprint = snapshot.fingerprint
      this.host.hooks().optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
      return
    }
    if (slot.def.id === 'claude-code') {
      const check = await this.inspectClaudeConfig(slot, folder)
      if (slot.claudeRestartPending || (slot.runtime && check.runtimeConfigDirChanged)) {
        slot.claudeRestartPending = true
        slot.claudeProbedFingerprint = check.probeKey
        return
      }
      this.recordClaudeOptionsObserved(slot, folder, check)
      return
    }
    if (slot.def.id === 'codex') {
      const check = await this.inspectCodexConfig(slot)
      if (slot.codexRestartPending || (slot.runtime && check.runtimeStale)) {
        slot.codexRestartPending = true
        slot.codexProbedFingerprint = check.probeKey
        return
      }
      this.recordCodexOptionsObserved(slot, check)
      return
    }
    const check = await this.inspectOpenCodeConfig(slot, folder)
    if (slot.openCodeRestartPending || (slot.runtime && check.runtimeStale)) {
      slot.openCodeRestartPending = true
      slot.openCodeProbedFingerprint = check.probeKey
      return
    }
    this.recordOpenCodeOptionsObserved(slot, folder, check)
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
        const file = zcodeProviderConfigFile(ctx.env, ctx.home, ctx.platform)
        const p = ctx.platform === 'win32' ? path.win32 : path.posix
        const unwatch = watchSettings(
          [{ dir: p.dirname(file), names: [p.basename(file)] }],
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

  private async onZCodeProviderConfigChanged(slot: Slot): Promise<void> {
    if (this.host.stopped() || !this.host.has(slot.id) || this.host.isDisabled(slot.id)) return
    if (slot.signIn === 'required') {
      await this.host.readZCodeSignIn(slot).catch(() => {})
    }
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
    slot.openCodeIdleFlush = (async () => {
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
      } finally {
        slot.openCodeIdleFlush = null
      }
    })()
  }

  async inspectCodexConfig(slot: Slot): Promise<CodexConfigCheck> {
    const env = this.openCodeEnv(slot)
    const snapshot = await fingerprintCodexCatalog(env, {
      platform: this.host.deps.platform,
      home: this.openCodeHome(env),
    })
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

    let runtimeStale = false
    if (slot.runtime) {
      const runtimeChanged =
        slot.codexRuntimeFingerprint !== null &&
        snapshot.fingerprint !== slot.codexRuntimeFingerprint
      runtimeStale = slot.codexRestartPending || slot.codexOptionsDirty || runtimeChanged
    }

    const stale = optionsChanged || runtimeStale || slot.codexOptionsDirty
    const list = await this.lists.check(slot)
    return {
      snapshot,
      optionsChanged,
      runtimeStale,
      stale,
      probeKey: `${snapshot.fingerprint}:${list.program ?? ''}`,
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

  scheduleProxyPendingFlush(slot: Slot): void {
    if (slot.proxyIdleFlush || this.host.stopped()) return
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
    slot.proxyIdleFlush = (async () => {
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
    })()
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
    slot.codexIdleFlush = (async () => {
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
        slot.codexOptionsDirty = true
        if (slot.runtime) await this.host.stopProcess(slot)
        if (this.host.stopped() || this.host.isDisabled(slot.id)) return
        const wasRequired = slot.signIn === 'required'
        // The process that said so is gone, and a sign-in may be what the restart waited for.
        if (wasRequired) await this.host.ensureReady(slot.id).catch(() => {})
        if (this.host.stopped() || slot.signIn === 'required') return
        // The process just started has the current configuration; no second restart.
        if (wasRequired) slot.codexOptionsDirty = false
        if (liveSessionCount(slot, this.host.hooks()) > 0) return
        if (this.host.hooks().optionsKnown(slot.id) || slot.codexOptionsDirty) {
          await this.host.readOptions(slot.id)
        }
      } finally {
        slot.codexIdleFlush = null
      }
    })()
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
    if (check && slot.claudeRestartPending) {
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
    slot.claudeIdleFlush = (async () => {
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
          slot.claudeRestartPending = false
          slot.claudeRefreshPending = false
          slot.claudeProbedFingerprint = null
          slot.claudeOptionsDirty = true
          if (slot.runtime) await this.host.stopProcess(slot)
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
      } finally {
        slot.claudeIdleFlush = null
        if (
          !this.host.stopped() &&
          slot.runtime &&
          liveSessionCount(slot, this.host.hooks()) === 0 &&
          !slot.idleTimer
        ) {
          this.host.sessionsChanged(slot.id)
        }
      }
    })()
  }
}
