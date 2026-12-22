import { describe, expect, it } from 'vitest'
import {
  buildTitleBarOverlay,
  syncTrafficLightPositions,
  titleBarHeight,
  trafficLightPosition,
  WIN32_TITLE_BAR_OVERLAY_COLOR,
  type TrafficLightPosition,
} from './window-controls'

describe('window-controls', () => {
  it('computes macOS traffic-light positions for classic and activity bar styles across zoom levels', () => {
    const cases = [
      { zoom: 0.9, classicX: 18, activityX: 58, y: 26 },
      { zoom: 1.0, classicX: 20, activityX: 64, y: 29 },
      { zoom: 1.1, classicX: 22, activityX: 70, y: 33 },
      { zoom: 1.25, classicX: 25, activityX: 80, y: 38 },
    ] as const

    for (const { zoom, classicX, activityX, y } of cases) {
      expect(trafficLightPosition(zoom)).toEqual({ x: classicX, y })
      expect(trafficLightPosition(zoom, 'classic')).toEqual({ x: classicX, y })
      expect(trafficLightPosition(zoom, 'activity')).toEqual({ x: activityX, y })
      expect(trafficLightPosition(zoom, 'activity').y).toBe(trafficLightPosition(zoom, 'classic').y)
    }
  })

  it('calls setWindowButtonPosition immediately on darwin when style or zoom changes and skips non-darwin', () => {
    const callsA: (TrafficLightPosition | null)[] = []
    const callsB: (TrafficLightPosition | null)[] = []
    const windows = [
      { setWindowButtonPosition: (pos: TrafficLightPosition | null) => callsA.push(pos) },
      { setWindowButtonPosition: (pos: TrafficLightPosition | null) => callsB.push(pos) },
    ]

    expect(syncTrafficLightPositions(windows, 1, 'activity', 'darwin')).toEqual({ x: 64, y: 29 })
    expect(callsA).toEqual([{ x: 64, y: 29 }])
    expect(callsB).toEqual([{ x: 64, y: 29 }])

    expect(syncTrafficLightPositions(windows, 1.25, 'activity', 'darwin')).toEqual({ x: 80, y: 38 })
    expect(syncTrafficLightPositions(windows, 1.25, 'classic', 'darwin')).toEqual({ x: 25, y: 38 })
    expect(callsA).toEqual([
      { x: 64, y: 29 },
      { x: 80, y: 38 },
      { x: 25, y: 38 },
    ])
    expect(callsB).toEqual(callsA)

    expect(syncTrafficLightPositions(windows, 1, 'activity', 'win32')).toBeNull()
    expect(syncTrafficLightPositions(windows, 1, 'activity', 'linux')).toBeNull()
    expect(callsA).toHaveLength(3)
    expect(callsB).toHaveLength(3)
  })

  it('scales Windows and Linux title bar overlay height with zoom', () => {
    expect(titleBarHeight(1)).toBe(40)
    expect(titleBarHeight(1.25)).toBe(50)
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
      height: 40,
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
      height: 44,
    })
  })
})
