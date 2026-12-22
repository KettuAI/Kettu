import { memo, useCallback, useMemo, useRef } from 'react'
import {
  Download01Icon,
  Folder01Icon,
  LinkSquare02Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { mediaKindOfName, type MediaKind } from '@shared/media'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useIsLocallyOpenablePath } from '@renderer/features/files/wsl-local'
import type { ImageDimension } from '../markdown/local-images'
import { VIDEO_BOX } from './boxes'
import type { PlayedMedia } from './carried'
import { FileCard, FileCardButton, MediaFileCard } from './file-card'
import { MEDIA_MAX_WIDTH } from './frame'
import { fileType, mediaRows } from './layout'
import { LocalAudio } from './local-audio'
import { LocalImage } from './local-image'
import { LocalVideo } from './local-video'
import { MediaGrid } from './media-grid'
import { useMediaFile, useTextMedia, type MediaOrigin, type Shown } from './use-media-file'

/**
 * A media file a reply names by its path, from the media scheme: an image in its frame, a clip
 * behind its poster, a sound with Chromium's player, or a file card for one that shows no
 * preview. It asks for its grant once it nears the view, unless its block passes the answer it
 * has as `known`. A Markdown image is one the blocks of its message then leave out; any other
 * file that cannot be shown renders nothing. Give it `key={path}`, so a different path starts
 * over.
 */
export const LocalMedia = memo(function LocalMedia({
  path,
  origin,
  known,
  alt = '',
  imageWidth,
  imageHeight,
}: {
  path: string
  origin: MediaOrigin
  known?: Shown
  alt?: string
  /** Requested width hint from HTML `<img>` attributes, still bounded by the reply column. */
  imageWidth?: ImageDimension | null
  /** The tallest an image shows, when not as in a reply. */
  imageHeight?: number
}) {
  const near = useRef<HTMLSpanElement>(null)
  const media = useMediaFile(path, origin, near, known)
  const { shown, name, open, failed } = media
  const nominated = mediaKindOfName(name) ?? 'image'
  const granted = shown.kind === 'granted' ? shown.grant : null
  const playedMedia = useMemo<PlayedMedia | null>(
    () => (granted ? { kind: 'file', path, grant: granted } : null),
    [path, granted],
  )
  const handleOpen = useCallback((from: HTMLElement) => open(from, alt), [open, alt])
  const handleFailed = useCallback(
    (message: string | null) => {
      if (granted) failed(granted, message)
    },
    [failed, granted],
  )
  const handleImageFailed = useCallback(() => {
    if (granted) failed(granted, null)
  }, [failed, granted])

  if (!media.enabled || shown.kind === 'text') {
    // Under a block the reference stays the chip or link it was in the sentence.
    return origin === 'image' ? <span title={path}>{alt || name}</span> : null
  }
  if (shown.kind === 'asking') {
    return (
      <span
        ref={near}
        className={cn('align-top', LOADING[nominated])}
        style={nominated === 'video' ? { ...VIDEO_BOX, maxWidth: MEDIA_MAX_WIDTH } : undefined}
      >
        <span className="block size-full animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)">
          <Skeleton
            render={<span />}
            className={cn(
              'block size-full',
              nominated === 'audio' ? 'rounded-full' : 'rounded-code',
            )}
          />
        </span>
      </span>
    )
  }
  if (shown.kind === 'granted' && shown.grant.tooLarge) {
    return <MediaFileCard path={path} name={name} grant={shown.grant} reason="tooLarge" />
  }
  if (shown.kind === 'granted') {
    const { grant } = shown
    const fileMedia = playedMedia!
    if (grant.kind === 'video') {
      return (
        <LocalVideo
          media={fileMedia}
          name={name}
          viewerKey={media.viewerKey}
          onOpen={handleOpen}
          onFailed={handleFailed}
        />
      )
    }
    if (grant.kind === 'audio') {
      return <LocalAudio media={fileMedia} name={name} onFailed={handleFailed} />
    }
    return (
      <LocalImage
        path={path}
        name={name}
        alt={alt}
        grant={grant}
        viewerKey={media.viewerKey}
        maxWidth={imageWidth}
        maxHeight={imageHeight}
        onOpen={handleOpen}
        onFailed={handleImageFailed}
      />
    )
  }
  if (shown.kind === 'unsupported') {
    return <MediaFileCard path={path} name={name} grant={shown.grant} reason={shown.grant.kind} />
  }
  return <MediaState shown={shown} path={path} name={name} onRetry={media.retry} />
})

/**
 * The media files a block's text names, shown under it in its order once the block is `near` the
 * view and the host has answered for them: two or more pictures as one grid, every other file in
 * its own row. A path the host does not find stays as written, so nothing stands in for it while
 * the host is asked.
 */
export function MediaRows({ paths, near }: { paths: readonly string[]; near: boolean }) {
  const answers = useTextMedia(paths, near)
  const shown = paths.filter((path) => {
    const kind = answers.get(path)?.kind
    return kind !== undefined && kind !== 'text'
  })
  return mediaRows(shown).map((row) =>
    row.kind === 'grid' ? (
      // A block has one grid, which keeps its tiles as pictures join it.
      <MediaGrid key="grid" paths={row.paths} known={answers} />
    ) : (
      <LocalMedia key={row.path} path={row.path} origin="text" known={answers.get(row.path)} />
    ),
  )
}

const LOADING: Record<MediaKind, string> = {
  image: 'inline-block h-24 w-40',
  video: 'block w-full',
  audio: 'block h-13.5 w-full max-w-[calc(420px*var(--ui-scale))]',
  document: 'block w-full',
}

/** A file that is missing or unreadable, as a file card that can ask again. */
function MediaState({
  shown,
  path,
  name,
  onRetry,
}: {
  shown: Extract<Shown, { kind: 'missing' | 'failed' }>
  path: string
  name: string
  onRetry: () => void
}) {
  const { t } = useTranslation(['session', 'common'])
  return (
    <FileCard
      name={name}
      title={path}
      type={fileType(name)}
      meta={
        shown.kind === 'failed'
          ? t('media.cannotReadShort', { message: shown.message })
          : t('media.notFound', { path })
      }
      danger={shown.kind === 'failed'}
      actions={
        <FileCardButton label={t('common:actions.retry')} onClick={onRetry}>
          <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.9} aria-hidden className="size-3.5" />
        </FileCardButton>
      }
    />
  )
}

/** What a file in a format Chromium cannot show or play says, by its kind. */
export function UnsupportedReason({ kind }: { kind: MediaKind }) {
  const { t } = useTranslation('session')
  if (kind === 'video') return t('media.unsupportedVideo')
  return kind === 'audio' ? t('media.unsupportedAudio') : t('media.unsupported')
}

/** Open with default app and Show in the file manager: the ways out for such a file. */
export function PlayElsewhere({
  url,
  projectPath,
  onError,
}: {
  url: string
  /** The project the file is in, whose host may be another one. */
  projectPath: string | null
  onError: (message: string | null) => void
}) {
  const { t } = useTranslation('session')
  const projectOpenable = useIsLocallyOpenablePath(projectPath)
  const act = (action: (url: string) => Promise<unknown>) => () => {
    onError(null)
    action(url).catch((e: unknown) => onError(errorMessage(e)))
  }
  // A browser has no app or file manager of the host's, nor has this computer of another host's
  // (except same-machine WSL 2 on Windows); remote files can only be saved.
  if (isWeb || (projectPath !== null && !projectOpenable)) {
    return (
      <Button variant="outline" size="xs" onClick={act(window.kettu.media.saveAs)}>
        <HugeiconsIcon icon={Download01Icon} strokeWidth={1.9} aria-hidden />
        {t('media.saveAs')}
      </Button>
    )
  }
  return (
    <>
      <Button variant="outline" size="xs" onClick={act(window.kettu.media.openExternal)}>
        <HugeiconsIcon icon={LinkSquare02Icon} strokeWidth={1.9} aria-hidden />
        {t('media.openWithDefault')}
      </Button>
      <Button variant="outline" size="xs" onClick={act(window.kettu.media.reveal)}>
        <HugeiconsIcon icon={Folder01Icon} strokeWidth={1.9} aria-hidden />
        {t('media.showIn', { name: fileManagerName() })}
      </Button>
    </>
  )
}
