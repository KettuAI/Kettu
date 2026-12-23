import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  attachProtectedShadowMirror,
  collectAncestorClipRects,
  collectSiblingOcclusionRects,
  createProtectedRootElement,
  findScrollableAncestor,
  hideTopLayer,
  isPlaceholderSuppressed,
  registerProtectedSurface,
  showTopLayer,
} from '@renderer/lib/protected-surface'
import {
  PROTECTED_DOCKED_ATTR,
  PROTECTED_ROOT_CLASS,
  PROTECTED_SLOT_FRAME_CLASS,
  PROTECTED_TOP_LAYER_CLASS,
  reconcileElevatedSlotGeometry,
  shouldBringModalToFront,
  SUPPRESSION_OBSERVED_ATTRS,
  type ProtectedSurfaceKind,
  type ProtectedSurfaceScope,
  type RectBox,
} from '@renderer/lib/protected-surface-core'
import {
  activateTopLayer,
  deactivateTopLayer,
  nextTopLayerId,
  notifyTopLayerGeometryChange,
} from '@renderer/lib/top-layer'

import {
  ProtectedHostModeContext,
  ProtectedPortalContext,
  TrustSurfaceContext,
  useProtectedContainer,
  useProtectedHostMode,
} from './protected-surface-context'
import { useIsolatesTrust } from './isolates-trust'
import { useHostModalLayerId } from './top-layer-context'

export {
  ProtectedHostModeContext,
  ProtectedPortalContext,
  useProtectedContainer,
  useProtectedHostMode,
}

export type ProtectedDialogProps =
  | {
      /** Isolates this dialog in a theme-proof top-layer shadow root. */
      protected?: false
      surface?: never
    }
  | {
      /** Isolates this dialog in a theme-proof top-layer shadow root. */
      protected: true
      /** Trust category reported on the isolated shadow host. */
      surface: ProtectedSurfaceKind
    }

export interface ProtectedDialogState {
  open: boolean
  protected: boolean
  surface: ProtectedSurfaceKind
  activationKey?: string | number | null
}

export const ProtectedDialogContext = createContext<ProtectedDialogState | null>(null)

export function useProtectedDialogState(): ProtectedDialogState | null {
  return useContext(ProtectedDialogContext)
}

// Single shared observer that notifies active elevated slots when inert/overlay attributes change.
const suppressionListeners = new Set<() => void>()
let suppressionObserver: MutationObserver | null = null

function subscribeSuppression(listener: () => void): () => void {
  suppressionListeners.add(listener)
  if (
    !suppressionObserver &&
    typeof document !== 'undefined' &&
    typeof MutationObserver !== 'undefined'
  ) {
    suppressionObserver = new MutationObserver(() => {
      for (const cb of [...suppressionListeners]) cb()
    })
    suppressionObserver.observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: [...SUPPRESSION_OBSERVED_ATTRS],
    })
  }
  return () => {
    suppressionListeners.delete(listener)
    if (suppressionListeners.size === 0 && suppressionObserver) {
      suppressionObserver.disconnect()
      suppressionObserver = null
    }
  }
}

function wrapWithScope(scope: ProtectedSurfaceScope, children: ReactNode): ReactNode {
  if (scope === 'thread') return <div className="ks-thread">{children}</div>
  if (scope === 'settings') {
    return (
      <div className="ui-as">
        <div className="kettu-sd">{children}</div>
      </div>
    )
  }
  if (scope === 'device') return <div className="kp-device-ask">{children}</div>
  return children
}

// `:scope` matches no element in a shadow root's own querySelector, so a node an earlier run of an
// effect left in the shadow root is found among its children instead, and reused.
function findShadowChild<T extends HTMLElement>(
  shadowRoot: ShadowRoot,
  className: string,
): T | null {
  for (const child of shadowRoot.children) {
    if (child.classList.contains(className)) return child as T
  }
  return null
}

interface OverlayHostRecord {
  layerId: string
  host: HTMLDivElement
  shadowRoot: ShadowRoot
  topLayer: HTMLDivElement
  rootEl: HTMLDivElement
  cleanupMirror: () => void
  cleanupRegistry: () => void
}

function createOverlayHostRecord(surface: ProtectedSurfaceKind): OverlayHostRecord {
  const layerId = nextTopLayerId('protected-modal')
  const host = document.createElement('div')
  host.setAttribute('data-kettu-protected', 'overlay')
  host.setAttribute('data-protected-surface', surface)
  const shadowRoot = host.attachShadow({ mode: 'open' })
  const topLayer = document.createElement('div')
  topLayer.setAttribute('popover', 'manual')
  topLayer.className = PROTECTED_TOP_LAYER_CLASS
  const rootEl = createProtectedRootElement()
  topLayer.appendChild(rootEl)
  shadowRoot.appendChild(topLayer)
  // Mount as a sibling of <body> so body-level theme CSS (opacity/display/color) cannot touch it.
  document.documentElement.appendChild(host)
  const cleanupMirror = attachProtectedShadowMirror(shadowRoot, 'overlay', rootEl)
  const cleanupRegistry = registerProtectedSurface({
    shadowRoot,
    rootElement: rootEl,
    placeholder: null,
    kind: surface,
    mode: 'overlay',
  })
  return { layerId, host, shadowRoot, topLayer, rootEl, cleanupMirror, cleanupRegistry }
}

function destroyOverlayHostRecord(record: OverlayHostRecord): void {
  deactivateTopLayer(record.layerId)
  hideTopLayer(record.topLayer)
  record.cleanupRegistry()
  record.cleanupMirror()
  record.host.remove()
}

// Manages a top-layer shadow host on documentElement for protected modal dialogs.
export function useProtectedOverlayContainer(
  enabled: boolean,
  open: boolean,
  surface: ProtectedSurfaceKind,
  activationKey?: string | number | null,
): {
  container: HTMLElement | null
  portalProbe: ReactNode
} {
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const [portalMounted, setPortalMounted] = useState(false)
  const recordRef = useRef<OverlayHostRecord | null>(null)
  const prevOpenRef = useRef(false)
  const prevActivationKeyRef = useRef<string | number | null | undefined>(undefined)
  const shouldLive = enabled && (open || portalMounted)

  useLayoutEffect(() => {
    if (!shouldLive || typeof document === 'undefined') {
      prevOpenRef.current = false
      prevActivationKeyRef.current = undefined
      const existing = recordRef.current
      if (existing) {
        destroyOverlayHostRecord(existing)
        recordRef.current = null
      }
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync DOM portal container lifecycle
      setContainer((prev) => (prev === null ? prev : null))
      return
    }

    let record = recordRef.current
    if (!record) {
      record = createOverlayHostRecord(surface)
      recordRef.current = record
      setContainer(record.rootEl)
    } else {
      record.host.setAttribute('data-protected-surface', surface)
    }

    const bringToFront = shouldBringModalToFront(
      open,
      prevOpenRef.current,
      activationKey,
      prevActivationKeyRef.current,
    )
    prevOpenRef.current = open
    prevActivationKeyRef.current = activationKey

    if (open) {
      activateTopLayer({
        id: record.layerId,
        element: record.topLayer,
        tier: 'protected-modal',
        bringToFront,
      })
    }
  }, [shouldLive, open, surface, activationKey])

  useEffect(() => {
    return () => {
      prevOpenRef.current = false
      prevActivationKeyRef.current = undefined
      const existing = recordRef.current
      if (!existing) return
      destroyOverlayHostRecord(existing)
      recordRef.current = null
    }
  }, [])

  const onPortalPresence = useCallback((mounted: boolean) => {
    setPortalMounted(mounted)
  }, [])

  return {
    container: enabled ? container : null,
    portalProbe: enabled ? <PortalPresenceProbe onChange={onPortalPresence} /> : null,
  }
}

function PortalPresenceProbe({ onChange }: { onChange: (mounted: boolean) => void }) {
  useLayoutEffect(() => {
    onChange(true)
    return () => onChange(false)
  }, [onChange])
  return null
}

function canElementScroll(el: HTMLElement, deltaY: number, deltaX: number): boolean {
  const style = getComputedStyle(el)
  if (
    deltaY !== 0 &&
    (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
    el.scrollHeight > el.clientHeight
  ) {
    if (deltaY < 0 && el.scrollTop > 0) return true
    if (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true
  }
  if (
    deltaX !== 0 &&
    (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
    el.scrollWidth > el.clientWidth
  ) {
    if (deltaX < 0 && el.scrollLeft > 0) return true
    if (deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true
  }
  return false
}

function shouldForwardWheel(event: WheelEvent, stopAt: HTMLElement): boolean {
  for (const node of event.composedPath()) {
    if (node === stopAt) break
    if (node instanceof HTMLElement && canElementScroll(node, event.deltaY, event.deltaX)) {
      return false
    }
  }
  return true
}

export interface ProtectedSurfaceProps {
  surface: ProtectedSurfaceKind
  scope?: ProtectedSurfaceScope
  // Promotes the inline surface to the Top Layer anchored to its flow slot while awaiting input.
  elevated?: boolean
  className?: string
  children: ReactNode
}

/** Marks a dialog that asks for trust and that the theme draws; `of` is null for any other. */
export function TrustSurface({
  of,
  children,
}: {
  of: ProtectedSurfaceKind | null
  children: ReactNode
}) {
  return (
    <TrustSurfaceContext value={of}>
      {of ? (
        <div data-kettu-trust={of} className="contents">
          {children}
        </div>
      ) : (
        children
      )}
    </TrustSurfaceContext>
  )
}

// A surface that asks for trust: drawn by the theme like what is around it, or, when the user wants
// that, inside a Shadow Root styled only with the built-in theme.
export function ProtectedSurface({
  surface,
  scope = 'plain',
  elevated = false,
  className,
  children,
}: ProtectedSurfaceProps) {
  const outerProtected = useProtectedContainer()
  const isolates = useIsolatesTrust(surface)
  if (outerProtected) {
    const scoped = wrapWithScope(scope, children)
    return className ? <div className={className}>{scoped}</div> : <>{scoped}</>
  }
  if (!isolates) {
    return (
      <TrustSurfaceContext value={surface}>
        <div data-kettu-trust={surface} className={`kettu-trust ${className ?? ''}`.trim()}>
          {wrapWithScope(scope, children)}
        </div>
      </TrustSurfaceContext>
    )
  }
  if (elevated) {
    return (
      <ElevatedInlineSurface surface={surface} scope={scope} className={className}>
        {children}
      </ElevatedInlineSurface>
    )
  }
  return (
    <InlineShadowSurface surface={surface} scope={scope} className={className}>
      {children}
    </InlineShadowSurface>
  )
}

function InlineShadowSurface({
  surface,
  scope,
  className,
  children,
}: {
  surface: ProtectedSurfaceKind
  scope: ProtectedSurfaceScope
  className?: string
  children: ReactNode
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [rootEl, setRootEl] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const shadowRoot = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    let root = findShadowChild<HTMLDivElement>(shadowRoot, PROTECTED_ROOT_CLASS)
    if (!root) {
      root = createProtectedRootElement()
      shadowRoot.appendChild(root)
    }
    const cleanupMirror = attachProtectedShadowMirror(shadowRoot, 'inline', root)
    const cleanupRegistry = registerProtectedSurface({
      shadowRoot,
      rootElement: root,
      placeholder: host,
      kind: surface,
      mode: 'inline',
    })
    setRootEl(root)
    return () => {
      cleanupRegistry()
      cleanupMirror()
      setRootEl(null)
    }
  }, [surface])

  const content = wrapWithScope(scope, children)
  return (
    <div
      ref={hostRef}
      data-kettu-protected="inline"
      data-protected-surface={surface}
      className={className}
    >
      {rootEl &&
        createPortal(
          <ProtectedPortalContext value={rootEl}>
            <ProtectedHostModeContext value="inline">{content}</ProtectedHostModeContext>
          </ProtectedPortalContext>,
          rootEl,
        )}
    </div>
  )
}

// CSS transition properties that can shift an elevated inline surface's viewport rect (including
// collapsible siblings above the slot), while ignoring unrelated opacity/color/background transitions.
const LAYOUT_TRANSITION_PROPERTIES = new Set([
  'height',
  'max-height',
  'min-height',
  'width',
  'max-width',
  'min-width',
  'grid-template-rows',
  'grid-template-columns',
  'flex-grow',
  'flex-basis',
  'margin',
  'margin-top',
  'margin-bottom',
  'margin-left',
  'margin-right',
  'padding',
  'padding-top',
  'padding-bottom',
  'padding-left',
  'padding-right',
  'top',
  'left',
  'right',
  'bottom',
  'transform',
  'translate',
  'gap',
  'row-gap',
  'column-gap',
])

// Moving a surface between the Top Layer and its slot restarts its CSS animations. Finite ones
// (entry fades and slides) already played, so they jump to their end instead of replaying;
// looping ones keep running.
function finishReplayedAnimations(root: HTMLElement): void {
  if (typeof root.getAnimations !== 'function') return
  for (const animation of root.getAnimations({ subtree: true })) {
    if (!('animationName' in animation)) continue
    if (animation.effect?.getComputedTiming().endTime === Infinity) continue
    try {
      animation.finish()
    } catch {
      // A detached or zero-playback-rate animation cannot finish; it is left as it is.
    }
  }
}

interface ElevatedSurfaceNodes {
  topHost: HTMLDivElement
  topLayer: HTMLDivElement
  root: HTMLDivElement
  frame: HTMLDivElement
  spacer: HTMLDivElement
  syncGeometry: () => void
}

function ElevatedInlineSurface({
  surface,
  scope,
  className,
  children,
}: {
  surface: ProtectedSurfaceKind
  scope: ProtectedSurfaceScope
  className?: string
  children: ReactNode
}) {
  const ownerModalId = useHostModalLayerId()
  const slotHostRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const nodesRef = useRef<ElevatedSurfaceNodes | null>(null)
  const [portalTarget, setPortalTarget] = useState<{
    frame: HTMLDivElement
    root: HTMLDivElement
  } | null>(null)

  useLayoutEffect(() => {
    const slotHost = slotHostRef.current
    if (!slotHost || typeof document === 'undefined') return
    const layerId = nextTopLayerId('protected-elevated')
    // Lift content-visibility on the enclosing virtualized thread item while an elevated approval
    // card is mounted so its flow slot is never skipped before initial scroll placement.
    const scrollerItem = slotHost.closest<HTMLElement>('[data-slot="message-scroller-item"]')
    if (scrollerItem) {
      const count = Number(scrollerItem.dataset.elevatedOpenCount ?? '0') + 1
      scrollerItem.dataset.elevatedOpenCount = String(count)
      scrollerItem.setAttribute('data-elevated-open', '')
    }

    // Shadow root on the flow placeholder blocks theme CSS from hiding or collapsing the slot.
    const slotShadow = slotHost.shadowRoot ?? slotHost.attachShadow({ mode: 'open' })
    let spacer = findShadowChild<HTMLDivElement>(slotShadow, 'kettu-protected-spacer')
    if (!spacer) {
      spacer = document.createElement('div')
      spacer.className = 'kettu-protected-spacer'
      spacer.style.display = 'block'
      spacer.style.width = '100%'
      slotShadow.appendChild(spacer)
    }
    let cleanupSlotMirror = attachProtectedShadowMirror(slotShadow, 'slot', null)

    // Dedicated top-layer shadow host on <html> stays immune to body opacity/display and overlays.
    const topHost = document.createElement('div')
    topHost.setAttribute('data-kettu-protected', 'elevated')
    topHost.setAttribute('data-protected-surface', surface)
    const topShadow = topHost.attachShadow({ mode: 'open' })
    const topLayer = document.createElement('div')
    topLayer.setAttribute('popover', 'manual')
    topLayer.className = PROTECTED_TOP_LAYER_CLASS
    const root = createProtectedRootElement()
    const frame = document.createElement('div')
    frame.className = PROTECTED_SLOT_FRAME_CLASS
    root.appendChild(frame)
    topLayer.appendChild(root)
    topShadow.appendChild(topLayer)
    document.documentElement.appendChild(topHost)

    const cleanupTopMirror = attachProtectedShadowMirror(topShadow, 'overlay', root)
    const cleanupRegistry = registerProtectedSurface({
      shadowRoot: topShadow,
      rootElement: root,
      placeholder: slotHost,
      kind: surface,
      mode: 'inline',
    })

    let visibleRect: RectBox | null = null
    let layerActive = false
    let topLayerShown = false
    let lastFrameWidth = ''
    let lastSpacerHeight = spacer.style.height
    let lastTransform = ''
    let lastClipPath = ''
    let docked = false
    let replayed = false

    const readVisibleRect = (): RectBox | null => visibleRect
    const setVisibleRect = (next: RectBox | null): void => {
      const prev = visibleRect
      visibleRect = next
      if (ownerModalId) return
      const changed =
        (prev === null) !== (next === null) ||
        (prev !== null &&
          next !== null &&
          (Math.abs(prev.left - next.left) >= 1 ||
            Math.abs(prev.top - next.top) >= 1 ||
            Math.abs(prev.right - next.right) >= 1 ||
            Math.abs(prev.bottom - next.bottom) >= 1))
      if (changed) notifyTopLayerGeometryChange()
    }

    const hideElevated = (): void => {
      setVisibleRect(null)
      if (layerActive) {
        layerActive = false
        deactivateTopLayer(layerId)
      }
      if (topLayerShown) {
        topLayerShown = false
        hideTopLayer(topLayer)
      }
    }

    // Under a cover such as Settings, a modal dialog or a closed sidebar, the Top Layer would paint
    // over it, so the surface moves into its flow slot and is covered and dimmed with the rest of
    // the window, instead of leaving a blank gap. The same nodes move, so React keeps its state;
    // the slot's shadow root then carries the built-in styles, as an inline surface's does.
    const dock = (): void => {
      if (docked || !slotHost.isConnected) return
      docked = true
      cleanupSlotMirror()
      cleanupSlotMirror = attachProtectedShadowMirror(slotShadow, 'inline', root)
      spacer.style.display = 'none'
      frame.setAttribute(PROTECTED_DOCKED_ATTR, '')
      frame.style.width = ''
      frame.style.transform = ''
      frame.style.clipPath = ''
      lastFrameWidth = ''
      lastTransform = ''
      lastClipPath = ''
      slotShadow.appendChild(root)
      finishReplayedAnimations(root)
    }

    const undock = (): void => {
      if (!docked) return
      docked = false
      frame.removeAttribute(PROTECTED_DOCKED_ATTR)
      topLayer.appendChild(root)
      spacer.style.display = 'block'
      cleanupSlotMirror()
      cleanupSlotMirror = attachProtectedShadowMirror(slotShadow, 'slot', null)
      replayed = true
    }

    const syncGeometry = (): void => {
      if (isPlaceholderSuppressed(slotHost, ownerModalId)) {
        hideElevated()
        dock()
        return
      }
      undock()
      // Phase 1: perform all DOM layout reads before any style or top-layer writes.
      const rect = slotHost.getBoundingClientRect()
      if (rect.width <= 0) {
        hideElevated()
        return
      }
      const clips = collectAncestorClipRects(slotHost)
      const occlusions = collectSiblingOcclusionRects(slotHost)
      const viewport = { width: window.innerWidth, height: window.innerHeight }
      const content = contentRef.current
      const nextWidthCss = `${rect.width}px`
      let measuredHeight = 0

      // Apply width changes before measuring content height so width drags do not clip for a frame,
      // while still performing zero DOM writes on width-unchanged scroll ticks.
      if (lastFrameWidth !== nextWidthCss) {
        lastFrameWidth = nextWidthCss
        frame.style.width = nextWidthCss
      }

      if (content && topLayerShown) {
        measuredHeight = Math.ceil(content.getBoundingClientRect().height)
        if (measuredHeight <= 0) {
          showTopLayer(topLayer)
          measuredHeight = Math.ceil(content.getBoundingClientRect().height)
        }
      } else if (content) {
        // Measure rendered content before hiding so an initially 0-height spacer never deadlocks.
        showTopLayer(topLayer)
        topLayerShown = true
        measuredHeight = Math.ceil(content.getBoundingClientRect().height)
      }
      if (replayed && topLayerShown) {
        replayed = false
        finishReplayedAnimations(root)
      }

      const toRectBox = (box: DOMRect): RectBox => ({
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      })
      const reconciled = reconcileElevatedSlotGeometry({
        slotRect: toRectBox(rect),
        measuredHeight,
        lastSpacerHeight,
        applySpacerHeight: (heightPx) => {
          spacer.style.height = heightPx
          return toRectBox(slotHost.getBoundingClientRect())
        },
        clips,
        viewport,
        occlusions,
      })
      lastSpacerHeight = reconciled.spacerHeight
      if (!reconciled.geometry.visible) {
        hideElevated()
        return
      }
      setVisibleRect(reconciled.visibleRect)

      // Phase 2: apply DOM writes only when values changed.
      if (!layerActive) {
        layerActive = true
        topLayerShown = true
        activateTopLayer({
          id: layerId,
          element: topLayer,
          tier: 'elevated-inline',
          ownerId: ownerModalId,
          getRect: readVisibleRect,
        })
      }
      const nextTransform = `translate3d(${reconciled.geometry.left}px, ${reconciled.geometry.top}px, 0)`
      if (lastTransform !== nextTransform) {
        lastTransform = nextTransform
        frame.style.transform = nextTransform
      }
      if (lastClipPath !== reconciled.geometry.clipPath) {
        lastClipPath = reconciled.geometry.clipPath
        frame.style.clipPath = reconciled.geometry.clipPath
      }
    }

    const onWheel = (event: WheelEvent): void => {
      // Docked in its slot, the wheel already scrolls the surface's own ancestors.
      if (docked || !shouldForwardWheel(event, frame)) return
      const scroller = findScrollableAncestor(slotHost)
      if (!scroller) return
      scroller.scrollBy({ top: event.deltaY, left: event.deltaX, behavior: 'instant' })
      syncGeometry()
    }

    // Track short ancestor enter transitions (such as Settings opening) without idling forever.
    let settleRaf = 0
    let settleUntil = 0
    const pumpSettle = (now: number): void => {
      syncGeometry()
      if (now < settleUntil) {
        settleRaf = requestAnimationFrame(pumpSettle)
      } else {
        settleRaf = 0
      }
    }
    const startSettle = (ms = 260): void => {
      settleUntil = performance.now() + ms
      if (!settleRaf) settleRaf = requestAnimationFrame(pumpSettle)
    }

    const isSlotAncestor = (target: EventTarget | null): boolean =>
      target instanceof Node && (target === slotHost || target.contains(slotHost))

    const onScroll = (event: Event): void => {
      if (event.target !== document && event.target !== window && !isSlotAncestor(event.target)) {
        return
      }
      syncGeometry()
    }

    const onTransitionRun = (event: TransitionEvent): void => {
      if (!LAYOUT_TRANSITION_PROPERTIES.has(event.propertyName)) return
      startSettle(260)
    }

    const onTransitionEnd = (event: TransitionEvent): void => {
      if (!LAYOUT_TRANSITION_PROPERTIES.has(event.propertyName)) return
      syncGeometry()
    }

    const isRelevantAnimationTarget = (target: EventTarget | null): boolean => {
      if (isSlotAncestor(target)) return true
      return (
        target instanceof Element &&
        target.matches('.ui-as-app[data-peek] > .ui-as-side') &&
        slotHost.closest('.ui-as-app[data-peek] > .ui-as-main') !== null
      )
    }

    const onAnimationStart = (event: AnimationEvent): void => {
      if (!isRelevantAnimationTarget(event.target)) return
      startSettle(260)
    }

    const onAnimationEnd = (event: AnimationEvent): void => {
      if (!isRelevantAnimationTarget(event.target)) return
      syncGeometry()
    }

    frame.addEventListener('wheel', onWheel, { passive: true })
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', syncGeometry, { passive: true })
    window.addEventListener('transitionrun', onTransitionRun, { capture: true, passive: true })
    window.addEventListener('transitionend', onTransitionEnd, { capture: true, passive: true })
    window.addEventListener('animationstart', onAnimationStart, { capture: true, passive: true })
    window.addEventListener('animationend', onAnimationEnd, { capture: true, passive: true })
    const unsubscribeSuppression = subscribeSuppression(() => {
      syncGeometry()
      startSettle(220)
    })

    // The slot can move without changing size, when something beside it mounts or grows. That
    // resizes a box around it, so its ancestors are watched too.
    const slotObserver = new ResizeObserver(syncGeometry)
    for (
      let box: HTMLElement | null = slotHost;
      box && box !== document.body;
      box = box.parentElement
    ) {
      slotObserver.observe(box)
    }

    nodesRef.current = { topHost, topLayer, root, frame, spacer, syncGeometry }
    setPortalTarget({ frame, root })
    startSettle(260)

    return () => {
      if (settleRaf) cancelAnimationFrame(settleRaf)
      frame.removeEventListener('wheel', onWheel)
      window.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('resize', syncGeometry)
      window.removeEventListener('transitionrun', onTransitionRun, { capture: true })
      window.removeEventListener('transitionend', onTransitionEnd, { capture: true })
      window.removeEventListener('animationstart', onAnimationStart, { capture: true })
      window.removeEventListener('animationend', onAnimationEnd, { capture: true })
      unsubscribeSuppression()
      slotObserver.disconnect()
      nodesRef.current = null
      hideElevated()
      if (docked) {
        // The slot's shadow root outlives this effect when only its surface kind changes.
        root.remove()
        spacer.style.display = 'block'
      }
      deactivateTopLayer(layerId)
      hideTopLayer(topLayer)
      cleanupRegistry()
      cleanupTopMirror()
      cleanupSlotMirror()
      topHost.remove()
      if (scrollerItem) {
        const next = Number(scrollerItem.dataset.elevatedOpenCount ?? '1') - 1
        if (next <= 0) {
          delete scrollerItem.dataset.elevatedOpenCount
          scrollerItem.removeAttribute('data-elevated-open')
        } else {
          scrollerItem.dataset.elevatedOpenCount = String(next)
        }
      }
      setPortalTarget(null)
    }
  }, [surface, ownerModalId])

  useLayoutEffect(() => {
    const content = contentRef.current
    const nodes = nodesRef.current
    if (!portalTarget || !content || !nodes) return
    const observer = new ResizeObserver(nodes.syncGeometry)
    observer.observe(content)
    nodes.syncGeometry()
    return () => observer.disconnect()
  }, [portalTarget])

  const content = (
    <div ref={contentRef} className={className}>
      {wrapWithScope(scope, children)}
    </div>
  )

  return (
    <div
      ref={slotHostRef}
      data-kettu-protected="slot"
      data-protected-surface={surface}
      className={className}
    >
      {portalTarget &&
        createPortal(
          <ProtectedPortalContext value={portalTarget.root}>
            <ProtectedHostModeContext value="elevated">{content}</ProtectedHostModeContext>
          </ProtectedPortalContext>,
          portalTarget.frame,
        )}
    </div>
  )
}
