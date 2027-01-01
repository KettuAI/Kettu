// Who made something: a publisher's page with everything they made, or a company's by its name.

import { useState } from 'react'
import {
  ArrowUpRight01Icon,
  Copy01Icon,
  Flag01Icon,
  PackageIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { urlHost } from '@shared/marketplace-item'
import { KIND_ORDER } from './market-kinds'
import type { SortableMarketCategory } from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { copyOrTell } from '@renderer/lib/clipboard'
import { currentLocale } from '@renderer/lib/i18n'
import { openMarketplace, useViewStore, type MarketplaceTab } from '@renderer/stores/view'
import { CatalogOffCard } from './catalog-off-card'
import type { DiscoverEntry } from './discover-model'
import { useDiscoverSources } from './discover-sources'
import { ItemFrame, ItemGone, ItemUnread } from './item-frame'
import type { TalkAbout } from './item-social'
import { MarketInfiniteFooter } from './infinite-scroll'
import { DEFAULT_MARKET_BATCH_SIZE, useMarketInfiniteScroll } from './infinite-scroll-model'
import { useListMemory } from './list-memory'
import { entryKind, useMakerWorks, type MakerKey, type MakerWorks } from './maker-works'
import { useMyMaker } from './use-my-account'
import { CardBones, CardGrid } from './market-cards'
import { EntryCard } from './market-entries'
import { MoreMenu } from './market-item'
import { MakerAvatar, MakerName } from './market-person'
import { FilterBar, MarketButton, MarketEmpty, Shelf } from './market-ui'
import { itemKey } from './model'
import { ProfileDialog } from './profile-dialog'
import { makerNameOf, publisherHandleOf } from './published-keys'
import { ReportSomeone } from './report-someone'
import { serviceSite } from './service-site'
import { usePointsWord } from './tip-words'
import { useStepBack } from './use-step-back'

/** One grid holds this many of all kinds; more than that is told apart by kind. */
const FEW = 6

const isPicture = (kind: SortableMarketCategory): boolean =>
  kind === 'workflow' || kind === 'themes'

export function AuthorPage({
  who,
  tab,
  back: leave,
}: {
  who: MakerKey
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const src = useDiscoverSources()
  const back = useStepBack(tab, leave)
  const works = useMakerWorks(who, src)
  const { maker, pending, error, reload } = works
  return (
    <ItemFrame back={back}>
      {src.catalogOff ? (
        <CatalogOffCard />
      ) : error && works.entries.length === 0 ? (
        <ItemUnread title={t('market.person.unread')} error={error} retry={reload} />
      ) : pending ? (
        <Bones />
      ) : maker ? (
        <>
          <Head who={who} maker={maker} works={works} />
          <Works key={maker.page} id={maker.page ?? maker.name} entries={works.entries} />
        </>
      ) : (
        <ItemGone
          icon={UserIcon}
          title={t('market.person.goneTitle')}
          line={t('market.person.goneLine')}
        />
      )}
    </ItemFrame>
  )
}

function Head({
  who,
  maker,
  works: { author, entries, got },
}: {
  who: MakerKey
  maker: NonNullable<MakerWorks['maker']>
  works: MakerWorks
}) {
  const { t } = useTranslation('marketplace')
  const points = usePointsWord()
  const mine = useMyMaker().page
  const [open, setOpen] = useState<'profile' | 'report' | null>(null)
  const handle = 'handle' in who ? who.handle : null
  const installs = got?.count ?? author?.installs ?? 0
  const links = handle ? authorLinks(author) : companyLinks(entries)
  const stats = [
    { label: t('market.person.works'), value: Math.max(entries.length, author?.works ?? 0) },
    installs > 0 && { label: t(`market.facts.${got?.how ?? 'installs'}`), value: installs },
    author && author.tips > 0 && { label: t('market.person.tipsReceived'), value: author.tips },
  ].filter((stat) => stat !== false && stat !== null)
  return (
    <header className="mkt-author">
      <MakerAvatar maker={maker} size={72} />
      <div>
        <h1 data-selectable="">
          <MakerName maker={maker} badge={19} />
        </h1>
        <div className="mkt-at">
          <span data-selectable="">{handle ? `@${handle}` : t('market.person.listedByKettu')}</span>
          {links.map((link) => (
            <a key={link.url} {...sessionLinkProps(link.url, null)}>
              {link.label}
              <Icon icon={ArrowUpRight01Icon} size={12} />
            </a>
          ))}
        </div>
        {author?.bio && <p data-selectable="">{author.bio}</p>}
      </div>
      <dl>
        {stats.map(({ label, value }) => (
          <div
            key={label}
            title={label === t('market.person.tipsReceived') ? points(value) : undefined}
          >
            <dd>{value.toLocaleString(currentLocale())}</dd>
            <dt>{label}</dt>
          </div>
        ))}
      </dl>
      <div className="mkt-author__a">
        {handle && maker.page === mine ? (
          <MarketButton onClick={() => setOpen('profile')}>
            {t('market.profile.title')}
          </MarketButton>
        ) : (
          handle && (
            <MoreMenu
              name={maker.name}
              actions={[
                {
                  label: t('market.person.copyHandle'),
                  icon: Copy01Icon,
                  onSelect: () => void copyOrTell(`@${handle}`),
                },
                !maker.kettu && {
                  label: t('market.do.report'),
                  icon: Flag01Icon,
                  onSelect: () => setOpen('report'),
                },
              ]}
            />
          )
        )}
      </div>
      <ProfileDialog
        open={open === 'profile'}
        onOpenChange={(next) => setOpen(next ? 'profile' : null)}
      />
      {handle && (
        <ReportSomeone
          open={open === 'report'}
          onOpenChange={(next) => setOpen(next ? 'report' : null)}
          about="author"
          id={handle}
          name={maker.name}
          face={<MakerAvatar maker={maker} size={40} />}
        />
      )}
    </header>
  )
}

interface MakerLink {
  label: string
  url: string
}

function authorLinks(author: MakerWorks['author']): MakerLink[] {
  return (author?.links ?? []).map(({ kind, value }) =>
    kind === 'github'
      ? { label: `GitHub ${value}`, url: `https://github.com/${value}` }
      : { label: value, url: `https://${value}` },
  )
}

/** A company's own address, else where the skills it wrote are. */
function companyLinks(entries: readonly DiscoverEntry[]): MakerLink[] {
  for (const entry of entries) {
    if (entry.kind !== 'mcp') continue
    const { website, spec } = entry.server
    const site = (website && urlHost(website)?.replace(/^www\./, '')) || serviceSite(spec)
    if (site) return [{ label: site, url: website ?? `https://${site}` }]
  }
  for (const entry of entries) {
    const owner = entry.kind === 'skill' ? /^([^/]+)\//.exec(entry.skill.id)?.[1] : null
    if (owner) return [{ label: `GitHub ${owner}`, url: `https://github.com/${owner}` }]
  }
  return []
}

function Works({ id, entries }: { id: string; entries: readonly DiscoverEntry[] }) {
  const { t } = useTranslation('marketplace')
  const [chosen, setChosen] = useListMemory<SortableMarketCategory | null>(`maker.${id}`, null)
  const kinds = KIND_ORDER.filter((kind) => entries.some((entry) => entryKind(entry) === kind))
  const only = chosen && kinds.includes(chosen) ? chosen : null
  if (entries.length === 0) {
    return <MarketEmpty small icon={PackageIcon} title={t('market.person.none')} />
  }
  if (entries.length <= FEW) {
    return (
      <>
        <div className="mkt-gap" />
        <div className="mkt-list">
          <Cards entries={entries} mixed />
        </div>
      </>
    )
  }
  const of = (kind: SortableMarketCategory) => entries.filter((entry) => entryKind(entry) === kind)
  return (
    <>
      {kinds.length > 1 ? (
        <FilterBar
          label={t('market.person.works')}
          filters={kinds.map((kind) => ({
            id: kind,
            label: t(`market.kinds.${kind}`),
            count: of(kind).length,
          }))}
          value={only}
          onChange={(next) => setChosen(next as SortableMarketCategory | null)}
        />
      ) : (
        <div className="mkt-gap" />
      )}
      <div className="mkt-list">
        {only || kinds.length === 1 ? (
          <InfiniteAuthorCards
            list={`author.${id}`}
            scopeKey={only ?? kinds[0] ?? 'all'}
            entries={of(only ?? kinds[0]!)}
          />
        ) : (
          kinds.map((kind) => {
            const all = of(kind)
            const shown = all.slice(0, isPicture(kind) ? 3 : 6)
            return (
              <Shelf
                key={kind}
                title={t(`market.kinds.${kind}`)}
                end={
                  all.length > shown.length && (
                    <MarketButton onClick={() => setChosen(kind)}>
                      {t('market.search.all', { count: all.length, value: all.length })}
                    </MarketButton>
                  )
                }
              >
                <Cards entries={shown} />
              </Shelf>
            )
          })
        )}
      </div>
    </>
  )
}

function InfiniteAuthorCards({
  list,
  scopeKey,
  entries,
}: {
  list: string
  scopeKey: string
  entries: readonly DiscoverEntry[]
}) {
  const infinite = useMarketInfiniteScroll({
    list,
    scopeKey,
    entries,
    totalCount: entries.length,
    totalIsOpen: false,
    hasMorePages: false,
    loadingMore: false,
    moreError: null,
    batchSize: DEFAULT_MARKET_BATCH_SIZE,
    localCount: entries.length,
    loadedCommunityCount: 0,
  })
  return (
    <>
      <Cards entries={infinite.shown} />
      <MarketInfiniteFooter
        shownCount={infinite.shown.length}
        totalCount={infinite.totalCount}
        hasMore={infinite.hasMore}
        loading={infinite.loadingNext}
        error={infinite.moreError}
        sentinelRef={infinite.sentinelRef}
        onRetry={infinite.retryLoad}
      />
    </>
  )
}

function Cards({ entries, mixed = false }: { entries: readonly DiscoverEntry[]; mixed?: boolean }) {
  return (
    <CardGrid>
      {entries.map((entry) => (
        <EntryCard key={entry.key} entry={entry} mixed={mixed} dated />
      ))}
    </CardGrid>
  )
}

function Bones() {
  return (
    <>
      <div className="mkt-author mkt-bones" aria-hidden>
        <i className="mkt-author__face" />
        <div>
          <i style={{ width: '38%', height: 18 }} />
          <i style={{ width: '24%', marginTop: 10 }} />
        </div>
      </div>
      <div className="mkt-gap" />
      <CardGrid>
        <CardBones count={6} />
      </CardGrid>
    </>
  )
}

/** Ends an item's page: what else its maker made. */
export function MoreByMaker({ about }: { about: TalkAbout }) {
  const page = about.maker?.page
  const handle = page ? publisherHandleOf(page) : null
  const name = page ? makerNameOf(page) : null
  if (!page || (!handle && !name)) return null
  return (
    <MoreShelf key={page} who={handle ? { handle } : { name: name! }} page={page} about={about} />
  )
}

function MoreShelf({ who, page, about }: { who: MakerKey; page: string; about: TalkAbout }) {
  const { t } = useTranslation('marketplace')
  const src = useDiscoverSources()
  const { entries } = useMakerWorks(who, src)
  const here = useViewStore((s) => (s.main.kind === 'marketplace' ? s.main.item : undefined))
  const listing = about.listing ? itemKey({ kind: 'community', id: about.listing }) : null
  const isThis = (entry: DiscoverEntry): boolean => entry.key === here || entry.key === listing
  const others = entries.filter((entry) => !isThis(entry))
  const kind =
    about.kind === 'theme' || about.kind === 'avatarPack' || about.kind === 'card'
      ? 'themes'
      : about.kind === 'botTemplate' || about.kind === 'role'
        ? 'templates'
        : KIND[about.kind]
  const same = others.filter((entry) => entryKind(entry) === kind)
  const shown = (
    same.length > 2 ? same : [...same, ...others.filter((entry) => !same.includes(entry))]
  ).slice(0, 3)
  if (shown.length === 0) return null
  return (
    <Shelf
      title={t('market.item.moreBy', { name: about.maker!.name })}
      end={
        others.length > shown.length && (
          <MarketButton onClick={() => openMarketplace({ item: page })}>
            {t('market.search.all', { count: entries.length, value: entries.length })}
          </MarketButton>
        )
      }
    >
      <Cards entries={shown} mixed={!shown.every((entry) => isPicture(entryKind(entry)))} />
    </Shelf>
  )
}

const KIND = {
  mcp: 'mcp',
  skill: 'skills',
  workflow: 'workflow',
  plugin: 'plugins',
  card: 'themes',
} as const
