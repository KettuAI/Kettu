import {
  getProtectedOverlayRoots,
  onProtectedOverlayChange,
  queryProtectedOverlayLayers,
} from '@renderer/lib/protected-surface'
import { OVERLAY_LAYER, useOverlayStore } from '@renderer/stores/overlays'

export interface RectLike {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

const OVERLAY_SELECTOR = `[${OVERLAY_LAYER}]`
const POSITION_ATTRS = ['style', 'class', 'data-side', 'data-align', 'data-closed', OVERLAY_LAYER]
const TREE_ATTRS = [OVERLAY_LAYER, 'data-closed']
// Compact inline popup wrappers whose sub-overlays (e.g. More models flyout, a menu submenu,
// DateRangePicker panel) mount without changing useOverlayStore.open.
const COMPACT_OVERLAY_WRAPPERS = ['ui-mdpc', 'ui-pmc', 'ui-drpc'] as const
// Floating UI / Base UI places `transform` on the Positioner wrapping the Popup, and drag overlays
// move a wrapper around the chip. Walk up at most two non-document ancestors to catch both.
const MAX_ANCESTOR_DEPTH = 2

const geometryListeners = new Set<() => void>()

/** Notifies active browser overlay observers after an inline overlay mounts, moves, or unmounts. */
export function notifyOverlayGeometryChange(): void {
  for (const listener of [...geometryListeners]) listener()
}

/** Whether two non-empty rectangles intersect. */
export function rectOverlaps(a: RectLike, b: RectLike): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false
  return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)
}

/**
 * 判断浮层或其 Positioner 包装节点是否处于 Base UI 首次定位前的隐藏态（内联 `opacity: 0`）。
 * Base UI 在测量尺寸阶段会将 Positioner 暂放于 (0, 0) 并设内联 `opacity: 0`，定位完成后移除该内联样式，
 * 由 observeOverlayGeometry 监听 `style` 变更后重新基于真实位置判定是否覆盖浏览器区域。
 */
function isUnpositionedOverlay(overlay: Element, root: ParentNode): boolean {
  let current: Element | null = overlay
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH && current; depth++) {
    if (depth > 0 && isDocumentContainer(current, root)) break
    const style = (current as Partial<HTMLElement>).style
    if (style?.opacity === '0') return true
    current = current.parentElement ?? null
  }
  return false
}

/** Whether any open overlay layer currently overlaps the browser page area. */
export function covers(
  area: Element,
  root: ParentNode | undefined = typeof document === 'undefined' ? undefined : document,
): boolean {
  if (!root) return false
  const bounds = area.getBoundingClientRect()
  if (bounds.width <= 0 || bounds.height <= 0) return false
  const doc = typeof document === 'undefined' ? null : document
  const includeProtected =
    doc !== null ? root === doc || root === doc.body : (root as Partial<Document>).nodeType === 9
  const candidates = includeProtected
    ? [...root.querySelectorAll(OVERLAY_SELECTOR), ...queryProtectedOverlayLayers(OVERLAY_SELECTOR)]
    : [...root.querySelectorAll(OVERLAY_SELECTOR)]
  for (const overlay of candidates) {
    if (overlay.closest('[data-closed]')) continue
    if (isUnpositionedOverlay(overlay, root)) continue
    if (rectOverlaps(overlay.getBoundingClientRect(), bounds)) return true
  }
  return false
}

function isDocumentContainer(node: Element, root: ParentNode): boolean {
  if (node === root) return true
  const owner = node.ownerDocument
  return node === owner?.body || node === owner?.documentElement
}

function collectPositionTargets(overlays: Iterable<Element>, root: ParentNode): Set<Element> {
  const targets = new Set<Element>()
  for (const overlay of overlays) {
    targets.add(overlay)
    let ancestor = overlay.parentElement ?? null
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && ancestor; depth++) {
      if (isDocumentContainer(ancestor, root)) break
      targets.add(ancestor)
      ancestor = ancestor.parentElement ?? null
    }
  }
  return targets
}

function nodeHasOverlay(node: Node): boolean {
  if (node.nodeType !== 1) return false
  const element = node as Element
  return element.hasAttribute(OVERLAY_LAYER) || element.querySelector(OVERLAY_SELECTOR) !== null
}

function isPortalContainer(node: Node): node is Element {
  if (node.nodeType !== 1) return false
  const el = node as Element
  if (el.id === 'root') return false
  const tag = el.tagName
  return tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'LINK'
}

function isCompactOverlayWrapper(element: Element): boolean {
  if (element.id === 'root') return false
  for (const cls of COMPACT_OVERLAY_WRAPPERS) {
    if (element.classList.contains(cls)) return true
  }
  return false
}

function sameNodes<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

export interface ObserveOverlayGeometryOptions {
  root?: ParentNode
  ResizeObserver?: typeof ResizeObserver
  MutationObserver?: typeof MutationObserver
}

/**
 * Watches mounted overlay layers for mounts, unmounts, resizes, and positioner style/attribute
 * updates while at least one overlay is open, invoking `onChange` so the browser pane can re-check
 * whether any overlay overlaps its native WebContentsView.
 */
export function observeOverlayGeometry(
  onChange: () => void,
  options?: ObserveOverlayGeometryOptions,
): () => void {
  const doc = typeof document === 'undefined' ? null : document
  const root = options?.root ?? doc?.body ?? doc?.documentElement ?? null
  if (!root) return () => {}

  const ResizeObserverCtor =
    options?.ResizeObserver ?? (typeof ResizeObserver === 'undefined' ? null : ResizeObserver)
  const MutationObserverCtor =
    options?.MutationObserver ?? (typeof MutationObserver === 'undefined' ? null : MutationObserver)

  let trackedOverlays = new Set<Element>()
  let trackedPositioners = new Set<Element>()
  const observingBodyPortals = Boolean(doc?.body && root === doc.body)
  const includeProtectedOverlays =
    observingBodyPortals ||
    (doc !== null
      ? root === doc || root === doc.documentElement
      : (root as Partial<Document>).nodeType === 9)
  let trackedPortals = new Set<Node>()

  const resizeObserver = ResizeObserverCtor ? new ResizeObserverCtor(() => onChange()) : null
  const positionObserver = MutationObserverCtor ? new MutationObserverCtor(() => onChange()) : null

  const hasRelevantMutation = (mutations: MutationRecord[]): boolean => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') return true
      for (const node of mutation.addedNodes) {
        if (nodeHasOverlay(node)) return true
      }
      for (const node of mutation.removedNodes) {
        if (nodeHasOverlay(node)) return true
      }
    }
    for (const overlay of trackedOverlays) {
      if (!overlay.isConnected) return true
    }
    return false
  }

  let sync = (): void => {}

  const portalObserver = MutationObserverCtor
    ? new MutationObserverCtor((mutations) => {
        if (!hasRelevantMutation(mutations)) return
        sync()
        onChange()
      })
    : null

  const syncPortalContainers = (): void => {
    if (!portalObserver) return
    const rawCandidates = new Set<Node>()
    if (observingBodyPortals && doc?.body) {
      for (const child of doc.body.children) {
        if (isPortalContainer(child)) rawCandidates.add(child)
      }
      // Also observe each active inline overlay (or its compact popup wrapper, never #root/layout
      // containers) so nested sub-overlays such as .ui-mdpc__fly and .ui-pmc__side are caught.
      for (const overlay of trackedOverlays) {
        const parent = overlay.parentElement
        const local =
          parent && !isDocumentContainer(parent, root) && isCompactOverlayWrapper(parent)
            ? parent
            : overlay
        rawCandidates.add(local)
      }
    } else {
      rawCandidates.add(root as Node)
    }
    if (includeProtectedOverlays) {
      for (const protectedRoot of getProtectedOverlayRoots()) {
        rawCandidates.add(protectedRoot as Node)
      }
    }
    const candidateList = [...rawCandidates]
    const nextPortals = new Set<Node>()
    for (const candidate of candidateList) {
      if (
        candidateList.some(
          (other) =>
            other !== candidate &&
            typeof other.contains === 'function' &&
            other.contains(candidate),
        )
      ) {
        continue
      }
      nextPortals.add(candidate)
    }
    if (sameNodes(trackedPortals, nextPortals)) return
    portalObserver.disconnect()
    for (const container of nextPortals) {
      portalObserver.observe(container, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: TREE_ATTRS,
      })
    }
    trackedPortals = nextPortals
  }

  sync = (): void => {
    const nextOverlays = new Set<Element>(root.querySelectorAll(OVERLAY_SELECTOR))
    if (includeProtectedOverlays) {
      for (const overlay of queryProtectedOverlayLayers(OVERLAY_SELECTOR)) {
        nextOverlays.add(overlay)
      }
    }
    if (resizeObserver) {
      for (const prev of trackedOverlays) {
        if (!nextOverlays.has(prev)) resizeObserver.unobserve(prev)
      }
      for (const next of nextOverlays) {
        if (!trackedOverlays.has(next)) resizeObserver.observe(next)
      }
    }
    trackedOverlays = nextOverlays

    if (positionObserver) {
      const nextPositioners = collectPositionTargets(nextOverlays, root)
      if (!sameNodes(trackedPositioners, nextPositioners)) {
        positionObserver.disconnect()
        for (const target of nextPositioners) {
          positionObserver.observe(target, {
            attributes: true,
            attributeFilter: POSITION_ATTRS,
          })
        }
        trackedPositioners = nextPositioners
      }
    }

    syncPortalContainers()
  }

  sync()

  let bodyObserver: MutationObserver | null = null
  if (observingBodyPortals && MutationObserverCtor && doc?.body) {
    bodyObserver = new MutationObserverCtor((mutations) => {
      syncPortalContainers()
      if (!hasRelevantMutation(mutations)) return
      sync()
      onChange()
    })
    bodyObserver.observe(doc.body, { childList: true })
  }

  let commitRaf = 0
  const schedulePostCommitSync = (): void => {
    if (typeof requestAnimationFrame !== 'function') return
    if (commitRaf) cancelAnimationFrame(commitRaf)
    commitRaf = requestAnimationFrame(() => {
      commitRaf = 0
      sync()
      onChange()
    })
  }

  // Inline overlays inside #root register with useOverlayStore; re-sync immediately and after the
  // next frame so overlays committed after synchronous store writes are always picked up.
  let prevOpen = useOverlayStore.getState().open
  const unsubscribeOverlays = observingBodyPortals
    ? useOverlayStore.subscribe((state) => {
        if (state.open === prevOpen) return
        prevOpen = state.open
        sync()
        onChange()
        schedulePostCommitSync()
      })
    : null

  const onGeometryNotify = (): void => {
    sync()
    onChange()
  }
  geometryListeners.add(onGeometryNotify)

  const unsubscribeProtected = onProtectedOverlayChange(() => {
    sync()
    onChange()
  })

  return () => {
    if (commitRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(commitRaf)
      commitRaf = 0
    }
    geometryListeners.delete(onGeometryNotify)
    unsubscribeProtected()
    unsubscribeOverlays?.()
    bodyObserver?.disconnect()
    portalObserver?.disconnect()
    positionObserver?.disconnect()
    resizeObserver?.disconnect()
    trackedOverlays.clear()
    trackedPositioners.clear()
    trackedPortals.clear()
  }
}
