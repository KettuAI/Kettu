import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { cn } from '@renderer/lib/utils'
import { CarriedImage } from '../media/carried-image'
import { FRAME, FrameRing } from '../media/frame'
import { EntryIdContext, SessionIdContext } from '../media/grants'
import { MessagePicture } from '../media/message-picture'
import { useFilePicture } from '../media/use-file-picture'
import { imageSurface } from '../media/surface'
import { useMediaFile } from '../media/use-media-file'
import type { RowPicture } from './row-pictures'

const NO_GONE: ReadonlySet<string> = new Set()

function OrderBadge({ order }: { order: number }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute top-1.5 left-1.5 flex h-5 items-center rounded-md bg-(--media-badge) px-1.5 text-count text-(color:--media-foreground) tabular select-none"
    >
      #{order}
    </span>
  )
}

/**
 * Ordered 1-4-up inline thumbnail gallery for completed `imageGeneration` outputs surfaced beneath
 * collapsed tool steps. Single images keep their natural aspect ratio; multiple images arrange in
 * a 2-4-column grid with `#1`..`#N` order badges so replies referencing numbered variants match up.
 */
export const GeneratedImageGallery = memo(function GeneratedImageGallery({
  sessionId,
  pictures,
  className,
}: {
  sessionId: string
  pictures: readonly RowPicture[]
  className?: string
}) {
  const { t } = useTranslation('session')
  const [gone, setGone] = useState(NO_GONE)
  const markGone = useCallback(
    (key: string) => setGone((now) => (now.has(key) ? now : new Set(now).add(key))),
    [],
  )

  const ordered = pictures
    .map((picture, index) => ({ picture, order: index + 1 }))
    .filter(({ picture }) => !gone.has(picture.key))

  if (ordered.length === 0) return null

  const single = ordered.length === 1
  const showOrder = ordered.length > 1
  const countAttr = String(Math.min(ordered.length, 4))

  return (
    <div className={cn('ks-gen-gallery-wrap', className)}>
      <div className="ks-gen-gallery" data-count={countAttr}>
        {ordered.map(({ picture, order }) => {
          const badge = showOrder ? <OrderBadge order={order} /> : undefined
          const ariaLabel = showOrder
            ? t('media.openImage', { name: `#${order}` })
            : t('media.openImage', { name: '' }).trim()
          if (picture.kind === 'ref') {
            return (
              <CarriedImage
                key={picture.key}
                sessionId={sessionId}
                entryId={picture.entryId}
                index={picture.index}
                image={picture.image}
                buttonClassName={single ? 'w-fit max-w-full' : 'aspect-square w-full'}
                className={single ? 'max-h-72 max-w-full object-contain' : 'size-full object-cover'}
                badge={badge}
                ariaLabel={ariaLabel}
              />
            )
          }
          return (
            <SessionIdContext key={picture.key} value={sessionId}>
              <EntryIdContext value={picture.entryId}>
                <GeneratedFileTile
                  picture={picture}
                  single={single}
                  order={showOrder ? order : null}
                  onGone={markGone}
                />
              </EntryIdContext>
            </SessionIdContext>
          )
        })}
      </div>
    </div>
  )
})

function GeneratedFileTile({
  picture,
  single,
  order,
  onGone,
}: {
  picture: Extract<RowPicture, { kind: 'file' }>
  single: boolean
  order: number | null
  onGone: (key: string) => void
}) {
  const { t } = useTranslation('session')
  const near = useRef<HTMLSpanElement>(null)
  const media = useMediaFile(picture.path, 'tool', near)
  const { shown, name } = media
  const file = useFilePicture(picture.path, name)
  const [loaded, setLoaded] = useState(false)
  const asking = shown.kind === 'asking' && media.enabled
  const image = shown.kind === 'granted' && !shown.grant.tooLarge && shown.grant.kind === 'image'
  const gone = !asking && !image

  useEffect(() => {
    if (gone) onGone(picture.key)
  }, [gone, onGone, picture.key])

  if (gone) return null
  if (shown.kind !== 'granted') {
    return (
      <span
        ref={near}
        className={cn(FRAME, 'block', single ? 'size-48 max-w-full' : 'aspect-square w-full')}
      >
        <span className="block size-full animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)">
          <Skeleton render={<span />} className="block size-full rounded-none" />
        </span>
      </span>
    )
  }

  const { grant } = shown
  const surface = imageSurface({ path: name, mimeType: grant.mimeType })
  return (
    <MessagePicture picture={file} className={single ? 'w-fit max-w-full' : 'aspect-square w-full'}>
      <button
        type="button"
        aria-label={t('media.openImage', { name: order !== null ? `#${order} ${name}` : name })}
        data-viewer-key={media.viewerKey}
        onClick={(event) => media.open(event.currentTarget)}
        className={cn(
          FRAME,
          'group/media block cursor-zoom-in focus-ring',
          single ? 'w-fit max-w-full' : 'size-full',
        )}
      >
        <img
          src={grant.url}
          alt=""
          draggable={false}
          decoding="async"
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={() => media.failed(grant, null)}
          className={cn(
            'block transition-opacity duration-(--duration-fast)',
            single ? 'max-h-72 max-w-full object-contain' : 'size-full object-cover',
            surface === 'canvas' ? 'bg-canvas' : 'checkerboard',
            !loaded && 'opacity-0',
          )}
        />
        {order !== null && <OrderBadge order={order} />}
        <FrameRing />
      </button>
    </MessagePicture>
  )
}
