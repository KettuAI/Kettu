import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  computeCollapseAnchorScrollTop,
  computeCollapseDriftCorrection,
  isStickyHeaderStuck,
  resolveNestedStickyOffset,
  shouldEnableCollapsibleSticky,
  type CollapsibleBlockKind,
} from '@shared/collapsible-sticky'
import { shouldUseInstantDisclosure } from '@shared/thought-disclosure'
import {
  createShellResizeDeferrer,
  type ShellResizeDeferrer,
} from '@renderer/features/shell/shell-resize'

const VIEWPORT_SELECTOR = '[data-slot="message-scroller-viewport"]'
const ITEM_SELECTOR = '[data-slot="message-scroller-item"]'
const STICKY_GROUP_SELECTOR = '.ui-tcc-group[data-open][data-sticky]'

interface RegisteredStickyBlock {
  root: HTMLElement
  header: HTMLElement
  stuck: boolean
  onStuckChange: (stuck: boolean) => void
}

interface ViewportStickyRegistry {
  viewport: HTMLElement
  entries: Set<RegisteredStickyBlock>
  frame: number
  resizeObserver: ResizeObserver | null
  resizeDefer: ShellResizeDeferrer | null
  schedule: () => void
  onScroll: () => void
}

const registries = new WeakMap<HTMLElement, ViewportStickyRegistry>()

function isScrollableOverflow(value: string): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay'
}

/** Finds the enclosing thread viewport or nearest vertically scrollable ancestor. */
export function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  if (!element) return null
  const viewport = element.closest<HTMLElement>(VIEWPORT_SELECTOR)
  if (viewport) return viewport
  let current = element.parentElement
  while (current && current !== document.body && current !== document.documentElement) {
    const overflowY = getComputedStyle(current).overflowY
    if (isScrollableOverflow(overflowY)) return current
    current = current.parentElement
  }
  return null
}

/**
 * Returns the vertical sticky clearance (px) occupied by an enclosing expanded sticky
 * `ToolCallGroup` header, or 0 for top-level blocks.
 */
export function getEnclosingStickyGroupOffset(element: HTMLElement | null): number {
  const outerGroup = element?.parentElement?.closest<HTMLElement>(STICKY_GROUP_SELECTOR)
  if (!outerGroup) return 0
  const outerHeader = outerGroup.querySelector<HTMLElement>(':scope > .ui-tcc-group__top')
  if (!outerHeader) return 0
  return resolveNestedStickyOffset(true, outerHeader.offsetHeight)
}

function updateThreadStickyActive(viewport: HTMLElement, active: boolean): void {
  const thread = viewport.closest<HTMLElement>('.ks-thread')
  if (!thread) return
  if (thread.hasAttribute('data-sticky-active') === active) return
  if (active) thread.setAttribute('data-sticky-active', '')
  else thread.removeAttribute('data-sticky-active')
}

function runRegistryCheck(registry: ViewportStickyRegistry): void {
  registry.frame = 0
  const { viewport, entries } = registry
  if (entries.size === 0 || !viewport.isConnected) {
    updateThreadStickyActive(viewport, false)
    return
  }
  // Phase 1: batch all layout reads across registered sticky blocks before any writes.
  const viewportTop = viewport.getBoundingClientRect().top
  let stuckCount = 0
  const changes: [RegisteredStickyBlock, boolean][] = []
  for (const entry of entries) {
    if (!entry.root.isConnected || !entry.header.isConnected) continue
    const rect = entry.root.getBoundingClientRect()
    const headerHeight = entry.header.offsetHeight
    const stickyTopOffset = getEnclosingStickyGroupOffset(entry.root)
    const nextStuck = isStickyHeaderStuck({
      blockTop: rect.top,
      blockBottom: rect.bottom,
      viewportTop,
      stickyTopOffset,
      headerHeight,
    })
    if (nextStuck) stuckCount++
    if (nextStuck !== entry.stuck) {
      entry.stuck = nextStuck
      changes.push([entry, nextStuck])
    }
  }
  // Phase 2: apply state and attribute writes together.
  for (const [entry, nextStuck] of changes) {
    entry.onStuckChange(nextStuck)
  }
  updateThreadStickyActive(viewport, stuckCount > 0)
}

function getOrCreateRegistry(viewport: HTMLElement): ViewportStickyRegistry {
  const registry = registries.get(viewport)
  if (registry) return registry

  const created: ViewportStickyRegistry = {
    viewport,
    entries: new Set(),
    frame: 0,
    resizeObserver: null,
    resizeDefer: null,
    schedule: () => {
      if (created.frame !== 0) return
      created.frame = requestAnimationFrame(() => runRegistryCheck(created))
    },
    onScroll: () => created.schedule(),
  }
  registries.set(viewport, created)
  return created
}

function registerStickyBlock(viewport: HTMLElement, entry: RegisteredStickyBlock): () => void {
  const registry = getOrCreateRegistry(viewport)
  const wasEmpty = registry.entries.size === 0
  registry.entries.add(entry)

  if (wasEmpty) {
    viewport.addEventListener('scroll', registry.onScroll, { passive: true })
    if (typeof ResizeObserver !== 'undefined') {
      const resizeDefer = createShellResizeDeferrer(viewport, () => registry.schedule())
      registry.resizeDefer = resizeDefer
      registry.resizeObserver = new ResizeObserver(() => {
        if (resizeDefer.defer()) return
        registry.schedule()
      })
      registry.resizeObserver.observe(viewport)
    }
  }
  registry.schedule()

  return () => {
    registry.entries.delete(entry)
    if (registry.entries.size === 0) {
      viewport.removeEventListener('scroll', registry.onScroll)
      registry.resizeDefer?.dispose()
      registry.resizeDefer = null
      registry.resizeObserver?.disconnect()
      registry.resizeObserver = null
      if (registry.frame !== 0) {
        cancelAnimationFrame(registry.frame)
        registry.frame = 0
      }
      updateThreadStickyActive(viewport, false)
    } else {
      registry.schedule()
    }
  }
}

function scheduleViewportStickyCheck(viewport: HTMLElement | null): void {
  if (!viewport) return
  const registry = registries.get(viewport)
  registry?.schedule()
}

function jumpScrollTop(viewport: HTMLElement, top: number): void {
  if (typeof viewport.scrollTo === 'function') {
    viewport.scrollTo({ top, behavior: 'instant' })
  } else {
    viewport.scrollTop = top
  }
}

/**
 * Anchors the scroll container back to `root`'s top when the user collapses an expanded block
 * whose top has scrolled above the visible sticky clearance. Returns a cancel callback for unmount
 * or subsequent interactions.
 */
export function anchorBeforeCollapse(root: HTMLElement | null): () => void {
  if (!root) return () => {}
  const viewport = findScrollContainer(root)
  if (!viewport) return () => {}

  const stickyTopOffset = getEnclosingStickyGroupOffset(root)
  const viewportRect = viewport.getBoundingClientRect()
  const blockRect = root.getBoundingClientRect()
  const target = computeCollapseAnchorScrollTop({
    blockTop: blockRect.top,
    viewportTop: viewportRect.top,
    viewportHeight: viewport.clientHeight,
    scrollTop: viewport.scrollTop,
    stickyTopOffset,
  })
  if (target === null) return () => {}

  // Let MessageScroller yield auto-follow before shifting scrollTop upward.
  if (typeof WheelEvent === 'function') {
    viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
  }
  jumpScrollTop(viewport, target)

  let cancelled = false
  let frame = 0
  let passes = 0

  const onPointerDown = (event: PointerEvent): void => {
    if (event.target === viewport) cancel()
  }

  const cancel = (): void => {
    if (cancelled) return
    cancelled = true
    if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frame)
      frame = 0
    }
    viewport.removeEventListener('wheel', cancel)
    viewport.removeEventListener('touchstart', cancel)
    viewport.removeEventListener('touchmove', cancel)
    viewport.removeEventListener('pointerdown', onPointerDown)
    viewport.removeEventListener('keydown', cancel)
  }

  const tick = (): void => {
    frame = 0
    if (cancelled || !root.isConnected || !viewport.isConnected) {
      cancel()
      return
    }
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    const corrected = computeCollapseDriftCorrection({
      blockTop: root.getBoundingClientRect().top,
      viewportTop: viewport.getBoundingClientRect().top,
      scrollTop: viewport.scrollTop,
      maxScrollTop,
      stickyTopOffset: getEnclosingStickyGroupOffset(root),
    })
    if (corrected !== null) jumpScrollTop(viewport, corrected)
    passes++
    if (passes < 2) {
      frame = requestAnimationFrame(tick)
    } else {
      cancel()
    }
  }

  viewport.addEventListener('wheel', cancel, { passive: true })
  viewport.addEventListener('touchstart', cancel, { passive: true })
  viewport.addEventListener('touchmove', cancel, { passive: true })
  viewport.addEventListener('pointerdown', onPointerDown, { passive: true })
  viewport.addEventListener('keydown', cancel, { passive: true })
  if (typeof requestAnimationFrame === 'function') {
    frame = requestAnimationFrame(tick)
  }
  return cancel
}

/**
 * Tracks sticky-header eligibility and active stuck state for an expanded `ToolCallGroup` or
 * `ToolCallCard`. Attaches zero observers or scroll listeners while collapsed.
 */
export function useCollapsibleSticky({
  kind,
  open,
  enabled,
  rootRef,
  headerRef,
  contentRef,
}: {
  kind: CollapsibleBlockKind
  open: boolean
  enabled: boolean
  rootRef: RefObject<HTMLDivElement | null>
  headerRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
}): { sticky: boolean; stuck: boolean; large: boolean } {
  const active = open && enabled
  const [measuredSticky, setMeasuredSticky] = useState(false)
  const [cachedSticky, setCachedSticky] = useState(false)
  const [large, setLarge] = useState(false)
  const [stuckState, setStuckState] = useState(false)
  const [prevActive, setPrevActive] = useState(active)
  if (active !== prevActive) {
    setPrevActive(active)
    if (!active) {
      setMeasuredSticky(false)
      setStuckState(false)
    } else if (cachedSticky) {
      // Seed sticky chrome from the last measured open height so re-expanding a tall card
      // avoids a second mid-open render when ResizeObserver confirms the same height.
      setMeasuredSticky(true)
    }
  }
  const stickyRef = useRef(false)
  const largeRef = useRef(false)

  const sticky = active && measuredSticky
  const [prevSticky, setPrevSticky] = useState(sticky)
  if (sticky !== prevSticky) {
    setPrevSticky(sticky)
    if (!sticky) setStuckState(false)
  }
  const stuck = sticky && stuckState

  // Measure the block's inner content (excluding the collapse footer) only while open.
  useLayoutEffect(() => {
    if (!active) {
      stickyRef.current = false
      return
    }
    const root = rootRef.current
    const header = headerRef.current
    const content = contentRef.current
    if (!root || !header || !content || typeof ResizeObserver === 'undefined') return

    const viewport = findScrollContainer(root)
    let observedContentH: number | null = null
    let observedHeaderH: number | null = null
    let observedViewportH: number | undefined = undefined
    let appliedGroupHeadH: number | null = null

    const update = (): void => {
      const contentHeight = observedContentH ?? (content.scrollHeight || content.offsetHeight)
      const viewportHeight =
        observedViewportH !== undefined ? observedViewportH : viewport?.clientHeight
      const next = shouldEnableCollapsibleSticky({
        kind,
        open: true,
        contentHeight,
        viewportHeight,
        previouslyEnabled: stickyRef.current,
      })
      if (next !== stickyRef.current) {
        stickyRef.current = next
        setMeasuredSticky(next)
        setCachedSticky(next)
      }
      const nextLarge = shouldUseInstantDisclosure({
        contentHeight,
        viewportHeight,
        previouslyLarge: largeRef.current,
      })
      if (nextLarge !== largeRef.current) {
        largeRef.current = nextLarge
        setLarge(nextLarge)
      }
      if (kind === 'group') {
        const headerHeight = observedHeaderH ?? Math.round(header.offsetHeight)
        if (headerHeight > 0 && headerHeight !== appliedGroupHeadH) {
          appliedGroupHeadH = headerHeight
          root.style.setProperty('--ui-tcc-group-head-h', `${headerHeight}px`)
        }
      }
      scheduleViewportStickyCheck(viewport)
    }

    const resizeDefer = createShellResizeDeferrer(root, update)
    const ro = new ResizeObserver((entries) => {
      let changed = false
      for (const entry of entries) {
        if (entry.target === content) {
          const nextH = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height)
          if (nextH !== observedContentH) {
            observedContentH = nextH
            changed = true
          }
        } else if (entry.target === header) {
          const nextH = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height)
          if (nextH !== observedHeaderH) {
            observedHeaderH = nextH
            changed = true
          }
        } else if (entry.target === viewport) {
          const nextH = Math.round(entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height)
          if (nextH !== observedViewportH) {
            observedViewportH = nextH
            changed = true
          }
        }
      }
      if (!changed) return
      if (resizeDefer.defer()) return
      update()
    })
    ro.observe(content)
    if (kind === 'group') ro.observe(header)
    if (viewport) ro.observe(viewport)
    return () => {
      resizeDefer.dispose()
      ro.disconnect()
      if (kind === 'group') root.style.removeProperty('--ui-tcc-group-head-h')
    }
  }, [active, kind, rootRef, headerRef, contentRef])

  // Lift content-visibility paint containment on the enclosing virtualized thread item and track
  // active stuck state on the shared viewport registry only while this block is sticky.
  useLayoutEffect(() => {
    if (!sticky) return
    const root = rootRef.current
    const header = headerRef.current
    if (!root || !header) return

    const item = root.closest<HTMLElement>(ITEM_SELECTOR)
    if (item) {
      const count = Number(item.dataset.stickyOpenCount ?? '0') + 1
      item.dataset.stickyOpenCount = String(count)
      item.setAttribute('data-sticky-open', '')
    }

    const viewport = findScrollContainer(root)
    const unregister = viewport
      ? registerStickyBlock(viewport, {
          root,
          header,
          stuck: false,
          onStuckChange: setStuckState,
        })
      : undefined

    return () => {
      unregister?.()
      if (item) {
        const next = Number(item.dataset.stickyOpenCount ?? '1') - 1
        if (next <= 0) {
          delete item.dataset.stickyOpenCount
          item.removeAttribute('data-sticky-open')
        } else {
          item.dataset.stickyOpenCount = String(next)
        }
      }
    }
  }, [sticky, rootRef, headerRef])

  return { sticky, stuck, large }
}
