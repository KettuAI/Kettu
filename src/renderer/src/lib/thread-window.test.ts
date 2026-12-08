import { describe, expect, it } from 'vitest'
import { BoundedMap } from './bounded-map'
import { nearStartAction } from '../features/session/reading-position'
import {
  advanceGapForViewport,
  computeInitialShownFrom,
  DESKTOP_GRID_WINDOW_CONFIG,
  DESKTOP_SPLIT_WINDOW_CONFIG,
  DESKTOP_WINDOW_CONFIG,
  WEB_WINDOW_CONFIG,
  windowConfigForPanes,
} from '../features/session/thread-window'

describe('长会话切换渐进加载与虚拟化策略', () => {
  it('computeInitialShownFrom 一次按视口高度估算足够铺满首屏的起始索引', () => {
    const shortItems = Array.from({ length: 100 }, () => ({ h: 40 }))
    // 100 项每项 40px，视口 900px 时目标 1260px -> 32 项（受 maxItems=32 限制）
    expect(computeInitialShownFrom(shortItems, (x) => x.h, 900, 12, 32)).toBe(68)

    const tallItems = Array.from({ length: 100 }, () => ({ h: 300 }))
    // 每项 300px 时只需 minItems=12 即可远超 1.4 屏
    expect(computeInitialShownFrom(tallItems, (x) => x.h, 900, 12, 32)).toBe(88)
  })

  it('windowConfigForPanes 桌面单屏保持宽松阈值，多分屏逐档收紧，Web 端保持 Web 档位', () => {
    expect(windowConfigForPanes(1, false)).toBe(DESKTOP_WINDOW_CONFIG)
    expect(windowConfigForPanes(2, false)).toBe(DESKTOP_SPLIT_WINDOW_CONFIG)
    expect(windowConfigForPanes(3, false)).toBe(DESKTOP_SPLIT_WINDOW_CONFIG)
    expect(windowConfigForPanes(4, false)).toBe(DESKTOP_GRID_WINDOW_CONFIG)
    expect(windowConfigForPanes(9, false)).toBe(DESKTOP_GRID_WINDOW_CONFIG)
    expect(windowConfigForPanes(1, true)).toBe(WEB_WINDOW_CONFIG)
    expect(windowConfigForPanes(9, true)).toBe(WEB_WINDOW_CONFIG)
    expect(DESKTOP_GRID_WINDOW_CONFIG.windowThreshold).toBeLessThan(
      DESKTOP_SPLIT_WINDOW_CONFIG.windowThreshold,
    )
    expect(DESKTOP_SPLIT_WINDOW_CONFIG.windowThreshold).toBeLessThan(
      DESKTOP_WINDOW_CONFIG.windowThreshold,
    )
  })

  it('advanceGapForViewport 在视口远离 gap 时保持不动，避免后台无休止挂载离屏项', () => {
    const res = advanceGapForViewport(
      80,
      500,
      { start: 30, end: 42 },
      20,
      520,
      DESKTOP_WINDOW_CONFIG,
      95,
    )
    expect(res).toEqual({ kind: 'keep' })
  })

  it('advanceGapForViewport 在向下滚近 gapStart 时仅按需推进一小段', () => {
    const res = advanceGapForViewport(
      80,
      500,
      { start: 55, end: 65 },
      20,
      520,
      DESKTOP_WINDOW_CONFIG,
      92,
    )
    expect(res).toEqual({ kind: 'advance', nextStart: 92 })
  })

  it('advanceGapForViewport 在用户大幅拖拽进入 gap 深处时切换为双向虚拟化窗口', () => {
    const res = advanceGapForViewport(
      80,
      500,
      { start: 300, end: 310 },
      20,
      520,
      DESKTOP_WINDOW_CONFIG,
      92,
    )
    expect(res).toEqual({
      kind: 'window',
      start: 300 - DESKTOP_WINDOW_CONFIG.overscanItems,
      end: 310 + DESKTOP_WINDOW_CONFIG.overscanItems,
    })
  })

  it('nearStartAction 在初始停留底部且已满屏时不再级联触发 show-more 或 load-older', () => {
    // 刚切入会话，内容已超视口高度 80px 以上 -> 即使 scrollTop=200 < clientHeight 也不偷跑加载
    expect(
      nearStartAction(
        { scrollTop: 200, clientHeight: 900, scrollHeight: 1100 },
        {
          held: false,
          returnPending: false,
          shownFrom: 50,
          hasOlder: true,
          restingAtBottom: true,
        },
      ),
    ).toBe('none')

    // 若内容实在太短连一屏都铺不满，则温和补拉一批
    expect(
      nearStartAction(
        { scrollTop: 0, clientHeight: 900, scrollHeight: 700 },
        {
          held: false,
          returnPending: false,
          shownFrom: 50,
          hasOlder: true,
          restingAtBottom: true,
        },
      ),
    ).toBe('show-more')

    // 用户开始向上滚动脱离底部后，距顶部不足阈值时正常触发预加载
    expect(
      nearStartAction(
        { scrollTop: 500, clientHeight: 900, scrollHeight: 4000 },
        {
          held: false,
          returnPending: false,
          shownFrom: 50,
          hasOlder: true,
          restingAtBottom: false,
        },
      ),
    ).toBe('show-more')

    // 大屏下（如 5K clientHeight=1600）阈值上限封顶 720px，避免离顶 1200px 就过早展开
    expect(
      nearStartAction(
        { scrollTop: 1000, clientHeight: 1600, scrollHeight: 5000 },
        {
          held: false,
          returnPending: false,
          shownFrom: 50,
          hasOlder: true,
          restingAtBottom: false,
        },
      ),
    ).toBe('none')
  })

  it('BoundedMap 按 LRU 顺序淘汰超限条目并刷新命中键热度', () => {
    const cache = new BoundedMap<string, number>(2)
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.get('a')).toBe(1)
    cache.set('c', 3)
    expect(cache.has('b')).toBe(false)
    expect([...cache.keys()]).toEqual(['a', 'c'])
  })
})
