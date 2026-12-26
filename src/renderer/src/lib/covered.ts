import { useLayoutEffect, type RefObject } from 'react'

// Settings cover the workbench, which stays drawn under them. Native inert on the workbench would
// say so, but the browser then restyles every element in it, twice per visit and before the first
// frame of each. The dialog already traps Tab and the pointer and hides what is outside it from
// screen readers, so a data-covered attribute, which no style reads, and a guard on the focus and
// the selection do the rest.

/** Whether an element is inert or covered by Settings, so that no key or click is meant for it. */
export function isOutOfReach(el: Element): boolean {
  return el.closest('[inert], [data-covered]') !== null
}

const settingsDialog = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-settings-dialog]')

/**
 * Keeps the focus and the selection out of the covered element: a focus something in it asks for
 * goes back to where it was, and "Select all" selects in Settings alone.
 */
export function useCoverGuard(ref: RefObject<HTMLElement | null>, covered: boolean): void {
  useLayoutEffect(() => {
    const element = ref.current
    if (!covered || !element) return
    let last: HTMLElement | null = null
    const isIn = (): boolean => element.contains(document.activeElement)
    const giveBack = (): void => {
      for (const to of [last, settingsDialog()]) {
        if (to?.isConnected) to.focus({ preventScroll: true })
        if (!isIn()) return
      }
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    }
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.composedPath()[0]
      if (target instanceof Node && element.contains(target)) giveBack()
      else if (target instanceof HTMLElement) last = target
    }
    // A page in a frame that takes the focus tells this document only that the window lost it.
    const onBlur = (): void => {
      if (isIn()) giveBack()
    }
    // Outside a field it starts at the body, and would take in the text of the whole page.
    const onSelectStart = (event: Event): void => {
      if (event.target !== document.body) return
      event.preventDefault()
      const dialog = settingsDialog()
      if (dialog?.querySelector('[data-selectable]')) getSelection()?.selectAllChildren(dialog)
    }
    window.addEventListener('focusin', onFocusIn)
    window.addEventListener('blur', onBlur)
    document.addEventListener('selectstart', onSelectStart)
    return () => {
      window.removeEventListener('focusin', onFocusIn)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('selectstart', onSelectStart)
    }
  }, [ref, covered])
}
