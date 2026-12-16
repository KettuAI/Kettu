import { describe, expect, it, vi } from 'vitest'
import { SurfaceControls } from '@shared/control'
import { BrowserCdp, MAX_PAGE_HEIGHT, MAX_SHOT_SIDE, SCREENSHOT_JPEG_QUALITY } from './cdp'
import type { CdpMessageListener, CdpTarget } from './transport'

const FAKE_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')

class FakeCdpTarget implements CdpTarget {
  readonly sent: Array<{ method: string; params: Record<string, unknown> }> = []
  private readonly listeners = new Set<CdpMessageListener>()
  dpr = 1
  viewportWidth = 1280
  viewportHeight = 800
  contentWidth = 1280
  contentHeight = 2400
  screenshotData = FAKE_JPEG_BASE64

  getURL(): string {
    return 'https://example.com/dashboard'
  }

  getTitle(): string {
    return 'Dashboard'
  }

  isDestroyed(): boolean {
    return false
  }

  isCrashed(): boolean {
    return false
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async sendCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    switch (method) {
      case 'Runtime.evaluate':
        if (params.expression === 'window.devicePixelRatio') {
          return { result: { value: this.dpr } } as T
        }
        return { result: { value: undefined } } as T
      case 'Page.getLayoutMetrics':
        return {
          cssVisualViewport: {
            clientWidth: this.viewportWidth,
            clientHeight: this.viewportHeight,
          },
          cssContentSize: {
            width: this.contentWidth,
            height: this.contentHeight,
          },
        } as T
      case 'Page.captureScreenshot':
        return { data: this.screenshotData } as T
      default:
        return {} as T
    }
  }
}

function makeCdp(target: FakeCdpTarget) {
  const controls = new SurfaceControls({ changed: () => {} })
  const cdp = new BrowserCdp({
    tab: () => 'tab-1',
    tabContents: (tabId) => (tabId === 'tab-1' ? target : null),
    load: vi.fn(),
    back: vi.fn(),
    reload: vi.fn(),
    tabs: vi.fn(),
    resize: vi.fn(),
    controls,
    log: vi.fn(),
  })
  cdp.watch('tab-1', target)
  return cdp
}

const wait = () => ({ deadline: Date.now() + 5_000, waiting: () => {} })

describe('BrowserCdp browser_take_screenshot', () => {
  it('captures viewport screenshots as JPEG with quality 85 and returns imageMimeType', async () => {
    const target = new FakeCdpTarget()
    const cdp = makeCdp(target)

    const result = await cdp.call('s1', 'browser_take_screenshot', {}, wait())

    const captureCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(SCREENSHOT_JPEG_QUALITY).toBe(85)
    expect(captureCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: true,
      captureBeyondViewport: false,
    })
    expect(result).toEqual({
      text: 'Took a screenshot of the page at https://example.com/dashboard.',
      value: { url: 'https://example.com/dashboard', title: 'Dashboard' },
      image: FAKE_JPEG_BASE64,
      imageMimeType: 'image/jpeg',
    })
  })

  it('caps high-DPR viewport captures to MAX_SHOT_SIDE while encoding JPEG', async () => {
    const target = new FakeCdpTarget()
    target.dpr = 2
    target.viewportWidth = 1280
    target.viewportHeight = 800
    const cdp = makeCdp(target)

    const result = await cdp.call('s1', 'browser_take_screenshot', {}, wait())

    const captureCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(captureCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: true,
      clip: {
        x: 0,
        y: 0,
        width: 1280,
        height: 800,
        scale: MAX_SHOT_SIDE / (1280 * 2),
      },
      captureBeyondViewport: false,
    })
    expect(result.imageMimeType).toBe('image/jpeg')
  })

  it('preserves full_page clamping and MAX_SHOT_SIDE scaling while encoding JPEG', async () => {
    const target = new FakeCdpTarget()
    target.dpr = 2
    target.contentWidth = 1280
    target.contentHeight = 12_000
    const cdp = makeCdp(target)

    const result = await cdp.call('s1', 'browser_take_screenshot', { full_page: true }, wait())

    const captureCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(captureCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: true,
      clip: {
        x: 0,
        y: 0,
        width: 1280,
        height: MAX_PAGE_HEIGHT,
        scale: MAX_SHOT_SIDE / (MAX_PAGE_HEIGHT * 2),
      },
      captureBeyondViewport: true,
    })
    expect(result.image).toBe(FAKE_JPEG_BASE64)
    expect(result.imageMimeType).toBe('image/jpeg')
  })
})
