import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_BAR_CHROME_WIDTH,
  ACTIVITY_BAR_COLUMN_WIDTH,
  ACTIVITY_PANEL_MIN_WIDTH,
  ACTIVITY_SIDEBAR_WIDTH_DEFAULT,
  ACTIVITY_SIDEBAR_WIDTH_MAX,
  ACTIVITY_SIDEBAR_WIDTH_MIN,
  clampActivitySidebarWidth,
  DEFAULT_SIDEBAR_STYLE,
  isSidebarStyle,
  readSidebarStyle,
  resolveEffectiveSidebarStyle,
  SIDEBAR_STYLES,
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
})
