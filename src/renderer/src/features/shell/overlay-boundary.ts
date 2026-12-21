import { createContext, useContext } from 'react'

/** 侧边栏打开时，用于约束左侧会话列内浮层的碰撞边界容器（通常为 `.kp-main-col`）。 */
export const OverlayBoundaryContext = createContext<HTMLElement | null>(null)

/** 读取当前所在会话列的浮层碰撞边界元素；未处于分栏会话列或无右侧面板时返回 null。 */
export function useOverlayBoundary(): HTMLElement | null {
  return useContext(OverlayBoundaryContext)
}

/** 预览类浮层的碰撞避让策略：上下不足时自动翻转，左右沿对齐轴平移留在边界内，不切换到左右侧挤压宽度。 */
export const HOVER_COLLISION_AVOIDANCE = {
  side: 'flip',
  align: 'shift',
  fallbackAxisSide: 'none',
} as const

const DESKTOP_HOVER_COLLISION_PADDING = { top: 40, right: 8, bottom: 8, left: 8 } as const

/** 桌面端与网页端通用的悬停预览碰撞内边距，顶部避开窗口控制栏，左右与底部保留 8px 留白。 */
export function hoverCollisionPadding():
  | number
  | {
      readonly top: number
      readonly right: number
      readonly bottom: number
      readonly left: number
    } {
  const desktop =
    typeof window !== 'undefined' &&
    typeof window.kettu === 'object' &&
    window.kettu !== null &&
    window.kettu.client !== 'web'
  return desktop ? DESKTOP_HOVER_COLLISION_PADDING : 8
}

/** 支持从 DOM 元素、Ref 或虚拟锚点对象中提取用于查找最近会话列容器的宿主元素。 */
export interface AnchorElementLike {
  contextElement?: Element | null
}

function elementOfAnchor(anchor: unknown): Element | null {
  if (!anchor || typeof anchor !== 'object') return null
  if ('closest' in anchor && typeof (anchor as Element).closest === 'function') {
    return anchor as Element
  }
  if ('current' in anchor) {
    return elementOfAnchor((anchor as { current?: unknown }).current)
  }
  if ('contextElement' in anchor) {
    return elementOfAnchor((anchor as AnchorElementLike).contextElement)
  }
  return null
}

/**
 * 解析悬停预览的碰撞边界：
 * 1. 若显式传入边界，直接采用；
 * 2. 其次采用来自 SidePanelArea 的会话列上下文容器（仅在右侧面板展开且未最大化时非空）；
 * 3. 兜底根据锚点元素向上查找 `.kp-main-col`，但仅当文档中存在打开的侧边面板时启用。
 */
export function resolveHoverCollisionBoundary(
  explicitBoundary: Element | null | undefined,
  contextBoundary: HTMLElement | null,
  anchor?: unknown,
): Element | undefined {
  if (explicitBoundary) return explicitBoundary
  if (contextBoundary) return contextBoundary
  const element = elementOfAnchor(anchor)
  if (!element) return undefined
  const doc = element.ownerDocument
  if (!doc || !doc.querySelector('[data-side-panel]')) return undefined
  return element.closest('.kp-main-col') ?? undefined
}
