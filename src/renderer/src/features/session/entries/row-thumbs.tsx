import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { cn } from '@renderer/lib/utils'
import { CarriedImage } from '../media/carried-image'
import { FRAME, FrameRing } from '../media/frame'
import { EntryIdContext, SessionIdContext } from '../media/grants'
import { MessagePicture } from '../media/message-picture'
import { useFilePicture } from '../media/use-file-picture'
import { imageSurface } from '../media/surface'
import { useMediaFile } from '../media/use-media-file'
import { goneThumbKey, rememberGoneThumb, selectRowThumbs, type RowPicture } from './row-pictures'

const THUMB = 'h-6.5 w-9.5 shrink-0'
const NO_PICTURES: ReadonlySet<string> = new Set()

/** The pictures a row shows: the last few of those that can be shown, and how many are left out. */
function useRowThumbs(
  sessionId: string,
  projectPath: string | null,
  pictures: readonly RowPicture[],
) {
  // A named file that turns out not to be an image, or not to exist, leaves no thumbnail.
  const [gone, setGone] = useState(NO_PICTURES)
  const markGone = useCallback(
    (key: string, persist: boolean) => {
      const scoped = goneThumbKey(sessionId, projectPath, key)
      if (persist) rememberGoneThumb(sessionId, projectPath, key)
      setGone((now) => (now.has(scoped) ? now : new Set(now).add(scoped)))
    },
    [sessionId, projectPath],
  )
  const { shown, more } = selectRowThumbs(pictures, sessionId, projectPath, gone)
  return { shown, more, markGone }
}

/**
 * Thumbnails of the pictures a folded row's steps carry or name, at the row's end and outside its
 * toggle, since a button cannot hold buttons. A click on one opens the viewer and leaves the row as
 * it is; an open row shows the pictures in its details instead (styles/session.css).
 */
export function RowThumbs({
  sessionId,
  pictures,
}: {
  sessionId: string
  pictures: readonly RowPicture[]
}) {
  const projectPath = useContext(ProjectPathContext)
  const { shown, more, markGone } = useRowThumbs(sessionId, projectPath, pictures)
  if (shown.length === 0) return null
  return <ThumbList sessionId={sessionId} shown={shown} more={more} onGone={markGone} />
}

function ThumbList({
  sessionId,
  shown,
  more,
  onGone,
}: {
  sessionId: string
  shown: RowPicture[]
  more: number
  onGone: (key: string, persist: boolean) => void
}) {
  const { t } = useTranslation('session')
  return (
    <span className="ks-thumbs flex shrink-0 items-center gap-1">
      {shown.map((picture) =>
        picture.kind === 'ref' ? (
          <CarriedImage
            key={picture.key}
            sessionId={sessionId}
            entryId={picture.entryId}
            index={picture.index}
            image={picture.image}
            className={cn(THUMB, 'object-cover')}
            quiet
          />
        ) : (
          <SessionIdContext key={picture.key} value={sessionId}>
            <EntryIdContext value={picture.entryId}>
              <FileThumb picture={picture} onGone={onGone} />
            </EntryIdContext>
          </SessionIdContext>
        ),
      )}
      {more > 0 && (
        <span aria-hidden className="ml-0.5 text-count text-tertiary tabular">
          {t('media.moreBadge', { count: more })}
        </span>
      )}
    </span>
  )
}

/** A named picture file, cropped to a thumbnail, asking for its grant once it nears the view. */
function FileThumb({
  picture,
  onGone,
}: {
  picture: Extract<RowPicture, { kind: 'file' }>
  onGone: (key: string, persist: boolean) => void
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
  const persistGone = gone && media.enabled && shown.kind !== 'failed'

  useEffect(() => {
    if (gone) onGone(picture.key, persistGone)
  }, [gone, persistGone, onGone, picture.key])

  if (gone) return null
  if (shown.kind !== 'granted') {
    return (
      <span ref={near} className={cn(FRAME, 'block', THUMB)}>
        {/* Shown only when the file takes a while, so a quick one never flashes. It does not pulse: the
            rows of an opened turn wait for their pictures out of view, each at the cost of a frame. */}
        <span className="block size-full animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)">
          <Skeleton render={<span />} className="block size-full animate-none rounded-none" />
        </span>
      </span>
    )
  }
  const { grant } = shown
  const surface = imageSurface({ path: name, mimeType: grant.mimeType })
  return (
    <MessagePicture picture={file} buttons={false} className="shrink-0">
      <button
        type="button"
        aria-label={t('media.openImage', { name })}
        data-viewer-key={media.viewerKey}
        onClick={(event) => media.open(event.currentTarget)}
        className={cn(FRAME, 'group/media block cursor-zoom-in focus-ring', THUMB)}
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
            'block size-full object-cover transition-opacity duration-(--duration-fast)',
            surface === 'canvas' ? 'bg-canvas' : 'checkerboard',
            !loaded && 'opacity-0',
          )}
        />
        <FrameRing />
      </button>
    </MessagePicture>
  )
}
