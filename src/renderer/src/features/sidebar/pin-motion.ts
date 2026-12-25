// Smooth FLIP glide (~320 ms) + landing pulse + off-screen toast for sidebar pin mutations.

import { PinIcon } from '@hugeicons/core-free-icons'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { prefersReducedMotion } from '@renderer/stores/settings'

const GLIDE_DURATION_MS = 320
const LAND_FLASH_MS = 1200
const TRACKED_SELECTOR =
  '[data-pin-key], [data-session-id], [data-task-id], [data-project-row], [data-bot-id], [data-pins]'

interface CapturedRects {
  tops: Map<string, number>
  container: HTMLElement | null
}

function keyOfElement(el: Element): string | null {
  const explicit = el.getAttribute('data-pin-key')
  if (explicit) return explicit
  const sessionId = el.getAttribute('data-session-id')
  if (sessionId) return `session:${sessionId}`
  const taskId = el.getAttribute('data-task-id')
  if (taskId) return `task:${taskId}`
  const projectRow = el.getAttribute('data-project-row')
  if (projectRow) return `project:${projectRow}`
  const botId = el.getAttribute('data-bot-id')
  if (botId) return `bot:${botId}`
  if (el.hasAttribute('data-pins')) return 'section:pins'
  return null
}

function activeSidebarRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLElement>('.kettu-side-list, .kettu-ab-panel')
}

function animatableRowOf(el: Element): HTMLElement | null {
  const row =
    el.closest<HTMLElement>('li.kettu-sort-row, .kettu-side-sortable, .kettu-pg-section') ??
    (el instanceof HTMLElement ? el : null)
  return row
}

/** Captures the current vertical positions of sidebar rows prior to a pin state change. */
export function capturePinPositions(): CapturedRects {
  const container = activeSidebarRoot()
  const tops = new Map<string, number>()
  if (!container) return { tops, container: null }
  for (const el of container.querySelectorAll(TRACKED_SELECTOR)) {
    const key = keyOfElement(el)
    if (!key || tops.has(key)) continue
    const row = animatableRowOf(el)
    if (!row) continue
    const rect = row.getBoundingClientRect()
    if (rect.height > 0) tops.set(key, rect.top)
  }
  return { tops, container }
}

/**
 * Measures an element's final resting rect after subtracting any running FLIP translateY so an
 * off-screen toast decision reflects where the row lands, never mid-glide.
 */
function finalRestingRect(row: HTMLElement): { top: number; bottom: number } {
  const running = typeof row.getAnimations === 'function' ? row.getAnimations() : []
  for (const anim of running) anim.pause()
  const transform = getComputedStyle(row).transform
  let offsetY = 0
  if (transform && transform !== 'none' && typeof DOMMatrix !== 'undefined') {
    offsetY = new DOMMatrix(transform).m42
  }
  const rect = row.getBoundingClientRect()
  for (const anim of running) anim.play()
  return { top: rect.top - offsetY, bottom: rect.bottom - offsetY }
}

function isRowOutOfView(row: HTMLElement | null): boolean {
  if (!row || !row.isConnected) return true
  const scroller =
    row.closest<HTMLElement>('.kettu-ab-view__body, .ui-as-side__nav') ??
    row.closest<HTMLElement>('.ui-as-side')
  if (!scroller) return false
  const bounds = scroller.getBoundingClientRect()
  const final = finalRestingRect(row)
  return final.bottom < bounds.top + 8 || final.top > bounds.bottom - 8
}

function flashLanding(row: HTMLElement): void {
  row.setAttribute('data-pin-land', '')
  setTimeout(() => {
    row.removeAttribute('data-pin-land')
  }, LAND_FLASH_MS)
}

/**
 * Plays a 320 ms FLIP glide on moved sidebar rows (instant under reduced motion), flashes the
 * target row gently where it landed, and shows an Undo toast ONLY when the row's final resting
 * position is outside the visible sidebar scroll viewport.
 */
export function finishPinMotion(params: {
  before: CapturedRects
  targetKey: string
  toastText: string | null
  onUndo?: () => void
  flash?: boolean
}): void {
  const { before, targetKey, toastText, onUndo, flash = true } = params
  if (typeof document === 'undefined' || typeof requestAnimationFrame === 'undefined') return
  // Wait two frames so the host event & React commit settle in the DOM before measuring.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const container = before.container?.isConnected ? before.container : activeSidebarRoot()
      const reduced = prefersReducedMotion()
      let targetRow: HTMLElement | null = null

      if (container) {
        const seen = new Set<HTMLElement>()
        for (const el of container.querySelectorAll(TRACKED_SELECTOR)) {
          const key = keyOfElement(el)
          if (!key) continue
          const row = animatableRowOf(el)
          if (!row || seen.has(row)) continue
          seen.add(row)
          if (key === targetKey) targetRow = row
          if (reduced || typeof row.animate !== 'function') continue
          const from = before.tops.get(key)
          const to = row.getBoundingClientRect().top
          if (from !== undefined && Math.abs(from - to) > 1) {
            row.animate([{ transform: `translateY(${from - to}px)` }, { transform: 'none' }], {
              duration: GLIDE_DURATION_MS,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            })
          }
        }
      }

      if (targetRow && flash && !reduced) {
        flashLanding(targetRow)
      }

      if (toastText && isRowOutOfView(targetRow)) {
        toast(
          toastText,
          onUndo
            ? {
                label: i18n.t('sidebar:row.undo'),
                onClick: onUndo,
              }
            : undefined,
          { icon: PinIcon },
        )
      }
    })
  })
}
