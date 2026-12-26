// The page of an MCP server that is no listing of the Kettu Marketplace: one of the MCP Registry,
// one the user added, or one that is here while its listing is gone or can not be read.

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { listingIdOf } from '@shared/market-community'
import type { CatalogServer, MarketServer } from '@shared/marketplace'
import { useHostScope } from '@renderer/stores/host-scope'
import type { MarketplaceTab } from '@renderer/stores/view'
import { useMatchedServer } from './hooks'
import { ItemAlert, ItemBones, ItemFrame, ItemGone, type ItemBack } from './item-frame'
import { mcpExamplePrompts } from './item-page-model'
import { sourceFact, updatedFact, websiteFact } from './market-facts'
import { serverMaker } from './makers'
import { MarketButton } from './market-ui'
import { catalogEntry, itemKey } from './model'
import { ServerView } from './server-view'
import { serverSubject } from './tile-art'
import { ItemTile } from './tiles'

/** What the page says of a server whose listing is not there any more. */
export interface GoneWords {
  title: string
  line: (name: string | null) => string
}

/** An MCP server by its id: the catalog's, or the user's own. */
export function ServerPage({ id, tab, back }: { id: string; tab: MarketplaceTab; back: ItemBack }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  // Both are where the catalog's entry for it may turn up.
  useMarketplaceStore((s) => s.search)
  useMarketplaceStore((s) => s.rememberedServers[id])
  const loading = useMarketplaceStore((s) => s.catalogLoading || (!s.catalog && !s.catalogError))
  const entry = catalogEntry(scope, id)
  useEffect(() => {
    if (entry) useMarketplaceStore.getState().rememberServer(entry)
  }, [entry, useMarketplaceStore])
  // One added by hand or taken over from an agent is the same server as the catalog's.
  const kept = useMatchedServer(id, entry?.spec)
  if (!entry && !kept) {
    return (
      <ItemFrame back={back}>
        {loading ? (
          <ItemBones />
        ) : (
          <ItemGone title={t('listing.missingTitle')} line={t('listing.missingText')}>
            <MarketButton onClick={back.onBack}>{t('listing.backToDirectory')}</MarketButton>
          </ItemGone>
        )}
      </ItemFrame>
    )
  }
  return <NamedServer id={id} entry={entry} kept={kept} tab={tab} back={back} />
}

/** A server that is here, while there is no listing to say more of it. */
export function KeptServerPage({
  server,
  tab,
  back,
  gone,
}: {
  server: MarketServer
  tab: MarketplaceTab
  back: ItemBack
  gone?: GoneWords
}) {
  return <NamedServer id={server.id} entry={null} kept={server} tab={tab} back={back} gone={gone} />
}

function NamedServer({
  id,
  entry,
  kept,
  tab,
  back,
  gone,
}: {
  id: string
  entry: CatalogServer | null
  kept: MarketServer | null
  tab: MarketplaceTab
  back: ItemBack
  gone?: GoneWords
}) {
  const { t } = useTranslation('marketplace')
  const name = entry?.title ?? kept!.title
  const spec = entry?.spec ?? kept!.spec
  const official = entry?.official ?? false
  const subject = serverSubject({ id, name, brand: entry?.brand ?? null, spec, official })
  // The user's own says nothing of itself, and an example made up for it would say nothing either.
  const known = entry !== null || listingIdOf(id) !== null
  return (
    <ServerView
      tab={tab}
      back={back}
      thing={{
        item: itemKey({ kind: 'mcp', id }),
        id,
        name,
        line: entry?.description?.trim() || null,
        tile: (size) => <ItemTile subject={subject} size={size === 'big' ? 'big' : undefined} />,
        maker: entry ? serverMaker(entry) : null,
        origin: kept?.source === 'manual' && !entry ? t('listing.manual') : undefined,
        entry,
        spec,
        kept,
        examples: known ? mcpExamplePrompts(id, name, t) : [],
        website: entry?.website ?? null,
        repository: entry?.repository ?? null,
        facts: [
          kept
            ? updatedFact(t, entry?.updated)
            : { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
          websiteFact(t, entry?.website) ?? sourceFact(t, entry?.repository),
        ],
        notice: gone && <ItemAlert title={gone.title} line={gone.line(name)} />,
      }}
    />
  )
}
