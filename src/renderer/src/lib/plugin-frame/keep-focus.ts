// A page in a frame may call for the keyboard at any time. It gets it when the user goes there, by
// the pointer or with Tab, and never while they type somewhere else: what they type next, a
// password for one, would go to the plugin. Most browsers refuse it by the frame's `allow`; this
// holds in the others, and for the seconds after a click in the page, when they let it.

/** How long the page's word of a click may take to come, once the focus has moved. */
const CLICK_MS = 50
/** Times in `TAKES_MS` a page may take the focus by itself before it is closed. */
const TAKES = 3
const TAKES_MS = 10_000

export interface FocusKeeper {
  /** The user pressed inside the page. */
  pressed(): void
  /** Whether the user went into the page, and nowhere else since. */
  given(): boolean
  stop(): void
}

/**
 * Puts the focus back into the text field it was in whenever `frame` took it by itself, and calls
 * `onTaken` for a page that keeps doing it.
 */
export function keepFocus(frame: HTMLIFrameElement, onTaken: () => void): FocusKeeper {
  let last = document.activeElement
  let given = false
  let tabbed = false
  let takes: number[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  const key = (event: KeyboardEvent): void => {
    given = false
    tabbed = event.key === 'Tab'
  }
  const press = (): void => void (given = tabbed = false)
  const focus = (): void => {
    given = false
    last = document.activeElement
  }
  /** Once the focus has settled, which browsers do before or after they tell of it. */
  const settle = (byTab: boolean): void => {
    if (given || document.activeElement !== frame) return
    if (byTab) return void (given = true)
    if (!(last instanceof HTMLElement) || !last.isConnected) return
    if (!last.matches('input, textarea, [contenteditable]')) return
    last.focus()
    const now = performance.now()
    takes = [...takes.filter((at) => now - at < TAKES_MS), now]
    if (takes.length >= TAKES) onTaken()
  }
  const blur = (): void => {
    clearTimeout(timer)
    timer = setTimeout(settle, CLICK_MS, tabbed)
  }
  window.addEventListener('keydown', key, true)
  window.addEventListener('pointerdown', press, true)
  document.addEventListener('focusin', focus)
  window.addEventListener('blur', blur)
  return {
    pressed: () => void (given = true),
    given: () => given,
    stop: () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointerdown', press, true)
      document.removeEventListener('focusin', focus)
      window.removeEventListener('blur', blur)
    },
  }
}
