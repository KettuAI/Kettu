import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { parseServed } from '@shared/artifact-page'
import { RUNTIME_VERSION, type DriveMessage } from '@shared/artifact-runtime/page-messages'
import {
  normalizeArtifactScrollPage,
  shouldRestoreArtifactScroll,
  type ArtifactScrollTarget,
} from '@shared/artifact-scroll'
import { Icon } from '@renderer/components/affect/app-shell'
import { cn } from '@renderer/lib/utils'
import { saveArtifactScroll, savedArtifactScroll } from '@renderer/stores/artifact-viewer'
import { ArtifactIframe } from './artifact-iframe'
import { useFollowControl, useFrameFollowStop } from './agent-follow-model'
import { PickLayer } from './canvas-view'
import { useCommentSurface } from './comment-surface-context'
import { useEditorFrame, useEditorState, type ArtifactEditor } from './editor'
import { FrameLink } from './frame-link'
import { OpeningCover } from './viewer-states'

/** The page shows once it has loaded, or after this long when a CDN never answers. */
const SHOW_BY_MS = 3_000

/**
 * A single page's frame, filling its area, with the bar for a navigation main blocked. One frame
 * per origin: main cancels a frame's navigation from one artifact's origin to another's, so a new
 * artifact always gets a new frame.
 */
export function PageFrame({
  url,
  src,
  title,
  reloads,
  since,
  className,
  editor,
  scale = 1,
  cover,
  onReady,
  onNavigated,
  scrollTarget = null,
  skipInitialRestore = false,
}: {
  /** The artifact's origin, as `artifact:open` gave it. */
  url: string
  src: string
  title: string
  /** Counts Reload presses after the frame appeared. */
  reloads: number
  since: number
  className?: string
  /** Select and comment mode, where the viewer or the pane shows them. */
  editor?: ArtifactEditor
  /** How much a transform above the frame scales it, so a pick lands where the pointer is. */
  scale?: number
  /** The artifact whose picture covers the wait; false where the one holding the frame shows it. */
  cover?: string | false
  /** Whether the page shows yet, for a cover drawn outside the frame. */
  onReady?: (ready: boolean) => void
  /** The file of its version the frame loaded, as a link in the page led too. */
  onNavigated?: (path: string) => void
  /** Key used to preserve and restore the page's document scroll across session switches. */
  scrollTarget?: ArtifactScrollTarget | null
  /** True when an explicit open/anchor jump takes precedence over saved scroll restoration. */
  skipInitialRestore?: boolean
}) {
  const { t } = useTranslation('artifacts')
  const surface = useCommentSurface()
  const followControl = useFollowControl()
  const frame = useRef<HTMLIFrameElement>(null)
  const driven = useEditorFrame(editor, null)
  const mode = useEditorState(editor).mode
  const [loaded, setLoaded] = useState(false)
  const [blocked, setBlocked] = useState<string | null>(null)
  const [forcedReload, setForcedReload] = useState(0)
  const shownSrc = useRef(src)
  const origin = url.slice(0, -1)
  const trackScroll = scrollTarget !== null
  // Earlier versions render without an ArtifactEditor; keep a lightweight FrameLink so scroll
  // tracking, follow wheel/drag stop, and port transport still work there too.
  const needStandalone = (trackScroll || followControl.following) && !editor
  const standaloneLink = useMemo(
    () => (needStandalone ? new FrameLink(origin, () => {}) : null),
    [needStandalone, origin],
  )
  const activeLink = driven.frame?.link ?? standaloneLink
  useFrameFollowStop(activeLink)
  const portReadyRef = useRef(false)
  const scrollTargetRef = useRef<ArtifactScrollTarget | null>(scrollTarget)
  const skipInitialRestoreRef = useRef(skipInitialRestore)
  const initializedPanelRef = useRef<string | null>(null)
  const initialReloadsRef = useRef(reloads)
  const restoreSeqRef = useRef(0)
  const pendingRestoreRef = useRef<{ path: string; x: number; y: number; seq: number } | null>(null)

  useLayoutEffect(() => {
    scrollTargetRef.current = scrollTarget
    skipInitialRestoreRef.current = skipInitialRestore
  })

  useEffect(() => {
    if (!standaloneLink) return
    standaloneLink.attach(frame.current)
    standaloneLink.open()
    if (portReadyRef.current) standaloneLink.loaded()
    return () => standaloneLink.dispose()
  }, [standaloneLink])

  const flushPendingRestore = useCallback(() => {
    const pending = pendingRestoreRef.current
    const targetWindow = frame.current?.contentWindow
    if (!pending || !portReadyRef.current || !targetWindow) return
    pendingRestoreRef.current = null
    const message: DriveMessage = {
      v: RUNTIME_VERSION,
      kind: 'select-scroll-restore',
      path: pending.path,
      x: pending.x,
      y: pending.y,
      seq: pending.seq,
    }
    targetWindow.postMessage(message, '*')
  }, [])

  useEffect(() => {
    if (!activeLink || !trackScroll) return
    activeLink.scrolls((report) => {
      const target = scrollTargetRef.current
      if (!target || report.path !== normalizeArtifactScrollPage(target.page)) return
      saveArtifactScroll(target, { x: report.x, y: report.y })
    })
    return () => activeLink.scrolls(null)
  }, [activeLink, trackScroll])

  // Queue scroll restoration on initial mount and on panel switches while mounted; in-place
  // version or page changes keep their existing navigation and `keep-scroll` behavior.
  const scrollPanel = scrollTarget?.panel ?? null
  const scrollArtifactId = scrollTarget?.artifactId ?? null
  const scrollVersion = scrollTarget?.version ?? null
  const scrollPage = scrollTarget ? normalizeArtifactScrollPage(scrollTarget.page) : ''
  useLayoutEffect(() => {
    if (!scrollPanel || !scrollArtifactId || scrollVersion === null) return
    const target: ArtifactScrollTarget = {
      panel: scrollPanel,
      artifactId: scrollArtifactId,
      version: scrollVersion,
      page: scrollPage,
    }
    if (initializedPanelRef.current === null) {
      initializedPanelRef.current = scrollPanel
      const saved = savedArtifactScroll(target)
      if (
        shouldRestoreArtifactScroll({
          saved,
          hasExplicitNavigation: skipInitialRestoreRef.current,
        }) &&
        saved
      ) {
        pendingRestoreRef.current = {
          path: scrollPage,
          x: saved.x,
          y: saved.y,
          seq: ++restoreSeqRef.current,
        }
        flushPendingRestore()
      }
      return
    }
    if (initializedPanelRef.current !== scrollPanel) {
      initializedPanelRef.current = scrollPanel
      if (skipInitialRestoreRef.current) {
        pendingRestoreRef.current = null
        return
      }
      const saved = savedArtifactScroll(target)
      pendingRestoreRef.current = {
        path: scrollPage,
        x: saved?.x ?? 0,
        y: saved?.y ?? 0,
        seq: ++restoreSeqRef.current,
      }
      flushPendingRestore()
    }
  }, [scrollPanel, scrollArtifactId, scrollVersion, scrollPage, flushPendingRestore])

  // A manual reload or file reload starts a fresh navigation; do not replay an old initial restore.
  useEffect(() => {
    if (reloads === initialReloadsRef.current) return
    initialReloadsRef.current = reloads
    portReadyRef.current = false
    pendingRestoreRef.current = null
  }, [reloads])

  // A new version loads in the same frame, the page told first so it keeps its scroll.
  useEffect(() => {
    const element = frame.current
    if (src === shownSrc.current || !element) return
    shownSrc.current = src
    portReadyRef.current = false
    pendingRestoreRef.current = null
    const keep: DriveMessage = { v: RUNTIME_VERSION, kind: 'keep-scroll' }
    element.contentWindow?.postMessage(keep, '*')
  }, [src])

  useEffect(() => {
    const show = setTimeout(() => setLoaded(true), SHOW_BY_MS)
    return () => clearTimeout(show)
  }, [])
  useEffect(() => onReady?.(loaded), [loaded, onReady])

  useEffect(
    () =>
      window.kettu.artifacts.onBlocked((event) => {
        if (event.origin !== origin) return
        setBlocked(event.url)
        // The page's own frame left for an error page; it comes back, though its state is gone.
        if (event.reload) setForcedReload((n) => n + 1)
      }),
    [origin],
  )

  const navigatedNow = useRef(onNavigated)
  useEffect(() => {
    navigatedNow.current = onNavigated
  })
  const follows = !!onNavigated
  useEffect(() => {
    if (!follows) return
    return window.kettu.artifacts.onNavigated((event) => {
      if (event.origin !== origin) return
      const at = URL.parse(event.url)
      const path = at ? parseServed(at.pathname, at.searchParams)?.path : null
      if (path) navigatedNow.current?.(path)
    })
  }, [origin, follows])

  const blockedHost = blocked ? URL.parse(blocked)?.host : null

  return (
    <div className={cn('absolute inset-0', className)}>
      <ArtifactIframe
        iframeRef={(el) => {
          frame.current = el
          driven.ref(el)
          standaloneLink?.attach(el)
        }}
        src={src}
        reloadSeq={reloads + forcedReload}
        title={title}
        onPortReady={() => {
          portReadyRef.current = true
          driven.onLoad()
          standaloneLink?.loaded()
          flushPendingRestore()
        }}
        onLoad={() => setLoaded(true)}
        onNavigate={onNavigated}
        className={cn(
          'absolute inset-0 size-full border-0 opacity-0 transition-opacity duration-(--duration-fast)',
          loaded && 'opacity-100',
        )}
      />
      {(() => {
        const pagePath = scrollTarget?.page
          ? normalizeArtifactScrollPage(scrollTarget.page)
          : ARTIFACT_ENTRY
        const agentAreas = (surface.threads ?? []).filter(
          (th) =>
            surface.activeThreadIds.has(th.id) && th.anchor.path === pagePath && th.anchor.area,
        )
        const draftArea =
          surface.draftAnchor?.area && surface.draftAnchor.path === pagePath
            ? surface.draftAnchor.area
            : null
        const focusId = surface.activeThreadId ?? surface.hoveredThreadId
        const focusThread =
          focusId && !surface.activeThreadIds.has(focusId)
            ? (surface.threads ?? []).find(
                (th) => th.id === focusId && th.anchor.path === pagePath && th.anchor.area,
              )
            : null
        const area = draftArea ?? focusThread?.anchor.area ?? null
        if (!area && agentAreas.length === 0) return null
        return (
          <>
            {agentAreas.map((th) => {
              const a = th.anchor.area!
              return (
                <div
                  key={`ag-${th.id}`}
                  aria-hidden
                  className="k-carea k-carea--agent"
                  style={{
                    left: `${a.x * 100}%`,
                    top: `${a.y * 100}%`,
                    width: `${a.w * 100}%`,
                    height: `${a.h * 100}%`,
                  }}
                />
              )
            })}
            {area && (
              <div
                aria-hidden
                className={draftArea ? 'k-carea k-carea--live' : 'k-carea'}
                style={{
                  left: `${area.x * 100}%`,
                  top: `${area.y * 100}%`,
                  width: `${area.w * 100}%`,
                  height: `${area.h * 100}%`,
                }}
              />
            )}
            {draftArea && (
              <span
                aria-hidden
                className="k-cpin"
                data-active=""
                style={{
                  left: `calc(${(draftArea.x + draftArea.w) * 100}% - 3px)`,
                  top: `calc(${draftArea.y * 100}% - 20px)`,
                }}
              >
                {(surface.threads?.length ?? 0) + 1}
              </span>
            )}
          </>
        )
      })()}
      {mode && driven.frame && (
        <PickLayer
          frame={driven.frame}
          scale={scale}
          mode={mode}
          editor={editor}
          onCommentArea={(area, box) =>
            surface.openDraft(
              {
                version: scrollTarget?.version ?? 1,
                path: scrollTarget?.page
                  ? normalizeArtifactScrollPage(scrollTarget.page)
                  : ARTIFACT_ENTRY,
                page: null,
                offset: null,
                tag: null,
                text: '',
                missing: false,
                area,
              },
              box,
            )
          }
        />
      )}
      {!loaded && cover !== false && <Waiting since={since} id={cover ?? null} />}
      {blocked && blockedHost && (
        <div role="status" className="k-av-blocked">
          <span className="k-av-blocked__text">
            <Trans
              t={t}
              i18nKey="viewer.blocked"
              values={{ host: blockedHost }}
              components={{ host: <HostName title={blockedHost} /> }}
            />
          </span>
          <a
            href={blocked}
            target="_blank"
            rel="noreferrer"
            onClick={() => setBlocked(null)}
            className="ui-as-tool ui-as-tool--label"
          >
            {t('viewer.openInBrowser')}
          </a>
          <button
            type="button"
            aria-label={t('viewer.dismiss')}
            title={t('viewer.dismiss')}
            onClick={() => setBlocked(null)}
            className="ui-as-icon-btn k-av-btn"
          >
            <Icon icon={Cancel01Icon} size={15} />
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * The content's wait, from `since`, so opening and loading show one wait: the artifact's picture,
 * soft, with a band of light crossing it, once the wait passes 0.2 s.
 */
export function Waiting({
  since,
  id = null,
  look = 'sheet',
}: {
  since: number
  id?: string | null
  look?: 'sheet' | 'card'
}) {
  return <OpeningCover id={id} since={since} look={look} />
}

/** A host cut from its start when it does not fit, since its end names the site. */
function HostName({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <span dir="rtl" title={title} className="k-av-blocked__host">
      <bdi dir="ltr">{children}</bdi>
    </span>
  )
}
