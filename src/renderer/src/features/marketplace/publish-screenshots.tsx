// The pictures of a draft: added from the computer, removed, and dragged into order.

import { useEffect, useState, type ReactNode } from 'react'
import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { LISTING_SCREENSHOTS, type ListingScreenshot } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { tabSensors } from '@renderer/components/tab-sensors'
import { useHostScope } from '@renderer/stores/host-scope'
import { MarketButton, Shelf } from './market-ui'
import type { PublishMode } from './publish-page'
import { shotKey, type PageShot, type PublishShots } from './publish-shots'
import type { ShotPicker } from './publish-shot-picker'

/** A listing's screenshot, once the host fetched and checked it. */
function ListedImage({ shot: { url: at, sha256, type } }: { shot: ListingScreenshot }) {
  const { request } = useHostScope()
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    request('market.screenshot', { shot: { url: at, sha256, type } }).then(
      (data) => {
        if (live) setUrl(data)
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [request, at, sha256, type])
  return url ? <img src={url} alt="" draggable={false} /> : <span className="mkt-shotrow__wait" />
}

function Shot({
  shot,
  index,
  count,
  held,
  onRemove,
}: {
  shot: PageShot
  index: number
  count: number
  /** A change is being saved, so it stays where it is. */
  held: boolean
  /** Null where the screenshots only show. */
  onRemove: (() => void) | null
}) {
  const { t } = useTranslation('marketplace')
  const sorts = onRemove !== null && count > 1
  const { ref, isDragging } = useSortable({
    id: shotKey(shot),
    index,
    disabled: !sorts || held,
  })
  return (
    <figure
      ref={ref}
      className="mkt-shotrow__one"
      data-file={'path' in shot ? '' : undefined}
      data-sorts={sorts || undefined}
      data-dragging={isDragging || undefined}
      aria-label={t('publishPage.shots.nth', { n: index + 1, count })}
      title={sorts ? t('publishPage.shots.move') : undefined}
    >
      {'sha256' in shot ? (
        <ListedImage shot={shot} />
      ) : 'path' in shot ? (
        <span data-selectable={sorts ? undefined : ''}>{shot.path}</span>
      ) : (
        <img src={`data:${shot.type};base64,${shot.data}`} alt="" draggable={false} />
      )}
      {onRemove && (
        <button
          type="button"
          className="mkt-shotrow__x"
          data-kc-action=""
          disabled={held}
          aria-label={t('publishPage.shots.remove')}
          title={t('publishPage.shots.remove')}
          onClick={onRemove}
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      )}
    </figure>
  )
}

/** The pictures of a draft, in the order the page shows them; none leaves the shelf out. */
export function ScreenshotsShelf({
  mode,
  shots: { shown, busy, undone, arrange },
  changes,
  picker,
  tag,
}: {
  mode: PublishMode
  shots: PublishShots
  /** Whether the page can change them. */
  changes: boolean
  picker: ShotPicker
  tag?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  // A drag that changed nothing puts them back as they were.
  const [drawn, setDrawn] = useState(0)
  const edits = mode === 'edit' && changes
  if (shown.length === 0 && !picker.refused) return null
  const dragEnded = (event: DragEndEvent) => {
    const source = event.operation.source ?? null
    if (event.canceled || !isSortable(source)) return
    const { initialIndex, index } = source
    const moved = shown[initialIndex]
    if (initialIndex === index || !moved || busy) {
      setDrawn((n) => n + 1)
      return
    }
    arrange(shown.toSpliced(initialIndex, 1).toSpliced(index, 0, moved))
  }
  return (
    <Shelf
      title={t('publishPage.block.screenshots')}
      end={
        mode === 'edit' && (
          <span className="mkt-shelf__end">
            {tag}
            {edits && shown.length < LISTING_SCREENSHOTS.max && (
              <MarketButton look="quiet" busy={busy} onClick={picker.pick}>
                {t('publishPage.shots.add')}
              </MarketButton>
            )}
          </span>
        )
      }
    >
      <div className="mkt-shotrow">
        <DragDropProvider key={`${drawn}-${undone}`} sensors={tabSensors} onDragEnd={dragEnded}>
          {shown.map((shot, index) => (
            <Shot
              key={shotKey(shot)}
              shot={shot}
              index={index}
              count={shown.length}
              held={busy}
              onRemove={edits ? () => arrange(shown.filter((each) => each !== shot)) : null}
            />
          ))}
        </DragDropProvider>
      </div>
      {picker.refused && <p className="mkt-refused">{t('publishPage.shots.bad')}</p>}
    </Shelf>
  )
}
