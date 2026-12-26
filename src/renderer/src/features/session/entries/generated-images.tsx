import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { ToolEntry } from '@shared/thread'
import { resolveFileOpenTarget } from '@shared/turn-change-actions'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { relativePath, shortDuration } from '@renderer/lib/format'
import { useSeconds } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openFile } from '@renderer/stores/files'
import { CarriedImage } from '../media/carried-image'
import { FRAME, FrameRing } from '../media/frame'
import { EntryIdContext, SessionIdContext } from '../media/grants'
import { MessagePicture } from '../media/message-picture'
import { useFilePicture } from '../media/use-file-picture'
import { imageSurface } from '../media/surface'
import { useMediaFile } from '../media/use-media-file'
import { toolTime } from '../tool-times'
import { drawnRows } from './drawn-rows'
import { rememberPictureSize, usePictureSizes } from './picture-sizes'
import { drawingOfEntry, drawnTiles, type DrawnTile, type RowPicture } from './row-pictures'

const NO_GONE: ReadonlySet<string> = new Set()

/** Which picture of several this is, shown while it is pointed at, as a reply may number them. */
function OrderBadge({ order }: { order: number }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute top-1.5 left-1.5 flex h-5 items-center rounded-md bg-(--media-badge) px-1.5 text-count text-(color:--media-foreground) tabular opacity-0 transition-opacity duration-(--duration-fast) select-none group-hover/media:opacity-100"
    >
      #{order}
    </span>
  )
}

/**
 * The pictures a run's tools make, below its steps whether those are folded or open: a place for
 * each from the start of its call, which its picture takes when it is there, in rows of one height
 * with every picture whole.
 */
export const DrawnGallery = memo(function DrawnGallery({
  sessionId,
  tiles,
  className,
}: {
  sessionId: string
  tiles: readonly DrawnTile[]
  className?: string
}) {
  const sizeOf = usePictureSizes()
  const [gone, setGone] = useState(NO_GONE)
  const markGone = useCallback(
    (key: string) => setGone((now) => (now.has(key) ? now : new Set(now).add(key))),
    [],
  )
  const shown = tiles.filter((tile) => !tile.picture || !gone.has(tile.picture.key))
  if (shown.length === 0) return null
  const rows = drawnRows(shown, (tile) => {
    const size = tile.picture ? sizeOf(tile.picture.key) : undefined
    return size && size.width / size.height
  })
  return (
    <div className={cn('ks-drawn', className)}>
      {rows.map((row) => (
        <div
          key={row.tiles[0]!.tile.key}
          className="ks-drawn__row"
          style={{ '--ks-row': row.width } as CSSProperties}
        >
          {row.tiles.map(({ tile, ratio }) => (
            <div
              key={tile.key}
              className="ks-drawn__tile"
              style={{ '--ks-ratio': ratio } as CSSProperties}
            >
              <DrawnPlace
                sessionId={sessionId}
                tile={tile}
                order={shown.length > 1 ? tiles.indexOf(tile) + 1 : null}
                onGone={markGone}
              />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
})

function DrawnPlace({
  sessionId,
  tile,
  order,
  onGone,
}: {
  sessionId: string
  tile: DrawnTile
  order: number | null
  onGone: (key: string) => void
}) {
  const { t } = useTranslation('session')
  // A picture whose place was seen waiting comes in; one that was there already just shows.
  const [waited] = useState(tile.state === 'drawing')
  const { picture } = tile
  if (tile.state === 'failed') {
    return (
      <div className="ks-drawn__failed" title={tile.reason}>
        <span className="ks-drawn__failed-name">{t('drawing.failed')}</span>
        {tile.reason && <span className="ks-drawn__reason">{tile.reason}</span>}
      </div>
    )
  }
  if (!picture) {
    return (
      <div className="ks-drawn__wait" title={tile.prompt}>
        <span className="ks-drawn__prompt">{tile.prompt ?? t('drawing.making')}</span>
        <DrawingTime sessionId={sessionId} entryId={tile.entryId} />
      </div>
    )
  }
  const name = [order !== null ? `#${order}` : null, tile.prompt?.slice(0, 120)]
    .filter(Boolean)
    .join(' ')
  const ariaLabel = t('media.openImage', { name }).trim()
  const badge = order !== null ? <OrderBadge order={order} /> : undefined
  const fresh = waited ? 'ks-drawn__fresh' : undefined
  if (picture.kind === 'ref') {
    return (
      <CarriedImage
        sessionId={sessionId}
        entryId={picture.entryId}
        index={picture.index}
        image={picture.image}
        buttonClassName="size-full"
        className={cn('size-full object-cover', fresh)}
        badge={badge}
        ariaLabel={ariaLabel}
        onSize={(width, height) => rememberPictureSize(picture.key, width, height)}
      />
    )
  }
  return (
    <SessionIdContext value={sessionId}>
      <EntryIdContext value={picture.entryId}>
        <DrawnFile
          picture={picture}
          ariaLabel={ariaLabel}
          badge={badge}
          fresh={fresh}
          onGone={onGone}
        />
      </EntryIdContext>
    </SessionIdContext>
  )
}

/** How long a picture has been in the making, as far as this window saw it. */
function DrawingTime({ sessionId, entryId }: { sessionId: string; entryId: string }) {
  const now = useSeconds()
  const { startedAt } = toolTime(sessionId, entryId)
  if (startedAt === undefined) return null
  return <span className="ks-drawn__time tabular">{shortDuration(now - startedAt)}</span>
}

function DrawnFile({
  picture,
  ariaLabel,
  badge,
  fresh,
  onGone,
}: {
  picture: Extract<RowPicture, { kind: 'file' }>
  ariaLabel: string
  badge: ReactNode
  fresh: string | undefined
  onGone: (key: string) => void
}) {
  const near = useRef<HTMLSpanElement>(null)
  const media = useMediaFile(picture.path, 'tool', near)
  const { shown, name } = media
  const file = useFilePicture(picture.path, name)
  const [loaded, setLoaded] = useState(false)
  const asking = shown.kind === 'asking' && media.enabled
  const image = shown.kind === 'granted' && !shown.grant.tooLarge && shown.grant.kind === 'image'
  const gone = !asking && !image
  const width = image ? shown.grant.width : undefined
  const height = image ? shown.grant.height : undefined

  useEffect(() => {
    if (gone) onGone(picture.key)
  }, [gone, onGone, picture.key])
  useEffect(() => {
    if (width && height) rememberPictureSize(picture.key, width, height)
  }, [picture.key, width, height])

  if (gone) return null
  if (shown.kind !== 'granted') {
    return (
      <span ref={near} className={cn(FRAME, 'block size-full')}>
        <span className="block size-full animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)">
          <Skeleton render={<span />} className="block size-full rounded-none" />
        </span>
      </span>
    )
  }
  const { grant } = shown
  const surface = imageSurface({ path: name, mimeType: grant.mimeType })
  return (
    <MessagePicture picture={file} className="size-full">
      <button
        type="button"
        aria-label={ariaLabel}
        data-viewer-key={media.viewerKey}
        onClick={(event) => media.open(event.currentTarget)}
        className={cn(FRAME, 'group/media block size-full cursor-zoom-in focus-ring')}
      >
        <img
          src={grant.url}
          alt=""
          draggable={false}
          decoding="async"
          loading="lazy"
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget
            rememberPictureSize(picture.key, naturalWidth, naturalHeight)
            setLoaded(true)
          }}
          onError={() => media.failed(grant, null)}
          className={cn(
            'block size-full object-cover',
            surface === 'canvas' ? 'bg-canvas' : 'checkerboard',
            loaded ? fresh : 'opacity-0',
          )}
        />
        {badge}
        <FrameRing />
      </button>
    </MessagePicture>
  )
}

/** What an opened step says of the picture it made: the picture, its prompt and where it is from. */
export function DrawingDetails({
  sessionId,
  entry,
  projectPath,
  pictures,
}: {
  sessionId: string
  entry: ToolEntry
  projectPath: string
  /** Whether the pictures show here too, as they do not right below a step on its own. */
  pictures: boolean
}) {
  const { t } = useTranslation('session')
  const sizeOf = usePictureSizes()
  const drawing = drawingOfEntry(entry)
  const tiles = drawnTiles([entry], projectPath).filter((tile) => tile.picture)
  const size = tiles.length === 1 ? sizeOf(tiles[0]!.picture!.key) : undefined
  const files = tiles.flatMap(({ picture }) => (picture?.kind === 'file' ? [picture.path] : []))
  const facts = [
    drawing?.server,
    drawing?.model,
    size && t('drawing.size', { width: size.width, height: size.height }),
  ].filter((fact) => typeof fact === 'string')
  return (
    <div className="ks-drawing">
      {pictures && (
        <DrawnGallery sessionId={sessionId} tiles={tiles} className="ks-drawn--inside" />
      )}
      {drawing?.prompt && (
        <p className="ks-drawing__prompt" data-selectable="" data-search-body="">
          {drawing.prompt}
        </p>
      )}
      {(facts.length > 0 || files.length > 0) && (
        <div className="ks-drawing__facts">
          {facts.map((fact) => (
            <span key={fact}>{fact}</span>
          ))}
          {files.map((path) => (
            <DrawnPath key={path} path={path} projectPath={projectPath} />
          ))}
        </div>
      )}
    </div>
  )
}

function DrawnPath({ path, projectPath }: { path: string; projectPath: string }) {
  const { t } = useTranslation('session')
  const target = resolveFileOpenTarget(path, projectPath)
  const shown = relativePath(path, projectPath)
  if (!target) return <span data-selectable="">{shown}</span>
  return (
    <button
      type="button"
      className="ks-drawing__file focus-ring"
      title={t('tool.openFile', { path: shown })}
      onClick={() => openFile(projectPath, target.path, null, { preview: true })}
    >
      {shown}
    </button>
  )
}
