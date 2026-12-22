/** The docked DevTools divider while the user drags it; the panel library marks nothing else. */
const ACTIVE_DEVTOOLS_DIVIDER = '.kp-devtools-handle[data-separator="active"]'

/**
 * Tells whether a divider that moves or resizes the browser page is dragged, at once and on every
 * change: the sidebar, the side panel and the drawers mark an ancestor of `pane` with
 * `data-resizing`, and the DevTools divider inside it marks itself. A drag also counts as over once
 * the window loses focus, since its release may never arrive. Stopping reports the end of a drag
 * still under way.
 */
export function observePageResizeDrag(
  pane: Element,
  onChange: (dragging: boolean) => void,
): () => void {
  let blurred = false
  let last = false
  const update = (): void => {
    const marked =
      pane.closest('[data-resizing]') !== null ||
      pane.querySelector(ACTIVE_DEVTOOLS_DIVIDER) !== null
    if (!marked) blurred = false
    const next = marked && !blurred
    if (next === last) return
    last = next
    onChange(next)
  }
  const onBlur = (): void => {
    blurred = true
    update()
  }
  const observer = new MutationObserver(update)
  for (const selector of ['.ui-as-app', '.kbp-one']) {
    const root = pane.closest(selector)
    if (root) observer.observe(root, { attributes: true, attributeFilter: ['data-resizing'] })
  }
  observer.observe(pane, {
    attributes: true,
    attributeFilter: ['data-separator'],
    subtree: true,
  })
  window.addEventListener('blur', onBlur)
  // Main may still hold a drag from before the window reloaded.
  onChange(false)
  update()
  return () => {
    observer.disconnect()
    window.removeEventListener('blur', onBlur)
    if (last) onChange(false)
  }
}
