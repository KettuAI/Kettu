import { describe, expect, it } from 'vitest'
import {
  buildVirtualGridLayout,
  computeColumns,
  estimateCardHeight,
  findVisibleRange,
  GRID_ROW_GAP,
  GROUP_FIRST_TOP_GAP,
  GROUP_HEAD_HEIGHT,
  GROUP_HEAD_TO_GRID_GAP,
  GROUP_NEXT_TOP_GAP,
  resolveCardFocusTarget,
  SINGLE_GRID_TOP_GAP,
} from './artifacts-virtual'

function makeItems(count: number, prefix = 'art') {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}_${i}` }))
}

describe('artifacts-virtual 虚拟网格布局计算', () => {
  it('精确匹配 repeat(auto-fill, minmax(220px, 1fr)) 与 14px 列间距的列数边界', () => {
    expect(computeColumns(0)).toBe(4)
    expect(computeColumns(200)).toBe(1)
    expect(computeColumns(453)).toBe(1)
    // 2 列最小宽度：2 * 220 + 14 = 454
    expect(computeColumns(454)).toBe(2)
    // 3 列最小宽度：3 * 220 + 28 = 688
    expect(computeColumns(687)).toBe(2)
    expect(computeColumns(688)).toBe(3)
    // 4 列最小宽度：4 * 220 + 42 = 922
    expect(computeColumns(921)).toBe(3)
    expect(computeColumns(922)).toBe(4)
    expect(computeColumns(1080)).toBe(4)
    // 5 列最小宽度：5 * 220 + 56 = 1156
    expect(computeColumns(1156)).toBe(5)
  })

  it('根据容器宽度与列数合理估算卡片高度', () => {
    const narrow = estimateCardHeight(922, 4)
    const wide = estimateCardHeight(1120, 4)
    expect(narrow).toBeGreaterThan(180)
    expect(wide).toBeGreaterThan(narrow)
  })

  it('将 462 张单网格产物展平为准确虚拟行并仅挂载视口窗口内的行', () => {
    const items = makeItems(462)
    const layout = buildVirtualGridLayout(
      [{ key: 'all', isAll: true, folded: false, artifacts: items }],
      4,
      230,
    )

    expect(layout.rows).toHaveLength(Math.ceil(462 / 4))
    expect(layout.cardRows).toHaveLength(116)
    expect(layout.rows[0]!.top).toBe(SINGLE_GRID_TOP_GAP)
    expect(layout.rows[1]!.top).toBe(SINGLE_GRID_TOP_GAP + 230 + GRID_ROW_GAP)
    expect(layout.totalHeight).toBe(SINGLE_GRID_TOP_GAP + 116 * 230 + 115 * GRID_ROW_GAP)
    expect(layout.positions.get('art_461')).toEqual({
      cardRowIndex: 115,
      virtualRowIndex: 115,
      colIndex: 1,
      top: SINGLE_GRID_TOP_GAP + 115 * (230 + GRID_ROW_GAP),
      height: 230,
    })

    // 800px 视口 + 480px 缓冲区，仅挂载极少数行（远少于 462 张）
    const topRange = findVisibleRange(layout.rows, 0, 800, 480)
    expect(topRange.start).toBe(0)
    expect(topRange.end).toBeLessThanOrEqual(7)
    const renderedTopCards = layout.rows
      .slice(topRange.start, topRange.end)
      .reduce((sum, r) => sum + (r.kind === 'card-row' ? r.items.length : 0), 0)
    expect(renderedTopCards).toBeGreaterThan(0)
    expect(renderedTopCards).toBeLessThanOrEqual(28)

    // 滚到中部也能准确命中附近行
    const midRange = findVisibleRange(layout.rows, 10_000, 800, 480)
    expect(midRange.start).toBeGreaterThan(30)
    expect(midRange.end - midRange.start).toBeLessThanOrEqual(10)
  })

  it('支持多分组、折叠分组与跨分组坐标计算', () => {
    const g1 = makeItems(5, 'a')
    const g2 = makeItems(4, 'b')
    const g3 = makeItems(3, 'c')
    const layout = buildVirtualGridLayout(
      [
        { key: 'g1', isAll: false, folded: false, artifacts: g1 },
        { key: 'g2', isAll: false, folded: true, artifacts: g2 },
        { key: 'g3', isAll: false, folded: false, artifacts: g3 },
      ],
      4,
      200,
    )

    // 行顺序：g1 头 -> g1 行0(4张) -> g1 行1(1张) -> g2 头(折叠) -> g3 头 -> g3 行0(3张)
    expect(layout.rows.map((r) => r.kind)).toEqual([
      'group-head',
      'card-row',
      'card-row',
      'group-head',
      'group-head',
      'card-row',
    ])
    expect(layout.rows[0]!.top).toBe(GROUP_FIRST_TOP_GAP)
    expect(layout.rows[1]!.top).toBe(
      GROUP_FIRST_TOP_GAP + GROUP_HEAD_HEIGHT + GROUP_HEAD_TO_GRID_GAP,
    )
    const g2HeadTop =
      GROUP_FIRST_TOP_GAP +
      GROUP_HEAD_HEIGHT +
      GROUP_HEAD_TO_GRID_GAP +
      200 +
      GRID_ROW_GAP +
      200 +
      GROUP_NEXT_TOP_GAP
    expect(layout.rows[3]!.top).toBe(g2HeadTop)
    // 被折叠的 g2 卡片不进入可见坐标表
    expect(layout.positions.has('b_0')).toBe(false)
    // g3 卡片序号紧接 g1（5 张之后）
    const g3Row = layout.rows[5]!
    expect(g3Row.kind === 'card-row' && g3Row.startIndex).toBe(5)
  })

  it('支持虚拟化场景下的二维键盘焦点导航（折行、跨组、短尾行夹紧与 Home/End）', () => {
    const g1 = makeItems(5, 'a')
    const g2 = makeItems(3, 'b')
    const layout = buildVirtualGridLayout(
      [
        { key: 'g1', isAll: false, folded: false, artifacts: g1 },
        { key: 'g2', isAll: false, folded: false, artifacts: g2 },
      ],
      4,
      200,
    )

    // 第 0 行末项按右箭头折行到第 1 行首项
    expect(resolveCardFocusTarget(layout, 'a_3', 'ArrowRight')?.id).toBe('a_4')
    // 第 1 行仅 1 项，再按右箭头跨组进入 g2 首项
    expect(resolveCardFocusTarget(layout, 'a_4', 'ArrowRight')?.id).toBe('b_0')
    // g2 首项按左箭头回到 g1 尾项
    expect(resolveCardFocusTarget(layout, 'b_0', 'ArrowLeft')?.id).toBe('a_4')
    // 首项按左箭头或上箭头停在原地（返回 null）
    expect(resolveCardFocusTarget(layout, 'a_0', 'ArrowLeft')).toBeNull()
    expect(resolveCardFocusTarget(layout, 'a_0', 'ArrowUp')).toBeNull()
    // 第 0 行第 3 列向下落到仅有 1 项的第 1 行时自动夹紧到末列 a_4
    expect(resolveCardFocusTarget(layout, 'a_3', 'ArrowDown')?.id).toBe('a_4')
    // 从 a_4 向下跳入 g2 第 0 列 b_0
    expect(resolveCardFocusTarget(layout, 'a_4', 'ArrowDown')?.id).toBe('b_0')
    // Home / End 跳到全局首尾
    expect(resolveCardFocusTarget(layout, 'a_4', 'Home')?.id).toBe('a_0')
    expect(resolveCardFocusTarget(layout, 'a_0', 'End')?.id).toBe('b_2')
  })

  it('空列表与越界滚动保持安全不抛错', () => {
    const empty = buildVirtualGridLayout([], 4, 200)
    expect(empty.totalHeight).toBe(0)
    expect(findVisibleRange(empty.rows, 500, 800, 400)).toEqual({ start: 0, end: 0 })
    expect(resolveCardFocusTarget(empty, 'x', 'Home')).toBeNull()
  })
})
