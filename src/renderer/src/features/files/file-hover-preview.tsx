import {
  cloneElement,
  isValidElement,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  File01Icon,
  FileNotFoundIcon,
  Folder01Icon,
  Image01Icon,
  Link01Icon,
  RotateClockwiseIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isDirectoryReadError, type FileContent, type FolderList } from '@shared/files'
import type { MediaGrant } from '@shared/media'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { Skeleton } from '@renderer/components/ui/skeleton'
import {
  HOVER_COLLISION_AVOIDANCE,
  hoverCollisionPadding,
  resolveHoverCollisionBoundary,
  useOverlayBoundary,
} from '@renderer/features/shell/overlay-boundary'
import { useDark } from '@renderer/hooks/use-dark'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { bytes } from '@renderer/lib/format'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useThemesStore } from '@renderer/stores/themes'
import {
  folderPreviewKey,
  getCachedFilePreview,
  getCachedFolderPreview,
  isDetectedDirectory,
  markDetectedDirectory,
  previewSourceKey,
  readFilePreview,
  readFolderPreview,
  type FilePreviewSource,
  type FolderPreviewSource,
} from './file-hover-cache'
import { highlightPreviewLines, previewTokenStyle, type PreviewToken } from './file-hover-highlight'
import {
  computePreviewScrollTop,
  FILE_HOVER_CLOSE_DELAY_MS,
  FILE_HOVER_MAX_FOLDER_ITEMS,
  FILE_HOVER_OPEN_DELAY_MS,
  FILE_HOVER_POPUP_SIZE,
  formatLineRange,
  slicePreviewText,
  type LineRange,
  type PreviewTextSlice,
} from './file-hover-model'
import { FileTypeIcon } from './file-type-icon'
import { folderOf, nameOf } from './paths'
import { paneGlide } from '@renderer/features/shell/pane-glide'

const ENTRIES_GLIDE = paneGlide('button')

type HoverAnchor = ComponentProps<typeof HoverCardContent>['anchor']

export type FileHoverPreviewKind = 'file' | 'folder' | 'image' | 'missing'

export interface FileHoverPreviewCardProps {
  /** Project or agent file source; null for folders, external attachments, or missing entries. */
  source: FilePreviewSource | null
  /** Display path shown in the header (relative for project files, absolute for agent files). */
  path: string
  /** Optional 1-based inclusive line range to highlight and scroll to. */
  range?: LineRange | null
  /** Entry kind when no host file read is needed (folder, attached image, missing). */
  kind?: FileHoverPreviewKind
  /** Pre-existing thumbnail URL for image chips whose bytes are carried as an attachment. */
  thumb?: string | null
  /** Optional file size in bytes for external attachments. */
  size?: number | null
  /** Optional custom message for missing entries. */
  missingMessage?: string | null
  /** Opens the file in the Files pane (or default target); shown as a compact header button. */
  onOpen?: (() => void) | null
  /** 点击文件夹预览内的子文件或子目录时的回调。 */
  onOpenEntry?: ((path: string, folder: boolean) => void) | null
  /** 运行期读取文件时发现目标实际为目录时的通知回调。 */
  onDetectedFolder?: () => void
  /** Preloaded content override, mainly useful for deterministic rendering and tests. */
  initialContent?: FileContent | null
  /** 预加载的文件夹内容，便于确定性渲染。 */
  initialFolder?: FolderList | null
  /** Preloaded error override, mainly useful for deterministic rendering and tests. */
  initialError?: unknown
}

export interface FileHoverPreviewProps extends FileHoverPreviewCardProps {
  /** Controlled open state; when omitted, the component manages its own open state. */
  open?: boolean
  /** Controlled open state callback. */
  onOpenChange?: (open: boolean) => void
  /** Suppresses the hover card while another overlay such as a context menu is open. */
  suppressed?: boolean
  /** Optional virtual anchor (such as the first line rect of a wrapped inline link). */
  anchor?: HoverAnchor
  /** 可选显式碰撞边界，未提供时在侧边栏打开状态下默认约束在当前会话列内。 */
  collisionBoundary?: Element | null
  /** Trigger element passed to HoverCardTrigger `render`. */
  trigger: ReactElement<Record<string, unknown>>
  /** Trigger children rendered inside `trigger`. */
  children?: ReactNode
}

/**
 * Desktop-only interactive hover preview for thread file references.
 * On touch/no-hover devices (`useNoHover() === true`), renders the trigger directly with no
 * HoverCard wrapper so mobile and touch interactions stay completely untouched.
 */
export function FileHoverPreview({
  open: controlledOpen,
  onOpenChange,
  suppressed = false,
  anchor,
  collisionBoundary: explicitCollisionBoundary,
  trigger,
  children,
  onOpen,
  onOpenEntry,
  ...cardProps
}: FileHoverPreviewProps) {
  const noHover = useNoHover()
  const contextBoundary = useOverlayBoundary()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  if (noHover) {
    return children !== undefined && isValidElement(trigger)
      ? cloneElement(trigger, undefined, children)
      : trigger
  }

  const isOpen = open && !suppressed
  const collisionBoundary = resolveHoverCollisionBoundary(
    explicitCollisionBoundary,
    contextBoundary,
    anchor,
  )
  const handleOpen = onOpen
    ? () => {
        setOpen(false)
        onOpen()
      }
    : null
  const handleOpenEntry = onOpenEntry
    ? (entryPath: string, folder: boolean) => {
        setOpen(false)
        onOpenEntry(entryPath, folder)
      }
    : null

  return (
    <HoverCard open={isOpen} onOpenChange={(next) => setOpen(next && !suppressed)}>
      <HoverCardTrigger
        delay={FILE_HOVER_OPEN_DELAY_MS}
        closeDelay={FILE_HOVER_CLOSE_DELAY_MS}
        render={trigger}
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent
        anchor={anchor}
        align="start"
        side="bottom"
        sideOffset={6}
        collisionBoundary={collisionBoundary}
        collisionPadding={hoverCollisionPadding()}
        collisionAvoidance={HOVER_COLLISION_AVOIDANCE}
        className={cn('flex flex-col overflow-hidden p-0', FILE_HOVER_POPUP_SIZE)}
      >
        {isOpen && (
          <FileHoverPreviewCard {...cardProps} onOpen={handleOpen} onOpenEntry={handleOpenEntry} />
        )}
      </HoverCardContent>
    </HoverCard>
  )
}

interface LoadState {
  key: string
  content: FileContent | null
  error: unknown
}

interface FolderLoadState {
  key: string
  list: FolderList | null
  error: unknown
}

/**
 * Scrollable file preview card shown inside the hover popover: compact path header, optional
 * line-range badge, quick open action, and bounded scrollable code/image/folder/meta preview body.
 */
export function FileHoverPreviewCard({
  source,
  path,
  range = null,
  kind = 'file',
  thumb = null,
  size = null,
  missingMessage = null,
  onOpen = null,
  onOpenEntry = null,
  onDetectedFolder,
  initialContent,
  initialFolder,
  initialError,
}: FileHoverPreviewCardProps) {
  const { t } = useTranslation('files')
  const [reloadCount, setReloadCount] = useState(0)
  const [loaded, setLoaded] = useState<LoadState | null>(null)
  const [folderLoaded, setFolderLoaded] = useState<FolderLoadState | null>(null)
  const normalizedPath = path.replace(/\/+$/, '') || path
  const cachedDetected = kind === 'file' && isDetectedDirectory(source)
  const shouldFetch =
    source !== null &&
    kind !== 'folder' &&
    kind !== 'missing' &&
    !cachedDetected &&
    initialContent === undefined &&
    initialError === undefined
  const cacheKey = source ? previewSourceKey(source) : null
  const requestKey = cacheKey ? `${cacheKey}#${reloadCount}` : null
  const cached = useMemo(
    () => (shouldFetch && source && reloadCount === 0 ? getCachedFilePreview(source) : null),
    [shouldFetch, source, reloadCount],
  )

  useEffect(() => {
    if (!shouldFetch || !source || !requestKey || cached !== null) return
    let active = true
    void readFilePreview(source, { force: reloadCount > 0 }).then(
      (content) => {
        if (active) setLoaded({ key: requestKey, content, error: null })
      },
      (error: unknown) => {
        if (active) setLoaded({ key: requestKey, content: null, error })
      },
    )
    return () => {
      active = false
    }
  }, [shouldFetch, source, requestKey, cached, reloadCount])

  const content =
    initialContent !== undefined
      ? initialContent
      : cached !== null
        ? cached
        : loaded?.key === requestKey
          ? loaded.content
          : null
  const fileError =
    initialError !== undefined
      ? initialError
      : cached !== null
        ? null
        : loaded?.key === requestKey
          ? loaded.error
          : null

  const detectedFolder = kind === 'file' && (cachedDetected || isDirectoryReadError(fileError))
  const effectiveKind: FileHoverPreviewKind = detectedFolder ? 'folder' : kind
  const notifyDetectedFolder = useEffectEvent(() => onDetectedFolder?.())

  useEffect(() => {
    if (!source || kind !== 'file' || !isDirectoryReadError(fileError)) return
    markDetectedDirectory(source)
    notifyDetectedFolder()
  }, [source, kind, fileError])

  const folderSource = useMemo<FolderPreviewSource | null>(
    () =>
      effectiveKind === 'folder' && source?.kind === 'project'
        ? {
            projectPath: source.projectPath,
            path: normalizedPath,
            ...(source.sessionId && { sessionId: source.sessionId }),
          }
        : null,
    [effectiveKind, source, normalizedPath],
  )
  const shouldFetchFolder =
    folderSource !== null &&
    initialFolder === undefined &&
    !(kind === 'folder' && initialError !== undefined)
  const folderRequestKey = folderSource ? `${folderPreviewKey(folderSource)}#${reloadCount}` : null
  const cachedFolder = useMemo(
    () =>
      shouldFetchFolder && folderSource && reloadCount === 0
        ? getCachedFolderPreview(folderSource)
        : null,
    [shouldFetchFolder, folderSource, reloadCount],
  )

  useEffect(() => {
    if (!shouldFetchFolder || !folderSource || !folderRequestKey || cachedFolder !== null) return
    let active = true
    void readFolderPreview(folderSource, { force: reloadCount > 0 }).then(
      (list) => {
        if (active) setFolderLoaded({ key: folderRequestKey, list, error: null })
      },
      (error: unknown) => {
        if (active) setFolderLoaded({ key: folderRequestKey, list: null, error })
      },
    )
    return () => {
      active = false
    }
  }, [shouldFetchFolder, folderSource, folderRequestKey, cachedFolder, reloadCount])

  const folderContent =
    initialFolder !== undefined
      ? initialFolder
      : cachedFolder !== null
        ? cachedFolder
        : folderLoaded?.key === folderRequestKey
          ? folderLoaded.list
          : null
  const folderError =
    kind === 'folder' && initialError !== undefined
      ? initialError
      : cachedFolder !== null
        ? null
        : folderLoaded?.key === folderRequestKey
          ? folderLoaded.error
          : null
  const loading =
    effectiveKind === 'folder'
      ? shouldFetchFolder && folderContent === null && folderError === null
      : shouldFetch && content === null && fileError === null
  const error = effectiveKind === 'folder' ? folderError : fileError

  const fileName = nameOf(normalizedPath) || normalizedPath
  const folder = folderOf(normalizedPath)
  const lineRangeText = effectiveKind === 'folder' ? null : formatLineRange(range)

  return (
    <div data-file-hover-preview="" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-subtle px-3 py-2">
        {effectiveKind === 'folder' ? (
          <FileTypeIcon path={normalizedPath} folder className="size-4 shrink-0" />
        ) : (
          <FileTypeIcon path={normalizedPath} className="size-4 shrink-0" />
        )}
        <div
          className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden"
          title={normalizedPath}
        >
          <span className="max-w-full shrink-0 truncate text-small font-medium text-primary">
            {fileName}
          </span>
          {folder && (
            <span className="min-w-0 truncate font-mono text-caption text-tertiary">{folder}</span>
          )}
        </div>
        {lineRangeText && (
          <span
            data-preview-range=""
            className="shrink-0 rounded-sm bg-control-on-tint px-1.5 py-0.5 font-mono text-caption text-control-on tabular"
          >
            {t('hoverPreview.lineBadge', { lines: lineRangeText })}
          </span>
        )}
        {onOpen && (
          <button
            type="button"
            data-preview-open=""
            aria-label={t('hoverPreview.openInFiles')}
            onClick={onOpen}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-secondary transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring"
          >
            <span>{t('hoverPreview.openInFiles')}</span>
            <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={1.9} aria-hidden />
          </button>
        )}
      </div>

      <PreviewBody
        path={normalizedPath}
        kind={effectiveKind}
        range={range}
        thumb={thumb}
        size={size}
        missingMessage={missingMessage}
        loading={loading}
        content={content}
        folderContent={folderContent}
        hasFolderSource={folderSource !== null || initialFolder !== undefined}
        error={error}
        contentKey={(effectiveKind === 'folder' ? folderRequestKey : requestKey) ?? normalizedPath}
        onOpen={onOpen}
        onOpenEntry={onOpenEntry}
        onRetry={() => setReloadCount((c) => c + 1)}
      />
    </div>
  )
}

function PreviewBody({
  path,
  kind,
  range,
  thumb,
  size,
  missingMessage,
  loading,
  content,
  folderContent,
  hasFolderSource,
  error,
  contentKey,
  onOpen,
  onOpenEntry,
  onRetry,
}: {
  path: string
  kind: FileHoverPreviewKind
  range: LineRange | null
  thumb: string | null
  size: number | null
  missingMessage: string | null
  loading: boolean
  content: FileContent | null
  folderContent: FolderList | null
  hasFolderSource: boolean
  error: unknown
  contentKey: string
  onOpen: (() => void) | null
  onOpenEntry: ((path: string, folder: boolean) => void) | null
  onRetry: () => void
}) {
  const { t } = useTranslation('files')

  if (kind === 'folder') {
    if (!hasFolderSource) {
      return (
        <MetaNotice
          icon={Folder01Icon}
          title={t('hoverPreview.folderTitle')}
          description={t('hoverPreview.folderDescription')}
        />
      )
    }
    if (loading) return <PreviewSkeleton />
    if (error !== null) {
      const missing = errorCode(error) === 'not_found'
      return (
        <MetaNotice
          icon={missing ? FileNotFoundIcon : Alert02Icon}
          title={t('hoverPreview.loadFailed')}
          description={missing ? t('preview.missing') : errorMessage(error)}
        >
          {!missing && (
            <button
              type="button"
              data-preview-retry=""
              onClick={onRetry}
              className="mt-2 inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-1 text-caption font-medium text-primary transition-colors hover:bg-hover focus-visible:focus-ring"
            >
              <HugeiconsIcon icon={RotateClockwiseIcon} size={12} strokeWidth={1.9} aria-hidden />
              {t('hoverPreview.retry')}
            </button>
          )}
        </MetaNotice>
      )
    }
    if (folderContent !== null) {
      return <FolderPreview list={folderContent} onOpen={onOpen} onOpenEntry={onOpenEntry} />
    }
    return (
      <MetaNotice
        icon={Folder01Icon}
        title={t('hoverPreview.folderTitle')}
        description={t('hoverPreview.folderDescription')}
      />
    )
  }

  if (kind === 'missing') {
    return (
      <MetaNotice
        icon={FileNotFoundIcon}
        title={t('preview.openFailed')}
        description={missingMessage ?? t('preview.missing')}
      />
    )
  }

  if (kind === 'image' && content === null && !loading && error === null) {
    return thumb ? (
      <ImagePreview src={thumb} alt={nameOf(path)} size={size} />
    ) : (
      <MetaNotice
        icon={Image01Icon}
        title={nameOf(path)}
        description={
          size !== null ? t('hoverPreview.mediaDescription', { size: bytes(size) }) : path
        }
      />
    )
  }

  if (loading) {
    return <PreviewSkeleton />
  }

  if (error !== null) {
    const missing = errorCode(error) === 'not_found'
    return (
      <MetaNotice
        icon={missing ? FileNotFoundIcon : Alert02Icon}
        title={t('hoverPreview.loadFailed')}
        description={missing ? t('preview.missing') : errorMessage(error)}
      >
        {!missing && (
          <button
            type="button"
            data-preview-retry=""
            onClick={onRetry}
            className="mt-2 inline-flex items-center gap-1 rounded-md bg-subtle px-2 py-1 text-caption font-medium text-primary transition-colors hover:bg-hover focus-visible:focus-ring"
          >
            <HugeiconsIcon icon={RotateClockwiseIcon} size={12} strokeWidth={1.9} aria-hidden />
            {t('hoverPreview.retry')}
          </button>
        )}
      </MetaNotice>
    )
  }

  if (content === null) {
    return (
      <MetaNotice
        icon={File01Icon}
        title={nameOf(path)}
        description={
          size !== null
            ? `${bytes(size)} \u00b7 ${t('hoverPreview.externalFileDescription')}`
            : t('hoverPreview.externalFileDescription')
        }
      />
    )
  }

  if (content.kind === 'binary') {
    return (
      <MetaNotice
        icon={File01Icon}
        title={t('preview.binaryTitle')}
        description={t('preview.binaryDescription', { size: bytes(content.size) })}
      />
    )
  }

  if (content.kind === 'too-large') {
    return (
      <MetaNotice
        icon={File01Icon}
        title={t('preview.tooLargeTitle')}
        description={t('preview.tooLargeDescription', {
          size: bytes(content.size),
          limit: bytes(content.limit),
        })}
      />
    )
  }

  if (content.kind === 'media') {
    return <MediaPreview path={path} grant={content.grant} />
  }

  return (
    <TextCodePreview
      path={path}
      text={content.text}
      range={range}
      contentKey={contentKey}
      onOpen={onOpen}
    />
  )
}

function PreviewSkeleton() {
  return (
    <div data-preview-loading="" className="flex flex-col gap-2 p-3" aria-busy="true">
      <Skeleton className="h-3 w-3/4" />
      <Skeleton className="h-3 w-11/12" />
      <Skeleton className="h-3 w-2/3" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  )
}

/** 渲染项目内文件夹的直接子目录与子文件列表，支持点击子项快速打开或定位。 */
function FolderPreview({
  list,
  onOpen,
  onOpenEntry,
}: {
  list: FolderList
  onOpen: (() => void) | null
  onOpenEntry: ((path: string, folder: boolean) => void) | null
}) {
  const { t } = useTranslation('files')
  const externalSymlinks = list.externalSymlinks ?? []
  const totalCount = list.folders.length + list.files.length
  if (totalCount === 0 && externalSymlinks.length === 0) {
    return (
      <div data-preview-empty="" className="px-3.5 py-4 text-caption text-tertiary">
        {t('hoverPreview.folderEmpty')}
      </div>
    )
  }
  const entries = [
    ...list.folders.map((entryPath) => ({ path: entryPath, folder: true })),
    ...list.files.map((entryPath) => ({ path: entryPath, folder: false })),
  ]
  const visible = entries.slice(0, FILE_HOVER_MAX_FOLDER_ITEMS)
  const visibleExternal = externalSymlinks.slice(
    0,
    Math.max(0, FILE_HOVER_MAX_FOLDER_ITEMS - visible.length),
  )
  const shownCount = visible.length + visibleExternal.length
  const totalItems = totalCount + externalSymlinks.length
  const clipped = list.truncated || totalItems > shownCount

  return (
    <>
      <div
        data-preview-folder=""
        ref={ENTRIES_GLIDE}
        className="relative isolate [--glide-fill-bg:var(--bg-hover)] min-h-0 flex-1 overflow-auto overscroll-contain py-1.5"
      >
        {visible.map((entry) => {
          const entryName = nameOf(entry.path)
          const rowClass =
            'flex w-full items-center gap-2 px-3 py-1 text-left text-small text-primary transition-colors'
          return onOpenEntry ? (
            <button
              key={`${entry.folder ? 'd' : 'f'}:${entry.path}`}
              type="button"
              onClick={() => onOpenEntry(entry.path, entry.folder)}
              className={cn(rowClass, 'focus-visible:focus-ring')}
            >
              <FileTypeIcon path={entry.path} folder={entry.folder} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{entryName}</span>
            </button>
          ) : (
            <div key={`${entry.folder ? 'd' : 'f'}:${entry.path}`} className={rowClass}>
              <FileTypeIcon path={entry.path} folder={entry.folder} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{entryName}</span>
            </div>
          )
        })}
        {visibleExternal.map((entryPath) => (
          <div
            key={`ext:${entryPath}`}
            title={t('tree.externalSymlinkTooltip')}
            className="flex w-full items-center gap-2 px-3 py-1 text-left text-small text-tertiary"
          >
            <HugeiconsIcon
              icon={Folder01Icon}
              size={15}
              strokeWidth={1.9}
              aria-hidden
              className="shrink-0 text-disabled"
            />
            <span className="min-w-0 flex-1 truncate">{nameOf(entryPath)}</span>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-subtle px-1.5 py-0.5 text-caption text-disabled">
              <HugeiconsIcon icon={Link01Icon} size={10} strokeWidth={1.9} aria-hidden />
              <span>{t('tree.externalSymlinkBadge')}</span>
            </span>
          </div>
        ))}
      </div>

      {externalSymlinks.length > 0 && (
        <div
          data-preview-external-symlinks=""
          title={t('tree.externalSymlinkHint')}
          className="flex shrink-0 items-center gap-1.5 border-t border-subtle bg-subtle px-3 py-1.5 text-caption text-tertiary"
        >
          <HugeiconsIcon icon={Link01Icon} size={12} strokeWidth={1.9} aria-hidden />
          <span className="min-w-0 truncate">
            {t('tree.externalSymlinkCount', { count: externalSymlinks.length })}
          </span>
        </div>
      )}

      {clipped && (
        <div
          data-preview-truncated=""
          className="flex shrink-0 items-center justify-between gap-2 border-t border-subtle bg-subtle px-3 py-1.5 text-caption text-tertiary"
        >
          <span className="min-w-0 truncate tabular">
            {list.truncated
              ? t('hoverPreview.folderTruncatedMore', { shown: shownCount })
              : t('hoverPreview.folderTruncated', {
                  shown: shownCount,
                  total: totalItems,
                })}
          </span>
          {onOpen && (
            <button
              type="button"
              onClick={onOpen}
              className="shrink-0 font-medium text-secondary hover:text-primary focus-visible:focus-ring"
            >
              {t('hoverPreview.openInFiles')}
            </button>
          )}
        </div>
      )}
    </>
  )
}

function MetaNotice({
  icon,
  title,
  description,
  children,
}: {
  icon: typeof File01Icon
  title: string
  description: string
  children?: ReactNode
}) {
  return (
    <div data-preview-meta="" className="flex items-start gap-2.5 p-3.5 text-small">
      <HugeiconsIcon
        icon={icon}
        size={16}
        strokeWidth={1.9}
        aria-hidden
        className="mt-0.5 shrink-0 text-tertiary"
      />
      <div className="min-w-0 flex-1">
        <div className="font-medium break-words text-primary">{title}</div>
        <div className="mt-0.5 text-caption break-words text-secondary">{description}</div>
        {children}
      </div>
    </div>
  )
}

function MediaPreview({ path, grant }: { path: string; grant: MediaGrant }) {
  const { t } = useTranslation('files')
  const [broken, setBroken] = useState(false)

  if (grant.kind === 'image' && !grant.tooLarge && !broken) {
    return (
      <ImagePreview
        src={grant.url}
        alt={nameOf(path)}
        width={grant.width}
        height={grant.height}
        size={grant.size}
        onError={() => setBroken(true)}
      />
    )
  }

  if (grant.tooLarge) {
    return (
      <MetaNotice
        icon={Image01Icon}
        title={t('preview.mediaTooLargeTitle')}
        description={bytes(grant.size)}
      />
    )
  }

  const title =
    grant.kind === 'audio'
      ? t('hoverPreview.mediaAudioTitle')
      : grant.kind === 'video'
        ? t('hoverPreview.mediaVideoTitle')
        : grant.kind === 'document'
          ? t('hoverPreview.mediaDocumentTitle')
          : t('preview.binaryTitle')

  return (
    <MetaNotice
      icon={File01Icon}
      title={title}
      description={t('hoverPreview.mediaDescription', { size: bytes(grant.size) })}
    />
  )
}

function ImagePreview({
  src,
  alt,
  width,
  height,
  size,
  onError,
}: {
  src: string
  alt: string
  width?: number
  height?: number
  size?: number | null
  onError?: () => void
}) {
  const { t } = useTranslation('files')
  const details = [
    width && height ? t('hoverPreview.imageDimensions', { width, height }) : null,
    size != null ? bytes(size) : null,
  ]
    .filter(Boolean)
    .join(' \u00b7 ')

  return (
    <div data-preview-image="" className="flex flex-col gap-2 p-2.5">
      <div className="checkerboard flex max-h-64 items-center justify-center overflow-hidden rounded-lg p-2 shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]">
        <img
          src={src}
          alt={alt}
          decoding="async"
          draggable={false}
          onError={onError}
          className="max-h-60 max-w-full rounded-sm object-contain"
        />
      </div>
      {details && <div className="px-0.5 text-caption text-tertiary tabular">{details}</div>}
    </div>
  )
}

function TextCodePreview({
  path,
  text,
  range,
  contentKey,
  onOpen,
}: {
  path: string
  text: string
  range: LineRange | null
  contentKey: string
  onOpen: (() => void) | null
}) {
  const { t } = useTranslation('files')
  const dark = useDark()
  const shownTheme = useThemesStore((s) => s.shown)
  const slice = useMemo<PreviewTextSlice>(() => slicePreviewText(text, range), [text, range])
  const codeText = useMemo(() => slice.lines.map((line) => line.text).join('\n'), [slice.lines])
  const highlightKey = `${path}\0${shownTheme?.name ?? ''}\0${codeText}`
  const [highlighted, setHighlighted] = useState<{
    key: string
    tokens: PreviewToken[][]
  } | null>(null)

  useEffect(() => {
    if (slice.empty) return
    const { sync, cancel } = highlightPreviewLines({
      code: codeText,
      path,
      theme: shownTheme,
      onTokens: (tokens) => setHighlighted({ key: highlightKey, tokens }),
    })
    if (sync) {
      // Defer state update to a microtask so the effect never calls setState synchronously.
      let active = true
      queueMicrotask(() => {
        if (active) setHighlighted({ key: highlightKey, tokens: sync })
      })
      return () => {
        active = false
        cancel()
      }
    }
    return cancel
  }, [slice.empty, codeText, path, shownTheme, highlightKey])

  const scrollRef = useRef<HTMLDivElement>(null)
  const scrolledRef = useRef<string | null>(null)
  const scrollTargetKey = slice.highlight
    ? `${contentKey}:${slice.startLine}-${slice.endLine}:${slice.highlight.start}-${slice.highlight.end}`
    : null

  useLayoutEffect(() => {
    if (!scrollTargetKey || !slice.highlight) return
    if (scrolledRef.current === scrollTargetKey) return
    const scroller = scrollRef.current
    if (!scroller) return
    const align = () => {
      const startRow = scroller.querySelector<HTMLElement>(
        `[data-preview-line="${slice.highlight!.start}"]`,
      )
      if (!startRow) return
      const endRow =
        slice.highlight!.end > slice.highlight!.start
          ? scroller.querySelector<HTMLElement>(`[data-preview-line="${slice.highlight!.end}"]`)
          : null
      const highlightHeight = endRow
        ? endRow.offsetTop + endRow.offsetHeight - startRow.offsetTop
        : startRow.offsetHeight
      scroller.scrollTop = computePreviewScrollTop({
        rowOffsetTop: startRow.offsetTop,
        rowHeight: startRow.offsetHeight || 19,
        highlightHeight,
        containerHeight: scroller.clientHeight,
        scrollHeight: scroller.scrollHeight,
      })
      scrolledRef.current = scrollTargetKey
    }
    align()
    const frame = requestAnimationFrame(align)
    return () => cancelAnimationFrame(frame)
  }, [scrollTargetKey, slice.highlight])

  if (slice.empty) {
    return (
      <div data-preview-empty="" className="px-3.5 py-4 text-caption text-tertiary">
        {t('hoverPreview.empty')}
      </div>
    )
  }

  const tokenLines = highlighted?.key === highlightKey ? highlighted.tokens : null
  const gutterChars = Math.max(2, String(slice.endLine).length)
  const isRangeTruncated = slice.truncatedBefore || slice.truncatedAfter

  return (
    <>
      <div
        ref={scrollRef}
        data-preview-code=""
        data-selectable=""
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-code-block py-2 font-mono text-[calc(var(--text-code-sm)+var(--code-size-offset))] leading-[1.65]"
      >
        <div className="min-w-max">
          {slice.lines.map((line, index) => {
            const marked =
              slice.highlight !== null &&
              line.number >= slice.highlight.start &&
              line.number <= slice.highlight.end
            const tokens = tokenLines?.[index]
            return (
              <div
                key={line.number}
                data-preview-line={line.number}
                data-highlighted={marked ? '' : undefined}
                className={cn(
                  'flex items-baseline pr-3',
                  marked && 'bg-control-on-tint shadow-[inset_2px_0_0_var(--control-on)]',
                )}
              >
                <span
                  aria-hidden
                  style={{ minWidth: `${gutterChars + 2}ch` }}
                  className={cn(
                    'sticky left-0 z-1 shrink-0 pr-3 pl-2.5 text-right select-none tabular',
                    marked
                      ? 'bg-[color-mix(in_srgb,var(--control-on)_10%,var(--bg-code-block))] font-medium text-control-on shadow-[inset_2px_0_0_var(--control-on)]'
                      : 'bg-code-block text-tertiary',
                  )}
                >
                  {line.number}
                </span>
                <span className="whitespace-pre text-primary">
                  {tokens && tokens.length > 0
                    ? tokens.map((token, tokenIndex) => (
                        <span key={tokenIndex} style={previewTokenStyle(token, dark)}>
                          {token.content}
                        </span>
                      ))
                    : line.text || ' '}
                </span>
              </div>
            )
          })}
        </div>
      </div>

      {slice.truncated && (
        <div
          data-preview-truncated=""
          className="flex shrink-0 items-center justify-between gap-2 border-t border-subtle bg-subtle px-3 py-1.5 text-caption text-tertiary"
        >
          <span className="min-w-0 truncate tabular">
            {isRangeTruncated
              ? t('hoverPreview.truncatedRange', {
                  start: slice.startLine,
                  end: slice.endLine,
                  total: slice.totalLines,
                })
              : t('hoverPreview.truncatedClipped')}
          </span>
          {onOpen && (
            <button
              type="button"
              onClick={onOpen}
              className="shrink-0 font-medium text-secondary hover:text-primary focus-visible:focus-ring"
            >
              {t('hoverPreview.openFullFile')}
            </button>
          )}
        </div>
      )}
    </>
  )
}
