// What the page of anything listed on the Kettu Marketplace says and does whatever its kind: its
// words, who is told about it, and sharing and reporting it.

import { useState, type ReactNode } from 'react'
import { Flag01Icon, Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CommunityNeeds } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { marketplaceShareUrl } from '@shared/marketplace-links'
import type { Workflow } from '@shared/workflow'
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
import { copyOrTell } from '@renderer/lib/clipboard'
import { listingExamples, listingLinks, listingReadme } from './item-page-facts'
import type { TalkAbout } from './item-social'
import type { ItemAction } from './market-item'
import { ItemReport } from './item-report'
import { listingMaker } from './makers'
import { KIND_OF_LISTING } from './listing-kind'
import { ListingTile } from './market-tiles'
import { useNeededKettu } from './share-hooks'
import { useListingText } from './use-item-text'
import { useListingLooks } from './use-work'

export interface ShareAction {
  /** Null for a listing without a page on the web. */
  action: ItemAction | null
  dialog: ReactNode
}

/**
 * Copies the listing's page on the web. `minKettu` is the version it needs, which the sharer
 * confirms first, since an older Kettu can not read it.
 */
export function useShareAction(url: unknown, minKettu: string | null = null): ShareAction {
  const { t } = useTranslation(['marketplace', 'common'])
  const [asking, setAsking] = useState(false)
  const link = marketplaceShareUrl(url)
  if (link === null) return { action: null, dialog: null }
  const copy = () =>
    void copyOrTell(link, () =>
      toast(t('marketplace:market.do.copied'), undefined, { tone: 'success' }),
    )
  return {
    action: {
      label: t('marketplace:market.do.copyLink'),
      icon: Link01Icon,
      onSelect: () => (minKettu ? setAsking(true) : copy()),
    },
    dialog: minKettu && (
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('marketplace:share.workflowMinKettuTitle', { version: minKettu })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('marketplace:share.workflowMinKettuBody', { version: minKettu })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setAsking(false)
                copy()
              }}
            >
              {t('marketplace:share.workflowMinKettuConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ),
  }
}

/** Who made a listing, what is said of it and given for it, as its page tells. */
export function listingAbout(
  listing: MarketListing,
  own: Pick<TalkAbout, 'name' | 'kind' | 'tile' | 'installed'> & { version?: string | null },
): TalkAbout {
  const links = listingLinks(listing)
  return {
    listing: listing.id,
    maker: listingMaker(listing),
    mine: listing.mine,
    repository: links.repository,
    website: links.homepage,
    issues: listing.issues ?? null,
    tips: listing.tips ?? null,
    ...own,
    version: own.version ?? listing.version,
  }
}

export interface ListedItem {
  name: string
  line: string | null
  readme: ReturnType<typeof listingReadme>
  examples: string[]
  share: ItemAction | null
  report: ItemAction | null
  /** The Kettu this version needs, where the host's is older. */
  needs: CommunityNeeds | null
  dialogs: ReactNode
}

/** A listing's words and what its menu holds, the same for each kind of thing. */
export function useListedItem(
  listing: MarketListing,
  {
    preview = false,
    workflow = null,
    minKettu = null,
  }: { preview?: boolean; workflow?: Workflow | null; minKettu?: string | null } = {},
): ListedItem {
  const { t, i18n } = useTranslation('marketplace')
  const [reporting, setReporting] = useState(false)
  const text = useListingText(listing, { workflow, preview })
  const share = useShareAction(listing.shareUrl, minKettu)
  const needs = useNeededKettu(listing, !preview)
  const looks = useListingLooks(listing.id)
  const about = listingAbout(listing, {
    name: text.name,
    kind: KIND_OF_LISTING[listing.kind],
    tile: looks && <ListingTile item={looks} />,
    installed: false,
  })
  return {
    name: text.name,
    line: text.description,
    readme: listingReadme(text.listing),
    examples: listingExamples(listing, i18n.language),
    share: share.action,
    report:
      listing.mine && !preview
        ? null
        : {
            label: t('market.do.report'),
            icon: Flag01Icon,
            disabled: preview,
            onSelect: () => setReporting(true),
          },
    needs,
    dialogs: (
      <>
        {share.dialog}
        {!preview && (
          <ItemReport
            about={about}
            listing={{ id: listing.id, name: text.name }}
            open={reporting}
            onOpenChange={setReporting}
          />
        )}
      </>
    ),
  }
}
