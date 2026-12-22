import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertCircleIcon, ImageNotFound01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { cn } from '@renderer/lib/utils'
import { FrameRing } from './frame'
import { gridTiles } from './layout'
import { MessagePicture } from './message-picture'
import { useFilePicture } from './use-file-picture'
import { NamedMediaContext } from './named'
import { imageSurface } from './surface'
import { useMediaFile, type Shown } from './use-media-file'

const TILE = 'relative h-24 min-w-0 overflow-hidden rounded-tile'

/**
 * Two or more pictures one block names, as a row of three tiles; past three, the last tile counts
 * the rest. The viewer still steps through all of them. `images` marks them as Markdown images,
 * which the blocks of their message then leave out; otherwise the block's text names them, and
 * `known` holds the answers it has for them.
 */
export function MediaGrid({
  paths,
  images = false,
  known,
}: {
  paths: readonly string[]
  images?: boolean
  known?: ReadonlyMap<string, Shown>
}) {
  // The pictures that stay text, which leave the grid to the others.
  const [text, setText] = useState<ReadonlySet<string>>(new Set())
  const stays = useCallback((path: string) => setText((old) => new Set(old).add(path)), [])
  const { tiles, more } = gridTiles(
    paths.filter((path) => {
      const k = known?.get(path)
      if (k && k.kind !== 'text') return true
      return !text.has(path)
    }),
  )
  const named = useContext(NamedMediaContext)
  const rest = paths.slice(tiles.length).join('\0')
  // 网格第 4 张起的图片无独立 Tile 挂载，在 layout 阶段统一登记以首帧压制正文自动预览。
  useLayoutEffect(() => {
    if (!images || !named || rest === '') return
    const marks = rest.split('\0').map((path) => named.image(path))
    return () => marks.forEach((unmark) => unmark())
  }, [images, named, rest])
  // Nothing at all, so the block around the grid is empty and hides.
  if (tiles.length === 0) return null
  return (
    <div className="grid w-full max-w-[calc(600px*var(--ui-scale))] grid-cols-3 gap-1.5">
      {tiles.map((path, i) => (
        <LocalTile
          key={path}
          path={path}
          image={images}
          known={known?.get(path)}
          more={i === tiles.length - 1 ? more : 0}
          onText={stays}
        />
      ))}
    </div>
  )
}

/** One picture of a grid, cropped to its tile, as a button that opens the viewer. */
function LocalTile({
  path,
  image,
  known,
  more,
  onText,
}: {
  path: string
  image: boolean
  known: Shown | undefined
  more: number
  /** The picture stays the text it was in the sentence, so it takes no tile. */
  onText: (path: string) => void
}) {
  const { t } = useTranslation('session')
  const near = useRef<HTMLSpanElement>(null)
  const media = useMediaFile(path, image ? 'image' : 'text', near, known)
  const { shown, name } = media
  const picture = useFilePicture(path, name)
  const [loaded, setLoaded] = useState(false)
  const text = shown.kind === 'text' && !image
  useEffect(() => {
    if (text) onText(path)
  }, [text, onText, path])

  // Without a session nothing can be read, so the picture stays its name, as LocalMedia's does.
  if (!media.enabled) {
    return (
      <span title={path} className="min-w-0 truncate">
        {name}
        {more > 0 && ` ${t('media.moreBadge', { count: more })}`}
      </span>
    )
  }
  if (text) return null
  if (shown.kind === 'asking') {
    return (
      <span ref={near} className={cn(TILE, 'block')}>
        <Skeleton render={<span />} className="block size-full rounded-[inherit]" />
      </span>
    )
  }
  if (shown.kind === 'granted' && !shown.grant.tooLarge && shown.grant.kind === 'image') {
    const { grant } = shown
    const surface = imageSurface({ path: name, mimeType: grant.mimeType })
    return (
      <MessagePicture picture={picture} className="min-w-0">
        <button
          type="button"
          aria-label={
            more > 0
              ? t('media.openImageMore', { name, count: more })
              : t('media.openImage', { name })
          }
          data-viewer-key={media.viewerKey}
          onClick={(event) => media.open(event.currentTarget)}
          className={cn(TILE, 'group/media block w-full cursor-zoom-in bg-card focus-ring')}
        >
          {!loaded && (
            <span className="absolute inset-0 animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)">
              <Skeleton render={<span />} className="block size-full rounded-none" />
            </span>
          )}
          <img
            src={grant.url}
            alt=""
            draggable={false}
            decoding="async"
            loading="lazy"
            onLoad={() => setLoaded(true)}
            onError={() => media.failed(grant, null)}
            className={cn(
              'block size-full object-cover',
              surface === 'canvas' ? 'bg-canvas' : 'checkerboard',
            )}
          />
          {more > 0 && (
            <span
              aria-hidden
              className="absolute right-1.5 bottom-1.5 flex h-5 items-center rounded-md bg-(--media-badge) px-1.5 text-count text-(color:--media-foreground) tabular"
            >
              {t('media.moreBadge', { count: more })}
            </span>
          )}
          <FrameRing />
        </button>
      </MessagePicture>
    )
  }

  // A tile whose picture cannot show keeps its place and says why on hover; one that is missing
  // or unreadable asks again when pressed.
  const failed = shown.kind === 'failed'
  const why =
    shown.kind === 'failed'
      ? t('media.cannotReadShort', { message: shown.message })
      : shown.kind === 'missing'
        ? t('media.notFound', { path })
        : shown.kind === 'granted' && shown.grant.tooLarge
          ? t('media.tooLargeShort')
          : shown.kind === 'text'
            ? path
            : t('media.unsupportedShort')
  const body = (
    <>
      {failed ? (
        <HugeiconsIcon
          icon={AlertCircleIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-4 text-danger"
        />
      ) : (
        <HugeiconsIcon
          icon={ImageNotFound01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-4 text-icon"
        />
      )}
      <span className="w-full truncate text-meta text-tertiary">{name}</span>
      <FrameRing />
    </>
  )
  const state = cn(TILE, 'flex flex-col items-center justify-center gap-1 bg-subtle px-2')
  if (shown.kind === 'missing' || shown.kind === 'failed') {
    return (
      <button
        type="button"
        title={why}
        aria-label={t('media.retryFile', { name })}
        onClick={media.retry}
        className={cn(state, 'group/media focus-ring')}
      >
        {body}
      </button>
    )
  }
  return (
    <span title={why} className={state}>
      {body}
    </span>
  )
}
