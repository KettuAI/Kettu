import { readTranslateX } from '@renderer/features/shell/side-panel-glide'
import { MIN_FLOATING_BOARD_STAGE_PX } from '@renderer/stores/view'

/** Matches the side panel's column glide duration. */
export const FLOATING_BOARD_GLIDE_MS = 420

/** Duration of each floating card's individual slide during staggered open/close. */
export const FLOATING_CARD_GLIDE_MS = 300

/** Maximum per-card stagger step (ms); compressed automatically if many cards exist so all settle within `FLOATING_BOARD_GLIDE_MS`. */
export const FLOATING_CARD_STAGGER_MS = 35

/** Selector matching each individual floating rail card in top-to-bottom visual order. */
export const FLOATING_CARD_SELECTOR =
  '.kb-floating-rail .kb-project-card, .kb-floating-rail .kb-float-sections > .kb-rail-slot'

/** Easing curve matching `--ease` (`--ease-out-quint`) in `globals.css`. */
export const FLOATING_BOARD_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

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

export interface FloatingBoardGlideState {
  sessionId: string
  /** Keeps the floating rail mounted while gliding closed. */
  held: boolean
  /** Applies `data-floating-board="true"` immediately on open and removes it immediately on close. */
  open: boolean
  glide: FloatingBoardGlideDirection | null
  available: boolean
}

export interface FloatingBoardGlideInput {
  sessionId: string
  open: boolean
  available: boolean
  reducedMotion: boolean
}

/** Initial glide state matching the first rendered session stage. */
export function initialFloatingBoardGlideState(
  sessionId: string,
  open: boolean,
  available: boolean,
): FloatingBoardGlideState {
  const effectiveOpen = available && open
  return {
    sessionId,
    held: effectiveOpen,
    open: effectiveOpen,
    glide: null,
    available,
  }
}

/**
 * Pure state transition for the floating board glide controller.
 * Opening or closing on the same wide stage glides smoothly; switching sessions, crossing the
 * narrow-stage threshold or board placement, and reduced-motion snap immediately; interrupting an
 * active glide reverses cleanly.
 */
export function nextFloatingBoardGlideState(
  current: FloatingBoardGlideState,
  input: FloatingBoardGlideInput,
): FloatingBoardGlideState {
  const effectiveOpen = input.available && input.open
  if (input.sessionId !== current.sessionId || input.available !== current.available) {
    return {
      sessionId: input.sessionId,
      held: effectiveOpen,
      open: effectiveOpen,
      glide: null,
      available: input.available,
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

/** Finalizes the active floating board glide once its timer elapses. */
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
  return Math.min(Math.max(value, min), max)
}

/** Extracts the horizontal translation in px from either a computed `transform` matrix or `translate` value. */
export function readCssTranslateX(value: string | null | undefined): number {
  if (!value || value === 'none') return 0
  if (value.startsWith('matrix')) return readTranslateX(value)
  const first = value.trim().split(/\s+/)[0]
  const px = first ? Number.parseFloat(first) : Number.NaN
  return Number.isFinite(px) ? px : 0
}

/** Parses a computed CSS `opacity` value into `[0, 1]`. */
export function readCssOpacity(value: string | null | undefined, fallback: number): number {
  const parsed = value ? Number.parseFloat(value) : Number.NaN
  return Number.isFinite(parsed) ? clamp(parsed, 0, 1) : fallback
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
  contentShift: number
  scrollerShift: number
  findShift: number
}

/** Horizontal column padding (`px-8` = 32px per side) around `--thread-column`. */
const COLUMN_HORIZONTAL_PADDING_PX = 64

/** Computes the exact rail travel and horizontal shifts for the thread column, scroller button, and find bar. */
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
  if (overlay || stageWidth < MIN_FLOATING_BOARD_STAGE_PX) {
    return {
      railWidth: safeRail,
      railTravel,
      contentShift: 0,
      scrollerShift: 0,
      findShift: 0,
    }
  }
  let contentShift = safeRail / 2
  if (maxColumnWidth !== null && Number.isFinite(maxColumnWidth) && maxColumnWidth > 0) {
    const closedRoom = Math.max(0, stageWidth - safeGutter - COLUMN_HORIZONTAL_PADDING_PX)
    const openRoom = Math.max(0, stageWidth - safeGutter - safeRail - COLUMN_HORIZONTAL_PADDING_PX)
    const leftClosed = Math.max(0, (closedRoom - maxColumnWidth) / 2)
    const leftOpen = Math.max(0, (openRoom - maxColumnWidth) / 2)
    contentShift = Math.max(0, leftClosed - leftOpen)
  }
  return {
    railWidth: safeRail,
    railTravel,
    contentShift,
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
  railTx: number
  railOpacity: number
  cards: readonly FloatingBoardCardState[]
  contentTx: number
  scrollerTx: number
  findTx: number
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
  contentFromX: number
}

const GLIDE_CSS_VARS = [
  '--kb-rail-from-x',
  '--kb-rail-to-x',
  '--kb-rail-from-opacity',
  '--kb-content-from-x',
  '--kb-scroller-from-x',
  '--kb-find-from-x',
] as const

const CARD_CSS_VARS = ['--kb-card-from-x', '--kb-card-from-opacity', '--kb-card-delay'] as const

/** Computes per-card stagger delay step (ms) so the last card finishes within `FLOATING_BOARD_GLIDE_MS`. */
export function cardStaggerStepMs(cardCount: number): number {
  if (cardCount <= 1) return 0
  const maxTotalDelay = Math.max(0, FLOATING_BOARD_GLIDE_MS - FLOATING_CARD_GLIDE_MS)
  return Math.min(FLOATING_CARD_STAGGER_MS, maxTotalDelay / (cardCount - 1))
}

/**
 * Sets compositor animation start/end CSS custom properties and `data-board-glide-ready="true"`
 * before paint so the stage shifts at its target width once without per-frame layout reflow.
 * Individual floating cards receive sequential stagger delays (top-to-bottom on open, bottom-to-top on close).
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
    return { ready: false, contentFromX: 0 }
  }
  const { railTravel, contentShift, scrollerShift, findShift } = computeFloatingBoardMetrics({
    stageWidth,
    gutterPx,
    railWidth,
    maxColumnWidth,
    overlay,
  })
  let contentFromX: number
  const stepMs = cardStaggerStepMs(cards.length)

  if (glide === 'open') {
    const prev = interrupted?.direction === 'close' ? interrupted : null
    const railFromX = prev ? clamp(prev.railTx, 0, railTravel) : railTravel
    const railFromOpacity = prev ? clamp(prev.railOpacity, 0, 1) : 0
    contentFromX = prev ? clamp(contentShift + prev.contentTx, 0, contentShift) : contentShift
    const scrollerFromX = prev
      ? clamp(scrollerShift + prev.scrollerTx, 0, scrollerShift)
      : scrollerShift
    const findFromX = prev ? clamp(findShift + prev.findTx, 0, findShift) : findShift
    stage.style.setProperty('--kb-rail-from-x', `${railFromX}px`)
    stage.style.removeProperty('--kb-rail-to-x')
    stage.style.setProperty('--kb-rail-from-opacity', `${railFromOpacity}`)
    stage.style.setProperty('--kb-content-from-x', `${contentFromX}px`)
    stage.style.setProperty('--kb-scroller-from-x', `${scrollerFromX}px`)
    stage.style.setProperty('--kb-find-from-x', `${findFromX}px`)

    cards.forEach((card, index) => {
      const prevCard = prev?.cards[index]
      const cardFromX = prevCard ? clamp(prevCard.tx, 0, railTravel) : railTravel
      const cardFromOpacity = prevCard ? clamp(prevCard.opacity, 0, 1) : 0
      const delayMs = Math.round(index * stepMs)
      card.style.setProperty('--kb-card-from-x', `${cardFromX}px`)
      card.style.setProperty('--kb-card-from-opacity', `${cardFromOpacity}`)
      card.style.setProperty('--kb-card-delay', `${delayMs}ms`)
    })
  } else {
    const prev = interrupted?.direction === 'open' ? interrupted : null
    const railFromX = prev ? clamp(prev.railTx, 0, railTravel) : 0
    const railFromOpacity = prev ? clamp(prev.railOpacity, 0, 1) : 1
    contentFromX = prev ? clamp(prev.contentTx - contentShift, -contentShift, 0) : -contentShift
    const scrollerFromX = prev
      ? clamp(prev.scrollerTx - scrollerShift, -scrollerShift, 0)
      : -scrollerShift
    const findFromX = prev ? clamp(prev.findTx - findShift, -findShift, 0) : -findShift
    stage.style.setProperty('--kb-rail-from-x', `${railFromX}px`)
    stage.style.setProperty('--kb-rail-to-x', `${railTravel}px`)
    stage.style.setProperty('--kb-rail-from-opacity', `${railFromOpacity}`)
    stage.style.setProperty('--kb-content-from-x', `${contentFromX}px`)
    stage.style.setProperty('--kb-scroller-from-x', `${scrollerFromX}px`)
    stage.style.setProperty('--kb-find-from-x', `${findFromX}px`)

    let visibleFollowing = 0
    for (let index = cards.length - 1; index >= 0; index--) {
      const card = cards[index]!
      const prevCard = prev?.cards[index]
      const cardFromX = prevCard ? clamp(prevCard.tx, 0, railTravel) : 0
      const cardFromOpacity = prevCard ? clamp(prevCard.opacity, 0, 1) : 1
      const delayMs = cardFromOpacity > 0.02 ? Math.round(visibleFollowing * stepMs) : 0
      if (cardFromOpacity > 0.02) visibleFollowing += 1
      card.style.setProperty('--kb-card-from-x', `${cardFromX}px`)
      card.style.setProperty('--kb-card-from-opacity', `${cardFromOpacity}`)
      card.style.setProperty('--kb-card-delay', `${delayMs}ms`)
    }
  }
  stage.dataset.boardGlideDir = glide
  stage.dataset.boardGlideReady = 'true'
  return { ready: true, contentFromX }
}

/** Removes all temporary floating board glide attributes and CSS custom properties. */
export function clearFloatingBoardGlideDom(
  stage: FloatingBoardDomElement | null,
  cards: readonly FloatingBoardDomElement[] = [],
): void {
  if (stage) {
    delete stage.dataset.boardGlideDir
    delete stage.dataset.boardGlideReady
    for (const name of GLIDE_CSS_VARS) stage.style.removeProperty(name)
  }
  for (const card of cards) {
    for (const name of CARD_CSS_VARS) card.style.removeProperty(name)
  }
}
