import { EventEmitter } from 'node:events'
import type { OnBeforeRequestListenerDetails, Session, WebContents, WebFrameMain } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { GENUI_FRAME_MAX_HTML_BYTES } from '@shared/genui'
import { PLUGIN_FRAME_HEADER_CSP } from '@shared/plugin-frame/policy'
import { mayOpenWindow } from '../artifacts/guards'
import { isPermissionAllowed } from '../permissions'
import { isRevoked, watchSubframes } from '../subframes'
import {
  filterGenUiRequests,
  frameGenUi,
  GENUI_FRAME_CSP,
  GENUI_SCHEME,
  genUiExactUrlHost,
  GenUiFrames,
  genUiHost,
  guardGenUiFrames,
  mayGenUiRequest,
  mayLoadGenUiUrl,
  requestingGenUi,
  respondGenUi,
} from './frames'

interface FakeFrame {
  parent: FakeFrame | null
  url: string
  origin: string
  frames: FakeFrame[]
  framesInSubtree: FakeFrame[]
  frameTreeNodeId: number
  processId: number
  routingId: number
}

class FakeContents extends EventEmitter {
  destroyed = false
  mainFrame: FakeFrame
  focusedFrame: FakeFrame | null
  private nextId = 2

  constructor(public readonly id = 1) {
    super()
    this.mainFrame = {
      parent: null,
      url: 'http://localhost:5173/',
      origin: 'http://localhost:5173',
      frames: [],
      framesInSubtree: [],
      frameTreeNodeId: 1,
      processId: 1,
      routingId: 1,
    }
    this.mainFrame.framesInSubtree = [this.mainFrame]
    this.focusedFrame = this.mainFrame
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  addChildFrame(parent: FakeFrame = this.mainFrame): FakeFrame {
    const id = this.nextId++
    const child: FakeFrame = {
      parent,
      url: '',
      origin: 'null',
      frames: [],
      framesInSubtree: [],
      frameTreeNodeId: id,
      processId: 1,
      routingId: id,
    }
    parent.frames.push(child)
    this.mainFrame.framesInSubtree.push(child)
    this.emit('frame-created', {}, { frame: child })
    return child
  }

  commitFrame(frame: FakeFrame, url: string, origin: string): void {
    frame.url = url
    frame.origin = origin
    this.emit('did-frame-navigate', {}, url, 200, 'OK', false, frame.processId, frame.routingId)
  }

  navigateMain(): void {
    this.mainFrame.frames = []
    this.mainFrame.framesInSubtree = [this.mainFrame]
    this.emit('did-navigate', {}, this.mainFrame.url, 200, 'OK')
  }

  destroy(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
}

const asContents = (c: FakeContents) => c as unknown as WebContents
const asFrame = (f: FakeFrame) => f as unknown as WebFrameMain

describe('a plugin’s own page', () => {
  it('is served under its own policy, with every connection refused', () => {
    const frames = new GenUiFrames()
    const win = asContents(new FakeContents(1))
    const { headers } = respondGenUi(new Request(frames.open(win, '<p>', 'plugin')), frames)
    expect(headers.get('Content-Security-Policy')).toBe(PLUGIN_FRAME_HEADER_CSP)
    expect(headers.get('Connection-Allowlist')).toBe('()')
    const card = respondGenUi(new Request(frames.open(win, '<p>')), frames)
    expect(card.headers.get('Content-Security-Policy')).toBe(GENUI_FRAME_CSP)
    const large = 'x'.repeat(GENUI_FRAME_MAX_HTML_BYTES + 1)
    expect(() => frames.open(win, large)).toThrow('exceeds')
    expect(() => frames.open(win, large, 'plugin')).not.toThrow()
  })
})

describe('GenUiFrames registry and protocol', () => {
  it('passes on app shortcuts typed in a card and in a page of a plugin, and no others', () => {
    const frames = new GenUiFrames()
    const win = asContents(new FakeContents(1))
    const at = (url: string) =>
      asFrame({ url, origin: url.replace(/\/$/, ''), parent: null } as unknown as FakeFrame)
    const card = frames.open(win, '<p>')
    expect(frames.passesKeys(at(card))).toBe(true)
    expect(frames.passesKeys(at(frames.open(win, '<p>', 'plugin')))).toBe(true)
    expect(frames.passesKeys(at('https://example.com/'))).toBe(false)
    expect(frames.passesKeys(null)).toBe(false)
    frames.close(win, card)
    expect(frames.passesKeys(at(card))).toBe(false)
  })

  it('issues unique per-window isolated URLs and serves them with strict offline CSP headers', async () => {
    const frames = new GenUiFrames()
    const winA = new FakeContents(1)
    const winB = new FakeContents(2)
    const html = '<!doctype html><html><body><script>window.ok=1</script></body></html>'

    const url = frames.open(asContents(winA), html)
    expect(url).toMatch(/^kettu-genui:\/\/[0-9a-f]{32}\/$/)
    expect(frames.size).toBe(1)
    expect(frames.isOpenedIn(asContents(winA), url)).toBe(true)
    expect(frames.isOpenedIn(asContents(winB), url)).toBe(false)
    expect(frames.isOpenedIn(asContents(winA), `${url}sub`)).toBe(false)
    expect(frames.isOpenedIn(asContents(winA), `${url}?x=1`)).toBe(false)
    expect(frames.isOpenedIn(asContents(winA), 'about:srcdoc')).toBe(false)

    const response = respondGenUi(new Request(url), frames)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(html)
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
    const csp = response.headers.get('Content-Security-Policy')
    expect(csp).toBe(GENUI_FRAME_CSP)
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).not.toContain('allow-same-origin')
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("script-src 'unsafe-inline'")
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("frame-src 'none'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).not.toMatch(/https?:/)
    expect(response.headers.get('Permissions-Policy')).toContain('camera=()')
    expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('rejects non-GET methods, subpaths, query strings, and unknown hosts', () => {
    const frames = new GenUiFrames()
    const win = new FakeContents(1)
    const url = frames.open(asContents(win), '<p>hi</p>')

    expect(respondGenUi(new Request(url, { method: 'POST' }), frames).status).toBe(405)
    expect(respondGenUi(new Request(`${url}other.html`), frames).status).toBe(404)
    expect(respondGenUi(new Request(`${url}?v=1`), frames).status).toBe(404)
    expect(respondGenUi(new Request(`${GENUI_SCHEME}://${'f'.repeat(32)}/`), frames).status).toBe(
      404,
    )
    expect(genUiHost('https://example.com/')).toBeNull()
    expect(genUiExactUrlHost(`${url}extra`)).toBeNull()
  })

  it('frees memory and revokes origins on close, main-frame reload, and window destruction', () => {
    const frames = new GenUiFrames()
    const winA = new FakeContents(1)
    const winB = new FakeContents(2)

    const urlA1 = frames.open(asContents(winA), '<p>a1</p>')
    const urlA2 = frames.open(asContents(winA), '<p>a2</p>')
    const urlB1 = frames.open(asContents(winB), '<p>b1</p>')
    expect(frames.size).toBe(3)

    // Cross-window close must not affect another window's frame.
    frames.close(asContents(winB), urlA1)
    expect(frames.isOpenedIn(asContents(winA), urlA1)).toBe(true)

    // Owner close releases and invalidates the frame immediately.
    frames.close(asContents(winA), urlA1)
    expect(frames.isOpenedIn(asContents(winA), urlA1)).toBe(false)
    expect(respondGenUi(new Request(urlA1), frames).status).toBe(404)
    expect(frames.size).toBe(2)

    // Main-frame navigation (reload) clears all remaining frames for that window only.
    winA.navigateMain()
    expect(frames.isOpenedIn(asContents(winA), urlA2)).toBe(false)
    expect(respondGenUi(new Request(urlA2), frames).status).toBe(404)
    expect(frames.isOpenedIn(asContents(winB), urlB1)).toBe(true)
    expect(frames.size).toBe(1)

    // Window destruction clears its frames as well.
    winB.destroy()
    expect(frames.isOpenedIn(asContents(winB), urlB1)).toBe(false)
    expect(respondGenUi(new Request(urlB1), frames).status).toBe(404)
    expect(frames.size).toBe(0)
  })

  it('validates HTML inputs and evicts the oldest frame past the per-window cap', () => {
    const frames = new GenUiFrames(2)
    const win = new FakeContents(1)

    expect(() => frames.open(asContents(win), '')).toThrow()
    expect(() => frames.open(asContents(win), 123)).toThrow()
    expect(() => frames.open(asContents(win), 'x'.repeat(GENUI_FRAME_MAX_HTML_BYTES + 1))).toThrow()

    const first = frames.open(asContents(win), '<p>1</p>')
    const second = frames.open(asContents(win), '<p>2</p>')
    const third = frames.open(asContents(win), '<p>3</p>')
    expect(frames.size).toBe(2)
    expect(frames.isOpenedIn(asContents(win), first)).toBe(false)
    expect(frames.isOpenedIn(asContents(win), second)).toBe(true)
    expect(frames.isOpenedIn(asContents(win), third)).toBe(true)

    win.destroy()
    expect(() => frames.open(asContents(win), '<p>dead</p>')).toThrow()
  })
})

describe('watchSubframes with isolated GenUI frames', () => {
  function attachGuard(win: FakeContents, frames: GenUiFrames) {
    const revoked = vi.fn()
    watchSubframes(asContents(win), {
      isOpenedArtifact: () => false,
      isOpenedIsolatedFrame: (url) => frames.isOpenedIn(asContents(win), url),
      onRevoked: revoked,
    })
    return revoked
  }

  it('keeps revoking unauthorized about:srcdoc and about:blank frames', () => {
    const frames = new GenUiFrames()
    const win = new FakeContents(1)
    const revoked = attachGuard(win, frames)

    const frame = win.addChildFrame()
    win.commitFrame(frame, 'about:srcdoc', 'null')
    expect(isRevoked(asContents(win))).toBe(true)
    expect(revoked).toHaveBeenCalledTimes(1)
  })

  it('allows a main-issued opaque-origin GenUI frame only in its owning window', () => {
    const frames = new GenUiFrames()
    const winA = new FakeContents(1)
    const winB = new FakeContents(2)
    const revokedA = attachGuard(winA, frames)
    const revokedB = attachGuard(winB, frames)

    const url = frames.open(asContents(winA), '<div>card</div>')

    const frameA = winA.addChildFrame()
    winA.commitFrame(frameA, url, 'null')
    expect(isRevoked(asContents(winA))).toBe(false)
    expect(revokedA).not.toHaveBeenCalled()

    // Cross-window load of winA's GenUI URL must revoke winB.
    const frameB = winB.addChildFrame()
    winB.commitFrame(frameB, url, 'null')
    expect(isRevoked(asContents(winB))).toBe(true)
    expect(revokedB).toHaveBeenCalledTimes(1)
  })

  it('revokes if a GenUI frame does not commit with an opaque origin, but not for a frame inside one', () => {
    const frames = new GenUiFrames()
    const winNonOpaque = new FakeContents(1)
    attachGuard(winNonOpaque, frames)
    const url1 = frames.open(asContents(winNonOpaque), '<div>1</div>')
    winNonOpaque.commitFrame(winNonOpaque.addChildFrame(), url1, url1.slice(0, -1))
    expect(isRevoked(asContents(winNonOpaque))).toBe(true)

    const winNested = new FakeContents(2)
    attachGuard(winNested, frames)
    const url2 = frames.open(asContents(winNested), '<div>2</div>')
    const genuiFrame = winNested.addChildFrame()
    winNested.commitFrame(genuiFrame, url2, 'null')
    expect(isRevoked(asContents(winNested))).toBe(false)

    winNested.commitFrame(winNested.addChildFrame(genuiFrame), 'about:srcdoc', 'null')
    expect(isRevoked(asContents(winNested))).toBe(false)
  })

  it('revokes if a previously closed or post-reload GenUI URL is framed again', () => {
    const frames = new GenUiFrames()
    const win = new FakeContents(1)
    attachGuard(win, frames)
    const url = frames.open(asContents(win), '<div>card</div>')
    win.navigateMain()

    win.commitFrame(win.addChildFrame(), url, 'null')
    expect(isRevoked(asContents(win))).toBe(true)
  })

  it('keeps trusting a window if an opened opaque GenUI frame empties to about:blank, but revokes fresh or non-opaque about:blank frames', () => {
    const frames = new GenUiFrames()
    const win = new FakeContents(1)
    attachGuard(win, frames)
    const url = frames.open(asContents(win), '<div>card</div>')

    const genuiFrame = win.addChildFrame()
    win.commitFrame(genuiFrame, url, 'null')
    expect(isRevoked(asContents(win))).toBe(false)

    // Same frame clearing itself to about:blank while keeping opaque origin stays safe.
    win.commitFrame(genuiFrame, 'about:blank', 'null')
    expect(isRevoked(asContents(win))).toBe(false)

    // Navigating the same frame to about:srcdoc or non-opaque about:blank revokes immediately.
    const winNonOpaque = new FakeContents(2)
    attachGuard(winNonOpaque, frames)
    const url2 = frames.open(asContents(winNonOpaque), '<div>card2</div>')
    const genuiFrame2 = winNonOpaque.addChildFrame()
    winNonOpaque.commitFrame(genuiFrame2, url2, 'null')
    winNonOpaque.commitFrame(genuiFrame2, 'about:blank', 'http://localhost:5173')
    expect(isRevoked(asContents(winNonOpaque))).toBe(true)

    // A freshly created about:blank frame (even opaque) still revokes immediately.
    const winFreshBlank = new FakeContents(3)
    attachGuard(winFreshBlank, frames)
    winFreshBlank.commitFrame(winFreshBlank.addChildFrame(), 'about:blank', 'null')
    expect(isRevoked(asContents(winFreshBlank))).toBe(true)
  })
})

describe('GenUI navigation, network, window-open, and permission guards', () => {
  it('blocks secondary navigation out of a committed GenUI frame while allowing initial load', () => {
    const frames = new GenUiFrames()
    const win = new FakeContents(1)
    guardGenUiFrames(asContents(win))
    const url = frames.open(asContents(win), '<div>card</div>')
    const otherUrl = frames.open(asContents(win), '<div>other</div>')

    const child = win.addChildFrame()
    const initialPrevent = vi.fn()
    win.emit('will-frame-navigate', {
      url,
      isMainFrame: false,
      isSameDocument: false,
      frame: asFrame(child),
      preventDefault: initialPrevent,
    })
    expect(initialPrevent).not.toHaveBeenCalled()

    // Once committed, any further document navigation is blocked.
    child.url = url
    child.origin = 'null'
    for (const target of [
      'https://example.com/',
      'about:blank',
      'about:srcdoc',
      otherUrl,
      'kettu-artifact://0123456789abcdef0123456789/',
    ]) {
      const preventDefault = vi.fn()
      win.emit('will-frame-navigate', {
        url: target,
        isMainFrame: false,
        isSameDocument: false,
        frame: asFrame(child),
        preventDefault,
      })
      expect(preventDefault).toHaveBeenCalledTimes(1)
    }

    // Same-document hash jumps stay allowed.
    const hashPrevent = vi.fn()
    win.emit('will-frame-navigate', {
      url: `${url}#section`,
      isMainFrame: false,
      isSameDocument: true,
      frame: asFrame(child),
      preventDefault: hashPrevent,
    })
    expect(hashPrevent).not.toHaveBeenCalled()
  })

  it('cancels all outbound network requests from GenUI frames and unauthorized kettu-genui loads', () => {
    const frames = new GenUiFrames()
    const winA = new FakeContents(1)
    const winB = new FakeContents(2)
    const urlA = frames.open(asContents(winA), '<div>card</div>')

    let listener:
      | ((details: OnBeforeRequestListenerDetails, cb: (r: { cancel: boolean }) => void) => void)
      | null = null
    const fakeSession = {
      webRequest: {
        onBeforeRequest: (fn: typeof listener) => {
          listener = fn
        },
      },
    } as unknown as Session

    filterGenUiRequests(fakeSession, frames)
    expect(listener).not.toBeNull()

    const check = (details: Partial<OnBeforeRequestListenerDetails>): boolean => {
      let cancelled = false
      listener!(
        {
          id: 1,
          url: '',
          method: 'GET',
          resourceType: 'other',
          referrer: '',
          timestamp: 0,
          uploadData: [],
          ...details,
        } as OnBeforeRequestListenerDetails,
        (res) => {
          cancelled = res.cancel
        },
      )
      return cancelled
    }

    // Initial direct subframe load in owning window is allowed.
    const freshChild = winA.addChildFrame()
    expect(
      check({
        url: urlA,
        method: 'GET',
        resourceType: 'subFrame',
        webContents: asContents(winA),
        frame: asFrame(freshChild),
      }),
    ).toBe(false)

    // Cross-window, non-subframe, non-GET, and nested subframe loads of kettu-genui:// are blocked.
    const freshChildB = winB.addChildFrame()
    expect(
      check({
        url: urlA,
        method: 'GET',
        resourceType: 'subFrame',
        webContents: asContents(winB),
        frame: asFrame(freshChildB),
      }),
    ).toBe(true)
    expect(
      check({
        url: urlA,
        method: 'GET',
        resourceType: 'xhr',
        webContents: asContents(winA),
        frame: asFrame(winA.mainFrame),
      }),
    ).toBe(true)
    expect(
      check({
        url: urlA,
        method: 'POST',
        resourceType: 'subFrame',
        webContents: asContents(winA),
        frame: asFrame(freshChild),
      }),
    ).toBe(true)

    // Committed GenUI frame can only use data: and blob:; all network and internal schemes are blocked.
    freshChild.url = urlA
    freshChild.origin = 'null'
    expect(frameGenUi(asFrame(freshChild))).toBe(genUiHost(urlA))
    expect(requestingGenUi({ frame: asFrame(freshChild) })).toBe(genUiHost(urlA))
    expect(mayGenUiRequest('data:image/png;base64,AAAA')).toBe(true)
    expect(mayGenUiRequest('blob:null/1234')).toBe(true)
    expect(check({ url: 'data:text/plain,ok', frame: asFrame(freshChild) })).toBe(false)
    expect(check({ url: 'blob:null/1234', frame: asFrame(freshChild) })).toBe(false)

    // A frame the card makes is held to the same.
    const inner = winA.addChildFrame(freshChild)
    inner.url = 'about:srcdoc'

    for (const blocked of [
      'https://example.com/leak',
      'https://cdn.jsdelivr.net/npm/chart.js',
      'http://127.0.0.1:5173/',
      'wss://example.com/ws',
      'file:///etc/passwd',
      'kettu-media://0123456789abcdef0123456789abcdef',
      'kettu-artifact://0123456789abcdef0123456789/',
      urlA,
    ]) {
      expect(check({ url: blocked, frame: asFrame(freshChild) })).toBe(true)
      expect(check({ url: blocked, frame: asFrame(inner) })).toBe(true)
    }

    // Already-committed GenUI frame cannot load another GenUI URL either.
    const urlA2 = frames.open(asContents(winA), '<div>card2</div>')
    expect(
      mayLoadGenUiUrl(
        {
          url: urlA2,
          method: 'GET',
          resourceType: 'subFrame',
          webContents: asContents(winA),
          frame: asFrame(freshChild),
        },
        frames,
      ),
    ).toBe(false)
  })

  it('denies window opening and web permissions for GenUI frames', () => {
    const frames = new GenUiFrames()
    const win = new FakeContents(1)
    const url = frames.open(asContents(win), '<div>card</div>')

    expect(mayOpenWindow(asContents(win), 'https://example.com/')).toBe(true)
    expect(mayOpenWindow(asContents(win), url)).toBe(false)

    const child = win.addChildFrame()
    child.url = url
    child.origin = 'null'
    win.focusedFrame = child
    expect(mayOpenWindow(asContents(win), 'https://example.com/')).toBe(false)

    const isOwnUrl = (u: string | undefined) => !!u?.startsWith('http://localhost:5173')
    for (const permission of [
      'clipboard-read',
      'clipboard-sanitized-write',
      'local-fonts',
      'media',
    ]) {
      expect(isPermissionAllowed(permission, { url, isMainFrame: false }, isOwnUrl, true)).toBe(
        false,
      )
      expect(isPermissionAllowed(permission, { url, isMainFrame: true }, isOwnUrl, true)).toBe(
        false,
      )
    }
  })
})
