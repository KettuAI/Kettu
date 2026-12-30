import { useSyncExternalStore } from 'react'

const listeners = new Set<() => void>()
let observer: MutationObserver | null = null

export const isDark = (): boolean =>
  typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'

/** 所有调用方共享同一个根元素 MutationObserver，避免长列表为每张卡片各自创建观察器。 */
function subscribe(onChange: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  listeners.add(onChange)
  if (!observer) {
    observer = new MutationObserver(() => {
      for (const listener of [...listeners]) listener()
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
  }
  return () => {
    listeners.delete(onChange)
    if (listeners.size === 0 && observer) {
      observer.disconnect()
      observer = null
    }
  }
}

/** 当前应用是否处于深色主题，供需要主题布尔值的组件与第三方库使用。 */
export function useDark(): boolean {
  return useSyncExternalStore(subscribe, isDark, isDark)
}
