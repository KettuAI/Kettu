// Host-side model provider library interface and stub implementation.
// Full storage, preset manifest verification, balance readers, and key encryption follow.

import type {
  ModelPrice,
  ModelProvider,
  ProviderBalance,
  ProviderCreateInput,
  ProviderPresetsState,
  ProviderSyncApplyInput,
  ProviderSyncModelsResult,
  ProviderTestInput,
  ProviderTestResult,
  ProviderUpdatePatch,
} from '@shared/providers'
import { HostError } from '../errors'

export interface ProviderLibraryService {
  list(): ModelProvider[]
  get(providerId: string): ModelProvider | null
  presets(options?: { refresh?: boolean }): Promise<ProviderPresetsState>
  create(input: ProviderCreateInput): Promise<ModelProvider>
  update(providerId: string, patch: ProviderUpdatePatch): Promise<ModelProvider>
  setKey(providerId: string, apiKey: string): Promise<ModelProvider>
  clearKey(providerId: string): Promise<ModelProvider>
  remove(providerId: string): Promise<void>
  test(input: ProviderTestInput): Promise<ProviderTestResult>
  refreshBalance(providerId: string): Promise<ProviderBalance | null>
  syncModels(providerId: string): Promise<ProviderSyncModelsResult>
  applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider>
  /** Internal host-only secret lookup; never exposed over RPC. */
  getSecretKey(providerId: string): string | null
  /** Internal price lookup for usage cost calculation. */
  getModelPrice(providerId: string, modelId: string): ModelPrice | null
  onChange(listener: () => void): () => void
}

const NOT_IMPLEMENTED = 'Model provider library is not yet initialized on this host.'

export class StubProviderLibrary implements ProviderLibraryService {
  list(): ModelProvider[] {
    return []
  }

  get(): ModelProvider | null {
    return null
  }

  async presets(): Promise<ProviderPresetsState> {
    return {
      sequence: 0,
      updatedAt: '',
      pricesAsOf: '',
      source: 'bundled',
      presets: [],
    }
  }

  async create(): Promise<ModelProvider> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async update(): Promise<ModelProvider> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async setKey(): Promise<ModelProvider> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async clearKey(): Promise<ModelProvider> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async remove(): Promise<void> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async test(): Promise<ProviderTestResult> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async refreshBalance(): Promise<ProviderBalance | null> {
    return null
  }

  async syncModels(): Promise<ProviderSyncModelsResult> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async applyModelSync(): Promise<ModelProvider> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  getSecretKey(): string | null {
    return null
  }

  getModelPrice(): ModelPrice | null {
    return null
  }

  onChange(): () => void {
    return () => {}
  }
}
