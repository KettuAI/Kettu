import type {
  MemoryBackendId,
  MemoryLayer,
  MemoryLayerBackendState,
  MemoryLayerBackendStatus,
  MemoryOverview,
  MemoryProvidersConfig,
  PluginMemoryBackendInfo,
} from '@shared/memory'
import {
  buildDefaultProviderChange,
  buildLayerOverrideChange,
  buildResetLayerProviderChange,
  type MemoryProviderMutationTarget,
  type RoutedPartialBackend,
} from '@shared/memory-providers'
import {
  BUILTIN_MEMORY_BACKEND_ID,
  BUILTIN_MEMORY_CAPABILITIES,
  isValidExternalMemoryUrl,
  MEMORY_LAYERS,
  parsePluginMemoryBackendId,
} from '@shared/plugin-memory'

export {
  buildDefaultProviderChange,
  buildLayerOverrideChange,
  buildResetLayerProviderChange,
  type MemoryProviderMutationTarget,
  type RoutedPartialBackend,
}
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { hostScope } from '@renderer/stores/host-scope'
import { useMarketplaceStore } from '@renderer/stores/marketplace'
import { closeSettings, openMarketplace } from '@renderer/stores/view'

/** Default fallback status when the host does not include per-layer backend metadata. */
const BUILTIN_LAYER_STATUS: MemoryLayerBackendStatus = {
  backendId: BUILTIN_MEMORY_BACKEND_ID,
  overridden: false,
  state: 'ready',
  capabilities: BUILTIN_MEMORY_CAPABILITIES,
}

/** Resolves effective backend status for `layer`, defaulting to ready built-in Markdown. */
export function resolveLayerStatus(
  overview: MemoryOverview | null | undefined,
  layer: MemoryLayer,
): MemoryLayerBackendStatus {
  return overview?.layers?.[layer] ?? BUILTIN_LAYER_STATUS
}

/** Resolves the configured provider routing, defaulting to built-in with no overrides. */
export function resolveProvidersConfig(
  overview: MemoryOverview | null | undefined,
): MemoryProvidersConfig {
  return overview?.providers ?? { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
}

/** Finds installed backend metadata for `backendId`, or null for builtin/missing plugins. */
export function backendInfoById(
  backends: readonly PluginMemoryBackendInfo[] | undefined,
  backendId: MemoryBackendId,
): PluginMemoryBackendInfo | null {
  if (backendId === BUILTIN_MEMORY_BACKEND_ID || !backends) return null
  return backends.find((item) => item.id === backendId) ?? null
}

/** Human-readable name for a memory backend ID. */
export function backendDisplayName(
  backendId: MemoryBackendId,
  backends: readonly PluginMemoryBackendInfo[] | undefined,
  builtinLabel: string,
): string {
  if (backendId === BUILTIN_MEMORY_BACKEND_ID) return builtinLabel
  const found = backendInfoById(backends, backendId)
  if (found) return found.name
  return parsePluginMemoryBackendId(backendId)?.backendId ?? backendId
}

/** Maps a layer backend state to the shared status-dot tone (`ks-dot[data-tone]`). */
export function backendDotTone(
  state: MemoryLayerBackendState,
): 'ok' | 'warn' | 'danger' | undefined {
  if (state === 'ready') return 'ok'
  if (state === 'needs_setup') return 'warn'
  if (state === 'error' || state === 'missing') return 'danger'
  return undefined
}

/** Counts explicit non-null per-layer overrides in `config`. */
export function countLayerOverrides(config: MemoryProvidersConfig): number {
  let count = 0
  for (const layer of MEMORY_LAYERS) {
    if (config.layerOverrides?.[layer]) count++
  }
  return count
}

/** Formats a list of memory layer names using locale-appropriate conjunction grammar. */
export function formatMemoryLayerNames(
  layers: readonly MemoryLayer[],
  labelOf: (layer: MemoryLayer) => string,
  locale: string,
): string {
  const labels = layers.map(labelOf)
  if (labels.length === 0) return ''
  try {
    return new Intl.ListFormat(locale, { type: 'conjunction' }).format(labels)
  } catch {
    return labels.join(', ')
  }
}

/** Control targets affected when changing the Default provider selector to `selected`. */
export function defaultProviderMutationTargets(
  selected: MemoryBackendId,
  backends: readonly PluginMemoryBackendInfo[],
): MemoryProviderMutationTarget[] {
  const backend = backendInfoById(backends, selected)
  if (backend && !MEMORY_LAYERS.every((layer) => backend.layers.includes(layer))) {
    return [
      'default',
      ...backend.layers.map((layer): MemoryProviderMutationTarget => `layer:${layer}`),
    ]
  }
  return ['default']
}

/**
 * Computes the next `MemoryProvidersConfig` when the user chooses a backend in the Default
 * provider selector. If the selected plugin only supports a strict subset of layers (e.g.
 * global-only), routes it via `layerOverrides` for its supported layers rather than setting it as
 * the global default across unsupported layers.
 */
export function buildDefaultProviderUpdate(
  current: MemoryProvidersConfig,
  selected: MemoryBackendId,
  backends: readonly PluginMemoryBackendInfo[],
): {
  next: MemoryProvidersConfig
  routedPartial: RoutedPartialBackend | null
} {
  const planned = buildDefaultProviderChange(current, selected, backends)
  return { next: planned.next, routedPartial: planned.meta }
}

/** Computes the next `MemoryProvidersConfig` when changing one layer's override (`null` = inherit). */
export function buildLayerOverrideUpdate(
  current: MemoryProvidersConfig,
  layer: MemoryLayer,
  nextValue: MemoryBackendId | null,
): MemoryProvidersConfig {
  return buildLayerOverrideChange(current, layer, nextValue).next
}

/**
 * Switches a single layer back to Kettu built-in without disturbing other external layers.
 * Collapses redundant overrides if every layer now resolves to built-in.
 */
export function buildResetLayerProviders(
  current: MemoryProvidersConfig,
  layer: MemoryLayer,
  backends: readonly PluginMemoryBackendInfo[] | undefined,
): MemoryProvidersConfig {
  return buildResetLayerProviderChange(current, layer, backends).next
}

/** Opens Marketplace › Plugins pre-filtered for memory plugins on `hostId`. */
export function openMemoryPluginsInMarketplace(hostId: string | null): void {
  const store = hostId === null ? useMarketplaceStore : hostScope(hostId).useMarketplaceStore
  store.setState({ query: 'memory' })
  closeSettings()
  openMarketplace({ tab: 'plugins', hostId })
}

/** Opens the installed plugin's home page in Marketplace for a `plugin:<id>:<backend>` ID. */
export function openMemoryBackendPlugin(
  backendId: MemoryBackendId,
  hostId: string | null,
  options?: { setup?: boolean },
): void {
  const parsed = parsePluginMemoryBackendId(backendId)
  if (!parsed) {
    openMemoryPluginsInMarketplace(hostId)
    return
  }
  closeSettings()
  openPluginPage(parsed.pluginId, { hostId, setup: options?.setup })
}

/** Safely opens an `https://` external memory URL in the user's browser. */
export function openExternalMemoryUrl(url: string | undefined): void {
  if (!isValidExternalMemoryUrl(url)) return
  window.open(url, '_blank', 'noopener,noreferrer')
}
