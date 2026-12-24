// The publish page's screenshots block: images are added, removed and dragged into order.

import { useEffect, useRef, useState } from 'react'
import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { Cancel01Icon, ImageUploadIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  LISTING_SCREENSHOTS,
  MARKET_ICON_TYPES,
  type ListingScreenshot,
  type MarketIconType,
} from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { tabSensors } from '@renderer/components/tab-sensors'
import { useHostScope } from '@renderer/stores/host-scope'
import type { PublishMode } from './publish-page'
import { shotKey, type PageShot } from './publish-shots'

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
  return url ? <img src={url} alt="" draggable={false} /> : <span className="pp-shot__wait" />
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
      className="pp-shot"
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
          className="pp-shot__x"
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

export function ScreenshotsBlock({
  mode,
  shots,
  busy,
  undone,
  onAdd,
  onArrange,
}: {
  mode: PublishMode
  shots: PageShot[]
  busy: boolean
  undone: number
  /** Null where the page cannot change them. */
  onAdd: ((type: MarketIconType, data: string) => void) | null
  onArrange: ((shots: PageShot[]) => void) | null
}) {
  const { t } = useTranslation('marketplace')
  const input = useRef<HTMLInputElement>(null)
  const [refused, setRefused] = useState(false)
  // A drag that changed nothing puts them back as they were.
  const [drawn, setDrawn] = useState(0)
  const edits = mode === 'edit' && onArrange !== null
  const pick = (file: File) => {
    const type = MARKET_ICON_TYPES.find((each) => each === file.type)
    if (!type || file.size > LISTING_SCREENSHOTS.bytes) {
      setRefused(true)
      return
    }
    setRefused(false)
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      const data = text.slice(text.indexOf(',') + 1)
      if (data) onAdd?.(type, data)
    }
    reader.readAsDataURL(file)
  }
  const dragEnded = (event: DragEndEvent) => {
    const source = event.operation.source ?? null
    if (event.canceled || !isSortable(source)) return
    const { initialIndex, index } = source
    const moved = shots[initialIndex]
    if (initialIndex === index || !moved || busy) {
      setDrawn((n) => n + 1)
      return
    }
    onArrange?.(shots.toSpliced(initialIndex, 1).toSpliced(index, 0, moved))
  }
  if (shots.length === 0 && mode === 'preview') {
    return <p className="pp-quiet">{t('publishPage.shots.none')}</p>
  }
  return (
    <div className="pp-shots">
      <DragDropProvider key={`${drawn}-${undone}`} sensors={tabSensors} onDragEnd={dragEnded}>
        {shots.map((shot, index) => (
          <Shot
            key={shotKey(shot)}
            shot={shot}
            index={index}
            count={shots.length}
            held={busy}
            onRemove={edits ? () => onArrange(shots.filter((each) => each !== shot)) : null}
          />
        ))}
      </DragDropProvider>
      {mode === 'edit' && onAdd && shots.length < LISTING_SCREENSHOTS.max && (
        <>
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            icon={<Icon icon={ImageUploadIcon} size={14} />}
            onClick={() => input.current?.click()}
          >
            {t('publishPage.shots.add')}
          </Button>
          <input
            ref={input}
            type="file"
            hidden
            accept={MARKET_ICON_TYPES.join(',')}
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) pick(file)
            }}
          />
        </>
      )}
      {mode === 'edit' && !onAdd && shots.length === 0 && (
        <p className="pp-ph">{t('publishPage.shots.fromFolder')}</p>
      )}
      {refused && <p className="pp-link__bad">{t('publishPage.shots.bad')}</p>}
    </div>
  )
}
