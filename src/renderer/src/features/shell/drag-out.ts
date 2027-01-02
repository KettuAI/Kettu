import { useEffect, useRef } from 'react'
import type { DragEndEvent } from '@dnd-kit/react'
import type { TabOutline, TabWindowKind } from '@shared/tab-window'
import { normalizeCssColor } from '@renderer/lib/css-color'
import { i18n } from '@renderer/lib/i18n'
import type { TabKind } from '@renderer/stores/surface-tabs'
import { popOutKind, popOutTab } from './pop-out'

/** Where a tab being dragged is from, and what it is. */
export interface Dragged {
  panel: string
  projectPath: string | null
  kind: TabKind
  id: string
  name: string
}

/** A tab that is being dragged, which a window of its own may take. */
export interface HeldTab {
  /** Whether the pointer is where letting go opens that window. */
  out: () => boolean
  /** The drag ended, and with `event` by letting go. True when the tab moved to a window. */
  end: (event: PointerEvent | null) => boolean
}

/** Whether the pointer is outside this window, which hears of it while the button is held. */
function outside({ clientX: x, clientY: y }: PointerEvent): boolean {
  return x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight
}

/** The outline in the theme's own colors. */
function outlineOf(kind: TabWindowKind, name: string): TabOutline {
  const style = getComputedStyle(document.documentElement)
  const color = (token: string) => normalizeCssColor(style.getPropertyValue(token).trim()) ?? ''
  return {
    kind,
    name,
    hint: i18n.t('shell:tabWindow.drop'),
    colors: {
      back: color('--bg-app'),
      edge: color('--border-default'),
      text: color('--text-primary'),
      accent: color('--control-on'),
    },
  }
}

/**
 * Follows a tab from when it is picked up: dragged out of the window, it opens one of its own where
 * it is let go. Null for a tab that stays where it is.
 */
export function holdTab(tab: Dragged): HeldTab | null {
  const kind = popOutKind(tab, tab.kind, tab.id)
  if (!kind) return null
  let out = false
  const show = (next: boolean) => {
    if (next === out) return
    out = next
    window.kettu.tabWindows?.outline(next ? outlineOf(kind, tab.name) : null)
  }
  const follow = (event: PointerEvent) => show(outside(event))
  window.addEventListener('pointermove', follow, true)
  return {
    out: () => out,
    end: (event) => {
      window.removeEventListener('pointermove', follow, true)
      show(false)
      if (!event || !outside(event)) return false
      popOutTab(tab, kind, tab.id, { x: event.screenX, y: event.screenY })
      return true
    },
  }
}

/**
 * `holdTab` for the tabs of a row: `start` is given each one that is picked up, `end` says whether
 * the drag ended in a window.
 */
export function useDragOut() {
  const held = useRef<HeldTab | null>(null)
  const drop = (event: PointerEvent | null): boolean => {
    const tab = held.current
    held.current = null
    return tab?.end(event) ?? false
  }
  useEffect(() => () => void held.current?.end(null), [])
  return {
    start: (tab: Dragged | null) => {
      drop(null)
      held.current = tab && holdTab(tab)
    },
    end: ({ canceled, nativeEvent }: DragEndEvent): boolean =>
      drop(!canceled && nativeEvent instanceof PointerEvent ? nativeEvent : null),
  }
}
