import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PortRequestError } from '@shared/port-rpc'
import { setLocale, t } from '../i18n'
import { originId } from './origins'

type Listener = (...args: unknown[]) => void

interface FakeWindowState {
  destroyed: boolean
  listeners: Map<string, Listener[]>
  loadURL: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
  executeJavaScript: ReturnType<
    typeof vi.fn<(script: string, userGesture?: boolean) => Promise<unknown>>
  >
  printToPDF: ReturnType<typeof vi.fn<(options?: unknown) => Promise<Buffer>>>
  setAudioMuted: ReturnType<typeof vi.fn<(muted: boolean) => void>>
  setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn<(policy: string) => void>>
  setWindowOpenHandler: ReturnType<typeof vi.fn<(handler: unknown) => void>>
  stop: ReturnType<typeof vi.fn<() => void>>
  destroy: ReturnType<typeof vi.fn<() => void>>
}

let currentWindow: FakeWindowState

class MockBrowserWindow {
  readonly webContents: {
    setAudioMuted: FakeWindowState['setAudioMuted']
    setWebRTCIPHandlingPolicy: FakeWindowState['setWebRTCIPHandlingPolicy']
    setWindowOpenHandler: FakeWindowState['setWindowOpenHandler']
    on: (event: string, listener: Listener) => void
    loadURL: FakeWindowState['loadURL']
    executeJavaScript: FakeWindowState['executeJavaScript']
    printToPDF: FakeWindowState['printToPDF']
    stop: FakeWindowState['stop']
  }

  constructor() {
    this.webContents = {
      setAudioMuted: currentWindow.setAudioMuted,
      setWebRTCIPHandlingPolicy: currentWindow.setWebRTCIPHandlingPolicy,
      setWindowOpenHandler: currentWindow.setWindowOpenHandler,
      on: (event: string, listener: Listener) => {
        const list = currentWindow.listeners.get(event) ?? []
        list.push(listener)
        currentWindow.listeners.set(event, list)
      },
      loadURL: currentWindow.loadURL,
      executeJavaScript: currentWindow.executeJavaScript,
      printToPDF: currentWindow.printToPDF,
      stop: currentWindow.stop,
    }
  }

  isDestroyed(): boolean {
    return currentWindow.destroyed
  }

  destroy(): void {
    currentWindow.destroyed = true
    currentWindow.destroy()
  }
}

vi.mock('electron', () => ({
  BrowserWindow: MockBrowserWindow,
}))

vi.mock('../events', () => ({
  limitBroadcasts: vi.fn(),
}))

const { printViewer, viewerResults } = await import('./print')

function makeFakeWindow(): FakeWindowState {
  return {
    destroyed: false,
    listeners: new Map(),
    loadURL: vi.fn(async () => {}),
    executeJavaScript: vi.fn(async () => true),
    printToPDF: vi.fn(async () => Buffer.from('%PDF-1.4\n')),
    setAudioMuted: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    stop: vi.fn(),
    destroy: vi.fn(),
  }
}

describe('printViewer HTML vs typed viewer modes', () => {
  const host = originId('art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3')
  const pageUrl = `kettu-artifact://${host}/_kettu/v/1/index.html`

  beforeEach(() => {
    setLocale('en')
    currentWindow = makeFakeWindow()
  })

  afterEach(() => {
    setLocale('en')
    vi.useRealTimers()
  })

  it('loads plain HTML entry URL directly without ?view=print or dataset.ready polling and enforces subframe guards', async () => {
    vi.useFakeTimers()
    const scripts: string[] = []
    currentWindow.executeJavaScript.mockImplementation(async (script: string) => {
      scripts.push(script)
      return true
    })

    const promise = printViewer({} as never, pageUrl, { waitForViewer: false })
    await vi.advanceTimersByTimeAsync(450)
    const pdf = await promise

    expect(pdf.toString('utf8')).toBe('%PDF-1.4\n')
    expect(currentWindow.loadURL).toHaveBeenCalledWith(pageUrl)
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).not.toContain('dataset.ready')
    expect(scripts[0]).toContain('document.fonts')
    expect(currentWindow.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    expect(currentWindow.destroy).toHaveBeenCalledTimes(1)

    const frameGuard = currentWindow.listeners.get('will-frame-navigate')?.[0]
    expect(frameGuard).toBeTypeOf('function')

    const blockedExternal = {
      isMainFrame: false,
      isSameDocument: false,
      url: 'https://evil.example/steal',
      preventDefault: vi.fn(),
    }
    frameGuard!(blockedExternal)
    expect(blockedExternal.preventDefault).toHaveBeenCalledTimes(1)

    const allowedSameOrigin = {
      isMainFrame: false,
      isSameDocument: false,
      url: `kettu-artifact://${host}/_kettu/v/1/embed.html`,
      preventDefault: vi.fn(),
    }
    frameGuard!(allowedSameOrigin)
    expect(allowedSameOrigin.preventDefault).not.toHaveBeenCalled()

    const allowedSrcdoc = {
      isMainFrame: false,
      isSameDocument: false,
      url: 'about:srcdoc',
      preventDefault: vi.fn(),
    }
    frameGuard!(allowedSrcdoc)
    expect(allowedSrcdoc.preventDefault).not.toHaveBeenCalled()
  })

  it('loads ?view=print and polls dataset.ready for typed viewers', async () => {
    vi.useFakeTimers()
    let calls = 0
    currentWindow.executeJavaScript.mockImplementation(async (script: string) => {
      expect(script).toContain("dataset.ready === 'true'")
      calls++
      return calls >= 2
    })

    const promise = printViewer({} as never, pageUrl, { waitForViewer: true })
    await vi.advanceTimersByTimeAsync(200)
    const pdf = await promise

    expect(pdf.toString('utf8')).toBe('%PDF-1.4\n')
    expect(currentWindow.loadURL).toHaveBeenCalledWith(`${pageUrl}?view=print`)
    expect(calls).toBe(2)
    expect(currentWindow.destroy).toHaveBeenCalledTimes(1)
  })

  it('stops a page that never finishes loading and prints what it shows', async () => {
    vi.useFakeTimers()
    currentWindow.loadURL.mockImplementation(() => new Promise(() => {}))

    const promise = printViewer({} as never, pageUrl, { waitForViewer: false })
    await vi.advanceTimersByTimeAsync(20_000)

    expect((await promise).toString('utf8')).toBe('%PDF-1.4\n')
    expect(currentWindow.stop).toHaveBeenCalledTimes(1)
    expect(currentWindow.stop.mock.invocationCallOrder[0]).toBeLessThan(
      currentWindow.printToPDF.mock.invocationCallOrder[0]!,
    )
    expect(currentWindow.destroy).toHaveBeenCalledTimes(1)
  })

  it('destroys the window and rejects with a timeout when printing or reading results hangs', async () => {
    vi.useFakeTimers()
    const hang = () => new Promise<never>(() => {})
    const cases = [
      () => {
        currentWindow.printToPDF.mockImplementation(hang)
        return printViewer({} as never, pageUrl, { waitForViewer: false })
      },
      () => {
        currentWindow.executeJavaScript.mockImplementation((script) =>
          script.includes('dataset.results') ? hang() : Promise.resolve(true),
        )
        return viewerResults({} as never, pageUrl)
      },
    ]
    for (const start of cases) {
      currentWindow = makeFakeWindow()
      let caught: unknown
      void start().catch((error: unknown) => {
        caught = error
      })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(caught).toBeInstanceOf(PortRequestError)
      expect(caught).toMatchObject({ code: 'timeout', message: t('artifacts.printTimedOut') })
      expect(currentWindow.destroy).toHaveBeenCalledTimes(1)
    }
  })

  it('runs the media script of an untrusted page without a user gesture', async () => {
    vi.useFakeTimers()
    const promise = printViewer({} as never, pageUrl, { waitForViewer: false })
    await vi.advanceTimersByTimeAsync(450)
    await promise
    expect(currentWindow.executeJavaScript).toHaveBeenCalledWith(expect.any(String), false)
  })

  it('rejects with classified unavailable error when the print window is destroyed mid-load', async () => {
    currentWindow.loadURL.mockImplementation(async () => {
      currentWindow.destroyed = true
    })

    let caught: unknown
    try {
      await printViewer({} as never, pageUrl, { waitForViewer: false })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PortRequestError)
    expect(caught).toMatchObject({
      code: 'unavailable',
      message: t('artifacts.printClosed'),
    })
  })
})
