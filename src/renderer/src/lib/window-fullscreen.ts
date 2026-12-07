import { useSyncExternalStore } from 'react'

let fullScreen = false
const listeners = new Set<() => void>()

/** 读取当前主窗口是否处于 macOS 原生全屏态。 */
export function isWindowFullScreen(): boolean {
  return fullScreen
}

/** 同步主窗口原生全屏态至文档属性与订阅方，供顶栏占位样式与侧栏宽度自适应联动。 */
export function setWindowFullScreen(next: boolean): void {
  const normalized = Boolean(next)
  if (typeof document !== 'undefined') {
    document.documentElement.toggleAttribute('data-fullscreen', normalized)
  }
  if (fullScreen === normalized) return
  fullScreen = normalized
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 订阅主窗口原生全屏态变化（仅 macOS 桌面端在全屏切换时变更）。 */
export function useWindowFullScreen(): boolean {
  return useSyncExternalStore(subscribe, isWindowFullScreen, () => false)
}
