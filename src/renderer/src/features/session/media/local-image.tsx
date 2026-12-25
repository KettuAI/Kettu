import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MediaGrant } from '@shared/media'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { cn } from '@renderer/lib/utils'
import type { ImageDimension } from '../markdown/local-images'
import { FRAME, FrameCaption, FrameRing, MEDIA_MAX_WIDTH } from './frame'
import { MessagePicture } from './message-picture'
import { useFilePicture } from './use-file-picture'
import { imageSurface } from './surface'

/**
 * The tallest an image shows in a reply, so a 16:10 or 16:9 screenshot fills the 600 px column and
 * only a taller one narrows; the viewer shows it whole.
 */
const MAX_HEIGHT = 400

/**
 * An image a reply names, in place, as a frame that opens the viewer, at most 600 px wide, with its
 * name and pixel size under it.
 */
export function LocalImage({
  path,
  name,
  alt,
  grant,
  viewerKey,
  maxWidth,
  maxHeight = MAX_HEIGHT,
  onOpen,
  onFailed,
}: {
  /** The file as the reply names it. */
  path: string
  name: string
  alt: string
  grant: MediaGrant
  viewerKey: string
  maxWidth?: ImageDimension | null
  maxHeight?: number
  onOpen: (from: HTMLElement) => void
  onFailed: () => void
}) {
  const { t } = useTranslation('session')
  const picture = useFilePicture(path, name)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const loaded = natural !== null
  const surface = imageSurface({ path: name, mimeType: grant.mimeType })
  const known = grant.width && grant.height ? { width: grant.width, height: grant.height } : null
  const boundedHeight = Math.min(maxHeight, MAX_HEIGHT)
  // An SVG's own size is in CSS pixels, not the picture's, so it gives none.
  const pixels = known ?? (surface === 'checker' ? natural : null)
  const caption = [alt || name, pixels && t('media.pixels', pixels)].filter(Boolean).join(' · ')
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
      <MessagePicture picture={picture} className="max-w-full">
        <button
          type="button"
          aria-label={t('media.openImage', { name: alt || name })}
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
          <img
            src={grant.url}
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
          <FrameRing />
        </button>
      </MessagePicture>
      <FrameCaption title={alt && alt !== name ? `${alt} · ${name}` : name}>{caption}</FrameCaption>
    </span>
  )
}
