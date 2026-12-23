import type { TFunction } from 'i18next'
import {
  PROVIDER_PROTOCOLS,
  providerProtocols,
  type ModelProvider,
  type ProviderEndpoints,
  type ProviderProtocol,
  type ProviderProtocolTestResult,
} from '@shared/providers'
import { formatNameList, protocolShortName } from './helpers'

export type ProtocolResults = Partial<Record<ProviderProtocol, ProviderProtocolTestResult>>

/** A provider's last results per protocol, taken from its overall state when none were kept. */
export function protocolResultsOf(provider: ModelProvider): ProtocolResults | null {
  if (provider.status.protocols) return provider.status.protocols
  if (provider.status.state !== 'connected') return null
  const results: ProtocolResults = {}
  for (const protocol of providerProtocols(provider)) {
    results[protocol] = {
      protocol,
      status: 'ok',
      url: provider.endpoints[protocol] ?? null,
      latencyMs: provider.status.latencyMs,
    }
  }
  return Object.keys(results).length > 0 ? results : null
}

/** Which interfaces a provider answers itself, in one line; Kettu converts the others. */
export function protocolSummary(
  t: TFunction<'settings'>,
  endpoints: ProviderEndpoints,
  results: ProtocolResults | null | undefined,
): string {
  const passed = PROVIDER_PROTOCOLS.filter((protocol) => results?.[protocol]?.status === 'ok')
  const direct = passed.length > 0 ? passed : providerProtocols({ endpoints })
  const names = formatNameList(direct.map(protocolShortName))
  return direct.length < PROVIDER_PROTOCOLS.length
    ? t('providers.connection.direct', { names })
    : t('providers.connection.directAll', { names })
}
