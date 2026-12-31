import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { cn } from '@renderer/lib/utils'
import type { ImageDimension } from '../markdown/local-images'
import { FRAME, FrameCaption, FrameRing, MEDIA_MAX_WIDTH } from './frame'
import { MessagePicture } from './message-picture'
import type { MessagePictureRef } from './picture-source'
import type { ImageSurface } from './surface'

/**
 * The tallest an image shows in a reply, so a 16:10 or 16:9 screenshot fills the 600 px column and
 * only a taller one narrows; the viewer shows it whole.
 */
const MAX_HEIGHT = 400

export type PicturePixels = { width: number; height: number }

/**
 * A picture in place in a reply, as a frame that opens the viewer, at most 600 px wide, with a
 * caption as wide as it is.
 */
export function ReplyPicture({
  picture,
  src,
  label,
  alt,
  known,
  surface,
  caption,
  title,
  viewerKey,
  maxWidth,
  maxHeight = MAX_HEIGHT,
  menu,
  onOpen,
  onFailed,
}: {
  picture: MessagePictureRef
  /** Null while its bytes are read. */
  src: string | null
  /** What the button that opens it calls it. */
  label: string
  alt: string
  /** Its size where that is known before it is drawn. */
  known: PicturePixels | null
  surface: ImageSurface
  caption: (pixels: PicturePixels | null) => ReactNode
  title: string
  viewerKey: string
  maxWidth?: ImageDimension | null
  maxHeight?: number
  menu?: ReactNode
  onOpen: (from: HTMLElement) => void
  onFailed: () => void
}) {
  const { t } = useTranslation('session')
  const [natural, setNatural] = useState<PicturePixels | null>(null)
  const loaded = natural !== null
  const boundedHeight = Math.min(maxHeight, MAX_HEIGHT)
  // An SVG's own size is in CSS pixels, not the picture's, so it gives none.
  const pixels = known ?? (surface === 'checker' ? natural : null)
  const widthLimits = known
    ? [
        '100%',
        `${MEDIA_MAX_WIDTH}px`,
        `${known.width}px`,
        `${(boundedHeight * known.width) / known.height}px`,
        ...(maxWidth ? [maxWidth.css] : []),
      ]
    : maxWidth
      ? ['100%', `${MEDIA_MAX_WIDTH}px`, maxWidth.css]
      : null
  return (
    <span
      data-local-image=""
      style={widthLimits ? { width: `min(${widthLimits.join(', ')})` } : undefined}
      className="mr-1.5 inline-flex max-w-[min(100%,600px)] flex-col align-top"
    >
      <MessagePicture picture={picture} menu={menu} className="max-w-full">
        <button
          type="button"
          aria-label={t('media.openImage', { name: label })}
          data-viewer-key={viewerKey}
          onClick={(event) => onOpen(event.currentTarget)}
          style={known ? { aspectRatio: `${known.width} / ${known.height}` } : undefined}
          className={cn(
            FRAME,
            'group/media block max-w-full cursor-zoom-in focus-ring',
            known ? 'w-full' : !loaded && 'size-24',
          )}
        >
          {!loaded && (
            // Shown only when the picture takes a while, so a quick one never flashes.
            <span className="absolute inset-0 animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)">
              <Skeleton render={<span />} className="block size-full rounded-[inherit]" />
            </span>
          )}
          {src !== null && (
            <img
              src={src}
              alt={alt}
              draggable={false}
              decoding="async"
              loading="lazy"
              onLoad={(event) => {
                const { naturalWidth: width, naturalHeight: height } = event.currentTarget
                setNatural({ width, height })
              }}
              onError={onFailed}
              style={known ? undefined : { maxHeight: boundedHeight }}
              className={cn(
                'block',
                surface === 'canvas' ? 'bg-canvas' : 'bg-card checkerboard',
                known ? 'size-full object-contain' : 'max-w-full',
              )}
            />
          )}
          <FrameRing />
        </button>
      </MessagePicture>
      <FrameCaption title={title}>{caption(pixels)}</FrameCaption>
    </span>
  )
}
