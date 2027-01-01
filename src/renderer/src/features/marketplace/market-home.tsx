// The Marketplace's home page: six symmetrical kinds (3×2), each shown by what is in it,
// then what people get most and what changed last.

import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowRight01Icon, BotIcon, UserSquareIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommunityItem } from '@shared/market-community'
import type { SortableMarketCategory } from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { pageGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, setMarketplaceTab } from '@renderer/stores/view'
import {
  communityEntry,
  entryDescription,
  type DiscoverEntry,
  type DiscoverSources,
} from './discover-model'
import { useHereKeys, type HereKeys } from './here-keys'
import {
  BOT_TEMPLATES_SCOPE,
  buildHomeModel,
  CARDS_SCOPE,
  PACKS_SCOPE,
  RECENT_SCOPE,
  ROLES_SCOPE,
  type HomeModel,
} from './kind-model'
import { CatalogOffCard } from './catalog-off-card'
import { CardBones, CardGrid } from './market-cards'
import { EntryCard } from './market-entries'
import { StepsRow, ThemeWindow } from './market-pictures'
import { useReaderSteps } from './listing-flow'
import { Shelf } from './market-ui'
import { MarketSponsors } from './market-sponsors'
import { ListingTile } from './market-tiles'
import { opens } from './market-rows'
import { NativePluginIcon } from './native-plugin-icon'
import { CommunitySampleThumb } from './pack-faces'
import { usePeople } from './people-data'
import { ItemTile } from './tiles'

/** The six symmetrical kinds on the Discover home page (3×2), and the style mark of each. */
const SHOWN = [
  ['mcp', 'mcp'],
  ['skills', 'skill'],
  ['workflow', 'flow'],
  ['templates', 'template'],
  ['plugins', 'plugin'],
  ['themes', 'look'],
] as const

const glideArt = pageGlide('.mkt-art-item:not(.mkt-art-item--w, .mkt-art-item--f)')

export function HomePage({ src, trouble }: { src: DiscoverSources; trouble?: ReactNode }) {
  const { t, i18n } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const { data: counted } = usePeople({ do: 'counts' })
  const here = useHereKeys()
  // What is got from here stays where it was until the page is left, with what came of it.
  const [kept] = useState(() => new Set<string>())
  const off = src.catalogOff === true

  useEffect(() => {
    if (off) return
    const store = useMarketplaceStore.getState()
    store.ensureCommunity({})
    store.ensureCommunity(RECENT_SCOPE)
    store.ensureCommunity({ kind: 'theme' })
    store.ensureCommunity(PACKS_SCOPE)
    store.ensureCommunity(CARDS_SCOPE)
    store.ensureCommunity(BOT_TEMPLATES_SCOPE)
    store.ensureCommunity(ROLES_SCOPE)
  }, [off, useMarketplaceStore])

  const model = useMemo(
    () =>
      buildHomeModel(
        src,
        counted?.counts ?? null,
        (entry) => here.has(entry) && !kept.has(entry.key),
        i18n.language,
      ),
    [src, counted, here, kept, i18n.language],
  )
  useEffect(() => {
    for (const entry of [...model.popular, ...model.recent]) kept.add(entry.key)
  }, [model, kept])

  if (off) return <CatalogOffCard />
  return (
    <>
      {trouble}
      <MarketSponsors />
      <div className="mkt-kinds">
        {SHOWN.map(([kind, mark]) => (
          <div
            key={kind}
            className="mkt-kind"
            data-k={mark}
            {...opens(() => setMarketplaceTab(kind))}
          >
            <span>
              <b>
                {t(`market.kinds.${kind}`)}
                <Icon icon={ArrowRight01Icon} size={15} />
              </b>
              <small>{t(`market.kindLine.${kind}`)}</small>
            </span>
            <KindArt kind={kind} art={model.art} here={here} />
          </div>
        ))}
      </div>
      {(model.popular.length > 0 || model.pending) && (
        <Shelf title={t('market.home.popular')}>
          <HomeCards entries={model.popular} pending={model.pending} />
        </Shelf>
      )}
      {(model.recent.length > 0 || model.pending) && (
        <Shelf title={t('market.home.recent')}>
          <HomeCards entries={model.recent} pending={model.pending} />
        </Shelf>
      )}
    </>
  )
}

function HomeCards({ entries, pending }: { entries: DiscoverEntry[]; pending: boolean }) {
  return (
    <CardGrid>
      {entries.map((entry) => (
        <EntryCard key={entry.key} entry={entry} mixed />
      ))}
      {entries.length === 0 && pending && <CardBones count={6} />}
    </CardGrid>
  )
}

/** Arrow keys move between the pictures of one card, which is a single stop for Tab. */
function moveAmong(event: KeyboardEvent<HTMLElement>): void {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
  if (!step) return
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('.mkt-art-item')]
  const at = items.indexOf(document.activeElement as HTMLElement)
  if (at < 0) return
  event.preventDefault()
  event.stopPropagation()
  items[(at + step + items.length) % items.length]?.focus()
}

function KindArt({
  kind,
  art,
  here,
}: {
  kind: SortableMarketCategory
  art: HomeModel['art']
  here: HereKeys
}) {
  if (kind === 'mcp' || kind === 'skills' || kind === 'plugins') {
    return (
      <Art>
        {art[kind].map((entry, index) => (
          <ArtItem key={entry.key} entry={entry} here={here} tab={kind} index={index}>
            {entry.kind === 'native' ? (
              <NativePluginIcon id={entry.plugin.id} size="row" />
            ) : (
              <ItemTile subject={entry.subject} />
            )}
          </ArtItem>
        ))}
      </Art>
    )
  }
  if (kind === 'templates') return <TemplatesArt entries={art.templates} here={here} />
  if (kind === 'workflow') return <FlowArt item={art.workflow} here={here} />
  const { dark, light, pack } = art.themes
  const face = pack?.avatarPack?.sample[0]
  return (
    <Art>
      {dark && (
        <ArtItem
          entry={communityEntry(dark)}
          here={here}
          tab={kind}
          index={0}
          above
          className="mkt-art-item--w mkt-art-item--back"
        >
          <ThemeWindow colors={dark.theme?.preview.dark} mode="dark" />
        </ArtItem>
      )}
      {light && (
        <ArtItem
          entry={communityEntry(light)}
          here={here}
          tab={kind}
          index={1}
          above
          className="mkt-art-item--w"
        >
          <ThemeWindow colors={light.theme?.preview.light} mode="light" />
        </ArtItem>
      )}
      {pack && face && (
        <ArtItem
          entry={communityEntry(pack)}
          here={here}
          tab={kind}
          index={2}
          className="mkt-art-item--f"
        >
          <CommunitySampleThumb
            sample={face}
            previews={pack.avatarPackPreviews?.[face.id]}
            state="idle"
            bare
            size={74}
          />
        </ArtItem>
      )}
    </Art>
  )
}

function TemplatesArt({ entries, here }: { entries: readonly DiscoverEntry[]; here: HereKeys }) {
  const { t } = useTranslation('marketplace')
  if (entries.length > 0) {
    return (
      <Art>
        {entries.map((entry, index) => (
          <ArtItem key={entry.key} entry={entry} here={here} tab="templates" index={index}>
            {entry.kind === 'community' ? (
              <ListingTile item={entry.item} />
            ) : (
              <ItemTile subject={entry.subject} />
            )}
          </ArtItem>
        ))}
      </Art>
    )
  }
  return (
    <div className="mkt-template-art" aria-hidden="true">
      <span className="mkt-template-pill">
        <Icon icon={BotIcon} size={16} />
        <span>{t('market.uses.botTemplate')}</span>
      </span>
      <span className="mkt-template-pill">
        <Icon icon={UserSquareIcon} size={16} />
        <span>{t('market.uses.role')}</span>
      </span>
    </div>
  )
}

function FlowArt({ item, here }: { item: CommunityItem | null; here: HereKeys }) {
  const steps = useReaderSteps(item)
  return (
    <Art>
      {item && (
        <ArtItem
          entry={communityEntry(item)}
          here={here}
          tab="workflow"
          index={0}
          className="mkt-steps"
        >
          <StepsRow steps={steps.slice(0, 5)} more={Math.max(0, steps.length - 5)} />
        </ArtItem>
      )}
    </Art>
  )
}

function Art({ children }: { children: ReactNode }) {
  return (
    <div ref={glideArt} className="mkt-art" onKeyDown={moveAmong}>
      {children}
    </div>
  )
}

/** One picture of a card: it says what it is, and opens it. */
function ArtItem({
  entry,
  here,
  tab,
  index,
  above = false,
  className,
  children,
}: {
  entry: DiscoverEntry
  here: HereKeys
  tab: SortableMarketCategory
  index: number
  above?: boolean
  className?: string
  children: ReactNode
}) {
  const { t, i18n } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const desc = entryDescription(entry, i18n.language)
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn('mkt-art-item', index > 3 && 'mkt-art-item--more', className)}
            aria-label={entry.title}
            tabIndex={index === 0 ? 0 : -1}
            onClick={(event) => {
              event.stopPropagation()
              if (entry.kind === 'mcp') {
                useMarketplaceStore.getState().rememberServer(entry.server)
              }
              openMarketplace({ item: entry.key, tab })
            }}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side={above ? 'top' : 'bottom'} sideOffset={8} className="mkt-told">
        <b>
          {entry.title}
          {here.has(entry) && <small>{t('market.is.installed')}</small>}
        </b>
        {desc && <span>{desc}</span>}
      </TooltipContent>
    </Tooltip>
  )
}
