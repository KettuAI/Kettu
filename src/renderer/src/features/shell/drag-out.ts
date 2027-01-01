import { useEffect, useRef } from 'react'
import type { DragEndEvent } from '@dnd-kit/react'
import type { TabOutline, TabWindowKind } from '@shared/tab-window'
import { normalizeCssColor } from '@renderer/lib/css-color'
import { i18n } from '@renderer/lib/i18n'
import type { TabKind } from '@renderer/stores/surface-tabs'
import { popOutKind, popOutTab } from './pop-out'

/** Where a tab being dragged is from, and what it is. */
interface Dragged {
  panel: string
  projectPath: string | null
  kind: TabKind
  id: string
  name: string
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
 * A tab dragged out of the window opens one of its own where it is let go. `start` is given each
 * tab that is picked up; `end` says whether the drag ended that way.
 */
export function useDragOut() {
  const held = useRef<{ tab: Dragged; kind: TabWindowKind; release: () => void } | null>(null)
  useEffect(() => () => held.current?.release(), [])

  const start = (tab: Dragged | null) => {
    held.current?.release()
    const kind = tab && popOutKind(tab.panel, tab.kind, tab.id)
    if (!tab || !kind) return
    let out = false
    const show = (next: boolean) => {
      if (next === out) return
      out = next
      window.kettu.tabWindows?.outline(next ? outlineOf(kind, tab.name) : null)
    }
    const follow = (event: PointerEvent) => show(outside(event))
    window.addEventListener('pointermove', follow, true)
    held.current = {
      tab,
      kind,
      release: () => {
        window.removeEventListener('pointermove', follow, true)
        show(false)
        held.current = null
      },
    }
  }

  const end = ({ canceled, nativeEvent }: DragEndEvent): boolean => {
    const dragged = held.current
    if (!dragged) return false
    dragged.release()
    if (canceled || !(nativeEvent instanceof PointerEvent) || !outside(nativeEvent)) return false
    const { tab, kind } = dragged
    popOutTab(tab, kind, tab.id, { x: nativeEvent.screenX, y: nativeEvent.screenY })
    return true
  }

  return { start, end }
}
