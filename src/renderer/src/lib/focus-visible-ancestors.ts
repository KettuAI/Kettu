// Tracks keyboard `:focus-visible` ancestry with explicit `data-*` attributes so hot containers
// (sidebar rows, tabs, git rows, composer attachments, input groups, and `focus-ring-within`)
// avoid `:has(:focus-visible)` style-invalidation scans across large subtrees.

const FOCUS_VISIBLE_CONTAINERS = [
  '.focus-ring-within',
  '.ui-as-chat-row',
  '.ui-as-chat-folder-row',
  '.kettu-bot-row',
  '.kettu-bot-subchat-row',
  '.kettu-bots-head',
  '.kettu-pg-head-row',
  '.kettu-pinned-head',
  '.kettu-pins-label',
  '.kettu-projects-label',
  '.kettu-host-row',
  '.kettu-ab-view__head',
  '.kp-stab',
  '.kp-ftab',
  '.kg-row',
  '.ks-comments__row',
  '.ks-stash-item',
  "[data-attachment-tile='image']",
].join(', ')

let installed = false

function matchesFocusVisible(el: Element | null): el is Element {
  if (!el || !el.isConnected) return false
  try {
    return el.matches(':focus-visible')
  } catch {
    return false
  }
}

/**
 * Installs a single document-level focus tracker that maintains `data-focus-visible-within` on
 * matching ancestor containers (plus `data-main-focus-visible` on `.kg-row` and
 * `data-control-focus-visible` on `[data-slot="input-group"]`). Safe to call repeatedly.
 */
export function installFocusVisibleAncestors(): void {
  if (installed || typeof document === 'undefined') return
  installed = true

  let markedWithin = new Set<Element>()
  let markedMainRow: Element | null = null
  let markedInputGroup: Element | null = null

  const clearAux = (): void => {
    if (markedMainRow) {
      markedMainRow.removeAttribute('data-main-focus-visible')
      markedMainRow = null
    }
    if (markedInputGroup) {
      markedInputGroup.removeAttribute('data-control-focus-visible')
      markedInputGroup = null
    }
  }

  const sync = (active: Element | null): void => {
    const next = new Set<Element>()
    let nextMainRow: Element | null = null
    let nextInputGroup: Element | null = null

    if (matchesFocusVisible(active)) {
      if (active.matches('.kg-row__main') && active.parentElement?.matches('.kg-row')) {
        nextMainRow = active.parentElement
      }
      if (active.matches('[data-slot="input-group-control"]')) {
        nextInputGroup = active.closest('[data-slot="input-group"]')
      }
      let cur = active.parentElement
      while (cur) {
        if (cur.matches(FOCUS_VISIBLE_CONTAINERS)) next.add(cur)
        cur = cur.parentElement
      }
    }

    for (const el of markedWithin) {
      if (!next.has(el)) el.removeAttribute('data-focus-visible-within')
    }
    for (const el of next) {
      if (!markedWithin.has(el)) el.setAttribute('data-focus-visible-within', '')
    }
    markedWithin = next

    if (markedMainRow !== nextMainRow) {
      markedMainRow?.removeAttribute('data-main-focus-visible')
      nextMainRow?.setAttribute('data-main-focus-visible', '')
      markedMainRow = nextMainRow
    }
    if (markedInputGroup !== nextInputGroup) {
      markedInputGroup?.removeAttribute('data-control-focus-visible')
      nextInputGroup?.setAttribute('data-control-focus-visible', '')
      markedInputGroup = nextInputGroup
    }
  }

  document.addEventListener(
    'focusin',
    (event) => {
      sync(event.target instanceof Element ? event.target : document.activeElement)
    },
    true,
  )

  document.addEventListener(
    'focusout',
    (event) => {
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null
      if (!next) {
        sync(null)
        return
      }
      // Re-evaluate after focus finishes moving to `relatedTarget`.
      queueMicrotask(() => sync(document.activeElement))
    },
    true,
  )

  document.addEventListener(
    'pointerdown',
    () => {
      if (markedWithin.size === 0 && !markedMainRow && !markedInputGroup) return
      queueMicrotask(() => sync(document.activeElement))
    },
    true,
  )

  window.addEventListener('blur', () => {
    for (const el of markedWithin) el.removeAttribute('data-focus-visible-within')
    markedWithin.clear()
    clearAux()
  })
}
