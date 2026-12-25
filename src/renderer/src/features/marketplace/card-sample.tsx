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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { cardPage, cardPreview } from '@renderer/stores/market-cards'
import { useHostScope } from '@renderer/stores/host-scope'
import { CardFrame } from '../session/reply-cards/market-frame'
import './cards.css'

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
    <div ref={ref} className="mx-cc-cover" aria-hidden="true">
      {read && (read.preview === null || failed) ? (
        <span className="mx-cc-cover__none">{t('cards.failed')}</span>
      ) : read?.preview ? (
        <div className="mx-cc-cover__card" style={{ '--mx-cc-scale': COVER_SCALE } as object}>
          <Small preview={read.preview} onFail={() => setFailed(true)} />
        </div>
      ) : (
        <Skeleton className="mx-cc-cover__wait" />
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
  const wait = <Skeleton className="mx-cc-sample__wait" />
  return (
    <section className="mx-cc-sample">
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

/** One of the user's own cards, which has no page in the Marketplace: what it draws. */
export function OwnCardDialog({ card, onClose }: { card: InstalledCard; onClose: () => void }) {
  const { t, i18n } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const [page, setPage] = useState<string | null>()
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
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="mx-cc-dialog sm:max-w-[min(760px,calc(100vw-64px))]">
        <DialogHeader>
          <DialogTitle>{cardName(card, i18n.language)}</DialogTitle>
          <DialogDescription>{cardDescription(card, i18n.language)}</DialogDescription>
        </DialogHeader>
        {page === null ? (
          <p>{t('cards.failed')}</p>
        ) : (
          <Sample name={card.ref} preview={page ? { page, sample: card.sample } : null} />
        )}
      </DialogContent>
    </Dialog>
  )
}
