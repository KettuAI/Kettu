import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import {
  measureTopBarOuterMetrics,
  observeTopBarOuterContainer,
  TOP_BAR_CHROME_GAP,
  type TopBarOuterMetrics,
} from '@renderer/features/shell/top-bar-layout'

/** Visual density tiers for the session top bar as horizontal room shrinks. */
export type HeaderTier = 'wide' | 'mid' | 'narrow' | 'xs'

/** Stable slot identifiers for the optional context chips in `SessionHeader`. */
export type HeaderChipId = 'swarm' | 'family' | 'branch' | 'workspace' | 'pr' | 'plan' | 'viewers'

/** Layout metadata for a single active context chip in the session top bar. */
export interface HeaderChipDescriptor {
  id: HeaderChipId
  /** Lower number stays visible longer when chips overflow into `+N`. */
  priority: number
  /** Approximate pixel width in `wide` (full text) mode. */
  fullWidth: number
  /** Approximate pixel width in `mid` / `narrow` (icon + count) mode. */
  compactWidth: number
  /** Optional width in `mid` when the chip keeps a shortened label there (the plan's step). */
  midWidth?: number
  /** Optional icon-only width used in `narrow` or `xs` (e.g. worktree mark or plan ring). */
  iconWidth?: number
  /** Whether icon-only mode starts at `narrow` instead of `xs`. */
  iconAtNarrow?: boolean
}

export interface SessionHeaderLayoutInput {
  /** 基于 TopBar 外层容器扣除固定边距、左上角占位区及右侧工具区后的可用宽度（px）。 */
  contentWidth: number | null
  hasCrumb: boolean
  hasRoundBadge: boolean
  chips: readonly HeaderChipDescriptor[]
  /** 上一次生效的布局档位，用于为 `compactBar`（`narrow` / `xs`）切换施加滞回区间。 */
  previousTier?: HeaderTier | null
}

export interface SessionHeaderLayout {
  tier: HeaderTier
  visibleIds: readonly HeaderChipId[]
  hiddenIds: readonly HeaderChipId[]
}

/** Priority order: active alerts and running work stay visible; passive metadata folds first. */
export const HEADER_CHIP_PRIORITY = {
  familyAlert: 10,
  workspaceWarn: 15,
  swarmActive: 18,
  familyActive: 20,
  planActive: 25,
  workspace: 30,
  pr: 35,
  swarmQuiet: 36,
  planEnded: 38,
  familyQuiet: 40,
  branch: 45,
  viewers: 50,
} as const

/** 保守的档位宽度阈值，避免标签在临界宽度处被半字裁切。 */
export const WIDE_CONTENT_MIN = 580
export const MID_CONTENT_MIN = 440
export const NARROW_CONTENT_MIN = 290

/** 退出 `compactBar`（`narrow` / `xs`）及从 `xs` 升回 `narrow` 所需的滞回裕度（px）。 */
export const COMPACT_BAR_HYSTERESIS = 24

const WIDE_TITLE_MIN = 168
const MID_TITLE_MIN = 156
const NARROW_TITLE_MIN = 132
const XS_TITLE_MIN = 100

const WIDE_CHROME_BASE = 88
const COMPACT_CHROME_BASE = 68
const WIDE_CRUMB_WIDTH = 136
const COMPACT_CRUMB_WIDTH = 44
const ROUND_BADGE_WIDE = 48
const ROUND_BADGE_COMPACT = 32

const WIDE_CHIP_GAP = 8
const COMPACT_CHIP_GAP = 4
const OVERFLOW_CHIP_WIDTH = 36

/** 判断布局档位是否处于 `compactBar` 紧凑顶栏态（`narrow` 或 `xs`）。 */
export function isCompactBarTier(tier: HeaderTier): boolean {
  return tier === 'narrow' || tier === 'xs'
}

/**
 * 解析非 `wide` 档位（`mid` / `narrow` / `xs`），并为 `compactBar`（`narrow` / `xs`）切换施加
 * 24px 滞回区间：
 * - 收窄时按原阈值立即进入 `narrow`（< 440px）或 `xs`（< 290px），避免挤压标题；
 * - 展宽时需额外跨过 24px 滞回带（>= 464px 退出 `compactBar`，>= 314px 退出 `xs`），消除临界振荡。
 */
export function resolveNonWideTier(
  contentWidth: number,
  previousTier?: HeaderTier | null,
): Exclude<HeaderTier, 'wide'> {
  const midMin =
    previousTier && isCompactBarTier(previousTier)
      ? MID_CONTENT_MIN + COMPACT_BAR_HYSTERESIS
      : MID_CONTENT_MIN
  if (contentWidth >= midMin) return 'mid'

  const narrowMin =
    previousTier === 'xs' ? NARROW_CONTENT_MIN + COMPACT_BAR_HYSTERESIS : NARROW_CONTENT_MIN
  if (contentWidth >= narrowMin) return 'narrow'

  return 'xs'
}

/**
 * 从 TopBar 外层容器测量快照计算会话标题组可用宽度。
 * 扣减量全部采用非 `compactBar` 基准内边距与固定间距，避免紧凑态切换反过来影响测量结果。
 */
export function computeTopBarContentWidth(metrics: TopBarOuterMetrics): number {
  if (!Number.isFinite(metrics.outerWidth) || metrics.outerWidth <= 0) return 0
  const padLeft = Number.isFinite(metrics.padLeft) && metrics.padLeft > 0 ? metrics.padLeft : 0
  const padRight = Number.isFinite(metrics.padRight) && metrics.padRight > 0 ? metrics.padRight : 0
  const cornerSpace =
    Number.isFinite(metrics.cornerSpace) && metrics.cornerSpace > 0 ? metrics.cornerSpace : 0
  const toolsWidth =
    Number.isFinite(metrics.toolsWidth) && metrics.toolsWidth > 0 ? metrics.toolsWidth : 0
  // 计入左上角占位区、主标题组与右侧工具区之间的基准 flex 间距。
  const chromeGap =
    (cornerSpace > 0 ? TOP_BAR_CHROME_GAP : 0) + (toolsWidth > 0 ? TOP_BAR_CHROME_GAP : 0)
  return Math.max(
    0,
    Math.floor(metrics.outerWidth - padLeft - padRight - cornerSpace - toolsWidth - chromeGap),
  )
}

function chipCompactWidth(chip: HeaderChipDescriptor, tier: Exclude<HeaderTier, 'wide'>): number {
  if (tier === 'mid' && chip.midWidth !== undefined) return chip.midWidth
  if (chip.iconWidth !== undefined) {
    if (tier === 'xs') return chip.iconWidth
    if (tier === 'narrow' && chip.iconAtNarrow) return chip.iconWidth
  }
  return chip.compactWidth
}

function sumWidths(widths: readonly number[], gap: number): number {
  if (widths.length === 0) return 0
  let total = 0
  for (let i = 0; i < widths.length; i++) {
    total += widths[i]!
    if (i > 0) total += gap
  }
  return total
}

/**
 * Computes the top bar density tier and which chips stay visible vs fold into the `+N` overflow
 * pill, preserving original document order for both groups and protecting the session title.
 */
export function computeSessionHeaderLayout({
  contentWidth,
  hasCrumb,
  hasRoundBadge,
  chips,
  previousTier,
}: SessionHeaderLayoutInput): SessionHeaderLayout {
  const allIds = chips.map((c) => c.id)
  if (contentWidth === null || !Number.isFinite(contentWidth) || contentWidth <= 0) {
    return { tier: 'wide', visibleIds: allIds, hiddenIds: [] }
  }

  if (chips.length === 0) {
    const tier: HeaderTier =
      contentWidth >= WIDE_CONTENT_MIN ? 'wide' : resolveNonWideTier(contentWidth, previousTier)
    return { tier, visibleIds: [], hiddenIds: [] }
  }

  // Try full-label `wide` layout first when the bar has enough room and all full chips fit beside
  // a readable title.
  const wideChrome =
    WIDE_CHROME_BASE + (hasCrumb ? WIDE_CRUMB_WIDTH : 0) + (hasRoundBadge ? ROUND_BADGE_WIDE : 0)
  const wideChipBudget = contentWidth - wideChrome - WIDE_TITLE_MIN
  const fullTotal = sumWidths(
    chips.map((c) => c.fullWidth),
    WIDE_CHIP_GAP,
  )
  if (contentWidth >= WIDE_CONTENT_MIN && fullTotal <= wideChipBudget) {
    return { tier: 'wide', visibleIds: allIds, hiddenIds: [] }
  }

  // 其余情况进入非 `wide` 紧凑档位，并应用 `compactBar` 24px 滞回区间防止临界宽度振荡。
  const tier = resolveNonWideTier(contentWidth, previousTier)

  const compactChrome =
    COMPACT_CHROME_BASE +
    (hasCrumb ? (tier === 'mid' ? WIDE_CRUMB_WIDTH : COMPACT_CRUMB_WIDTH) : 0) +
    (hasRoundBadge ? (tier === 'mid' ? ROUND_BADGE_WIDE : ROUND_BADGE_COMPACT) : 0)
  const titleMin =
    tier === 'mid' ? MID_TITLE_MIN : tier === 'narrow' ? NARROW_TITLE_MIN : XS_TITLE_MIN
  const compactChipBudget = Math.max(0, contentWidth - compactChrome - titleMin)

  const compactWidths = chips.map((c) => chipCompactWidth(c, tier))
  const compactTotal = sumWidths(compactWidths, COMPACT_CHIP_GAP)

  if (compactTotal <= compactChipBudget) {
    return { tier, visibleIds: allIds, hiddenIds: [] }
  }

  // Avoid replacing a single nearly-fitting or narrower-than-`+1` compact chip with `+1`.
  if (
    chips.length === 1 &&
    (compactTotal <= compactChipBudget + 8 || compactTotal <= OVERFLOW_CHIP_WIDTH)
  ) {
    return { tier, visibleIds: allIds, hiddenIds: [] }
  }

  // Retain highest-priority chips in strict priority order while reserving room for `+N`.
  // Breaking on the first chip that does not fit avoids priority inversions where a lower-priority
  // chip stays visible while a higher-priority one is hidden.
  const ranked = chips
    .map((chip, index) => ({ chip, index, width: compactWidths[index]! }))
    .sort((a, b) => a.chip.priority - b.chip.priority || a.index - b.index)

  const keep = new Set<HeaderChipId>()
  let used = OVERFLOW_CHIP_WIDTH
  for (const entry of ranked) {
    const added = entry.width + COMPACT_CHIP_GAP
    if (used + added <= compactChipBudget) {
      keep.add(entry.chip.id)
      used += added
    } else {
      break
    }
  }

  const visibleIds: HeaderChipId[] = []
  const hiddenIds: HeaderChipId[] = []
  for (const chip of chips) {
    if (keep.has(chip.id)) visibleIds.push(chip.id)
    else hiddenIds.push(chip.id)
  }

  // If every chip somehow stayed visible, drop the overflow reservation cleanly.
  if (hiddenIds.length === 0) {
    return { tier, visibleIds: allIds, hiddenIds: [] }
  }

  return { tier, visibleIds, hiddenIds }
}

interface MeasuredHeaderState {
  contentWidth: number | null
  /** 经 24px 滞回锁定后的非 `wide` 密度档位，跨次测量保持单调稳定。 */
  nonWideTier: Exclude<HeaderTier, 'wide'> | null
}

function sameHeaderLayout(a: SessionHeaderLayout, b: SessionHeaderLayout): boolean {
  return (
    a.tier === b.tier &&
    a.visibleIds.length === b.visibleIds.length &&
    a.hiddenIds.length === b.hiddenIds.length &&
    a.visibleIds.every((id, index) => id === b.visibleIds[index]) &&
    a.hiddenIds.every((id, index) => id === b.hiddenIds[index])
  )
}

/**
 * 观察不受 `compactBar` 内边距影响的 TopBar 外层容器宽度（扣除固定基准内边距、左上角占位区与右侧
 * `.kp-bar-tools`），结合 24px 滞回区间重算会话标题栏密度档位与芯片显隐分布。
 */
export function useSessionHeaderLayout(
  groupRef: RefObject<HTMLElement | null>,
  {
    hasCrumb,
    hasRoundBadge,
    chips,
  }: {
    hasCrumb: boolean
    hasRoundBadge: boolean
    chips: readonly HeaderChipDescriptor[]
  },
): SessionHeaderLayout {
  const measuredRef = useRef<MeasuredHeaderState>({
    contentWidth: null,
    nonWideTier: null,
  })
  const inputsRef = useRef({ hasCrumb, hasRoundBadge, chips })
  const [layout, setLayout] = useState<SessionHeaderLayout>(() =>
    computeSessionHeaderLayout({
      contentWidth: null,
      hasCrumb,
      hasRoundBadge,
      chips,
      previousTier: null,
    }),
  )

  useLayoutEffect(() => {
    inputsRef.current = { hasCrumb, hasRoundBadge, chips }
    const next = computeSessionHeaderLayout({
      contentWidth: measuredRef.current.contentWidth,
      hasCrumb,
      hasRoundBadge,
      chips,
      previousTier: measuredRef.current.nonWideTier,
    })
    setLayout((prev) => (sameHeaderLayout(prev, next) ? prev : next))
  }, [hasCrumb, hasRoundBadge, chips])

  useLayoutEffect(() => {
    const group = groupRef.current
    const bar = group?.closest('header')
    if (!bar) return

    let observer: ResizeObserver | null = null
    let observedCorner: HTMLElement | null = null

    const syncCornerObserver = () => {
      if (!observer) return
      const nextCorner = bar.querySelector<HTMLElement>('[data-corner-space]')
      if (nextCorner === observedCorner) return
      if (observedCorner) observer.unobserve(observedCorner)
      if (nextCorner) observer.observe(nextCorner)
      observedCorner = nextCorner
    }

    const measure = () => {
      syncCornerObserver()
      const metrics = measureTopBarOuterMetrics(bar)
      // 忽略主列折叠或最大化隐藏期间的 0 宽度测量，避免误将滞回档位污染为 `xs`。
      if (metrics.outerWidth <= 0) return
      const nextWidth = computeTopBarContentWidth(metrics)
      const prev = measuredRef.current
      const nextTier = nextWidth > 0 ? resolveNonWideTier(nextWidth, prev.nonWideTier) : null
      if (prev.contentWidth === nextWidth && prev.nonWideTier === nextTier) return
      measuredRef.current = { contentWidth: nextWidth, nonWideTier: nextTier }
      const { hasCrumb: curCrumb, hasRoundBadge: curBadge, chips: curChips } = inputsRef.current
      const next = computeSessionHeaderLayout({
        contentWidth: nextWidth,
        hasCrumb: curCrumb,
        hasRoundBadge: curBadge,
        chips: curChips,
        previousTier: nextTier,
      })
      setLayout((current) => (sameHeaderLayout(current, next) ? current : next))
    }

    const resizeDefer = createShellResizeDeferrer(bar, measure)
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (resizeDefer.defer()) return
        measure()
      })
      observeTopBarOuterContainer(observer, bar)
      const tools = bar.querySelector<HTMLElement>('.kp-bar-tools')
      if (tools) observer.observe(tools)
    }
    measure()
    return () => {
      resizeDefer.dispose()
      observer?.disconnect()
    }
  }, [groupRef])

  return layout
}
