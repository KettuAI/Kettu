import { describe, expect, it } from 'vitest'
import { browserDevice, deviceName, isAppleMobile } from './device-name'

const IPAD_DESKTOP_SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'
const IPAD_MOBILE_CHROME =
  'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1'
const IPAD_DESKTOP_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.6367.88 Safari/605.1.15'
const WINDOWS_TOUCH_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'

describe('browserDevice and isAppleMobile', () => {
  it('identifies desktop-mode iPad Safari as iPad / iPadOS when maxTouchPoints > 1', () => {
    const device = browserDevice(IPAD_DESKTOP_SAFARI, 5)
    expect(device).toEqual({ browser: 'Safari', system: 'iPad', platform: 'iPadOS' })
    expect(deviceName(device)).toBe('Safari · iPad')
    expect(isAppleMobile(IPAD_DESKTOP_SAFARI, 5)).toBe(true)
  })

  it('keeps regular Macs as Mac / macOS', () => {
    for (const touchPoints of [0, 1]) {
      const device = browserDevice(IPAD_DESKTOP_SAFARI, touchPoints)
      expect(device).toEqual({ browser: 'Safari', system: 'Mac', platform: 'macOS' })
      expect(deviceName(device)).toBe('Safari · Mac')
      expect(isAppleMobile(IPAD_DESKTOP_SAFARI, touchPoints)).toBe(false)
    }
    expect(browserDevice(IPAD_DESKTOP_SAFARI)).toEqual({
      browser: 'Safari',
      system: 'Mac',
      platform: 'macOS',
    })
  })

  it('keeps touchscreen Windows laptops as Windows', () => {
    const device = browserDevice(WINDOWS_TOUCH_CHROME, 10)
    expect(device).toEqual({ browser: 'Chrome', system: 'Windows', platform: 'Windows' })
    expect(deviceName(device)).toBe('Chrome · Windows')
    expect(isAppleMobile(WINDOWS_TOUCH_CHROME, 10)).toBe(false)
  })

  it('identifies Chrome on iPad in both mobile and desktop user-agent modes', () => {
    const mobile = browserDevice(IPAD_MOBILE_CHROME, 5)
    expect(mobile).toEqual({ browser: 'Chrome', system: 'iPad', platform: 'iPadOS' })
    expect(deviceName(mobile)).toBe('Chrome · iPad')
    expect(isAppleMobile(IPAD_MOBILE_CHROME, 5)).toBe(true)

    const desktop = browserDevice(IPAD_DESKTOP_CHROME, 5)
    expect(desktop).toEqual({ browser: 'Chrome', system: 'iPad', platform: 'iPadOS' })
    expect(deviceName(desktop)).toBe('Chrome · iPad')
    expect(isAppleMobile(IPAD_DESKTOP_CHROME, 5)).toBe(true)
  })

  it('identifies iPhone Safari as iPhone / iOS and Apple mobile', () => {
    const device = browserDevice(IPHONE_SAFARI, 5)
    expect(device).toEqual({ browser: 'Safari', system: 'iPhone', platform: 'iOS' })
    expect(deviceName(device)).toBe('Safari · iPhone')
    expect(isAppleMobile(IPHONE_SAFARI, 5)).toBe(true)
  })
})
