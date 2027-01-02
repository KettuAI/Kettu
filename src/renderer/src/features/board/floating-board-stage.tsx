import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { useInTabWindow } from '@renderer/stores/tab-windows'
import {
  isBoardFloatingNow,
  isBoardOverlayNow,
  isFloatingBoardOpen,
  MIN_FLOATING_BOARD_STAGE_PX,
  setPanelBoardNarrow,
  useViewStore,
} from '@renderer/stores/view'
import {
  clearFloatingBoardGlideDom,
  finishFloatingBoardGlideState,
  FLOATING_BOARD_CLOSE_EASING,
  FLOATING_BOARD_EASING,
  FLOATING_BOARD_GLIDE_MS,
  initialFloatingBoardGlideState,
  nextFloatingBoardGlideState,
  prepareFloatingBoardGlideDom,
  readCssClipInsetRight,
  readCssOpacity,
  readCssPx,
  readCssTranslateX,
  type FloatingBoardInterruptedValues,
} from './floating-board-glide'

// Shared lazy instance across NewSessionView, PendingSessionView, and SessionView so handoff
// across creation stages never re-suspends or flashes once the board chunk is loaded.
const FloatingBoardRail = lazyPart(() =>
  import('./board-pane').then((m) => ({ default: m.FloatingBoardRail })),
)

interface OverlayMetricsSnapshot {
  panel: string
  open: boolean
  overlay: boolean
  height: number
  contentRelLeft: number | null
  scrollerRelLeft: number | null
  findRelLeft: number | null
}

interface OverlayStateSnapshot {
  panel: string
  open: boolean
  overlay: boolean
}

/**
 * Shared floating-board stage wrapper used by NewSessionView, PendingSessionView, and SessionView.
 * Owns stage-width narrow-overlay measurement, composer height tracking, compositor-only glide
 * transitions, and the floating board rail mount so all three stages keep identical geometry.
 */
export function FloatingBoardStage({
  panel,
  projectPath = null,
  enabled: here,
  gutter,
  composerGutterRef,
  children,
}: {
  panel: string
  projectPath?: string | null
  enabled: boolean
  gutter: number
  composerGutterRef?: RefObject<HTMLDivElement | null>
  children: ReactNode
}) {
  const stageRef = useRef<HTMLDivElement>(null)
  const phone = usePhoneWindow()
  const away = useInTabWindow('board', panel)
  const enabled = here && !away
  const boardAvailable = useViewStore((s) => enabled && isBoardFloatingNow(s, panel, phone))
  const floatingBoardOpen = useViewStore((s) => isFloatingBoardOpen(s, panel, phone))
  const overlayFloatingBoard = useViewStore((s) => enabled && isBoardOverlayNow(s, panel, phone))
  const showFloatingBoard = enabled && floatingBoardOpen
  const glideNaturalEndRef = useRef(false)
  const {
    held: mountFloatingBoard,
    open: layoutFloatingBoard,
    glide: boardGlide,
  } = useFloatingBoardGlide(
    panel,
    showFloatingBoard,
    boardAvailable,
    overlayFloatingBoard,
    glideNaturalEndRef,
  )

  const measureOverlayMetrics = (
    stage: HTMLElement,
    open: boolean,
    overlay: boolean,
  ): OverlayMetricsSnapshot => {
    const nodes = queryStageGlideNodes(stage, composerGutterRef?.current ?? null)
    const stageLeft = stage.getBoundingClientRect().left
    const content = nodes.composerColEl ?? nodes.threadColEl ?? nodes.startEl
    return {
      panel,
      open,
      overlay,
      height: nodes.railEl?.getBoundingClientRect().height ?? 0,
      contentRelLeft: content ? content.getBoundingClientRect().left - stageLeft : null,
      scrollerRelLeft: nodes.scrollerBtnEl
        ? nodes.scrollerBtnEl.getBoundingClientRect().left - stageLeft
        : null,
      findRelLeft: nodes.findEl ? nodes.findEl.getBoundingClientRect().left - stageLeft : null,
    }
  }

  const preOverlaySnapshotRef = useRef<OverlayMetricsSnapshot | null>(null)
  const overlayAnimsRef = useRef<Animation[]>([])
  const overlayStateRef = useRef<OverlayStateSnapshot | null>(null)
  const composerHeightAppliedRef = useRef(false)
  const glideDomActiveRef = useRef(false)

  useLayoutEffect(() => {
    const stage = stageRef.current
    const composer = composerGutterRef?.current ?? null
    // Only set --kb-composer-h while narrow overlay mode is mounted so wide side-by-side layout
    // avoids redundant DOM reads/writes when toggling the board.
    if (!stage || !composer || !mountFloatingBoard || !overlayFloatingBoard) {
      if (composerHeightAppliedRef.current) {
        stage?.style.removeProperty('--kb-composer-h')
        composerHeightAppliedRef.current = false
      }
      return
    }
    let lastHeight = -1
    const syncComposerHeight = (): void => {
      const next = Math.max(0, Math.round(composer.offsetHeight))
      if (next === lastHeight) return
      lastHeight = next
      stage.style.setProperty('--kb-composer-h', `${next}px`)
      composerHeightAppliedRef.current = true
    }
    syncComposerHeight()
    if (typeof ResizeObserver === 'undefined') return
    const resizeDefer = createShellResizeDeferrer(composer, syncComposerHeight)
    // The height resizes the board, whose own observers would run in this same pass and end it with
    // a "ResizeObserver loop" error, so it is written in the next frame.
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(syncComposerHeight)
    })
    observer.observe(composer)
    return () => {
      cancelAnimationFrame(frame)
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [composerGutterRef, mountFloatingBoard, overlayFloatingBoard, panel])

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !enabled) return
    const check = (): void => {
      const width = stage.clientWidth
      if (width <= 0) return
      const nextNarrow = width < MIN_FLOATING_BOARD_STAGE_PX
      const domOverlay = stage.dataset.boardOverlay === 'true'
      const domFloating = stage.dataset.floatingBoard === 'true'
      if (domFloating && nextNarrow !== domOverlay && overlayAnimsRef.current.length === 0) {
        preOverlaySnapshotRef.current = measureOverlayMetrics(stage, domFloating, domOverlay)
      }
      setPanelBoardNarrow(panel, nextNarrow)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const resizeDefer = createShellResizeDeferrer(stage, check)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      check()
    })
    observer.observe(stage)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measureOverlayMetrics reads the pre-resize DOM snapshot before setPanelBoardNarrow commits
  }, [enabled, panel])

  const gutterRef = useRef(gutter)
  useLayoutEffect(() => {
    gutterRef.current = gutter
  }, [gutter])
  const interruptedBoardGlide = useRef<FloatingBoardInterruptedValues | null>(null)
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !boardGlide) {
      interruptedBoardGlide.current = null
      glideNaturalEndRef.current = false
      if (glideDomActiveRef.current) {
        clearFloatingBoardGlideDom(stage)
        glideDomActiveRef.current = false
      }
      return
    }
    glideNaturalEndRef.current = false

    const composerGutterEl = composerGutterRef?.current ?? null
    const {
      railEl,
      cardEls,
      composerColEl,
      slotEl,
      threadColEl,
      columnScrollerEl,
      startEl,
      scrollerBtnEl,
      findEl,
    } = queryStageGlideNodes(stage, composerGutterEl)
    const contentEl = composerColEl ?? threadColEl

    let maxColumnWidth: number | null = null
    if (contentEl) {
      const contentStyle = getComputedStyle(contentEl)
      const maxColRaw = Number.parseFloat(contentStyle.maxWidth)
      if (Number.isFinite(maxColRaw) && maxColRaw > 0) {
        const horizontalPadding =
          contentEl === threadColEl
            ? readCssPx(contentStyle.paddingLeft) + readCssPx(contentStyle.paddingRight)
            : 0
        const resolved = maxColRaw - horizontalPadding
        if (resolved > 0) maxColumnWidth = resolved
      }
    } else if (startEl) {
      maxColumnWidth = startEl.querySelector('.kettu-wf-blueprint--wide') ? 864 : 672
    }

    const previous = interruptedBoardGlide.current
    interruptedBoardGlide.current = null
    const stageWidth = stage.clientWidth
    const railWidth = railEl?.offsetWidth ?? 0

    const prepared = prepareFloatingBoardGlideDom({
      stage,
      cards: cardEls,
      glide: boardGlide,
      stageWidth,
      gutterPx: gutterRef.current,
      railWidth,
      maxColumnWidth,
      overlay: overlayFloatingBoard,
      interrupted: previous,
    })
    glideDomActiveRef.current = prepared.ready

    const scrollerAnimations: Animation[] = []
    if (prepared.ready && Math.abs(prepared.contentFromX) > 0.5 && columnScrollerEl) {
      const easing = boardGlide === 'close' ? FLOATING_BOARD_CLOSE_EASING : FLOATING_BOARD_EASING
      for (const child of columnScrollerEl.children) {
        if (child instanceof HTMLElement && typeof child.animate === 'function') {
          scrollerAnimations.push(
            child.animate([{ translate: `${prepared.contentFromX}px 0` }, { translate: '0px 0' }], {
              duration: FLOATING_BOARD_GLIDE_MS,
              easing,
            }),
          )
        }
      }
    }

    return () => {
      if (!glideNaturalEndRef.current && stage.dataset.boardGlideReady === 'true' && railEl) {
        const cardSnapshots = cardEls.map((card) => {
          const style = getComputedStyle(card)
          return {
            tx: readCssTranslateX(style.transform),
            opacity: readCssOpacity(style.opacity, boardGlide === 'open' ? 1 : 0),
          }
        })
        let leadingRailTx: number
        let leadingRailOpacity: number
        if (cardSnapshots.length > 0) {
          leadingRailTx = Math.min(...cardSnapshots.map((c) => c.tx))
          leadingRailOpacity = Math.max(...cardSnapshots.map((c) => c.opacity))
        } else {
          const railStyle = getComputedStyle(railEl)
          leadingRailTx = readCssTranslateX(railStyle.transform)
          leadingRailOpacity = readCssOpacity(railStyle.opacity, boardGlide === 'open' ? 1 : 0)
        }
        const activeMode = stage.dataset.boardGlideMode === 'clip' ? 'clip' : 'shift'
        let currentClipRight: number | null = null
        if (activeMode === 'clip') {
          const slotClip = slotEl ? readCssClipInsetRight(getComputedStyle(slotEl).clipPath) : null
          if (slotClip !== null) {
            currentClipRight = slotClip
          } else if (composerGutterEl) {
            const composerClip = readCssClipInsetRight(getComputedStyle(composerGutterEl).clipPath)
            if (composerClip !== null) {
              currentClipRight = Math.max(0, composerClip - gutterRef.current)
            }
          }
        }
        let contentTx = 0
        if (contentEl) {
          contentTx = readCssTranslateX(getComputedStyle(contentEl).transform)
        } else if (columnScrollerEl?.firstElementChild instanceof HTMLElement) {
          contentTx = readCssTranslateX(
            getComputedStyle(columnScrollerEl.firstElementChild).translate,
          )
        }
        interruptedBoardGlide.current = {
          direction: boardGlide,
          mode: activeMode,
          clipRight: currentClipRight,
          railTx: leadingRailTx,
          railOpacity: leadingRailOpacity,
          cards: cardSnapshots,
          contentTx,
          scrollerTx: scrollerBtnEl
            ? readCssTranslateX(getComputedStyle(scrollerBtnEl).transform)
            : null,
          findTx: findEl ? readCssTranslateX(getComputedStyle(findEl).translate) : null,
        }
      } else {
        glideNaturalEndRef.current = false
        interruptedBoardGlide.current = null
      }
      for (const anim of scrollerAnimations) anim.cancel()
      clearFloatingBoardGlideDom(stage, cardEls)
      glideDomActiveRef.current = false
    }
  }, [boardGlide, composerGutterRef, overlayFloatingBoard])

  useEffect(
    () => () => {
      for (const anim of overlayAnimsRef.current) anim.cancel()
      overlayAnimsRef.current = []
    },
    [],
  )

  useLayoutEffect(() => {
    const stage = stageRef.current
    const overlayActive = overlayFloatingBoard && layoutFloatingBoard
    const prev = overlayStateRef.current

    const cancelOverlayAnims = () => {
      for (const anim of overlayAnimsRef.current) anim.cancel()
      overlayAnimsRef.current = []
      if (stage) delete stage.dataset.boardOverlayTransition
    }

    if (
      !stage ||
      !enabled ||
      !layoutFloatingBoard ||
      boardGlide !== null ||
      prefersReducedMotion() ||
      !prev ||
      prev.panel !== panel ||
      !prev.open
    ) {
      cancelOverlayAnims()
      overlayStateRef.current = { panel, open: layoutFloatingBoard, overlay: overlayActive }
      preOverlaySnapshotRef.current = null
      return
    }

    if (prev.overlay === overlayActive) {
      overlayStateRef.current = { panel, open: layoutFloatingBoard, overlay: overlayActive }
      return
    }

    const wasAnimating = overlayAnimsRef.current.length > 0
    const first = wasAnimating
      ? measureOverlayMetrics(stage, layoutFloatingBoard, prev.overlay)
      : preOverlaySnapshotRef.current

    cancelOverlayAnims()
    overlayStateRef.current = { panel, open: layoutFloatingBoard, overlay: overlayActive }
    preOverlaySnapshotRef.current = null
    if (!first) return

    const nodes = queryStageGlideNodes(stage, composerGutterRef?.current ?? null)
    const railEl = nodes.railEl
    const last = measureOverlayMetrics(stage, layoutFloatingBoard, overlayActive)
    const anims: Animation[] = []
    const duration = FLOATING_BOARD_GLIDE_MS
    const timing: KeyframeAnimationOptions = { duration, easing: FLOATING_BOARD_EASING }

    if (
      railEl &&
      typeof railEl.animate === 'function' &&
      first.height > 0 &&
      last.height > 0 &&
      Math.abs(first.height - last.height) > 1
    ) {
      anims.push(
        railEl.animate(
          [{ maxHeight: `${first.height}px` }, { maxHeight: `${last.height}px` }],
          timing,
        ),
      )
    }

    const pushShift = (els: Iterable<HTMLElement>, deltaX: number) => {
      if (Math.abs(deltaX) <= 0.5) return
      for (const el of els) {
        if (typeof el.animate === 'function') {
          anims.push(
            el.animate(
              [
                { transform: `translate3d(${deltaX}px, 0, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              timing,
            ),
          )
        }
      }
    }

    if (first.contentRelLeft !== null && last.contentRelLeft !== null) {
      const contentTargets: HTMLElement[] = []
      if (nodes.threadColEl) contentTargets.push(nodes.threadColEl)
      const gripColEl = nodes.bodyEl?.querySelector<HTMLElement>(
        ':scope > .ks-width-grips > .ks-thread__column',
      )
      if (gripColEl) contentTargets.push(gripColEl)
      const sentBackCardEl = nodes.bodyEl?.querySelector<HTMLElement>(
        ':scope > .ks-sent-back > .ks-sent-back__card',
      )
      if (sentBackCardEl) contentTargets.push(sentBackCardEl)
      const bannerCardEls = nodes.bodyEl?.querySelectorAll<HTMLElement>(
        ':scope > .ks-project-config-banner > .ks-project-config-banner__card',
      )
      if (bannerCardEls) contentTargets.push(...bannerCardEls)
      if (nodes.composerColEl) contentTargets.push(nodes.composerColEl)
      if (nodes.columnScrollerEl) {
        for (const child of nodes.columnScrollerEl.children) {
          if (child instanceof HTMLElement) contentTargets.push(child)
        }
      }
      pushShift(contentTargets, first.contentRelLeft - last.contentRelLeft)
    }

    if (first.scrollerRelLeft !== null && last.scrollerRelLeft !== null) {
      const scrollerTargets: HTMLElement[] = []
      if (nodes.scrollerBtnEl) scrollerTargets.push(nodes.scrollerBtnEl)
      const olderSpinnerEl = nodes.threadEl?.querySelector<HTMLElement>(
        ':scope > .ks-older-loading > .ks-older-loading__spinner',
      )
      if (olderSpinnerEl) scrollerTargets.push(olderSpinnerEl)
      pushShift(scrollerTargets, first.scrollerRelLeft - last.scrollerRelLeft)
    }

    const findEl = nodes.findEl
    if (
      findEl &&
      typeof findEl.animate === 'function' &&
      first.findRelLeft !== null &&
      last.findRelLeft !== null
    ) {
      const findDeltaX = first.findRelLeft - last.findRelLeft
      if (Math.abs(findDeltaX) > 0.5) {
        anims.push(
          findEl.animate([{ translate: `${findDeltaX}px 0` }, { translate: '0 0' }], timing),
        )
      }
    }

    if (anims.length > 0) {
      stage.dataset.boardOverlayTransition = overlayActive ? 'enter' : 'leave'
      overlayAnimsRef.current = anims
      anims[0]!.onfinish = () => {
        if (overlayAnimsRef.current === anims) {
          overlayAnimsRef.current = []
          delete stage.dataset.boardOverlayTransition
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measureOverlayMetrics reads live DOM for the current stage state
  }, [enabled, panel, layoutFloatingBoard, overlayFloatingBoard, boardGlide])

  return (
    <div
      ref={stageRef}
      className="ks-session-stage relative flex min-h-0 flex-1"
      data-floating-board={layoutFloatingBoard ? 'true' : undefined}
      data-board-overlay={overlayFloatingBoard && mountFloatingBoard ? 'true' : undefined}
      data-board-glide={boardGlide ? 'true' : undefined}
      style={{ '--kb-scrollbar-gutter': `${gutter}px` } as CSSProperties}
    >
      {children}
      {mountFloatingBoard && (
        <PartBoundary>
          <FloatingBoardRail
            sessionId={panel}
            projectPath={projectPath}
            overlay={overlayFloatingBoard}
          />
        </PartBoundary>
      )}
    </div>
  )
}

/** Locates only the direct stage-shell descendants needed for glide transitions. */
function queryStageGlideNodes(stage: HTMLElement, composerGutterEl: HTMLElement | null) {
  const mainEl = stage.querySelector<HTMLElement>(':scope > .ks-session-stage__main')
  const bodyEl = mainEl?.querySelector<HTMLElement>(':scope > .ks-session-stage__body') ?? null
  const threadEl = bodyEl?.querySelector<HTMLElement>(':scope > .ks-thread') ?? null
  const railEl = stage.querySelector<HTMLElement>(':scope > .kb-floating-rail')
  const cardEls = railEl
    ? [
        ...railEl.querySelectorAll<HTMLElement>(
          ':scope > .kb-floating-scroll > .kb-float-stack > .kb-project-card, :scope > .kb-floating-scroll > .kb-float-stack > .kb-float-sections > .kb-rail-slot',
        ),
      ]
    : []
  const composerColEl =
    composerGutterEl?.querySelector<HTMLElement>(
      ':scope > .ks-composer-gutter__inner > .ks-composer-column',
    ) ?? null
  const slotEl =
    threadEl?.querySelector<HTMLElement>(
      ':scope > [data-slot="message-scroller-viewport"] > .ks-thread__slot',
    ) ?? null
  const threadColEl = slotEl?.querySelector<HTMLElement>(':scope > .ks-thread__column') ?? null
  const columnScrollerEl =
    bodyEl?.querySelector<HTMLElement>(':scope > .ks-column-scroller') ?? null
  const startEl = columnScrollerEl?.querySelector<HTMLElement>(':scope > .ui-as-start') ?? null
  const scrollerBtnEl =
    threadEl?.querySelector<HTMLElement>(
      ':scope > [data-slot="message-scroller-button"], :scope > .ks-jump',
    ) ?? null
  const findEl = threadEl?.querySelector<HTMLElement>(':scope > .ks-find') ?? null
  return {
    bodyEl,
    threadEl,
    railEl,
    cardEls,
    composerColEl,
    slotEl,
    threadColEl,
    columnScrollerEl,
    startEl,
    scrollerBtnEl,
    findEl,
  }
}

/**
 * Tracks floating board glide enter/exit state while keeping the rail mounted during close glide.
 * Snaps directly when switching panels, toggling floating eligibility, crossing the narrow-stage
 * overlay threshold, or running with reduced motion enabled.
 */
function useFloatingBoardGlide(
  panel: string,
  open: boolean,
  available: boolean,
  overlay: boolean,
  naturalEndRef?: RefObject<boolean>,
) {
  const [state, setState] = useState(() =>
    initialFloatingBoardGlideState(panel, open, available, overlay),
  )
  const next = nextFloatingBoardGlideState(state, {
    sessionId: panel,
    open,
    available,
    overlay,
    reducedMotion: prefersReducedMotion(),
  })
  if (next !== state) setState(next)
  useEffect(() => {
    if (!next.glide) return
    const timer = setTimeout(() => {
      if (naturalEndRef) naturalEndRef.current = true
      setState((current) => finishFloatingBoardGlideState(current))
    }, FLOATING_BOARD_GLIDE_MS)
    return () => clearTimeout(timer)
  }, [next.glide, naturalEndRef])
  return next
}
