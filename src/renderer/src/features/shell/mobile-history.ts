import { orderedBackLayers, type BackLayer } from '@renderer/stores/back-layers'

/** State key stored in `history.state` to track Kettu's shallow mobile UI layer stack. */
export const MOBILE_HISTORY_STATE_KEY = '__kettuNav'

const PENDING_BACK_TIMEOUT_MS = 800
const MAX_STALE_SKIPS = 20

const DEFAULT_RUN_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

export interface MobileLayer {
  key: string
  dismiss: () => void
}

export interface MobileLayerStackInput {
  narrow: boolean
  phone: boolean
  botSettingsOpen: boolean
  closeBotSettings: () => void
  sidePanelOpen: boolean
  closeSidePanel: () => void
  sidebarDrawer: boolean
  closeSidebarDrawer: () => void
  settings: {
    open: boolean
    section: string | null
    item: string | null
  }
  dismissSettingsItem: () => void
  dismissSettingsSection: () => void
  closeSettings: () => void
  mediaViewerOpen: boolean
  closeMediaViewer: () => void
  backLayers: Readonly<Record<string, BackLayer>>
}

/**
 * Resolves the ordered bottom-to-top UI overlay stack for mobile/narrow web viewports.
 * Returns an empty array outside narrow mode so wide desktop web keeps native browser history untouched.
 */
export function resolveMobileLayerStack(input: MobileLayerStackInput): MobileLayer[] {
  if (!input.narrow) return []

  const stack: MobileLayer[] = []
  if (input.botSettingsOpen) {
    stack.push({ key: 'bot-settings', dismiss: input.closeBotSettings })
  }
  if (input.sidePanelOpen) {
    stack.push({ key: 'side-panel', dismiss: input.closeSidePanel })
  }
  if (input.sidebarDrawer) {
    stack.push({ key: 'sidebar-drawer', dismiss: input.closeSidebarDrawer })
  }
  if (input.settings.open) {
    stack.push({ key: 'settings', dismiss: input.closeSettings })
    if (input.settings.section !== null && input.phone) {
      stack.push({ key: 'settings-section', dismiss: input.dismissSettingsSection })
    }
    if (input.settings.item !== null) {
      stack.push({ key: 'settings-item', dismiss: input.dismissSettingsItem })
    }
  }
  if (input.mediaViewerOpen) {
    stack.push({ key: 'media-viewer', dismiss: input.closeMediaViewer })
  }
  for (const layer of orderedBackLayers(input.backLayers)) {
    stack.push({ key: `overlay:${layer.id}`, dismiss: layer.dismiss })
  }
  return stack
}

export interface HistoryStateMarker {
  runId: string
  depth: number
  key: string | null
}

function readMarker(state: unknown): HistoryStateMarker | null {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null
  const raw = (state as Record<string, unknown>)[MOBILE_HISTORY_STATE_KEY]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { runId, depth, key } = raw as Partial<HistoryStateMarker>
  if (
    typeof runId !== 'string' ||
    typeof depth !== 'number' ||
    !Number.isInteger(depth) ||
    depth < 0
  ) {
    return null
  }
  return { runId, depth, key: typeof key === 'string' ? key : null }
}

function writeMarker(existingState: unknown, marker: HistoryStateMarker): Record<string, unknown> {
  const base =
    existingState && typeof existingState === 'object' && !Array.isArray(existingState)
      ? { ...(existingState as Record<string, unknown>) }
      : {}
  base[MOBILE_HISTORY_STATE_KEY] = marker
  return base
}

export interface HistoryLike {
  readonly state: unknown
  pushState(data: unknown, unused: string, url?: string | URL | null): void
  replaceState(data: unknown, unused: string, url?: string | URL | null): void
  go(delta?: number): void
  back(): void
}

export interface PopStateEventTarget {
  addEventListener(type: 'popstate', listener: (event: PopStateEvent) => void): void
  removeEventListener(type: 'popstate', listener: (event: PopStateEvent) => void): void
}

export interface MobileHistoryControllerDeps {
  history: HistoryLike
  events: PopStateEventTarget
  getLayers: () => readonly MobileLayer[]
  runId?: string
  pendingTimeoutMs?: number
  schedule?: (fn: () => void) => void
}

export interface MobileHistoryController {
  start(): void
  stop(): void
  notify(): void
}

/**
 * Synchronizes the UI overlay stack with shallow `window.history` entries so mobile browser
 * edge-swipe / system back gestures dismiss the topmost overlay layer step-by-step, and UI-driven
 * closes rewind browser history silently without leaving stale forward/back entries.
 */
export function createMobileHistoryController(
  deps: MobileHistoryControllerDeps,
): MobileHistoryController {
  const {
    history,
    events,
    getLayers,
    runId = DEFAULT_RUN_ID,
    pendingTimeoutMs = PENDING_BACK_TIMEOUT_MS,
    schedule = queueMicrotask,
  } = deps

  let active = false
  let committedDepth = 0
  let lastTopKey: string | null = null
  let pendingBackTo: number | null = null
  let reconcileQueued = false
  let staleSkipCount = 0
  let safetyTimer: ReturnType<typeof setTimeout> | undefined

  const clearSafetyTimer = (): void => {
    if (safetyTimer !== undefined) {
      clearTimeout(safetyTimer)
      safetyTimer = undefined
    }
  }

  const dismissTop = (layers: readonly MobileLayer[], count: number): void => {
    for (let i = 0; i < count; i++) {
      layers[layers.length - 1 - i]?.dismiss()
    }
  }

  const reconcile = (): void => {
    if (!active || pendingBackTo !== null) return

    const desired = getLayers()
    const target = desired.length
    const topKey = desired.at(-1)?.key ?? null

    if (target > committedDepth) {
      if (committedDepth === 0 && readMarker(history.state)?.runId !== runId) {
        history.replaceState(writeMarker(history.state, { runId, depth: 0, key: null }), '')
      }
      for (let depth = committedDepth + 1; depth <= target; depth++) {
        const layer = desired[depth - 1]!
        history.pushState(writeMarker(history.state, { runId, depth, key: layer.key }), '')
        committedDepth = depth
      }
      lastTopKey = topKey
      return
    }

    if (target === committedDepth) {
      if (topKey !== lastTopKey) {
        history.replaceState(
          writeMarker(history.state, { runId, depth: committedDepth, key: topKey }),
          '',
        )
        lastTopKey = topKey
      }
      return
    }

    const previousDepth = committedDepth
    const delta = committedDepth - target
    pendingBackTo = target
    lastTopKey = topKey
    clearSafetyTimer()
    safetyTimer = setTimeout(() => {
      if (!active || pendingBackTo === null) return
      pendingBackTo = null
      const marker = readMarker(history.state)
      if (marker?.runId === runId && marker.depth !== previousDepth) {
        committedDepth = marker.depth
        lastTopKey = marker.key
        scheduleReconcile()
        return
      }
      // Browser ignored history.go(-delta) or delayed past timeout: align state without re-issuing go().
      const desiredNow = getLayers()
      const alignedDepth = desiredNow.length
      const alignedKey = desiredNow.at(-1)?.key ?? null
      committedDepth = alignedDepth
      lastTopKey = alignedKey
      if (marker?.runId !== runId || marker.depth !== alignedDepth || marker.key !== alignedKey) {
        history.replaceState(
          writeMarker(history.state, { runId, depth: alignedDepth, key: alignedKey }),
          '',
        )
      }
    }, pendingTimeoutMs)
    history.go(-delta)
  }

  const scheduleReconcile = (): void => {
    if (!active || reconcileQueued) return
    reconcileQueued = true
    schedule(() => {
      reconcileQueued = false
      reconcile()
    })
  }

  const onPopState = (event: PopStateEvent): void => {
    if (!active) return
    const marker = readMarker(event.state)

    if (marker === null || marker.runId !== runId) {
      const wasPending = pendingBackTo !== null
      const hadLayers = committedDepth > 0 || (wasPending && pendingBackTo! > 0)
      pendingBackTo = null
      clearSafetyTimer()
      committedDepth = 0
      lastTopKey = null
      if (hadLayers) {
        const layers = getLayers()
        dismissTop(layers, layers.length)
      }
      if (marker !== null && marker.runId !== runId) {
        if (getLayers().length === 0 && staleSkipCount < MAX_STALE_SKIPS) {
          staleSkipCount += 1
          history.back()
          return
        }
        if (!hadLayers) scheduleReconcile()
      }
      return
    }

    staleSkipCount = 0

    if (pendingBackTo !== null) {
      const expected = pendingBackTo
      pendingBackTo = null
      clearSafetyTimer()
      committedDepth = marker.depth
      lastTopKey = marker.key
      if (marker.depth < expected) {
        const layers = getLayers()
        const extra = Math.max(0, Math.min(layers.length, expected - marker.depth))
        dismissTop(layers, extra)
      }
      scheduleReconcile()
      return
    }

    const previousDepth = committedDepth
    committedDepth = marker.depth
    lastTopKey = marker.key

    if (marker.depth < previousDepth) {
      const layers = getLayers()
      const toDismiss = Math.max(0, Math.min(layers.length, layers.length - marker.depth))
      dismissTop(layers, toDismiss)
      scheduleReconcile()
      return
    }

    if (marker.depth > previousDepth) {
      scheduleReconcile()
    }
  }

  return {
    start() {
      if (active) return
      active = true
      staleSkipCount = 0
      const existing = readMarker(history.state)
      if (existing && existing.runId === runId) {
        committedDepth = existing.depth
        lastTopKey = existing.key
      } else {
        committedDepth = 0
        lastTopKey = null
        history.replaceState(writeMarker(history.state, { runId, depth: 0, key: null }), '')
      }
      events.addEventListener('popstate', onPopState)
      reconcile()
    },
    stop() {
      if (!active) return
      active = false
      pendingBackTo = null
      reconcileQueued = false
      clearSafetyTimer()
      events.removeEventListener('popstate', onPopState)
    },
    notify() {
      scheduleReconcile()
    },
  }
}
