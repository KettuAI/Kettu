import { useEffect, useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketListing } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { useHostScope } from '@renderer/stores/host-scope'
import { avatarPackReady } from './ready'

/** Install on an avatar pack's own page, which a link opens; the directory has it on the card. */
export function AvatarPackAction({
  listing,
  offline,
}: {
  listing: MarketListing
  offline: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const packs = useAvatarPacksStore(
    (s) => s.packsByHost[avatarPackHostKey(hostId)] ?? EMPTY_AVATAR_PACKS,
  )
  const refresh = useAvatarPacksStore((s) => s.refresh)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    void refresh(hostId)
  }, [hostId, refresh])
  const installed = packs.some(
    (pack) => pack.source.kind === 'marketplace' && pack.source.listingId === listing.id,
  )
  if (installed) {
    return (
      <span className="mx-done mx-done--hero">
        <Icon icon={Tick02Icon} size={14} />
        {t('listing.installed')}
      </span>
    )
  }
  const install = async () => {
    if (busy) return
    setBusy(true)
    const { installMarketplace, remove } = useAvatarPacksStore.getState()
    try {
      const pack = await installMarketplace(listing.id, hostId)
      avatarPackReady(scope, pack.name, () => void remove(pack.id, hostId).catch(() => {}))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button
      size="lg"
      variant="primary"
      className="mx-hero-cta"
      disabled={offline}
      loading={busy}
      onClick={() => void install()}
    >
      {busy ? t('install.installing') : t('get.verb.install')}
    </Button>
  )
}
