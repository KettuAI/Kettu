import type { Transition } from 'motion/react'

/** How the label and the pill come in and morph between states. */
export const CONTROL_EASE: Transition = { duration: 0.32, ease: [0.22, 1, 0.36, 1] }

/** How they leave when the turn ends. */
export const CONTROL_LEAVE_EASE: Transition = { duration: 0.26, ease: [0.4, 0, 1, 1] }

/**
 * Checks reduced motion from DOM attributes, OS media query, and active theme CSS tokens
 * without importing the full app settings store or i18n bundle.
 */
export function prefersReducedMotionDom(): boolean {
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    if (root?.dataset?.reduceMotion === 'always') return true
    if (
      typeof getComputedStyle === 'function' &&
      getComputedStyle(root).getPropertyValue('--motion-none').trim() === 'on'
    ) {
      return true
    }
  }
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}
