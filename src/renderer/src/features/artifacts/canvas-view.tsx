import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { CenterFocusIcon, Download04Icon, PlayIcon } from '@hugeicons/core-free-icons'
import { animate, type AnimationPlaybackControls } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { reveal } from '@shared/artifact-sight'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { glide } from '@renderer/lib/motion'
import { cn } from '@renderer/lib/utils'
import { ArtifactIframe } from './artifact-iframe'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  between,
  fitBox,
  labelRoom,
  livePages,
  NAME_MIN_WIDTH,
  pageAt,
  pageInNextRow,
  stepLive,
  stepZoom,
  TITLE_MIN_WIDTH,
  zoomAt,
  type Camera,
  type Size,
} from './camera'
import type { CanvasLayout, PlacedPage } from './canvas'
import type { CanvasControls } from './canvas-controls'
import { useCommentSurface } from './comment-surface-context'
import {
  useEditorFrame,
  useEditorState,
  type ArtifactEditor,
  type EditorFrame,
  type ViewportBox,
} from './editor'
import { exceededMarqueeThreshold, normalizeMarqueeRect } from './marquee-drag'
import { framePageUrl } from './use-artifact'
import { BarButton } from './viewer-parts'
import { LightBand } from './viewer-states'

/** How long a page may load before the next one starts anyway. */
const SETTLE_WAIT_MS = 3000
/** The layer keeps `will-change` this long after the camera stops, then draws crisp again. */
const SETTLE_MS = 160
/** A press that moves less than this is a click. */
const DRAG_SLOP = 3
const LABEL_HEIGHT = 20
/** The spacing of the ground's dots, in screen pixels. */
const DOT_STEP = 20

const mod = (value: number, step: number): number => (((value % step) + step) % step) - step
const TITLE_ABOVE = 40
/** A page's actions: three 24 px buttons, over the right of its name. */
const ACTIONS_WIDTH = 80
const ACTIONS_HEIGHT = 26

/** What a page's actions do, in the viewer; the pane shows none. */
export interface PageActions {
  download: ((index: number) => void) | null
  present: (index: number) => void
}

/**
 * An artifact's pages side by side on a surface that pans and zooms: one transform on the layer,
 * written straight to it each frame; the pages near the view stay live; one page at a time can be
 * focused, alone and interactive.
 */
export const CanvasView = memo(function CanvasView({
  url,
  version,
  loadFrom,
  title,
  layout,
  reloads,
  controls,
  top = 0,
  bottom = 0,
  onEscape,
  editor,
  actions,
  onPageChosen,
}: {
  url: string
  version: number
  /** The version each page file's frame loads, as the shown version keeps it. */
  loadFrom: ReadonlyMap<string, number>
  title: string
  layout: CanvasLayout
  reloads: number
  controls: CanvasControls
  /** Screen pixels at the top that a bar covers, kept clear when fitting. */
  top?: number
  /** Screen pixels at the bottom that a toolbar covers, kept clear when fitting. */
  bottom?: number
  /** Esc on the canvas itself, after a focused page has been left. */
  onEscape?: () => void
  /** Select and comment mode, where the canvas can show them. */
  editor?: ArtifactEditor
  actions?: PageActions
  /** The page the user chose, by click or key, as its place in `layout.pages`. */
  onPageChosen?: (index: number) => void
}) {
  const { t } = useTranslation('artifacts')
  const stage = useRef<HTMLDivElement>(null)
  const layer = useRef<HTMLDivElement>(null)
  const dots = useRef<HTMLDivElement>(null)
  const labels = useRef<(HTMLSpanElement | null)[]>([])
  const actionBars = useRef<(HTMLDivElement | null)[]>([])
  const frames = useRef(new Map<number, HTMLIFrameElement>())
  const editorFrames = useRef(new Map<number, EditorFrame>())
  const pointed = useRef(-1)
  const editing = useEditorState(editor)
  const mode = editor ? editing.mode : null
  const camera = useRef<Camera>({ x: 0, y: 0, z: 1 })
  const view = useRef<Size>({ width: 0, height: 0 })
  const fitted = useRef(false)
  // Whether the camera is where Zoom to fit put it; a resize or a new layout fits again then.
  const atFit = useRef(false)
  const glideTo = useRef<AnimationPlaybackControls | null>(null)
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const liveFrame = useRef(0)
  const [live, setLive] = useState<ReadonlySet<number>>(new Set())
  const liveNow = useRef(live)
  // The live pages that have loaded, or loaded long enough for the next to start.
  const settled = useRef(new Set<number>())
  const [picked, setSelected] = useState(0)
  // The selection shows once a page is picked, or while the canvas has the keyboard's focus.
  const [chosen, setChosen] = useState(false)
  const [keyFocus, setKeyFocus] = useState(false)
  const [hovered, setHovered] = useState(-1)
  const [dragging, setDragging] = useState(false)
  const [focusedAt, setFocused] = useState<number | null>(null)
  const { pages, titles } = layout
  const selected = Math.min(picked, pages.length - 1)
  const focused = focusedAt === null ? null : Math.min(focusedAt, pages.length - 1)
  const name = useCallback((p: PlacedPage) => p.name ?? t('canvas.page', { number: p.number }), [t])

  // Live pages follow the camera, nearest first, one more each time the last has settled.
  const syncLive = useCallback(() => {
    cancelAnimationFrame(liveFrame.current)
    liveFrame.current = requestAnimationFrame(() => {
      const wanted = livePages(pages, camera.current, view.current)
      const next = stepLive(liveNow.current, wanted, settled.current)
      if (next === liveNow.current) return
      for (const i of settled.current) if (!next.has(i)) settled.current.delete(i)
      liveNow.current = next
      setLive(next)
    })
  }, [pages])
  const pageSettled = useCallback(
    (index: number) => {
      if (settled.current.has(index) || !liveNow.current.has(index)) return
      settled.current.add(index)
      syncLive()
    },
    [syncLive],
  )

  const draw = useCallback(() => {
    const { x, y, z } = camera.current
    const el = layer.current
    // The ground's dots keep their spacing and follow the pan, a step of them at most.
    if (dots.current) {
      dots.current.style.transform = `translate(${mod(x, DOT_STEP)}px, ${mod(y, DOT_STEP)}px)`
    }
    if (el) {
      el.style.transform = `translate(${x}px, ${y}px) scale(${z})`
      el.style.setProperty('--unscale', String(1 / z))
      el.style.willChange = 'transform'
    }
    clearTimeout(settle.current)
    settle.current = setTimeout(() => {
      if (layer.current) layer.current.style.willChange = ''
    }, SETTLE_MS)
    const room = labelRoom(z)
    titles.forEach((row, i) => {
      const label = labels.current[pages.length + i]
      if (!label) return
      const first = row.y === 0
      const shown = row.width * z >= TITLE_MIN_WIDTH && (first || room.title)
      label.style.visibility = shown ? '' : 'hidden'
      if (!shown) return
      const lift = first || room.names ? TITLE_ABOVE : LABEL_HEIGHT
      label.style.transform = `translate(${row.x * z + x}px, ${row.y * z + y - lift}px)`
      label.style.maxWidth = `${row.width * z}px`
    })
    pages.forEach((p, i) => {
      const label = labels.current[i]
      const bar = actionBars.current[i]
      const shown = p.width * z >= NAME_MIN_WIDTH && (p.y === 0 || room.names)
      // The actions sit at the right end of the name's row, when it has room for both.
      const withActions = Boolean(actions) && shown && p.width * z >= ACTIONS_WIDTH + NAME_MIN_WIDTH
      if (bar) {
        bar.style.visibility = withActions ? '' : 'hidden'
        if (withActions) {
          bar.style.transform =
            `translate(${(p.x + p.width) * z + x - ACTIONS_WIDTH}px, ` +
            `${p.y * z + y - LABEL_HEIGHT - (ACTIONS_HEIGHT - LABEL_HEIGHT) / 2 - 3}px)`
        }
      }
      if (!label) return
      label.style.visibility = shown ? '' : 'hidden'
      if (!shown) return
      label.style.transform = `translate(${p.x * z + x}px, ${p.y * z + y - LABEL_HEIGHT}px)`
      label.style.maxWidth = `${p.width * z - (withActions ? ACTIONS_WIDTH : 0)}px`
    })
    controls.publish({ zoom: z, fitted: atFit.current })
    syncLive()
    editor?.recomputeAnchor()
  }, [pages, titles, controls, syncLive, actions, editor])

  const place = useCallback(
    (next: Camera, fit = false) => {
      glideTo.current?.stop()
      atFit.current = fit
      camera.current = next
      draw()
    },
    [draw],
  )

  /** Moves the camera for a button or key: a glide, or a jump under reduce motion. */
  const moveTo = useCallback(
    (target: Camera, fit = false) => {
      glideTo.current?.stop()
      if (prefersReducedMotion()) return place(target, fit)
      atFit.current = fit
      const from = camera.current
      glideTo.current = animate(0, 1, {
        ...glide,
        onUpdate: (t) => {
          camera.current = between(from, target, t, view.current)
          draw()
        },
      })
    },
    [place, draw],
  )

  const fitAll = useCallback(
    (glides: boolean) => {
      const target = fitBox(
        { x: 0, y: 0, width: layout.width, height: layout.height },
        view.current,
        top,
        bottom,
      )
      if (glides) moveTo(target, true)
      else place(target, true)
    },
    [layout.width, layout.height, top, bottom, moveTo, place],
  )

  const fitPage = useCallback(
    (index: number) => {
      const p = pages[index]
      if (p) {
        moveTo(
          fitBox({ x: p.x, y: p.y, width: p.width, height: p.height }, view.current, top, bottom),
        )
      }
    },
    [pages, top, bottom, moveTo],
  )

  const zoomAround = useCallback(
    (z: number) => {
      const { width, height } = view.current
      moveTo(zoomAt(camera.current, z, width / 2, height / 2))
    },
    [moveTo],
  )

  const select = useCallback(
    (index: number, show: boolean) => {
      const p = pages[index]
      if (!p) return
      setSelected(index)
      setChosen(true)
      if (show) {
        const box = {
          x: p.x,
          y: p.y - LABEL_HEIGHT / camera.current.z,
          width: p.width,
          height: p.height,
        }
        const target = reveal(camera.current, box, view.current)
        if (target.x !== camera.current.x || target.y !== camera.current.y) moveTo(target)
      }
    },
    [pages, moveTo, setSelected, setChosen],
  )

  // The view's size; the first one fits every page, and a fitted canvas fits again as it changes.
  useLayoutEffect(() => {
    const el = stage.current
    if (!el) return
    const syncSize = (width: number, height: number) => {
      // Observing again reports the same size, which leaves a glide under way alone.
      if (width === view.current.width && height === view.current.height) return
      view.current = { width, height }
      if (!fitted.current && width > 0) {
        fitted.current = true
        fitAll(false)
      } else if (atFit.current) {
        fitAll(false)
      } else {
        draw()
      }
    }
    const resizeDefer = createShellResizeDeferrer(el, () => {
      syncSize(el.clientWidth, el.clientHeight)
    })
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (!entry) return
      syncSize(entry.contentRect.width, entry.contentRect.height)
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [fitAll, draw])

  // A new version may hold other pages: the camera stays, or fits them all if it was fitted; the
  // selection stays on the canvas.
  const lastLayout = useRef(layout)
  useEffect(() => {
    if (lastLayout.current === layout) return
    lastLayout.current = layout
    if (!fitted.current) return
    if (atFit.current) fitAll(false)
    else draw()
  }, [layout, fitAll, draw])

  // A bar that comes or goes moves the canvas with it, so it never covers what was in view.
  const lastTop = useRef(top)
  useEffect(() => {
    const by = top - lastTop.current
    lastTop.current = top
    if (by === 0 || !fitted.current) return
    if (atFit.current) fitAll(true)
    else moveTo({ ...camera.current, y: camera.current.y + by })
  }, [top, moveTo, fitAll])

  useEffect(() => {
    controls.publish({ selected, focused, count: pages.length })
  }, [controls, selected, focused, pages.length])

  useEffect(() => {
    if (chosen) onPageChosen?.(selected)
  }, [chosen, selected, onPageChosen])

  const selectedNow = useRef(selected)
  useEffect(() => {
    selectedNow.current = selected
  }, [selected])
  useEffect(
    () =>
      controls.attach({
        zoomStep: (direction) => zoomAround(stepZoom(camera.current.z, direction)),
        fitAll: () => fitAll(true),
        fitSelected: () => fitPage(selectedNow.current),
        actualSize: () => zoomAround(1),
        focus: (index) => {
          if (index !== null) {
            setSelected(index)
            setChosen(true)
          }
          setFocused(index)
        },
      }),
    [controls, zoomAround, fitAll, fitPage],
  )

  // Reload loads every live page again, in place.
  const [mountedAt] = useState(reloads)
  useEffect(() => {
    if (reloads === mountedAt) return
    // Setting the attribute again navigates the frame, even to the same address.
    for (const frame of frames.current.values()) frame.setAttribute('src', frame.src)
  }, [reloads, mountedAt])

  // Effects may run again on the same canvas, as React's development checks do, which must not
  // leave the live pages it was loading unloaded.
  useEffect(() => {
    syncLive()
    return () => {
      glideTo.current?.stop()
      cancelAnimationFrame(liveFrame.current)
      clearTimeout(settle.current)
    }
  }, [syncLive])

  // The wheel pans, and zooms with Mod or a pinch, which Chromium sends as Ctrl and the wheel.
  useEffect(() => {
    const el = stage.current
    if (!el || focused !== null) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.current.height : 1
      const current = camera.current
      if (event.ctrlKey || event.metaKey) {
        const rect = el.getBoundingClientRect()
        const delta = Math.max(-50, Math.min(50, event.deltaY * unit))
        place(
          zoomAt(
            current,
            current.z * Math.exp(-delta * 0.01),
            event.clientX - rect.left,
            event.clientY - rect.top,
          ),
        )
      } else {
        place({
          ...current,
          x: current.x - event.deltaX * unit,
          y: current.y - event.deltaY * unit,
        })
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [focused, place])

  const press = useRef<{ x: number; y: number; camera: Camera; moved: boolean } | null>(null)
  const point = (event: React.PointerEvent | React.MouseEvent) => {
    const rect = stage.current!.getBoundingClientRect()
    return { sx: event.clientX - rect.left, sy: event.clientY - rect.top }
  }

  /** A spot on the screen in the pixels of page `index`. */
  const toPage = (index: number, sx: number, sy: number) => {
    const p = pages[index]!
    const { x, y, z } = camera.current
    return { x: (sx - (p.x * z + x)) / z, y: (sy - (p.y * z + y)) / z }
  }

  /** Outlines what is under the pointer in its page, and nothing in the page it left. */
  const pointAt = (index: number, sx: number, sy: number) => {
    if (pointed.current !== index) editorFrames.current.get(pointed.current)?.leave()
    pointed.current = index
    const frame = editorFrames.current.get(index)
    if (!frame) return
    const local = toPage(index, sx, sy)
    frame.point(local.x, local.y)
  }

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.target !== event.currentTarget || event.altKey || event.metaKey || event.ctrlKey) {
      return
    }
    const key = event.key
    const count = pages.length
    if (key === 'Escape' && editor?.escape()) {
      // The pick let go of, before Esc means anything else.
    } else if (event.shiftKey && event.code === 'Digit1') fitAll(true)
    else if (event.shiftKey && event.code === 'Digit2') fitPage(selected)
    else if (event.shiftKey && event.code === 'Digit0') zoomAround(1)
    else if (key === 'ArrowRight') select(Math.min(count - 1, selected + 1), true)
    else if (key === 'ArrowLeft') select(Math.max(0, selected - 1), true)
    else if (key === 'ArrowDown' || key === 'ArrowUp') {
      const next = pageInNextRow(pages, selected, key === 'ArrowUp' ? -1 : 1)
      if (next < 0) return
      select(next, true)
    } else if (key === 'Enter') {
      setChosen(true)
      setFocused(selected)
    } else if (key === '+' || key === '=') zoomAround(stepZoom(camera.current.z, 1))
    else if (key === '-') zoomAround(stepZoom(camera.current.z, -1))
    else if (key === 'Escape' && onEscape) onEscape()
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  const shownPage = focused === null ? null : (pages[focused] ?? null)
  const ringed = chosen || keyFocus ? selected : -1

  return (
    <div
      data-canvas-surface=""
      className="absolute inset-0 overflow-hidden rounded-[inherit] bg-sidebar"
    >
      <div
        ref={dots}
        aria-hidden
        className="absolute -inset-5 bg-[radial-gradient(var(--border-default)_1px,transparent_1px)] bg-size-[20px_20px]"
      />
      <div
        ref={stage}
        tabIndex={0}
        role="region"
        aria-roledescription={t('canvas.role')}
        aria-label={title}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          if (event.target === event.currentTarget) {
            setKeyFocus(event.currentTarget.matches(':focus-visible'))
          }
        }}
        onBlur={(event) => {
          if (event.target === event.currentTarget) setKeyFocus(false)
        }}
        className="absolute inset-0 rounded-[inherit] outline-none"
      >
        {/* In the overview the pages take no pointer and no focus, but their scripts keep running. */}
        <div ref={layer} inert className="absolute top-0 left-0 origin-top-left">
          {pages.map((p, i) => (
            <div
              key={`${p.group}.${p.index}`}
              className={cn(
                // Each page lies on the desk; its edge keeps a screen hairline at any zoom.
                'absolute overflow-hidden rounded-[calc(6px*var(--unscale))] bg-canvas',
                i === ringed
                  ? // A gap of the desk first, so the ring shows beside a page of any color.
                    'shadow-[0_0_0_calc(2px*var(--unscale))_var(--bg-sidebar),0_0_0_calc(4px*var(--unscale))_var(--text-primary),var(--elevation-page-drop)]'
                  : i === hovered
                    ? 'shadow-[0_0_0_calc(var(--hairline)*var(--unscale))_var(--border-strong),var(--elevation-page-drop)]'
                    : 'shadow-[0_0_0_calc(var(--hairline)*var(--unscale))_var(--border-default),var(--elevation-page-drop)]',
              )}
              style={{ left: p.x, top: p.y, width: p.width, height: p.height }}
            >
              {live.has(i) ? (
                <CanvasFrame
                  src={framePageUrl(url, { version, loadFrom }, p)}
                  title={name(p)}
                  width={p.width}
                  height={p.height}
                  editor={editor}
                  page={i}
                  onSettled={() => pageSettled(i)}
                  register={(frame) => {
                    if (frame) frames.current.set(i, frame)
                    else frames.current.delete(i)
                  }}
                  registerEditor={(frame) => {
                    if (frame) editorFrames.current.set(i, frame)
                    else editorFrames.current.delete(i)
                  }}
                />
              ) : (
                <div className="flex size-full items-center justify-center bg-subtle text-tertiary">
                  <span className="truncate px-[calc(12px*var(--unscale))] text-[calc(12px*var(--unscale))]">
                    {name(p)}
                  </span>
                </div>
              )}
            </div>
          ))}
        </div>
        <div
          aria-hidden
          className={cn(
            'absolute inset-0',
            dragging
              ? 'cursor-grabbing'
              : mode === 'comment'
                ? 'cursor-crosshair'
                : mode === 'select'
                  ? 'cursor-default'
                  : 'cursor-grab',
          )}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            press.current = {
              x: event.clientX,
              y: event.clientY,
              camera: camera.current,
              moved: false,
            }
          }}
          onPointerMove={(event) => {
            const held = press.current
            if (!held) {
              const { sx, sy } = point(event)
              const index = pageAt(pages, camera.current, sx, sy)
              setHovered(index)
              if (mode) pointAt(index, sx, sy)
              return
            }
            const dx = event.clientX - held.x
            const dy = event.clientY - held.y
            if (!held.moved && Math.hypot(dx, dy) > DRAG_SLOP) {
              held.moved = true
              setDragging(true)
            }
            if (held.moved) place({ ...held.camera, x: held.camera.x + dx, y: held.camera.y + dy })
          }}
          onPointerUp={(event) => {
            const held = press.current
            press.current = null
            setDragging(false)
            if (!held || held.moved) return
            const { sx, sy } = point(event)
            const index = pageAt(pages, camera.current, sx, sy)
            if (index >= 0) {
              setSelected(index)
              setChosen(true)
            }
            if (mode && editor) {
              const frame = editorFrames.current.get(index)
              if (frame) {
                const local = toPage(index, sx, sy)
                frame.pick(local.x, local.y, { x: event.clientX, y: event.clientY })
              } else editor.clearPick()
            }
            stage.current?.focus({ preventScroll: true })
          }}
          onPointerCancel={() => {
            press.current = null
            setDragging(false)
          }}
          onPointerLeave={() => {
            setHovered(-1)
            if (mode) pointAt(-1, 0, 0)
          }}
          onDoubleClick={(event) => {
            if (mode === 'comment') return
            const { sx, sy } = point(event)
            const index = pageAt(pages, camera.current, sx, sy)
            if (index < 0) return
            setSelected(index)
            setChosen(true)
            setFocused(index)
          }}
        />
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          {pages.map((p, i) => (
            <span
              key={`${p.group}.${p.index}`}
              ref={(el) => {
                labels.current[i] = el
              }}
              className="absolute top-0 left-0 truncate text-xs whitespace-nowrap text-tertiary"
            >
              {name(p)}
            </span>
          ))}
          {titles.map((row, i) => (
            <span
              key={`title-${row.y}`}
              ref={(el) => {
                labels.current[pages.length + i] = el
              }}
              className="absolute top-0 left-0 truncate text-xs font-medium whitespace-nowrap text-primary"
            >
              {row.title}
            </span>
          ))}
        </div>
        {actions && (
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            {pages.map((p, i) => (
              <div
                key={`${p.group}.${p.index}`}
                ref={(el) => {
                  actionBars.current[i] = el
                }}
                style={{ width: ACTIONS_WIDTH, height: ACTIONS_HEIGHT }}
                className="pointer-events-auto absolute top-0 left-0 flex items-center justify-end gap-0.5"
              >
                {actions.download && (
                  <BarButton
                    label={t('canvas.downloadPng')}
                    size="pane"
                    icon={Download04Icon}
                    onClick={() => actions.download?.(i)}
                  />
                )}
                <BarButton
                  label={t('canvas.presentFrom')}
                  size="pane"
                  icon={PlayIcon}
                  onClick={() => actions.present(i)}
                />
                <BarButton
                  label={t('canvas.focusPage')}
                  shortcut="↵"
                  size="pane"
                  icon={CenterFocusIcon}
                  onClick={() => {
                    setSelected(i)
                    setChosen(true)
                    setFocused(i)
                  }}
                />
              </div>
            ))}
          </div>
        )}
      </div>
      {shownPage && (
        <FocusedPage
          key={`${shownPage.group}.${shownPage.index}`}
          src={framePageUrl(url, { version, loadFrom }, shownPage)}
          page={shownPage}
          name={name(shownPage)}
          top={top}
          reloads={reloads}
          editor={editor}
          index={focused!}
          onMove={(step) => {
            const next = focused! + step
            if (next < 0 || next >= pages.length) return
            setSelected(next)
            setChosen(true)
            setFocused(next)
          }}
          onLeave={() => {
            setFocused(null)
            requestAnimationFrame(() => stage.current?.focus({ preventScroll: true }))
          }}
        />
      )}
    </div>
  )
})

/**
 * One page on the canvas, at its own size, shown once it has loaded. It has settled once it has
 * loaded, or after a while without, so a page that never finishes holds up no other.
 */
export function CanvasFrame({
  src,
  title,
  width,
  height,
  editor,
  page,
  onSettled,
  register,
  registerEditor,
}: {
  src: string
  title: string
  width: number
  height: number
  editor: ArtifactEditor | undefined
  page: number
  onSettled: () => void
  register: (frame: HTMLIFrameElement | null) => void
  registerEditor: (frame: EditorFrame | null) => void
}) {
  const [loaded, setLoaded] = useState(false)
  const settle = useEffectEvent(onSettled)
  useEffect(() => {
    const timer = setTimeout(() => settle(), SETTLE_WAIT_MS)
    return () => clearTimeout(timer)
  }, [])
  const driven = useEditorFrame(editor, page)
  const { frame, ref: drivenRef } = driven
  useEffect(() => {
    registerEditor(frame)
    return () => registerEditor(null)
  }, [frame, registerEditor])
  return (
    <>
      {!loaded && (
        <span aria-hidden className="k-ce-page__wait">
          <LightBand />
        </span>
      )}
      <ArtifactIframe
        iframeRef={(el) => {
          register(el)
          drivenRef(el)
        }}
        src={src}
        title={title}
        tabIndex={-1}
        onPortReady={() => driven.onLoad()}
        onLoad={() => {
          setLoaded(true)
          onSettled()
        }}
        style={{ width, height }}
        className={cn(
          'block border-0 opacity-0 transition-opacity duration-(--duration-fast)',
          loaded && 'opacity-100',
        )}
      />
    </>
  )
}

/** A focused page alone in the area, live and interactive, fitted and never above 100%. */
export function FocusedPage({
  src,
  page,
  name,
  top,
  reloads,
  editor,
  index,
  onMove,
  onLeave,
}: {
  src: string
  page: PlacedPage
  name: string
  top: number
  reloads: number
  editor: ArtifactEditor | undefined
  index: number
  onMove: (step: 1 | -1) => void
  onLeave: () => void
}) {
  const area = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size | null>(null)
  const [loaded, setLoaded] = useState(false)
  const driven = useEditorFrame(editor, index)
  const mode = useEditorState(editor).mode

  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const resizeDefer = createShellResizeDeferrer(el, () => {
      setSize({ width: el.clientWidth, height: el.clientHeight })
    })
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(el)
    el.focus({ preventScroll: true })
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])

  const scale = size
    ? Math.min(1, (size.width - 48) / page.width, (size.height - top - 48) / page.height)
    : 0

  return (
    <div
      ref={area}
      tabIndex={0}
      aria-label={name}
      onKeyDown={(event) => {
        // Keys typed in the page stay there.
        if (event.target !== event.currentTarget) return
        if (event.key === 'Escape' && editor?.escape()) {
          // The pick let go of, before leaving the page.
        } else if (event.key === 'Escape') onLeave()
        else if (event.key === 'ArrowRight') onMove(1)
        else if (event.key === 'ArrowLeft') onMove(-1)
        else return
        event.preventDefault()
        event.stopPropagation()
      }}
      style={{ paddingTop: top }}
      className="absolute inset-0 flex items-center justify-center rounded-[inherit] bg-sidebar outline-none"
    >
      {size && (
        <div
          className="relative shrink-0 overflow-hidden bg-canvas shadow-(--elevation-page)"
          style={{ width: page.width * scale, height: page.height * scale }}
        >
          <ArtifactIframe
            iframeRef={(el) => driven.ref(el)}
            src={src}
            reloadSeq={reloads}
            title={name}
            onPortReady={() => driven.onLoad()}
            onLoad={() => setLoaded(true)}
            style={{ width: page.width, height: page.height, transform: `scale(${scale})` }}
            className={cn(
              'block origin-top-left border-0 opacity-0 transition-opacity duration-(--duration-fast)',
              loaded && 'opacity-100',
            )}
          />
          {mode && driven.frame && (
            <PickLayer
              frame={driven.frame}
              scale={scale}
              mode={mode}
              onDone={() => area.current?.focus({ preventScroll: true })}
            />
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Over a page that takes the pointer, in select or comment mode: the pointer outlines and picks
 * elements through the page's runtime instead of using the page. `scale` is the page's on screen.
 */
export function PickLayer({
  frame,
  scale,
  mode,
  editor,
  onCommentArea,
  onDone,
}: {
  frame: EditorFrame
  scale: number
  mode: 'select' | 'comment'
  editor?: ArtifactEditor
  onCommentArea?: (area: { x: number; y: number; w: number; h: number }, box: ViewportBox) => void
  onDone?: () => void
}) {
  const surface = useCommentSurface()
  const hoverPin = useEditorState(editor).hoverPin
  const hoverPinRef = useRef(hoverPin)
  useLayoutEffect(() => {
    hoverPinRef.current = hoverPin
  })
  const drag = useRef<{
    kind: 'select' | 'repin' | 'area'
    pointerId: number
    startClient: { x: number; y: number }
    startLocal: { x: number; y: number }
    pinN?: number
    dragging: boolean
  } | null>(null)
  const [pinGhost, setPinGhost] = useState<{ n: number; x: number; y: number } | null>(null)
  const [areaBox, setAreaBox] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)
  const suppressClick = useRef(false)

  useEffect(() => {
    return () => {
      if (drag.current?.kind === 'select' && drag.current.dragging) frame.marquee(null)
      drag.current = null
      suppressClick.current = false
    }
  }, [frame, mode])

  const measure = (event: {
    currentTarget: EventTarget & HTMLElement
    clientX: number
    clientY: number
  }) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      rect,
      x: (event.clientX - rect.left) / scale,
      y: (event.clientY - rect.top) / scale,
      bounds: { width: rect.width / scale, height: rect.height / scale },
    }
  }

  return (
    <>
      <div
        aria-hidden
        className={cn(
          'absolute inset-0 select-none',
          mode === 'comment' ? 'cursor-crosshair' : 'cursor-default',
        )}
        onPointerDown={(event) => {
          suppressClick.current = false
          if (event.button !== 0) return
          const at = measure(event)
          if (mode === 'select') {
            drag.current = {
              kind: 'select',
              pointerId: event.pointerId,
              startClient: { x: event.clientX, y: event.clientY },
              startLocal: { x: at.x, y: at.y },
              dragging: false,
            }
            event.currentTarget.setPointerCapture?.(event.pointerId)
            return
          }
          const pinned = hoverPinRef.current
          if (pinned && pinned.page === frame.page && surface.canRepin) {
            drag.current = {
              kind: 'repin',
              pointerId: event.pointerId,
              startClient: { x: event.clientX, y: event.clientY },
              startLocal: { x: at.x, y: at.y },
              pinN: pinned.n,
              dragging: false,
            }
            event.currentTarget.setPointerCapture?.(event.pointerId)
          } else if (onCommentArea) {
            drag.current = {
              kind: 'area',
              pointerId: event.pointerId,
              startClient: { x: event.clientX, y: event.clientY },
              startLocal: { x: at.x, y: at.y },
              dragging: false,
            }
            event.currentTarget.setPointerCapture?.(event.pointerId)
          }
        }}
        onPointerMove={(event) => {
          const at = measure(event)
          const active = drag.current
          if (!active) {
            frame.point(at.x, at.y)
            return
          }
          if (active.kind === 'select') {
            if (
              !active.dragging &&
              exceededMarqueeThreshold(active.startClient, { x: event.clientX, y: event.clientY })
            ) {
              active.dragging = true
              frame.leave()
            }
            if (active.dragging) {
              frame.marquee(normalizeMarqueeRect(active.startLocal, at, at.bounds))
            }
            return
          }
          if (active.kind === 'repin') {
            const dist = Math.hypot(
              event.clientX - active.startClient.x,
              event.clientY - active.startClient.y,
            )
            if (!active.dragging && dist >= 4) active.dragging = true
            if (active.dragging && active.pinN !== undefined) {
              setPinGhost({ n: active.pinN, x: event.clientX - 11, y: event.clientY - 11 })
              frame.point(at.x, at.y)
            }
            return
          }
          if (active.kind === 'area') {
            const dist = Math.hypot(
              event.clientX - active.startClient.x,
              event.clientY - active.startClient.y,
            )
            if (!active.dragging && dist >= 10) {
              active.dragging = true
              frame.leave()
            }
            if (active.dragging) {
              const x1 = Math.max(0, Math.min(at.rect.width, active.startClient.x - at.rect.left))
              const y1 = Math.max(0, Math.min(at.rect.height, active.startClient.y - at.rect.top))
              const x2 = Math.max(0, Math.min(at.rect.width, event.clientX - at.rect.left))
              const y2 = Math.max(0, Math.min(at.rect.height, event.clientY - at.rect.top))
              setAreaBox({
                left: Math.min(x1, x2),
                top: Math.min(y1, y2),
                width: Math.abs(x2 - x1),
                height: Math.abs(y2 - y1),
              })
            }
          }
        }}
        onPointerUp={(event) => {
          const active = drag.current
          drag.current = null
          setPinGhost(null)
          setAreaBox(null)
          if (!active) return
          if (event.currentTarget.hasPointerCapture?.(active.pointerId)) {
            event.currentTarget.releasePointerCapture?.(active.pointerId)
          }
          if (!active.dragging) return
          const at = measure(event)
          suppressClick.current = true
          if (active.kind === 'select') {
            frame.marqueeCommit(normalizeMarqueeRect(active.startLocal, at, at.bounds))
            onDone?.()
          } else if (active.kind === 'repin' && active.pinN !== undefined) {
            const inside =
              event.clientX >= at.rect.left &&
              event.clientX <= at.rect.right &&
              event.clientY >= at.rect.top &&
              event.clientY <= at.rect.bottom
            if (inside) frame.repinAt(active.pinN, at.x, at.y)
            else surface.warnNowhereToPin()
          } else if (
            active.kind === 'area' &&
            onCommentArea &&
            at.rect.width > 0 &&
            at.rect.height > 0
          ) {
            const x1 = Math.max(0, Math.min(at.rect.width, active.startClient.x - at.rect.left))
            const y1 = Math.max(0, Math.min(at.rect.height, active.startClient.y - at.rect.top))
            const x2 = Math.max(0, Math.min(at.rect.width, event.clientX - at.rect.left))
            const y2 = Math.max(0, Math.min(at.rect.height, event.clientY - at.rect.top))
            const left = Math.min(x1, x2)
            const top = Math.min(y1, y2)
            const width = Math.abs(x2 - x1)
            const height = Math.abs(y2 - y1)
            if (width >= 6 && height >= 6) {
              onCommentArea(
                {
                  x: Math.round((left / at.rect.width) * 1000) / 1000,
                  y: Math.round((top / at.rect.height) * 1000) / 1000,
                  w: Math.round((width / at.rect.width) * 1000) / 1000,
                  h: Math.round((height / at.rect.height) * 1000) / 1000,
                },
                {
                  left: at.rect.left + left,
                  top: at.rect.top + top,
                  right: at.rect.left + left + width,
                  bottom: at.rect.top + top + height,
                },
              )
            }
          }
        }}
        onPointerCancel={(event) => {
          const active = drag.current
          drag.current = null
          setPinGhost(null)
          setAreaBox(null)
          if (!active) return
          if (event.currentTarget.hasPointerCapture?.(active.pointerId)) {
            event.currentTarget.releasePointerCapture?.(active.pointerId)
          }
          if (active.kind === 'select' && active.dragging) frame.marquee(null)
        }}
        onPointerLeave={() => {
          if (!drag.current?.dragging) frame.leave()
        }}
        onClick={(event) => {
          if (suppressClick.current) {
            suppressClick.current = false
            return
          }
          const at = measure(event)
          frame.pick(at.x, at.y, { x: event.clientX, y: event.clientY })
          onDone?.()
        }}
        // A double click types the picked element's text in place.
        onDoubleClick={() => mode === 'select' && frame.typeIn()}
        // The layer takes the wheel from the page, which it scrolls itself; a frame as tall as its
        // page has nothing to scroll, and its view moves instead.
        onWheel={(event) => {
          if (event.ctrlKey || event.metaKey) return
          const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1
          frame.scroll((event.deltaX * unit) / scale, (event.deltaY * unit) / scale)
        }}
      />
      {areaBox && <div aria-hidden className="k-carea k-carea--live" style={areaBox} />}
      {pinGhost &&
        createPortal(
          <span
            aria-hidden
            data-floating=""
            data-state="draft"
            className="k-cpin"
            style={{ left: pinGhost.x, top: pinGhost.y }}
          >
            {pinGhost.n}
          </span>,
          document.body,
        )}
    </>
  )
}
