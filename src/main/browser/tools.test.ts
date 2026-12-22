import { describe, expect, it, vi } from 'vitest'
import { BrowserTools } from './tools'
import type { CdpMessageListener, CdpTarget } from './transport'
import type { BrowserViews } from './views'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  WebContentsView: class {},
  app: { isPackaged: false, getPath: () => '/tmp' },
  session: {},
  shell: {},
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

const FAKE_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')

class FakeScreenshotTarget implements CdpTarget {
  private readonly listeners = new Set<CdpMessageListener>()

  getURL(): string {
    return 'https://example.com/'
  }

  getTitle(): string {
    return 'Example'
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
    switch (method) {
      case 'Runtime.evaluate':
        if (params.expression === 'window.devicePixelRatio') {
          return { result: { value: 1 } } as T
        }
        return { result: { value: undefined } } as T
      case 'Page.getLayoutMetrics':
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } } as T
      case 'Page.captureScreenshot':
        return { data: FAKE_JPEG_BASE64 } as T
      default:
        return {} as T
    }
  }
}

describe('BrowserTools screenshot forwarding', () => {
  it('forwards imageMimeType alongside image from BrowserCdp', async () => {
    const target = new FakeScreenshotTarget()
    const views = {
      isReadOnly: () => false,
      hasWindow: () => true,
      allowTab: vi.fn(),
      userTabFor: () => null,
      setProject: vi.fn(),
      setStrictOrigins: vi.fn(),
      setOriginWait: vi.fn(),
      setDriving: vi.fn(),
      readyAgentTab: vi.fn(async () => {}),
      agentTab: () => 'tab-1',
      tabContents: (tabId: string) => (tabId === 'tab-1' ? target : null),
      pointScale: async () => 1,
      unpinch: () => null,
      steady: async <T>(_tabId: string, capture: () => Promise<T>) => capture(),
    } as unknown as BrowserViews

    const tools = new BrowserTools({
      views,
      controlChanged: vi.fn(),
      opened: vi.fn(),
      log: vi.fn(),
    })
    tools.watch('tab-1', target)

    const answer = await tools.call(1, 's1', 'browser_take_screenshot', {})
    expect(answer).toEqual({
      result: {
        text: 'Took a screenshot of the page at https://example.com/.',
        value: { url: 'https://example.com/', title: 'Example' },
        image: FAKE_JPEG_BASE64,
        imageMimeType: 'image/jpeg',
      },
    })
  })

  it('scopes tab-targeted takeOver/handBack/revertTakeOver/controlForTab strictly to the controlled tab', async () => {
    const target = new FakeScreenshotTarget()
    const views = {
      isReadOnly: () => false,
      hasWindow: () => true,
      allowTab: vi.fn(),
      userTabFor: () => null,
      setProject: vi.fn(),
      setStrictOrigins: vi.fn(),
      setOriginWait: vi.fn(),
      setDriving: vi.fn(),
      readyAgentTab: vi.fn(async () => {}),
      agentTab: () => 'tab-1',
      tabContents: (tabId: string) => (tabId === 'tab-1' ? target : null),
      pointScale: async () => 1,
      unpinch: () => null,
      steady: async <T>(_tabId: string, capture: () => Promise<T>) => capture(),
    } as unknown as BrowserViews

    const handedBack = vi.fn()
    const tools = new BrowserTools({
      views,
      controlChanged: vi.fn(),
      handedBack,
      opened: vi.fn(),
      log: vi.fn(),
    })
    tools.watch('tab-1', target)

    await tools.call(1, 's1', 'browser_take_screenshot', {})
    expect(tools.controlForTab('s1', 'tab-1')).toEqual({ kind: 'agent', acting: false })
    expect(tools.controlForTab('s1', 'tab-2')).toEqual({ kind: 'idle' })

    // Actions referencing a different tab must not pause or mutate the controlled tab.
    expect(tools.takeOver('s1', 'tab-2')).toBe(false)
    expect(tools.control('s1').kind).toBe('agent')

    // Actions referencing the controlled tab transition cleanly.
    expect(tools.takeOver('s1', 'tab-1')).toBe(true)
    expect(tools.controlForTab('s1', 'tab-1').kind).toBe('you')
    expect(tools.controlForTab('s1', 'tab-2').kind).toBe('idle')

    expect(tools.handBack('s1', 'tab-2')).toBe(false)
    expect(tools.revertTakeOver('s1', 'tab-2')).toBe(false)
    expect(tools.control('s1').kind).toBe('you')

    expect(tools.revertTakeOver('s1', 'tab-1')).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')
    expect(handedBack).not.toHaveBeenCalled()

    // Omitting tabId (e.g. desktop panel controls) continues acting on the session's controlled tab.
    expect(tools.takeOver('s1')).toBe(true)
    expect(tools.handBack('s1')).toBe(true)
    expect(handedBack).toHaveBeenCalledTimes(1)
  })
})
