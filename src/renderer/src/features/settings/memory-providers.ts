import type {
  MemoryBackendId,
  MemoryLayer,
  MemoryLayerBackendState,
  MemoryLayerBackendStatus,
  MemoryLayerOverrides,
  MemoryOverview,
  MemoryProvidersConfig,
  PluginMemoryBackendInfo,
} from '@shared/memory'
import {
  BUILTIN_MEMORY_BACKEND_ID,
  BUILTIN_MEMORY_CAPABILITIES,
  isValidExternalMemoryUrl,
  MEMORY_LAYERS,
  parsePluginMemoryBackendId,
} from '@shared/plugin-memory'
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
  routedPartial: { backend: PluginMemoryBackendInfo; layers: MemoryLayer[] } | null
} {
  if (selected === BUILTIN_MEMORY_BACKEND_ID) {
    const overrides = cleanOverrides(current.layerOverrides)
    return {
      next:
        Object.keys(overrides).length > 0
          ? { defaultBackend: BUILTIN_MEMORY_BACKEND_ID, layerOverrides: overrides }
          : { defaultBackend: BUILTIN_MEMORY_BACKEND_ID },
      routedPartial: null,
    }
  }
  const backend = backendInfoById(backends, selected)
  const coversAllLayers =
    backend !== null && MEMORY_LAYERS.every((layer) => backend.layers.includes(layer))
  if (backend && !coversAllLayers) {
    const overrides = cleanOverrides(current.layerOverrides)
    for (const layer of backend.layers) {
      overrides[layer] = backend.id
    }
    const nextDefault =
      current.defaultBackend === backend.id ? BUILTIN_MEMORY_BACKEND_ID : current.defaultBackend
    return {
      next: { defaultBackend: nextDefault, layerOverrides: overrides },
      routedPartial: { backend, layers: [...backend.layers] },
    }
  }
  const overrides = cleanOverrides(current.layerOverrides)
  return {
    next:
      Object.keys(overrides).length > 0
        ? { defaultBackend: selected, layerOverrides: overrides }
        : { defaultBackend: selected },
    routedPartial: null,
  }
}

/** Computes the next `MemoryProvidersConfig` when changing one layer's override (`null` = inherit). */
export function buildLayerOverrideUpdate(
  current: MemoryProvidersConfig,
  layer: MemoryLayer,
  nextValue: MemoryBackendId | null,
): MemoryProvidersConfig {
  const overrides = cleanOverrides(current.layerOverrides)
  if (nextValue === null) delete overrides[layer]
  else overrides[layer] = nextValue
  return Object.keys(overrides).length > 0
    ? { defaultBackend: current.defaultBackend, layerOverrides: overrides }
    : { defaultBackend: current.defaultBackend }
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
  const overrides = cleanOverrides(current.layerOverrides)
  if (current.defaultBackend === BUILTIN_MEMORY_BACKEND_ID) {
    delete overrides[layer]
  } else {
    overrides[layer] = BUILTIN_MEMORY_BACKEND_ID
  }
  const defaultInfo = backendInfoById(backends, current.defaultBackend)
  const allBuiltin = MEMORY_LAYERS.every((candidate) => {
    const chosen = overrides[candidate] ?? current.defaultBackend
    if (chosen === BUILTIN_MEMORY_BACKEND_ID) return true
    if (
      overrides[candidate] === undefined &&
      defaultInfo &&
      !defaultInfo.layers.includes(candidate)
    ) {
      return true
    }
    return false
  })
  if (allBuiltin) return { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
  return Object.keys(overrides).length > 0
    ? { defaultBackend: current.defaultBackend, layerOverrides: overrides }
    : { defaultBackend: current.defaultBackend }
}

function cleanOverrides(raw: MemoryLayerOverrides | undefined): MemoryLayerOverrides {
  const out: MemoryLayerOverrides = {}
  if (!raw) return out
  for (const layer of MEMORY_LAYERS) {
    const value = raw[layer]
    if (value) out[layer] = value
  }
  return out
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
