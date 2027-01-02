// Host-side model provider library interface and exports.

import type {
  ModelPrice,
  ModelProvider,
  ProviderBalance,
  ProviderCreateInput,
  ProviderEndpoints,
  ProviderModel,
  ProviderPresetsState,
  ProviderRefreshBalancesInput,
  ProviderRefreshModelsInput,
  ProviderRefreshModelsResult,
  ProviderSyncApplyInput,
  ProviderSyncModelsResult,
  ProviderTestInput,
  ProviderTestResult,
  ProviderUpdatePatch,
} from '@shared/providers'

export { ProviderLibrary, type ProviderLibraryDeps } from './library'
export {
  PROVIDERS_MANIFEST_KEYS,
  PROVIDERS_MANIFEST_URL,
  fetchProviderManifest,
  loadBundledProviderManifest,
  mergePresetIntoProvider,
  parseProviderManifest,
  verifyProviderManifest,
  type ProviderManifestResult,
  type SignedProviderManifest,
} from './manifest'
export { detectProviderBalance, readProviderBalance, hasBalanceReader } from './balance'
export {
  testProviderConnection,
  fetchProviderModels,
  modelsEndpointUrl,
  buildProviderAuthHeaders,
} from './probe'

export interface ProviderLibraryService {
  list(): ModelProvider[]
  get(providerId: string): ModelProvider | null
  presets(options?: { refresh?: boolean }): Promise<ProviderPresetsState>
  create(input: ProviderCreateInput): Promise<ModelProvider>
  update(providerId: string, patch: ProviderUpdatePatch): Promise<ModelProvider>
  mergeModels(providerId: string, incoming: readonly ProviderModel[]): Promise<ModelProvider>
  setKey(providerId: string, apiKey: string): Promise<ModelProvider>
  /** Uses the saved key with `endpoints`, the addresses the user was shown. */
  confirmKey(providerId: string, endpoints: ProviderEndpoints): Promise<ModelProvider>
  clearKey(providerId: string): Promise<ModelProvider>
  remove(providerId: string): Promise<void>
  test(input: ProviderTestInput): Promise<ProviderTestResult>
  refreshBalance(providerId: string): Promise<ProviderBalance | null>
  /** Reads the balances due by the host's own limit, for all or the given providers. */
  refreshBalances(input?: ProviderRefreshBalancesInput): Promise<void>
  syncModels(providerId: string): Promise<ProviderSyncModelsResult>
  applyModelSync(input: ProviderSyncApplyInput): Promise<ModelProvider>
  refreshModels(input?: ProviderRefreshModelsInput): Promise<ProviderRefreshModelsResult>
  /** Internal host-only secret lookup; never exposed over RPC. */
  getSecretKey(providerId: string): string | null
  /** Internal price lookup for usage cost calculation. */
  getModelPrice(providerId: string, modelId: string): ModelPrice | null
  onChange(listener: () => void): () => void
}
