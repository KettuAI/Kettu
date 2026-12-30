import { useLayoutEffect, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { onThemeStyleChange } from '@renderer/lib/theme-style'

const MAX_OPTION_CACHE = 64

interface OptionFitBounds {
  /** Smallest observed row width (px) where options fit inline. */
  minFits: number
  /** Largest observed row width (px) where options overflowed and folded. */
  maxOverflows: number
}

const optionFitCache = new Map<string, OptionFitBounds>()
const lastPaneOptionWidth = new WeakMap<Element, number>()
let optionThemeVersion = 0
let optionInvalidationAttached = false

function ensureOptionInvalidation(): void {
  if (optionInvalidationAttached) return
  optionInvalidationAttached = true
  onThemeStyleChange(() => {
    optionThemeVersion += 1
    optionFitCache.clear()
  })
  if (typeof document !== 'undefined' && document.fonts) {
    document.fonts.addEventListener?.('loadingdone', () => {
      optionFitCache.clear()
    })
  }
}

function optionEnvSignature(language: string): string {
  if (typeof document === 'undefined') return language
  const root = document.documentElement
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  const fonts = typeof document.fonts !== 'undefined' ? document.fonts.status : ''
  return [
    language,
    root.dataset.uiSize ?? '',
    root.dataset.textSize ?? '',
    root.style.getPropertyValue('--zoom'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-theme') ?? '',
    root.getAttribute('data-font-ui') ?? '',
    root.style.getPropertyValue('--user-ui-face'),
    fonts,
    String(dpr),
    String(optionThemeVersion),
  ].join('|')
}

function optionRowSignature(line: HTMLElement): string {
  const parts: string[] = []
  const walk = (el: Element): void => {
    if (el.classList.contains('kettu-option--rest')) return
    if (el.hasAttribute('hidden')) return
    parts.push(el.tagName)
    for (let node = el.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3) {
        const value = node.nodeValue
        if (value) parts.push(value)
      } else if (node.nodeType === 1) {
        const child = node as Element
        if (child.tagName === 'SVG' || child.tagName === 'svg') {
          parts.push('I')
        } else {
          walk(child)
        }
      }
    }
  }
  walk(line)
  return parts.join('\x1f')
}

function lookupFitState(key: string, width: number): 'folded' | 'inline' | null {
  const bounds = optionFitCache.get(key)
  if (!bounds) return null
  if (width >= bounds.minFits) return 'inline'
  if (width <= bounds.maxOverflows) return 'folded'
  return null
}

function recordFitState(key: string, width: number, over: boolean): void {
  const prev = optionFitCache.get(key) ?? {
    minFits: Number.POSITIVE_INFINITY,
    maxOverflows: -1,
  }
  const next: OptionFitBounds = over
    ? {
        minFits: prev.minFits <= width ? Number.POSITIVE_INFINITY : prev.minFits,
        maxOverflows: Math.max(prev.maxOverflows, width),
      }
    : {
        minFits: Math.min(prev.minFits, width),
        maxOverflows: prev.maxOverflows >= width ? -1 : prev.maxOverflows,
      }
  optionFitCache.delete(key)
  optionFitCache.set(key, next)
  if (optionFitCache.size > MAX_OPTION_CACHE) {
    const oldest = optionFitCache.keys().next().value
    if (oldest !== undefined) optionFitCache.delete(oldest)
  }
}

/**
 * Folds the composer's options into one menu while their own menus do not fit beside the mode and
 * the model with every label whole. `button` is that menu's button, and `options` what decides
 * anew when it changes. The state is an attribute the styles read, set before the paint, so a
 * composer that resizes neither renders again nor shows a cut label first.
 */
export function useOptionFold(
  button: RefObject<HTMLElement | null>,
  options: readonly unknown[],
): void {
  const { i18n } = useTranslation()
  useLayoutEffect(() => {
    const composer = button.current?.closest<HTMLElement>('.kettu-composer')
    if (!button.current || !composer) return
    ensureOptionInvalidation()
    const picker = composer.querySelector('.kettu-model-picker')
    // A theme may draw the row itself, so it is found by what it holds.
    let row = button.current.parentElement
    while (row && row !== composer && !row.matches('.ui-ccc__tools') && !row.contains(picker)) {
      row = row.parentElement
    }
    if (!row) return
    const line = row
    const pane = composer.closest('[data-split-pane]')
    let observedLineWidth: number | null = null
    const observedInline = new WeakMap<Element, number>()

    const fit = (knownWidth?: number | null): void => {
      const cacheKey = `${optionEnvSignature(i18n.language)}|${optionRowSignature(line)}`
      const candidateWidth = knownWidth ?? observedLineWidth
      if (candidateWidth !== null && candidateWidth > 0) {
        const rounded = Math.round(candidateWidth)
        const cached = lookupFitState(cacheKey, rounded)
        if (cached !== null) {
          if (composer.dataset.options !== cached) composer.dataset.options = cached
          return
        }
      }
      composer.dataset.options = 'measure'
      const clientWidth = line.clientWidth
      const over = line.scrollWidth > clientWidth
      composer.dataset.options = over ? 'folded' : 'inline'
      if (clientWidth > 0) {
        if (pane) lastPaneOptionWidth.set(pane, clientWidth)
        recordFitState(cacheKey, Math.round(clientWidth), over)
      }
    }

    const cachedPaneWidth = pane ? lastPaneOptionWidth.get(pane) : undefined
    fit(typeof ResizeObserver !== 'undefined' ? (cachedPaneWidth ?? null) : null)

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        delete composer.dataset.options
      }
    }
    const observer = new ResizeObserver((entries) => {
      let changed = false
      for (const entry of entries) {
        const inline = Math.round(
          entry.target === line
            ? (entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width)
            : (entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width),
        )
        if (entry.target === line) {
          if (inline > 0) {
            observedLineWidth = inline
            if (pane) lastPaneOptionWidth.set(pane, inline)
          }
        }
        if (observedInline.get(entry.target) !== inline) {
          observedInline.set(entry.target, inline)
          changed = true
        }
      }
      if (!changed) return
      fit(observedLineWidth)
    })
    observer.observe(line)
    // The mode's and the model's names change without the row's width.
    if (picker) observer.observe(picker)
    const mode = composer.querySelector('.ui-ccc__approval:not(.kettu-option)')
    if (mode) observer.observe(mode)
    // The stash gains and loses a button with the box's text.
    const stash = composer.querySelector('.ks-stash-controls')
    if (stash) observer.observe(stash)
    return () => {
      observer.disconnect()
      delete composer.dataset.options
    }
  }, [button, options, i18n.language])
}
