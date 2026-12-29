import { isWeb } from '@renderer/lib/platform'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { createShellResizeDeferrer, type ShellResizeDeferrer } from './shell-resize'

/** TopBar 非 `compactBar`、非 `cornered` 态下的基准左内边距（`pl-5` = 20px）。 */
export const TOP_BAR_BASE_PAD_LEFT = 20

/** TopBar 非 `compactBar` 态下的基准右内边距（`pr-3` = 12px）。 */
export const TOP_BAR_BASE_PAD_RIGHT = 12

/** TopBar 非 `compactBar` 态下各功能区之间的基准 flex 间距（`gap-2.5` = 10px）。 */
export const TOP_BAR_CHROME_GAP = 10

/** 右侧单个快捷工具按钮的占位宽度（px）及为标题预留的最小宽度（px）。 */
export const TOP_BAR_TOOL_SLOT = 30
export const TOP_BAR_TOOL_RESERVE = 150

/** What a title bar keeps free to drag the window by (px); the same as `--bar-room`. */
export const TOP_BAR_DRAG_ROOM = isWeb ? 0 : 48

/** 供外层容器测宽与单测桩共用的轻量元素接口。 */
export interface TopBarContainerLike {
  clientWidth: number
}

export interface TopBarChildLike {
  offsetWidth: number
}

export interface TopBarElementLike extends TopBarContainerLike {
  parentElement: TopBarContainerLike | null
  querySelector(selector: string): TopBarChildLike | null
}

/** `ResizeObserver` 观察目标的最小接口，便于无 DOM 单元测试校验监听策略。 */
export interface TopBarResizeObserverLike {
  observe(target: Element, options?: ResizeObserverOptions): void
}

/** TopBar 外层容器测量快照，完全不受 `compactBar` 动态内边距变化影响。 */
export interface TopBarOuterMetrics {
  /** TopBar 外层容器（优先 `parentElement`，无父级时回退 `bar`）的像素宽度。 */
  outerWidth: number
  /** 是否存在左上角避让占位区（`[data-corner-space]`），决定左内边距是否取 `--corner-inset`。 */
  cornered: boolean
  /** 左上角控件区占位宽度（px）。 */
  cornerSpace: number
  /** 不受 `compactBar` 影响的基准左内边距（px）。 */
  padLeft: number
  /** 不受 `compactBar` 影响的基准右内边距（px）。 */
  padRight: number
  /** 右侧工具区 `.kp-bar-tools` 的像素宽度（px）。 */
  toolsWidth: number
}

let cornerInsetThemeVersion = 0
let cornerInsetThemeSubscribed = false
const cornerInsetCache = new Map<string, number>()

function cornerInsetEnvKey(bar: Element): string {
  if (typeof document === 'undefined') return ''
  const root = document.documentElement
  const phone = typeof window !== 'undefined' && window.innerWidth <= 719 ? '1' : '0'
  const narrow = typeof window !== 'undefined' && window.innerWidth <= 759 ? '1' : '0'
  const sidebarStyle = bar.closest('.ui-as-app')?.getAttribute('data-sidebar-style') ?? ''
  return [
    root.style.getPropertyValue('--zoom'),
    root.style.getPropertyValue('--ui-px'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-theme') ?? '',
    root.getAttribute('data-platform') ?? '',
    root.getAttribute('data-client') ?? '',
    root.hasAttribute('data-fullscreen') ? '1' : '0',
    phone,
    narrow,
    sidebarStyle,
    String(cornerInsetThemeVersion),
  ].join('|')
}

function defaultReadPaddingLeft(bar: TopBarElementLike): number {
  if (typeof getComputedStyle !== 'function') return 0
  if (typeof Element !== 'undefined' && bar instanceof Element) {
    if (!cornerInsetThemeSubscribed) {
      cornerInsetThemeSubscribed = true
      onThemeStyleChange(() => {
        cornerInsetThemeVersion += 1
        cornerInsetCache.clear()
      })
    }
    const key = cornerInsetEnvKey(bar)
    const cached = cornerInsetCache.get(key)
    if (cached !== undefined) return cached
    const measured = Number.parseFloat(getComputedStyle(bar).paddingLeft) || 0
    if (measured > 0) cornerInsetCache.set(key, measured)
    return measured
  }
  return Number.parseFloat(getComputedStyle(bar as unknown as Element).paddingLeft) || 0
}

/**
 * 返回用于测宽的 TopBar 外层容器（优先取 `bar.parentElement`），
 * 避免读取或监听 `<header>` 自身的 `content-box` 导致 `compactBar` 内边距切换反向触发重算。
 */
export function getTopBarOuterContainer(bar: TopBarElementLike): TopBarContainerLike {
  return bar.parentElement ?? bar
}

/**
 * 监听 TopBar 外层容器尺寸变化：有父容器时直接观察父容器，回退到 `<header>` 时显式使用
 * `border-box`，确保 `<header>` 自身 `padding` 变化绝不会唤醒 `ResizeObserver`。
 */
export function observeTopBarOuterContainer(
  observer: TopBarResizeObserverLike,
  bar: HTMLElement,
): void {
  if (bar.parentElement) {
    observer.observe(bar.parentElement)
    return
  }
  observer.observe(bar, { box: 'border-box' })
}

/** Windows 与 Linux 上标题行右端为系统窗口按钮让出的宽度（含 flex 间距）；不在行尾时为 0。 */
function captionSpace(bar: TopBarElementLike): number {
  const width = bar.querySelector('[data-caption-space]')?.offsetWidth ?? 0
  return width > 0 ? width + TOP_BAR_CHROME_GAP : 0
}

/**
 * 采集 TopBar 外层容器宽度及不受 `compactBar` 内边距影响的基准 chrome 尺寸。
 * - `cornered` 态下 `TopBar` 的左内边距恒为 `var(--corner-inset)`，读取其计算值；
 * - 非 `cornered` 态下固定扣除基准 `pl-5`（20px），右内边距扣除基准 `pr-3`（12px）及系统窗口按钮的让位。
 */
export function measureTopBarOuterMetrics(
  bar: TopBarElementLike,
  readPaddingLeft: (element: TopBarElementLike) => number = defaultReadPaddingLeft,
): TopBarOuterMetrics {
  const outerWidth = getTopBarOuterContainer(bar).clientWidth
  const cornerEl = bar.querySelector('[data-corner-space]')
  const cornered = cornerEl !== null
  const cornerSpace = cornerEl?.offsetWidth ?? 0
  const rawCornerInset = cornered ? readPaddingLeft(bar) : TOP_BAR_BASE_PAD_LEFT
  const padLeft =
    cornered && Number.isFinite(rawCornerInset) && rawCornerInset >= 0
      ? rawCornerInset
      : TOP_BAR_BASE_PAD_LEFT
  const toolsWidth = bar.querySelector('.kp-bar-tools')?.offsetWidth ?? 0
  return {
    outerWidth: Number.isFinite(outerWidth) && outerWidth > 0 ? outerWidth : 0,
    cornered,
    cornerSpace: Number.isFinite(cornerSpace) && cornerSpace > 0 ? cornerSpace : 0,
    padLeft,
    padRight: TOP_BAR_BASE_PAD_RIGHT + captionSpace(bar),
    toolsWidth: Number.isFinite(toolsWidth) && toolsWidth > 0 ? toolsWidth : 0,
  }
}

/**
 * 基于 TopBar 外层容器基准尺寸计算右侧工具栏可容纳的快捷按钮槽位数。
 * 因为不依赖 `compactBar` 的动态内边距，切换紧凑模式时不会反向增减右侧按钮。
 */
export function computeTopBarToolSlots(
  metrics: Pick<TopBarOuterMetrics, 'outerWidth' | 'padLeft' | 'padRight' | 'cornerSpace'>,
  fixedSlots: number,
  toolSlot = TOP_BAR_TOOL_SLOT,
  barReserve = TOP_BAR_TOOL_RESERVE,
): number {
  const room =
    metrics.outerWidth -
    metrics.padLeft -
    metrics.padRight -
    metrics.cornerSpace -
    barReserve -
    TOP_BAR_DRAG_ROOM
  return Math.max(0, Math.floor(room / toolSlot) - fixedSlots)
}

export type TopBarMetricsListener = (metrics: TopBarOuterMetrics) => void

export interface TopBarMetricsSubscriptionOptions {
  /** Also observe `.kp-bar-tools` so listeners react when the right tool strip resizes. */
  observeTools?: boolean
}

interface SharedTopBarEntry {
  listeners: Set<TopBarMetricsListener>
  toolsWatchers: number
  observer: ResizeObserver | null
  outerTarget: HTMLElement
  paneTarget: HTMLElement | null
  outerBorderX: number | null
  observedOuterWidth: number | null
  observedCorner: HTMLElement | null
  observedCornerWidth: number | null
  observedCaption: HTMLElement | null
  observedCaptionWidth: number | null
  observedTools: HTMLElement | null
  observedToolsWidth: number | null
  resizeDefer: ShellResizeDeferrer
  last: TopBarOuterMetrics | null
  fresh: boolean
  measure: (forceDomRead: boolean) => void
  syncToolsObserver: () => void
}

const sharedBarEntries = new WeakMap<HTMLElement, SharedTopBarEntry>()
// Preserves the last valid outer metrics across Activity hide/show cycles so revisiting a kept
// session avoids a synchronous offsetWidth reflow before ResizeObserver settles on the same frame.
const lastBarMetrics = new WeakMap<HTMLElement, TopBarOuterMetrics>()
// Preserves the last valid outer metrics per stable split-pane container so remounting a session
// after LRU eviction also skips a synchronous forced reflow before ResizeObserver fires.
const lastPaneMetrics = new WeakMap<
  HTMLElement,
  { envKey: string; hasCaption: boolean; metrics: TopBarOuterMetrics }
>()

function sameTopBarOuterMetrics(a: TopBarOuterMetrics, b: TopBarOuterMetrics): boolean {
  return (
    a.outerWidth === b.outerWidth &&
    a.cornered === b.cornered &&
    a.cornerSpace === b.cornerSpace &&
    a.padLeft === b.padLeft &&
    a.padRight === b.padRight &&
    a.toolsWidth === b.toolsWidth
  )
}

/**
 * Shares one ResizeObserver, shell-resize deferrer, and synchronous measurement per `<header>`
 * across TopBar consumers (e.g. `useToolSlots` and `useSessionHeaderLayout`).
 */
export function subscribeTopBarOuterMetrics(
  bar: HTMLElement,
  listener: TopBarMetricsListener,
  options?: TopBarMetricsSubscriptionOptions,
): () => void {
  let entry = sharedBarEntries.get(bar)
  if (!entry) {
    const outerTarget = bar.parentElement ?? bar
    const paneTarget = bar.closest<HTMLElement>('[data-split-pane]')
    const created: SharedTopBarEntry = {
      listeners: new Set(),
      toolsWatchers: 0,
      observer: null,
      outerTarget,
      paneTarget,
      outerBorderX: null,
      observedOuterWidth: null,
      observedCorner: null,
      observedCornerWidth: null,
      observedCaption: null,
      observedCaptionWidth: null,
      observedTools: null,
      observedToolsWidth: null,
      resizeDefer: { defer: () => false, dispose: () => {} },
      last: null,
      fresh: false,
      measure: () => {},
      syncToolsObserver: () => {},
    }

    const syncCornerObserver = () => {
      if (!created.observer) return
      const nextCorner = bar.querySelector<HTMLElement>('[data-corner-space]')
      if (nextCorner === created.observedCorner) return
      if (created.observedCorner) created.observer.unobserve(created.observedCorner)
      created.observedCornerWidth = null
      if (nextCorner) created.observer.observe(nextCorner)
      created.observedCorner = nextCorner
    }

    const syncCaptionObserver = () => {
      if (!created.observer) return
      const nextCaption = bar.querySelector<HTMLElement>('[data-caption-space]')
      if (nextCaption === created.observedCaption) return
      if (created.observedCaption) created.observer.unobserve(created.observedCaption)
      created.observedCaptionWidth = null
      if (nextCaption) created.observer.observe(nextCaption)
      created.observedCaption = nextCaption
    }

    const syncToolsObserver = () => {
      if (!created.observer) return
      const nextTools =
        created.toolsWatchers > 0 ? bar.querySelector<HTMLElement>('.kp-bar-tools') : null
      if (nextTools === created.observedTools) return
      if (created.observedTools) created.observer.unobserve(created.observedTools)
      created.observedToolsWidth = null
      if (nextTools) created.observer.observe(nextTools)
      created.observedTools = nextTools
    }

    const measure = (forceDomRead: boolean) => {
      syncCornerObserver()
      syncCaptionObserver()
      syncToolsObserver()
      let next: TopBarOuterMetrics
      if (!forceDomRead && created.observedOuterWidth !== null) {
        const cornerEl = created.observer
          ? created.observedCorner
          : bar.querySelector<HTMLElement>('[data-corner-space]')
        const cornered = cornerEl !== null
        const cornerSpace = !cornered
          ? 0
          : created.observedCornerWidth !== null
            ? created.observedCornerWidth
            : cornerEl.offsetWidth
        const rawCornerInset = cornered ? defaultReadPaddingLeft(bar) : TOP_BAR_BASE_PAD_LEFT
        const padLeft =
          cornered && Number.isFinite(rawCornerInset) && rawCornerInset >= 0
            ? rawCornerInset
            : TOP_BAR_BASE_PAD_LEFT
        const captionEl = created.observer
          ? created.observedCaption
          : bar.querySelector<HTMLElement>('[data-caption-space]')
        const rawCaptionWidth = !captionEl
          ? 0
          : created.observedCaptionWidth !== null
            ? created.observedCaptionWidth
            : captionEl.offsetWidth
        const captionPad = rawCaptionWidth > 0 ? rawCaptionWidth + TOP_BAR_CHROME_GAP : 0
        let toolsWidth: number
        if (created.observedTools !== null) {
          toolsWidth =
            created.observedToolsWidth !== null
              ? created.observedToolsWidth
              : created.observedTools.offsetWidth
        } else if (created.toolsWatchers === 0 && created.last !== null) {
          toolsWidth = created.last.toolsWidth
        } else {
          toolsWidth = bar.querySelector<HTMLElement>('.kp-bar-tools')?.offsetWidth ?? 0
        }
        next = {
          outerWidth:
            Number.isFinite(created.observedOuterWidth) && created.observedOuterWidth > 0
              ? created.observedOuterWidth
              : 0,
          cornered,
          cornerSpace: Number.isFinite(cornerSpace) && cornerSpace > 0 ? cornerSpace : 0,
          padLeft,
          padRight: TOP_BAR_BASE_PAD_RIGHT + captionPad,
          toolsWidth: Number.isFinite(toolsWidth) && toolsWidth > 0 ? toolsWidth : 0,
        }
      } else {
        if (created.outerBorderX === null) {
          created.outerBorderX = Math.max(0, outerTarget.offsetWidth - outerTarget.clientWidth)
        }
        next = measureTopBarOuterMetrics(bar)
      }
      const prev = created.last
      created.last = next
      if (next.outerWidth > 0) {
        lastBarMetrics.set(bar, next)
        if (paneTarget) {
          lastPaneMetrics.set(paneTarget, {
            envKey: cornerInsetEnvKey(bar),
            hasCaption: bar.querySelector('[data-caption-space]') !== null,
            metrics: next,
          })
        }
      }
      if (!created.fresh) {
        created.fresh = true
        queueMicrotask(() => {
          created.fresh = false
        })
      }
      if (prev && sameTopBarOuterMetrics(prev, next)) return
      for (const cb of [...created.listeners]) cb(next)
    }

    created.measure = measure
    created.syncToolsObserver = syncToolsObserver
    created.resizeDefer = createShellResizeDeferrer(bar, () => measure(false))

    if (typeof ResizeObserver !== 'undefined') {
      created.observer = new ResizeObserver((entries) => {
        let changed = false
        for (const item of entries) {
          const width = item.borderBoxSize?.[0]?.inlineSize ?? item.contentRect.width
          if (item.target === outerTarget) {
            if (created.outerBorderX === null) {
              const contentWidth = item.contentBoxSize?.[0]?.inlineSize
              if (contentWidth !== undefined && Math.abs(width - contentWidth) < 0.5) {
                created.outerBorderX = 0
              }
            }
            const borderX = created.outerBorderX ?? 0
            const nextOuter = Math.max(0, Math.round(width - borderX))
            if (nextOuter !== created.observedOuterWidth) {
              created.observedOuterWidth = nextOuter
              changed = true
            }
          } else if (item.target === created.observedCorner) {
            const nextCornerW = Math.max(0, Math.round(width))
            if (nextCornerW !== created.observedCornerWidth) {
              created.observedCornerWidth = nextCornerW
              changed = true
            }
          } else if (item.target === created.observedCaption) {
            const nextCaptionW = Math.max(0, Math.round(width))
            if (nextCaptionW !== created.observedCaptionWidth) {
              created.observedCaptionWidth = nextCaptionW
              changed = true
            }
          } else if (item.target === created.observedTools) {
            const nextToolsW = Math.max(0, Math.round(width))
            if (nextToolsW !== created.observedToolsWidth) {
              created.observedToolsWidth = nextToolsW
              changed = true
            }
          }
        }
        if (!changed) return
        if (created.resizeDefer.defer()) return
        measure(false)
      })
      observeTopBarOuterContainer(created.observer, bar)
      syncCornerObserver()
      syncCaptionObserver()
      let cached = lastBarMetrics.get(bar)
      if (!cached && paneTarget) {
        const paneCached = lastPaneMetrics.get(paneTarget)
        if (
          paneCached &&
          paneCached.envKey === cornerInsetEnvKey(bar) &&
          paneCached.metrics.cornered === (created.observedCorner !== null) &&
          paneCached.hasCaption === (created.observedCaption !== null)
        ) {
          cached = paneCached.metrics
        }
      }
      if (cached) {
        created.last = cached
        created.fresh = true
        queueMicrotask(() => {
          created.fresh = false
        })
      }
    }

    sharedBarEntries.set(bar, created)
    entry = created
  }

  const observeTools = options?.observeTools === true
  entry.listeners.add(listener)
  if (observeTools) {
    entry.toolsWatchers += 1
    entry.syncToolsObserver()
  }

  if (entry.fresh && entry.last !== null) {
    listener(entry.last)
  } else {
    const previous = entry.last
    entry.measure(true)
    if (previous && entry.last && sameTopBarOuterMetrics(previous, entry.last)) {
      listener(entry.last)
    }
  }

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = sharedBarEntries.get(bar)
    if (!current) return
    current.listeners.delete(listener)
    if (observeTools) {
      current.toolsWatchers = Math.max(0, current.toolsWatchers - 1)
    }
    if (current.listeners.size === 0) {
      current.resizeDefer.dispose()
      current.observer?.disconnect()
      sharedBarEntries.delete(bar)
    } else if (observeTools) {
      current.syncToolsObserver()
    }
  }
}

/**
 * The group with a bar's title before its BarRoom: it is cut off before the room shrinks, down to
 * its mark, the start of the title and the menu after it.
 */
export const BAR_TITLE = isWeb ? 'min-w-0' : 'min-w-[calc(84px*var(--ui-scale))] shrink-1000'
