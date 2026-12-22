const OPTION = '[role="option"]:not([aria-disabled="true"], [data-disabled])'
const HIGHLIGHTED = '[role="option"][data-highlighted]'
/** What the user does to a list: a change in the same task is theirs, not a live update. */
const ACTIONS = ['keydown', 'input', 'click', 'mousemove', 'pointerout'] as const

/**
 * `useLiveHighlight` for a Base UI combobox's list, which keeps its highlight by place and has no
 * way to set it. The highlight goes back to its row when the rows change while the list shows; when
 * that row left, it goes to the first one and the next Enter chooses nothing. Rows must be keyed by
 * what they are, so that their elements move with them. Returns what stops it.
 */
export function followOption(list: HTMLElement): () => void {
  const view = list.ownerDocument.defaultView ?? window
  const input = (): HTMLInputElement | null =>
    list.id
      ? list.ownerDocument.querySelector<HTMLInputElement>(
          `[role="combobox"][aria-controls="${CSS.escape(list.id)}"]`,
        )
      : null
  let row = list.querySelector<HTMLElement>(HIGHLIGHTED)
  let query = input()?.value
  let acted = false
  let lost = false
  let timer = 0

  // The list highlights the row the pointer moves over. WebKit's still pointer has no movement.
  const move = new MouseEvent('mousemove', { bubbles: true, movementX: 1 })
  const highlight = (option: HTMLElement): void => {
    row = option
    if (!option.hasAttribute('data-highlighted')) option.dispatchEvent(move)
  }

  // The rows change first and the highlight's place after, so a change of either one is looked at.
  const observer = new MutationObserver(() => {
    const now = list.querySelector<HTMLElement>(HIGHLIGHTED)
    const typed = input()?.value
    const live = !acted && typed === query
    query = typed
    if (!live || !row) {
      if (now !== row) lost = false
      row = now
    } else if (list.contains(row)) {
      highlight(row)
    } else {
      lost = true
      row = list.querySelector<HTMLElement>(OPTION)
      if (row) highlight(row)
    }
  })
  observer.observe(list, {
    childList: true,
    subtree: true,
    attributeFilter: ['data-highlighted'],
  })

  const act = (event: Event): void => {
    if (event === move) return
    if (event instanceof view.KeyboardEvent && event.key === 'Enter' && lost) {
      if (event.isComposing || event.keyCode === 229 || event.target !== input()) return
      lost = false
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    acted = true
    view.clearTimeout(timer)
    timer = view.setTimeout(() => {
      acted = false
    })
  }
  for (const name of ACTIONS) view.addEventListener(name, act, true)
  return () => {
    observer.disconnect()
    view.clearTimeout(timer)
    for (const name of ACTIONS) view.removeEventListener(name, act, true)
  }
}
