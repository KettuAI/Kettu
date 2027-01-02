// A card for replies as the Marketplace shows it: drawn on the spot by its own page from its
// sample, small on a cover and as in a reply on its page.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  cardDescription,
  cardName,
  type CardPreview,
  type InstalledCard,
} from '@shared/market-cards'
import type { CardData } from '@shared/market-card-page'
import { parseReplyCard } from '@shared/reply-cards'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { cardPage, cardPreview } from '@renderer/stores/market-cards'
import { useHostScope } from '@renderer/stores/host-scope'
import { CardFrame } from '../session/reply-cards/market-frame'
import { MarketDialog, MarketDialogBody, MarketDialogFoot, MarketDialogHead } from './market-dialog'
import { MarketButton } from './market-ui'
import { useRemoveCard } from './card-get'
import { FromPluginOrigin } from './plugin-ui'
import { openPublishFolder } from './publish-flow'
import { cardSubject } from './tile-art'
import { ItemTile } from './tiles'
import './market-reply-cards.css'

const ReplyCardView = lazyPart(() => import('../session/reply-cards/reply-card'))

/** A cover is as wide as this for its card, and drawn smaller. */
const COVER_SCALE = 0.62

export interface SampleOf {
  id: string
  version: string
  handle: string
  slug: string
}

/** The listing's page and sample: null while they are read, and why when they could not be. */
function usePreview({ id, version }: SampleOf, wanted: boolean) {
  const { hostId } = useHostScope()
  const [read, setRead] = useState<{ of: string; preview: CardPreview | null } | null>(null)
  const of = `${hostId ?? ''}\0${id}\0${version}`
  useEffect(() => {
    if (!wanted) return
    let live = true
    const settle = (preview: CardPreview | null) => {
      if (live) setRead({ of, preview })
    }
    cardPreview(hostId, id, version).then(settle, () => settle(null))
    return () => {
      live = false
    }
  }, [wanted, of, hostId, id, version])
  return read?.of === of ? read : null
}

/** Whether the element was near the screen once: a cover is only drawn when it can be seen. */
function useSeen() {
  const ref = useRef<HTMLDivElement>(null)
  const [seen, setSeen] = useState(typeof IntersectionObserver !== 'function')
  useEffect(() => {
    const element = ref.current
    if (seen || !element) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true)
      },
      { rootMargin: '160px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [seen])
  return { ref, seen }
}

/** The card in small, without its title. It takes no clicks of its own. */
export function CardCover({ of }: { of: SampleOf }) {
  const { t } = useTranslation('marketplace')
  const { ref, seen } = useSeen()
  const read = usePreview(of, seen)
  const [failed, setFailed] = useState(false)
  return (
    <div ref={ref} className="mkt-pic__v mkt-cover" aria-hidden="true">
      {read && (read.preview === null || failed) ? (
        <span className="mkt-cover__none">{t('cards.failed')}</span>
      ) : read?.preview ? (
        <div className="mkt-cover__card" style={{ '--cover-scale': COVER_SCALE } as object}>
          <Small preview={read.preview} onFail={() => setFailed(true)} />
        </div>
      ) : (
        <Skeleton className="mkt-cover__wait" />
      )}
    </div>
  )
}

function Small({ preview, onFail }: { preview: CardPreview; onFail: () => void }) {
  const { i18n } = useTranslation()
  const data = useMemo<CardData>(() => {
    const card = parseReplyCard('card/sample', preview.sample, true)
    return {
      title: card.set.title ?? '',
      set: card.set,
      columns: card.head ?? [],
      rows: card.rows,
      done: true,
      value: null,
      narrow: true,
      language: i18n.language,
    }
  }, [preview.sample, i18n.language])
  return (
    <div inert className="rc" data-card="market">
      <CardFrame page={preview.page} title={data.title} data={data} scale={1} onFail={onFail} />
    </div>
  )
}

/** The card on its page, as it stands in a reply. */
export function CardSample({ of }: { of: SampleOf }) {
  const read = usePreview(of, true)
  if (read && read.preview === null) return null
  return <Sample name={`${of.handle}/${of.slug}`} preview={read?.preview ?? null} />
}

function Sample({
  name,
  preview,
}: {
  name: string
  preview: Pick<CardPreview, 'page' | 'sample'> | null
}) {
  const wait = <Skeleton className="mkt-sample__wait" />
  return (
    <section className="mkt-sample">
      <PartBoundary fallback={wait}>
        {preview ? (
          <ReplyCardView
            name={name}
            source={preview.sample}
            page={preview.page}
            done
            sessionId={null}
          />
        ) : (
          wait
        )}
      </PartBoundary>
    </section>
  )
}

/** One of the user's own cards, which no listing has a page for: what it draws. */
export function OwnCardDialog({
  card,
  onClose,
}: {
  card: InstalledCard | null
  onClose: () => void
}) {
  // What it showed last stays while it closes.
  const [last, setLast] = useState(card)
  if (card && card !== last) setLast(card)
  const shown = card ?? last
  return (
    <MarketDialog open={card !== null} onOpenChange={(open) => !open && onClose()} width="wide">
      {shown && <OwnCard key={shown.ref} card={shown} onClose={onClose} />}
    </MarketDialog>
  )
}

function OwnCard({ card, onClose }: { card: InstalledCard; onClose: () => void }) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  const { hostId } = useHostScope()
  const remove = useRemoveCard()
  const [page, setPage] = useState<string | null>()
  // Its files are nowhere else, so uninstalling it is asked once more.
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const { folder } = card
  useEffect(() => {
    let live = true
    cardPage(hostId, card).then(
      (read) => live && setPage(read?.page ?? null),
      () => live && setPage(null),
    )
    return () => {
      live = false
    }
  }, [hostId, card])
  const uninstall = async () => {
    setBusy(true)
    if (await remove(card)) onClose()
    setBusy(false)
  }
  return (
    <>
      <MarketDialogHead
        tile={<ItemTile subject={cardSubject(card.id)} />}
        title={cardName(card, i18n.language)}
        line={cardDescription(card, i18n.language)}
      />
      <MarketDialogBody>
        {page === null ? (
          <p>{t('cards.failed')}</p>
        ) : (
          <Sample name={card.ref} preview={page ? { page, sample: card.sample } : null} />
        )}
        {asking && card.source.kind !== 'plugin' && <p role="alert">{t('cards.removeOwnText')}</p>}
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          card.source.kind === 'plugin' ? (
            <FromPluginOrigin origin={card.source} onOpen={onClose} />
          ) : (
            !asking && (
              <MarketButton look="quiet" onClick={() => setAsking(true)}>
                {t('market.do.uninstall')}
              </MarketButton>
            )
          )
        }
      >
        {card.source.kind === 'plugin' ? null : asking ? (
          <>
            <MarketButton onClick={() => setAsking(false)}>
              {t('common:actions.cancel')}
            </MarketButton>
            <MarketButton look="danger" busy={busy} onClick={() => void uninstall()}>
              {t('market.do.uninstall')}
            </MarketButton>
          </>
        ) : (
          folder && (
            <MarketButton
              look="main"
              onClick={() => {
                onClose()
                openPublishFolder({ path: folder, draftId: null })
              }}
            >
              {t('cards.publish')}
            </MarketButton>
          )
        )}
      </MarketDialogFoot>
    </>
  )
}
