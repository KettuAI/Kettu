import { describe, expect, it } from 'vitest'
import enArtifacts from './locales/en/artifacts.json'
import zhArtifacts from './locales/zh-CN/artifacts.json'
import enBrowser from './locales/en/browser.json'
import zhBrowser from './locales/zh-CN/browser.json'
import enSettings from './locales/en/settings.json'
import zhSettings from './locales/zh-CN/settings.json'
import enShell from './locales/en/shell.json'
import zhShell from './locales/zh-CN/shell.json'
import {
  acceptBrowserFindRequest,
  applyBrowserFindResult,
  arrangeSurfaceTabKeys,
  BROWSER_DIALOG_TYPES,
  BROWSER_EXTENSION_DOCS_URL,
  BROWSER_EXTENSION_DOCS_URL_ZH,
  BROWSER_EXTENSION_DOWNLOAD_URL,
  BROWSER_EXTENSION_DOWNLOAD_URL_ZH,
  browserExtensionDocsUrl,
  browserExtensionDownloadUrl,
  browserFindRequestOptions,
  browserSplitMinHeight,
  canonicalBrowserUrl,
  canonicalExternalBrowserName,
  classifyExternalChromeError,
  cleanupSurfaceRestoreKeys,
  createBrowserFindTracker,
  customViewportFor,
  desktopViewportFor,
  discardBrowserFindRequest,
  DRAFT_BROWSER_PREFIX,
  effectiveBrowserPanelEngine,
  EMPTY_BROWSER_FIND_SUMMARY,
  EXTERNAL_BROWSER_TAB_ID,
  EXTERNAL_CHROME_ERROR_CODES,
  extensionInstanceMatchesBrowser,
  filterRemainingInstalledBrowsers,
  fitPageViewport,
  fitViewport,
  hasOpenBrowserSurfaceTab,
  invalidateBrowserFindTracker,
  isBrowserDialogType,
  inferExternalBrowserIdFromName,
  isAgentOwnedBrowserTab,
  isDraftBrowserSession,
  isFixedFrameViewport,
  isGenericChromeBrowserName,
  isUsableBrowserFrame,
  isUsableDevToolsFrame,
  MAX_DESKTOP_VIEWPORT_HEIGHT,
  mergeSurfaceTabOrder,
  MIN_BROWSER_FRAME_SIDE,
  MIN_DEVTOOLS_FRAME_SIDE,
  MIN_DEVTOOLS_PANEL_HEIGHT,
  normalizeExternalExtensionBrowserId,
  PAGE_SIZES,
  pageSizeOf,
  parseSessionBrowserTabs,
  reconcileDraftBrowserSessions,
  replaceSurfaceKeyInOrder,
  resolveBrowserSurfaceStripMode,
  resolveExtensionBrowserIdentity,
  sameBrowserUrl,
  samePageSize,
  sameSessionBrowserTabs,
  sessionBrowserTabsOf,
  shouldFoldBrowserSurface,
  SIZE_LINE_ROOM,
  stageSurfaceRestoreKeys,
  type BrowserBounds,
  type DetectedDesktopBrowser,
} from './browser'

const frameOf = (width: number, height: number, x = 0, y = 0, radius = 8): BrowserBounds => ({
  x,
  y,
  width,
  height,
  radius,
})

describe('desktopViewportFor', () => {
  it('expands desktop logical height to fill a tall narrow side panel', () => {
    const viewport = desktopViewportFor(frameOf(780, 920))
    expect(viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: Math.round(920 / (780 / 1280)),
      mobile: false,
    })
    expect(viewport.height).toBe(1510)
  })

  it('fills a wide pane natively at 1:1', () => {
    expect(desktopViewportFor(frameOf(1440, 900))).toEqual({
      name: 'desktop',
      width: 1440,
      height: 900,
      mobile: false,
    })
    expect(desktopViewportFor(frameOf(1280, 800))).toEqual({
      name: 'desktop',
      width: 1280,
      height: 800,
      mobile: false,
    })
  })

  it('avoids clipping in a short narrow pane by matching aspect ratio', () => {
    const viewport = desktopViewportFor(frameOf(780, 300))
    expect(viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: Math.round(300 / (780 / 1280)),
      mobile: false,
    })
  })

  it('falls back to default desktop dimensions for transient degenerate frames (#3255)', () => {
    expect(isUsableBrowserFrame(frameOf(8, 800))).toBe(false)
    expect(isUsableBrowserFrame(frameOf(MIN_BROWSER_FRAME_SIDE - 1, 800))).toBe(false)
    expect(isUsableBrowserFrame(frameOf(800, MIN_BROWSER_FRAME_SIDE - 1))).toBe(false)
    expect(isUsableBrowserFrame(frameOf(0, 0))).toBe(false)
    expect(isUsableBrowserFrame(frameOf(Number.NaN, 800))).toBe(false)
    expect(isUsableBrowserFrame(frameOf(MIN_BROWSER_FRAME_SIDE, MIN_BROWSER_FRAME_SIDE))).toBe(true)

    for (const degenerate of [
      frameOf(8, 800),
      frameOf(1, 900),
      frameOf(800, 8),
      frameOf(1440, 12),
      frameOf(0, 800),
      frameOf(Number.NaN, 800),
    ]) {
      const viewport = desktopViewportFor(degenerate)
      expect(viewport).toEqual(PAGE_SIZES.desktop)

      // Even if fitted into a settled pane later, the viewport never collapses to a ~1% strip.
      const fitted = fitPageViewport(frameOf(800, 800), viewport, SIZE_LINE_ROOM)
      expect(fitted.bounds.width).toBe(800)
      expect(fitted.scale).toBeCloseTo(800 / 1280, 6)
    }
  })

  it('clamps extreme aspect ratios on narrow usable frames to MAX_DESKTOP_VIEWPORT_HEIGHT (#3255)', () => {
    const viewport = desktopViewportFor(frameOf(MIN_BROWSER_FRAME_SIDE, 1200))
    expect(viewport).toEqual({
      name: 'desktop',
      width: PAGE_SIZES.desktop.width,
      height: MAX_DESKTOP_VIEWPORT_HEIGHT,
      mobile: false,
    })
  })

  it('keeps logical width floor while adapting height to fill resized frames (#6252)', () => {
    const narrowed = desktopViewportFor(frameOf(780, 880), 1440)
    expect(narrowed).toEqual({
      name: 'desktop',
      width: 1440,
      height: Math.round(880 / (780 / 1440)),
      mobile: false,
    })
    const fittedNarrowed = fitPageViewport(frameOf(780, 880), narrowed, SIZE_LINE_ROOM)
    expect(fittedNarrowed.showSizeLine).toBe(false)
    expect(fittedNarrowed.bounds).toEqual(frameOf(780, 880))

    const widened = desktopViewportFor(frameOf(1600, 900), 1280)
    expect(widened).toEqual({
      name: 'desktop',
      width: 1600,
      height: 900,
      mobile: false,
    })
  })
})

describe('customViewportFor (#6252)', () => {
  it('honors requested desktop width while expanding height to fill a tall side panel', () => {
    const frame = frameOf(789, 880, 420, 64)
    const viewport = customViewportFor(frame, { width: 1360, height: 860 })
    expect(viewport).toEqual({
      name: 'custom',
      width: 1360,
      height: Math.round(880 / (789 / 1360)),
      mobile: false,
    })

    const fitted = fitPageViewport(frame, viewport, SIZE_LINE_ROOM)
    expect(fitted.showSizeLine).toBe(false)
    expect(fitted.bounds).toEqual(frame)
    expect(fitted.scale).toBeCloseTo(789 / 1360, 6)
  })

  it('fills full height without scaling up when pane is wider than custom width', () => {
    const frame = frameOf(1500, 900, 100, 40)
    const viewport = customViewportFor(frame, { width: 1024, height: 768 })
    expect(viewport).toEqual({
      name: 'custom',
      width: 1024,
      height: 900,
      mobile: false,
    })
    const fitted = fitPageViewport(frame, viewport, SIZE_LINE_ROOM)
    expect(fitted.showSizeLine).toBe(false)
    expect(fitted.scale).toBe(1)
    expect(fitted.bounds).toEqual({
      x: 100 + Math.floor((1500 - 1024) / 2),
      y: 40,
      width: 1024,
      height: 900,
      radius: 8,
    })
  })

  it('falls back to requested dimensions for degenerate frames', () => {
    expect(customViewportFor(frameOf(0, 800), { width: 1360, height: 860 })).toEqual({
      name: 'custom',
      width: 1360,
      height: 860,
      mobile: false,
    })
  })
})

describe('fitPageViewport', () => {
  it('fills the entire frame with zero bottom gap for desktop viewports', () => {
    const frames = [
      frameOf(780, 920, 420, 64),
      frameOf(474, 644, 681, 93),
      frameOf(520, 901),
      frameOf(1200, 740),
      frameOf(1280, 800),
      frameOf(1440, 900),
      frameOf(780, 300),
    ]
    for (const frame of frames) {
      const viewport = desktopViewportFor(frame)
      const fitted = fitPageViewport(frame, viewport, SIZE_LINE_ROOM)
      expect(fitted.showSizeLine).toBe(false)
      expect(fitted.bounds).toEqual(frame)
      expect(fitted.scale).toBeCloseTo(Math.min(1, frame.width / viewport.width), 6)
    }
  })

  it('scales a frozen desktop viewport without reserving a bottom caption strip when the pane shrinks', () => {
    const initial = frameOf(780, 920, 400, 60)
    const frozen = desktopViewportFor(initial)

    // Narrowing the pane keeps the frozen logical size and scales down cleanly.
    const narrowed = fitPageViewport(frameOf(600, 920, 400, 60), frozen, SIZE_LINE_ROOM)
    expect(narrowed.showSizeLine).toBe(false)
    expect(narrowed.scale).toBeCloseTo(600 / 1280, 6)
    expect(narrowed.bounds).toEqual({
      x: 400,
      y: 60,
      width: 600,
      height: Math.round(1510 * (600 / 1280)),
      radius: 8,
    })

    // Widening the pane centers the frozen desktop viewport vertically without clipping.
    const widened = fitPageViewport(frameOf(1000, 920, 400, 60), frozen, SIZE_LINE_ROOM)
    expect(widened.showSizeLine).toBe(false)
    expect(widened.bounds.height).toBeGreaterThanOrEqual(919)
    expect(widened.bounds.height).toBeLessThanOrEqual(920)
    expect(widened.bounds.width).toBeLessThan(1000)
    expect(widened.bounds.x).toBeGreaterThan(400)
  })

  it('preserves centered framing and bottom size caption room only for fixed mobile presets', () => {
    const frame = frameOf(780, 920, 100, 40)

    const tablet = fitPageViewport(frame, PAGE_SIZES.tablet, SIZE_LINE_ROOM)
    expect(tablet.showSizeLine).toBe(true)
    expect(tablet.bounds.height).toBe(920 - SIZE_LINE_ROOM)
    expect(tablet.bounds.x).toBeGreaterThan(frame.x)
    expect(tablet.scale).toBeLessThan(1)

    const phone = fitPageViewport(frame, PAGE_SIZES.phone, SIZE_LINE_ROOM)
    expect(phone.showSizeLine).toBe(true)
    expect(phone.scale).toBe(1)
    expect(phone.bounds).toEqual({
      x: 100 + Math.floor((780 - 390) / 2),
      y: 40,
      width: 390,
      height: 844,
      radius: 8,
    })

    const custom = customViewportFor(frame, { width: 1360, height: 860 })
    const fittedCustom = fitPageViewport(frame, custom, SIZE_LINE_ROOM)
    expect(fittedCustom.showSizeLine).toBe(false)
    expect(fittedCustom.bounds).toEqual(frame)
    expect(fittedCustom.scale).toBeCloseTo(780 / 1360, 6)
  })

  it('returns native unscaled full-frame bounds for null (Fill pane)', () => {
    const frame = frameOf(780, 920, 100, 40)
    expect(fitPageViewport(frame, null, SIZE_LINE_ROOM)).toEqual({
      bounds: frame,
      scale: 1,
      showSizeLine: false,
    })
  })
})

describe('fitViewport & page size helpers', () => {
  it('never enlarges a viewport beyond 100% scale', () => {
    const { bounds, scale } = fitViewport(frameOf(1400, 1000), PAGE_SIZES.phone, SIZE_LINE_ROOM)
    expect(scale).toBe(1)
    expect(bounds.width).toBe(390)
    expect(bounds.height).toBe(844)
  })

  it('distinguishes fixed-frame mobile viewports from desktop, custom, and native fill', () => {
    expect(isFixedFrameViewport(null)).toBe(false)
    expect(isFixedFrameViewport(PAGE_SIZES.desktop)).toBe(false)
    expect(isFixedFrameViewport(PAGE_SIZES.tablet)).toBe(true)
    expect(isFixedFrameViewport(PAGE_SIZES.phone)).toBe(true)
    expect(isFixedFrameViewport({ name: 'custom', width: 1360, height: 860, mobile: false })).toBe(
      false,
    )
  })

  it('keeps browser_resize pageSizeOf validation backward-compatible', () => {
    expect(pageSizeOf({ size: 'desktop' })).toEqual(PAGE_SIZES.desktop)
    expect(pageSizeOf({ size: 'tablet' })).toEqual(PAGE_SIZES.tablet)
    expect(pageSizeOf({ size: 'phone' })).toEqual(PAGE_SIZES.phone)
    expect(pageSizeOf({ width: 1024, height: 768 })).toEqual({
      name: 'custom',
      width: 1024,
      height: 768,
      mobile: false,
    })
    expect(pageSizeOf({ size: 'phone', width: null, height: null })).toEqual(PAGE_SIZES.phone)
    expect(pageSizeOf({ size: null, width: 1024, height: 768 })).toEqual({
      name: 'custom',
      width: 1024,
      height: 768,
      mobile: false,
    })
    expect('error' in pageSizeOf({ size: null, width: null, height: null })).toBe(true)
    expect('error' in pageSizeOf({ size: 'fit' })).toBe(true)
    expect(samePageSize(PAGE_SIZES.desktop, { ...PAGE_SIZES.desktop })).toBe(true)
    expect(samePageSize(PAGE_SIZES.desktop, null)).toBe(false)
  })
})

describe('canonicalBrowserUrl & sameBrowserUrl (#2858)', () => {
  it('normalizes scheme/host casing, default ports, trailing slashes, and empty fragments', () => {
    expect(canonicalBrowserUrl('HTTPS://Example.COM:443')).toBe('https://example.com/')
    expect(canonicalBrowserUrl('http://EXAMPLE.com:80/docs/')).toBe('http://example.com/docs')
    expect(canonicalBrowserUrl('https://example.com/docs///#')).toBe('https://example.com/docs')
    expect(sameBrowserUrl('https://example.com', 'https://example.com/')).toBe(true)
    expect(sameBrowserUrl('https://example.com:443/guide', 'https://example.com/guide/')).toBe(true)
    expect(sameBrowserUrl('http://localhost:80/app#', 'http://localhost/app')).toBe(true)
    expect(
      sameBrowserUrl('https://example.com/guide/#install', 'https://example.com/guide#install'),
    ).toBe(true)
  })

  it('keeps distinct queries, non-empty hashes, ports, and paths separate', () => {
    expect(sameBrowserUrl('https://example.com/search?q=a', 'https://example.com/search?q=b')).toBe(
      false,
    )
    expect(sameBrowserUrl('https://example.com/docs#a', 'https://example.com/docs#b')).toBe(false)
    expect(sameBrowserUrl('https://example.com/docs', 'https://example.com/docs#a')).toBe(false)
    expect(sameBrowserUrl('http://localhost:5173/#/a', 'http://localhost:5173/#/b')).toBe(false)
    expect(sameBrowserUrl('http://localhost:3000/', 'http://localhost:5173/')).toBe(false)
    expect(sameBrowserUrl('https://a@example.com/', 'https://b@example.com/')).toBe(false)
  })

  it('returns null / false for empty, blank, or non-http(s) URLs', () => {
    expect(canonicalBrowserUrl(null)).toBeNull()
    expect(canonicalBrowserUrl(undefined)).toBeNull()
    expect(canonicalBrowserUrl('')).toBeNull()
    expect(canonicalBrowserUrl('about:blank')).toBeNull()
    expect(canonicalBrowserUrl('file:///tmp/index.html')).toBeNull()
    expect(sameBrowserUrl('about:blank', 'about:blank')).toBe(false)
    expect(sameBrowserUrl(null, 'https://example.com')).toBe(false)
  })
})

describe('session browser tab projection and validation (#2260)', () => {
  it('projects BrowserState tabs and normalizes URLs, titles and active selection', () => {
    const projected = sessionBrowserTabsOf({
      selected: 't2',
      tabs: [
        {
          id: 't1',
          url: 'https://example.com/docs',
          title: 'Docs',
          loading: true,
          released: false,
          opener: null,
          by: 'user',
          allowed: false,
        },
        {
          id: 't2',
          url: 'file:///etc/passwd',
          title: '',
          loading: false,
          released: true,
          opener: 't1',
          by: 'agent',
          allowed: true,
        },
      ],
    })
    expect(projected).toEqual([
      {
        id: 't1',
        url: 'https://example.com/docs',
        title: 'Docs',
        active: false,
        by: 'user',
        allowed: false,
      },
      {
        id: 't2',
        url: null,
        title: null,
        active: true,
        by: 'agent',
        allowed: true,
      },
    ])
    expect(sameSessionBrowserTabs(projected, [...projected])).toBe(true)
    expect(
      sameSessionBrowserTabs(projected, [{ ...projected[0]!, active: true }, projected[1]!]),
    ).toBe(false)
  })

  it('validates reported tab payloads and rejects non-http URLs or duplicate ids', () => {
    expect(
      parseSessionBrowserTabs([
        {
          id: 't1',
          url: 'http://localhost:3000/',
          title: 'App',
          active: true,
          by: 'user',
          allowed: false,
        },
      ]),
    ).toEqual([
      {
        id: 't1',
        url: 'http://localhost:3000/',
        title: 'App',
        active: true,
        by: 'user',
        allowed: false,
      },
    ])
    expect(
      parseSessionBrowserTabs([
        {
          id: 't1',
          url: 'javascript:alert(1)',
          title: null,
          active: true,
          by: 'user',
          allowed: false,
        },
      ]),
    ).toBeNull()
    expect(
      parseSessionBrowserTabs([
        { id: 't1', url: null, title: null, active: true, by: 'user', allowed: false },
        { id: 't1', url: null, title: null, active: false, by: 'agent', allowed: true },
      ]),
    ).toBeNull()
  })
})

describe('browserExtensionDownloadUrl & browserExtensionDocsUrl', () => {
  it('按界面语言返回对应的中英文官网扩展下载页与安装指南地址', () => {
    expect(browserExtensionDownloadUrl('zh-CN')).toBe(BROWSER_EXTENSION_DOWNLOAD_URL_ZH)
    expect(browserExtensionDownloadUrl('ZH')).toBe(BROWSER_EXTENSION_DOWNLOAD_URL_ZH)
    expect(browserExtensionDownloadUrl('en')).toBe(BROWSER_EXTENSION_DOWNLOAD_URL)
    expect(browserExtensionDownloadUrl('en-US')).toBe(BROWSER_EXTENSION_DOWNLOAD_URL)

    expect(browserExtensionDocsUrl('zh-CN')).toBe(BROWSER_EXTENSION_DOCS_URL_ZH)
    expect(browserExtensionDocsUrl('zh-Hans')).toBe(BROWSER_EXTENSION_DOCS_URL_ZH)
    expect(browserExtensionDocsUrl('en')).toBe(BROWSER_EXTENSION_DOCS_URL)
  })
})

describe('external browser extension identity resolution & dedupe (#4265)', () => {
  const detected = (
    id: DetectedDesktopBrowser['id'],
    name: string,
    installed = true,
  ): DetectedDesktopBrowser => ({
    id,
    name,
    installed,
    userDataDir: installed ? `/mock/${id}` : null,
    devToolsActivePortFound: false,
    supportsAutoConnect: id !== 'arc',
  })

  it('仅接受白名单规范 browserId，过滤非法值与路径字符串', () => {
    expect(normalizeExternalExtensionBrowserId('Vivaldi')).toBe('vivaldi')
    expect(normalizeExternalExtensionBrowserId(' chrome-beta ')).toBe('chrome-beta')
    expect(normalizeExternalExtensionBrowserId('unknown')).toBe('unknown')
    expect(normalizeExternalExtensionBrowserId('/Applications/Vivaldi.app')).toBeNull()
    expect(normalizeExternalExtensionBrowserId('')).toBeNull()
    expect(normalizeExternalExtensionBrowserId(null)).toBeNull()
    expect(canonicalExternalBrowserName('vivaldi')).toBe('Vivaldi')
    expect(canonicalExternalBrowserName('chrome-canary')).toBe('Google Chrome Canary')
  })

  it('宿主识别的已知 browserId 优先覆盖旧版扩展泛化错报的 Google Chrome', () => {
    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'vivaldi',
        reportedBrowserName: 'Google Chrome',
      }),
    ).toEqual({
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
    })

    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'arc',
        reportedBrowserName: 'Google Chrome',
      }),
    ).toEqual({
      browserId: 'arc',
      browserName: 'Arc',
    })

    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'dia',
        reportedBrowserName: 'Google Chrome',
      }),
    ).toEqual({
      browserId: 'dia',
      browserName: 'Dia',
    })

    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'chrome-beta',
        reportedBrowserId: 'chrome',
        reportedBrowserName: 'Google Chrome',
      }),
    ).toEqual({
      browserId: 'chrome-beta',
      browserName: 'Google Chrome Beta',
    })

    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'opera',
        reportedBrowserName: 'Google Chrome',
      }),
    ).toEqual({
      browserId: 'opera',
      browserName: 'Opera',
    })
  })

  it('宿主明确识别为 unknown 时避免误标 Google Chrome，并保留扩展非泛化品牌', () => {
    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'unknown',
        reportedBrowserName: 'Google Chrome',
      }),
    ).toEqual({
      browserId: 'unknown',
      browserName: 'Chromium',
    })

    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'unknown',
        reportedBrowserName: 'Chrome',
      }),
    ).toEqual({
      browserId: 'unknown',
      browserName: 'Chromium',
    })

    // 若扩展自报非泛化品牌名，保留显示名且不将其误归为 chrome/chromium。
    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'unknown',
        reportedBrowserName: 'Yandex Browser',
      }),
    ).toEqual({
      browserId: 'unknown',
      browserName: 'Yandex Browser',
    })

    expect(
      resolveExtensionBrowserIdentity({
        hostBrowserId: 'unknown',
        reportedBrowserId: 'opera',
        reportedBrowserName: 'Opera',
      }),
    ).toEqual({
      browserId: 'opera',
      browserName: 'Opera',
    })
  })

  it('无 hostBrowserId 时向后兼容旧版宿主，并按名称或扩展 browserId 推断', () => {
    expect(
      resolveExtensionBrowserIdentity({
        reportedBrowserName: 'Microsoft Edge',
      }),
    ).toEqual({
      browserId: 'edge',
      browserName: 'Microsoft Edge',
    })

    expect(
      resolveExtensionBrowserIdentity({
        reportedBrowserId: 'vivaldi',
        reportedBrowserName: 'Google Chrome',
      }),
    ).toEqual({
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
    })

    expect(inferExternalBrowserIdFromName('SearchBrowser')).toBeNull()
    expect(inferExternalBrowserIdFromName('MediaBrowser')).toBeNull()
    expect(inferExternalBrowserIdFromName('Obsidian')).toBeNull()
    expect(inferExternalBrowserIdFromName('Arc')).toBe('arc')
    expect(inferExternalBrowserIdFromName('Dia')).toBe('dia')
    expect(inferExternalBrowserIdFromName('ego lite')).toBe('ego-lite')
    expect(inferExternalBrowserIdFromName('Lego Lite')).toBeNull()
    expect(inferExternalBrowserIdFromName('Google Chrome Beta')).toBe('chrome-beta')
    expect(inferExternalBrowserIdFromName('Google Chrome')).toBe('chrome')
    expect(isGenericChromeBrowserName('Google Chrome')).toBe(true)
    expect(isGenericChromeBrowserName('Vivaldi')).toBe(false)
  })

  it('已安装列表去重优先使用结构化 browserId，支持多 Profile 且不误吞未知浏览器', () => {
    const installed = [
      detected('chrome', 'Google Chrome', true),
      detected('chrome-beta', 'Google Chrome Beta', true),
      detected('dia', 'Dia', true),
      detected('vivaldi', 'Vivaldi', true),
      detected('chromium', 'Chromium', true),
      detected('edge', 'Microsoft Edge', false),
    ]

    // 单个或多个 Vivaldi Profile 连接时，均仅隐藏下方 Vivaldi「未连接」行，保留未连接的 Chrome / Beta / Dia / Chromium。
    const remainingAfterVivaldi = filterRemainingInstalledBrowsers(
      installed,
      [
        { browserId: 'vivaldi', browserName: 'Vivaldi' },
        { browserId: 'vivaldi', browserName: 'Vivaldi' },
      ],
      true,
    )
    expect(remainingAfterVivaldi.map((b) => b.id)).toEqual([
      'chrome',
      'chrome-beta',
      'dia',
      'chromium',
    ])

    // 多个 Dia Profile 连接时仅隐藏 Dia「未连接」行，不影响其他浏览器。
    const remainingAfterDia = filterRemainingInstalledBrowsers(
      installed,
      [
        { browserId: 'dia', browserName: 'Dia' },
        { browserId: 'dia', browserName: 'Dia' },
      ],
      true,
    )
    expect(remainingAfterDia.map((b) => b.id)).toEqual([
      'chrome',
      'chrome-beta',
      'vivaldi',
      'chromium',
    ])

    // 未知浏览器（browserId: 'unknown', browserName: 'Chromium'）不会错误去重已安装的 Chromium 或 Chrome。
    const remainingAfterUnknown = filterRemainingInstalledBrowsers(
      installed,
      [{ browserId: 'unknown', browserName: 'Chromium' }],
      true,
    )
    expect(remainingAfterUnknown.map((b) => b.id)).toEqual([
      'chrome',
      'chrome-beta',
      'dia',
      'vivaldi',
      'chromium',
    ])

    // 旧版无结构化 browserId 的实例继续回退名称匹配。
    expect(
      extensionInstanceMatchesBrowser({ browserName: 'Google Chrome Beta' }, 'chrome-beta'),
    ).toBe(true)
    expect(extensionInstanceMatchesBrowser({ browserName: 'Google Chrome Beta' }, 'chrome')).toBe(
      false,
    )

    // autoconnect 模式下不按扩展实例去重。
    const remainingAutoconnect = filterRemainingInstalledBrowsers(
      installed,
      [{ browserId: 'vivaldi', browserName: 'Vivaldi' }],
      false,
    )
    expect(remainingAutoconnect.map((b) => b.id)).toEqual([
      'chrome',
      'chrome-beta',
      'dia',
      'vivaldi',
      'chromium',
    ])
  })
})

describe('isAgentOwnedBrowserTab 与页面尺寸禁用态文案 (#4708)', () => {
  it('仅在控制权归属 agent 且当前选中非空标签即为 agentTab 时判定为被 Agent 占用', () => {
    // Agent 正在控制当前选中的标签页（含 acting 为 true/false 的整个回合控制周期）：返回 true。
    expect(
      isAgentOwnedBrowserTab({
        control: { kind: 'agent', acting: true },
        selected: 'tab-agent',
        agentTab: 'tab-agent',
      }),
    ).toBe(true)
    expect(
      isAgentOwnedBrowserTab({
        control: { kind: 'agent', acting: false },
        selected: 'tab-agent',
        agentTab: 'tab-agent',
      }),
    ).toBe(true)

    // Agent 在操作 agentTab，但用户切换到了其他标签页：不应禁用当前用户标签页。
    expect(
      isAgentOwnedBrowserTab({
        control: { kind: 'agent', acting: true },
        selected: 'tab-user',
        agentTab: 'tab-agent',
      }),
    ).toBe(false)

    // 选中标签页或 agentTab 为空时，不误判为占用（避免 null === null 误命中）。
    expect(
      isAgentOwnedBrowserTab({
        control: { kind: 'agent', acting: false },
        selected: null,
        agentTab: null,
      }),
    ).toBe(false)

    // 用户已接管、Agent 等待用户操作或回合已空闲时，即使选中 agentTab 也应允许调整页面尺寸。
    expect(
      isAgentOwnedBrowserTab({
        control: { kind: 'you', since: 1 },
        selected: 'tab-agent',
        agentTab: 'tab-agent',
      }),
    ).toBe(false)
    expect(
      isAgentOwnedBrowserTab({
        control: {
          kind: 'asks',
          ask: { id: 1, step: 'sign_in', target: 'example.com', reason: 'Sign in' },
        },
        selected: 'tab-agent',
        agentTab: 'tab-agent',
      }),
    ).toBe(false)
    expect(
      isAgentOwnedBrowserTab({
        control: { kind: 'idle' },
        selected: 'tab-agent',
        agentTab: 'tab-agent',
      }),
    ).toBe(false)
    expect(isAgentOwnedBrowserTab(undefined)).toBe(false)
  })

  it('browser.json 的 viewport.disabledAgent 在 en 与 zh-CN 中非空且 {{agent}} 占位符对齐', () => {
    const placeholdersOf = (text: string) =>
      [...new Set([...text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]!))].sort()

    expect(enBrowser.viewport.disabledAgent.trim().length).toBeGreaterThan(0)
    expect(zhBrowser.viewport.disabledAgent.trim().length).toBeGreaterThan(0)
    expect(placeholdersOf(enBrowser.viewport.disabledAgent)).toEqual(['agent'])
    expect(placeholdersOf(zhBrowser.viewport.disabledAgent)).toEqual(['agent'])
    expect(Object.keys(zhBrowser.viewport).sort()).toEqual(Object.keys(enBrowser.viewport).sort())
  })

  it('settings.json 的浏览器独立代理与高级代理联动文案在 en 与 zh-CN 中完整对齐 (#4579)', () => {
    expect(Object.keys(zhSettings.browser.proxy).sort()).toEqual(
      Object.keys(enSettings.browser.proxy).sort(),
    )
    expect(Object.keys(zhSettings.advanced.proxy).sort()).toEqual(
      Object.keys(enSettings.advanced.proxy).sort(),
    )
    expect(Object.keys(zhSettings.advanced.proxy.applyToBrowser).sort()).toEqual(
      Object.keys(enSettings.advanced.proxy.applyToBrowser).sort(),
    )
    for (const locale of [enSettings, zhSettings]) {
      expect(locale.browser.groups.network.trim().length).toBeGreaterThan(0)
      expect(locale.browser.proxy.catalogDescription).toContain('follow')
      expect(locale.browser.proxy.catalogDescription).toContain('direct')
      expect(locale.browser.proxy.followGlobalCustomNote).toContain('{{url}}')
      expect(locale.browser.proxy.followGlobalCustomNote).toContain('<link>')
      expect(locale.browser.proxy.followSystemNote).toContain('<link>')
      expect(locale.advanced.proxy.applyToBrowser.description).toContain('<link>')
      expect(locale.advanced.proxy.applyToBrowser.overriddenDirect).toContain('<link>')
      expect(locale.advanced.proxy.applyToBrowser.overriddenCustom).toContain('{{url}}')
      expect(locale.advanced.proxy.applyToBrowser.overriddenCustom).toContain('<link>')
      expect(locale.advanced.proxy.browserFollowNote).toContain('<link>')
      expect(locale.advanced.proxy.browserOverriddenDirectNote).toContain('<link>')
      expect(locale.advanced.proxy.browserOverriddenCustomNote).toContain('{{url}}')
      expect(locale.advanced.proxy.browserOverriddenCustomNote).toContain('<link>')
      expect(locale.agentSettings.warning.browserProxy.trim().length).toBeGreaterThan(0)
    }
  })

  it('identifies draft browser context keys and reconciles active vs stale drafts (#4907)', () => {
    const draftA = `${DRAFT_BROWSER_PREFIX}/Users/dev/project-a`
    const draftB = `${DRAFT_BROWSER_PREFIX}/Users/dev/project-b`
    const remoteDraft = `${DRAFT_BROWSER_PREFIX}kettu-host:0123456789abcdef0123456789abcdef:/srv/app`

    expect(isDraftBrowserSession(draftA)).toBe(true)
    expect(isDraftBrowserSession(remoteDraft)).toBe(true)
    expect(isDraftBrowserSession(DRAFT_BROWSER_PREFIX)).toBe(false)
    expect(isDraftBrowserSession('')).toBe(false)
    expect(isDraftBrowserSession('s_01abc')).toBe(false)
    expect(isDraftBrowserSession('task:t1')).toBe(false)
    expect(isDraftBrowserSession('bot:b1')).toBe(false)

    // Leaving project-a while project-b remains active marks only project-a as stale.
    expect(
      reconcileDraftBrowserSessions([draftA, draftB, 's_persisted'], [draftB, draftB, 'ignored']),
    ).toEqual({
      active: [draftB],
      stale: [draftA],
    })

    // Leaving all draft screens marks every tracked draft as stale so resources are reclaimed.
    expect(reconcileDraftBrowserSessions([draftB, draftA], [])).toEqual({
      active: [],
      stale: [draftA, draftB],
    })

    // Project-less New session draft panels on local and remote hosts are also valid draft keys.
    const localNoProject = `${DRAFT_BROWSER_PREFIX}no-project:local`
    const remoteNoProject = `${DRAFT_BROWSER_PREFIX}no-project:host-1`
    expect(isDraftBrowserSession(localNoProject)).toBe(true)
    expect(isDraftBrowserSession(remoteNoProject)).toBe(true)
    expect(
      reconcileDraftBrowserSessions([localNoProject, remoteNoProject], [localNoProject]),
    ).toEqual({
      active: [localNoProject],
      stale: [remoteNoProject],
    })
  })

  it('keeps New session side-panel empty and unavailable copy aligned in en and zh-CN (#5047)', () => {
    expect(Object.keys(zhShell.surfaces.list.off).sort()).toEqual(
      Object.keys(enShell.surfaces.list.off).sort(),
    )
    expect(Object.keys(zhShell.surfaces.unavailable).sort()).toEqual(
      Object.keys(enShell.surfaces.unavailable).sort(),
    )
    expect(Object.keys(zhArtifacts.sideList.empty).sort()).toEqual(
      Object.keys(enArtifacts.sideList.empty).sort(),
    )
    for (const locale of [enShell, zhShell]) {
      expect(locale.surfaces.list.off.noProject.trim().length).toBeGreaterThan(0)
      expect(locale.surfaces.unavailable.noProjectTitle.trim().length).toBeGreaterThan(0)
      expect(locale.surfaces.unavailable.noProjectText.trim().length).toBeGreaterThan(0)
      expect(locale.surfaces.unavailable.firstMessageTitle.trim().length).toBeGreaterThan(0)
      expect(locale.surfaces.unavailable.firstMessageText.trim().length).toBeGreaterThan(0)
    }
    for (const locale of [enArtifacts, zhArtifacts]) {
      expect(locale.sideList.empty.noSession.title.trim().length).toBeGreaterThan(0)
      expect(locale.sideList.empty.noSession.body.trim().length).toBeGreaterThan(0)
      expect(locale.sideList.empty.noProject.title.trim().length).toBeGreaterThan(0)
      expect(locale.sideList.empty.noProject.body.trim().length).toBeGreaterThan(0)
    }
  })
})

describe('classifyExternalChromeError (#4212)', () => {
  it('classifies common Chrome direct-connection errors into stable locale keys', () => {
    expect(
      classifyExternalChromeError(
        'External Chrome is not connected. Open Chrome 144+, enable remote debugging at chrome://inspect/#remote-debugging, or switch this session back to Kettu built-in browser.',
      ),
    ).toBe('notConnected')
    expect(classifyExternalChromeError('External Chrome is not connected.')).toBe('notConnected')
    expect(
      classifyExternalChromeError(
        'Timed out waiting for Chrome remote debugging authorization. Click Allow in Chrome and try again.',
      ),
    ).toBe('authTimeout')
    expect(
      classifyExternalChromeError('Chrome closed the remote debugging connection (code 1006).'),
    ).toBe('connectionClosed')
    expect(classifyExternalChromeError('External Chrome connection closed: closed (1006)')).toBe(
      'connectionClosed',
    )
    expect(
      classifyExternalChromeError(
        'Could not connect to Chrome remote debugging: Unexpected server response: 403',
      ),
    ).toBe('connectionClosed')
    expect(
      classifyExternalChromeError(
        'Could not connect to Chrome remote debugging: connect ECONNREFUSED 127.0.0.1:9222',
      ),
    ).toBe('connectFailed')
    expect(
      classifyExternalChromeError('CDP command Browser.getVersion timed out after 20000 ms.'),
    ).toBe('timeout')
    expect(classifyExternalChromeError('CDP error -32601')).toBe('protocolError')
    expect(classifyExternalChromeError('Unexpected custom failure')).toBeNull()
    expect(classifyExternalChromeError('')).toBeNull()
    expect(classifyExternalChromeError('   ')).toBeNull()
    expect(classifyExternalChromeError(null)).toBeNull()
    expect(classifyExternalChromeError(undefined)).toBeNull()
  })

  it('keeps browser.engine.errors aligned in en and zh-CN settings catalogs', () => {
    const expectedKeys = [...EXTERNAL_CHROME_ERROR_CODES, 'unknown'].sort()
    expect(Object.keys(enSettings.browser.engine.errors).sort()).toEqual(expectedKeys)
    expect(Object.keys(zhSettings.browser.engine.errors).sort()).toEqual(expectedKeys)
    for (const locale of [enSettings, zhSettings]) {
      for (const code of EXTERNAL_CHROME_ERROR_CODES) {
        expect(locale.browser.engine.errors[code].trim().length).toBeGreaterThan(0)
      }
      expect(locale.browser.engine.errors.unknown).toContain('{{detail}}')
    }
  })
})

describe('browser side-panel tab availability across external engine switches (#5853)', () => {
  it('keeps the browser side-panel tab active and prevents auto-folding when switching to a disconnected external engine', () => {
    for (const targetEngine of ['autoconnect', 'extension'] as const) {
      const effective = effectiveBrowserPanelEngine({ engine: targetEngine })
      expect(effective).toBe(targetEngine)

      // Switching from built-in (with 1+ open tabs) to a disconnected external engine must never
      // fold the side panel away from the browser tab.
      expect(
        shouldFoldBrowserSurface(
          { panel: 'sess-1', engine: 'builtin', builtinPages: 2 },
          { panel: 'sess-1', engine: targetEngine, builtinPages: 0, shown: 'browser' },
        ),
      ).toBe(false)

      // Strip shows the synthetic external browser tab while active, and keeps it selectable when
      // viewing another side-panel tab so the user can always click back to reconnect or switch.
      expect(
        resolveBrowserSurfaceStripMode({
          engine: targetEngine,
          shown: 'browser',
          externalTabOpen: true,
        }),
      ).toBe('external-tab')
      expect(
        resolveBrowserSurfaceStripMode({
          engine: targetEngine,
          shown: 'terminal',
          externalTabOpen: true,
        }),
      ).toBe('external-tab')
      expect(
        hasOpenBrowserSurfaceTab({
          builtinTabCount: 0,
          external: { engine: targetEngine },
          externalTabOpen: true,
        }),
      ).toBe(true)

      // Clicking back to the browser tab from another tab never triggers an auto-fold bounce-out.
      expect(
        shouldFoldBrowserSurface(
          { panel: 'sess-1', engine: targetEngine, builtinPages: 0 },
          { panel: 'sess-1', engine: targetEngine, builtinPages: 0, shown: 'browser' },
        ),
      ).toBe(false)
    }
  })

  it('allows explicitly closing the external browser tab without resurrecting hidden built-in tabs', () => {
    expect(EXTERNAL_BROWSER_TAB_ID).toBe('__external__')
    expect(
      resolveBrowserSurfaceStripMode({
        engine: 'autoconnect',
        shown: 'terminal',
        externalTabOpen: false,
      }),
    ).toBe('none')
    expect(
      hasOpenBrowserSurfaceTab({
        builtinTabCount: 2,
        external: { engine: 'autoconnect' },
        externalTabOpen: false,
      }),
    ).toBe(false)
    // Re-opening the browser pane immediately reveals the external tab again.
    expect(
      resolveBrowserSurfaceStripMode({
        engine: 'extension',
        shown: 'browser',
        externalTabOpen: false,
      }),
    ).toBe('external-tab')
  })

  it('keeps the browser tab open when switching back to built-in and only folds when built-in loses its last tab', () => {
    // Switching back from a disconnected external engine to built-in with zero built-in tabs stays
    // on the built-in empty state instead of folding away.
    expect(
      shouldFoldBrowserSurface(
        { panel: 'sess-1', engine: 'autoconnect', builtinPages: 0 },
        { panel: 'sess-1', engine: 'builtin', builtinPages: 0, shown: 'browser' },
      ),
    ).toBe(false)
    expect(
      resolveBrowserSurfaceStripMode({
        engine: 'builtin',
        shown: 'browser',
        externalTabOpen: false,
      }),
    ).toBe('builtin')

    // Closing the last built-in tab while remaining on the built-in engine in the same panel still
    // folds away as before.
    expect(
      shouldFoldBrowserSurface(
        { panel: 'sess-1', engine: 'builtin', builtinPages: 1 },
        { panel: 'sess-1', engine: 'builtin', builtinPages: 0, shown: 'browser' },
      ),
    ).toBe(true)

    // Switching panels never folds the newly focused panel.
    expect(
      shouldFoldBrowserSurface(
        { panel: 'sess-1', engine: 'builtin', builtinPages: 1 },
        { panel: 'sess-2', engine: 'builtin', builtinPages: 0, shown: 'browser' },
      ),
    ).toBe(false)

    // Read-only Bot work sessions remain locked to built-in mode.
    expect(effectiveBrowserPanelEngine({ engine: 'autoconnect' }, true)).toBe('builtin')
    expect(
      hasOpenBrowserSurfaceTab({
        builtinTabCount: 1,
        external: { engine: 'autoconnect' },
        externalTabOpen: false,
        readOnly: true,
      }),
    ).toBe(true)
  })

  it('recognizes valid browser JS dialog types and defines matching en/zh-CN dialog locales (#7241)', () => {
    for (const type of BROWSER_DIALOG_TYPES) {
      expect(isBrowserDialogType(type)).toBe(true)
    }
    for (const bad of ['', 'modal', 'PROMPT', null, undefined, 1]) {
      expect(isBrowserDialogType(bad)).toBe(false)
    }
    const enKeys = Object.keys(enBrowser.dialog).sort()
    const zhKeys = Object.keys(zhBrowser.dialog).sort()
    expect(enKeys).toEqual(zhKeys)
    for (const key of enKeys) {
      expect((enBrowser.dialog as Record<string, string>)[key]!.trim().length).toBeGreaterThan(0)
      expect((zhBrowser.dialog as Record<string, string>)[key]!.trim().length).toBeGreaterThan(0)
    }
  })

  it('defines aligned en and zh-CN copy for certificate exceptions and HTTP fallback (#3536)', () => {
    const placeholdersOf = (text: string) =>
      [...new Set([...text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]!))].sort()

    expect(Object.keys(zhBrowser.notice).sort()).toEqual(Object.keys(enBrowser.notice).sort())
    expect(enBrowser.notice.openWithHttp.trim().length).toBeGreaterThan(0)
    expect(zhBrowser.notice.openWithHttp.trim().length).toBeGreaterThan(0)

    const enCertKeys = Object.keys(enBrowser.cert).sort()
    const zhCertKeys = Object.keys(zhBrowser.cert).sort()
    expect(zhCertKeys).toEqual(enCertKeys)
    for (const key of enCertKeys) {
      const enVal = (enBrowser.cert as Record<string, string>)[key]!
      const zhVal = (zhBrowser.cert as Record<string, string>)[key]!
      expect(enVal.trim().length).toBeGreaterThan(0)
      expect(zhVal.trim().length).toBeGreaterThan(0)
      expect(placeholdersOf(zhVal), key).toEqual(placeholdersOf(enVal))
    }
  })
})

describe('browser in-page find options and result tracker (#7179)', () => {
  it('sets Electron findNext=true for initial searches and findNext=false for stepping', () => {
    expect(browserFindRequestOptions('start', { matchCase: false })).toEqual({
      forward: true,
      findNext: true,
      matchCase: false,
    })
    expect(browserFindRequestOptions('start', { forward: false, matchCase: true })).toEqual({
      forward: true,
      findNext: true,
      matchCase: true,
    })
    expect(browserFindRequestOptions('step', { forward: true, matchCase: false })).toEqual({
      forward: true,
      findNext: false,
      matchCase: false,
    })
    expect(browserFindRequestOptions('step', { forward: false, matchCase: true })).toEqual({
      forward: false,
      findNext: false,
      matchCase: true,
    })
  })

  it('shows initial count, steps matches, clears stale counts on query change, and rejects late results', () => {
    const tracker = createBrowserFindTracker()

    // Initial search for "foo": found-in-page arrives before find() IPC resolves.
    expect(
      applyBrowserFindResult(tracker, {
        requestId: 1,
        activeMatchOrdinal: 1,
        matches: 4,
        finalUpdate: true,
      }),
    ).toBeNull()
    expect(acceptBrowserFindRequest(tracker, 1)).toEqual({
      active: 1,
      total: 4,
      settled: true,
    })

    // Step forward (Enter) -> 2 / 4.
    expect(acceptBrowserFindRequest(tracker, 2)).toBeNull()
    expect(
      applyBrowserFindResult(tracker, {
        requestId: 2,
        activeMatchOrdinal: 2,
        matches: 4,
        finalUpdate: true,
      }),
    ).toEqual({
      closed: false,
      summary: { active: 2, total: 4, settled: true },
    })

    // Query changes to "xxxxx": invalidate active request so stale events from req 2 are dropped.
    invalidateBrowserFindTracker(tracker)
    expect(
      applyBrowserFindResult(tracker, {
        requestId: 2,
        activeMatchOrdinal: 3,
        matches: 4,
        finalUpdate: true,
      }),
    ).toBeNull()

    // Late superseded step request id (req 3) is discarded and its results are never applied.
    discardBrowserFindRequest(tracker, 3)
    expect(
      applyBrowserFindResult(tracker, {
        requestId: 3,
        activeMatchOrdinal: 4,
        matches: 4,
        finalUpdate: true,
      }),
    ).toBeNull()

    // New query "xxxxx" (req 4) settles with 0 matches.
    expect(acceptBrowserFindRequest(tracker, 4)).toBeNull()
    expect(
      applyBrowserFindResult(tracker, {
        requestId: 4,
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true,
      }),
    ).toEqual({
      closed: false,
      summary: { active: 0, total: 0, settled: true },
    })

    // Request id 0 settles immediately to empty results.
    expect(acceptBrowserFindRequest(tracker, 0)).toEqual({
      active: 0,
      total: 0,
      settled: true,
    })

    // Main-initiated close resets state and clears floor.
    expect(
      applyBrowserFindResult(tracker, {
        requestId: 0,
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true,
        closed: true,
      }),
    ).toEqual({
      closed: true,
      summary: EMPTY_BROWSER_FIND_SUMMARY,
    })
    expect(tracker.floorRequestId).toBe(0)
  })
})

describe('surface tab restore ordering across sessions after restart (#7180)', () => {
  function simulateRestore(
    initialOrder: string[] | undefined,
    savedIds: string[],
    allocatedIds: string[],
    updateTiming: 'immediate' | 'deferred',
    staticKeys: string[] = [],
  ): string[] {
    let order = initialOrder ? [...initialOrder] : undefined
    const oldKeys = savedIds.map((id) => `browser:${id}`)
    const staged = stageSurfaceRestoreKeys(order, oldKeys)
    order = staged.order
    const awaited = new Set(staged.stagedKeys)
    const liveKeys: string[] = [...staticKeys]

    const syncRow = () => {
      const shown = arrangeSurfaceTabKeys(order, liveKeys)
      order = mergeSurfaceTabOrder(order ?? [], shown, awaited)
    }

    for (let i = 0; i < allocatedIds.length; i++) {
      const nextKey = `browser:${allocatedIds[i]!}`
      liveKeys.push(nextKey)
      if (updateTiming === 'immediate') syncRow()
      const stagedKey = staged.stagedKeys[i]!
      awaited.delete(stagedKey)
      order = replaceSurfaceKeyInOrder(order, stagedKey, nextKey) ?? order
      if (updateTiming === 'deferred') syncRow()
    }

    awaited.clear()
    order = cleanupSurfaceRestoreKeys(order, new Set(staged.stagedKeys)) ?? order
    return arrangeSurfaceTabKeys(order, liveKeys)
  }

  it('preserves session A tab order A, B when session B restores first and claims t1', () => {
    // Before restart: session A had [t1 (A), t2 (B)], session B had [t3 (C)].
    // After restart: session B restores first and gets t1; session A restores next and gets t2, t3.
    const sessionBImmediate = simulateRestore(['browser:t3'], ['t3'], ['t1'], 'immediate')
    expect(sessionBImmediate).toEqual(['browser:t1'])

    const sessionAImmediate = simulateRestore(
      ['browser:t1', 'browser:t2'],
      ['t1', 't2'],
      ['t2', 't3'],
      'immediate',
    )
    expect(sessionAImmediate).toEqual(['browser:t2', 'browser:t3'])

    const sessionADeferred = simulateRestore(
      ['browser:t1', 'browser:t2'],
      ['t1', 't2'],
      ['t2', 't3'],
      'deferred',
    )
    expect(sessionADeferred).toEqual(['browser:t2', 'browser:t3'])
  })

  it('preserves interleaved non-browser tabs, dragged order, cycles, and partial restore cleanup', () => {
    // Interleaved non-browser tabs keep exact positions around restored browser tabs.
    const interleaved = simulateRestore(
      ['terminal:term-1', 'browser:t1', 'files:a.ts', 'browser:t2'],
      ['t1', 't2'],
      ['t2', 't3'],
      'immediate',
      ['terminal:term-1', 'files:a.ts'],
    )
    expect(interleaved).toEqual(['terminal:term-1', 'browser:t2', 'files:a.ts', 'browser:t3'])

    // User-dragged order [B (t2), A (t1)] remains [B (t3), A (t2)] after overlapping remap.
    const dragged = simulateRestore(
      ['browser:t2', 'browser:t1'],
      ['t1', 't2'],
      ['t2', 't3'],
      'immediate',
    )
    expect(dragged).toEqual(['browser:t3', 'browser:t2'])

    // Direct ID swap (t1 -> t2, t2 -> t1) preserves original positions.
    const swapped = simulateRestore(
      ['browser:t1', 'browser:t2'],
      ['t1', 't2'],
      ['t2', 't1'],
      'immediate',
    )
    expect(swapped).toEqual(['browser:t2', 'browser:t1'])

    // Partial restore (only first of 2 tabs opened before error/limit) removes leftover placeholder.
    const staged = stageSurfaceRestoreKeys(
      ['browser:t1', 'browser:t2'],
      ['browser:t1', 'browser:t2'],
    )
    let order = replaceSurfaceKeyInOrder(staged.order, staged.stagedKeys[0]!, 'browser:t2')
    order = cleanupSurfaceRestoreKeys(order, new Set(staged.stagedKeys)) ?? order
    expect(order).toEqual(['browser:t2'])
  })
})

describe('docked DevTools frame thresholds and split panel min heights (#7181)', () => {
  it('checks docked DevTools usable frame threshold against MIN_DEVTOOLS_FRAME_SIDE', () => {
    expect(isUsableDevToolsFrame({ width: 500, height: MIN_DEVTOOLS_FRAME_SIDE })).toBe(true)
    expect(isUsableDevToolsFrame({ width: MIN_DEVTOOLS_FRAME_SIDE, height: 80 })).toBe(true)
    expect(isUsableDevToolsFrame({ width: 500, height: MIN_DEVTOOLS_FRAME_SIDE - 1 })).toBe(false)
    expect(isUsableDevToolsFrame({ width: 500, height: 8 })).toBe(false)
    expect(isUsableDevToolsFrame({ width: 500, height: 0 })).toBe(false)
    expect(isUsableDevToolsFrame({ width: Number.NaN, height: 100 })).toBe(false)
  })

  it('expands split min heights for find bar, DevTools error list, and renderer zoom', () => {
    // Upper page panel without and with a 43px find bar.
    expect(browserSplitMinHeight(MIN_BROWSER_FRAME_SIDE, 0, 1)).toBe(120)
    expect(browserSplitMinHeight(MIN_BROWSER_FRAME_SIDE, 43, 1)).toBe(163)
    expect(browserSplitMinHeight(MIN_BROWSER_FRAME_SIDE, 43, 0.8)).toBe(193)

    // Lower DevTools panel with 30px header only vs 30px header + 112px error list.
    expect(browserSplitMinHeight(MIN_DEVTOOLS_FRAME_SIDE, 30, 1, MIN_DEVTOOLS_PANEL_HEIGHT)).toBe(
      140,
    )
    expect(browserSplitMinHeight(MIN_DEVTOOLS_FRAME_SIDE, 142, 1, MIN_DEVTOOLS_PANEL_HEIGHT)).toBe(
      182,
    )
    expect(
      browserSplitMinHeight(MIN_DEVTOOLS_FRAME_SIDE, 142, 0.8, MIN_DEVTOOLS_PANEL_HEIGHT),
    ).toBe(192)
  })
})
