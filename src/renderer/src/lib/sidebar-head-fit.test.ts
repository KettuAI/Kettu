import { describe, expect, it } from 'vitest'
import {
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  clampSidebarWidth,
  computeSidebarHeadFit,
} from './sidebar-head-fit'

describe('clampSidebarWidth', () => {
  it('将低于最小宽度的旧配置平滑钳位到 220px', () => {
    expect(clampSidebarWidth(200)).toBe(SIDEBAR_WIDTH_MIN)
    expect(clampSidebarWidth(180)).toBe(SIDEBAR_WIDTH_MIN)
  })

  it('将超出最大宽度的配置钳位到 400px，合法值四舍五入保留', () => {
    expect(clampSidebarWidth(480)).toBe(SIDEBAR_WIDTH_MAX)
    expect(clampSidebarWidth(272)).toBe(272)
    expect(clampSidebarWidth(245.6)).toBe(246)
  })

  it('非正数或非法输入返回 undefined 以回退默认值', () => {
    expect(clampSidebarWidth(0)).toBeUndefined()
    expect(clampSidebarWidth(-10)).toBeUndefined()
    expect(clampSidebarWidth(Number.NaN)).toBeUndefined()
    expect(clampSidebarWidth('240')).toBeUndefined()
    expect(clampSidebarWidth(null)).toBeUndefined()
  })
})

describe('computeSidebarHeadFit', () => {
  it('未激活（侧栏收起或非 macOS 桌面端）时始终返回 null', () => {
    expect(computeSidebarHeadFit({ width: 220, zoom: 1.1, debug: false, active: false })).toBeNull()
    expect(computeSidebarHeadFit({ width: 220, zoom: 0.8, debug: true, active: false })).toBeNull()
    expect(computeSidebarHeadFit({ width: 0, zoom: 1.1, debug: false, active: true })).toBeNull()
  })

  it('在默认 110% 缩放下，默认宽度保持六钮标准单行，缩窄时依次进入右侧紧凑态与下方独立行', () => {
    expect(computeSidebarHeadFit({ width: 272, zoom: 1.1, debug: false, active: true })).toBeNull()
    expect(computeSidebarHeadFit({ width: 265, zoom: 1.1, debug: false, active: true })).toBeNull()
    expect(computeSidebarHeadFit({ width: 264, zoom: 1.1, debug: false, active: true })).toBe(
      'tight',
    )
    expect(computeSidebarHeadFit({ width: 251, zoom: 1.1, debug: false, active: true })).toBe(
      'tight',
    )
    expect(computeSidebarHeadFit({ width: 250, zoom: 1.1, debug: false, active: true })).toBe(
      'overflow',
    )
    expect(computeSidebarHeadFit({ width: 220, zoom: 1.1, debug: false, active: true })).toBe(
      'overflow',
    )
  })

  it('在 100% 和 90% 缩放下，默认宽度仍保持单行不换行，极窄时平滑退到下方独立行防撞', () => {
    expect(computeSidebarHeadFit({ width: 272, zoom: 1, debug: false, active: true })).toBeNull()
    expect(computeSidebarHeadFit({ width: 270, zoom: 1, debug: false, active: true })).toBeNull()
    expect(computeSidebarHeadFit({ width: 269, zoom: 1, debug: false, active: true })).toBe('tight')
    expect(computeSidebarHeadFit({ width: 256, zoom: 1, debug: false, active: true })).toBe('tight')
    expect(computeSidebarHeadFit({ width: 255, zoom: 1, debug: false, active: true })).toBe(
      'overflow',
    )
    expect(computeSidebarHeadFit({ width: 277, zoom: 0.9, debug: false, active: true })).toBeNull()
    expect(computeSidebarHeadFit({ width: 272, zoom: 0.9, debug: false, active: true })).toBe(
      'tight',
    )
    expect(computeSidebarHeadFit({ width: 263, zoom: 0.9, debug: false, active: true })).toBe(
      'tight',
    )
    expect(computeSidebarHeadFit({ width: 262, zoom: 0.9, debug: false, active: true })).toBe(
      'overflow',
    )
  })

  it('在 Debug 模式或 80% 极低缩放导致物理超限时启用下方独立行防撞', () => {
    expect(computeSidebarHeadFit({ width: 291, zoom: 1.1, debug: true, active: true })).toBeNull()
    expect(computeSidebarHeadFit({ width: 277, zoom: 1.1, debug: true, active: true })).toBe(
      'tight',
    )
    expect(computeSidebarHeadFit({ width: 276, zoom: 1.1, debug: true, active: true })).toBe(
      'overflow',
    )
    expect(computeSidebarHeadFit({ width: 271, zoom: 0.8, debug: false, active: true })).toBe(
      'tight',
    )
    expect(computeSidebarHeadFit({ width: 270, zoom: 0.8, debug: false, active: true })).toBe(
      'overflow',
    )
  })

  it('在 macOS 原生全屏隐藏交通灯时收回红绿灯与间距占位，窄侧栏保持单行不误换行', () => {
    expect(
      computeSidebarHeadFit({
        width: 220,
        zoom: 1.1,
        debug: false,
        active: true,
        fullScreen: true,
      }),
    ).toBeNull()
    expect(
      computeSidebarHeadFit({
        width: 220,
        zoom: 0.8,
        debug: false,
        active: true,
        fullScreen: true,
      }),
    ).toBeNull()
    expect(
      computeSidebarHeadFit({ width: 222, zoom: 1.1, debug: true, active: true, fullScreen: true }),
    ).toBeNull()
    expect(
      computeSidebarHeadFit({ width: 220, zoom: 1.1, debug: true, active: true, fullScreen: true }),
    ).toBe('tight')
  })
})
