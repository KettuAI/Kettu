// Read-only plugin API exposing sanitized Model Provider summaries (`providers.list`), gated by
// the `providers.read` permission. Never exposes API keys, masked key suffixes, or custom headers.

import type { PluginProviderSummary } from '@shared/external-quotas'
import { PROVIDER_PROTOCOLS, type ModelProvider } from '@shared/providers'
import type { PluginApiCall } from './call'

/** Dependencies injected by AgentHost to serve sanitized provider metadata to plugins. */
export interface PluginProvidersDeps {
  /** Lists configured Model Providers on this host (public views without secrets). */
  list(): readonly ModelProvider[]
}

function sanitizeProvider(provider: ModelProvider): PluginProviderSummary {
  const endpoints: PluginProviderSummary['endpoints'] = {}
  for (const proto of PROVIDER_PROTOCOLS) {
    const raw = provider.endpoints[proto]?.trim()
    if (!raw) continue
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      // Strip any accidental credentials even though validated endpoints never carry them.
      parsed.username = ''
      parsed.password = ''
      endpoints[proto] = parsed.toString().replace(/\/+$/, '')
    } catch {
      // Skip malformed endpoints.
    }
  }
  const models = provider.models.filter((m) => m.enabled).map((m) => m.id)
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    presetId: provider.presetId,
    isLocal: provider.isLocal,
    endpoints,
    models,
  }
}

/** Registers the read-only `providers.list` plugin API call gated by `providers.read`. */
export function providersCalls(deps?: PluginProvidersDeps): Record<string, PluginApiCall> {
  return {
    'providers.list': {
      permission: 'providers.read',
      run: (): PluginProviderSummary[] => {
        if (!deps) {
          throw new Error('providers.list is unavailable in this host')
        }
        return deps.list().map(sanitizeProvider)
      },
    },
  }
}
