// What a publisher hears once a version went out: that it is live, or waits for review, and how to
// pass it on.

import type { TFunction } from 'i18next'
import { marketplaceShareUrl } from '@shared/marketplace-links'
import type { PublishResult } from '@shared/market-publish'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'

/** Copies the page of a listing people can open. */
export function copyListingLink(t: TFunction<'marketplace'>, url: string): void {
  void copyOrTell(url, () => toast(t('market.do.copied'), undefined, { tone: 'success' }))
}

export function tellPublished(
  t: TFunction<'marketplace'>,
  {
    sent,
    version,
    first,
    told,
  }: {
    sent: PublishResult
    version: string
    /** Whether it is the listing's first version. */
    first: boolean
    /** How many people hear that what they ran into is settled. */
    told: number
  },
): void {
  const { name } = sent
  if (sent.held !== undefined) {
    toast(t('market.publish.sent', { name }), undefined, { tone: 'success' })
  } else {
    const url = sent.visibility === 'private' ? null : marketplaceShareUrl(sent.shareUrl)
    toast(
      first
        ? t('published.toast.published', { name, version })
        : t('market.version.done', { name, version }),
      url ? { label: t('market.do.copyLink'), onClick: () => copyListingLink(t, url) } : undefined,
      {
        tone: 'success',
        ...(told > 0
          ? { description: t('market.version.told', { count: told, value: told }) }
          : {}),
      },
    )
  }
  // It is out either way; what did not go with it is said besides.
  if (sent.textError) {
    toast(t('publishPage.toast.textKept', { name, reason: sent.textError }), undefined, {
      tone: 'warning',
    })
  }
  if (sent.screenshotsError) {
    toast(t('publishPage.toast.shotsKept', { name, reason: sent.screenshotsError }), undefined, {
      tone: 'warning',
    })
  }
}
