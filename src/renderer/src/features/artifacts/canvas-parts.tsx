// Supporting parts of the canvas editor: legacy read-only note rendering, opened frame reading
// surface, scrollbar position indicator, and imperative snap guide rendering.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { PageKey } from '@shared/artifact-runtime/page-messages'
import { clampArtifactScrollPosition, type ArtifactScrollTarget } from '@shared/artifact-scroll'
import {
  joinedEnds,
  noteBox,
  type CanvasNote,
  type CanvasPage,
  type ShapeNote,
} from '@shared/canvas-doc'
import { strokePath } from '@shared/canvas-stroke'
import type { SnapGuide } from '@shared/space-geometry'
import { saveArtifactScroll, savedArtifactScroll } from '@renderer/stores/artifact-viewer'
import { ArtifactIframe } from './artifact-iframe'
import type { Camera } from './camera'
import { NOTE_COLOR_VAR } from './canvas-tools'
import { PickLayer } from './canvas-view'
import type { ArtifactEditor } from './editor'
import { useKeyedFrame } from './live-frame'
import { PositionBar } from './position-bar'
import type { Reading } from './reading'

/** An opened frame at reading size: where it lies on screen and the camera that puts it there. */
export interface Opened extends Reading {
  id: string
  camera: Camera
  /** The room below the frame that the dock keeps, which a long frame scrolls clear of. */
  bottom: number
  viewHeight: number
}

/** Imperatively updates snap-guide lines so dragging never triggers React re-renders. */
export function renderGuides(host: HTMLElement | null, guides: readonly SnapGuide[]): void {
  if (!host) return
  while (host.children.length > guides.length) host.lastElementChild?.remove()
  for (let i = 0; i < guides.length; i++) {
    const g = guides[i]!
    let el = host.children[i] as HTMLElement | undefined
    if (!el) {
      el = document.createElement('div')
      el.className = 'k-ce-guide'
      host.appendChild(el)
    }
    el.dataset.axis = g.axis
    if (g.axis === 'x') {
      el.style.left = `${g.at}px`
      el.style.top = `${g.from}px`
      el.style.height = `${Math.max(0, g.to - g.from)}px`
      el.style.width = ''
    } else {
      el.style.top = `${g.at}px`
      el.style.left = `${g.from}px`
      el.style.width = `${Math.max(0, g.to - g.from)}px`
      el.style.height = ''
    }
  }
}

/** One legacy note, drawn read-only on the canvas at its own place. */
export function NoteView({
  note,
  pages,
  doneBy,
}: {
  note: CanvasNote
  pages: readonly CanvasPage[]
  doneBy: string | null
}) {
  const color = NOTE_COLOR_VAR[note.color]
  switch (note.kind) {
    case 'text':
      return (
        <div
          className="k-ce-text"
          style={{ left: note.x, top: note.y, fontSize: note.size, color }}
        >
          {note.text}
        </div>
      )
    case 'sticky':
      return (
        <div
          className="k-ce-sticky"
          data-done={note.done ? '' : undefined}
          style={{ left: note.x, top: note.y, width: note.width, minHeight: noteBox(note).height }}
        >
          {note.text}
          {doneBy && <div className="k-ce-sticky__by">{doneBy}</div>}
          {note.done && (
            <span className="k-ce-sticky__done">
              <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.2} />
            </span>
          )}
        </div>
      )
    case 'pen':
      return (
        <svg className="k-ce-note" style={{ left: 0, top: 0 }} width={1} height={1} aria-hidden>
          <path
            d={strokePath(note.points, note.width, note.marker)}
            fill={color}
            opacity={note.marker ? 0.35 : 1}
          />
        </svg>
      )
    default: {
      const shape = note as ShapeNote
      const ends = joinedEnds(shape, pages)
      const w = shape.width
      const head = `head-${note.id}`
      return (
        <svg className="k-ce-note" style={{ left: 0, top: 0 }} width={1} height={1} aria-hidden>
          {shape.kind === 'arrow' && (
            <defs>
              <marker
                id={head}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="4"
                markerHeight="4"
                orient="auto-start-reverse"
              >
                <path d="M0 0L10 5 0 10z" fill={color} />
              </marker>
            </defs>
          )}
          {shape.kind === 'rect' && (
            <rect
              x={Math.min(ends.x1, ends.x2)}
              y={Math.min(ends.y1, ends.y2)}
              width={Math.abs(ends.x2 - ends.x1)}
              height={Math.abs(ends.y2 - ends.y1)}
              rx={6}
              fill="none"
              stroke={color}
              strokeWidth={w}
            />
          )}
          {shape.kind === 'ellipse' && (
            <ellipse
              cx={(ends.x1 + ends.x2) / 2}
              cy={(ends.y1 + ends.y2) / 2}
              rx={Math.abs(ends.x2 - ends.x1) / 2}
              ry={Math.abs(ends.y2 - ends.y1) / 2}
              fill="none"
              stroke={color}
              strokeWidth={w}
            />
          )}
          {(shape.kind === 'line' || shape.kind === 'arrow') && (
            <line
              x1={ends.x1}
              y1={ends.y1}
              x2={ends.x2}
              y2={ends.y2}
              stroke={color}
              strokeWidth={w}
              strokeLinecap="round"
              markerEnd={shape.kind === 'arrow' ? `url(#${head})` : undefined}
            />
          )}
        </svg>
      )
    }
  }
}

/**
 * An opened frame, live, at reading size over its picture on the canvas: a long one scrolls in
 * place, which moves the camera with it, so the page around stays where the frame is.
 */
export function OpenedFrame({
  page,
  opened,
  src,
  origin,
  editor,
  index,
  mode,
  reloads,
  scroller,
  scrollTarget,
  shouldRestore,
  onRestored,
  onScroll,
  onKey,
  onPicked,
  before,
}: {
  page: CanvasPage
  opened: Opened
  src: string
  origin: string
  editor: ArtifactEditor | undefined
  index: number
  mode: 'select' | 'comment' | null
  reloads: number
  scroller: React.RefObject<HTMLDivElement | null>
  scrollTarget: ArtifactScrollTarget
  shouldRestore: () => boolean
  onRestored: () => void
  onScroll: (scrolled: number) => void
  onKey: (key: PageKey) => void
  onPicked: () => void
  /** The version before, shown over the frame instead of it. */
  before: { version: number; src: string } | null
}) {
  const { t } = useTranslation('artifacts')
  const { frame, ref: frameRef, onLoad } = useKeyedFrame(editor, index, origin, onKey)
  const [loaded, setLoaded] = useState(false)
  const width = page.width * opened.z
  const height = page.height * opened.z
  const scrollTargetRef = useRef(scrollTarget)
  const onScrollRef = useRef(onScroll)
  const shouldRestoreRef = useRef(shouldRestore)
  const onRestoredRef = useRef(onRestored)
  const initializedPanelRef = useRef<string | null>(null)
  const prevVersionRef = useRef(scrollTarget.version)
  useLayoutEffect(() => {
    scrollTargetRef.current = scrollTarget
    onScrollRef.current = onScroll
    shouldRestoreRef.current = shouldRestore
    onRestoredRef.current = onRestored
  })
  const maxScroll = Math.max(0, opened.y + height + opened.bottom - opened.viewHeight)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const target: ArtifactScrollTarget = {
      panel: scrollTarget.panel,
      artifactId: scrollTarget.artifactId,
      version: scrollTarget.version,
      page: scrollTarget.page,
    }
    if (initializedPanelRef.current === null) {
      initializedPanelRef.current = target.panel
      prevVersionRef.current = target.version
      if (!shouldRestoreRef.current()) return
      const saved = savedArtifactScroll(target)
      onRestoredRef.current()
      if (!saved) return
      const clamped = clampArtifactScrollPosition(saved, { maxX: 0, maxY: maxScroll })
      el.scrollTo({ top: clamped.y, behavior: 'instant' })
      onScrollRef.current(el.scrollTop)
      return
    }
    if (initializedPanelRef.current !== target.panel) {
      saveArtifactScroll(
        {
          panel: initializedPanelRef.current,
          artifactId: target.artifactId,
          version: prevVersionRef.current,
          page: target.page,
        },
        { x: 0, y: el.scrollTop },
      )
      initializedPanelRef.current = target.panel
      prevVersionRef.current = target.version
      const saved = savedArtifactScroll(target)
      onRestoredRef.current()
      const clamped = clampArtifactScrollPosition(saved ?? { x: 0, y: 0 }, {
        maxX: 0,
        maxY: maxScroll,
      })
      el.scrollTo({ top: clamped.y, behavior: 'instant' })
      onScrollRef.current(el.scrollTop)
      return
    }
    if (prevVersionRef.current !== target.version) {
      saveArtifactScroll(
        {
          panel: target.panel,
          artifactId: target.artifactId,
          version: prevVersionRef.current,
          page: target.page,
        },
        { x: 0, y: el.scrollTop },
      )
      prevVersionRef.current = target.version
    }
  }, [
    scroller,
    scrollTarget.panel,
    scrollTarget.artifactId,
    scrollTarget.version,
    scrollTarget.page,
    maxScroll,
  ])
  useEffect(() => {
    const el = scroller.current
    return () => {
      if (el) saveArtifactScroll(scrollTargetRef.current, { x: 0, y: el.scrollTop })
    }
  }, [scroller])
  return (
    <div
      ref={scroller}
      className="k-ce-open"
      style={{ left: opened.x, width }}
      onScroll={(event) => {
        const top = event.currentTarget.scrollTop
        saveArtifactScroll(scrollTargetRef.current, { x: 0, y: top })
        onScroll(top)
      }}
    >
      <div style={{ height: Math.max(opened.viewHeight, opened.y + height + opened.bottom) }}>
        <div className="k-ce-open__frame" style={{ top: opened.y, width, height }}>
          <ArtifactIframe
            iframeRef={frameRef}
            src={src}
            reloadSeq={reloads}
            title={page.name}
            onPortReady={onLoad}
            onLoad={() => setLoaded(true)}
            style={{
              width: page.width,
              height: page.height,
              transform: `scale(${opened.z})`,
              opacity: loaded ? 1 : 0,
            }}
          />
          {mode && frame && !before && (
            <PickLayer frame={frame} scale={opened.z} mode={mode} onDone={onPicked} />
          )}
          {before && (
            <div className="k-vt-before">
              <ArtifactIframe
                src={before.src}
                title={t('compare.beforeTitle', { name: page.name, version: before.version })}
                style={{
                  width: page.width,
                  height: page.height,
                  transform: `scale(${opened.z})`,
                }}
              />
              <span className="k-vt-before__tag">
                {t('compare.before', { version: before.version })}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** How far down a long opened frame is, beside it. */
export function OpenedPosition({
  opened,
  page,
  scroller,
}: {
  opened: Opened
  page: CanvasPage
  scroller: React.RefObject<HTMLDivElement | null>
}) {
  const [scrolled, setScrolled] = useState(0)
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const onScroll = () => setScrolled(el.scrollTop)
    const frame = requestAnimationFrame(onScroll)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('scroll', onScroll)
    }
  }, [scroller, opened])
  const height = page.height * opened.z
  const viewHeight = opened.viewHeight
  return (
    <PositionBar
      left={opened.x + page.width * opened.z + 8}
      top={opened.y}
      track={viewHeight - opened.y - opened.bottom}
      view={viewHeight}
      range={opened.y + height + opened.bottom - viewHeight}
      scrolled={scrolled}
    />
  )
}
