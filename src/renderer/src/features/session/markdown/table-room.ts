import { useEffect, useState, type RefObject } from 'react'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'
import { onThemeStyleChange } from '@renderer/lib/theme-style'

// The width and text size a table is laid out for, from one ResizeObserver that all tables share.

const DEFAULT_CONTAINER_WIDTH = 720
const DEFAULT_FONT_SIZE = 14

interface ObservedInlineSize {
  border: number
  content: number
}

const tableMeasures = new Map<Element, Set<() => void>>()
export const tableInlineSizes = new Map<Element, ObservedInlineSize>()
const tableContainerListeners = new Set<() => void>()
const hostPadXCache = new WeakMap<HTMLElement, { envKey: string; padX: number }>()
const frameFontSizeCache = new WeakMap<HTMLElement, { envKey: string; fontSizePx: number }>()
const hostFontSizeCache = new WeakMap<HTMLElement, { envKey: string; fontSizePx: number }>()
const scopeFontSizeCache = new Map<string, number>()
let lastTableMetrics: { envKey: string; width: number; fontSizePx: number } | null = null
let sharedTableObserver: ResizeObserver | null = null
const deferredTableMeasures = new Set<() => void>()
const pendingInitialTableTicks = new Set<() => void>()
let initialTableTickRaf = 0
let stopTableResizeWatch: (() => void) | null = null
let tableThemeVersion = 0
let stopThemeStyleWatch: (() => void) | null = null

function scheduleInitialTableTick(cb: () => void): void {
  pendingInitialTableTicks.add(cb)
  if (initialTableTickRaf !== 0) return
  initialTableTickRaf = requestAnimationFrame(() => {
    initialTableTickRaf = 0
    if (pendingInitialTableTicks.size === 0) return
    const batch = [...pendingInitialTableTicks]
    pendingInitialTableTicks.clear()
    for (const fn of batch) fn()
  })
}

function tableEnvSignature(): string {
  if (typeof document === 'undefined') return ''
  const root = document.documentElement
  return [
    root.dataset.uiSize ?? '',
    root.dataset.textSize ?? '',
    root.dataset.codeSize ?? '',
    root.style.getPropertyValue('--zoom'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-theme') ?? '',
    root.getAttribute('data-font-prose') ?? '',
    root.getAttribute('data-font-ui') ?? '',
    String(tableThemeVersion),
  ].join('|')
}

function subscribeTableTheme(cb: () => void): () => void {
  tableContainerListeners.add(cb)
  stopThemeStyleWatch ??= onThemeStyleChange(() => {
    tableThemeVersion += 1
    scopeFontSizeCache.clear()
    lastTableMetrics = null
    for (const listener of [...tableContainerListeners]) listener()
  })
  return () => {
    tableContainerListeners.delete(cb)
    if (tableContainerListeners.size === 0 && stopThemeStyleWatch) {
      stopThemeStyleWatch()
      stopThemeStyleWatch = null
    }
  }
}

export function observeTable(targets: Element[], onResize: () => void): () => void {
  if (typeof ResizeObserver !== 'function') return () => {}
  sharedTableObserver ??= new ResizeObserver((entries) => {
    const callbacks = new Set<() => void>()
    for (const entry of entries) {
      // Horizontal layout only depends on inline width; skip vertical-only growth while rows stream.
      const border = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const content = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      const prev = tableInlineSizes.get(entry.target)
      if (prev && prev.border === border && prev.content === content) continue
      tableInlineSizes.set(entry.target, { border, content })
      const listeners = tableMeasures.get(entry.target)
      if (listeners) {
        for (const cb of listeners) callbacks.add(cb)
      }
    }
    if (callbacks.size === 0) return
    if (isShellResizing()) {
      for (const cb of callbacks) deferredTableMeasures.add(cb)
      stopTableResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopTableResizeWatch?.()
        stopTableResizeWatch = null
        if (deferredTableMeasures.size === 0) return
        const batch = [...deferredTableMeasures]
        deferredTableMeasures.clear()
        for (const cb of batch) cb()
      })
      return
    }
    for (const cb of callbacks) cb()
  })
  let needsInitialTick = false
  for (const target of targets) {
    let listeners = tableMeasures.get(target)
    if (!listeners) {
      listeners = new Set()
      tableMeasures.set(target, listeners)
      sharedTableObserver.observe(target)
    } else if (tableInlineSizes.has(target)) {
      // Only tick when ResizeObserver has already delivered this target's size; otherwise the
      // pending initial observation will notify all sibling listeners in one batch without DOM reads.
      needsInitialTick = true
    }
    listeners.add(onResize)
  }
  if (needsInitialTick) scheduleInitialTableTick(onResize)
  return () => {
    pendingInitialTableTicks.delete(onResize)
    if (pendingInitialTableTicks.size === 0 && initialTableTickRaf !== 0) {
      cancelAnimationFrame(initialTableTickRaf)
      initialTableTickRaf = 0
    }
    deferredTableMeasures.delete(onResize)
    for (const target of targets) {
      const listeners = tableMeasures.get(target)
      if (!listeners) continue
      listeners.delete(onResize)
      if (listeners.size === 0) {
        sharedTableObserver?.unobserve(target)
        tableMeasures.delete(target)
        tableInlineSizes.delete(target)
      }
    }
    if (tableMeasures.size === 0 && sharedTableObserver) {
      sharedTableObserver.disconnect()
      sharedTableObserver = null
      stopTableResizeWatch?.()
      stopTableResizeWatch = null
    }
  }
}

function cachedPadX(el: HTMLElement, envKey: string): number {
  const cached = hostPadXCache.get(el)
  if (cached && cached.envKey === envKey) return cached.padX
  const style = getComputedStyle(el)
  const padX =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
  hostPadXCache.set(el, { envKey, padX })
  return padX
}

function measureContentWidth(el: HTMLElement, envKey: string): number | null {
  const observed = tableInlineSizes.get(el)
  if (observed) {
    // Hidden/collapsed hosts (e.g. offscreen kept slots) report 0; ignore without forcing layout.
    if (observed.content <= 0) return null
    return Math.max(240, Math.floor(observed.content))
  }
  if (typeof ResizeObserver === 'function') return null
  const width = el.clientWidth - cachedPadX(el, envKey)
  return width > 0 ? Math.max(240, Math.floor(width)) : null
}

function tableFontScope(frame: HTMLElement): string | null {
  if (
    typeof document !== 'undefined' &&
    document.documentElement.hasAttribute('data-installed-theme')
  ) {
    return null
  }
  if (frame.closest('.kd-prose')) return 'doc'
  if (frame.closest('.ks-thread')) return 'thread'
  return null
}

function measureFontSize(frame: HTMLElement, host: HTMLElement, envKey: string): number {
  const cachedFrame = frameFontSizeCache.get(frame)
  if (cachedFrame && cachedFrame.envKey === envKey) return cachedFrame.fontSizePx
  const cachedHost = hostFontSizeCache.get(host)
  if (cachedHost && cachedHost.envKey === envKey) {
    frameFontSizeCache.set(frame, cachedHost)
    return cachedHost.fontSizePx
  }
  const scope = tableFontScope(frame)
  const scopeKey = scope ? `${envKey}|${scope}` : null
  if (scopeKey) {
    const cachedScope = scopeFontSizeCache.get(scopeKey)
    if (cachedScope !== undefined) {
      const entry = { envKey, fontSizePx: cachedScope }
      hostFontSizeCache.set(host, entry)
      frameFontSizeCache.set(frame, entry)
      return cachedScope
    }
  }
  const proseSize = Number.parseFloat(getComputedStyle(frame).fontSize)
  const fontSizePx = Number.isFinite(proseSize) ? proseSize : DEFAULT_FONT_SIZE
  const entry = { envKey, fontSizePx }
  hostFontSizeCache.set(host, entry)
  frameFontSizeCache.set(frame, entry)
  if (scopeKey && Number.isFinite(proseSize)) {
    if (scopeFontSizeCache.size > 16) scopeFontSizeCache.clear()
    scopeFontSizeCache.set(scopeKey, fontSizePx)
  }
  return fontSizePx
}

/**
 * Tracks the available column width from the table frame's parent block and the active prose font
 * size via the shared ResizeObserver, avoiding synchronous mount-time layout reads.
 */
export function useTableRoom(frameRef: RefObject<HTMLDivElement | null>): {
  width: number
  fontSizePx: number
} {
  const [metrics, setMetrics] = useState(() => {
    const envKey = tableEnvSignature()
    if (lastTableMetrics && lastTableMetrics.envKey === envKey) {
      return {
        width: lastTableMetrics.width,
        fontSizePx: lastTableMetrics.fontSizePx,
      }
    }
    return {
      width: DEFAULT_CONTAINER_WIDTH,
      fontSizePx: DEFAULT_FONT_SIZE,
    }
  })
  useEffect(() => {
    const frame = frameRef.current
    const host = frame?.parentElement
    if (!frame || !host) return
    const measure = () => {
      const envKey = tableEnvSignature()
      const nextWidth = measureContentWidth(host, envKey)
      if (nextWidth === null) return
      const nextFont = measureFontSize(frame, host, envKey)
      lastTableMetrics = { envKey, width: nextWidth, fontSizePx: nextFont }
      setMetrics((prev) =>
        Math.abs(prev.width - nextWidth) < 4 && Math.abs(prev.fontSizePx - nextFont) < 0.4
          ? prev
          : { width: nextWidth, fontSizePx: nextFont },
      )
    }
    const stopObserving = observeTable([host], measure)
    const stopTheme = subscribeTableTheme(measure)
    return () => {
      stopTheme()
      stopObserving()
    }
  }, [frameRef])
  return metrics
}
