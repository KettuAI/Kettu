// Public publisher profile page (e.g. @kettu-labs): avatar, name + verified badge, stats,
// kind filter chips, and the unified 3-column card grid backed by market.community({ publisher }).

import { useEffect, useMemo, useState } from 'react'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishKind } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { BrandIcon } from '@renderer/components/brand'
import { count } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { communityScopeKey } from '@renderer/stores/marketplace'
import type { MarketplaceTab } from '@renderer/stores/view'
import { formatPublisherLabel } from './discover-model'
import { backLabelForTab } from './item-page-model'
import { CommunityDiscoverCard, MarketCardSkeleton } from './market-card'
import { VerifiedBadge } from './verified-badge'
import { ListingFrame } from './parts'
import { usePublishedStore } from './published-hooks'
import { QuietNote } from './rows'

type PublisherKindFilter = 'all' | 'plugins' | 'skills' | 'mcp' | 'workflow' | 'cards' | 'themes'

function filterMatchesKind(filter: PublisherKindFilter, kind: PublishKind): boolean {
  if (filter === 'all') return true
  if (filter === 'plugins') return kind === 'agent-plugin'
  if (filter === 'skills') return kind === 'skill'
  if (filter === 'mcp') return kind === 'mcp-server'
  if (filter === 'cards') return kind === 'card'
  if (filter === 'themes') return kind === 'theme' || kind === 'avatar-pack'
  return kind === 'workflow'
}

function monthYear(at: string | undefined): string | null {
  if (!at) return null
  const ms = Date.parse(at)
  if (Number.isNaN(ms)) return null
  return new Intl.DateTimeFormat(currentLocale(), { month: 'short', year: 'numeric' }).format(ms)
}

export function PublisherPage({
  handle,
  tab,
  back,
}: {
  handle: string
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { t: tc } = useTranslation('common')
  const { useMarketplaceStore } = useHostScope()
  const publishedStore = usePublishedStore()
  const ownPublisher = publishedStore((s) => s.published?.mine?.publisher ?? null)
  const scope = useMemo(() => ({ publisher: handle }), [handle])
  const scopeKey = communityScopeKey(scope)
  const page = useMarketplaceStore((s) => s.communityPages[scopeKey])
  const [kindFilter, setKindFilter] = useState<PublisherKindFilter>('all')

  useEffect(() => {
    useMarketplaceStore.getState().ensureCommunity(scope)
  }, [useMarketplaceStore, scope])

  // Exclude legacy harness plugins (`plugin`), which are closed and not installable.
  const items = useMemo(
    () => (page?.items ?? []).filter((item) => item.kind !== 'plugin'),
    [page?.items],
  )
  const isVerified = items.some((item) => item.official && item.handle === handle)
  const isKettuPublisher = isVerified && (handle === 'kettu-labs' || handle === 'kettu')
  const displayName = formatPublisherLabel(handle, isVerified)
  const totalInstalls = useMemo(
    () => items.reduce((sum, item) => sum + (item.installs ?? 0), 0),
    [items],
  )
  const since = ownPublisher?.handle === handle ? monthYear(ownPublisher.since) : null
  const counts = useMemo(() => {
    const out = {
      all: items.length,
      plugins: 0,
      skills: 0,
      mcp: 0,
      workflow: 0,
      cards: 0,
      themes: 0,
    }
    for (const item of items) {
      if (item.kind === 'agent-plugin') out.plugins++
      else if (item.kind === 'skill') out.skills++
      else if (item.kind === 'mcp-server') out.mcp++
      else if (item.kind === 'workflow') out.workflow++
      else if (item.kind === 'card') out.cards++
      else if (item.kind === 'theme' || item.kind === 'avatar-pack') out.themes++
    }
    return out
  }, [items])

  const visibleItems = useMemo(
    () => items.filter((item) => filterMatchesKind(kindFilter, item.kind)),
    [items, kindFilter],
  )

  const allChips: { id: PublisherKindFilter; label: string; n: number }[] = [
    { id: 'all', label: t('page.tabs.all'), n: counts.all },
    { id: 'plugins', label: t('page.tabs.plugins'), n: counts.plugins },
    { id: 'skills', label: t('page.tabs.skills'), n: counts.skills },
    { id: 'mcp', label: t('redesign.adds.servers'), n: counts.mcp },
    { id: 'workflow', label: t('page.tabs.workflow'), n: counts.workflow },
    { id: 'cards', label: t('page.tabs.cards'), n: counts.cards },
    { id: 'themes', label: t('page.tabs.themes'), n: counts.themes },
  ]
  const chips = allChips.filter((chip) => chip.id === 'all' || chip.n > 0)

  const backLabel = backLabelForTab(tab, t)
  const loadingInitial = !page || (page.loading && items.length === 0)

  const richThemes =
    kindFilter === 'themes' ||
    (visibleItems.length > 0 && visibleItems.every((entry) => entry.kind === 'theme'))

  return (
    <ListingFrame back={back} label={backLabel} crumb={displayName} rise>
      <header className="mx-profile">
        {isKettuPublisher ? (
          <span className="mx-av" data-size="lg" data-tone="kettu" aria-hidden="true">
            <BrandIcon icon="kettu" size={38} />
          </span>
        ) : (
          <span className="mx-av" data-size="lg" aria-hidden="true">
            {handle.charAt(0).toUpperCase() || '?'}
          </span>
        )}
        <div className="mx-profile__text">
          <h1>
            <span>{displayName}</span>
            {isVerified && <VerifiedBadge />}
          </h1>
          <p>
            <span className="mx-mono">@{handle}</span>
            {isVerified && ` · ${t('itemPage.verifiedPublisher')}`}
          </p>
        </div>
      </header>

      <div className="mx-stats">
        <div className="mx-stat">
          <b>{count(items.length)}</b>
          <small>{t('redesign.you.listings')}</small>
        </div>
        <div className="mx-stat">
          <b>{count(totalInstalls)}</b>
          <small>{t('published.me.installs')}</small>
        </div>
        {since && (
          <div className="mx-stat">
            <b>{since}</b>
            <small>{t('redesign.publisher.publishingSince')}</small>
          </div>
        )}
      </div>

      {page?.error && (
        <div className="mx-sec">
          <QuietNote
            action={
              <Button
                size="sm"
                variant="ghost"
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={() => void useMarketplaceStore.getState().loadCommunity(scope, true)}
              >
                {tc('actions.retry')}
              </Button>
            }
          >
            {page.error}
          </QuietNote>
        </div>
      )}

      {!loadingInitial && chips.length > 1 && (
        <div
          className="mx-chips mx-chips--installed"
          role="group"
          aria-label={t('v2.discoverFilter')}
        >
          {chips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              className="mx-chip"
              aria-pressed={kindFilter === chip.id}
              onClick={() => setKindFilter(chip.id)}
            >
              <span>{chip.label}</span>
              <small>{chip.n}</small>
            </button>
          ))}
        </div>
      )}

      <section className="mx-sec">
        {loadingInitial ? (
          <div className="mx-grid">
            <MarketCardSkeleton variant={kindFilter === 'themes' ? 'rich' : 'compact'} />
            <MarketCardSkeleton variant={kindFilter === 'themes' ? 'rich' : 'compact'} />
            <MarketCardSkeleton variant={kindFilter === 'themes' ? 'rich' : 'compact'} />
          </div>
        ) : visibleItems.length === 0 ? (
          <p className="k-mkt-section-note">{t('redesign.publisher.empty')}</p>
        ) : (
          <div className="mx-grid">
            {visibleItems.map((item) => (
              <CommunityDiscoverCard
                key={item.id}
                item={item}
                tab={tab}
                hideKind={kindFilter !== 'all'}
                themeCard={richThemes ? 'rich' : 'compact'}
              />
            ))}
          </div>
        )}
      </section>

      {page?.next && (
        <div className="mx-load-more">
          <Button
            size="md"
            variant="secondary"
            loading={page.loading}
            onClick={() => void useMarketplaceStore.getState().loadMoreCommunity(scope)}
          >
            {t('redesign.sections.seeAll')}
          </Button>
        </div>
      )}
    </ListingFrame>
  )
}
