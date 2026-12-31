/** Selector matching an AppShell root while one of its edge resizers is actively dragged. */
export const SHELL_RESIZE_SELECTOR = '.ui-as-app[data-resizing]'

const SHELL_APP_SELECTOR = '.ui-as-app'

interface SharedWatcher {
  observer: MutationObserver
  listeners: Set<(resizing: boolean) => void>
  last: boolean
}

const watchers = new WeakMap<Element, SharedWatcher>()
const activeDrags = new WeakMap<Element, number>()
let cachedAppRoot: Element | null = null

function resolveAppRoot(element: Element | null | undefined): Element | null {
  if (element) {
    return element.closest(SHELL_APP_SELECTOR)
  }
  if (cachedAppRoot?.isConnected) return cachedAppRoot
  if (typeof document === 'undefined') return null
  cachedAppRoot = document.querySelector(SHELL_APP_SELECTOR)
  return cachedAppRoot
}

/**
 * Marks the enclosing `.ui-as-app` root as actively resizing (`data-resizing`) for the duration of
 * a shell or outer panel divider drag and returns an idempotent release function. Reference-counted
 * per shell root so overlapping drags cannot clear `data-resizing` early.
 */
export function beginShellResize(element?: Element | null): () => void {
  const app = resolveAppRoot(element)
  if (!app) return () => {}
  const count = activeDrags.get(app) ?? 0
  activeDrags.set(app, count + 1)
  if (count === 0) {
    app.setAttribute('data-resizing', '')
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const current = activeDrags.get(app) ?? 0
    if (current <= 1) {
      activeDrags.delete(app)
      app.removeAttribute('data-resizing')
    } else {
      activeDrags.set(app, current - 1)
    }
  }
}

/** Whether `element` sits inside (or the document currently has) an actively resizing AppShell. */
export function isShellResizing(element?: Pick<Element, 'closest'> | null): boolean {
  if (element) return element.closest(SHELL_RESIZE_SELECTOR) !== null
  const app = resolveAppRoot(null)
  return app !== null && app.hasAttribute('data-resizing')
}

/**
 * Observes `data-resizing` transitions on the nearest `.ui-as-app` ancestor (or the document's
 * AppShell when `element` is null) using one shared MutationObserver per shell root.
 */
export function observeShellResize(
  element: Element | null | undefined,
  onChange: (resizing: boolean) => void,
): () => void {
  if (typeof MutationObserver === 'undefined') return () => {}
  const app = resolveAppRoot(element)
  if (!app) return () => {}

  let entry = watchers.get(app)
  if (!entry) {
    const listeners = new Set<(resizing: boolean) => void>()
    const state: SharedWatcher = {
      listeners,
      last: app.hasAttribute('data-resizing'),
      observer: new MutationObserver(() => {
        const next = app.hasAttribute('data-resizing')
        if (next === state.last) return
        state.last = next
        for (const listener of [...state.listeners]) {
          listener(next)
        }
      }),
    }
    state.observer.observe(app, { attributes: true, attributeFilter: ['data-resizing'] })
    watchers.set(app, state)
    entry = state
  }

  entry.listeners.add(onChange)
  return () => {
    const current = watchers.get(app)
    if (!current) return
    current.listeners.delete(onChange)
    if (current.listeners.size === 0) {
      current.observer.disconnect()
      watchers.delete(app)
    }
  }
}

export interface ShellResizeDeferrer {
  /**
   * Returns true while the enclosing AppShell is being dragged and marks a pending settle run so
   * `onSettle` runs once when `data-resizing` clears.
   */
  defer(): boolean
  /** Cancels any pending settle run and stops observing the AppShell. */
  dispose(): void
}

/**
 * Defers expensive resize work while `.ui-as-app[data-resizing]` is active and flushes `onSettle`
 * once when the drag finishes if any resize occurred in between. For the conversation, whose long
 * threads are costly to measure and whose text wraps without it. What a pane shows follows the drag
 * instead: it resizes at once, or through `createShellResizeThrottle` where one resize is slow.
 */
export function createShellResizeDeferrer(
  element: Element | null | undefined,
  onSettle: () => void,
): ShellResizeDeferrer {
  let pending = false
  let disposed = false
  const stop = observeShellResize(element, (resizing) => {
    if (disposed || resizing || !pending) return
    pending = false
    onSettle()
  })

  return {
    defer(): boolean {
      if (disposed || !isShellResizing(element)) return false
      pending = true
      return true
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      pending = false
      stop()
    },
  }
}

export interface ShellResizeThrottle {
  /** Returns true while the enclosing AppShell is being dragged, when it takes care of the resize. */
  step(): boolean
  /** Cancels what is still to come and stops observing the AppShell. */
  dispose(): void
}

/** How long the page is left alone after a resize, in multiples of the time that resize took. */
const REST_PER_RESIZE = 3

/**
 * Follows a drag of `.ui-as-app[data-resizing]` with resizes that take long, such as laying out a
 * whole document again: `follow` runs at most every `minGapMs`, less often when it is slow, and
 * `onSettle` once when the drag finishes.
 */
export function createShellResizeThrottle(
  element: Element | null | undefined,
  { minGapMs = 0, follow, onSettle }: { minGapMs?: number; follow(): void; onSettle(): void },
): ShellResizeThrottle {
  let timer: ReturnType<typeof setTimeout> | undefined
  let nextAt = 0
  const run = (): void => {
    timer = undefined
    const start = performance.now()
    follow()
    const end = performance.now()
    nextAt = end + Math.max(minGapMs, (end - start) * REST_PER_RESIZE)
  }
  const cancel = (): void => {
    clearTimeout(timer)
    timer = undefined
  }
  const deferrer = createShellResizeDeferrer(element, () => {
    cancel()
    onSettle()
  })
  return {
    step(): boolean {
      if (!deferrer.defer()) return false
      if (timer !== undefined) return true
      const wait = nextAt - performance.now()
      if (wait <= 0) run()
      else timer = setTimeout(run, wait)
      return true
    },
    dispose(): void {
      cancel()
      deferrer.dispose()
    },
  }
}
