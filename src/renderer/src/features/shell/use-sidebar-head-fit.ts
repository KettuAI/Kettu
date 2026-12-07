import { useLayoutEffect, useRef, type RefObject } from 'react'
import { windowFrame } from '@renderer/lib/platform'
import { computeSidebarHeadFit, type SidebarHeadFit } from '@renderer/lib/sidebar-head-fit'
import { useWindowFullScreen } from '@renderer/lib/window-fullscreen'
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
 * 监听 macOS 侧边栏实际宽度，仅在 `.ui-as-side` 上写入 `data-side-fit`，
 * 用于在较窄时收紧或下移右侧操作按钮，避免与左上角控件重叠；
 * 左上角 `.ui-as-corner` 始终维持固定边距与按钮尺寸，确保收起/悬停浮出/展开时零跳动。
 */
export function useSidebarHeadFit(frame: RefObject<HTMLDivElement | null>): void {
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const drawer = useViewStore((s) => s.sidebarDrawer)
  const peek = useViewStore((s) => s.sidebarPeek !== null)
  const narrow = useNarrowWindow()
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  const debug = useDebugStore((s) => s.status.on)
  const fullScreen = useWindowFullScreen()
  const applied = useRef<SidebarHeadFit>(null)

  const active = windowFrame === 'mac' && (narrow ? drawer : !collapsed || peek)

  useLayoutEffect(() => {
    const root = frame.current
    if (!root) return
    const side = root.querySelector<HTMLElement>('.ui-as-app > .ui-as-side')
    if (!side) return

    const sync = (width: number): void => {
      const next = computeSidebarHeadFit({ width, zoom, debug, active, fullScreen })
      if (next === applied.current) return
      applied.current = next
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
  }, [frame, active, zoom, debug, fullScreen])

  useLayoutEffect(() => {
    const root = frame.current
    return () => {
      if (!root) return
      applyFitAttribute(root.querySelector<HTMLElement>('.ui-as-app > .ui-as-side'), null)
      applied.current = null
    }
  }, [frame])
}
