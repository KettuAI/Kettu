// 协调按智能体维度的纯静态模型服务商绑定、终端配置直写（自动加密备份）、只读配置发现与导入、
// OpenCode 进程级 `OPENCODE_CONFIG_CONTENT` 注入镜像，以及会话静态直连启动参数装配。

import os from 'node:os'
import path from 'node:path'
import type {
  AgentDefaultProviderChoice,
  AgentProviderBinding,
  AgentProviderBindingUpdateInput,
  AgentProviderSelectionInput,
  AgentProvidersConfig,
  DiscoveredConfigProvider,
} from '@shared/agent-providers'
import {
  decodeProviderModelChoice,
  mergeProviderBindings,
  moveProviderRefs,
  type ProviderMoved,
  resolveProviderRoute,
  routeModelOf,
  supportsModelProviders,
} from '@shared/agent-providers'
import type { Platform } from '@shared/platform'
import {
  defaultProviderModelId,
  freeProviderName,
  isModelMissingUpstream,
  providerModelsCleared,
  type ModelProvider,
  type ProviderProtocol,
} from '@shared/providers'
import type { AgentId, HarnessId } from '@shared/thread'
import { ProtocolConversionError, type ProtocolBridgeSupervisor } from '../bridge'
import type { SealedConfigBackups, SealedConfigBackupSummary } from '../config-backup'
import { RefusedLightModels } from '../light-refusals'
import { getEnv, type Env } from '../find-command'
import {
  buildOpenCodeProviderEntry,
  buildSessionProviderLaunch,
  canAutoInjectAddedCodexConfig,
  clearManagedCodexProviderConfig,
  clearTerminalProviderConfig,
  discoverConfigProviders,
  inspectClaudeNativeEndpoint,
  inspectCodexManagedProvider,
  mergeOpenCodeConfigContent,
  readPiUserCompat,
  resolveRequiredProviderRoute,
  scanDiscoveredProvidersWithSecrets,
  writeTerminalProviderConfig,
  type TerminalWriteParams,
  type ClaudeNativeEndpointInfo,
  type DiscoverContext,
  type SessionBridgeLease,
  type SessionProviderLaunchSpec,
  type TerminalConfigContext,
} from './adapters'
import { noteLightLaunch, runLightLaunch, type LightLaunchParams } from './light-launches'
import type { ProviderUserContext } from './acp-launch'
import {
  canReuseProviderForMerge,
  managedProviderKey,
  resolveManagedModelBinding,
  shouldSuppressBoundDiscoveredProvider,
  stripManagedProviderPrefix,
  validateModelId,
} from './backup'
import { codexWindow, resolveBindingContextWindow } from './binding-window'
import { listedModelId } from './disguised-ids'
import { geminiProviderHome } from './gemini-home'
import type { CodexTerminalCatalogs } from './codex-terminal-catalog'
import { providerGoneError, unconfirmedKeyError } from './library'
import type { ProviderLibraryPort } from './port'

export interface AgentContextResolver {
  harnessOf(agentId: AgentId): HarnessId | null
  nameOf(agentId: AgentId): string
  envOf(agentId: AgentId): Env
  configDirOf(agentId: AgentId): string | null
  listAgentIds(): AgentId[]
}

export interface AgentProvidersPersistence {
  read(agentId: AgentId): AgentProvidersConfig
  write(agentId: AgentId, config: AgentProvidersConfig): Promise<void>
  readAll(): Partial<Record<AgentId, AgentProvidersConfig>>
}

export interface AgentProvidersChangeMeta {
  /** True when only `defaultSelection` changed (`bindings` and `officialDisabled` are unchanged). */
  readonly defaultSelectionOnly?: boolean
  /** True when an underlying provider library entry changed rather than agent bindings. */
  readonly providerDefinitionChanged?: boolean
}

export interface AgentProviderManagerDeps {
  agents: AgentContextResolver
  persistence: AgentProvidersPersistence
  platform: Platform
  home?: string
  port: ProviderLibraryPort
  backups: SealedConfigBackups
  codexCatalogs?: CodexTerminalCatalogs
  /** Optional local protocol conversion supervisor; started only when a session needs conversion. */
  bridge?: ProtocolBridgeSupervisor
  /** Kettu's folder for the homes a harness on a provider runs with instead of the user's. */
  harnessHomes?: string
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
  onChange?: (
    agentId: AgentId,
    config: AgentProvidersConfig,
    meta?: AgentProvidersChangeMeta,
  ) => void
  /** 当 OpenCode 智能体所需的 `OPENCODE_CONFIG_CONTENT` 镜像发生变化时通知宿主刷新进程环境。 */
  onOpenCodeEnvChanged?: (agentId: AgentId) => void | Promise<void>
  /** Notifies the host when a managed terminal config file (e.g. Codex config.toml) is written or cleared. */
  onTerminalConfigChanged?: (agentId: AgentId, cleared: boolean) => void | Promise<void>
}

/** Resolved session launch parameters (direct upstream or via a per-process protocol bridge lease). */
export interface PreparedSessionProviderLaunch {
  launch: SessionProviderLaunchSpec
  providerId: string
  protocol: ProviderProtocol
  model: string
  converted: boolean
}

interface OpenCodeCachedEntry {
  providerKey: string
  config: Record<string, unknown>
}

interface OpenCodeSessionProviderState {
  activeModel?: string
  dynamicModels: Set<string>
}

function sortRecordKeys<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const sorted: Record<string, T> = {}
  for (const key of Object.keys(record).sort()) {
    sorted[key] = record[key]!
  }
  return sorted
}

function canonicalizeOpenCodeEntry(entry: OpenCodeCachedEntry): OpenCodeCachedEntry {
  const models =
    typeof entry.config.models === 'object' && entry.config.models !== null
      ? sortRecordKeys(entry.config.models as Record<string, unknown>)
      : entry.config.models
  return {
    providerKey: entry.providerKey,
    config: {
      ...entry.config,
      models,
    },
  }
}

function sortOpenCodeEntries(entries: readonly OpenCodeCachedEntry[]): OpenCodeCachedEntry[] {
  return [...entries].sort((a, b) =>
    a.providerKey < b.providerKey ? -1 : a.providerKey > b.providerKey ? 1 : 0,
  )
}

function formatBridgeBaseUrl(origin: string, agentProtocol: ProviderProtocol): string {
  return agentProtocol === 'responses' || agentProtocol === 'chat'
    ? `${origin}/v1`
    : agentProtocol === 'gemini'
      ? `${origin}/v1beta`
      : origin
}

export class AgentProviderManager {
  /** Small models a provider refused, until it changes or its models are asked for again. */
  private readonly refusedLightModels = new RefusedLightModels()
  private port: ProviderLibraryPort
  private unsubProviders: (() => void) | null = null
  private readonly changeListeners = new Set<
    (agentId: AgentId, config: AgentProvidersConfig, meta?: AgentProvidersChangeMeta) => void
  >()
  /** 按 OpenCode AgentId 缓存同步的 `OPENCODE_CONFIG_CONTENT` provider 列表，供同步 launchEnv 使用。 */
  private readonly openCodeCache = new Map<AgentId, OpenCodeCachedEntry[]>()
  /** 记录每个 OpenCode AgentId 上一次缓存的序列化摘要，用于检测真实变化。 */
  private readonly openCodeDigest = new Map<AgentId, string>()
  /** Tracks session-selected models per OpenCode agent and provider so refreshes keep verified routes and dynamic models. */
  private readonly openCodeSessionState = new Map<
    AgentId,
    Map<string, OpenCodeSessionProviderState>
  >()
  /** Serializes OpenCode cache refreshes and session upserts per agent to avoid stale overwrites. */
  private readonly openCodeCacheSync = new Map<AgentId, Promise<void>>()
  /** Serializes managed config.toml syncs per added Codex instance. */
  private readonly codexConfigSync = new Map<AgentId, Promise<void>>()
  /** Serializes per-agent binding/config mutations so concurrent writes read the latest state. */
  private readonly configMutations = new Map<AgentId, Promise<void>>()
  /** Unsubscribe handles for active lease origin-change subscriptions owned by this manager. */
  private readonly activeBridgeUnsubs = new Set<() => void>()

  constructor(private readonly deps: AgentProviderManagerDeps) {
    this.port = deps.port
    this.attachPortListeners()
  }

  /** 替换底层的服务商库端口并重挂变更监听。 */
  setPort(port: ProviderLibraryPort): void {
    this.unsubProviders?.()
    this.port = port
    this.attachPortListeners()
  }

  /** 订阅某智能体模型服务商绑定/默认选择的变更，返回取消订阅函数。 */
  onChange(
    listener: (
      agentId: AgentId,
      config: AgentProvidersConfig,
      meta?: AgentProvidersChangeMeta,
    ) => void,
  ): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  dispose(): void {
    this.unsubProviders?.()
    this.unsubProviders = null
    for (const unsub of this.activeBridgeUnsubs) unsub()
    this.activeBridgeUnsubs.clear()
    this.changeListeners.clear()
  }

  private attachPortListeners(): void {
    this.unsubProviders =
      this.port.onProvidersChanged?.(() => {
        void this.refreshOpenCodeCache(true).catch((error: unknown) => {
          this.deps.log?.('warn', `刷新 OpenCode 服务商注入配置失败: ${(error as Error).message}`)
        })
        void this.refreshAddedCodexConfigs().catch((error: unknown) => {
          this.deps.log?.(
            'warn',
            `Could not refresh added Codex provider configs: ${(error as Error).message}`,
          )
        })
        for (const agentId of this.deps.agents.listAgentIds()) {
          if (this.deps.agents.harnessOf(agentId) !== 'claude-code') continue
          const config = this.getConfig(agentId)
          if (config.bindings.length === 0) continue
          for (const listener of this.changeListeners) {
            listener(agentId, config, { providerDefinitionChanged: true })
          }
        }
      }) ?? null
  }

  private terminalContext(agentId: AgentId): TerminalConfigContext {
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) {
      throw new Error(`Model providers are not supported for agent ${agentId}`)
    }
    return {
      agentId,
      harnessId,
      env: this.deps.agents.envOf(agentId),
      platform: this.deps.platform,
      home: this.deps.home,
      configDir: this.deps.agents.configDirOf(agentId),
    }
  }

  getConfig(agentId: AgentId): AgentProvidersConfig {
    return this.deps.persistence.read(agentId)
  }

  /** Whether official/native source is disabled for `agentId`. */
  isOfficialDisabled(agentId: AgentId): boolean {
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return false
    return this.getConfig(agentId).officialDisabled === true
  }

  /** Synchronous check for whether `agentId` has at least one routable bound provider. */
  hasUsableBoundProviderSync(agentId: AgentId): boolean {
    return this.pickUsableBindingSync(agentId) !== null
  }

  /** Picks the first usable bound provider synchronously for initial session routing. */
  pickUsableBindingSync(agentId: AgentId): { providerId: string; model: string } | null {
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return null
    const config = this.getConfig(agentId)
    if (config.bindings.length === 0) return null
    const getSync = this.port.getProviderSync
    if (!getSync) {
      const binding =
        config.bindings.find((b) => Boolean(b.mainModel?.trim())) ?? config.bindings[0]
      return binding
        ? { providerId: binding.providerId, model: binding.mainModel?.trim() || '' }
        : null
    }
    for (const binding of config.bindings) {
      const provider = getSync(binding.providerId)
      if (!provider || providerModelsCleared(provider)) continue
      const model = this.resolveBindingDefaultModel(provider, binding)
      const modelMeta = routeModelOf(provider, model)
      if (resolveProviderRoute(harnessId, provider, binding, modelMeta).kind === 'unavailable') {
        continue
      }
      return { providerId: binding.providerId, model }
    }
    return null
  }

  /** The agent's config without the bindings and default whose provider offers no model any more. */
  private async offeringConfig(agentId: AgentId): Promise<AgentProvidersConfig> {
    const config = this.getConfig(agentId)
    const cleared = new Set<string>()
    for (const { providerId } of config.bindings) {
      const provider = await this.port.getProvider(providerId).catch(() => null)
      if (provider && providerModelsCleared(provider)) cleared.add(providerId)
    }
    if (cleared.size === 0) return config
    const { defaultSelection, ...rest } = config
    const keepsDefault =
      defaultSelection?.kind !== 'provider' || !cleared.has(defaultSelection.providerId)
    return {
      ...rest,
      bindings: config.bindings.filter((b) => !cleared.has(b.providerId)),
      ...(defaultSelection && keepsDefault ? { defaultSelection } : {}),
    }
  }

  /** What the providers list now, and when that changes. */
  get library(): Pick<ProviderLibraryPort, 'getProviderSync' | 'onProvidersChanged'> {
    return this.port
  }

  /** Whether the user unticked every model of the provider, so nothing may pick one by itself. */
  isProviderClearedSync(providerId: string): boolean {
    const provider = this.port.getProviderSync?.(providerId)
    return provider ? providerModelsCleared(provider) : false
  }

  /**
   * Synchronously resolves a bound provider for an explicit bare `modelId`, preferring
   * `preferredProviderId` before scanning other usable bindings. Returns `null` when synchronous
   * lookup is unavailable or no bound provider lists `modelId` with a usable route.
   */
  resolveBoundProviderForModelSync(
    agentId: AgentId,
    modelId: string,
    preferredProviderId?: string | null,
  ): { providerId: string; model: string } | null {
    const trimmed = modelId.trim()
    if (!trimmed) return null
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return null
    const config = this.getConfig(agentId)
    if (config.bindings.length === 0) return null
    const getSync = this.port.getProviderSync
    if (!getSync) return null

    const matchBinding = (
      binding: AgentProviderBinding,
      requireEnabled: boolean,
    ): { providerId: string; model: string } | null => {
      const provider = getSync(binding.providerId)
      if (!provider || providerModelsCleared(provider)) return null
      const prefix = `${managedProviderKey(binding.providerId)}/`
      const candidateId = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed
      if (!candidateId) return null
      const modelMeta = provider.models.find(
        (m) =>
          m.id === candidateId && (!requireEnabled || (m.enabled && !isModelMissingUpstream(m))),
      )
      if (!modelMeta) return null
      if (resolveProviderRoute(harnessId, provider, binding, modelMeta).kind === 'unavailable') {
        return null
      }
      return { providerId: binding.providerId, model: candidateId }
    }

    const preferred = preferredProviderId
      ? config.bindings.find((b) => b.providerId === preferredProviderId)
      : undefined
    const others = preferred
      ? config.bindings.filter((b) => b.providerId !== preferred.providerId)
      : config.bindings

    for (const requireEnabled of [true, false]) {
      if (preferred) {
        const hit = matchBinding(preferred, requireEnabled)
        if (hit) return hit
      }
      for (const binding of others) {
        const hit = matchBinding(binding, requireEnabled)
        if (hit) return hit
      }
    }
    return null
  }

  /** Resolves a synthetic `kettu_<slug>/<model>` identifier to its bound provider and bare model. */
  resolveManagedModelKeySync(
    agentId: AgentId,
    rawModel: string,
  ): { providerId: string; model: string } | null {
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return null
    return resolveManagedModelBinding({
      harnessId,
      rawModel,
      bindings: this.getConfig(agentId).bindings,
      getProviderSync: this.port.getProviderSync?.bind(this.port),
    })
  }

  /**
   * Whether a bound provider accepts an unlisted bare model ID directly (when it defines no model
   * catalog yet with a usable route, or when synchronous provider lookup is unavailable).
   */
  canPassThroughBareModelSync(agentId: AgentId, providerId: string): boolean {
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return false
    const config = this.getConfig(agentId)
    const binding = config.bindings.find((b) => b.providerId === providerId)
    if (!binding) return false
    const getSync = this.port.getProviderSync
    if (!getSync) return true
    const provider = getSync(providerId)
    if (!provider) return false
    if (provider.models.length > 0) return false
    return resolveProviderRoute(harnessId, provider, binding, null).kind !== 'unavailable'
  }

  private resolveBindingDefaultModel(
    provider: ModelProvider,
    binding: Pick<AgentProviderBinding, 'mainModel'>,
  ): string {
    return binding.mainModel?.trim() || defaultProviderModelId(provider)
  }

  private async pickFirstUsableDefault(
    harnessId: HarnessId,
    bindings: readonly AgentProviderBinding[],
  ): Promise<AgentDefaultProviderChoice | null> {
    for (const binding of bindings) {
      const provider = await this.port.getProvider(binding.providerId).catch(() => null)
      if (!provider || providerModelsCleared(provider)) continue
      const model = this.resolveBindingDefaultModel(provider, binding)
      const modelMeta = routeModelOf(provider, model)
      if (resolveProviderRoute(harnessId, provider, binding, modelMeta).kind === 'unavailable') {
        continue
      }
      return model
        ? { kind: 'provider', providerId: binding.providerId, model }
        : { kind: 'provider', providerId: binding.providerId }
    }
    return null
  }

  /** 检查指定智能体的 Claude Code 原生 settings/环境是否指向非官方端点或配置了 `apiKeyHelper`。 */
  inspectClaudeNativeEndpoint(agentId: AgentId): ClaudeNativeEndpointInfo {
    if (this.deps.agents.harnessOf(agentId) !== 'claude-code') {
      return { customBaseUrl: false, hasApiKeyHelper: false }
    }
    return inspectClaudeNativeEndpoint(this.terminalContext(agentId))
  }

  /** Returns the active Kettu-managed `kettu_*` `model_provider` key in Codex `config.toml`, or null. */
  inspectCodexManagedProvider(agentId: AgentId): string | null {
    if (this.deps.agents.harnessOf(agentId) !== 'codex') return null
    return inspectCodexManagedProvider(this.terminalContext(agentId))
  }

  /**
   * Resolves a Kettu-managed provider matching a Codex `model_provider` key (`kettu_<slug>`),
   * preferring bindings configured on `agentId` before searching the full provider store.
   */
  async findProviderByCodexKey(
    agentId: AgentId,
    modelProviderKey: string,
  ): Promise<{ provider: ModelProvider; binding: AgentProviderBinding | null } | null> {
    const target = modelProviderKey.trim().toLowerCase()
    if (!target.startsWith('kettu_')) return null
    const config = this.getConfig(agentId)
    for (const binding of config.bindings) {
      if (managedProviderKey(binding.providerId) !== target) continue
      const provider = await this.port.getProvider(binding.providerId).catch(() => null)
      if (provider) return { provider, binding }
    }
    const all = await this.port.listProviders().catch(() => [])
    for (const provider of all) {
      if (managedProviderKey(provider.id) === target) {
        return { provider, binding: null }
      }
    }
    return null
  }

  getProvider(providerId: string): Promise<ModelProvider | null> {
    return this.port.getProvider(providerId).catch(() => null)
  }

  private isAddedCodexAgent(agentId: AgentId): boolean {
    return (
      agentId !== 'codex' &&
      this.deps.agents.harnessOf(agentId) === 'codex' &&
      Boolean(this.deps.agents.configDirOf(agentId)?.trim())
    )
  }

  private async saveConfig(
    agentId: AgentId,
    next: AgentProvidersConfig,
    meta?: AgentProvidersChangeMeta,
  ): Promise<void> {
    await this.deps.persistence.write(agentId, next)
    if (this.deps.agents.harnessOf(agentId) === 'opencode') {
      await this.refreshOpenCodeCacheForAgent(agentId, true)
    } else if (this.isAddedCodexAgent(agentId)) {
      await this.syncAddedCodexConfigForAgent(agentId)
    }
    this.deps.onChange?.(agentId, next, meta)
    for (const listener of this.changeListeners) {
      listener(agentId, next, meta)
    }
  }

  /** Ensures every added Codex instance with bound providers has its isolated config.toml synced. */
  async refreshAddedCodexConfigs(): Promise<void> {
    for (const agentId of this.deps.agents.listAgentIds()) {
      if (this.isAddedCodexAgent(agentId)) await this.syncAddedCodexConfigForAgent(agentId)
      else if (this.deps.agents.harnessOf(agentId) === 'codex') {
        const ctx = this.terminalContext(agentId)
        await this.deps.codexCatalogs?.refresh(ctx, this.deps.backups)
      }
    }
  }

  /** Ensures an added agent's isolated config folder reflects its bound provider before launch. */
  async ensureAddedAgentConfig(agentId: AgentId): Promise<void> {
    if (!this.isAddedCodexAgent(agentId)) return
    await this.syncAddedCodexConfigForAgent(agentId)
  }

  private syncAddedCodexConfigForAgent(agentId: AgentId): Promise<void> {
    const previous = this.codexConfigSync.get(agentId) ?? Promise.resolve()
    const run = previous
      .catch(() => {})
      .then(() => this.runSyncAddedCodexConfig(agentId))
      .finally(() => {
        if (this.codexConfigSync.get(agentId) === run) {
          this.codexConfigSync.delete(agentId)
        }
      })
    this.codexConfigSync.set(agentId, run)
    return run
  }

  private async runSyncAddedCodexConfig(agentId: AgentId): Promise<void> {
    if (!this.isAddedCodexAgent(agentId)) return
    try {
      const ctx = this.terminalContext(agentId)
      const config = this.getConfig(agentId)
      const explicitTerminal = config.bindings.find((b) => b.terminal?.enabled === true) ?? null
      if (!explicitTerminal) {
        if (!(await canAutoInjectAddedCodexConfig(ctx))) return
        if (
          (!config.officialDisabled && config.defaultSelection?.kind === 'official') ||
          config.bindings.length === 0
        ) {
          const cleared = await clearManagedCodexProviderConfig({
            ...ctx,
            backups: this.deps.backups,
          })
          if (cleared) await this.terminalCleared(agentId)
          return
        }
      }

      const candidates: AgentProviderBinding[] = []
      const pushUnique = (binding: AgentProviderBinding | undefined): void => {
        if (!binding) return
        if (candidates.some((item) => item.providerId === binding.providerId)) return
        candidates.push(binding)
      }
      if (explicitTerminal) {
        pushUnique(explicitTerminal)
      } else {
        const defaultProviderId =
          config.defaultSelection?.kind === 'provider' ? config.defaultSelection.providerId : null
        if (defaultProviderId) {
          const preferred = config.bindings.find((b) => b.providerId === defaultProviderId)
          if (preferred && preferred.terminal?.enabled !== false) pushUnique(preferred)
        }
        for (const binding of config.bindings) {
          if (binding.terminal?.enabled !== false) pushUnique(binding)
        }
      }

      let chosen: {
        provider: ModelProvider
        binding: AgentProviderBinding
        protocol: ProviderProtocol
        endpoint: string
        apiKey: string | null
      } | null = null

      for (const candidate of candidates) {
        const provider = await this.port.getProvider(candidate.providerId).catch(() => null)
        if (!provider || (!explicitTerminal && providerModelsCleared(provider))) continue
        const defaultModel =
          config.defaultSelection?.kind === 'provider' &&
          config.defaultSelection.providerId === candidate.providerId
            ? config.defaultSelection.model?.trim() || ''
            : ''
        const resolvedModel =
          defaultModel ||
          candidate.mainModel?.trim() ||
          provider.models.find((m) => m.enabled)?.id ||
          provider.models[0]?.id ||
          ''
        if (!resolvedModel) continue
        const modelMeta = provider.models.find((m) => m.id === resolvedModel) ?? null
        const route = resolveProviderRoute('codex', provider, candidate, modelMeta)
        if (route.kind !== 'direct') continue
        const endpoint = provider.endpoints[route.protocol]
        if (!endpoint) continue
        const apiKey = await this.port.readProviderKey(provider.id).catch(() => null)
        if (!provider.isLocal && provider.authKind !== 'none' && !apiKey) continue
        chosen = {
          provider,
          binding: { ...candidate, mainModel: resolvedModel },
          protocol: route.protocol,
          endpoint,
          apiKey,
        }
        break
      }

      if (!chosen) {
        if (!explicitTerminal) {
          const cleared = await clearManagedCodexProviderConfig({
            ...ctx,
            backups: this.deps.backups,
          })
          if (cleared) await this.terminalCleared(agentId)
        }
        return
      }

      const { written } = await this.writeTerminal({
        ...ctx,
        provider: chosen.provider,
        binding: chosen.binding,
        protocol: chosen.protocol,
        baseUrl: chosen.endpoint,
        token: chosen.apiKey,
        backups: this.deps.backups,
      })
      const pruned = await clearManagedCodexProviderConfig({
        ...ctx,
        backups: this.deps.backups,
        keepProviderIds: [chosen.binding.providerId],
      })
      if (written || pruned) {
        await this.deps.onTerminalConfigChanged?.(agentId, false)
      }
    } catch (error) {
      this.deps.log?.(
        'warn',
        `Could not sync Codex config.toml for ${agentId}: ${(error as Error).message}`,
      )
    }
  }

  /**
   * 为启动中的智能体进程附加服务商环境（当前用于将绑定给 OpenCode 的 Kettu 服务商
   * 无损合并至 `OPENCODE_CONFIG_CONTENT`，与技能目录注入和平共存）。
   */
  launchEnv(agentId: AgentId, env: Env): Env {
    if (this.deps.agents.harnessOf(agentId) !== 'opencode') return env
    const entries = this.openCodeCache.get(agentId)
    if (!entries || entries.length === 0) return env
    return {
      ...env,
      OPENCODE_CONFIG_CONTENT: mergeOpenCodeConfigContent(env.OPENCODE_CONFIG_CONTENT, entries),
    }
  }

  /** 启动完成或服务商库变动后全量刷新所有 OpenCode 智能体的注入镜像。 */
  async refreshOpenCodeCache(notify = false): Promise<void> {
    for (const agentId of this.deps.agents.listAgentIds()) {
      if (this.deps.agents.harnessOf(agentId) !== 'opencode') continue
      await this.refreshOpenCodeCacheForAgent(agentId, notify)
    }
  }

  private runOpenCodeCacheTask(agentId: AgentId, task: () => Promise<void>): Promise<void> {
    const previous = this.openCodeCacheSync.get(agentId) ?? Promise.resolve()
    const run = previous
      .catch(() => {})
      .then(task)
      .finally(() => {
        if (this.openCodeCacheSync.get(agentId) === run) {
          this.openCodeCacheSync.delete(agentId)
        }
      })
    this.openCodeCacheSync.set(agentId, run)
    return run
  }

  private recordOpenCodeSessionModel(agentId: AgentId, providerId: string, model: string): void {
    const trimmed = model.trim()
    let byProvider = this.openCodeSessionState.get(agentId)
    if (!byProvider) {
      byProvider = new Map()
      this.openCodeSessionState.set(agentId, byProvider)
    }
    let state = byProvider.get(providerId)
    if (!state) {
      state = { dynamicModels: new Set() }
      byProvider.set(providerId, state)
    }
    if (trimmed) {
      state.activeModel = trimmed
      state.dynamicModels.add(trimmed)
    }
  }

  private clearOpenCodeSessionProvider(agentId: AgentId, providerId: string): void {
    const byProvider = this.openCodeSessionState.get(agentId)
    if (!byProvider) return
    byProvider.delete(providerId)
    if (byProvider.size === 0) {
      this.openCodeSessionState.delete(agentId)
    }
  }

  private clearOpenCodeSessionActiveModel(agentId: AgentId, providerId: string): void {
    const state = this.openCodeSessionState.get(agentId)?.get(providerId)
    if (state) {
      state.activeModel = undefined
    }
  }

  private resolveOpenCodeDirectRoute(
    provider: ModelProvider,
    binding: AgentProviderBinding,
    preferredModel?: string,
    defaultSelectionModel?: string,
  ): { model: string; protocol: ProviderProtocol; baseUrl: string } | null {
    const tried = new Set<string>()
    const attempt = (
      modelId: string | null | undefined,
    ): { model: string; protocol: ProviderProtocol; baseUrl: string } | null => {
      const trimmed = modelId?.trim() ?? ''
      if (!trimmed || tried.has(trimmed)) return null
      tried.add(trimmed)
      const modelMeta = routeModelOf(provider, trimmed)
      let route: ReturnType<typeof resolveRequiredProviderRoute>
      try {
        route = resolveRequiredProviderRoute('opencode', provider, binding, modelMeta)
      } catch {
        return null
      }
      if (route.kind !== 'direct') return null
      const baseUrl = provider.endpoints[route.protocol]
      if (!baseUrl) return null
      return { model: trimmed, protocol: route.protocol, baseUrl }
    }

    const fromPreferred = attempt(preferredModel)
    if (fromPreferred) return fromPreferred

    const fromDefaultSelection = attempt(defaultSelectionModel)
    if (fromDefaultSelection) return fromDefaultSelection

    const fromBinding = attempt(this.resolveBindingDefaultModel(provider, binding))
    if (fromBinding) return fromBinding

    const orderedModels = [
      ...provider.models.filter((m) => m.enabled && !isModelMissingUpstream(m)),
      ...provider.models.filter((m) => !m.enabled && !isModelMissingUpstream(m)),
      ...provider.models.filter((m) => isModelMissingUpstream(m)),
    ]
    for (const model of orderedModels) {
      const hit = attempt(model.id)
      if (hit) return hit
    }

    return null
  }

  private async buildRefreshedOpenCodeEntry(
    provider: ModelProvider,
    binding: AgentProviderBinding,
    sessionState?: OpenCodeSessionProviderState,
    defaultSelectionModel?: string,
  ): Promise<OpenCodeCachedEntry | null> {
    const resolved = this.resolveOpenCodeDirectRoute(
      provider,
      binding,
      sessionState?.activeModel,
      defaultSelectionModel,
    )
    if (!resolved) return null
    const apiKey = await this.port.readProviderKey(provider.id).catch(() => null)
    if (!provider.isLocal && provider.authKind !== 'none' && !apiKey) return null
    try {
      const built = buildOpenCodeProviderEntry({
        provider,
        binding,
        protocol: resolved.protocol,
        baseUrl: resolved.baseUrl,
        apiKey,
        model: resolved.model,
      })
      const builtModels =
        typeof built.config.models === 'object' && built.config.models !== null
          ? { ...(built.config.models as Record<string, unknown>) }
          : {}
      const extraModels = new Set<string>()
      const bindingMainModel = binding.mainModel?.trim()
      if (bindingMainModel) extraModels.add(bindingMainModel)
      if (sessionState) {
        for (const modelId of sessionState.dynamicModels) {
          extraModels.add(modelId)
        }
      }
      for (const modelId of extraModels) {
        let validId: string
        try {
          validId = validateModelId(modelId)
        } catch {
          continue
        }
        if (builtModels[validId]) continue
        const contextWindow = resolveBindingContextWindow(provider, binding, validId)
        builtModels[validId] = {
          name: validId,
          ...(contextWindow ? { limit: { context: contextWindow } } : {}),
        }
      }
      return canonicalizeOpenCodeEntry({
        providerKey: built.providerKey,
        config: {
          ...built.config,
          models: builtModels,
        },
      })
    } catch {
      // Ignore individual invalid entries so other healthy providers on the agent keep working.
      return null
    }
  }

  private refreshOpenCodeCacheForAgent(agentId: AgentId, notify: boolean): Promise<void> {
    return this.runOpenCodeCacheTask(agentId, () =>
      this.runRefreshOpenCodeCacheForAgent(agentId, notify),
    )
  }

  private async runRefreshOpenCodeCacheForAgent(agentId: AgentId, notify: boolean): Promise<void> {
    const config = this.getConfig(agentId)
    const sessionByProvider = this.openCodeSessionState.get(agentId)
    const entries: OpenCodeCachedEntry[] = []
    const handledProviderIds = new Set<string>()

    for (const binding of config.bindings) {
      handledProviderIds.add(binding.providerId)
      const provider = await this.port.getProvider(binding.providerId).catch(() => null)
      if (!provider) continue
      const defaultSelectionModel =
        config.defaultSelection?.kind === 'provider' &&
        config.defaultSelection.providerId === binding.providerId
          ? config.defaultSelection.model?.trim() || undefined
          : undefined
      const entry = await this.buildRefreshedOpenCodeEntry(
        provider,
        binding,
        sessionByProvider?.get(binding.providerId),
        defaultSelectionModel,
      )
      if (entry) entries.push(entry)
    }

    if (sessionByProvider) {
      for (const [providerId, sessionState] of [...sessionByProvider.entries()]) {
        if (handledProviderIds.has(providerId)) continue
        const provider = await this.port.getProvider(providerId).catch(() => null)
        if (!provider) {
          this.clearOpenCodeSessionProvider(agentId, providerId)
          continue
        }
        const syntheticBinding: AgentProviderBinding = {
          providerId,
          mainModel: sessionState.activeModel ?? '',
        }
        const entry = await this.buildRefreshedOpenCodeEntry(
          provider,
          syntheticBinding,
          sessionState,
        )
        if (entry) entries.push(entry)
      }
    }

    const sortedEntries = sortOpenCodeEntries(entries)
    const digest = JSON.stringify(sortedEntries)
    const prev = this.openCodeDigest.get(agentId)
    this.openCodeCache.set(agentId, sortedEntries)
    this.openCodeDigest.set(agentId, digest)
    if (notify && prev !== undefined && prev !== digest) {
      await this.deps.onOpenCodeEnvChanged?.(agentId)
    }
  }

  /**
   * Upserts a single managed OpenCode provider entry into `openCodeCache` and notifies
   * `onOpenCodeEnvChanged` whenever the serialized config digest changes so the host restarts
   * any stale OpenCode server with the updated `OPENCODE_CONFIG_CONTENT`.
   */
  private upsertOpenCodeEntry(
    agentId: AgentId,
    entry: OpenCodeCachedEntry,
    session?: { providerId: string; model: string },
  ): Promise<void> {
    return this.runOpenCodeCacheTask(agentId, async () => {
      if (session) {
        this.recordOpenCodeSessionModel(agentId, session.providerId, session.model)
      }
      await this.applyUpsertOpenCodeEntry(agentId, entry)
    })
  }

  private async applyUpsertOpenCodeEntry(
    agentId: AgentId,
    entry: OpenCodeCachedEntry,
  ): Promise<void> {
    const currentEntries = this.openCodeCache.get(agentId) ?? []
    const existingIdx = currentEntries.findIndex((e) => e.providerKey === entry.providerKey)
    let nextEntry = canonicalizeOpenCodeEntry(entry)
    if (existingIdx >= 0) {
      const existing = currentEntries[existingIdx]!
      const existingModels =
        typeof existing.config.models === 'object' && existing.config.models !== null
          ? (existing.config.models as Record<string, unknown>)
          : {}
      const incomingModels =
        typeof entry.config.models === 'object' && entry.config.models !== null
          ? (entry.config.models as Record<string, unknown>)
          : {}
      nextEntry = canonicalizeOpenCodeEntry({
        providerKey: entry.providerKey,
        config: {
          ...existing.config,
          ...entry.config,
          models: { ...existingModels, ...incomingModels },
        },
      })
    }
    const nextEntries = sortOpenCodeEntries(
      existingIdx >= 0
        ? currentEntries.map((e, i) => (i === existingIdx ? nextEntry : e))
        : [...currentEntries, nextEntry],
    )
    const digest = JSON.stringify(nextEntries)
    const prev = this.openCodeDigest.get(agentId)
    this.openCodeCache.set(agentId, nextEntries)
    this.openCodeDigest.set(agentId, digest)
    if (prev !== digest) {
      await this.deps.onOpenCodeEnvChanged?.(agentId)
    }
  }

  /**
   * Ensures `openCodeCache` contains an up-to-date `OPENCODE_CONFIG_CONTENT` entry for the given
   * session provider before `agents.ensureReady(agentId)` spawns or reuses the OpenCode server.
   */
  async ensureOpenCodeProviderCached(
    agentId: AgentId,
    selected: { providerId: string; model?: string } | null | undefined,
  ): Promise<void> {
    if (!selected || this.deps.agents.harnessOf(agentId) !== 'opencode') return
    await this.runOpenCodeCacheTask(agentId, async () => {
      try {
        const provider = await this.port.getProvider(selected.providerId)
        if (!provider) return
        const config = this.getConfig(agentId)
        const binding: AgentProviderBinding = config.bindings.find(
          (b) => b.providerId === selected.providerId,
        ) ?? {
          providerId: selected.providerId,
          mainModel: selected.model ?? '',
        }
        const explicitModel = selected.model?.trim() ?? ''
        let resolvedModel: string
        let protocol: ProviderProtocol
        let endpoint: string
        if (explicitModel) {
          const modelMeta = routeModelOf(provider, explicitModel)
          const route = resolveRequiredProviderRoute('opencode', provider, binding, modelMeta)
          if (route.kind !== 'direct') return
          const url = provider.endpoints[route.protocol]
          if (!url) return
          resolvedModel = explicitModel
          protocol = route.protocol
          endpoint = url
        } else {
          const defaultSelectionModel =
            config.defaultSelection?.kind === 'provider' &&
            config.defaultSelection.providerId === binding.providerId
              ? config.defaultSelection.model?.trim() || undefined
              : undefined
          const resolved = this.resolveOpenCodeDirectRoute(
            provider,
            binding,
            undefined,
            defaultSelectionModel,
          )
          if (!resolved) return
          resolvedModel = resolved.model
          protocol = resolved.protocol
          endpoint = resolved.baseUrl
        }
        const apiKey = await this.port.readProviderKey(provider.id)
        if (!provider.isLocal && provider.authKind !== 'none' && !apiKey) return
        const built = buildOpenCodeProviderEntry({
          provider,
          binding,
          protocol,
          baseUrl: endpoint,
          apiKey,
          model: resolvedModel,
        })
        this.recordOpenCodeSessionModel(agentId, provider.id, resolvedModel)
        await this.applyUpsertOpenCodeEntry(agentId, {
          providerKey: built.providerKey,
          config: built.config,
        })
      } catch {
        // Any invalid or missing provider error will be surfaced by prepareSessionLaunch.
      }
    })
  }

  private runConfigMutation<T>(agentId: AgentId, task: () => Promise<T>): Promise<T> {
    const previous = this.configMutations.get(agentId) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tracked = run
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.configMutations.get(agentId) === tracked) {
          this.configMutations.delete(agentId)
        }
      })
    this.configMutations.set(agentId, tracked)
    return run
  }

  /**
   * 替换智能体绑定的服务商集合；既有绑定保留模型与终端配置，被移出的服务商自动清理终端配置。
   */
  setSelectedProviders(
    agentId: AgentId,
    selections: readonly AgentProviderSelectionInput[],
  ): Promise<AgentProvidersConfig> {
    return this.runConfigMutation(agentId, () =>
      this.applySetSelectedProviders(agentId, selections),
    )
  }

  private async applySetSelectedProviders(
    agentId: AgentId,
    selections: readonly AgentProviderSelectionInput[],
  ): Promise<AgentProvidersConfig> {
    const ctx = this.terminalContext(agentId)
    const current = this.getConfig(agentId)
    const byId = new Map(current.bindings.map((b) => [b.providerId, b]))
    const nextIds = new Set(selections.map((s) => s.providerId))

    const removedProviderIds: string[] = []
    for (const removed of current.bindings) {
      if (nextIds.has(removed.providerId)) continue
      removedProviderIds.push(removed.providerId)
      await this.disableTerminalForBinding(ctx, removed)
    }

    const nextBindings: AgentProviderBinding[] = []
    const mainModelChangedIds: string[] = []
    for (const sel of selections) {
      const provider = await this.port.getProvider(sel.providerId)
      const prev = byId.get(sel.providerId)
      if (!provider) {
        // The list may not have been read in full. Removing a provider takes its bindings away.
        if (prev) nextBindings.push(prev)
        continue
      }
      // Verify the provider is reachable directly or via protocol conversion for this harness.
      // One that is bound already and cannot be reached any more does not block the others.
      const routeWithConvert = (prev ? resolveProviderRoute : resolveRequiredProviderRoute)(
        ctx.harnessId,
        provider,
        { convert: true },
      )
      if (routeWithConvert.kind !== 'direct' && prev?.terminal?.enabled) {
        await this.disableTerminalForBinding(ctx, prev)
      }
      const fallbackModel = defaultProviderModelId(provider)
      const mainModel = sel.mainModel?.trim() || prev?.mainModel || fallbackModel
      if (sel.mainModel !== undefined && mainModel !== (prev?.mainModel ?? '')) {
        mainModelChangedIds.push(sel.providerId)
      }
      const nextConvert = sel.convert !== undefined ? sel.convert : prev?.convert
      nextBindings.push({
        providerId: sel.providerId,
        ...(mainModel ? { mainModel } : {}),
        ...(sel.fastModel !== undefined
          ? { fastModel: sel.fastModel }
          : prev?.fastModel !== undefined
            ? { fastModel: prev.fastModel }
            : {}),
        ...(sel.subagentModel !== undefined
          ? { subagentModel: sel.subagentModel }
          : prev?.subagentModel !== undefined
            ? { subagentModel: prev.subagentModel }
            : {}),
        ...(sel.contextWindow !== undefined
          ? { contextWindow: sel.contextWindow }
          : prev?.contextWindow !== undefined
            ? { contextWindow: prev.contextWindow }
            : {}),
        ...(prev?.terminal && routeWithConvert.kind === 'direct'
          ? { terminal: prev.terminal }
          : {}),
        ...(typeof nextConvert === 'boolean' ? { convert: nextConvert } : {}),
        ...(prev?.auto ? { auto: true } : {}),
      })
    }

    let defaultSelection = current.defaultSelection ?? null
    if (defaultSelection?.kind === 'provider') {
      const defaultProviderId = defaultSelection.providerId
      if (!nextIds.has(defaultProviderId)) {
        defaultSelection = null
      } else {
        const matchedSel = selections.find((s) => s.providerId === defaultProviderId)
        if (matchedSel && matchedSel.mainModel !== undefined) {
          const updatedMain = nextBindings.find(
            (b) => b.providerId === defaultProviderId,
          )?.mainModel
          defaultSelection = updatedMain
            ? { kind: 'provider', providerId: defaultProviderId, model: updatedMain }
            : { kind: 'provider', providerId: defaultProviderId }
        }
      }
    }

    if (
      current.officialDisabled === true &&
      (!defaultSelection || defaultSelection.kind === 'official')
    ) {
      defaultSelection = await this.pickFirstUsableDefault(ctx.harnessId, nextBindings)
    }

    const next: AgentProvidersConfig = {
      bindings: nextBindings,
      ...(defaultSelection ? { defaultSelection } : {}),
      ...(current.officialDisabled === true ? { officialDisabled: true } : {}),
    }
    if (
      ctx.harnessId === 'opencode' &&
      (removedProviderIds.length > 0 || mainModelChangedIds.length > 0)
    ) {
      await this.runOpenCodeCacheTask(agentId, async () => {
        for (const id of removedProviderIds) {
          this.clearOpenCodeSessionProvider(agentId, id)
        }
        for (const id of mainModelChangedIds) {
          this.clearOpenCodeSessionActiveModel(agentId, id)
        }
      })
    }
    await this.saveConfig(agentId, next)
    return next
  }

  /**
   * Updates the model roles, context window, terminal write and conversion toggle of a provider the
   * agent uses. Rejects for one it does not use.
   */
  updateBinding(
    agentId: AgentId,
    input: AgentProviderBindingUpdateInput,
  ): Promise<AgentProvidersConfig> {
    return this.runConfigMutation(agentId, () => this.applyUpdateBinding(agentId, input))
  }

  private async applyUpdateBinding(
    agentId: AgentId,
    input: AgentProviderBindingUpdateInput,
  ): Promise<AgentProvidersConfig> {
    const ctx = this.terminalContext(agentId)
    const provider = await this.port.getProvider(input.providerId)
    if (!provider) throw new Error(`Unknown provider: ${input.providerId}`)
    resolveRequiredProviderRoute(ctx.harnessId, provider, { convert: true })

    const current = this.getConfig(agentId)
    const existing = current.bindings.find((b) => b.providerId === input.providerId)
    // Changing a setting never turns a provider on: the agent's switch and an import do.
    if (!existing) throw new Error(`Provider is not enabled for this agent: ${input.providerId}`)
    let nextTerminal = existing.terminal
    const nextConvert = input.convert !== undefined ? input.convert : existing.convert

    const fallbackModel = defaultProviderModelId(provider)
    const resolvedMainModel =
      input.mainModel !== undefined ? input.mainModel.trim() : existing.mainModel || fallbackModel

    const updatedBase: AgentProviderBinding = {
      providerId: input.providerId,
      ...(resolvedMainModel ? { mainModel: resolvedMainModel } : {}),
      fastModel:
        input.fastModel !== undefined
          ? input.fastModel?.trim() || null
          : (existing.fastModel ?? null),
      subagentModel:
        input.subagentModel !== undefined
          ? input.subagentModel?.trim() || null
          : (existing.subagentModel ?? null),
      contextWindow:
        input.contextWindow !== undefined
          ? typeof input.contextWindow === 'number' && input.contextWindow > 0
            ? input.contextWindow
            : null
          : (existing.contextWindow ?? null),
      ...(typeof nextConvert === 'boolean' ? { convert: nextConvert } : {}),
    }

    const effectiveRoute = resolveProviderRoute(ctx.harnessId, provider, updatedBase)

    if (input.terminal) {
      if (input.terminal.enabled) {
        if (effectiveRoute.kind !== 'direct') {
          throw new Error('Converted providers cannot be written to terminal configuration')
        }
        // Only one provider binding per agent may own top-level terminal config keys at a time.
        for (const other of current.bindings) {
          if (other.providerId !== input.providerId && other.terminal?.enabled) {
            await this.disableTerminalForBinding(ctx, other)
          }
        }
        nextTerminal = await this.enableTerminalForBinding(
          ctx,
          provider,
          updatedBase,
          effectiveRoute.protocol,
          existing.terminal,
        )
      } else if (existing.terminal?.enabled) {
        await this.disableTerminalForBinding(ctx, existing)
        nextTerminal = {
          enabled: false,
          backedUp: existing.terminal.backedUp,
        }
      } else {
        nextTerminal = {
          enabled: false,
          backedUp: existing.terminal?.backedUp,
        }
      }
    } else if (effectiveRoute.kind !== 'direct' && existing.terminal?.enabled) {
      await this.disableTerminalForBinding(ctx, existing)
      nextTerminal = {
        enabled: false,
        backedUp: existing.terminal.backedUp,
      }
    } else if (effectiveRoute.kind === 'direct' && existing.terminal?.enabled) {
      nextTerminal = await this.enableTerminalForBinding(
        ctx,
        provider,
        updatedBase,
        effectiveRoute.protocol,
        existing.terminal,
      )
    }

    const nextBinding: AgentProviderBinding = {
      ...updatedBase,
      ...(nextTerminal ? { terminal: nextTerminal } : {}),
    }

    const bindings = current.bindings.map((b) => {
      if (b.providerId === input.providerId) return nextBinding
      if (input.terminal?.enabled && b.terminal?.enabled) {
        return {
          ...b,
          terminal: { ...b.terminal, enabled: false },
        }
      }
      return b
    })
    let defaultSelection = current.defaultSelection
    if (
      defaultSelection?.kind === 'provider' &&
      defaultSelection.providerId === input.providerId &&
      input.mainModel !== undefined
    ) {
      defaultSelection = resolvedMainModel
        ? { kind: 'provider', providerId: defaultSelection.providerId, model: resolvedMainModel }
        : { kind: 'provider', providerId: defaultSelection.providerId }
    }
    if (current.officialDisabled === true) {
      const defaultBroken =
        defaultSelection?.kind === 'provider' &&
        defaultSelection.providerId === input.providerId &&
        effectiveRoute.kind === 'unavailable'
      if (!defaultSelection || defaultSelection.kind === 'official' || defaultBroken) {
        defaultSelection = await this.pickFirstUsableDefault(ctx.harnessId, bindings)
      }
    }
    const next: AgentProvidersConfig = {
      bindings,
      ...(defaultSelection ? { defaultSelection } : {}),
      ...(current.officialDisabled === true ? { officialDisabled: true } : {}),
    }
    if (
      ctx.harnessId === 'opencode' &&
      input.mainModel !== undefined &&
      resolvedMainModel !== (existing.mainModel ?? '')
    ) {
      await this.runOpenCodeCacheTask(agentId, async () => {
        this.clearOpenCodeSessionActiveModel(agentId, input.providerId)
      })
    }
    await this.saveConfig(agentId, next)
    return next
  }

  /** 断开智能体与某个服务商的绑定并清理 Kettu 曾写入的终端配置项。 */
  disconnectProvider(agentId: AgentId, providerId: string): Promise<AgentProvidersConfig> {
    return this.runConfigMutation(agentId, () => {
      const current = this.getConfig(agentId)
      return this.applySetSelectedProviders(
        agentId,
        current.bindings.filter((b) => b.providerId !== providerId),
      )
    })
  }

  /** 设置智能体新建会话的默认来源（官方账号或某个已绑定的服务商与模型）。 */
  setDefaultSelection(
    agentId: AgentId,
    choice: AgentDefaultProviderChoice | null,
  ): Promise<AgentProvidersConfig> {
    return this.runConfigMutation(agentId, () => this.applySetDefaultSelection(agentId, choice))
  }

  private async applySetDefaultSelection(
    agentId: AgentId,
    choice: AgentDefaultProviderChoice | null,
  ): Promise<AgentProvidersConfig> {
    const current = this.getConfig(agentId)
    if (choice?.kind === 'provider') {
      if (!current.bindings.some((b) => b.providerId === choice.providerId)) {
        throw new Error(`Provider ${choice.providerId} is not selected for ${agentId}`)
      }
    }
    const next: AgentProvidersConfig = {
      bindings: current.bindings,
      ...(choice ? { defaultSelection: choice } : {}),
      ...(current.officialDisabled === true ? { officialDisabled: true } : {}),
    }
    await this.saveConfig(agentId, next, { defaultSelectionOnly: true })
    return next
  }

  /** Toggles whether `agentId` hides and blocks its official/native source. */
  setOfficialDisabled(agentId: AgentId, disabled: boolean): Promise<AgentProvidersConfig> {
    return this.runConfigMutation(agentId, () => this.applySetOfficialDisabled(agentId, disabled))
  }

  private async applySetOfficialDisabled(
    agentId: AgentId,
    disabled: boolean,
  ): Promise<AgentProvidersConfig> {
    const ctx = this.terminalContext(agentId)
    const current = this.getConfig(agentId)
    let defaultSelection = current.defaultSelection ?? null
    if (disabled && (!defaultSelection || defaultSelection.kind === 'official')) {
      defaultSelection = await this.pickFirstUsableDefault(ctx.harnessId, current.bindings)
    }
    const next: AgentProvidersConfig = {
      bindings: current.bindings,
      ...(defaultSelection ? { defaultSelection } : {}),
      ...(disabled ? { officialDisabled: true } : {}),
    }
    await this.saveConfig(agentId, next)
    return next
  }

  /** The id the provider lists the model under now, for one a running agent knows by another. */
  listedModelSync({ providerId, model }: { providerId: string; model: string }): string {
    const listed = this.port.getProviderSync?.(providerId)?.models ?? []
    return listedModelId(model, (id) => listed.some((one) => one.id === id))
  }

  /**
   * Points bindings, default selections and terminal configs at the new ids of a provider and its
   * models.
   */
  async handleProviderMoved({ fromId, toId, models }: ProviderMoved): Promise<void> {
    for (const id of Object.keys(this.deps.persistence.readAll())) {
      const agentId = id as AgentId
      await this.runConfigMutation(agentId, async () => {
        const current = this.getConfig(agentId)
        const moved = moveProviderRefs(current, fromId, toId, models)
        if (moved === current) return
        const next = { ...moved, bindings: mergeProviderBindings(moved.bindings) }
        const terminal = current.bindings.find(
          (b) => b.providerId === fromId && b.terminal?.enabled,
        )
        const harnessId = this.deps.agents.harnessOf(agentId)
        const writesTerminal = terminal && harnessId && supportsModelProviders(harnessId)
        if (writesTerminal && fromId !== toId) {
          await this.disableTerminalForBinding(this.terminalContext(agentId), terminal)
        }
        await this.saveConfig(agentId, next)
        if (writesTerminal) {
          await this.applyUpdateBinding(agentId, { providerId: toId, terminal: { enabled: true } })
        }
      }).catch((error: unknown) => {
        this.deps.log?.(
          'warn',
          `Could not point ${agentId} at the new id of provider ${fromId}: ${(error as Error).message}`,
        )
      })
    }
    if (fromId === toId) return
    for (const agentId of [...this.openCodeSessionState.keys()]) {
      await this.runOpenCodeCacheTask(agentId, async () => {
        this.clearOpenCodeSessionProvider(agentId, fromId)
      })
    }
  }

  /** Cleans up bindings and defaultSelection referencing a removed provider without resetting officialDisabled. */
  async handleProviderRemoved(providerId: string): Promise<void> {
    const all = this.deps.persistence.readAll()
    const handledOpenCodeAgents = new Set<AgentId>()
    for (const [id, cfg] of Object.entries(all)) {
      if (!cfg) continue
      const agentId = id as AgentId
      const hasBinding = cfg.bindings.some((b) => b.providerId === providerId)
      const isDefault =
        cfg.defaultSelection?.kind === 'provider' && cfg.defaultSelection.providerId === providerId
      if (!hasBinding && !isDefault) continue
      const harnessId = this.deps.agents.harnessOf(agentId)
      if (!harnessId || !supportsModelProviders(harnessId)) continue
      if (harnessId === 'opencode') handledOpenCodeAgents.add(agentId)
      await this.runConfigMutation(agentId, async () => {
        const latest = this.getConfig(agentId)
        const stillBound = latest.bindings.some((b) => b.providerId === providerId)
        const stillDefault =
          latest.defaultSelection?.kind === 'provider' &&
          latest.defaultSelection.providerId === providerId
        if (!stillBound && !stillDefault) return
        const nextSelections = latest.bindings.filter((b) => b.providerId !== providerId)
        await this.applySetSelectedProviders(agentId, nextSelections)
      }).catch(() => {})
    }
    for (const [agentId, byProvider] of [...this.openCodeSessionState.entries()]) {
      if (handledOpenCodeAgents.has(agentId) || !byProvider.has(providerId)) continue
      await this.runOpenCodeCacheTask(agentId, async () => {
        this.clearOpenCodeSessionProvider(agentId, providerId)
      })
      await this.refreshOpenCodeCacheForAgent(agentId, true).catch(() => {})
    }
  }

  /** What tells providers sharing an address apart when a configuration is matched to one. */
  private discoverMatching(
    agentId: AgentId,
  ): Pick<DiscoverContext, 'readProviderKey' | 'boundProviderIds'> {
    return {
      readProviderKey: (providerId) => this.port.readProviderKey(providerId),
      boundProviderIds: this.getConfig(agentId).bindings.map((b) => b.providerId),
    }
  }

  /** 列出从指定智能体配置文件中只读发现的第三方服务商或本机反代。 */
  async discoverForAgent(agentId: AgentId): Promise<DiscoveredConfigProvider[]> {
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return []
    const [presets, existingProviders] = await Promise.all([
      this.port.listPresets().catch(() => []),
      this.port.listProviders().catch(() => []),
    ])
    const found = await discoverConfigProviders({
      ...this.terminalContext(agentId),
      presets,
      existingProviders,
      ...this.discoverMatching(agentId),
    })
    const boundIds = new Set(this.getConfig(agentId).bindings.map((b) => b.providerId))
    return found.filter(
      (item) => !shouldSuppressBoundDiscoveredProvider(item, boundIds, existingProviders),
    )
  }

  /** 只读扫描所有支持模型服务商的智能体配置目录并按文件与条目去重。 */
  async discoverAll(): Promise<DiscoveredConfigProvider[]> {
    const [presets, existingProviders] = await Promise.all([
      this.port.listPresets().catch(() => []),
      this.port.listProviders().catch(() => []),
    ])
    const results: DiscoveredConfigProvider[] = []
    const seen = new Set<string>()
    for (const agentId of this.deps.agents.listAgentIds()) {
      const harnessId = this.deps.agents.harnessOf(agentId)
      if (!harnessId || !supportsModelProviders(harnessId)) continue
      const boundIds = new Set(this.getConfig(agentId).bindings.map((b) => b.providerId))
      const found = await discoverConfigProviders({
        ...this.terminalContext(agentId),
        presets,
        existingProviders,
        ...this.discoverMatching(agentId),
      }).catch(() => [])
      for (const item of found) {
        if (shouldSuppressBoundDiscoveredProvider(item, boundIds, existingProviders)) continue
        const dedupKey = `${item.sourceFile}\0${item.id}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        results.push(item)
      }
    }
    return results
  }

  /** 列出某智能体的终端配置加密备份列表（按时间倒序）。 */
  listTerminalBackups(agentId: AgentId): Promise<SealedConfigBackupSummary[]> {
    return this.deps.backups.list(agentId)
  }

  /** 从指定加密备份恢复智能体的终端配置文件。 */
  restoreTerminalBackup(agentId: AgentId, backupId: string): Promise<void> {
    return this.deps.backups.restore(agentId, backupId)
  }

  /** Imports a read-only discovered provider entry without modifying user config files. */
  async importDiscoveredProvider(params: {
    agentId: AgentId
    discoveredId: string
    name: string
    bindAgent?: boolean
  }): Promise<{ provider: ModelProvider; config: AgentProvidersConfig }> {
    const ctx = this.terminalContext(params.agentId)
    const [presets, existingProviders] = await Promise.all([
      this.port.listPresets().catch(() => []),
      this.port.listProviders().catch(() => []),
    ])
    const found = (
      await scanDiscoveredProvidersWithSecrets({
        ...ctx,
        presets,
        existingProviders,
        ...this.discoverMatching(params.agentId),
      })
    ).find((entry) => entry.discovered.id === params.discoveredId)
    if (!found) {
      throw new Error('The discovered provider entry is no longer present in the config file')
    }

    const { discovered, key } = found
    let provider: ModelProvider
    const existing = discovered.matchedProviderId
      ? await this.port.getProvider(discovered.matchedProviderId)
      : null
    if (discovered.matchedProviderId && !existing)
      throw new Error('Matched provider no longer exists')
    if (existing && (!found.models?.length || canReuseProviderForMerge(existing, discovered))) {
      provider =
        found.models?.length && this.port.mergeProviderModels
          ? await this.port.mergeProviderModels(existing.id, found.models)
          : existing
    } else {
      provider = await this.port.importProvider({
        name: freeProviderName(
          params.name.trim() || discovered.matchedPresetName || discovered.hostLabel,
          existingProviders,
        ),
        ...(discovered.matchedPresetId ? { presetId: discovered.matchedPresetId } : {}),
        endpoints: { [discovered.protocol]: discovered.baseUrl },
        ...(key ? { key } : {}),
        authKind: discovered.authKind,
        ...(discovered.headers && Object.keys(discovered.headers).length > 0
          ? { headers: discovered.headers }
          : {}),
        ...(found.models?.length
          ? { models: found.models }
          : discovered.model
            ? {
                models: [
                  {
                    id: discovered.model,
                    name: discovered.model,
                    ...(discovered.contextWindow
                      ? { contextWindow: discovered.contextWindow }
                      : {}),
                  },
                  ...(discovered.fastModel && discovered.fastModel !== discovered.model
                    ? [{ id: discovered.fastModel, name: discovered.fastModel }]
                    : []),
                ],
              }
            : {}),
      })
    }

    let config = this.getConfig(params.agentId)
    if (params.bindAgent !== false) {
      config = await this.runConfigMutation(params.agentId, async () => {
        const current = this.getConfig(params.agentId)
        if (current.bindings.some((b) => b.providerId === provider.id)) {
          return current
        }
        const mainModel = discovered.model ?? provider.models[0]?.id ?? ''
        return this.applySetSelectedProviders(params.agentId, [
          ...current.bindings,
          {
            providerId: provider.id,
            mainModel,
            ...(discovered.fastModel ? { fastModel: discovered.fastModel } : {}),
            ...(discovered.subagentModel ? { subagentModel: discovered.subagentModel } : {}),
          },
        ])
      })
    }

    return { provider, config }
  }

  /**
   * Builds per-session launch configuration for a selected model provider:
   * - Direct connection (unchanged) when the agent and provider share a protocol;
   * - On-demand local protocol conversion with a per-process session token lease when protocols
   *   differ and conversion is enabled on the binding.
   */
  /**
   * The window Kettu knows for a model of a provider this agent uses, or null. Codex may keep its
   * own over one from public data, and then only its session tells the size.
   */
  contextWindowOf(agentId: AgentId, view: { providerId: string; model: string }): number | null {
    const provider = this.port.getProviderSync?.(view.providerId)
    if (!provider) return null
    const { providerId } = view
    const binding = this.getConfig(agentId).bindings.find((b) => b.providerId === providerId)
    const window = codexWindow(provider, binding ?? { providerId }, view.model)
    const guessed = window?.guessed && this.deps.agents.harnessOf(agentId) === 'codex'
    return window && !guessed ? window.tokens : null
  }

  async prepareSessionLaunch(params: {
    agentId: AgentId
    providerId: string
    model: string
    /** Whether the session's folder is trusted (false applies folder hold on Gemini CLI 0.68+). */
    projectTrusted?: boolean
  }): Promise<PreparedSessionProviderLaunch> {
    const harnessId = this.deps.agents.harnessOf(params.agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) {
      throw new Error(`Model providers are not supported for ${params.agentId}`)
    }
    const provider = await this.port.getProvider(params.providerId)
    if (!provider) throw providerGoneError(params.providerId)
    if (provider.key?.unconfirmed) throw unconfirmedKeyError(provider.name)

    if (!params.model && providerModelsCleared(provider)) {
      throw new Error(
        `No models are ticked for ${provider.name}. Choose models in Settings > Model providers.`,
      )
    }

    const config = this.getConfig(params.agentId)
    const binding: AgentProviderBinding = config.bindings.find(
      (b) => b.providerId === params.providerId,
    ) ?? {
      providerId: params.providerId,
      mainModel: params.model,
    }
    const normalizedParamModel = params.model
      ? stripManagedProviderPrefix(params.providerId, params.model)
      : ''
    const resolvedModel =
      normalizedParamModel ||
      binding.mainModel ||
      provider.models.find((m) => m.enabled)?.id ||
      provider.models[0]?.id ||
      ''
    const modelMeta = routeModelOf(provider, resolvedModel)
    const route = resolveRequiredProviderRoute(harnessId, provider, binding, modelMeta)

    const piUserCompat =
      harnessId === 'pi'
        ? await readPiUserCompat(
            { agentId: params.agentId, harnessId, ...this.userContext(params.agentId) },
            provider.id,
          )
        : undefined

    if (route.kind === 'direct') {
      const protocol = route.protocol
      const endpoint = provider.endpoints[protocol]
      if (!endpoint) {
        throw new Error(`${provider.name} has no ${protocol} endpoint`)
      }
      const apiKey = await this.port.readProviderKey(provider.id)
      if (!provider.isLocal && provider.authKind !== 'none' && !apiKey) {
        throw new Error(`No API key is stored for ${provider.name}`)
      }

      const launch = await this.withHarnessHome(
        params.agentId,
        harnessId,
        buildSessionProviderLaunch({
          harnessId,
          provider,
          binding,
          protocol,
          model: resolvedModel,
          baseUrl: endpoint,
          apiKey,
          user: this.userContext(params.agentId),
          piUserCompat,
        }),
        params.projectTrusted,
      )

      // Refresh cached OpenCode provider mirror and notify host if OPENCODE_CONFIG_CONTENT changed.
      if (harnessId === 'opencode' && launch.opencodeProviderEntry) {
        await this.upsertOpenCodeEntry(
          params.agentId,
          {
            providerKey: launch.opencodeProviderEntry.providerKey,
            config: launch.opencodeProviderEntry.config,
          },
          { providerId: params.providerId, model: resolvedModel },
        )
      }

      return {
        launch,
        providerId: params.providerId,
        protocol,
        model: resolvedModel,
        converted: false,
      }
    }

    const upstreamEndpoint = provider.endpoints[route.upstreamProtocol]
    if (!upstreamEndpoint) {
      throw new Error(`${provider.name} has no ${route.upstreamProtocol} endpoint`)
    }
    const apiKey = await this.port.readProviderKey(provider.id)
    if (!provider.isLocal && provider.authKind !== 'none' && !apiKey) {
      throw new Error(`No API key is stored for ${provider.name}`)
    }
    if (!this.deps.bridge) {
      throw new ProtocolConversionError('Protocol conversion sidecar is unavailable on this host', {
        stage: 'startup',
      })
    }

    const lease = await this.deps.bridge.acquireLease({
      agentId: params.agentId,
      upstreamUrl: upstreamEndpoint,
      agentProtocol: route.agentProtocol,
      upstreamProtocol: route.upstreamProtocol,
      authKind: provider.authKind,
      apiKey,
      headers: provider.headers,
    })

    const launchOrigin = lease.origin
    const bridgeBaseUrl = formatBridgeBaseUrl(launchOrigin, route.agentProtocol)
    // Agent talks to the local sidecar with its per-process bearer token; the real key and
    // upstream custom headers stay inside the sidecar's memory.
    const bridgeProviderView: ModelProvider = {
      ...provider,
      authKind: 'bearer',
      headers: {},
    }
    let launch: SessionProviderLaunchSpec
    try {
      launch = await this.withHarnessHome(
        params.agentId,
        harnessId,
        buildSessionProviderLaunch({
          harnessId,
          provider: bridgeProviderView,
          binding,
          protocol: route.agentProtocol,
          model: resolvedModel,
          baseUrl: bridgeBaseUrl,
          apiKey: lease.token,
          user: this.userContext(params.agentId),
          piUserCompat,
        }),
        params.projectTrusted,
      )
    } catch (error) {
      lease.release()
      throw error
    }

    let unsubOpenCodeOrigin: (() => void) | null = null
    if (harnessId === 'opencode' && launch.opencodeProviderEntry) {
      await this.upsertOpenCodeEntry(
        params.agentId,
        {
          providerKey: launch.opencodeProviderEntry.providerKey,
          config: launch.opencodeProviderEntry.config,
        },
        { providerId: params.providerId, model: resolvedModel },
      )
      const refreshOpenCodeOrigin = (nextOrigin: string): void => {
        try {
          const rebuilt = buildOpenCodeProviderEntry({
            provider: bridgeProviderView,
            binding,
            protocol: route.agentProtocol,
            baseUrl: formatBridgeBaseUrl(nextOrigin, route.agentProtocol),
            apiKey: lease.token,
            model: resolvedModel,
          })
          void this.upsertOpenCodeEntry(
            params.agentId,
            {
              providerKey: rebuilt.providerKey,
              config: rebuilt.config,
            },
            { providerId: params.providerId, model: resolvedModel },
          ).catch((error: unknown) => {
            this.deps.log?.(
              'warn',
              `Could not refresh OpenCode bridge origin for ${params.agentId}: ${(error as Error).message}`,
            )
          })
        } catch (error) {
          this.deps.log?.(
            'warn',
            `Could not rebuild OpenCode bridge entry for ${params.agentId}: ${(error as Error).message}`,
          )
        }
      }
      const unsub = lease.onOriginChange((nextOrigin) => refreshOpenCodeOrigin(nextOrigin))
      this.activeBridgeUnsubs.add(unsub)
      unsubOpenCodeOrigin = () => {
        this.activeBridgeUnsubs.delete(unsub)
        unsub()
      }
      if (lease.origin !== launchOrigin) {
        refreshOpenCodeOrigin(lease.origin)
      }
    }

    const bridgeLease: SessionBridgeLease = {
      token: lease.token,
      upstreamProtocol: route.upstreamProtocol,
      launchOrigin,
      get origin() {
        return lease.origin
      },
      get baseUrl() {
        return formatBridgeBaseUrl(lease.origin, route.agentProtocol)
      },
      onOriginChange: (listener) => lease.onOriginChange(listener),
      release: () => {
        unsubOpenCodeOrigin?.()
        unsubOpenCodeOrigin = null
        lease.release()
      },
    }

    return {
      launch: {
        ...launch,
        bridgeLease,
      },
      providerId: params.providerId,
      protocol: route.upstreamProtocol,
      model: resolvedModel,
      converted: true,
    }
  }

  /**
   * Resolves a per-session provider launch spec for a hidden lightweight task (auto-titles,
   * outline summaries, branch names, report/commit/PR drafts, thought translations) when the
   * chosen agent runs through a Kettu-managed model provider.
   *
   * Returns `undefined` when the task should use the agent's native/official account.
   */
  async prepareLightTaskLaunch(
    params: LightLaunchParams,
  ): Promise<SessionProviderLaunchSpec | undefined> {
    const harnessId = this.deps.agents.harnessOf(params.agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return undefined
    const cfg = await this.offeringConfig(params.agentId)
    const officialDisabled = cfg.officialDisabled === true
    const noProviderError = (): Error =>
      new Error(
        `Official source is disabled for ${this.deps.agents.nameOf(params.agentId)}, and no usable model provider is configured`,
      )
    const findBinding = (providerId: string): AgentProviderBinding | undefined =>
      cfg.bindings.find((b) => b.providerId === providerId)
    const launchFor = async (
      providerId: string,
      model: string,
    ): Promise<SessionProviderLaunchSpec | undefined> => {
      const provider = await this.port.getProvider(providerId).catch(() => null)
      if (!provider || (!model && providerModelsCleared(provider))) return undefined
      const prepared = await this.prepareSessionLaunch({
        agentId: params.agentId,
        providerId,
        model,
      })
      return noteLightLaunch(prepared.launch, provider, prepared.model)
    }

    if (params.model.pinned) {
      const raw = params.model.model?.trim() ?? ''
      const decoded = decodeProviderModelChoice(raw)
      if (decoded) {
        const launch = await launchFor(decoded.providerId, decoded.modelId)
        if (launch) return launch
        if (officialDisabled) throw noProviderError()
        return undefined
      }
      if (!officialDisabled) {
        if (raw === '') return undefined
        if (cfg.defaultSelection?.kind === 'provider') {
          const provider = await this.port
            .getProvider(cfg.defaultSelection.providerId)
            .catch(() => null)
          if (
            provider &&
            (params.missingOfficialSignIn || provider.models.some((m) => m.id === raw))
          ) {
            return launchFor(provider.id, raw)
          }
        }
        if (params.missingOfficialSignIn && cfg.defaultSelection?.kind !== 'official') {
          for (const binding of cfg.bindings) {
            const provider = await this.port.getProvider(binding.providerId).catch(() => null)
            if (provider?.models.some((m) => m.id === raw)) {
              return launchFor(provider.id, raw)
            }
          }
          for (const binding of cfg.bindings) {
            try {
              const launch = await launchFor(binding.providerId, raw)
              if (launch) return launch
            } catch {
              // Skip broken bindings when falling back without an explicit default provider.
            }
          }
        }
        return undefined
      }
      if (raw !== '') {
        if (cfg.defaultSelection?.kind === 'provider') {
          const provider = await this.port
            .getProvider(cfg.defaultSelection.providerId)
            .catch(() => null)
          if (provider?.models.some((m) => m.id === raw)) {
            try {
              const launch = await launchFor(provider.id, raw)
              if (launch) return launch
            } catch {
              // Fall through to other usable bindings before rejecting.
            }
          }
        }
        for (const binding of cfg.bindings) {
          const provider = await this.port.getProvider(binding.providerId).catch(() => null)
          if (provider?.models.some((m) => m.id === raw)) {
            try {
              const launch = await launchFor(provider.id, raw)
              if (launch) return launch
            } catch {
              // Skip broken bindings when probing fallback providers.
            }
          }
        }
      }
    }

    if (params.preferredProvider) {
      const binding = findBinding(params.preferredProvider.providerId)
      const model =
        (params.model.small ? binding?.fastModel?.trim() : '') ||
        params.preferredProvider.model?.trim() ||
        (!params.model.pinned ? params.model.model?.trim() : '') ||
        binding?.mainModel?.trim() ||
        ''
      try {
        const launch = await launchFor(params.preferredProvider.providerId, model)
        if (launch) return launch
      } catch (error) {
        if (!officialDisabled) throw error
      }
    }

    if (cfg.defaultSelection?.kind === 'provider') {
      const binding = findBinding(cfg.defaultSelection.providerId)
      const model =
        (params.model.small ? binding?.fastModel?.trim() : '') ||
        cfg.defaultSelection.model?.trim() ||
        binding?.mainModel?.trim() ||
        ''
      try {
        const launch = await launchFor(cfg.defaultSelection.providerId, model)
        if (launch) return launch
      } catch (error) {
        if (!officialDisabled) throw error
      }
    }

    if (
      (officialDisabled ||
        (params.missingOfficialSignIn && cfg.defaultSelection?.kind !== 'official')) &&
      cfg.bindings.length > 0
    ) {
      for (const binding of cfg.bindings) {
        const model =
          (params.model.small ? binding.fastModel?.trim() : '') || binding.mainModel?.trim() || ''
        try {
          const launch = await launchFor(binding.providerId, model)
          if (launch) return launch
        } catch {
          // Skip unconfigured or broken bindings when probing fallback providers.
        }
      }
    }

    if (officialDisabled) {
      throw noProviderError()
    }

    return undefined
  }

  /** Runs a hidden lightweight task on the agent's provider; see `runLightLaunch`. */
  runLightTaskWithProvider<T>(
    params: LightLaunchParams,
    execute: (providerLaunch: SessionProviderLaunchSpec | undefined) => Promise<T>,
  ): Promise<T> {
    const host = {
      refused: this.refusedLightModels,
      prepare: (asked: LightLaunchParams) => this.prepareLightTaskLaunch(asked),
      log: (message: string) => this.deps.log?.('warn', message),
    }
    return runLightLaunch(host, params, execute)
  }

  /** Where the agent's own folders are, for a harness that runs on a mirror of one of them. */
  private userContext(agentId: AgentId): ProviderUserContext {
    return {
      home: this.deps.home ?? os.homedir(),
      env: this.deps.agents.envOf(agentId),
      platform: this.deps.platform,
      configDir: this.deps.agents.configDirOf(agentId),
    }
  }

  /** Gemini CLI on a provider runs with a home of Kettu's own, so it never writes the user's settings. */
  private async withHarnessHome(
    agentId: AgentId,
    harnessId: HarnessId,
    launch: SessionProviderLaunchSpec,
    projectTrusted?: boolean,
  ): Promise<SessionProviderLaunchSpec> {
    if (harnessId !== 'gemini') return launch
    if (!this.deps.harnessHomes) {
      throw new Error('Gemini CLI cannot use a model provider on this host')
    }
    const agentEnv = this.deps.agents.envOf(agentId)
    const userHome =
      getEnv(agentEnv, 'GEMINI_CLI_HOME', this.deps.platform)?.trim() ||
      this.deps.home ||
      os.homedir()
    const held = projectTrusted === false
    const safeAgentId = agentId.replace(/[^\w.~-]/g, '_')
    const root = path.join(
      this.deps.harnessHomes,
      'gemini',
      held ? `${safeAgentId}-held` : safeAgentId,
    )
    const home = await geminiProviderHome(
      root,
      userHome,
      launch.env.GEMINI_MODEL,
      held
        ? { platform: this.deps.platform, ignoreLocalEnv: true, enforceFolderTrust: true }
        : { platform: this.deps.platform },
    )
    // For trusted folders, point Gemini CLI directly at the user's real trustedFolders.json so
    // trust updates apply immediately even on Windows where file symlinks fall back to copyFile.
    // For untrusted (held) folders, leave GEMINI_CLI_TRUSTED_FOLDERS_PATH unset so folderConfigOff's
    // empty trust list stays in effect.
    const existingTrustedPath =
      getEnv(launch.env, 'GEMINI_CLI_TRUSTED_FOLDERS_PATH', this.deps.platform)?.trim() ||
      getEnv(agentEnv, 'GEMINI_CLI_TRUSTED_FOLDERS_PATH', this.deps.platform)?.trim()
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    return {
      ...launch,
      env: {
        ...launch.env,
        GEMINI_CLI_HOME: home,
        ...(held || existingTrustedPath
          ? {}
          : {
              GEMINI_CLI_TRUSTED_FOLDERS_PATH: p.join(userHome, '.gemini', 'trustedFolders.json'),
            }),
      },
    }
  }

  private async enableTerminalForBinding(
    ctx: TerminalConfigContext,
    provider: ModelProvider,
    binding: AgentProviderBinding,
    protocol: ProviderProtocol,
    previous?: AgentProviderBinding['terminal'],
  ): Promise<NonNullable<AgentProviderBinding['terminal']>> {
    const endpoint = provider.endpoints[protocol]
    if (!endpoint) {
      throw new Error(`${provider.name} has no ${protocol} endpoint`)
    }
    if (provider.key?.unconfirmed) throw unconfirmedKeyError(provider.name)
    // 始终读取真实密钥，绝不对本机反代强行清空令牌；仅远程且需要鉴权时强制要求存在密钥。
    const directKey = await this.port.readProviderKey(provider.id)
    if (!provider.isLocal && provider.authKind !== 'none' && !directKey) {
      throw new Error(`No API key is stored for ${provider.name}`)
    }
    const { backupId, written } = await this.writeTerminal({
      ...ctx,
      provider,
      binding,
      protocol,
      baseUrl: endpoint,
      token: directKey,
      backups: this.deps.backups,
    })
    if (written) {
      await this.deps.onTerminalConfigChanged?.(ctx.agentId, false)
    }
    return {
      enabled: true,
      backedUp: Boolean(previous?.backedUp || backupId !== null),
    }
  }

  private writeTerminal(params: TerminalWriteParams) {
    const { codexCatalogs } = this.deps
    return codexCatalogs && params.harnessId === 'codex'
      ? codexCatalogs.writeConfig(params)
      : writeTerminalProviderConfig(params)
  }

  private async terminalCleared(agentId: AgentId): Promise<void> {
    await this.deps.codexCatalogs?.remove(agentId)
    await this.deps.onTerminalConfigChanged?.(agentId, true)
  }

  private async disableTerminalForBinding(
    ctx: TerminalConfigContext,
    binding: AgentProviderBinding,
  ): Promise<void> {
    if (binding.terminal?.enabled) {
      const cleared = await clearTerminalProviderConfig({
        ...ctx,
        providerId: binding.providerId,
        backups: this.deps.backups,
      }).catch(() => false)
      if (cleared) {
        await this.terminalCleared(ctx.agentId)
      }
    }
  }
}
