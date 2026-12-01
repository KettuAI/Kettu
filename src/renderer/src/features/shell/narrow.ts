import { useSyncExternalStore } from 'react'

/** Window width below which the persistent sidebar auto-collapses into a drawer. */
export const NARROW_WINDOW_BREAKPOINT = 760

/** Inclusive maximum layout width for the narrow drawer shell (`< 760px`). */
export const NARROW_WINDOW_MAX_WIDTH = NARROW_WINDOW_BREAKPOINT - 1

/** App Shell turns the sidebar into a drawer below 760 px (`<= 759 px`). */
export const NARROW_WINDOW = `(max-width: ${NARROW_WINDOW_MAX_WIDTH}px)`

/** Whether the window is narrow enough that the sidebar is a drawer now, for code outside rendering. */
export function isNarrowWindow(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(NARROW_WINDOW).matches
    : false
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const list = window.matchMedia(NARROW_WINDOW)
  list.addEventListener('change', onChange)
  return () => list.removeEventListener('change', onChange)
}

/** Whether the window is narrow enough that the sidebar is a drawer over the main area. */
export function useNarrowWindow(): boolean {
  return useSyncExternalStore(subscribe, isNarrowWindow, () => false)
}

/**
 * A phone's width, as the `phone` variant in globals.css. Scoped to the web client so narrow
 * desktop windows (640-719 px) keep desktop layouts, sheets and keyboard shortcuts.
 */
export const PHONE_WINDOW = '(max-width: 719px)'

function isWebClient(): boolean {
  return typeof window !== 'undefined' && window.kettu?.client === 'web'
}

/** Whether the web client is at a phone's width now, for code outside rendering. */
export function isPhoneWindow(): boolean {
  return (
    isWebClient() &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(PHONE_WINDOW).matches
  )
}

function subscribePhone(onChange: () => void): () => void {
  if (!isWebClient() || typeof window.matchMedia !== 'function') return () => {}
  const list = window.matchMedia(PHONE_WINDOW)
  list.addEventListener('change', onChange)
  return () => list.removeEventListener('change', onChange)
}

/** Whether the web client is at a phone's width, where each surface is laid out for a phone. */
export function usePhoneWindow(): boolean {
  return useSyncExternalStore(subscribePhone, isPhoneWindow, () => false)
}
