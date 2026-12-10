import { readTranslateX } from '@renderer/features/shell/side-panel-glide'
import { MIN_FLOATING_BOARD_STAGE_PX } from '@renderer/stores/view'

/** 对齐侧边面板的列宽滑移动效总时长（ms）。 */
export const FLOATING_BOARD_GLIDE_MS = 420

/** 交错展开/收起时单张悬浮卡片的滑行时长（ms）。 */
export const FLOATING_CARD_GLIDE_MS = 300

/** 卡片间最大交错步长（ms）；卡片较多时自动压缩以确保全部在 `FLOATING_BOARD_GLIDE_MS` 内落位。 */
export const FLOATING_CARD_STAGGER_MS = 35

/** 按自上而下视觉顺序匹配每张悬浮看板卡片的选择器（限定直接子代路径，避免深度扫树）。 */
export const FLOATING_CARD_SELECTOR =
  '.kb-floating-rail > .kb-floating-scroll > .kb-float-stack > .kb-project-card, .kb-floating-rail > .kb-floating-scroll > .kb-float-stack > .kb-float-sections > .kb-rail-slot'

/** 打开时的缓动曲线，与 `globals.css` 中的 `--ease`（`--ease-out-quint`）保持一致。 */
export const FLOATING_BOARD_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

/** 关闭时的缓动曲线，与悬浮卡片退场曲线保持同频，避免对话侧提前放开与滑出中的卡片重叠。 */
export const FLOATING_BOARD_CLOSE_EASING = 'cubic-bezier(0.32, 0, 0.24, 1)'

/** 窄窗叠层模式下被压缩的溢出分区卡片最小可见高度（px），避免多卡同时展开时被过度压扁。 */
export const OVERLAY_MIN_SECTION_HEIGHT_PX = 128

/**
 * 窄窗叠层模式水填充高度分配：
 * - 总自然高度未超出消息区预算时，全部返回 `null`（所有卡片按自然高度完整展开）。
 * - 总自然高度超出预算时，优先保留低于均分上限的短卡片原高，仅对超出上限的长分区卡片统一限高，
 *   让每张卡片保留完整上下圆角并在卡片内部局部滚动；极端矮屏时保底 `minCardPx` 并交由外轨兜底滚动。
 */
export function computeOverlaySectionMaxHeights(
  budgetPx: number,
  naturalHeights: readonly number[],
  minCardPx: number = OVERLAY_MIN_SECTION_HEIGHT_PX,
): (number | null)[] {
  const count = naturalHeights.length
  if (count === 0 || !Number.isFinite(budgetPx) || budgetPx <= 0) {
    return Array.from({ length: count }, () => null)
  }

  const heights = naturalHeights.map((h) => (Number.isFinite(h) && h > 0 ? Math.ceil(h) : 0))
  const total = heights.reduce((sum, h) => sum + h, 0)
  if (total <= budgetPx) {
    return Array.from({ length: count }, () => null)
  }

  const sorted = heights
    .map((height, index) => ({ index, height }))
    .sort((a, b) => a.height - b.height)

  let used = 0
  let left = count
  let cap: number | null = null

  for (const item of sorted) {
    const share = Math.floor((budgetPx - used) / left)
    if (item.height <= share) {
      used += item.height
      left -= 1
      continue
    }
    cap = Math.max(minCardPx, share)
    break
  }

  if (cap === null) {
    return Array.from({ length: count }, () => null)
  }

  return heights.map((h) => (h > cap ? cap : null))
}

export type FloatingBoardGlideDirection = 'open' | 'close'

/**
 * 对话侧在悬浮看板开关期间采用的纯合成层过渡模式：
 * - `shift`：列宽已落定且无需右缘裁切（打开全场景、宽屏关闭、窄窗叠层关闭），仅走合成层 `transform`；
 * - `clip`：列宽发生扩张的关闭场景（默认 1280px 窗口、宽栏模式、拖宽列等），列宽一次性落定到目标宽度，
 *   对话列仅走合成层 `transform`，同时外层容器通过合成层 `clip-path` 随滑出卡片同步揭示右缘，全程零重排。
 */
export type FloatingBoardGlideMode = 'shift' | 'clip'

export interface FloatingBoardGlideState {
  sessionId: string
  /** 关闭滑出期间保持悬浮轨挂载，待退场动画结束再卸载。 */
  held: boolean
  /** 语义打开状态；视觉留白与宽度由过渡动画平滑衔接，避免第 0 帧瞬切。 */
  open: boolean
  glide: FloatingBoardGlideDirection | null
  available: boolean
  /** 是否处于窄窗叠层模式；跨越 720px 阈值切换叠层/并排时跳过开合滑移，避免几何混用。 */
  overlay: boolean
}

export interface FloatingBoardGlideInput {
  sessionId: string
  open: boolean
  available: boolean
  overlay?: boolean
  reducedMotion: boolean
}

/** 构造与首帧渲染一致的悬浮看板滑移初始状态。 */
export function initialFloatingBoardGlideState(
  sessionId: string,
  open: boolean,
  available: boolean,
  overlay = false,
): FloatingBoardGlideState {
  const effectiveOpen = available && open
  return {
    sessionId,
    held: effectiveOpen,
    open: effectiveOpen,
    glide: null,
    available,
    overlay: available && overlay,
  }
}

/**
 * 悬浮看板滑移控制器的纯状态迁移函数：
 * - 同会话、同布局模式下打开或关闭触发平滑过渡；
 * - 切换会话、切换悬浮/停靠可用性、进入/退出窄窗叠层模式或开启减少动态效果时直接落位；
 * - 动画进行中再次点击可对称打断并平滑反向衔接。
 */
export function nextFloatingBoardGlideState(
  current: FloatingBoardGlideState,
  input: FloatingBoardGlideInput,
): FloatingBoardGlideState {
  const effectiveOpen = input.available && input.open
  const effectiveOverlay = input.available && (input.overlay ?? false)
  if (
    input.sessionId !== current.sessionId ||
    input.available !== current.available ||
    effectiveOverlay !== current.overlay
  ) {
    return {
      sessionId: input.sessionId,
      held: effectiveOpen,
      open: effectiveOpen,
      glide: null,
      available: input.available,
      overlay: effectiveOverlay,
    }
  }
  if (!input.available) return current
  if (effectiveOpen && !current.open) {
    return {
      ...current,
      held: true,
      open: true,
      glide: input.reducedMotion ? null : 'open',
    }
  }
  if (!effectiveOpen && current.open) {
    if (input.reducedMotion) {
      return {
        ...current,
        held: false,
        open: false,
        glide: null,
      }
    }
    return {
      ...current,
      held: true,
      open: false,
      glide: 'close',
    }
  }
  return current
}

/** 滑移计时器结束后收敛当前过渡状态（关闭结束时释放挂载）。 */
export function finishFloatingBoardGlideState(
  current: FloatingBoardGlideState,
): FloatingBoardGlideState {
  if (!current.glide) return current
  if (current.glide === 'close') {
    return {
      ...current,
      held: false,
      glide: null,
    }
  }
  return {
    ...current,
    glide: null,
  }
}

function clamp(value: number, min: number, max: number): number {
  const clamped = Math.min(Math.max(value, min), max)
  return clamped === 0 ? 0 : clamped
}

/** 从计算后的 CSS `transform` 矩阵或 `translate` 属性值中提取水平位移（px）。 */
export function readCssTranslateX(value: string | null | undefined): number {
  if (!value || value === 'none') return 0
  if (value.startsWith('matrix')) return readTranslateX(value)
  const first = value.trim().split(/\s+/)[0]
  const px = first ? Number.parseFloat(first) : Number.NaN
  return Number.isFinite(px) ? px : 0
}

/** 将计算后的 CSS 像素长度（如 `paddingRight`）解析为有限非负数值。 */
export function readCssPx(value: string | null | undefined, fallback = 0): number {
  const parsed = value ? Number.parseFloat(value) : Number.NaN
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** 将计算后的 CSS `opacity` 字符串解析并钳位到 `[0, 1]`。 */
export function readCssOpacity(value: string | null | undefined, fallback: number): number {
  const parsed = value ? Number.parseFloat(value) : Number.NaN
  return Number.isFinite(parsed) ? clamp(parsed, 0, 1) : fallback
}

/** 从计算后的 CSS `clip-path: inset(...)` 中解析右侧裁切像素值（px）。 */
export function readCssClipInsetRight(value: string | null | undefined): number | null {
  if (!value || value === 'none') return null
  const match = value.trim().match(/^inset\(([^)]+)\)$/)
  if (!match) return null
  const rawArgs = match[1]!.split(/\bround\b/i)[0]?.trim()
  if (!rawArgs) return null
  const parts = rawArgs.split(/\s+/).filter(Boolean)
  const rightToken = parts.length === 1 ? parts[0] : parts[1]
  if (!rightToken || rightToken.endsWith('%')) return null
  const parsed = Number.parseFloat(rightToken)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

export interface FloatingBoardMetricsInput {
  stageWidth: number
  gutterPx: number
  railWidth: number
  maxColumnWidth: number | null
  overlay?: boolean
}

export interface FloatingBoardMetrics {
  railWidth: number
  railTravel: number
  /** 对话列在关闭/打开之间的纯左缘居中位移（px）。 */
  contentShift: number
  /** 对话列在关闭时的实际内容宽度（px）。 */
  closedColumnWidth: number
  /** 对话列在打开时的实际内容宽度（px）。 */
  openColumnWidth: number
  /** 对话列因开启悬浮看板导致的实际收窄/扩张幅度（px）。 */
  widthDelta: number
  /** 是否发生实际列宽变化；为 true 时关闭过渡需通过合成层 `clip-path` 衔接右缘揭示。 */
  resizesContent: boolean
  scrollerShift: number
  findShift: number
}

/** 对话列左右固定内边距之和（`px-8` = 左右各 32px）。 */
const COLUMN_HORIZONTAL_PADDING_PX = 64

/** 忽略亚像素舍入抖动的列宽变化阈值（px）。 */
const COLUMN_WIDTH_RESIZE_EPSILON_PX = 0.5

/** 计算悬浮看板轨道行程、对话列位移与列宽变化幅度，以及回底按钮和查找栏的同步位移。 */
export function computeFloatingBoardMetrics({
  stageWidth,
  gutterPx,
  railWidth,
  maxColumnWidth,
  overlay = false,
}: FloatingBoardMetricsInput): FloatingBoardMetrics {
  const safeRail = railWidth > 0 ? railWidth : clamp(stageWidth * 0.3, 296, 352)
  const safeGutter = Number.isFinite(gutterPx) && gutterPx >= 0 ? gutterPx : 0
  const railTravel = safeRail + safeGutter
  const closedRoom = Math.max(0, stageWidth - safeGutter - COLUMN_HORIZONTAL_PADDING_PX)
  const hasMaxCol = maxColumnWidth !== null && Number.isFinite(maxColumnWidth) && maxColumnWidth > 0
  if (overlay || stageWidth < MIN_FLOATING_BOARD_STAGE_PX) {
    const colWidth = hasMaxCol ? Math.min(closedRoom, maxColumnWidth) : closedRoom
    return {
      railWidth: safeRail,
      railTravel,
      contentShift: 0,
      closedColumnWidth: colWidth,
      openColumnWidth: colWidth,
      widthDelta: 0,
      resizesContent: false,
      scrollerShift: 0,
      findShift: 0,
    }
  }
  const openRoom = Math.max(0, stageWidth - safeGutter - safeRail - COLUMN_HORIZONTAL_PADDING_PX)
  let contentShift = safeRail / 2
  let closedColumnWidth = closedRoom
  let openColumnWidth = openRoom
  let widthDelta = 0
  if (hasMaxCol) {
    closedColumnWidth = Math.min(closedRoom, maxColumnWidth)
    openColumnWidth = Math.min(openRoom, maxColumnWidth)
    const leftClosed = Math.max(0, (closedRoom - closedColumnWidth) / 2)
    const leftOpen = Math.max(0, (openRoom - openColumnWidth) / 2)
    contentShift = Math.max(0, leftClosed - leftOpen)
    widthDelta = Math.max(0, closedColumnWidth - openColumnWidth)
  }
  return {
    railWidth: safeRail,
    railTravel,
    contentShift,
    closedColumnWidth,
    openColumnWidth,
    widthDelta,
    resizesContent: widthDelta > COLUMN_WIDTH_RESIZE_EPSILON_PX,
    scrollerShift: safeRail / 2,
    findShift: safeRail,
  }
}

export interface FloatingBoardDomElement {
  dataset: Record<string, string | undefined>
  style: {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  }
}

export interface FloatingBoardCardState {
  tx: number
  opacity: number
}

export interface FloatingBoardInterruptedValues {
  direction: FloatingBoardGlideDirection
  mode?: FloatingBoardGlideMode
  /** 被打断瞬间外层容器实时生效的右侧 `clip-path` 裁切宽度（px）。 */
  clipRight?: number | null
  railTx: number
  railOpacity: number
  cards: readonly FloatingBoardCardState[]
  contentTx: number
  scrollerTx: number | null
  findTx: number | null
}

export interface PrepareFloatingBoardGlideOptions {
  stage: FloatingBoardDomElement
  cards?: readonly FloatingBoardDomElement[]
  glide: FloatingBoardGlideDirection
  stageWidth: number
  gutterPx: number
  railWidth: number
  maxColumnWidth: number | null
  overlay?: boolean
  interrupted: FloatingBoardInterruptedValues | null
}

export interface PreparedFloatingBoardGlide {
  ready: boolean
  mode: FloatingBoardGlideMode
  contentFromX: number
  clipFrom: number
  scrollerFromX: number
  findFromX: number
}

const GLIDE_CSS_VARS = [
  '--kb-rail-from-x',
  '--kb-rail-to-x',
  '--kb-rail-from-opacity',
  '--kb-content-from-x',
  '--kb-clip-from',
  '--kb-scroller-from-x',
  '--kb-find-from-x',
] as const

const CARD_CSS_VARS = ['--kb-card-from-x', '--kb-card-from-opacity', '--kb-card-delay'] as const

/** 计算单卡交错延迟步长（ms），确保最后一张卡片也在 `FLOATING_BOARD_GLIDE_MS` 内落位。 */
export function cardStaggerStepMs(cardCount: number): number {
  if (cardCount <= 1) return 0
  const maxTotalDelay = Math.max(0, FLOATING_BOARD_GLIDE_MS - FLOATING_CARD_GLIDE_MS)
  return Math.min(FLOATING_CARD_STAGGER_MS, maxTotalDelay / (cardCount - 1))
}

/** 从被打断的动画快照中读取最靠左卡片当前的水平位移（px），用于对齐右缘裁切与残余进度。 */
function resolveLeadingRailTx(prev: FloatingBoardInterruptedValues, railTravel: number): number {
  if (prev.cards.length > 0) {
    let leading = railTravel
    for (const card of prev.cards) {
      const tx = clamp(card.tx, 0, railTravel)
      if (tx < leading) leading = tx
    }
    return leading
  }
  return clamp(prev.railTx, 0, railTravel)
}

/**
 * 在首帧绘制前写入悬浮看板开关所需的纯合成层 CSS 变量与状态标记：
 * - 对话列宽在布局阶段一次性落定到目标宽度，过渡期间绝不动画任何触发布局的重排属性；
 * - 打开与关闭均通过合成层 `transform` 平滑衔接对话列、回底按钮与查找栏位置；
 * - 关闭且列宽实际扩张时，外层容器额外通过合成层 `clip-path` 随滑出卡片同步揭示右缘；
 * - 悬浮卡片按打开自上而下、关闭自下而上的顺序交错滑行，并支持任意时刻快速连点无缝反向接续。
 */
export function prepareFloatingBoardGlideDom({
  stage,
  cards = [],
  glide,
  stageWidth,
  gutterPx,
  railWidth,
  maxColumnWidth,
  overlay = stageWidth < MIN_FLOATING_BOARD_STAGE_PX,
  interrupted,
}: PrepareFloatingBoardGlideOptions): PreparedFloatingBoardGlide {
  if (!Number.isFinite(stageWidth) || stageWidth <= 0) {
    clearFloatingBoardGlideDom(stage, cards)
    return {
      ready: false,
      mode: 'shift',
      contentFromX: 0,
      clipFrom: 0,
      scrollerFromX: 0,
      findFromX: 0,
    }
  }
  const {
    railWidth: safeRail,
    railTravel,
    contentShift,
    resizesContent,
    scrollerShift,
    findShift,
  } = computeFloatingBoardMetrics({
    stageWidth,
    gutterPx,
    railWidth,
    maxColumnWidth,
    overlay,
  })
  const stepMs = cardStaggerStepMs(cards.length)
  const reversePrev = interrupted && interrupted.direction !== glide ? interrupted : null
  const samePrev = interrupted && interrupted.direction === glide ? interrupted : null
  const activePrev = reversePrev ?? samePrev

  const leadingPrevTx = activePrev ? resolveLeadingRailTx(activePrev, railTravel) : null
  const prevOpenProgress =
    leadingPrevTx !== null && railTravel > 0 ? clamp(1 - leadingPrevTx / railTravel, 0, 1) : null

  let contentFromX: number
  let clipFrom = 0
  let scrollerFromX: number
  let findFromX: number

  if (glide === 'open') {
    const railFromX = activePrev ? resolveLeadingRailTx(activePrev, railTravel) : railTravel
    const railFromOpacity = activePrev ? clamp(activePrev.railOpacity, 0, 1) : 0

    if (reversePrev) {
      contentFromX = clamp(contentShift + reversePrev.contentTx, 0, contentShift)
    } else if (samePrev) {
      contentFromX = clamp(samePrev.contentTx, 0, contentShift)
    } else {
      contentFromX = contentShift
    }

    const fallbackScroller =
      prevOpenProgress !== null ? (1 - prevOpenProgress) * scrollerShift : scrollerShift
    scrollerFromX = reversePrev
      ? reversePrev.scrollerTx !== null
        ? clamp(scrollerShift + reversePrev.scrollerTx, 0, scrollerShift)
        : clamp(fallbackScroller, 0, scrollerShift)
      : samePrev
        ? samePrev.scrollerTx !== null
          ? clamp(samePrev.scrollerTx, 0, scrollerShift)
          : clamp(fallbackScroller, 0, scrollerShift)
        : scrollerShift

    const fallbackFind = prevOpenProgress !== null ? (1 - prevOpenProgress) * findShift : findShift
    findFromX = reversePrev
      ? reversePrev.findTx !== null
        ? clamp(findShift + reversePrev.findTx, 0, findShift)
        : clamp(fallbackFind, 0, findShift)
      : samePrev
        ? samePrev.findTx !== null
          ? clamp(samePrev.findTx, 0, findShift)
          : clamp(fallbackFind, 0, findShift)
        : findShift

    stage.style.setProperty('--kb-rail-from-x', `${railFromX}px`)
    stage.style.removeProperty('--kb-rail-to-x')
    stage.style.setProperty('--kb-rail-from-opacity', `${railFromOpacity}`)

    cards.forEach((card, index) => {
      const prevCard = activePrev?.cards[index]
      const cardFromX = prevCard ? clamp(prevCard.tx, 0, railTravel) : railTravel
      const cardFromOpacity = prevCard ? clamp(prevCard.opacity, 0, 1) : 0
      const delayMs = Math.round(index * stepMs)
      card.style.setProperty('--kb-card-from-x', `${cardFromX}px`)
      card.style.setProperty('--kb-card-from-opacity', `${cardFromOpacity}`)
      card.style.setProperty('--kb-card-delay', `${delayMs}ms`)
    })
  } else {
    const railFromX = activePrev ? resolveLeadingRailTx(activePrev, railTravel) : 0
    const railFromOpacity = activePrev ? clamp(activePrev.railOpacity, 0, 1) : 1

    if (reversePrev) {
      contentFromX = clamp(reversePrev.contentTx - contentShift, -contentShift, 0)
    } else if (samePrev) {
      contentFromX = clamp(samePrev.contentTx, -contentShift, 0)
    } else {
      contentFromX = contentShift === 0 ? 0 : -contentShift
    }

    if (resizesContent) {
      if (
        samePrev &&
        samePrev.mode === 'clip' &&
        typeof samePrev.clipRight === 'number' &&
        Number.isFinite(samePrev.clipRight)
      ) {
        clipFrom = clamp(samePrev.clipRight, 0, safeRail)
      } else if (activePrev) {
        clipFrom = clamp(safeRail - railFromX, 0, safeRail)
      } else {
        clipFrom = safeRail
      }
    }

    const fallbackScroller =
      prevOpenProgress !== null ? -prevOpenProgress * scrollerShift : -scrollerShift
    scrollerFromX = reversePrev
      ? reversePrev.scrollerTx !== null
        ? clamp(reversePrev.scrollerTx - scrollerShift, -scrollerShift, 0)
        : clamp(fallbackScroller, -scrollerShift, 0)
      : samePrev
        ? samePrev.scrollerTx !== null
          ? clamp(samePrev.scrollerTx, -scrollerShift, 0)
          : clamp(fallbackScroller, -scrollerShift, 0)
        : scrollerShift === 0
          ? 0
          : -scrollerShift

    const fallbackFind = prevOpenProgress !== null ? -prevOpenProgress * findShift : -findShift
    findFromX = reversePrev
      ? reversePrev.findTx !== null
        ? clamp(reversePrev.findTx - findShift, -findShift, 0)
        : clamp(fallbackFind, -findShift, 0)
      : samePrev
        ? samePrev.findTx !== null
          ? clamp(samePrev.findTx, -findShift, 0)
          : clamp(fallbackFind, -findShift, 0)
        : findShift === 0
          ? 0
          : -findShift

    stage.style.setProperty('--kb-rail-from-x', `${railFromX}px`)
    stage.style.setProperty('--kb-rail-to-x', `${railTravel}px`)
    stage.style.setProperty('--kb-rail-from-opacity', `${railFromOpacity}`)

    let visibleFollowing = 0
    for (let index = cards.length - 1; index >= 0; index--) {
      const card = cards[index]!
      const prevCard = activePrev?.cards[index]
      const cardFromX = prevCard ? clamp(prevCard.tx, 0, railTravel) : 0
      const cardFromOpacity = prevCard ? clamp(prevCard.opacity, 0, 1) : 1
      const delayMs = cardFromOpacity > 0.02 ? Math.round(visibleFollowing * stepMs) : 0
      if (cardFromOpacity > 0.02) visibleFollowing += 1
      card.style.setProperty('--kb-card-from-x', `${cardFromX}px`)
      card.style.setProperty('--kb-card-from-opacity', `${cardFromOpacity}`)
      card.style.setProperty('--kb-card-delay', `${delayMs}ms`)
    }
  }

  const hasContentMove = Math.abs(contentFromX) > COLUMN_WIDTH_RESIZE_EPSILON_PX
  const hasClip = glide === 'close' && clipFrom > COLUMN_WIDTH_RESIZE_EPSILON_PX
  const hasScrollerMove = Math.abs(scrollerFromX) > COLUMN_WIDTH_RESIZE_EPSILON_PX
  const hasFindMove = Math.abs(findFromX) > COLUMN_WIDTH_RESIZE_EPSILON_PX
  const mode: FloatingBoardGlideMode = hasClip ? 'clip' : 'shift'

  if (hasContentMove) {
    stage.style.setProperty('--kb-content-from-x', `${contentFromX}px`)
    stage.dataset.boardGlideContent = 'true'
  } else {
    stage.style.removeProperty('--kb-content-from-x')
    delete stage.dataset.boardGlideContent
  }

  if (hasClip) {
    stage.style.setProperty('--kb-clip-from', `${clipFrom}px`)
  } else {
    stage.style.removeProperty('--kb-clip-from')
  }

  if (hasScrollerMove) {
    stage.style.setProperty('--kb-scroller-from-x', `${scrollerFromX}px`)
    stage.dataset.boardGlideScroller = 'true'
  } else {
    stage.style.removeProperty('--kb-scroller-from-x')
    delete stage.dataset.boardGlideScroller
  }

  if (hasFindMove) {
    stage.style.setProperty('--kb-find-from-x', `${findFromX}px`)
    stage.dataset.boardGlideFind = 'true'
  } else {
    stage.style.removeProperty('--kb-find-from-x')
    delete stage.dataset.boardGlideFind
  }

  stage.dataset.boardGlideMode = mode
  stage.dataset.boardGlideDir = glide
  stage.dataset.boardGlideReady = 'true'
  return { ready: true, mode, contentFromX, clipFrom, scrollerFromX, findFromX }
}

/** 清理悬浮看板滑移期间写入的全部临时属性与 CSS 自定义属性。 */
export function clearFloatingBoardGlideDom(
  stage: FloatingBoardDomElement | null,
  cards: readonly FloatingBoardDomElement[] = [],
): void {
  if (stage) {
    delete stage.dataset.boardGlideMode
    delete stage.dataset.boardGlideDir
    delete stage.dataset.boardGlideContent
    delete stage.dataset.boardGlideScroller
    delete stage.dataset.boardGlideFind
    delete stage.dataset.boardGlideReady
    for (const name of GLIDE_CSS_VARS) stage.style.removeProperty(name)
  }
  for (const card of cards) {
    for (const name of CARD_CSS_VARS) card.style.removeProperty(name)
  }
}
