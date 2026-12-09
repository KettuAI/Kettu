import { describe, expect, it } from 'vitest'
import {
  WIN32_TITLE_BAR_OVERLAY_COLOR,
  buildTitleBarOverlay,
  titleBarHeight,
  trafficLightPosition,
} from './window-controls'

describe('window-controls 标题栏叠加与窗口控件参数', () => {
  it('Windows 平台始终构造全透明 titleBarOverlay 底色并保留目标符号色与缩放高度', () => {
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

    // 深色与自定义主题均保持透明底色，确保透出下方网页顶栏随 View Transition 平滑过渡
    expect(
      buildTitleBarOverlay({
        platform: 'win32',
        background: '#181a1f',
        symbol: '#f3efe6',
        zoom: 1.25,
      }),
    ).toEqual({
      color: '#00000000',
      symbolColor: '#f3efe6',
      height: 50,
    })
  })

  it('Linux 平台保留实色 background 避免 Electron 帧视图将透明色强转为纯黑', () => {
    expect(
      buildTitleBarOverlay({
        platform: 'linux',
        background: '#f8f8f8',
        symbol: '#10161e',
        zoom: 1,
      }),
    ).toEqual({
      color: '#f8f8f8',
      symbolColor: '#10161e',
      height: 40,
    })

    expect(
      buildTitleBarOverlay({
        platform: 'linux',
        background: '#0e0e10',
        symbol: '#e8ecf1',
        zoom: 0.9,
      }),
    ).toEqual({
      color: '#0e0e10',
      symbolColor: '#e8ecf1',
      height: 36,
    })
  })

  it('按缩放比例精确计算标题带高度与 macOS 交通灯坐标', () => {
    expect(titleBarHeight(1)).toBe(40)
    expect(titleBarHeight(1.1)).toBe(44)
    expect(trafficLightPosition(1)).toEqual({ x: 20, y: 29 })
  })
})
