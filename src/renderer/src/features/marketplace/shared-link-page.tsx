// Where a `kettu://marketplace/...` link lands until its listing is known: the question before
// anything is asked of kettu.sh while the catalog is off, then the listing's page in its place, or
// why there is none. It only ever opens a page: installing stays with that page's own button.

import { useEffect, useState, type ReactNode } from 'react'
import { RefreshIcon, Store01Icon, UnavailableIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { MarketSharedListing } from '@shared/market-publish'
import { marketplaceWebPage } from '@shared/marketplace-links'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import { replaceMarketplaceItem } from '@renderer/stores/view'
import { formatPublisherLabel } from './discover-model'
import { openPage } from './github-need-model'
import { useLinkOpens } from './link-held'
import { itemKey } from './model'
import { ListingFrame, ListingSkeleton } from './parts'
import { sharedItem } from './published-keys'
import { CopyLinkButton, UpdateKettuButton } from './share-link'

export function SharedLinkPage({ address, back }: { address: string; back: () => void }) {
  const catalogOff = useMarketplaceCatalogOffHere()
  const loaded = useSettingsStore((s) => s.loaded)
  const opens = useLinkOpens((s) => s.count)
  return (
    <ListingFrame back={back}>
      {!loaded ? (
        <ListingSkeleton />
      ) : catalogOff ? (
        <AskFirst address={address} />
      ) : (
        <Finding key={opens} address={address} back={back} />
      )}
    </ListingFrame>
  )
}

function LinkCard({
  icon,
  title,
  text,
  extra,
  children,
}: {
  icon: IconSvgElement
  title: string
  text: string
  extra?: string | null
  children?: ReactNode
}) {
  return (
    <div className="mk4-catalog-wrap">
      <div className="mk4-catalog" role="status">
        <span className="mk4-catalog__ic" aria-hidden="true">
          <Icon icon={icon} size={18} />
        </span>
        <div className="mk4-catalog__b">
          <b>{title}</b>
          <p>{text}</p>
          {extra && <p>{extra}</p>}
        </div>
        <span className="mk4-catalog__end mk4-catalog__end--row">{children}</span>
      </div>
    </div>
  )
}

/** The catalog is off: nothing is asked for until the user turns it on here, or never. */
function AskFirst({ address }: { address: string }) {
  const { t } = useTranslation('marketplace')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const turnOn = () => {
    if (busy) return
    setBusy(true)
    setError(null)
    useSettingsStore
      .getState()
      .update({ cloud: { marketplaceCatalog: true } })
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setBusy(false))
  }
  return (
    <LinkCard
      icon={Store01Icon}
      title={t('share.askTitle')}
      text={t('share.askText')}
      extra={error}
    >
      <Button size="md" variant="secondary" onClick={() => openPage(marketplaceWebPage(address))}>
        {t('share.openInBrowser')}
      </Button>
      <Button size="md" variant="primary" loading={busy} onClick={turnOn}>
        {t('share.turnOn')}
      </Button>
    </LinkCard>
  )
}

/** How often a read is tried again when the host has not heard yet that the catalog is on. */
const SETTLE_TRIES = 5
const SETTLE_MS = 250

async function readShared(scope: HostScope, address: string): Promise<MarketSharedListing> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await scope.request('market.sharedListing', { address })
    } catch (error) {
      if (errorCode(error) !== 'auth_required' || attempt >= SETTLE_TRIES) throw error
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
    }
  }
}

function Finding({ address, back }: { address: string; back: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [attempt, setAttempt] = useState(0)
  const [answer, setAnswer] = useState<{
    attempt: number
    shared: MarketSharedListing | null
    error: string | null
  } | null>(null)
  useEffect(() => {
    let live = true
    readShared(scope, address)
      .then((shared) => {
        if (!live) return
        if (shared.state === 'found') {
          // An installed item's page takes its newer version from these, so neither may be an old read.
          const market = scope.useMarketplaceStore.getState()
          void market.loadCommunityInstalled(true)
          if (market.communityListings[shared.id]) void market.loadCommunityListing(shared.id, true)
          replaceMarketplaceItem(sharedItem(address), itemKey({ kind: 'community', id: shared.id }))
          return
        }
        setAnswer({ attempt, shared, error: null })
      })
      .catch(
        (error: unknown) =>
          live && setAnswer({ attempt, shared: null, error: errorMessage(error) }),
      )
    return () => {
      live = false
    }
  }, [scope, address, attempt])

  const now = answer?.attempt === attempt ? answer : null
  if (!now) return <ListingSkeleton />
  const toMarket = (
    <Button size="md" variant="secondary" onClick={back}>
      {t('share.backToMarket')}
    </Button>
  )
  const { shared } = now
  if (shared === null) {
    return (
      <LinkCard icon={UnavailableIcon} title={t('community.readFailed')} text={now.error ?? ''}>
        {toMarket}
        <Button
          size="md"
          variant="primary"
          icon={<Icon icon={RefreshIcon} size={14} />}
          onClick={() => setAttempt((n) => n + 1)}
        >
          {t('common:actions.retry')}
        </Button>
      </LinkCard>
    )
  }
  if (shared.state === 'newer') {
    const by = formatPublisherLabel(shared.handle, shared.official)
    return (
      <LinkCard
        icon={Store01Icon}
        title={shared.name}
        text={shared.description ? `${by} · ${shared.description}` : by}
        extra={t('share.needsNewer')}
      >
        <UpdateKettuButton />
        <CopyLinkButton url={shared.shareUrl} />
      </LinkCard>
    )
  }
  return (
    <LinkCard
      icon={UnavailableIcon}
      title={t(shared.state === 'taken-down' ? 'share.takenDownTitle' : 'share.goneTitle')}
      text={t(shared.state === 'taken-down' ? 'share.takenDown' : 'share.gone')}
    >
      {toMarket}
    </LinkCard>
  )
}
