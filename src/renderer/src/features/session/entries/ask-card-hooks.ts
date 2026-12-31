import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react'
import { prefersReducedMotionDom } from '@renderer/components/control/motion'
import { isMac } from '@renderer/lib/platform'
import { rowGlide } from '@renderer/lib/row-glide'

const ITEM_SELECTOR = '[data-slot="message-scroller-item"]'
const VIEWPORT_SELECTOR = '[data-slot="message-scroller-viewport"]'
const STEP_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'

export const glideAskRows = rowGlide(
  '.ks-ask__row:not(.ks-ask__own--only)',
  '[aria-checked="true"], [data-picked], [data-active]',
)

export const glideReviewRows = rowGlide('.ks-ask__row')

/**
 * Lifts paint containment on the enclosing virtualized thread item while a tiled card pins its
 * footer with `position: sticky`, using the same ref-counted attribute as collapsible sticky headers.
 */
export function useStickyThreadItem(active: boolean, cardRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    if (!active) return
    const item = cardRef.current?.closest<HTMLElement>(ITEM_SELECTOR)
    if (!item) return
    const count = Number(item.dataset.stickyOpenCount ?? '0') + 1
    item.dataset.stickyOpenCount = String(count)
    item.setAttribute('data-sticky-open', '')
    return () => {
      const next = Number(item.dataset.stickyOpenCount ?? '1') - 1
      if (next <= 0) {
        delete item.dataset.stickyOpenCount
        item.removeAttribute('data-sticky-open')
      } else {
        item.dataset.stickyOpenCount = String(next)
      }
    }
  }, [active, cardRef])
}

/**
 * Ensures a tall all-at-once question card opens at its first question rather than scrolled to its
 * bottom when the thread was following the end.
 */
export function useRevealTiledStart(active: boolean, cardRef: RefObject<HTMLElement | null>): void {
  const placedRef = useRef(false)
  useEffect(() => {
    if (!active) {
      placedRef.current = false
      return
    }
    if (placedRef.current) return
    let frame = 0
    frame = requestAnimationFrame(() => {
      frame = 0
      const card = cardRef.current
      if (!card) return
      const viewport = card.closest<HTMLElement>(VIEWPORT_SELECTOR)
      if (!viewport) return
      // Leave readers who scrolled up to earlier messages where they are.
      const scrolledUp = viewport.getAttribute('data-scrollable')?.split(' ').includes('end')
      if (scrolledUp) return
      if (card.offsetHeight + 60 < viewport.clientHeight) return
      placedRef.current = true
      if (typeof WheelEvent === 'function') {
        viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
      }
      const delta = card.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 24
      const target = Math.max(0, viewport.scrollTop + delta)
      if (typeof viewport.scrollTo === 'function') {
        viewport.scrollTo({ top: target, behavior: 'instant' })
      } else {
        viewport.scrollTop = target
      }
    })
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
    }
  }, [active, cardRef])
}

/** Smoothly animates clip height and horizontal step glide when moving between questions. */
export function useStepTransition(
  clipRef: RefObject<HTMLDivElement | null>,
  bodyRef: RefObject<HTMLDivElement | null>,
  stepKey: string,
) {
  const pendingRef = useRef<{ dir: number; height: number } | null>(null)

  const capture = (dir: number) => {
    const clip = clipRef.current
    if (!clip || dir === 0) return
    pendingRef.current = { dir, height: clip.offsetHeight }
  }

  useLayoutEffect(() => {
    const pending = pendingRef.current
    if (!pending) return
    pendingRef.current = null
    if (prefersReducedMotionDom()) return
    const clip = clipRef.current
    const body = bodyRef.current
    if (!clip || !body || typeof clip.animate !== 'function') return
    clip.getAnimations().forEach((anim) => anim.cancel())
    body.getAnimations().forEach((anim) => anim.cancel())
    const now = clip.offsetHeight
    if (pending.height > 0 && pending.height !== now) {
      clip.animate([{ height: `${pending.height}px` }, { height: `${now}px` }], {
        duration: 260,
        easing: STEP_EASE,
      })
    }
    body.animate(
      [
        { opacity: 0, transform: `translateX(${pending.dir * 14}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 240, easing: STEP_EASE },
    )
  }, [stepKey, clipRef, bodyRef])

  return capture
}

export interface AskKeyConfig {
  busy: boolean
  all: boolean
  count: number
  step: number
  review: boolean
  optionCount: number
  hasOwn: boolean
  canPrimary: boolean
  cardRef: RefObject<HTMLElement | null>
  onPrimary: () => void
  onPickOption: (index: number) => void
  onGo: (step: number) => void
  onLeaveReview: () => void
  onEditFromReview: (step: number) => void
}

/** Handles keyboard navigation, digit shortcuts, Enter, and Mod+Enter for the shared ask card. */
export function handleAskKeyDown(e: KeyboardEvent, cfg: AskKeyConfig): void {
  if (cfg.busy || e.nativeEvent.isComposing || e.keyCode === 229) return
  const mod = isMac ? e.metaKey : e.ctrlKey
  const otherMod = isMac ? e.ctrlKey : e.metaKey
  if (e.altKey || otherMod) return
  const target = e.target as HTMLElement
  const inField = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'

  if (e.key === 'Enter' && !e.shiftKey) {
    // A held key must not run through the questions and send answers nobody has looked at.
    if (e.repeat) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (mod) {
      if (cfg.canPrimary) {
        e.preventDefault()
        e.stopPropagation()
        cfg.onPrimary()
      }
      return
    }
    if (inField) {
      e.preventDefault()
      e.stopPropagation()
      if (cfg.canPrimary) cfg.onPrimary()
      return
    }
    const ownButton = target.closest(
      '.ks-ask__ghost, .ks-ask__primary, .ks-ask__seg button, [data-review-row], .ks-ask__chip',
    )
    if (ownButton) return
    const row = target.closest<HTMLElement>('.ks-ask__row')
    if (row && row.matches(':focus-visible') && row.getAttribute('aria-checked') !== 'true') {
      return
    }
    if (cfg.canPrimary) {
      e.preventDefault()
      e.stopPropagation()
      cfg.onPrimary()
    }
    return
  }

  if (inField || mod || cfg.all || e.shiftKey) return

  if (e.key === 'ArrowRight' && !cfg.review && cfg.step < cfg.count - 1) {
    e.preventDefault()
    cfg.onGo(cfg.step + 1)
    return
  }
  if (e.key === 'ArrowLeft' && (cfg.review || cfg.step > 0)) {
    e.preventDefault()
    if (cfg.review) cfg.onLeaveReview()
    else cfg.onGo(cfg.step - 1)
    return
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const card = cfg.cardRef.current
    if (!card) return
    const rows = [...card.querySelectorAll<HTMLElement>('.ks-ask__row')]
      .map((el) => (el.tagName === 'LABEL' ? el.querySelector<HTMLElement>('input, textarea') : el))
      .filter((el): el is HTMLElement => el !== null && !el.hasAttribute('disabled'))
    if (rows.length === 0) return
    const current = rows.indexOf(document.activeElement as HTMLElement)
    const next =
      current === -1
        ? e.key === 'ArrowDown'
          ? 0
          : rows.length - 1
        : Math.max(0, Math.min(rows.length - 1, current + (e.key === 'ArrowDown' ? 1 : -1)))
    e.preventDefault()
    rows[next]?.focus()
    return
  }
  if (/^[1-9]$/.test(e.key)) {
    const k = Number(e.key) - 1
    if (cfg.review) {
      if (k < cfg.count) {
        e.preventDefault()
        e.stopPropagation()
        cfg.onEditFromReview(k)
      }
      return
    }
    if (k < cfg.optionCount) {
      e.preventDefault()
      e.stopPropagation()
      cfg.onPickOption(k)
    } else if (k === cfg.optionCount && cfg.hasOwn) {
      e.preventDefault()
      e.stopPropagation()
      cfg.cardRef.current?.querySelector<HTMLElement>('[data-ask-own]')?.focus()
    }
  }
}
