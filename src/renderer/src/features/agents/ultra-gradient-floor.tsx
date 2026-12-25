import { useSyncExternalStore } from 'react'
import { GradientFloor } from '@renderer/components/affect/gradient-floor'
import {
  isPageHidden,
  isWindowBlurred,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'
import { usePrefersReducedMotion } from '@renderer/stores/settings'

// Gradient stops come from theme tokens in affect.css (.kettu-ultra-floor).
const ULTRA_STOPS: [string, string, string] = ['currentColor', 'currentColor', 'currentColor']

function subscribeUltraPause(listener: () => void): () => void {
  const unsubVisibility = subscribePageVisibility(listener)
  const unsubBlur = subscribeWindowBlurred(listener)
  let mo: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    mo = new MutationObserver(listener)
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-page-hidden', 'data-window-blurred', 'data-reduce-motion'],
    })
  }
  return () => {
    unsubVisibility()
    unsubBlur()
    mo?.disconnect()
  }
}

function isUltraPaused(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  return (
    isPageHidden() ||
    isWindowBlurred() ||
    root.hasAttribute('data-page-hidden') ||
    root.hasAttribute('data-window-blurred') ||
    root.dataset.reduceMotion === 'always'
  )
}

const getUltraServerPaused = (): boolean => false

export function UltraGradientFloor() {
  const reduced = usePrefersReducedMotion()
  const paused = useSyncExternalStore(subscribeUltraPause, isUltraPaused, getUltraServerPaused)
  return (
    <GradientFloor
      className="kettu-ultra-floor"
      colors={ULTRA_STOPS}
      speed={reduced || paused ? 0 : 4}
    />
  )
}
