import { describe, expect, it } from 'vitest'
import {
  computeFlyoutVerticalLayout,
  computeFlyoutWidth,
  MODEL_PICKER_FLYOUT_MARGIN_PX,
} from './model-picker-flyout'

describe('computeFlyoutVerticalLayout', () => {
  it('aligns with the More models row using offset geometry without clipping when room is ample', () => {
    const res = computeFlyoutVerticalLayout({
      cardOffsetTop: 0,
      rowOffsetTop: 120,
      cardScrollTop: 0,
      popHeight: 460,
      popTop: 100,
      naturalFlyHeight: 282,
      naturalListHeight: 240,
      ceiling: 0,
      floor: 760,
    })

    expect(res).toEqual({
      top: 116, // 0 + 120 - 0 - 4
      listRoom: null,
      flyHeight: 282,
    })
  })

  it('subtracts card.scrollTop and includes card.offsetTop when the main card is scrolled', () => {
    const res = computeFlyoutVerticalLayout({
      cardOffsetTop: 12,
      rowOffsetTop: 260,
      cardScrollTop: 110,
      popHeight: 480,
      popTop: 60,
      naturalFlyHeight: 282,
      naturalListHeight: 240,
      ceiling: 0,
      floor: 700,
    })

    // rowTop = 12 + 260 - 110 - 4 = 158; popHeight - flyHeight = 198; preferred = 158
    expect(res).toEqual({
      top: 158,
      listRoom: null,
      flyHeight: 282,
    })
  })

  it('allows negative top so the flyout rises above a compact main menu instead of overlapping the composer', () => {
    // Regression for #6323: popHeight (232) < flyHeight (286) above a bottom composer in a 600px window.
    // Old Math.max(0, ...) locked top to 0 and pushed the flyout 54px below pop over the composer.
    const res = computeFlyoutVerticalLayout({
      cardOffsetTop: 0,
      rowOffsetTop: 140,
      cardScrollTop: 0,
      popHeight: 232,
      popTop: 290,
      naturalFlyHeight: 286,
      naturalListHeight: 240,
      ceiling: 0,
      floor: 600,
    })

    // preferred = min(136, 232 - 286) = -54 -> flyout occupies viewport [236, 522], matching pop.bottom (522)
    expect(res).toEqual({
      top: -54,
      listRoom: null,
      flyHeight: 286,
    })
    expect(290 + res.top).toBe(236)
    expect(290 + res.top + res.flyHeight).toBe(522)
  })

  it('clamps to ceiling + 8px when negative preferred would push the flyout above the viewport top', () => {
    const res = computeFlyoutVerticalLayout({
      cardOffsetTop: 0,
      rowOffsetTop: 80,
      cardScrollTop: 60,
      popHeight: 240,
      popTop: 20,
      naturalFlyHeight: 286,
      naturalListHeight: 240,
      ceiling: 0,
      floor: 600,
    })

    // preferred = min(16, -46) = -46; minTop = 0 + 8 - 20 = -12 -> clamped to -12 (viewport top = 8)
    expect(res).toEqual({
      top: -12,
      listRoom: null,
      flyHeight: 286,
    })
    expect(20 + res.top).toBe(MODEL_PICKER_FLYOUT_MARGIN_PX)
  })

  it('clamps to floor - 8px when pop sits within 8px of the bottom edge of the viewport or clipping container', () => {
    const res = computeFlyoutVerticalLayout({
      cardOffsetTop: 0,
      rowOffsetTop: 180,
      cardScrollTop: 0,
      popHeight: 400,
      popTop: 198, // pop.bottom = 598, only 2px from floor = 600
      naturalFlyHeight: 282,
      naturalListHeight: 240,
      ceiling: 0,
      floor: 600,
    })

    // preferred = min(176, 118) = 118 -> bottom would be 198 + 118 + 282 = 598 > 592
    // maxTop = 600 - 8 - 198 - 282 = 112 -> bottom = 592 (strict 8px margin)
    expect(res).toEqual({
      top: 112,
      listRoom: null,
      flyHeight: 282,
    })
    expect(198 + res.top + res.flyHeight).toBe(600 - MODEL_PICKER_FLYOUT_MARGIN_PX)
  })

  it('caps list height via listRoom (--ui-mdpc-fly-room) when the flyout exceeds the available span', () => {
    // Tight 268px clipping pane (ceiling = 332, floor = 600) -> availableSpan = 252
    // naturalFlyHeight = 313 (list = 240, chrome including search + note = 73)
    const res = computeFlyoutVerticalLayout({
      cardOffsetTop: 0,
      rowOffsetTop: 34,
      cardScrollTop: 42,
      popHeight: 264,
      popTop: 334,
      naturalFlyHeight: 313,
      naturalListHeight: 240,
      ceiling: 332,
      floor: 600,
    })

    // availableSpan = 600 - 332 - 16 = 252; chrome = 73; listRoom = 179; flyHeight = 252
    // minTop = 332 + 8 - 334 = 6; maxTop = 600 - 8 - 334 - 252 = 6 -> top = 6
    expect(res).toEqual({
      top: 6,
      listRoom: 179,
      flyHeight: 252,
    })
    expect(334 + res.top).toBe(332 + MODEL_PICKER_FLYOUT_MARGIN_PX)
    expect(334 + res.top + res.flyHeight).toBe(600 - MODEL_PICKER_FLYOUT_MARGIN_PX)
  })

  it('keeps the search box pinned at ceiling + 8px in degenerate viewports shorter than flyout chrome', () => {
    const res = computeFlyoutVerticalLayout({
      cardOffsetTop: 0,
      rowOffsetTop: 40,
      cardScrollTop: 0,
      popHeight: 40,
      popTop: 10,
      naturalFlyHeight: 282,
      naturalListHeight: 240,
      ceiling: 0,
      floor: 48, // availableSpan = 32 < chrome (42)
    })

    expect(res).toEqual({
      top: -2, // 0 + 8 - 10 = -2 -> top edge at y = 8
      listRoom: 0,
      flyHeight: 42,
    })
    expect(10 + res.top).toBe(MODEL_PICKER_FLYOUT_MARGIN_PX)
  })

  it('tracks live card scroll changes smoothly and monotonically until hitting clamp bounds', () => {
    const base = {
      cardOffsetTop: 0,
      rowOffsetTop: 220,
      popHeight: 460,
      popTop: 80,
      naturalFlyHeight: 260,
      naturalListHeight: 218,
      ceiling: 0,
      floor: 600,
    }

    const at0 = computeFlyoutVerticalLayout({ ...base, cardScrollTop: 0 })
    const at50 = computeFlyoutVerticalLayout({ ...base, cardScrollTop: 50 })
    const at150 = computeFlyoutVerticalLayout({ ...base, cardScrollTop: 150 })
    const at300 = computeFlyoutVerticalLayout({ ...base, cardScrollTop: 300 })

    // scrollTop 0 -> rowTop 216, capped by popHeight - flyHeight = 200
    expect(at0.top).toBe(200)
    // scrollTop 50 -> rowTop 166
    expect(at50.top).toBe(166)
    // scrollTop 150 -> rowTop 66
    expect(at150.top).toBe(66)
    // scrollTop 300 -> rowTop -84, clamped by minTop = 0 + 8 - 80 = -72
    expect(at300.top).toBe(-72)
  })
})

describe('computeFlyoutWidth (#8686)', () => {
  const base = { ratedWidths: [330, 360, 400], plainWidth: 270, minWidth: 260, span: 900 }

  it('fits the longest name with its strength bars where there is room', () => {
    expect(computeFlyoutWidth({ ...base, room: 500 })).toEqual({ width: 400, rated: true })
  })

  it('keeps the bars of most models when one long name needs their room', () => {
    expect(computeFlyoutWidth({ ...base, room: 370 })).toEqual({ width: 370, rated: true })
  })

  it('drops the bars before it cuts names', () => {
    expect(computeFlyoutWidth({ ...base, room: 340 })).toEqual({ width: 270, rated: false })
    expect(computeFlyoutWidth({ ...base, room: 100 })).toEqual({ width: 270, rated: false })
    expect(computeFlyoutWidth({ ...base, plainWidth: 500, room: 100 }).width).toBe(360)
    expect(computeFlyoutWidth({ ...base, room: 100, span: 240 }).width).toBe(260)
  })

  it('leaves no room for bars when no model is rated', () => {
    expect(computeFlyoutWidth({ ...base, ratedWidths: [], room: 500 })).toEqual({
      width: 270,
      rated: false,
    })
  })
})
