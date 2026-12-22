import { describe, expect, it } from 'vitest'
import {
  buildTitleBarOverlay,
  titleBarHeight,
  trafficLightPosition,
  WIN32_TITLE_BAR_OVERLAY_COLOR,
} from './window-controls'

describe('window-controls', () => {
  it('centers the macOS traffic lights on the title row at every zoom', () => {
    expect(trafficLightPosition(0.9)).toEqual({ x: 18, y: 14 })
    expect(trafficLightPosition(1)).toEqual({ x: 20, y: 16 })
    expect(trafficLightPosition(1.1)).toEqual({ x: 22, y: 18 })
    expect(trafficLightPosition(1.25)).toEqual({ x: 25, y: 22 })
  })

  it('scales Windows and Linux title bar overlay height with zoom', () => {
    expect(titleBarHeight(1)).toBe(44)
    expect(titleBarHeight(1.25)).toBe(55)
    expect(
      buildTitleBarOverlay({
        platform: 'win32',
        background: '#f8f8f8',
        symbol: '#10161e',
        zoom: 1,
      }),
    ).toEqual({
      color: WIN32_TITLE_BAR_OVERLAY_COLOR,
      symbolColor: '#10161e',
      height: 44,
    })
    expect(
      buildTitleBarOverlay({
        platform: 'linux',
        background: '#0e0e10',
        symbol: '#e8ecf1',
        zoom: 1.1,
      }),
    ).toEqual({
      color: '#0e0e10',
      symbolColor: '#e8ecf1',
      height: 48,
    })
  })
})
