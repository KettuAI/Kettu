import {
  createTopLayerCoordinator,
  type RectBox,
  type TopLayerTier,
} from './protected-surface-core'

export interface DomTopLayerEntry {
  id: string
  element: HTMLElement
  tier: TopLayerTier
  ownerId?: string | null
  /** Moves an already-active entry to the front of its tier when reopening or replacing a request. */
  bringToFront?: boolean
  /** Reports the current viewport box for page-level elevated inline surfaces so toasts avoid them. */
  getRect?: () => RectBox | null
}

function getDeepActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  let active: Element | null = document.activeElement
  while (active && active instanceof HTMLElement && active.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement
  }
  return active instanceof HTMLElement ? active : null
}

function elementContainsNode(container: HTMLElement, target: Node | null): boolean {
  let current: Node | null = target
  while (current) {
    if (current === container) return true
    if (current.parentNode) {
      current = current.parentNode
      continue
    }
    const root = current.getRootNode()
    if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
      current = root.host
      continue
    }
    break
  }
  return false
}

function isPopoverOpen(element: HTMLElement): boolean {
  try {
    return typeof element.matches === 'function' && element.matches(':popover-open')
  } catch {
    return false
  }
}

function showPopoverSafe(element: HTMLElement): void {
  if (!element.isConnected) return
  try {
    if (typeof element.showPopover === 'function' && !isPopoverOpen(element)) {
      element.showPopover()
    }
  } catch {
    // Ignore when already open or in environments without the Popover API.
  }
}

function hidePopoverSafe(element: HTMLElement): void {
  try {
    if (typeof element.hidePopover === 'function' && isPopoverOpen(element)) {
      element.hidePopover()
    }
  } catch {
    // Ignore when already closed or detached.
  }
}

function repromotePopoverPreservingFocus(element: HTMLElement): void {
  const prevFocus = getDeepActiveElement()
  const hadFocus = prevFocus !== null && elementContainsNode(element, prevFocus)
  let selection: {
    start: number | null
    end: number | null
    dir: 'forward' | 'backward' | 'none'
  } | null = null
  if (
    hadFocus &&
    (prevFocus instanceof HTMLInputElement || prevFocus instanceof HTMLTextAreaElement)
  ) {
    try {
      selection = {
        start: prevFocus.selectionStart,
        end: prevFocus.selectionEnd,
        dir: prevFocus.selectionDirection ?? 'none',
      }
    } catch {
      selection = null
    }
  }

  hidePopoverSafe(element)
  showPopoverSafe(element)

  if (hadFocus && prevFocus.isConnected && getDeepActiveElement() !== prevFocus) {
    try {
      prevFocus.focus({ preventScroll: true })
      if (
        selection &&
        selection.start !== null &&
        selection.end !== null &&
        (prevFocus instanceof HTMLInputElement || prevFocus instanceof HTMLTextAreaElement)
      ) {
        prevFocus.setSelectionRange(selection.start, selection.end, selection.dir)
      }
    } catch {
      // Ignore focus restoration failures on non-focusable elements.
    }
  }
}

const registeredEntries = new Map<
  string,
  { element: HTMLElement; tier: TopLayerTier; ownerId: string | null }
>()
const pendingRepromote = new Set<HTMLElement>()
let repromoteQueued = false

function flushRepromotes(): void {
  repromoteQueued = false
  if (pendingRepromote.size === 0) return
  const queued = new Set(pendingRepromote)
  pendingRepromote.clear()
  const ordered = coordinator.orderedIds()
  let repromoting = false
  for (const id of ordered) {
    const entry = registeredEntries.get(id)
    if (!entry) continue
    if (queued.has(entry.element)) repromoting = true
    if (repromoting && entry.element.isConnected && isPopoverOpen(entry.element)) {
      repromotePopoverPreservingFocus(entry.element)
    }
  }
}

function scheduleRepromote(element: HTMLElement): void {
  pendingRepromote.add(element)
  if (repromoteQueued) return
  repromoteQueued = true
  queueMicrotask(flushRepromotes)
}

const coordinator = createTopLayerCoordinator<HTMLElement>({
  isConnected: (el) => el.isConnected,
  isOpen: isPopoverOpen,
  show: (el) => {
    pendingRepromote.delete(el)
    showPopoverSafe(el)
  },
  hide: (el) => {
    pendingRepromote.delete(el)
    hidePopoverSafe(el)
  },
  // Coalesce higher-tier re-promotions within a commit into one pre-paint microtask so multiple
  // activations do not force repeated hidePopover/showPopover layouts.
  repromote: scheduleRepromote,
})

const pageElevatedRects = new Map<string, () => RectBox | null>()
const geometryListeners = new Set<() => void>()
let geometryQueued = false

function notifyGeometryListeners(): void {
  geometryQueued = false
  for (const listener of [...geometryListeners]) listener()
}

export function notifyTopLayerGeometryChange(): void {
  if (geometryListeners.size === 0) return
  if (geometryQueued) return
  geometryQueued = true
  queueMicrotask(notifyGeometryListeners)
}

export function activateTopLayer(entry: DomTopLayerEntry): void {
  const isPageElevated = entry.tier === 'elevated-inline' && !entry.ownerId
  if (isPageElevated && entry.getRect) {
    pageElevatedRects.set(entry.id, entry.getRect)
  } else {
    pageElevatedRects.delete(entry.id)
  }
  const ownerId = entry.ownerId ?? null
  const existing = registeredEntries.get(entry.id)
  if (
    !entry.bringToFront &&
    existing &&
    existing.element === entry.element &&
    existing.tier === entry.tier &&
    existing.ownerId === ownerId &&
    entry.element.isConnected &&
    isPopoverOpen(entry.element) &&
    !repromoteQueued
  ) {
    if (isPageElevated) notifyTopLayerGeometryChange()
    return
  }
  registeredEntries.set(entry.id, { element: entry.element, tier: entry.tier, ownerId })
  coordinator.activate({
    id: entry.id,
    handle: entry.element,
    tier: entry.tier,
    ownerId,
    bringToFront: entry.bringToFront,
  })
  if (isPageElevated) notifyTopLayerGeometryChange()
}

export function deactivateTopLayer(id: string): void {
  const existing = registeredEntries.get(id)
  if (existing) {
    pendingRepromote.delete(existing.element)
    registeredEntries.delete(id)
  }
  const hadElevated = pageElevatedRects.delete(id)
  coordinator.deactivate(id)
  if (hadElevated) notifyTopLayerGeometryChange()
}

export function reconcileTopLayer(): void {
  coordinator.reconcile()
  flushRepromotes()
}

export function getActivePageElevatedRects(): RectBox[] {
  const rects: RectBox[] = []
  for (const [id, readRect] of pageElevatedRects) {
    if (!coordinator.isActive(id)) continue
    const rect = readRect()
    if (rect && rect.width > 0 && rect.height > 0) rects.push(rect)
  }
  return rects
}

export function hasActiveModalTopLayer(excludeId?: string | null): boolean {
  for (const [id, entry] of registeredEntries) {
    if (id === excludeId) continue
    if (entry.tier !== 'modal' && entry.tier !== 'protected-modal') continue
    if (!coordinator.isActive(id)) continue
    if (entry.element.isConnected && isPopoverOpen(entry.element)) return true
  }
  return false
}

/** The tiers with an active entry. */
export function activeTopLayerTiers(): Set<TopLayerTier> {
  const tiers = new Set<TopLayerTier>()
  for (const [id, entry] of registeredEntries) {
    if (coordinator.isActive(id) && entry.element.isConnected) tiers.add(entry.tier)
  }
  return tiers
}

export function subscribeTopLayerChange(listener: () => void): () => void {
  const unsubCoordinator = coordinator.subscribe(listener)
  geometryListeners.add(listener)
  return () => {
    unsubCoordinator()
    geometryListeners.delete(listener)
  }
}

/** Follow ordinary dialogs, but keep the themed hint below trust surfaces. */
export function activateQuitHintLayer(element: HTMLElement): () => void {
  const id = nextTopLayerId('quit-hint')
  const show = () => {
    // Anchor to the highest ordinary modal below the first trust surface.
    let ownerId: string | null = null
    for (const layerId of coordinator.orderedIds()) {
      const tier = registeredEntries.get(layerId)?.tier
      if (tier === 'elevated-inline' || tier === 'protected-modal') break
      if (tier === 'modal') ownerId = layerId
    }
    activateTopLayer({ id, element, tier: 'quit-hint', ownerId })
  }
  show()
  const unsubscribe = subscribeTopLayerChange(show)
  return () => {
    unsubscribe()
    deactivateTopLayer(id)
  }
}

let generatedLayerId = 0

export function nextTopLayerId(prefix: string): string {
  return `${prefix}-${++generatedLayerId}`
}
