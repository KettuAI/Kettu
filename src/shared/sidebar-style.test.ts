import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_BAR_CHROME_WIDTH,
  ACTIVITY_BAR_COLUMN_WIDTH,
  ACTIVITY_CORNER_NO_LIGHTS_X,
  ACTIVITY_PANEL_MIN_WIDTH,
  ACTIVITY_SIDEBAR_WIDTH_DEFAULT,
  ACTIVITY_SIDEBAR_WIDTH_MAX,
  ACTIVITY_SIDEBAR_WIDTH_MIN,
  ACTIVITY_TRAFFIC_LIGHT_X,
  clampActivitySidebarWidth,
  CLASSIC_TRAFFIC_LIGHT_X,
  computeActivityCornerGeometry,
  DEFAULT_SIDEBAR_STYLE,
  isSidebarStyle,
  readSidebarStyle,
  resolveEffectiveSidebarStyle,
  SIDEBAR_STYLES,
  TRAFFIC_LIGHTS_RESERVE,
} from './sidebar-style'

describe('sidebar-style', () => {
  it('defaults to classic and exposes expected layout dimensions', () => {
    expect(SIDEBAR_STYLES).toEqual(['classic', 'activity'])
    expect(DEFAULT_SIDEBAR_STYLE).toBe('classic')
    expect(ACTIVITY_BAR_COLUMN_WIDTH).toBe(52)
    expect(ACTIVITY_SIDEBAR_WIDTH_DEFAULT).toBe(324)
    expect(ACTIVITY_SIDEBAR_WIDTH_MIN).toBe(ACTIVITY_BAR_CHROME_WIDTH + ACTIVITY_PANEL_MIN_WIDTH)
    expect(ACTIVITY_SIDEBAR_WIDTH_MIN).toBe(289)
    expect(ACTIVITY_SIDEBAR_WIDTH_MAX).toBe(480)
  })

  it('validates and normalizes persisted sidebarStyle values', () => {
    expect(isSidebarStyle('classic')).toBe(true)
    expect(isSidebarStyle('activity')).toBe(true)
    expect(isSidebarStyle('rail')).toBe(false)
    expect(isSidebarStyle(null)).toBe(false)
    expect(isSidebarStyle(undefined)).toBe(false)

    expect(readSidebarStyle('activity')).toBe('activity')
    expect(readSidebarStyle('classic')).toBe('classic')
    expect(readSidebarStyle('unknown')).toBe('classic')
    expect(readSidebarStyle(123)).toBe('classic')
    expect(readSidebarStyle(undefined)).toBe('classic')
  })

  it('always forces classic on phone web regardless of chosen style', () => {
    expect(resolveEffectiveSidebarStyle('classic', { isPhoneWeb: false })).toBe('classic')
    expect(resolveEffectiveSidebarStyle('activity', { isPhoneWeb: false })).toBe('activity')
    expect(resolveEffectiveSidebarStyle('classic', { isPhoneWeb: true })).toBe('classic')
    expect(resolveEffectiveSidebarStyle('activity', { isPhoneWeb: true })).toBe('classic')
  })

  it('clamps persisted Activity bar sidebar widths and rejects invalid values', () => {
    expect(clampActivitySidebarWidth(undefined)).toBeUndefined()
    expect(clampActivitySidebarWidth(null)).toBeUndefined()
    expect(clampActivitySidebarWidth('324')).toBeUndefined()
    expect(clampActivitySidebarWidth(0)).toBeUndefined()
    expect(clampActivitySidebarWidth(-100)).toBeUndefined()
    expect(clampActivitySidebarWidth(Number.NaN)).toBeUndefined()
    expect(clampActivitySidebarWidth(Number.POSITIVE_INFINITY)).toBeUndefined()

    expect(clampActivitySidebarWidth(200)).toBe(ACTIVITY_SIDEBAR_WIDTH_MIN)
    expect(clampActivitySidebarWidth(324.4)).toBe(324)
    expect(clampActivitySidebarWidth(620)).toBe(ACTIVITY_SIDEBAR_WIDTH_MAX)
  })

  it('computes Activity bar top-left corner geometry with macOS traffic lights and without lights', () => {
    expect(CLASSIC_TRAFFIC_LIGHT_X).toBe(20)
    expect(ACTIVITY_TRAFFIC_LIGHT_X).toBe(64)
    expect(ACTIVITY_CORNER_NO_LIGHTS_X).toBe(64)
    expect(TRAFFIC_LIGHTS_RESERVE).toBe(60)

    // macOS window at 100%: traffic lights at x = 64, controls at x = 138 (64 + 60 + 14),
    // sheet starts at x = 52 so --corner-inset = 86 (content starts ~x = 258 after 104 + 16).
    expect(computeActivityCornerGeometry({ hasLights: true, zoom: 1, cornerGap: 14 })).toEqual({
      cornerLeft: 64,
      controlsStartX: 138,
      cornerInset: 86,
    })

    // Zoomed macOS windows keep the unzoomed 60 pt traffic light reserve clear of controls.
    for (const zoom of [0.9, 1.1, 1.25]) {
      const geo = computeActivityCornerGeometry({ hasLights: true, zoom, cornerGap: 14 })
      expect(geo.cornerLeft).toBe(64)
      expect(geo.controlsStartX).toBeCloseTo(64 + 60 / zoom + 14, 6)
      expect(geo.cornerInset).toBeCloseTo(geo.controlsStartX - ACTIVITY_BAR_COLUMN_WIDTH, 6)
      expect(geo.controlsStartX * zoom).toBeGreaterThanOrEqual(Math.round(64 * zoom) + 60)
    }

    // No lights on the left (macOS full screen, Web, Windows/Linux): controls start at x = 64,
    // right of the 52 px Activity bar column, so --corner-inset = 12 (52 + 12 = 64).
    expect(computeActivityCornerGeometry({ hasLights: false, zoom: 1, cornerGap: 14 })).toEqual({
      cornerLeft: 64,
      controlsStartX: 64,
      cornerInset: 12,
    })
    expect(computeActivityCornerGeometry({ hasLights: false, zoom: 1.25, cornerGap: 12 })).toEqual({
      cornerLeft: 64,
      controlsStartX: 64,
      cornerInset: 12,
    })
  })
})
