// Renderer re-exports for Marketplace multi-host aggregation & target resolution helpers.

export {
  aggregateMarketplaceHostStatus,
  aggregateMultiHostAttention,
  isMultiHostMarketplace,
  resolveMarketplaceTargetHosts,
  summarizeBatchInstallResults,
  type BatchInstallHostResult,
  type BatchInstallSummary,
  type HostAttentionCounts,
  type MarketplaceRemoteHostInput,
  type MarketplaceTargetHost,
  type MultiHostInstallState,
  type MultiHostInstallSummary,
} from '@shared/marketplace-multi-host'
