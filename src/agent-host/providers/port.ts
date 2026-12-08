// Host-internal port connecting agent-side provider adapters and sessions to the
// host's ProviderLibraryService and GatewayManagerService.

import type { GatewayStatus } from '@shared/gateway'
import type {
  ModelPrice,
  ModelProvider,
  ModelReasoningLevel,
  ProviderAuthKind,
  ProviderCreateInput,
  ProviderEndpoints,
  ProviderModel,
  ProviderPreset,
  ProviderProtocol,
  ProviderUpdatePatch,
} from '@shared/providers'
import type { AgentId } from '@shared/thread'
import type { GatewayManagerService } from '../gateway'
import type { ProviderLibraryService } from './index'

export interface SessionTokenSource {
  agent: AgentId
  session: string
  project: string
}

export interface IssuedSessionToken {
  token: string
  gatewayUrl: string
}

export interface IssuedGatewayKey {
  id: string
  secret: string
  gatewayUrl: string
}

export interface ImportProviderPayload {
  name: string
  presetId?: string | null
  endpoints: ProviderEndpoints
  authKind?: ProviderAuthKind
  key?: string | null
  local?: boolean
  models?: readonly {
    id: string
    name?: string
    contextWindow?: number | null
    maxOutputTokens?: number | null
    reasoning?: boolean
    reasoningLevels?: readonly ModelReasoningLevel[]
    protocols?: readonly ProviderProtocol[]
    price?: ModelPrice | null
  }[]
}

export type ProviderPresetHint = Pick<ProviderPreset, 'id' | 'name' | 'endpoints'> & {
  models?: ProviderPreset['models']
}

/** Structured error thrown when Kettu's local gateway cannot serve a session or terminal setup. */
export class GatewayUnavailableError extends Error {
  readonly code = 'gateway_unavailable' as const
  readonly status: GatewayStatus

  constructor(status: GatewayStatus, message?: string) {
    super(message ?? status.error ?? 'Kettu local gateway is not running')
    this.name = 'GatewayUnavailableError'
    this.status = status
  }
}

export interface ProviderLibraryPort {
  /** Lists all configured providers (redacted views without secrets). */
  listProviders(): Promise<ModelProvider[]>
  /** Gets one configured provider by id, or null if absent. */
  getProvider(providerId: string): Promise<ModelProvider | null>
  /** Lists known vendor presets for endpoint recognition during config discovery. */
  listPresets(): Promise<readonly ProviderPresetHint[]>
  /** Reads the decrypted API key for a provider (host-only, used solely for direct terminal config). */
  readProviderKey(providerId: string): Promise<string | null>
  /** Current status of the local Kettu gateway. */
  gatewayStatus(): GatewayStatus
  /** Issues a per-process random session token bound to a provider and session source. */
  issueSessionToken(params: {
    providerId: string
    source: SessionTokenSource
  }): Promise<IssuedSessionToken>
  /** Revokes a previously issued session token when the agent process exits. */
  revokeSessionToken(token: string): Promise<void>
  /** Creates a dedicated auto-generated gateway key scoped to one provider for terminal config. */
  createTerminalGatewayKey(params: {
    name: string
    providerId: string
    agentId: AgentId
  }): Promise<IssuedGatewayKey>
  /** Revokes a gateway key by id. */
  revokeGatewayKey(keyId: string): Promise<void>
  /** Imports a discovered/migrated provider into the library and returns its view. */
  importProvider(input: ImportProviderPayload): Promise<ModelProvider>
  /** Updates an existing library provider (e.g. merging newly discovered endpoints or models). */
  updateProvider?(providerId: string, patch: ProviderUpdatePatch): Promise<ModelProvider>
  /** Subscribes to gateway key revocations initiated from Settings > Model providers. */
  onGatewayKeyRevoked(listener: (keyId: string) => void): () => void
  /** Subscribes to gateway port changes so managed terminal configs stay updated. */
  onGatewayPortChanged(listener: (port: number, baseUrl: string) => void): () => void
}

function toCreateInput(input: ImportProviderPayload): ProviderCreateInput {
  const models: ProviderModel[] | undefined = input.models?.map((m) => ({
    id: m.id,
    ...(m.name ? { name: m.name } : {}),
    contextWindow: m.contextWindow ?? null,
    ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
    ...(m.reasoningLevels && m.reasoningLevels.length > 0
      ? { reasoningLevels: [...m.reasoningLevels] }
      : {}),
    ...(m.protocols && m.protocols.length > 0 ? { protocols: [...m.protocols] } : {}),
    price: m.price ?? null,
    enabled: true,
    source: 'custom',
  }))
  return {
    name: input.name,
    ...(input.presetId ? { presetId: input.presetId } : {}),
    endpoints: input.endpoints,
    ...(input.key ? { apiKey: input.key } : {}),
    ...(input.authKind
      ? { authKind: input.authKind }
      : input.local
        ? { authKind: 'none' as const }
        : {}),
    ...(models && models.length > 0 ? { models } : {}),
  }
}

/** Connects agent-side provider management to the host's ProviderLibraryService and GatewayManagerService. */
export function createHostProviderLibraryPort(
  library: ProviderLibraryService,
  gateway: GatewayManagerService,
): ProviderLibraryPort {
  return {
    async listProviders() {
      return library.list()
    },
    async getProvider(providerId) {
      return library.get(providerId)
    },
    async listPresets() {
      const state = await library.presets()
      return state.presets
    },
    async readProviderKey(providerId) {
      return library.getSecretKey(providerId)
    },
    gatewayStatus() {
      return gateway.status()
    },
    async issueSessionToken({ providerId, source }) {
      const status = await gateway.ensureRunning()
      if (status.state !== 'running' || !status.url) {
        throw new GatewayUnavailableError(status)
      }
      const token = gateway.issueSessionToken({
        agent: source.agent,
        session: source.session,
        project: source.project,
        provider: providerId,
      })
      return { token, gatewayUrl: status.url }
    },
    async revokeSessionToken(token) {
      gateway.revokeSessionToken(token)
    },
    async createTerminalGatewayKey({ name, providerId, agentId }) {
      const status = await gateway.ensureRunning()
      if (status.state !== 'running' || !status.url) {
        throw new GatewayUnavailableError(status)
      }
      const created = await gateway.createKey({
        name,
        providers: [providerId],
        managedForAgentId: agentId,
      })
      if (!created.secret) {
        throw new Error('Gateway did not return a secret for the generated terminal key')
      }
      return {
        id: created.key.id,
        secret: created.secret,
        gatewayUrl: status.url,
      }
    },
    async revokeGatewayKey(keyId) {
      await gateway.revokeKey(keyId)
    },
    async importProvider(input) {
      return library.create(toCreateInput(input))
    },
    async updateProvider(providerId, patch) {
      return library.update(providerId, patch)
    },
    onGatewayKeyRevoked(listener) {
      return gateway.onKeyRevoked((key) => listener(key.id))
    },
    onGatewayPortChanged(listener) {
      return gateway.onPortChanged(listener)
    },
  }
}

/** Normalizes a gateway base URL for a given wire protocol. */
export function gatewayProtocolBaseUrl(gatewayBaseUrl: string, protocol: ProviderProtocol): string {
  const base = gatewayBaseUrl.replace(/\/+$/, '')
  // Anthropic SDK appends `/v1/messages` to `ANTHROPIC_BASE_URL`, whereas OpenAI-compatible
  // clients append `/chat/completions` or `/responses` to a `/v1` base URL.
  return protocol === 'anthropic' ? base : `${base}/v1`
}
