import { describe, expect, it } from 'vitest'
import {
  MENU_SIDE_TOOLTIP_GAP,
  MENU_SIDE_TOOLTIP_INSET,
  MENU_SIDE_TOOLTIP_MAX_WIDTH,
  placeMenuSideTooltip,
} from './menu-side-tooltip'

describe('placeMenuSideTooltip', () => {
  const frame = { left: 0, top: 0, right: 1200, bottom: 800 }

  it('places the tooltip to the right of the menu by default with 280px max width', () => {
    const result = placeMenuSideTooltip({
      menu: { left: 200, top: 300, right: 440, bottom: 480 },
      row: { top: 40, height: 30 },
      frame,
      tooltipHeight: 46,
    })

    expect(result.side).toBe('right')
    expect(result.maxWidth).toBe(MENU_SIDE_TOOLTIP_MAX_WIDTH)
    expect(result.left).toBe(240 + MENU_SIDE_TOOLTIP_GAP)
    expect(result.right).toBeNull()
    // Vertically centered on row: 40 + (30 - 46) / 2 = 32
    expect(result.top).toBe(32)
  })

  it('flips to the left side when there is not enough room on the right', () => {
    const result = placeMenuSideTooltip({
      menu: { left: 820, top: 300, right: 1060, bottom: 480 },
      row: { top: 70, height: 30 },
      frame,
      tooltipHeight: 34,
    })

    expect(result.side).toBe('left')
    expect(result.maxWidth).toBe(MENU_SIDE_TOOLTIP_MAX_WIDTH)
    expect(result.left).toBeNull()
    expect(result.right).toBe(240 + MENU_SIDE_TOOLTIP_GAP)
    expect(result.top).toBe(68)
  })

  it('uses the wider side with reduced maxWidth when neither side fits 280px', () => {
    const narrowFrame = { left: 0, top: 0, right: 640, bottom: 800 }
    // Left room: 220 - 8 - 8 = 204; right room: 640 - 8 - (460 + 8) = 164
    const preferLeft = placeMenuSideTooltip({
      menu: { left: 220, top: 200, right: 460, bottom: 380 },
      row: { top: 30, height: 30 },
      frame: narrowFrame,
      tooltipHeight: 40,
    })
    expect(preferLeft.side).toBe('left')
    expect(preferLeft.maxWidth).toBe(204)
    expect(preferLeft.right).toBe(240 + MENU_SIDE_TOOLTIP_GAP)
    expect(preferLeft.left).toBeNull()

    // Left room: 180 - 8 - 8 = 164; right room: 640 - 8 - (420 + 8) = 204
    const preferRight = placeMenuSideTooltip({
      menu: { left: 180, top: 200, right: 420, bottom: 380 },
      row: { top: 30, height: 30 },
      frame: narrowFrame,
      tooltipHeight: 40,
    })
    expect(preferRight.side).toBe('right')
    expect(preferRight.maxWidth).toBe(204)
    expect(preferRight.left).toBe(240 + MENU_SIDE_TOOLTIP_GAP)
    expect(preferRight.right).toBeNull()
  })

  it('clamps horizontally within ultra-narrow frames so text stays readable', () => {
    const tinyFrame = { left: 0, top: 0, right: 340, bottom: 600 }
    const result = placeMenuSideTooltip({
      menu: { left: 20, top: 200, right: 260, bottom: 380 },
      row: { top: 30, height: 30 },
      frame: tinyFrame,
      tooltipHeight: 48,
      tooltipWidth: 260,
    })

    expect(result.side).toBe('right')
    expect(result.maxWidth).toBe(280)
    expect(result.right).toBeNull()
    // Clamped inside [8, 340 - 8 - 260] = [8, 72] -> menu-local left = 72 - 20 = 52
    expect(result.left).toBe(52)
  })

  it('clamps vertical position inside top and bottom frame insets', () => {
    const nearTop = placeMenuSideTooltip({
      menu: { left: 200, top: 10, right: 440, bottom: 190 },
      row: { top: 0, height: 30 },
      frame,
      tooltipHeight: 60,
    })
    // Frame min top is 8, so menu-local top is 8 - 10 = -2
    expect(nearTop.top).toBe(MENU_SIDE_TOOLTIP_INSET - 10)

    const nearBottom = placeMenuSideTooltip({
      menu: { left: 200, top: 610, right: 440, bottom: 790 },
      row: { top: 150, height: 30 },
      frame,
      tooltipHeight: 60,
    })
    // Frame max top is 800 - 8 - 60 = 732, so menu-local top is 732 - 610 = 122
    expect(nearBottom.top).toBe(122)
  })
})
