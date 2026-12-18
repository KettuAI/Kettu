import type { AgentProviderBinding, AgentProvidersConfig } from './agent-providers'
import type { ModelProvider, ProviderCreateInput } from './providers'

export type ProviderBindFailurePhase = 'bind' | 'disable_official'

export interface PendingCreatedProvider {
  provider: ModelProvider
  bound: boolean
  phase: ProviderBindFailurePhase
}

export interface AgentProviderSelectionInput {
  providerId: string
  mainModel?: string
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
  convert?: boolean
}

export type ProviderBindErrorMessageKey =
  | 'providers.add.bindFailed'
  | 'providers.add.disableOfficialFailed'
  | 'providers.add.disableNativeFailed'

export class ProviderBindError extends Error {
  readonly provider: ModelProvider
  readonly bound: boolean
  readonly phase: ProviderBindFailurePhase
  override readonly cause: unknown

  constructor(params: {
    provider: ModelProvider
    bound: boolean
    phase: ProviderBindFailurePhase
    cause: unknown
  }) {
    super(
      params.cause instanceof Error
        ? params.cause.message
        : typeof params.cause === 'string'
          ? params.cause
          : 'Failed to bind provider',
    )
    this.name = 'ProviderBindError'
    this.provider = params.provider
    this.bound = params.bound
    this.phase = params.phase
    this.cause = params.cause
  }
}

export function isProviderBindError(error: unknown): error is ProviderBindError {
  return error instanceof ProviderBindError
}

export function providerBindErrorMessageKey(
  phase: ProviderBindFailurePhase,
  isNativeProviders: boolean,
): ProviderBindErrorMessageKey {
  if (phase === 'bind') return 'providers.add.bindFailed'
  return isNativeProviders
    ? 'providers.add.disableNativeFailed'
    : 'providers.add.disableOfficialFailed'
}

/**
 * Builds the deduplicated `agentProviders.setSelected` payload that preserves existing bindings
 * and includes `providerId` without duplicating it across retries.
 */
export function buildAgentProviderSelections(
  bindings: readonly AgentProviderBinding[],
  providerId: string,
): AgentProviderSelectionInput[] {
  const seen = new Set<string>()
  const selections: AgentProviderSelectionInput[] = []
  for (const b of bindings) {
    if (seen.has(b.providerId)) continue
    seen.add(b.providerId)
    selections.push({
      providerId: b.providerId,
      ...(b.mainModel ? { mainModel: b.mainModel } : {}),
      fastModel: b.fastModel ?? null,
      subagentModel: b.subagentModel ?? null,
      contextWindow: b.contextWindow ?? null,
      ...(b.convert !== undefined ? { convert: b.convert } : {}),
    })
  }
  if (!seen.has(providerId)) {
    selections.push({ providerId })
  }
  return selections
}

export interface CreateAndBindAgentProviderDeps {
  createProvider: (input: ProviderCreateInput) => Promise<ModelProvider>
  reloadProviders: () => Promise<void>
  getBindings: () => readonly AgentProviderBinding[]
  setSelected: (selections: AgentProviderSelectionInput[]) => Promise<AgentProvidersConfig>
  applyAgentConfig: (config: AgentProvidersConfig) => void
  ensureBridge: (provider: ModelProvider, config: AgentProvidersConfig) => void
  disableOfficial: () => Promise<unknown>
  reloadAgentConfig: () => Promise<void>
}

export interface CreateAndBindAgentProviderParams {
  input: ProviderCreateInput
  disableOfficial?: boolean
  /** Reused when retrying binding after global provider creation already succeeded. */
  createdProvider?: { provider: ModelProvider; bound: boolean } | null
}

/**
 * Creates a global provider (unless already created by a prior attempt), binds it to the target
 * agent, and optionally disables the agent's official/native provider. Failures after creation
 * reload the agent config and throw `ProviderBindError` carrying the created provider so the UI
 * stays open and retries only the unfinished step without duplicating the global provider.
 */
export async function createAndBindAgentProvider(
  deps: CreateAndBindAgentProviderDeps,
  params: CreateAndBindAgentProviderParams,
): Promise<ModelProvider> {
  let added: ModelProvider
  let bound: boolean

  if (params.createdProvider) {
    added = params.createdProvider.provider
    bound = params.createdProvider.bound
  } else {
    added = await deps.createProvider(params.input)
    await deps.reloadProviders().catch(() => {})
    bound = false
  }

  if (!bound) {
    try {
      const selections = buildAgentProviderSelections(deps.getBindings(), added.id)
      const nextCfg = await deps.setSelected(selections)
      deps.applyAgentConfig(nextCfg)
      deps.ensureBridge(added, nextCfg)
      bound = true
    } catch (cause) {
      await deps.reloadAgentConfig().catch(() => {})
      throw new ProviderBindError({
        provider: added,
        bound: false,
        phase: 'bind',
        cause,
      })
    }
  }

  if (params.disableOfficial === true) {
    try {
      await deps.disableOfficial()
    } catch (cause) {
      await deps.reloadAgentConfig().catch(() => {})
      throw new ProviderBindError({
        provider: added,
        bound: true,
        phase: 'disable_official',
        cause,
      })
    }
  }

  return added
}
