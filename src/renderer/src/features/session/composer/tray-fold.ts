import { useLayoutEffect, useState } from 'react'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { onThemeStyleChange } from '@renderer/lib/theme-style'

/** Fold steps, least needed first; step N sets `data-fold-N` on the tray, which its styles read. */
const FOLDS = 8
const SQUEEZE = FOLDS + 1
const BARE_BRANCH = SQUEEZE + 1
const MIN_BRANCH_NAME_PX = 32
const MAX_CACHE_ENTRIES = 64

interface TrayProfile {
  /** Minimum tray clientWidth (+1 tolerance applied at lookup) required for each level 0..FOLDS. */
  thresholds: number[]
  borderX: number
  padX: number
}

// Cached required-width profile per `${env}|${content}` so resizes pick a fold level by lookup.
const profileCache = new Map<string, TrayProfile>()
// Remembers the last tray width per stable split pane so remounted trays can apply a cached fold
// profile before paint without forcing a synchronous `tray.clientWidth` layout read.
const lastPaneTrayWidth = new WeakMap<Element, number>()
let fontListenerAttached = false

function ensureFontInvalidation(): void {
  if (fontListenerAttached || typeof document === 'undefined' || !document.fonts) return
  fontListenerAttached = true
  document.fonts.addEventListener?.('loadingdone', () => {
    profileCache.clear()
  })
}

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
    if (to >= SQUEEZE && from < SQUEEZE) tray.setAttribute('data-squeeze', '')
    if (to >= BARE_BRANCH && from < BARE_BRANCH) tray.setAttribute('data-branch-bare', '')
  } else {
    if (from >= BARE_BRANCH && to < BARE_BRANCH) tray.removeAttribute('data-branch-bare')
    if (from >= SQUEEZE && to < SQUEEZE) tray.removeAttribute('data-squeeze')
    const maxStep = Math.min(from, FOLDS)
    for (let step = maxStep; step > to; step--) {
      tray.removeAttribute(`data-fold-${step}`)
    }
  }
}

function stepHasEffect(tray: HTMLElement, step: number): boolean {
  switch (step) {
    case 1:
      return (
        tray.querySelector('.kettu-tray-hit, .kettu-tray-context__used, .k-slot-line__text') !==
        null
      )
    case 2:
      return tray.querySelector('.kettu-tray-speed__unit') !== null
    case 3:
      return tray.querySelector('.kettu-tray-link--host[data-remote], .k-slot-line') !== null
    case 4:
      return tray.querySelector('.kettu-branch__lines, .kettu-branch__pr') !== null
    case 5:
      return tray.querySelector('.kettu-tray-link--speed') !== null
    case 6:
      return tray.querySelector('.kettu-tray-link--project') !== null
    case 7:
      return tray.querySelector('.kettu-tray-quota__bar') !== null
    case 8:
      return (
        tray.querySelector(
          ".kettu-tray-link--ran, .kettu-tray-quota:not([data-alert]), .kettu-tray-context:not([data-level='high'], [data-level='full']) > .kettu-tray-meter__percent",
        ) !== null
      )
    default:
      return true
  }
}

function pickLevel(width: number, thresholds: readonly number[]): number {
  for (let level = 0; level <= FOLDS; level++) {
    if (thresholds[level]! <= width + 1) return level
  }
  const bareThreshold = thresholds[SQUEEZE]
  if (bareThreshold !== undefined && bareThreshold > width + 1) return BARE_BRANCH
  return SQUEEZE
}

function measureCurrentThreshold(
  tray: HTMLElement,
  path: HTMLElement | undefined,
  padLeft: number,
  padRight: number,
  gap: number,
): { threshold: number; visibleCount: number } {
  let visibleCount = 0
  let otherSum = 0
  let pathVisible = false
  let pathScrollWidth = 0
  for (let child = tray.firstElementChild; child; child = child.nextElementSibling) {
    if (child.tagName === 'STYLE') continue
    const rect = child.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue
    visibleCount += 1
    if (child === path) {
      pathVisible = true
      pathScrollWidth = path.scrollWidth || Math.round(rect.width)
    } else {
      otherSum += rect.width
    }
  }
  const gaps = Math.max(0, visibleCount - 1) * gap
  if (!pathVisible) {
    return { threshold: Math.round(padLeft + otherSum + gaps), visibleCount }
  }
  // Matches `path.scrollWidth <= Math.round(tray.clientWidth - otherWidth) + 1` and
  // `tray.scrollWidth <= tray.clientWidth + 1` for integer tray clientWidth.
  const otherWidth = padLeft + padRight + otherSum + gaps
  const pathThreshold = pathScrollWidth - Math.floor(0.5 - otherWidth)
  const trayThreshold = Math.round(padLeft + otherSum + gaps + pathScrollWidth)
  return { threshold: Math.max(pathThreshold, trayThreshold), visibleCount }
}

function measureProfile(
  tray: HTMLElement,
  currentLevel: number,
): { profile: TrayProfile; appliedLevel: number; cacheable: boolean; hasVisible: boolean } {
  const firstGroup = tray.querySelector<HTMLElement>(':scope > .kettu-tray__group') ?? undefined
  const path =
    firstGroup && !firstGroup.classList.contains('kettu-tray__group--end') ? firstGroup : undefined
  const errorEl = tray.querySelector<HTMLElement>(':scope > .kettu-tray__error')
  const prevPathShrink = path ? path.style.flexShrink : ''
  const prevErrorGrow = errorEl ? errorEl.style.flexGrow : ''
  // Unconstrain the left path group and collapse the flexible error slot to its base size so each
  // fold level's natural required width is measured independent of the tray's current width.
  if (path) path.style.flexShrink = '0'
  if (errorEl) errorEl.style.flexGrow = '0'

  setFoldLevel(tray, currentLevel, 0)
  let appliedLevel = 0

  const style = getComputedStyle(tray)
  const padLeft = Number.parseFloat(style.paddingLeft) || 0
  const padRight = Number.parseFloat(style.paddingRight) || 0
  const gap = Number.parseFloat(style.columnGap) || 0
  const borderX =
    (Number.parseFloat(style.borderLeftWidth) || 0) +
    (Number.parseFloat(style.borderRightWidth) || 0)

  const customTheme =
    typeof document !== 'undefined' && document.documentElement.hasAttribute('data-installed-theme')

  const thresholds = new Array<number>(FOLDS + 2)
  const step0 = measureCurrentThreshold(tray, path, padLeft, padRight, gap)
  thresholds[0] = step0.threshold
  const hasVisible = step0.visibleCount > 0
  let cacheable = hasVisible

  for (let step = 1; step <= FOLDS; step++) {
    if (!customTheme && !stepHasEffect(tray, step)) {
      thresholds[step] = thresholds[step - 1]!
      continue
    }
    setFoldLevel(tray, appliedLevel, step)
    appliedLevel = step
    const next = measureCurrentThreshold(tray, path, padLeft, padRight, gap)
    thresholds[step] = next.threshold
    if (next.visibleCount === 0) cacheable = false
  }

  const branchNameEl = tray.querySelector<HTMLElement>('.kettu-branch__name')
  if (branchNameEl) {
    if (appliedLevel < FOLDS) {
      setFoldLevel(tray, appliedLevel, FOLDS)
      appliedLevel = FOLDS
    }
    const prevMaxWidth = branchNameEl.style.maxWidth
    branchNameEl.style.maxWidth = `${MIN_BRANCH_NAME_PX}px`
    thresholds[SQUEEZE] = measureCurrentThreshold(tray, path, padLeft, padRight, gap).threshold
    branchNameEl.style.maxWidth = prevMaxWidth
  } else {
    thresholds[SQUEEZE] = 0
  }

  if (path) path.style.flexShrink = prevPathShrink
  if (errorEl) errorEl.style.flexGrow = prevErrorGrow

  return {
    profile: { thresholds, borderX, padX: padLeft + padRight },
    appliedLevel,
    cacheable,
    hasVisible,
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
    root.dataset.uiSize ?? '',
    root.dataset.textSize ?? '',
    root.style.getPropertyValue('--zoom'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-theme') ?? '',
    root.getAttribute('data-font-ui') ?? '',
    root.getAttribute('data-font-code') ?? '',
    root.style.getPropertyValue('--user-ui-face'),
    root.style.getPropertyValue('--user-code-face'),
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
    ensureFontInvalidation()
    const pane = tray.closest('[data-split-pane]')
    let currentLevel = 0
    let observedBorderWidth: number | null = null
    let observedContentWidth: number | null = null
    let lastHintKey = ''

    const groups = () => tray.querySelectorAll<HTMLElement>(':scope > .kettu-tray__group')
    const resolveWidth = (profile: TrayProfile | undefined): number => {
      if (observedBorderWidth !== null) {
        return Math.round(observedBorderWidth - (profile?.borderX ?? 0))
      }
      if (observedContentWidth !== null && profile) {
        return Math.round(observedContentWidth + profile.padX)
      }
      return tray.clientWidth
    }

    const fit = () => {
      const hintKey = `${trayEnvSignature()}|${trayContentSignature(tray)}`
      lastHintKey = hintKey
      let profile = profileCache.get(hintKey)

      if (profile) {
        const width = resolveWidth(profile)
        if (width <= 0) return
        if (pane) lastPaneTrayWidth.set(pane, width)
        const nextLevel = pickLevel(width, profile.thresholds)
        setFoldLevel(tray, currentLevel, nextLevel)
        currentLevel = nextLevel
        return
      }

      // Verify live clientWidth before measuring so hidden/content-visibility subtrees never poison the cache.
      if (tray.clientWidth <= 0) return

      const measured = measureProfile(tray, currentLevel)
      if (!measured.hasVisible) {
        setFoldLevel(tray, measured.appliedLevel, currentLevel)
        return
      }
      profile = measured.profile
      if (measured.cacheable) {
        remember(profileCache, hintKey, profile)
      }

      const width = resolveWidth(profile)
      if (width <= 0) {
        setFoldLevel(tray, measured.appliedLevel, currentLevel)
        return
      }
      if (pane) lastPaneTrayWidth.set(pane, width)
      const nextLevel = pickLevel(width, profile.thresholds)
      setFoldLevel(tray, measured.appliedLevel, nextLevel)
      currentLevel = nextLevel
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
    const sizes = new ResizeObserver((entries) => {
      let relevant = false
      let onlyTrayUpdated = true
      for (const entry of entries) {
        if (entry.target === tray) {
          const borderW = entry.borderBoxSize?.[0]?.inlineSize
          if (typeof borderW === 'number' && Number.isFinite(borderW)) {
            if (borderW !== observedBorderWidth) {
              observedBorderWidth = borderW
              observedContentWidth = null
              relevant = true
            }
          } else {
            const contentW = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
            if (contentW !== observedContentWidth) {
              observedContentWidth = contentW
              observedBorderWidth = null
              relevant = true
            }
          }
        } else {
          onlyTrayUpdated = false
          relevant = true
        }
      }
      if (!relevant) return
      if (resizeDefer.defer()) return
      if (onlyTrayUpdated && lastHintKey !== '') {
        const cachedProfile = profileCache.get(lastHintKey)
        if (cachedProfile) {
          const width = resolveWidth(cachedProfile)
          if (width > 0) {
            if (pane) lastPaneTrayWidth.set(pane, width)
            if (pickLevel(width, cachedProfile.thresholds) === currentLevel) return
          }
        }
      }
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
      profileCache.clear()
      observedBorderWidth = null
      observedContentWidth = null
      schedule()
    })
    watch()
    const initialHintKey = `${trayEnvSignature()}|${trayContentSignature(tray)}`
    const initialProfile = profileCache.get(initialHintKey)
    const cachedPaneWidth = pane ? lastPaneTrayWidth.get(pane) : undefined
    if (
      typeof ResizeObserver !== 'undefined' &&
      initialProfile &&
      cachedPaneWidth !== undefined &&
      cachedPaneWidth > 0
    ) {
      lastHintKey = initialHintKey
      const nextLevel = pickLevel(cachedPaneWidth, initialProfile.thresholds)
      setFoldLevel(tray, currentLevel, nextLevel)
      currentLevel = nextLevel
    } else {
      fit()
    }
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
