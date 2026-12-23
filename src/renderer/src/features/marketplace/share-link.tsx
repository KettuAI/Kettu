// A listing's Copy link, and Update Kettu in place of Install where this Kettu is too old for it.

import { Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { marketplaceShareUrl } from '@shared/marketplace-links'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { openUpdatesFromCommand } from '@renderer/features/updates/open-updates'
import { errorMessage } from '@renderer/lib/host'
import { useSourceListing } from './share-hooks'

/** Copies the listing's web page as the service gave it; nothing shows for one without a page. */
export function CopyLinkButton({ url, size = 'md' }: { url: unknown; size?: 'sm' | 'md' }) {
  const { t } = useTranslation('marketplace')
  const link = marketplaceShareUrl(url)
  if (link === null) return null
  const copy = () => {
    const written = navigator.clipboard?.writeText(link)
    void written
      ?.then(() => toast(t('share.copiedToast'), undefined, { tone: 'success' }))
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size={size}
            variant="ghost"
            icon={<Icon icon={Link01Icon} size={16} />}
            aria-label={t('share.copy')}
            onClick={copy}
          />
        }
      />
      <TooltipContent>{t('share.copy')}</TooltipContent>
    </Tooltip>
  )
}

/** Copy link for an item installed from the listing. */
export function SourceCopyLink({
  listingId,
  size,
}: {
  listingId: string | null
  size?: 'sm' | 'md'
}) {
  return <CopyLinkButton url={useSourceListing(listingId)?.shareUrl} size={size} />
}

/** In place of Install, where this Kettu is too old for the item. */
export function UpdateKettuButton() {
  const { t } = useTranslation('marketplace')
  return (
    <Button size="md" variant="primary" onClick={openUpdatesFromCommand}>
      {t('share.updateKettu')}
    </Button>
  )
}
