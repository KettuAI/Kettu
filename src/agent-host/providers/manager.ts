// Coordinates per-agent provider bindings, terminal config synchronization (including gateway key
// revocation and port changes), external config discovery/import, and session token lifecycle.

import type {
  AgentDefaultProviderChoice,
  AgentProviderBinding,
  AgentProviderBindingUpdateInput,
  AgentProviderSelectionInput,
  AgentProvidersConfig,
  DiscoveredConfigProvider,
  TerminalConfigMode,
} from '@shared/agent-providers'
import { supportsModelProviders } from '@shared/agent-providers'
import type { Platform } from '@shared/platform'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, HarnessId } from '@shared/thread'
import type { SealedConfigBackups, SealedConfigBackupSummary } from '../config-backup'
import type { Env } from '../find-command'
import {
  buildSessionProviderLaunch,
  clearTerminalProviderConfig,
  discoverConfigProviders,
  requireCompatibleProtocol,
  scanDiscoveredProvidersWithSecrets,
  updateTerminalGatewayUrl,
  writeTerminalProviderConfig,
  type SessionProviderLaunchSpec,
  type TerminalConfigContext,
} from './adapters'
import { gatewayProtocolBaseUrl, type ProviderLibraryPort, type SessionTokenSource } from './port'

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

export interface AgentProviderManagerDeps {
  agents: AgentContextResolver
  persistence: AgentProvidersPersistence
  platform: Platform
  home?: string
  port: ProviderLibraryPort
  backups: SealedConfigBackups
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
  onChange?: (agentId: AgentId, config: AgentProvidersConfig) => void
}

export interface ActiveSessionProviderLease {
  launch: SessionProviderLaunchSpec
  token: string
  providerId: string
  protocol: ReturnType<typeof requireCompatibleProtocol>
  model: string
  release(): Promise<void>
}

export class AgentProviderManager {
  private port: ProviderLibraryPort
  private unsubRevoke: (() => void) | null = null
  private unsubPort: (() => void) | null = null

  constructor(private readonly deps: AgentProviderManagerDeps) {
    this.port = deps.port
    this.attachPortListeners()
  }

  /** Attaches or replaces the host provider library and gateway port once initialized. */
  setPort(port: ProviderLibraryPort): void {
    this.unsubRevoke?.()
    this.unsubPort?.()
    this.port = port
    this.attachPortListeners()
  }

  dispose(): void {
    this.unsubRevoke?.()
    this.unsubPort?.()
    this.unsubRevoke = null
    this.unsubPort = null
  }

  private attachPortListeners(): void {
    this.unsubRevoke = this.port.onGatewayKeyRevoked((keyId) => {
      void this.handleGatewayKeyRevoked(keyId).catch((error: unknown) => {
        this.deps.log?.(
          'warn',
          `Failed to clean up terminal config after gateway key revocation: ${(error as Error).message}`,
        )
      })
    })
    this.unsubPort = this.port.onGatewayPortChanged((_port, baseUrl) => {
      void this.handleGatewayPortChanged(baseUrl).catch((error: unknown) => {
        this.deps.log?.(
          'warn',
          `Failed to update terminal configs after gateway port change: ${(error as Error).message}`,
        )
      })
    })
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

  private async saveConfig(agentId: AgentId, next: AgentProvidersConfig): Promise<void> {
    await this.deps.persistence.write(agentId, next)
    this.deps.onChange?.(agentId, next)
  }

  /**
   * Replaces the selected set of providers for an agent. Existing bindings retain their
   * configuration; unselected providers are disconnected and their terminal config cleaned up.
   */
  async setSelectedProviders(
    agentId: AgentId,
    selections: readonly AgentProviderSelectionInput[],
  ): Promise<AgentProvidersConfig> {
    const ctx = this.terminalContext(agentId)
    const current = this.getConfig(agentId)
    const byId = new Map(current.bindings.map((b) => [b.providerId, b]))
    const nextIds = new Set(selections.map((s) => s.providerId))

    // Clean up terminal configs and revoke dedicated keys for removed providers.
    for (const removed of current.bindings) {
      if (nextIds.has(removed.providerId)) continue
      await this.disableTerminalForBinding(ctx, removed)
    }

    const nextBindings: AgentProviderBinding[] = []
    for (const sel of selections) {
      const provider = await this.port.getProvider(sel.providerId)
      if (!provider) continue
      requireCompatibleProtocol(ctx.harnessId, provider)
      const prev = byId.get(sel.providerId)
      const fallbackModel =
        provider.models.find((m) => m.enabled)?.id ?? provider.models[0]?.id ?? ''
      const mainModel = sel.mainModel?.trim() || prev?.mainModel || fallbackModel
      nextBindings.push({
        providerId: sel.providerId,
        mainModel,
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
        ...(prev?.terminal ? { terminal: prev.terminal } : {}),
      })
    }

    let defaultSelection = current.defaultSelection ?? null
    if (defaultSelection?.kind === 'provider' && !nextIds.has(defaultSelection.providerId)) {
      defaultSelection = null
    }

    const next: AgentProvidersConfig = {
      bindings: nextBindings,
      ...(defaultSelection ? { defaultSelection } : {}),
    }
    await this.saveConfig(agentId, next)
    return next
  }

  /**
   * Updates one provider binding's models, context window, and "Also write to terminal config".
   */
  async updateBinding(
    agentId: AgentId,
    input: AgentProviderBindingUpdateInput,
  ): Promise<AgentProvidersConfig> {
    const ctx = this.terminalContext(agentId)
    const provider = await this.port.getProvider(input.providerId)
    if (!provider) throw new Error(`Unknown provider: ${input.providerId}`)
    const protocol = requireCompatibleProtocol(ctx.harnessId, provider)

    const current = this.getConfig(agentId)
    const existing = current.bindings.find((b) => b.providerId === input.providerId)
    let nextTerminal = existing?.terminal

    const updatedBase: AgentProviderBinding = {
      providerId: input.providerId,
      mainModel: input.mainModel.trim(),
      fastModel: input.fastModel?.trim() || null,
      subagentModel: input.subagentModel?.trim() || null,
      contextWindow:
        typeof input.contextWindow === 'number' && input.contextWindow > 0
          ? input.contextWindow
          : null,
    }

    if (input.terminal) {
      if (input.terminal.enabled) {
        // Only one provider binding per agent should own Claude/Codex top-level terminal keys.
        for (const other of current.bindings) {
          if (other.providerId !== input.providerId && other.terminal?.enabled) {
            await this.disableTerminalForBinding(ctx, other)
          }
        }
        nextTerminal = await this.enableTerminalForBinding(
          ctx,
          provider,
          updatedBase,
          protocol,
          input.terminal.mode,
          existing?.terminal,
        )
      } else if (existing?.terminal?.enabled) {
        await this.disableTerminalForBinding(ctx, existing)
        nextTerminal = {
          enabled: false,
          mode: input.terminal.mode,
          gatewayKeyId: null,
          backedUp: existing.terminal.backedUp,
        }
      } else {
        nextTerminal = {
          enabled: false,
          mode: input.terminal.mode,
          gatewayKeyId: null,
          backedUp: existing?.terminal?.backedUp,
        }
      }
    }

    const nextBinding: AgentProviderBinding = {
      ...updatedBase,
      ...(nextTerminal ? { terminal: nextTerminal } : {}),
    }

    const others = current.bindings.map((b) => {
      if (b.providerId === input.providerId) return nextBinding
      if (input.terminal?.enabled && b.terminal?.enabled) {
        return {
          ...b,
          terminal: { ...b.terminal, enabled: false, gatewayKeyId: null },
        }
      }
      return b
    })
    const bindings = existing ? others : [...others, nextBinding]
    const next: AgentProvidersConfig = {
      bindings,
      ...(current.defaultSelection ? { defaultSelection: current.defaultSelection } : {}),
    }
    await this.saveConfig(agentId, next)
    return next
  }

  /** Disconnects a single provider from an agent and removes any managed terminal config lines. */
  async disconnectProvider(agentId: AgentId, providerId: string): Promise<AgentProvidersConfig> {
    const current = this.getConfig(agentId)
    return this.setSelectedProviders(
      agentId,
      current.bindings.filter((b) => b.providerId !== providerId),
    )
  }

  /** Sets the new-session default selection for an agent (official or a bound provider/model). */
  async setDefaultSelection(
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
    }
    await this.saveConfig(agentId, next)
    return next
  }

  /** Lists redacted third-party providers found in an agent's own config files. */
  async discoverForAgent(agentId: AgentId): Promise<DiscoveredConfigProvider[]> {
    const harnessId = this.deps.agents.harnessOf(agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) return []
    const [presets, existingProviders] = await Promise.all([
      this.port.listPresets().catch(() => []),
      this.port.listProviders().catch(() => []),
    ])
    const found = await discoverConfigProviders({
      ...this.terminalContext(agentId),
      gatewayBaseUrl: this.port.gatewayStatus().url,
      presets,
      existingProviders,
    })
    const boundIds = new Set(this.getConfig(agentId).bindings.map((b) => b.providerId))
    // Once a discovered entry matches a library provider already bound to this agent, stop
    // prompting to re-import it even if the user chose to keep the original config file untouched.
    return found.filter((item) => !item.matchedProviderId || !boundIds.has(item.matchedProviderId))
  }

  /**
   * Read-only scan across every registered provider-capable agent's config folder, deduplicating
   * shared config files so Settings > Model providers shows each discovered entry once.
   */
  async discoverAll(): Promise<DiscoveredConfigProvider[]> {
    const [presets, existingProviders] = await Promise.all([
      this.port.listPresets().catch(() => []),
      this.port.listProviders().catch(() => []),
    ])
    const gatewayBaseUrl = this.port.gatewayStatus().url
    const results: DiscoveredConfigProvider[] = []
    const seen = new Set<string>()
    for (const agentId of this.deps.agents.listAgentIds()) {
      const harnessId = this.deps.agents.harnessOf(agentId)
      if (!harnessId || !supportsModelProviders(harnessId)) continue
      const boundIds = new Set(this.getConfig(agentId).bindings.map((b) => b.providerId))
      const found = await discoverConfigProviders({
        ...this.terminalContext(agentId),
        gatewayBaseUrl,
        presets,
        existingProviders,
      }).catch(() => [])
      for (const item of found) {
        if (item.matchedProviderId && boundIds.has(item.matchedProviderId)) continue
        const dedupKey = `${item.sourceFile}\0${item.protocol}\0${item.baseUrl}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        results.push(item)
      }
    }
    return results
  }

  /** Lists encrypted terminal-config backups recorded for an agent, newest first. */
  listTerminalBackups(agentId: AgentId): Promise<SealedConfigBackupSummary[]> {
    return this.deps.backups.list(agentId)
  }

  /** Restores an agent's terminal config file from a recorded encrypted backup. */
  restoreTerminalBackup(agentId: AgentId, backupId: string): Promise<void> {
    return this.deps.backups.restore(agentId, backupId)
  }

  /**
   * Imports a discovered config-file provider into Kettu's provider library and attaches it to the
   * agent (unless `bindAgent === false`). Never modifies the original config file.
   */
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
        gatewayBaseUrl: this.port.gatewayStatus().url,
        presets,
        existingProviders,
      })
    ).find((entry) => entry.discovered.id === params.discoveredId)
    if (!found) {
      throw new Error('The discovered provider entry is no longer present in the config file')
    }

    const { discovered, key } = found
    let provider: ModelProvider
    if (discovered.matchedProviderId) {
      const existing = await this.port.getProvider(discovered.matchedProviderId)
      if (!existing) throw new Error('Matched provider no longer exists')
      provider = existing
    } else {
      provider = await this.port.importProvider({
        name: params.name.trim() || discovered.matchedPresetName || discovered.hostLabel,
        ...(discovered.matchedPresetId ? { presetId: discovered.matchedPresetId } : {}),
        endpoints: { [discovered.protocol]: discovered.baseUrl },
        ...(key ? { key } : {}),
        local: discovered.isLocalGateway,
        ...(discovered.model
          ? {
              models: [
                {
                  id: discovered.model,
                  name: discovered.model,
                  ...(discovered.contextWindow ? { contextWindow: discovered.contextWindow } : {}),
                },
                ...(discovered.fastModel && discovered.fastModel !== discovered.model
                  ? [{ id: discovered.fastModel, name: discovered.fastModel }]
                  : []),
              ],
            }
          : {}),
      })
    }

    // Attach to the agent if requested, compatible, and not already bound.
    const current = this.getConfig(params.agentId)
    let config = current
    if (params.bindAgent !== false && !current.bindings.some((b) => b.providerId === provider.id)) {
      const mainModel = discovered.model ?? provider.models[0]?.id ?? ''
      config = await this.setSelectedProviders(params.agentId, [
        ...current.bindings,
        {
          providerId: provider.id,
          mainModel,
          ...(discovered.fastModel ? { fastModel: discovered.fastModel } : {}),
          ...(discovered.subagentModel ? { subagentModel: discovered.subagentModel } : {}),
          ...(discovered.contextWindow ? { contextWindow: discovered.contextWindow } : {}),
        },
      ])
    }

    return { provider, config }
  }

  /**
   * Issues a per-process session token and builds the adapter launch config for a Kettu session.
   * Call `lease.release()` when the agent session process exits so the token is invalidated.
   */
  async prepareSessionLaunch(params: {
    agentId: AgentId
    providerId: string
    model: string
    sessionId: string
    projectPath: string
  }): Promise<ActiveSessionProviderLease> {
    const harnessId = this.deps.agents.harnessOf(params.agentId)
    if (!harnessId || !supportsModelProviders(harnessId)) {
      throw new Error(`Model providers are not supported for ${params.agentId}`)
    }
    const provider = await this.port.getProvider(params.providerId)
    if (!provider) throw new Error(`Provider ${params.providerId} not found`)
    const protocol = requireCompatibleProtocol(harnessId, provider)
    const config = this.getConfig(params.agentId)
    const binding: AgentProviderBinding = config.bindings.find(
      (b) => b.providerId === params.providerId,
    ) ?? {
      providerId: params.providerId,
      mainModel: params.model,
    }
    const source: SessionTokenSource = {
      agent: params.agentId,
      session: params.sessionId,
      project: params.projectPath,
    }
    const issued = await this.port.issueSessionToken({ providerId: params.providerId, source })
    const resolvedModel = params.model || binding.mainModel
    const launch = buildSessionProviderLaunch({
      harnessId,
      provider,
      binding,
      protocol,
      model: resolvedModel,
      gatewayBaseUrl: issued.gatewayUrl,
      sessionToken: issued.token,
    })
    let released = false
    return {
      launch,
      token: issued.token,
      providerId: params.providerId,
      protocol,
      model: resolvedModel,
      release: async () => {
        if (released) return
        released = true
        await this.port.revokeSessionToken(issued.token).catch(() => {})
      },
    }
  }

  private async enableTerminalForBinding(
    ctx: TerminalConfigContext,
    provider: ModelProvider,
    binding: AgentProviderBinding,
    protocol: ReturnType<typeof requireCompatibleProtocol>,
    mode: TerminalConfigMode,
    previous?: AgentProviderBinding['terminal'],
  ): Promise<NonNullable<AgentProviderBinding['terminal']>> {
    // Revoke any old dedicated gateway key before issuing a fresh one or switching to direct mode.
    if (previous?.gatewayKeyId) {
      await this.port.revokeGatewayKey(previous.gatewayKeyId).catch(() => {})
    }

    if (mode === 'gateway') {
      const agentName = this.deps.agents.nameOf(ctx.agentId)
      const issued = await this.port.createTerminalGatewayKey({
        name: `${agentName} (${provider.name})`,
        providerId: provider.id,
        agentId: ctx.agentId,
      })
      const baseUrl = gatewayProtocolBaseUrl(issued.gatewayUrl, protocol)
      try {
        const { backupId } = await writeTerminalProviderConfig({
          ...ctx,
          provider,
          binding,
          protocol,
          baseUrl,
          token: issued.secret,
          backups: this.deps.backups,
        })
        return {
          enabled: true,
          mode: 'gateway',
          gatewayKeyId: issued.id,
          backedUp: Boolean(previous?.backedUp || backupId !== null),
        }
      } catch (error) {
        await this.port.revokeGatewayKey(issued.id).catch(() => {})
        throw error
      }
    }

    const endpoint = provider.endpoints[protocol]
    if (!endpoint) {
      throw new Error(`${provider.name} has no ${protocol} endpoint`)
    }
    const directKey = provider.isLocal ? null : await this.port.readProviderKey(provider.id)
    if (!provider.isLocal && !directKey) {
      throw new Error(`No API key is stored for ${provider.name}`)
    }
    const { backupId } = await writeTerminalProviderConfig({
      ...ctx,
      provider,
      binding,
      protocol,
      baseUrl: endpoint,
      token: directKey,
      backups: this.deps.backups,
    })
    return {
      enabled: true,
      mode: 'direct',
      gatewayKeyId: null,
      backedUp: Boolean(previous?.backedUp || backupId !== null),
    }
  }

  private async disableTerminalForBinding(
    ctx: TerminalConfigContext,
    binding: AgentProviderBinding,
  ): Promise<void> {
    if (binding.terminal?.gatewayKeyId) {
      await this.port.revokeGatewayKey(binding.terminal.gatewayKeyId).catch(() => {})
    }
    if (binding.terminal?.enabled) {
      await clearTerminalProviderConfig({
        ...ctx,
        providerId: binding.providerId,
        backups: this.deps.backups,
      }).catch(() => {})
    }
  }

  /**
   * When a user revokes a gateway key used by an agent's "Also write to terminal config",
   * turns that switch off and removes the lines Kettu wrote to the terminal config file.
   */
  async handleGatewayKeyRevoked(keyId: string): Promise<void> {
    const all = this.deps.persistence.readAll()
    for (const [rawId, config] of Object.entries(all)) {
      if (!config) continue
      const agentId = rawId as AgentId
      let changed = false
      const bindings: AgentProviderBinding[] = []
      for (const binding of config.bindings) {
        if (binding.terminal?.enabled && binding.terminal.gatewayKeyId === keyId) {
          const harnessId = this.deps.agents.harnessOf(agentId)
          if (harnessId && supportsModelProviders(harnessId)) {
            await clearTerminalProviderConfig({
              ...this.terminalContext(agentId),
              providerId: binding.providerId,
              backups: this.deps.backups,
            }).catch(() => {})
          }
          bindings.push({
            ...binding,
            terminal: {
              ...binding.terminal,
              enabled: false,
              gatewayKeyId: null,
            },
          })
          changed = true
        } else {
          bindings.push(binding)
        }
      }
      if (changed) {
        await this.saveConfig(agentId, {
          ...config,
          bindings,
        })
      }
    }
  }

  /**
   * When the local Kettu gateway restarts on a new port, updates every agent terminal config
   * currently configured in `gateway` mode so terminal CLI runs keep reaching the gateway.
   */
  async handleGatewayPortChanged(newGatewayBaseUrl: string): Promise<void> {
    const all = this.deps.persistence.readAll()
    for (const [rawId, config] of Object.entries(all)) {
      if (!config) continue
      const agentId = rawId as AgentId
      const harnessId = this.deps.agents.harnessOf(agentId)
      if (!harnessId || !supportsModelProviders(harnessId)) continue
      for (const binding of config.bindings) {
        if (!binding.terminal?.enabled || binding.terminal.mode !== 'gateway') continue
        const provider = await this.port.getProvider(binding.providerId)
        if (!provider) continue
        const protocol = requireCompatibleProtocol(harnessId, provider)
        await updateTerminalGatewayUrl({
          ...this.terminalContext(agentId),
          providerId: binding.providerId,
          protocol,
          newGatewayBaseUrl,
          backups: this.deps.backups,
        }).catch(() => {})
      }
    }
  }
}
