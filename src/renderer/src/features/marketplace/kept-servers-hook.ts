import { useMemo } from 'react'
import type { MarketServer } from '@shared/marketplace'
import { useHostScope } from '@renderer/stores/host-scope'
import { listingOf } from './hooks'
import { matchesQuery, matchesText, type Listing } from './model'
import { useInstalledText } from './use-item-text'

export function useKeptServers(query: string): { server: MarketServer; listing: Listing }[] {
  const scope = useHostScope()
  const { useSettingsStore, useMarketplaceStore } = scope
  const kept = useSettingsStore((s) => s.settings.marketplace.mcp)
  // The catalog gives a kept server its mark, badge and line once it has answered.
  useMarketplaceStore((s) => s.catalog)
  const texts = useInstalledText()
  const named = useMemo(
    () =>
      kept.map((server) => {
        const title = texts.server(server).name
        return title === server.title ? server : { ...server, title }
      }),
    [kept, texts],
  )
  return named
    .map((server) => ({ server, listing: listingOf(scope, server) }))
    .filter(
      ({ listing, server }) => matchesQuery(listing, query) || matchesText([server.name], query),
    )
}
