// CDP device-emulation commands for fixed mobile/tablet page presets in BrowserViews.

import type { PageSize } from '@shared/browser'

/** How many device pixels a CSS pixel takes on a phone and a tablet; others take the screen's. */
const PIXEL_RATIO: Partial<Record<PageSize['name'], number>> = { phone: 3, tablet: 2 }

/** `Emulation.setDeviceMetricsOverride` for a page of `size` that draws at `scale` in its view. */
export function metricsOf(size: PageSize, scale: number): Record<string, unknown> {
  return {
    width: size.width,
    height: size.height,
    deviceScaleFactor: PIXEL_RATIO[size.name] ?? 0,
    mobile: size.mobile,
    scale,
    // A phone's screen is as large as its page; a desktop page keeps the real screen's.
    ...(size.mobile ? { screenWidth: size.width, screenHeight: size.height } : {}),
    // The view keeps the box the pane has for it.
    dontSetVisibleSize: true,
  }
}

/** The device a size lays a page out as, beyond its size; null for a desktop's. */
export function deviceOf(size: PageSize | undefined): PageSize['name'] | null {
  return size?.mobile ? size.name : null
}

/**
 * What a page laid out as a phone or a tablet is told beyond its size: touch, and the user agent of
 * Chromium on Android with its client hints, so that pages which ask either take their mobile
 * layout. For any other size, or none, the page's own come back.
 */
export function deviceCommands(size: PageSize | null): [string, Record<string, unknown>][] {
  if (!size?.mobile) {
    return [
      ['Emulation.setTouchEmulationEnabled', { enabled: false }],
      // An empty user agent ends the override.
      ['Emulation.setUserAgentOverride', { userAgent: '' }],
    ]
  }
  const phone = size.name === 'phone'
  const version = process.versions.chrome ?? '144.0.0.0'
  const major = version.split('.')[0]
  return [
    ['Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }],
    [
      'Emulation.setUserAgentOverride',
      {
        userAgent:
          `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) ` +
          `Chrome/${major}.0.0.0 ${phone ? 'Mobile ' : ''}Safari/537.36`,
        platform: 'Linux armv8l',
        userAgentMetadata: {
          brands: [
            { brand: 'Chromium', version: major },
            { brand: 'Not_A Brand', version: '24' },
          ],
          fullVersionList: [
            { brand: 'Chromium', version },
            { brand: 'Not_A Brand', version: '24.0.0.0' },
          ],
          platform: 'Android',
          platformVersion: '10.0.0',
          architecture: '',
          model: '',
          mobile: phone,
        },
      },
    ],
  ]
}
