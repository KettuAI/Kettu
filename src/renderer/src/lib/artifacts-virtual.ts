// 产物页行级虚拟化网格纯布局计算模块：
// 支持单网格（最近/名称排序）与多分组可折叠网格（按项目/按会话），提供列数计算、行高估算、
// 虚拟行展平、二分可见窗口裁剪以及虚拟化环境下的二维键盘焦点导航。

export const CARD_MIN_WIDTH = 220
export const GRID_COLUMN_GAP = 14
export const GRID_ROW_GAP = 20
export const GROUP_HEAD_HEIGHT = 28
export const GROUP_FIRST_TOP_GAP = 22
export const GROUP_NEXT_TOP_GAP = 18
/** 「其他」之下各项目、会话小组标题与上方内容的间距。 */
export const GROUP_SUB_TOP_GAP = 12
export const GROUP_HEAD_TO_GRID_GAP = 10
export const SINGLE_GRID_TOP_GAP = 16

/** 卡片垂直方向固定部分高度（边框 2 + 外内边距 12 + 标题元信息区 54 + 预览面板内边距 24）。 */
const CARD_CHROME_HEIGHT = 92
/** 卡片水平方向固定部分宽度（边框 2 + 外内边距 12 + 预览面板内边距 24）。 */
const CARD_HORIZONTAL_CHROME = 38

export interface VirtualGroupInput<T extends { id: string }> {
  key: string
  /** 是否为单一大网格（不渲染分组标题）。 */
  isAll: boolean
  folded: boolean
  artifacts: readonly T[]
  /** 位于上一级标题之下的小组，与上方内容靠得更近。 */
  sub?: boolean
  /** 标题下方不是卡片而是一整块内容（文件夹方块）时的高度。 */
  block?: number
}

export type VirtualRow<T extends { id: string }> =
  | {
      kind: 'group-head'
      key: string
      groupKey: string
      groupIndex: number
      top: number
      height: number
    }
  | {
      kind: 'block'
      key: string
      groupKey: string
      groupIndex: number
      top: number
      height: number
    }
  | {
      kind: 'card-row'
      key: string
      groupKey: string
      groupIndex: number
      items: readonly T[]
      /** 该行第一张卡片在所属分组中的序号。 */
      offset: number
      /** 该行第一张卡片在整个可见流中的序号，用于首屏交错入场动画。 */
      startIndex: number
      top: number
      height: number
    }

export interface CardGridPosition {
  /** 在可聚焦卡片序列中的位置（对应仅包含 card-row 的行序）。 */
  cardRowIndex: number
  /** 在完整虚拟行数组中的索引。 */
  virtualRowIndex: number
  colIndex: number
  top: number
  height: number
}

export interface VirtualGridLayout<T extends { id: string }> {
  cols: number
  cardHeight: number
  rows: VirtualRow<T>[]
  /** 仅包含 card-row 的索引数组，方便方向键跨行跳转。 */
  cardRows: number[]
  positions: Map<string, CardGridPosition>
  totalHeight: number
}

/** 精确对应 CSS `grid-template-columns: repeat(auto-fill, minmax(220px, 1fr))` 与 `column-gap: 14px`。 */
export function computeColumns(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 4
  return Math.max(
    1,
    Math.floor((containerWidth + GRID_COLUMN_GAP) / (CARD_MIN_WIDTH + GRID_COLUMN_GAP)),
  )
}

/** 根据容器宽度与列数估算 16:10 预览卡片的单行高度（真实首行测量就绪后会被精确值覆盖）。 */
export function estimateCardHeight(containerWidth: number, cols: number, uiScale = 1): number {
  const safeWidth = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : 960
  const safeCols = Math.max(1, cols)
  const cardWidth = (safeWidth - GRID_COLUMN_GAP * (safeCols - 1)) / safeCols
  const pageWidth = Math.max(0, cardWidth - CARD_HORIZONTAL_CHROME)
  return Math.round(CARD_CHROME_HEIGHT * uiScale + (pageWidth * 10) / 16)
}

/** 将分组与卡片展平为绝对定位的虚拟行列表，并建立 ID 到坐标的 O(1) 索引。 */
export function buildVirtualGridLayout<T extends { id: string }>(
  groups: readonly VirtualGroupInput<T>[],
  cols: number,
  cardHeight: number,
  headHeight = GROUP_HEAD_HEIGHT,
): VirtualGridLayout<T> {
  const safeCols = Math.max(1, cols)
  const safeHeight = Math.max(120, Math.round(cardHeight))
  const rows: VirtualRow<T>[] = []
  const cardRows: number[] = []
  const positions = new Map<string, CardGridPosition>()

  let y = 0
  let cardSeq = 0

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex]!
    if (group.isAll) {
      if (group.artifacts.length === 0) continue
      y += y === 0 ? SINGLE_GRID_TOP_GAP : GRID_ROW_GAP
    } else {
      y +=
        groupIndex === 0 ? GROUP_FIRST_TOP_GAP : group.sub ? GROUP_SUB_TOP_GAP : GROUP_NEXT_TOP_GAP
      rows.push({
        kind: 'group-head',
        key: `head:${group.key}`,
        groupKey: group.key,
        groupIndex,
        top: y,
        height: headHeight,
      })
      y += headHeight
      if (group.folded) continue
      if (group.block !== undefined) {
        y += GROUP_HEAD_TO_GRID_GAP
        rows.push({
          kind: 'block',
          key: `block:${group.key}`,
          groupKey: group.key,
          groupIndex,
          top: y,
          height: group.block,
        })
        y += group.block
        continue
      }
      if (group.artifacts.length === 0) continue
      y += GROUP_HEAD_TO_GRID_GAP
    }

    const total = group.artifacts.length
    for (let offset = 0; offset < total; offset += safeCols) {
      const items = group.artifacts.slice(offset, offset + safeCols)
      const virtualRowIndex = rows.length
      const cardRowIndex = cardRows.length
      rows.push({
        kind: 'card-row',
        key: `row:${group.key}:${offset}`,
        groupKey: group.key,
        groupIndex,
        items,
        offset,
        startIndex: cardSeq,
        top: y,
        height: safeHeight,
      })
      cardRows.push(virtualRowIndex)
      for (let col = 0; col < items.length; col++) {
        positions.set(items[col]!.id, {
          cardRowIndex,
          virtualRowIndex,
          colIndex: col,
          top: y,
          height: safeHeight,
        })
      }
      cardSeq += items.length
      y += safeHeight
      if (offset + safeCols < total) y += GRID_ROW_GAP
    }
  }

  return {
    cols: safeCols,
    cardHeight: safeHeight,
    rows,
    cardRows,
    positions,
    totalHeight: y,
  }
}

export interface VisibleRange {
  /** 包含的起始行下标。 */
  start: number
  /** 不包含的结束行下标（`rows.slice(start, end)`）。 */
  end: number
}

/** 二分查找视口（叠加前后预渲染缓冲区）内需要挂载的虚拟行区间。 */
export function findVisibleRange<T extends { id: string }>(
  rows: readonly VirtualRow<T>[],
  scrollTop: number,
  viewportHeight: number,
  overscanPx: number,
): VisibleRange {
  const count = rows.length
  if (count === 0) return { start: 0, end: 0 }

  const minY = Math.max(0, scrollTop - overscanPx)
  const maxY = Math.max(0, scrollTop) + Math.max(1, viewportHeight) + overscanPx

  // 查找第一个底边 >= minY 的行
  let lo = 0
  let hi = count
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const row = rows[mid]!
    if (row.top + row.height < minY) lo = mid + 1
    else hi = mid
  }
  const start = lo

  // 查找第一个顶边 > maxY 的行
  lo = start
  hi = count
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid]!.top <= maxY) lo = mid + 1
    else hi = mid
  }
  const end = lo

  return { start, end }
}

export type FocusMoveKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

/** 根据逻辑网格坐标计算键盘方向键移动的目标卡片 ID，无需遍历 DOM 或读取几何矩形。 */
export function resolveCardFocusTarget<T extends { id: string }>(
  layout: VirtualGridLayout<T>,
  fromId: string,
  key: FocusMoveKey,
): { id: string; top: number; height: number } | null {
  const { rows, cardRows, positions } = layout
  if (cardRows.length === 0) return null

  const firstRow = rows[cardRows[0]!]
  const lastRow = rows[cardRows[cardRows.length - 1]!]
  if (!firstRow || firstRow.kind !== 'card-row' || !lastRow || lastRow.kind !== 'card-row') {
    return null
  }

  if (key === 'Home') {
    const item = firstRow.items[0]
    return item ? { id: item.id, top: firstRow.top, height: firstRow.height } : null
  }
  if (key === 'End') {
    const item = lastRow.items[lastRow.items.length - 1]
    return item ? { id: item.id, top: lastRow.top, height: lastRow.height } : null
  }

  const current = positions.get(fromId)
  if (!current) return null

  const curRow = rows[current.virtualRowIndex]
  if (!curRow || curRow.kind !== 'card-row') return null

  if (key === 'ArrowLeft') {
    if (current.colIndex > 0) {
      const item = curRow.items[current.colIndex - 1]!
      return { id: item.id, top: curRow.top, height: curRow.height }
    }
    if (current.cardRowIndex > 0) {
      const prevRow = rows[cardRows[current.cardRowIndex - 1]!]
      if (prevRow && prevRow.kind === 'card-row') {
        const item = prevRow.items[prevRow.items.length - 1]!
        return { id: item.id, top: prevRow.top, height: prevRow.height }
      }
    }
    return null
  }

  if (key === 'ArrowRight') {
    if (current.colIndex + 1 < curRow.items.length) {
      const item = curRow.items[current.colIndex + 1]!
      return { id: item.id, top: curRow.top, height: curRow.height }
    }
    if (current.cardRowIndex + 1 < cardRows.length) {
      const nextRow = rows[cardRows[current.cardRowIndex + 1]!]
      if (nextRow && nextRow.kind === 'card-row') {
        const item = nextRow.items[0]!
        return { id: item.id, top: nextRow.top, height: nextRow.height }
      }
    }
    return null
  }

  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const targetCardRowIdx = current.cardRowIndex + (key === 'ArrowUp' ? -1 : 1)
    if (targetCardRowIdx < 0 || targetCardRowIdx >= cardRows.length) return null
    const targetRow = rows[cardRows[targetCardRowIdx]!]
    if (!targetRow || targetRow.kind !== 'card-row') return null
    const targetCol = Math.min(current.colIndex, targetRow.items.length - 1)
    const item = targetRow.items[targetCol]!
    return { id: item.id, top: targetRow.top, height: targetRow.height }
  }

  return null
}
