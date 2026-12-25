// A listing's Copy link, and Update Kettu in place of Install where this Kettu is too old for it.

import { useState } from 'react'
import { Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { marketplaceShareUrl } from '@shared/marketplace-links'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { openUpdatesFromCommand } from '@renderer/features/updates/open-updates'
import { copyOrTell } from '@renderer/lib/clipboard'
import { useSourceListing } from './share-hooks'

/**
 * Copies the listing's web page as the service gave it; nothing shows for one without a page.
 * When `minKettuVersion` is set (e.g. workflows setting `limits.parallel`), confirms before copying
 * so the sharer knows older Kettu versions cannot read it.
 */
export function CopyLinkButton({
  url,
  size = 'md',
  minKettuVersion = null,
}: {
  url: unknown
  size?: 'sm' | 'md'
  minKettuVersion?: string | null
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const [confirmOpen, setConfirmOpen] = useState(false)
  const link = marketplaceShareUrl(url)
  if (link === null) return null
  const performCopy = () => {
    void copyOrTell(link, () =>
      toast(t('marketplace:share.copiedToast'), undefined, { tone: 'success' }),
    )
  }
  const copy = () => {
    if (minKettuVersion) {
      setConfirmOpen(true)
      return
    }
    performCopy()
  }
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size={size}
              variant="ghost"
              icon={<Icon icon={Link01Icon} size={16} />}
              aria-label={t('marketplace:share.copy')}
              onClick={copy}
            />
          }
        />
        <TooltipContent>{t('marketplace:share.copy')}</TooltipContent>
      </Tooltip>
      {minKettuVersion && (
        <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t('marketplace:share.workflowMinKettuTitle', { version: minKettuVersion })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t('marketplace:share.workflowMinKettuBody', { version: minKettuVersion })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  setConfirmOpen(false)
                  performCopy()
                }}
              >
                {t('marketplace:share.workflowMinKettuConfirm')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  )
}

/** Copy link for an item installed from the listing. */
export function SourceCopyLink({
  listingId,
  size,
  minKettuVersion = null,
}: {
  listingId: string | null
  size?: 'sm' | 'md'
  minKettuVersion?: string | null
}) {
  const source = useSourceListing(listingId)
  return (
    <CopyLinkButton
      url={source?.shareUrl}
      size={size}
      minKettuVersion={minKettuVersion ?? source?.minKettuVersion ?? null}
    />
  )
}

/** In place of Install, where this Kettu is too old for the item. */
export function UpdateKettuButton() {
  const { t } = useTranslation('marketplace')
  return (
    <Button size="lg" variant="primary" className="mx-hero-cta" onClick={openUpdatesFromCommand}>
      {t('share.updateKettu')}
    </Button>
  )
}
