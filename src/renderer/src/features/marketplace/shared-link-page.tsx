// Where a `kettu://marketplace/...` link lands until its listing is known: the question before
// anything is asked of kettu.sh while the catalog is off, then the listing's page in its place, or
// why there is none. It only ever opens a page: installing stays with that page's own button.

import { useEffect, useState } from 'react'
import { ArrowUp02Icon, Store01Icon, UnavailableIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketSharedListing } from '@shared/market-publish'
import { marketplaceShareUrl, marketplaceWebPage } from '@shared/marketplace-links'
import { toast } from '@renderer/components/ui/toast'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { openUpdatesFromCommand } from '@renderer/features/updates/open-updates'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import { replaceMarketplaceItem } from '@renderer/stores/view'
import { formatPublisherLabel } from './discover-model'
import { openPage } from './github-need-model'
import { ItemBones, ItemFrame, ItemGone, ItemUnread, type ItemBack } from './item-frame'
import { useLinkOpens } from './link-held'
import { MarketButton } from './market-ui'
import { itemKey } from './model'
import { sharedItem } from './published-keys'

export function SharedLinkPage({ address, back }: { address: string; back: ItemBack }) {
  const catalogOff = useMarketplaceCatalogOffHere()
  const loaded = useSettingsStore((s) => s.loaded)
  const opens = useLinkOpens((s) => s.count)
  return (
    <ItemFrame back={back}>
      {!loaded ? (
        <ItemBones />
      ) : catalogOff ? (
        <AskFirst address={address} />
      ) : (
        <Finding key={opens} address={address} back={back.onBack} />
      )}
    </ItemFrame>
  )
}

/** The catalog is off: nothing is asked for until the user turns it on here, or never. */
function AskFirst({ address }: { address: string }) {
  const { t } = useTranslation('marketplace')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const turnOn = () => {
    setBusy(true)
    setError(null)
    useSettingsStore
      .getState()
      .update({ cloud: { marketplaceCatalog: true } })
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setBusy(false))
  }
  return (
    <ItemGone icon={Store01Icon} title={t('share.askTitle')} line={error ?? t('share.askText')}>
      <MarketButton onClick={() => openPage(marketplaceWebPage(address))}>
        {t('share.openInBrowser')}
      </MarketButton>
      <MarketButton look="main" busy={busy} onClick={turnOn}>
        {t('share.turnOn')}
      </MarketButton>
    </ItemGone>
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
  const { t } = useTranslation('marketplace')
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
  if (!now) return <ItemBones />
  const { shared } = now
  if (shared === null) {
    return (
      <ItemUnread
        title={t('community.readFailed')}
        error={now.error ?? ''}
        retry={() => setAttempt((n) => n + 1)}
      />
    )
  }
  if (shared.state === 'newer') {
    const by = formatPublisherLabel(shared.handle, shared.official)
    const link = marketplaceShareUrl(shared.shareUrl)
    return (
      <ItemGone
        icon={ArrowUp02Icon}
        title={shared.name}
        line={
          <>
            {[by, shared.description].filter(Boolean).join(' · ')}
            <br />
            {t('share.needsNewer')}
          </>
        }
      >
        {link && (
          <MarketButton
            onClick={() =>
              void copyOrTell(link, () =>
                toast(t('market.do.copied'), undefined, { tone: 'success' }),
              )
            }
          >
            {t('market.do.copyLink')}
          </MarketButton>
        )}
        <MarketButton look="main" deed="warn" onClick={openUpdatesFromCommand}>
          {t('share.updateKettu')}
        </MarketButton>
      </ItemGone>
    )
  }
  return (
    <ItemGone
      icon={UnavailableIcon}
      title={t(shared.state === 'taken-down' ? 'share.takenDownTitle' : 'share.goneTitle')}
      line={t(shared.state === 'taken-down' ? 'share.takenDown' : 'share.gone')}
    >
      <MarketButton onClick={back}>{t('share.backToMarket')}</MarketButton>
    </ItemGone>
  )
}
