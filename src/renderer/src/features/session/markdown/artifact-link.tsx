import { useContext, useEffect, useState, type ReactNode } from 'react'
import { FolderOpenIcon, Link01Icon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { resolvePlace, type ArtifactLocation } from '@shared/artifact-links'
import type { ThumbnailPart } from '@shared/artifacts'
import type { IconGapProps } from '@shared/markdown-icon-link-gap'
import { useDark } from '@renderer/hooks/use-dark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { usePartThumbnails } from '@renderer/features/artifacts/artifact-host'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind, type ArtifactKind } from '@renderer/features/artifacts/model'
import { landingPlace } from '@renderer/features/artifacts/change-walk'
import { readPlaceOutline, usePlaceOutline } from '@renderer/features/artifacts/place-outline'
import { usePartThumbnail, useThumbnail } from '@renderer/features/artifacts/thumbnails'
import { fileLinkActions } from '@renderer/features/files/file-link-actions'
import {
  copyFilePathText,
  hostFilePath,
  openFileInDefaultApp,
  showFileInManager,
} from '@renderer/features/files/operations'
import { useLocalWslDistroForPath } from '@renderer/features/files/wsl-local'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { resolveSessionSidePanel } from '@renderer/features/shell/session-side-panel'
import { hintArtifactHost, sessionHost } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { landArtifact } from '@renderer/stores/artifact-walk'
import { artifactListShown, artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { MAIN_ARTIFACT_PANEL, openArtifact, openArtifactTab } from '@renderer/stores/view'
import { InsideLink } from './live'

/** The kind a place belongs to, for a link whose artifact is not listed. */
const PLACE_KIND = {
  page: 'canvas',
  frame: 'canvas',
  section: 'document',
  slide: 'slides',
  file: 'web',
  range: 'sheet',
  node: 'diagram',
} as const

/**
 * A link in a reply to an artifact or a place in it, drawn like a file reference: the kind's icon
 * and the name over the link's line, with a card of the place on hover. A click opens it beside the
 * thread, lands on the place and flashes it. A link to an artifact or a place that is gone still
 * reads, and says so.
 */
export function ArtifactLink({
  location,
  children,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: {
  location: ArtifactLocation
  children: ReactNode
} & IconGapProps) {
  const { t } = useTranslation(['artifacts', 'files'])
  const sessionId = useContext(SessionIdContext)
  const { artifactId, place } = location
  const sessionSummaryHost = useSessionsStore((s) => {
    const session = sessionId ? s.byId[sessionId] : undefined
    return session ? hostOfSession(session) : null
  })
  if (sessionId) hintArtifactHost(artifactId, sessionHost(sessionId) ?? sessionSummaryHost)
  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])
  const summary = useArtifactsStore(
    (s) =>
      s.list?.find((a) => a.id === artifactId) ??
      s.deleted?.find((a) => a.id === artifactId) ??
      null,
  )
  const standing = useArtifactsStore((s) => artifactStanding(s, artifactId))
  const hidden = standing === 'hidden'
  const erased = standing === 'erased'
  const kind: ArtifactKind | null = summary
    ? artifactKind(summary)
    : place
      ? PLACE_KIND[place.kind]
      : null
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const outlineKind = kind === 'web' || kind === 'sheet' ? null : kind
  const outline = usePlaceOutline(
    artifactId,
    summary?.version ?? null,
    place ? outlineKind : null,
    hovered && !hidden && !!summary && !!place,
  )
  const projectWslDistro = useLocalWslDistroForPath(summary?.project ?? null)
  const resolved = place && outline ? resolvePlace(place, outline) : null
  const placeGone = !!place && outline !== undefined && outline !== null && resolved === null

  if (hidden) {
    return (
      <span>
        <InsideLink value>{children}</InsideLink>
      </span>
    )
  }

  const open = (): void => {
    if (erased) return
    const sidePanel = resolveSessionSidePanel(sessionId)
    const panel = sidePanel ?? MAIN_ARTIFACT_PANEL
    if (sidePanel) openArtifactTab(sidePanel, artifactId, { preview: true })
    else openArtifact(artifactId)
    if (place?.kind !== 'slide' || place.slug === null || !summary) {
      landArtifact(panel, artifactId, 'link', { place })
      return
    }
    // A slide is found by its title in the version shown, as the hover card names it.
    void readPlaceOutline(artifactId, summary.version, 'slides').then((read) =>
      landArtifact(panel, artifactId, 'link', { place: landingPlace(place, read) }),
    )
  }

  const name =
    resolved?.kind === 'frame' || resolved?.kind === 'page' || resolved?.kind === 'node'
      ? resolved.name
      : resolved?.kind === 'section'
        ? resolved.heading
        : resolved?.kind === 'slide'
          ? (resolved.title ?? t('link.slide', { number: resolved.number }))
          : place?.kind === 'file'
            ? place.path
            : null
  const state = erased
    ? t('link.erased')
    : summary?.deletedAt != null
      ? t('link.deleted')
      : placeGone
        ? t('link.placeGone')
        : null

  const icon = kind ? KIND_ICON[kind] : KIND_ICON.web
  const linkedRelativePath =
    !erased && summary?.deletedAt == null
      ? (summary?.officeFile?.path ?? summary?.projectFile ?? null)
      : null
  const linkedHostFile =
    summary?.project && linkedRelativePath
      ? hostFilePath(summary.project, linkedRelativePath)
      : null
  const localLinkedFile =
    summary?.project && linkedHostFile
      ? fileLinkActions({
          projectPath: summary.project,
          hostFile: linkedHostFile,
          web: isWeb,
          wslDistro: projectWslDistro,
        }).localFile
      : null
  const button = (
    <button
      type="button"
      data-artifact-ref=""
      data-gone={erased || summary?.deletedAt != null || placeGone || undefined}
      data-icon-gap-start={iconGapStart}
      data-icon-gap-end={iconGapEnd}
      aria-disabled={erased || undefined}
      data-opens="pane:artifact"
      onClick={open}
      className="select-auto text-left data-[gone]:opacity-70 aria-disabled:cursor-default"
    />
  )
  const trigger = localLinkedFile ? (
    <ContextMenuTrigger className="select-auto" render={button} />
  ) : (
    button
  )
  const card = (
    <HoverCard open={hovered && !menuOpen} onOpenChange={(next) => setHovered(next && !menuOpen)}>
      <HoverCardTrigger delay={400} render={trigger}>
        <span className="thread-link">
          <HugeiconsIcon
            icon={icon}
            strokeWidth={1.9}
            aria-hidden
            className="relative -top-[1.5px] mr-1 inline-block size-[15px] align-middle text-secondary"
          />
          <InsideLink value>{children}</InsideLink>
        </span>
      </HoverCardTrigger>
      <HoverCardContent side="top" align="start" className="grid w-64 gap-1 p-3">
        <PlacePreview
          id={artifactId}
          version={summary?.version ?? null}
          place={resolved}
          kind={kind}
          shown={hovered && !menuOpen && !erased}
        />
        <b className="truncate text-sm font-medium text-foreground">
          {name ?? summary?.title ?? <InsideLink value>{children}</InsideLink>}
        </b>
        <span className="flex min-w-0 gap-1.5 text-xs text-muted-foreground">
          <span className="truncate">{summary?.title ?? t('link.unknown')}</span>
          {summary && (
            <span className="flex-none">{t('pages.version', { version: summary.version })}</span>
          )}
        </span>
        {state && <span className="text-xs text-muted-foreground">{state}</span>}
      </HoverCardContent>
    </HoverCard>
  )
  if (!localLinkedFile || !linkedHostFile) return card
  return (
    <ContextMenu
      open={menuOpen}
      onOpenChange={(next) => {
        setMenuOpen(next)
        if (next) setHovered(false)
      }}
    >
      {card}
      <ContextMenuContent className="min-w-56">
        <ContextMenuItem onClick={() => openFileInDefaultApp(localLinkedFile)}>
          <HugeiconsIcon icon={LinkSquare02Icon} strokeWidth={1.9} aria-hidden />
          {t('files:preview.openWithDefault')}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => showFileInManager(localLinkedFile)}>
          <HugeiconsIcon icon={FolderOpenIcon} strokeWidth={1.9} aria-hidden />
          {t('files:preview.showIn', { name: fileManagerName() })}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => copyFilePathText(linkedHostFile)}>
          <HugeiconsIcon icon={Link01Icon} strokeWidth={1.9} aria-hidden />
          {t('files:tree.copyPath')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** The place's own picture where the host draws one, else the artifact's. */
function PlacePreview({
  id,
  version,
  place,
  kind,
  shown,
}: {
  id: string
  version: number | null
  place: ReturnType<typeof resolvePlace>
  kind: ArtifactKind | null
  shown: boolean
}) {
  const parts = usePartThumbnails(id)
  const dark = useDark()
  const part: ThumbnailPart | null =
    place?.kind === 'frame'
      ? { frame: place.id }
      : place?.kind === 'slide'
        ? { slide: place.number }
        : place?.kind === 'section'
          ? { section: place.slug, theme: dark ? 'dark' : 'light' }
          : place?.kind === 'node'
            ? { page: place.page }
            : place?.kind === 'page' && kind === 'diagram'
              ? { page: place.id }
              : null
  const own = usePartThumbnail(
    id,
    version ?? 0,
    part ?? { slide: 1 },
    shown && parts && part !== null && version !== null,
  )
  const whole = useThumbnail(
    { id, version: version ?? 0, pages: 0, canvas: kind === 'canvas' },
    shown && version !== null && !(parts && part),
  )
  const picture = parts && part ? own : whole
  if (version === null || picture.state === 'failed') return null
  return (
    <span className="mb-1 block aspect-[16/10] overflow-hidden rounded-md bg-muted ring-1 ring-border">
      {picture.state === 'ready' && (
        <img
          src={picture.src}
          alt=""
          draggable={false}
          className="size-full object-cover object-top"
        />
      )}
    </span>
  )
}
