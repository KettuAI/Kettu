import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { AiImageIcon, ImageNotFound01Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { ToolEntry } from '@shared/thread'
import { resolveFileOpenTarget } from '@shared/turn-change-actions'
import { Icon } from '@renderer/components/affect/app-shell'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { relativePath } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { openFile } from '@renderer/stores/files'
import { CarriedImage } from '../media/carried-image'
import { FRAME, FrameRing } from '../media/frame'
import { EntryIdContext, SessionIdContext } from '../media/grants'
import { MessagePicture } from '../media/message-picture'
import { useFilePicture } from '../media/use-file-picture'
import { imageSurface } from '../media/surface'
import { useMediaFile } from '../media/use-media-file'
import { allFailed, drawnLayout, formatAspectRatio } from './drawn-rows'
import { DrawnFailedCanvas, DrawnWaitCanvas } from './drawn-matrix'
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

const MAX_OPENED = 500
// The runs whose pictures all show, which stay so when the thread scrolls back to them.
const openedRuns = new Set<string>()

function rememberOpened(key: string, all: boolean): void {
  openedRuns.delete(key)
  if (all) openedRuns.add(key)
  if (openedRuns.size > MAX_OPENED) openedRuns.delete(openedRuns.values().next().value!)
}

/**
 * The pictures a run's tools make, below its steps whether those are folded or open: a place for
 * each from the start of its call, which its picture takes when it is there, in rows of one height
 * with every picture whole. Two rows show, and the rest when asked for.
 */
export const DrawnGallery = memo(function DrawnGallery({
  sessionId,
  tiles,
  className,
  onShowError,
}: {
  sessionId: string
  tiles: readonly DrawnTile[]
  className?: string
  /** Shows or hides the step of a picture that was not made, which has the error. */
  onShowError?: (entryId: string) => void
}) {
  const { t } = useTranslation('session')
  const sizeOf = usePictureSizes()
  const [gone, setGone] = useState(NO_GONE)
  const markGone = useCallback(
    (key: string) => setGone((now) => (now.has(key) ? now : new Set(now).add(key))),
    [],
  )
  const runKey = `${sessionId}\0${tiles[0]?.key ?? ''}`
  const [all, setAll] = useState(() => openedRuns.has(runKey))
  const showAll = (next: boolean): void => {
    rememberOpened(runKey, next)
    setAll(next)
  }
  const shown = tiles.filter((tile) => !tile.picture || !gone.has(tile.picture.key))
  if (shown.length === 0) return null
  const { rows, more, folds } = drawnLayout(shown, all, (tile) => {
    const size = tile.picture ? sizeOf(tile.picture.key) : undefined
    return size && size.width / size.height
  })
  const lastKey = more > 0 ? rows.at(-1)!.tiles.at(-1)!.tile.key : null
  return (
    <div className={cn('ks-drawn', className)}>
      {rows.map((row) => (
        <div
          key={row.tiles[0]!.tile.key}
          className="ks-drawn__row"
          style={{ '--ks-row': row.width } as CSSProperties}
        >
          {row.tiles.map(({ tile, ratio }) => {
            const tileIndex = tiles.indexOf(tile)
            return (
              <div
                key={tile.key}
                className="ks-drawn__tile"
                style={{ '--ks-ratio': ratio, '--ks-idx': Math.max(0, tileIndex) } as CSSProperties}
              >
                <div className="size-full" inert={tile.key === lastKey}>
                  <DrawnPlace
                    sessionId={sessionId}
                    tile={tile}
                    index={Math.max(0, tileIndex)}
                    ratio={ratio}
                    order={shown.length > 1 ? tileIndex + 1 : null}
                    failed={
                      shown.length > 1 && allFailed(shown)
                        ? t('drawing.allFailed')
                        : t('drawing.failed')
                    }
                    onGone={markGone}
                    onShowError={onShowError}
                  />
                </div>
                {tile.key === lastKey && (
                  <button
                    type="button"
                    className="ks-drawn__more tabular focus-ring"
                    aria-label={t('drawing.showMore', { count: more })}
                    onClick={() => showAll(true)}
                  >
                    +{more}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      ))}
      {all && folds && (
        <button type="button" className="ks-drawn__less focus-ring" onClick={() => showAll(false)}>
          {t('clamp.less')}
        </button>
      )}
    </div>
  )
})

// What went wrong on the way to a tool's service, which it words for its developers.
const REASONS = [
  ['refused', /safety system|content[ _-]?(?:policy|filter)|moderation/i],
  ['timeout', /\b(?:ETIMEDOUT|time[ -]?out|timed out|deadline exceeded)\b/i],
  [
    'connection',
    /\b(?:EOF|broken pipe|ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN|E(?:NET|HOST)UNREACH|connection (?:was )?(?:reset|refused|closed|aborted)|socket hang up|no such host|network is unreachable|fetch failed)\b/i,
  ],
] as const

/** A failure in plain words where it is a known one, else in the tool's own. */
function reasonText(t: TFunction<'session'>, reason: string): string {
  const known = REASONS.find(([, words]) => words.test(reason))
  return known ? t(`drawing.reason.${known[0]}`) : reason
}

function DrawnPlace({
  sessionId,
  tile,
  index,
  ratio,
  order,
  failed,
  onGone,
  onShowError,
}: {
  sessionId: string
  tile: DrawnTile
  index: number
  ratio: number
  order: number | null
  /** The words on a place whose picture was not made. */
  failed: string
  onGone: (key: string) => void
  onShowError: ((entryId: string) => void) | undefined
}) {
  const { t } = useTranslation('session')
  // A picture whose place was seen waiting comes in; one that was there already just shows.
  const [waited] = useState(tile.state === 'drawing')
  const { picture } = tile
  if (tile.state === 'failed') {
    return (
      <button
        type="button"
        className="ks-drawn__failed focus-ring"
        title={tile.reason}
        onClick={() => onShowError?.(tile.entryId)}
      >
        <div className="ks-drawn__mist" aria-hidden />
        <DrawnFailedCanvas index={index} />
        <div className="ks-drawn__grain" aria-hidden />
        <span className="ks-drawn__failed-body">
          <span className="ks-drawn__failed-orb" aria-hidden>
            <Icon icon={ImageNotFound01Icon} size={17} />
          </span>
          <span className="ks-drawn__failed-name">{failed}</span>
          {tile.reason && <span className="ks-drawn__reason">{reasonText(t, tile.reason)}</span>}
        </span>
        {onShowError && (
          <span className="ks-drawn__failed-hint" aria-hidden>
            {t('drawing.viewError')}
          </span>
        )}
      </button>
    )
  }
  if (!picture) {
    const ratioLabel = formatAspectRatio(tile.ratio ?? ratio)
    return (
      <div
        role="img"
        aria-label={t('drawing.making')}
        className="ks-drawn__wait"
        title={tile.prompt}
      >
        <div className="ks-drawn__ambient" aria-hidden>
          <div className="ks-drawn__cloud ks-drawn__cloud--1" />
          <div className="ks-drawn__cloud ks-drawn__cloud--2" />
          <div className="ks-drawn__cloud ks-drawn__cloud--3" />
          <div className="ks-drawn__cloud ks-drawn__cloud--4" />
        </div>
        <DrawnWaitCanvas index={index} />
        <div className="ks-drawn__grain" aria-hidden />
        <span className="ks-drawn__center" aria-hidden>
          <span className="ks-drawn__orb">
            <Icon icon={AiImageIcon} size={18} />
          </span>
        </span>
        {ratioLabel && (
          <span className="ks-drawn__ratio tabular" aria-hidden>
            {ratioLabel}
          </span>
        )}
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
      data-opens="pane:files"
      onClick={() => openFile(projectPath, target.path, null, { preview: true })}
    >
      {shown}
    </button>
  )
}
