import { useLayoutEffect, useState } from 'react'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { onThemeStyleChange } from '@renderer/lib/theme-style'

/** Fold steps, least needed first; step N sets `data-fold-N` on the tray, which its styles read. */
const FOLDS = 7
const SQUEEZE = FOLDS + 1
const MAX_CACHE_ENTRIES = 64

// Cached fold level per `${width}|${env}|${content}` and last-known hint per `${env}|${content}`.
const exactLevelCache = new Map<string, number>()
const contentHintCache = new Map<string, { width: number; level: number }>()
let lastMeasuredWidth = 0
let lastAppliedLevel = 0

function remember<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function setFoldLevel(tray: HTMLElement, from: number, to: number): void {
  if (from === to) return
  if (to > from) {
    const maxStep = Math.min(to, FOLDS)
    for (let step = from + 1; step <= maxStep; step++) {
      tray.setAttribute(`data-fold-${step}`, '')
    }
    if (to === SQUEEZE) tray.setAttribute('data-squeeze', '')
  } else {
    if (from === SQUEEZE) tray.removeAttribute('data-squeeze')
    const maxStep = Math.min(from, FOLDS)
    for (let step = maxStep; step > to; step--) {
      tray.removeAttribute(`data-fold-${step}`)
    }
  }
}

function appendSubtreeSignature(el: Element, parts: string[]): void {
  parts.push(
    el.tagName,
    typeof el.className === 'string' ? el.className : '',
    el.hasAttribute('data-remote') ? 'R' : '',
    el.hasAttribute('data-alert') ? 'A' : '',
    el.getAttribute('data-level') ?? '',
    el.hasAttribute('hidden') ? 'H' : '',
  )
  for (let node = el.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 3) {
      parts.push(node.nodeValue ?? '')
    } else if (node.nodeType === 1) {
      const child = node as Element
      const tag = child.tagName
      if (tag === 'STYLE') continue
      if (tag === 'svg' || tag === 'SVG') {
        parts.push(
          'SVG',
          child.getAttribute('class') ?? '',
          child.getAttribute('width') ?? '',
          child.getAttribute('height') ?? '',
        )
      } else {
        appendSubtreeSignature(child, parts)
      }
    }
  }
}

function trayContentSignature(tray: HTMLElement): string {
  const parts: string[] = []
  for (let child = tray.firstElementChild; child; child = child.nextElementSibling) {
    if (child.tagName === 'STYLE') continue
    if (child.classList.contains('kettu-tray__error')) {
      parts.push('ERR')
      continue
    }
    parts.push('|')
    appendSubtreeSignature(child, parts)
  }
  return parts.join('\x1f')
}

function trayEnvSignature(): string {
  if (typeof document === 'undefined') return ''
  const root = document.documentElement
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  const fonts = typeof document.fonts !== 'undefined' ? document.fonts.status : ''
  return [
    root.dataset.textSize ?? '',
    root.style.getPropertyValue('--zoom'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-font-ui') ?? '',
    root.getAttribute('data-font-mono') ?? '',
    fonts,
    String(dpr),
  ].join('|')
}

/**
 * Folds the tray's least needed parts one step at a time until the path on the left and the
 * readings on the right fit, then lets the path's names shrink. It follows the content rather than
 * fixed widths, since a remote host or a long branch needs room a short one does not. Returns the
 * ref for the tray.
 */
export function useTrayFold(): (tray: HTMLElement | null) => void {
  const [tray, setTray] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!tray) return
    let currentLevel = 0
    let initialized = false

    const groups = () => tray.querySelectorAll<HTMLElement>(':scope > .kettu-tray__group')
    const fitsWith = (path: HTMLElement | undefined) =>
      (!path || path.scrollWidth <= path.clientWidth + 1) &&
      tray.scrollWidth <= tray.clientWidth + 1

    const fit = () => {
      const envKey = trayEnvSignature()
      const contentKey = trayContentSignature(tray)
      const hintKey = `${envKey}|${contentKey}`

      // Speculatively apply the predicted level before reading clientWidth on initial mount so an
      // exact cache hit resolves in a single layout pass.
      if (!initialized) {
        initialized = true
        const hint = contentHintCache.get(hintKey)
        const predicted =
          hint && (lastMeasuredWidth === 0 || hint.width === lastMeasuredWidth)
            ? hint.level
            : lastAppliedLevel
        setFoldLevel(tray, currentLevel, predicted)
        currentLevel = predicted
      }

      const width = tray.clientWidth
      if (width <= 0) return

      const path = groups()[0]
      const exactKey = `${width}|${hintKey}`
      const cached = exactLevelCache.get(exactKey)

      if (cached !== undefined) {
        setFoldLevel(tray, currentLevel, cached)
        currentLevel = cached
        if (cached === SQUEEZE || fitsWith(path)) {
          lastMeasuredWidth = width
          lastAppliedLevel = cached
          remember(contentHintCache, hintKey, { width, level: cached })
          return
        }
      }

      // Probe up or down from currentLevel; each fold step monotonically reduces required width,
      // so the minimum fitting level is identical to scanning from 0.
      if (currentLevel === SQUEEZE) {
        tray.removeAttribute('data-squeeze')
        currentLevel = FOLDS
      }

      let nextLevel: number
      if (fitsWith(path)) {
        let step = currentLevel
        while (step > 0) {
          tray.removeAttribute(`data-fold-${step}`)
          if (!fitsWith(path)) {
            tray.setAttribute(`data-fold-${step}`, '')
            break
          }
          step -= 1
        }
        nextLevel = step
      } else {
        let step = currentLevel
        let fitted = false
        while (step < FOLDS) {
          step += 1
          tray.setAttribute(`data-fold-${step}`, '')
          if (fitsWith(path)) {
            fitted = true
            break
          }
        }
        if (fitted) {
          nextLevel = step
        } else {
          tray.setAttribute('data-squeeze', '')
          nextLevel = SQUEEZE
        }
      }

      currentLevel = nextLevel
      lastMeasuredWidth = width
      lastAppliedLevel = nextLevel
      remember(exactLevelCache, exactKey, nextLevel)
      remember(contentHintCache, hintKey, { width, level: nextLevel })
    }

    // Folding resizes what is watched, so it waits a frame instead of looping inside the observer,
    // and defers while a shell divider drag is active so the tray settles once on pointer release.
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (resizeDefer.defer()) return
        fit()
      })
    }
    const resizeDefer = createShellResizeDeferrer(tray, schedule)
    const sizes = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      schedule()
    })
    const watch = () => {
      sizes.disconnect()
      sizes.observe(tray)
      for (const group of groups()) for (const item of group.children) sizes.observe(item)
    }
    const items = new MutationObserver(() => {
      watch()
      schedule()
    })
    for (const group of groups()) items.observe(group, { childList: true })
    const unsubTheme = onThemeStyleChange(() => {
      exactLevelCache.clear()
      schedule()
    })
    watch()
    fit()
    return () => {
      cancelAnimationFrame(frame)
      resizeDefer.dispose()
      sizes.disconnect()
      items.disconnect()
      unsubTheme()
    }
  }, [tray])
  return setTray
}
