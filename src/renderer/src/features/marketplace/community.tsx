// The Kettu Marketplace's own listings: their page, read from the service, the same page as others
// see it for its owner, and what stands in its place when the listing is gone.

import { useEffect, type ReactNode } from 'react'
import { ArrowLeft01Icon, LockIcon, ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { kettuId, type CommunityListing } from '@shared/market-community'
import { backTo } from '@renderer/app/history'
import { Icon } from '@renderer/components/affect/app-shell'
import { useHostScope } from '@renderer/stores/host-scope'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { ItemBones, ItemFrame, ItemGone, ItemNotice, ItemUnread, type ItemBack } from './item-frame'
import { ListedOtherPage } from './listed-other'
import type { ListedPageProps } from './listed-page'
import { ListedServerPage } from './listed-server'
import { ListedSkillPage } from './listed-skill'
import { MarketButton } from './market-ui'
import { usePublishedStore } from './published-hooks'
import { publishedItem } from './published-keys'
import { KeptServerPage } from './server-page'
import { SkillPage } from './skill-page'
import { useBackLabel } from './use-item-back'
import { useListedPictures } from './use-listed-pictures'

/** A listing's page as the host gave it; `fresh` reads it again even when one was read before. */
function useCommunityListing(id: string, fresh = false) {
  const { useMarketplaceStore } = useHostScope()
  const state = useMarketplaceStore((s) => s.communityListings[id] ?? null)
  useEffect(() => {
    void useMarketplaceStore.getState().loadCommunityListing(id, fresh)
  }, [id, fresh, useMarketplaceStore])
  return state ?? { listing: null, error: null }
}

/** The page of a listing, by what it is, with its pictures as they come. */
function ListedPage({
  page,
  ...rest
}: { page: Extract<CommunityListing, { state: 'listed' }> } & Pick<
  ListedPageProps,
  'tab' | 'back' | 'preview'
>) {
  const props: ListedPageProps = { ...page, ...useListedPictures(page), ...rest }
  switch (page.listing.kind) {
    case 'skill':
      return <ListedSkillPage {...props} />
    case 'mcp-server':
      return <ListedServerPage {...props} />
    default:
      return <ListedOtherPage {...props} />
  }
}

/** A listing of the Kettu Marketplace: what it is, who published it, and how to get it. */
export function CommunityListingPage({
  id,
  tab,
  back,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const page = useCommunityListing(id, true)
  const way: ItemBack = { label: useBackLabel(tab), onBack: back }
  if (!page.listing) {
    return (
      <ItemFrame back={way}>
        {page.error ? (
          <ItemUnread
            title={t('community.readFailed')}
            error={page.error}
            retry={() => void useMarketplaceStore.getState().loadCommunityListing(id, true)}
          />
        ) : (
          <ItemBones />
        )}
      </ItemFrame>
    )
  }
  if (page.listing.state !== 'listed') {
    return <Unlisted id={id} takenDown={page.listing.state === 'taken-down'} tab={tab} back={way} />
  }
  return <ListedPage page={page.listing} tab={tab} back={way} />
}

/**
 * One of the account's own listings as other people see it, read from the service like any
 * listing and shown as what the owner's own record says others get.
 */
export function CommunityPreviewPage({ id, tab }: { id: string; tab: MarketplaceTab }) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const store = usePublishedStore()
  const published = store((s) => s.published)
  useEffect(() => {
    if (!store.getState().published) void store.getState().load()
  }, [store])
  const mine = published?.mine?.listings.find((l) => l.id === id) ?? null
  const page = useCommunityListing(id, true)
  const own: ItemBack = {
    label: t('v5.rail.publish'),
    onBack: () =>
      backTo({ kind: 'marketplace', item: publishedItem(id), tab: 'published' }, () =>
        openMarketplace({ item: publishedItem(id), tab: 'published', restoreScroll: true }),
      ),
  }
  const framed = (line: string | null, children: ReactNode) => (
    <>
      <PreviewBar line={line} back={own.onBack} />
      <ItemFrame back={own}>{children}</ItemFrame>
    </>
  )
  if (!mine) {
    return framed(
      null,
      published ? <ItemGone title={t('published.listing.missingTitle')} /> : <ItemBones />,
    )
  }
  if (mine.takenDown) {
    return framed(
      t('community.preview.takenDown'),
      <ItemGone title={t('community.takenDownTitle')} line={t('community.takenDown')} />,
    )
  }
  if (mine.visibility === 'private') {
    return framed(
      null,
      <ItemGone
        icon={LockIcon}
        title={t('community.preview.private')}
        line={t('community.preview.privateText')}
      />,
    )
  }
  const line = t(
    mine.visibility === 'unlisted' ? 'community.preview.unlisted' : 'community.preview.public',
  )
  if (page.listing?.state !== 'listed') {
    return framed(
      line,
      page.error ? (
        <ItemUnread
          title={t('community.readFailed')}
          error={page.error}
          retry={() => void useMarketplaceStore.getState().loadCommunityListing(id, true)}
        />
      ) : (
        <ItemBones />
      ),
    )
  }
  return (
    <>
      <PreviewBar line={line} back={own.onBack} />
      <ListedPage page={page.listing} tab={tab} back={own} preview />
    </>
  )
}

/** The bar over a preview: whose view it is, why, and the way back to the owner's page. */
function PreviewBar({ line, back }: { line: string | null; back: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mkt-preview">
      <ItemNotice icon={ViewIcon} title={t('community.preview.title')} line={line}>
        <MarketButton onClick={back}>
          <Icon icon={ArrowLeft01Icon} size={14} />
          {t('community.preview.back')}
        </MarketButton>
      </ItemNotice>
    </div>
  )
}

/** A listing taken down or gone: what is installed of it keeps its own page, which says so. */
function Unlisted({
  id,
  takenDown,
  tab,
  back,
}: {
  id: string
  takenDown: boolean
  tab: MarketplaceTab
  back: ItemBack
}) {
  const { t } = useTranslation('marketplace')
  const { useSettingsStore } = useHostScope()
  const key = kettuId(id)
  const skill = useSettingsStore((s) => s.settings.marketplace.skills.find((x) => x.id === key))
  const server = useSettingsStore((s) => s.settings.marketplace.mcp.find((x) => x.id === key))
  const theme = useThemesStore((s) =>
    s.state.installed.find((x) => x.marketplace?.listingId === id),
  )
  const gone = {
    title: t(takenDown ? 'community.takenDownTitle' : 'community.goneTitle'),
    line: (name: string | null) =>
      name
        ? t(takenDown ? 'community.takenDownKept' : 'community.goneKept', { name })
        : t(takenDown ? 'community.takenDown' : 'community.gone'),
  }
  if (skill) {
    return <SkillPage id={skill.id} tab={tab} back={back} gone={gone} />
  }
  if (server) {
    return <KeptServerPage server={server} tab={tab} back={back} gone={gone} />
  }
  return (
    <ItemFrame back={back}>
      <ItemGone title={gone.title} line={gone.line(theme?.theme.name ?? null)}>
        {theme && (
          <MarketButton
            onClick={() => openMarketplace({ tab: 'installed', subtab: 'themes', hostId: null })}
          >
            {t('themes.manageInstalled')}
          </MarketButton>
        )}
      </ItemGone>
    </ItemFrame>
  )
}
