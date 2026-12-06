import { useLayoutEffect, useRef, type RefObject } from 'react'
import { windowFrame } from '@renderer/lib/platform'
import { computeSidebarHeadFit, type SidebarHeadFit } from '@renderer/lib/sidebar-head-fit'
import { useDebugStore } from '@renderer/stores/debug'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { useNarrowWindow } from './narrow'

/** 将侧边栏顶栏的紧凑挡位写入目标节点，仅影响顶栏控件自身而不触发全窗口样式重算。 */
function applyFitAttribute(el: HTMLElement | null, fit: SidebarHeadFit): void {
  if (!el) return
  if (fit) el.dataset.sideFit = fit
  else delete el.dataset.sideFit
}

/**
 * 监听 macOS 侧边栏实际宽度，在较窄时同步为 `.ui-as-corner` 与 `.ui-as-side` 设置 `data-side-fit`，
 * 使顶栏五个图标按钮始终保持在同一行且永不折行；侧边栏收起时自动还原标准间距以精确对齐主区顶栏。
 */
export function useSidebarHeadFit(frame: RefObject<HTMLDivElement | null>): void {
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const drawer = useViewStore((s) => s.sidebarDrawer)
  const peek = useViewStore((s) => s.sidebarPeek !== null)
  const narrow = useNarrowWindow()
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  const debug = useDebugStore((s) => s.status.on)
  const applied = useRef<SidebarHeadFit>(null)

  const active = windowFrame === 'mac' && (narrow ? drawer : !collapsed || peek)

  useLayoutEffect(() => {
    const root = frame.current
    if (!root) return
    const corner = root.querySelector<HTMLElement>('.ui-as-app > .ui-as-corner')
    const side = root.querySelector<HTMLElement>('.ui-as-app > .ui-as-side')
    if (!corner || !side) return

    const sync = (width: number): void => {
      const next = computeSidebarHeadFit({ width, zoom, debug, active })
      if (next === applied.current) return
      applied.current = next
      applyFitAttribute(corner, next)
      applyFitAttribute(side, next)
    }

    if (!active) {
      sync(0)
      return
    }

    sync(side.offsetWidth)
    const observer = new ResizeObserver(([entry]) => {
      const measured = entry?.borderBoxSize?.[0]?.inlineSize ?? side.offsetWidth
      sync(measured)
    })
    observer.observe(side)
    return () => {
      observer.disconnect()
    }
  }, [frame, active, zoom, debug])

  useLayoutEffect(() => {
    const root = frame.current
    return () => {
      if (!root) return
      applyFitAttribute(root.querySelector<HTMLElement>('.ui-as-app > .ui-as-corner'), null)
      applyFitAttribute(root.querySelector<HTMLElement>('.ui-as-app > .ui-as-side'), null)
      applied.current = null
    }
  }, [frame])
}
