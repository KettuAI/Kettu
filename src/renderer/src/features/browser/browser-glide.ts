import {
  isInGlidingSidePanel,
  observeSidePanelGlide,
} from '@renderer/features/shell/side-panel-glide'

export interface BrowserGlideControllerDeps {
  /** Root element mounted inside the browser pane, used to detect the ancestor glide state. */
  element: Element | null
  /** Reports the current frame bounds to main (called only when settled outside a glide). */
  reportBounds(): void
  /** Shows the native browser view in main. */
  show(): void
  /** Hides the native browser view in main and resets any in-flight freeze state. */
  hide(): void
  /** Re-evaluates overlay coverage once the native view is active. */
  checkCover(): void
}

export interface BrowserGlideController {
  /** Whether the native view is currently shown (not suppressed by an active glide). */
  isShown(): boolean
  /** Re-checks the ancestor glide attribute and reconciles native view visibility and bounds. */
  sync(): void
  /** Stops observing and hides the native view if currently shown. */
  dispose(): void
}

/**
 * Coordinates native WebContentsView visibility and bounds reporting with the right side panel's
 * `[data-glide]` animation. Suppresses `show` and `setBounds` while gliding, hides immediately on
 * close-glide start, and reports final settled bounds before showing when the glide ends.
 */
export function attachBrowserGlideController(
  deps: BrowserGlideControllerDeps,
): BrowserGlideController {
  let shown = false
  let disposed = false

  const sync = (): void => {
    if (disposed) return
    if (isInGlidingSidePanel(deps.element)) {
      if (shown) {
        shown = false
        deps.hide()
      }
      return
    }
    deps.reportBounds()
    if (!shown) {
      shown = true
      deps.show()
    }
    deps.checkCover()
  }

  sync()
  const stopObserving = observeSidePanelGlide(deps.element, sync)

  return {
    isShown: () => shown,
    sync,
    dispose(): void {
      if (disposed) return
      disposed = true
      stopObserving()
      if (shown) {
        shown = false
        deps.hide()
      }
    },
  }
}
