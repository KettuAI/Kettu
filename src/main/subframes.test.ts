import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  framesSettled,
  hasPendingFrame,
  isRevoked,
  isSubframeIsolated,
  watchSubframes,
  type SubframeIsolatedEvent,
} from './subframes'

const ARTIFACT_ORIGIN = 'kettu-artifact://0123456789abcdef0123456789'
const ARTIFACT_URL = `${ARTIFACT_ORIGIN}/_kettu/v/1/index.html`
const OTHER_ARTIFACT_URL = 'kettu-artifact://ffffffffffffffffffffffffff/_kettu/v/1/index.html'
const GENUI_URL = 'kettu-genui://0123456789abcdef0123456789abcdef/'
const OTHER_GENUI_URL = 'kettu-genui://ffffffffffffffffffffffffffffffff/'

interface FakeFrame {
  parent: FakeFrame | null
  url: string
  origin: string
  frames: FakeFrame[]
  framesInSubtree: FakeFrame[]
  frameTreeNodeId: number
  processId: number
  routingId: number
  detached: boolean
  destroyed: boolean
  isDestroyed(): boolean
}

class FakeContents extends EventEmitter {
  destroyed = false
  mainFrame: FakeFrame
  private nextId = 2

  constructor(public readonly id = 1) {
    super()
    this.mainFrame = this.makeFrame(null, 1, 'http://localhost:5173/', 'http://localhost:5173')
    this.rebuildSubtree()
  }

  private makeFrame(parent: FakeFrame | null, id: number, url = '', origin = 'null'): FakeFrame {
    const frame: FakeFrame = {
      parent,
      url,
      origin,
      frames: [],
      framesInSubtree: [],
      frameTreeNodeId: id,
      processId: 1,
      routingId: id,
      detached: false,
      destroyed: false,
      isDestroyed() {
        return frame.destroyed
      },
    }
    return frame
  }

  private rebuildSubtree(): void {
    const all: FakeFrame[] = []
    const walk = (node: FakeFrame): void => {
      all.push(node)
      for (const child of node.frames) walk(child)
    }
    walk(this.mainFrame)
    this.mainFrame.framesInSubtree = all
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  addChildFrame(parent: FakeFrame = this.mainFrame, url = ''): FakeFrame {
    const child = this.makeFrame(parent, this.nextId++, url, 'null')
    parent.frames.push(child)
    this.rebuildSubtree()
    this.emit('frame-created', {}, { frame: child })
    return child
  }

  removeFrame(frame: FakeFrame): void {
    const parent = frame.parent
    if (parent) {
      parent.frames = parent.frames.filter((item) => item !== frame)
    }
    frame.detached = true
    frame.destroyed = true
    this.rebuildSubtree()
  }

  willNavigate(frame: FakeFrame, url: string, isSameDocument = false): ReturnType<typeof vi.fn> {
    const preventDefault = vi.fn()
    this.emit('will-frame-navigate', {
      url,
      isMainFrame: frame.parent === null,
      isSameDocument,
      frame,
      preventDefault,
    })
    return preventDefault
  }

  startNavigation(frame: FakeFrame, url: string, isSameDocument = false): void {
    this.emit('did-start-navigation', {
      url,
      isMainFrame: frame.parent === null,
      isSameDocument,
      frame,
    })
  }

  failLoad(
    frame: FakeFrame,
    url: string,
    errorCode = -2,
    errorDescription = 'ERR_FAILED',
    provisional = false,
  ): void {
    this.emit(
      provisional ? 'did-fail-provisional-load' : 'did-fail-load',
      {},
      errorCode,
      errorDescription,
      url,
      false,
      frame.processId,
      frame.routingId,
    )
  }

  commitFrame(frame: FakeFrame, url: string, origin: string): void {
    frame.url = url
    frame.origin = origin
    this.emit('did-frame-navigate', {}, url, 200, 'OK', false, frame.processId, frame.routingId)
  }

  commitMissingFrame(url: string, processId = 99, routingId = 99): void {
    this.emit('did-frame-navigate', {}, url, 200, 'OK', false, processId, routingId)
  }

  navigateMain(): void {
    this.mainFrame.frames = []
    this.rebuildSubtree()
    this.emit('did-navigate', {}, this.mainFrame.url, 200, 'OK')
  }
}

const asContents = (contents: FakeContents) => contents as unknown as WebContents

function setup(opts?: {
  openedArtifacts?: Set<string>
  openedGenUi?: Set<string>
  commitTimeoutMs?: number
}) {
  const contents = new FakeContents()
  const openedArtifacts = opts?.openedArtifacts ?? new Set([ARTIFACT_ORIGIN])
  const openedGenUi = opts?.openedGenUi ?? new Set([GENUI_URL])
  const onRevoked = vi.fn()
  const onRestored = vi.fn()
  const isolated: SubframeIsolatedEvent[] = []
  watchSubframes(asContents(contents), {
    isOpenedArtifact: (origin) => openedArtifacts.has(origin),
    isOpenedIsolatedFrame: (url) => openedGenUi.has(url),
    onRevoked,
    onRestored,
    onSubframeIsolated: (event) => isolated.push(event),
    commitTimeoutMs: opts?.commitTimeoutMs ?? 5_000,
  })
  return { contents, openedArtifacts, openedGenUi, onRevoked, onRestored, isolated }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('watchSubframes slow trusted subframes and early teardown (#5629)', () => {
  it('isolates a slow-committing trusted artifact subframe on timeout without revoking window IPC and recovers on late commit', async () => {
    vi.useFakeTimers()
    const { contents, onRevoked, isolated } = setup()

    const frame = contents.addChildFrame()
    contents.startNavigation(frame, ARTIFACT_URL)
    expect(hasPendingFrame(asContents(contents))).toBe(true)

    let settled = false
    const wait = framesSettled(asContents(contents))!.then(() => {
      settled = true
    })

    // Slow artifact exceeds commit timeout: isolate only this subframe and unblock window IPC.
    await vi.advanceTimersByTimeAsync(5_000)
    await wait

    expect(settled).toBe(true)
    expect(hasPendingFrame(asContents(contents))).toBe(false)
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()
    expect(isSubframeIsolated(asContents(contents), frame.frameTreeNodeId)).toBe(true)
    expect(isolated).toEqual([
      {
        frameTreeNodeId: frame.frameTreeNodeId,
        kind: 'artifact',
        url: ARTIFACT_URL,
        reason: 'did not commit within 5000 ms',
      },
    ])

    // While isolated, untrusted navigation is blocked in will-frame-navigate.
    const blocked = contents.willNavigate(frame, 'https://evil.example/')
    expect(blocked).toHaveBeenCalledTimes(1)
    expect(isRevoked(asContents(contents))).toBe(false)

    // When the slow trusted artifact finally commits, the subframe leaves isolated state cleanly.
    contents.commitFrame(frame, ARTIFACT_URL, ARTIFACT_ORIGIN)
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(isSubframeIsolated(asContents(contents), frame.frameTreeNodeId)).toBe(false)

    // After valid artifact commit, nested iframes inside the artifact are allowed.
    contents.addChildFrame(frame)
    expect(isRevoked(asContents(contents))).toBe(false)
  })

  it('isolates a slow-committing trusted GenUI subframe on timeout without revoking window IPC', async () => {
    vi.useFakeTimers()
    const { contents, onRevoked, isolated } = setup()

    const frame = contents.addChildFrame()
    contents.willNavigate(frame, GENUI_URL)
    contents.startNavigation(frame, GENUI_URL)
    expect(hasPendingFrame(asContents(contents))).toBe(true)

    await vi.advanceTimersByTimeAsync(5_000)

    expect(hasPendingFrame(asContents(contents))).toBe(false)
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()
    expect(isSubframeIsolated(asContents(contents), frame.frameTreeNodeId)).toBe(true)
    expect(isolated).toHaveLength(1)
    expect(isolated[0]?.kind).toBe('isolated')

    // Late valid opaque GenUI commit restores normal GenUI tracking.
    contents.commitFrame(frame, GENUI_URL, 'null')
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(isSubframeIsolated(asContents(contents), frame.frameTreeNodeId)).toBe(false)

    // From here on it may hold frames like any other.
    contents.addChildFrame(frame)
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()
  })

  it('isolates a trusted subframe that fails to load or commits an opaque Chromium error page without revoking the window', async () => {
    vi.useFakeTimers()
    const { contents, onRevoked, isolated } = setup()

    const frame = contents.addChildFrame()
    contents.startNavigation(frame, ARTIFACT_URL)
    const settled = framesSettled(asContents(contents))!

    contents.failLoad(frame, ARTIFACT_URL, -2, 'ERR_FAILED')
    await settled

    expect(hasPendingFrame(asContents(contents))).toBe(false)
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()
    expect(isSubframeIsolated(asContents(contents), frame.frameTreeNodeId)).toBe(true)
    expect(isolated).toHaveLength(1)

    // Chromium committing chrome-error://chromewebdata/ on the failed trusted frame stays isolated.
    contents.commitFrame(frame, 'chrome-error://chromewebdata/', 'null')
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(isSubframeIsolated(asContents(contents), frame.frameTreeNodeId)).toBe(true)
    // Duplicate isolation callback is not fired again for the same already-isolated frame.
    expect(isolated).toHaveLength(1)

    // An isolated error-page frame still forbids nested subframes.
    contents.addChildFrame(frame)
    expect(isRevoked(asContents(contents))).toBe(true)
    expect(onRevoked).toHaveBeenCalledTimes(1)
  })

  it('ignores already-destroyed or disposed frames during frame-created without revoking the window', () => {
    const { contents, onRevoked } = setup()

    // Null frame delivered after rapid unmount.
    contents.emit('frame-created', {}, { frame: null })
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()

    // Already-detached frame.
    const detached = {
      parent: contents.mainFrame,
      url: '',
      origin: 'null',
      frames: [],
      framesInSubtree: [],
      frameTreeNodeId: 77,
      processId: 1,
      routingId: 77,
      detached: true,
      isDestroyed: () => false,
    }
    contents.emit('frame-created', {}, { frame: detached })
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()

    // Disposed frame whose getters throw.
    const disposed = {
      get parent() {
        throw new Error('Render frame was disposed')
      },
      get detached() {
        throw new Error('Render frame was disposed')
      },
    }
    contents.emit('frame-created', {}, { frame: disposed })
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()
  })

  it('cleans up pending frames removed before commit and ignores late teardown commits for destroyed trusted frames', async () => {
    vi.useFakeTimers()
    const { contents, openedGenUi, onRevoked } = setup()

    // 1. Frame removed before commit releases IPC hold via removal poll.
    const removedEarly = contents.addChildFrame()
    contents.startNavigation(removedEarly, ARTIFACT_URL)
    const wait = framesSettled(asContents(contents))!
    contents.removeFrame(removedEarly)
    await vi.advanceTimersByTimeAsync(100)
    await wait
    expect(hasPendingFrame(asContents(contents))).toBe(false)
    expect(isRevoked(asContents(contents))).toBe(false)

    // 2. Late did-frame-navigate for an already-unmounted trusted GenUI frame even after closeFrame.
    const genui = contents.addChildFrame()
    contents.startNavigation(genui, GENUI_URL)
    contents.removeFrame(genui)
    openedGenUi.delete(GENUI_URL)
    contents.commitMissingFrame(GENUI_URL, genui.processId, genui.routingId)
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(hasPendingFrame(asContents(contents))).toBe(false)

    // 3. Late did-frame-navigate with about:blank for a destroyed tracked trusted frame
    //    (even after the removal poll already released the pending timer).
    const artifact = contents.addChildFrame()
    contents.startNavigation(artifact, ARTIFACT_URL)
    contents.removeFrame(artifact)
    await vi.advanceTimersByTimeAsync(100)
    contents.commitMissingFrame('about:blank', artifact.processId, artifact.routingId)
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()
  })
})

describe('watchSubframes strict security boundary enforcement', () => {
  it('still revokes the window when an untrusted or blank frame fails to commit before timeout', async () => {
    vi.useFakeTimers()
    const { contents, onRevoked } = setup()

    // Blank iframe that never navigates to any trusted target.
    contents.addChildFrame()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(isRevoked(asContents(contents))).toBe(true)
    expect(onRevoked).toHaveBeenCalledTimes(1)

    // Cross-origin slow iframe that hangs past timeout.
    const second = setup()
    const evil = second.contents.addChildFrame()
    second.contents.startNavigation(evil, 'https://evil.example/hang')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(isRevoked(asContents(second.contents))).toBe(true)
    expect(second.onRevoked).toHaveBeenCalledTimes(1)
  })

  it('drops trusted pending status if a pending frame redirects to an untrusted URL before commit', async () => {
    vi.useFakeTimers()
    const { contents, onRevoked } = setup()

    const frame = contents.addChildFrame()
    contents.startNavigation(frame, ARTIFACT_URL)
    contents.startNavigation(frame, 'https://evil.example/redirected')

    await vi.advanceTimersByTimeAsync(5_000)
    expect(isRevoked(asContents(contents))).toBe(true)
    expect(onRevoked).toHaveBeenCalledTimes(1)
  })

  it('still strictly revokes live cross-origin, same-origin, srcdoc, blank, unopened, and untrusted error-page commits', () => {
    const cases: Array<[string, string]> = [
      ['https://evil.example/', 'https://evil.example'],
      ['http://localhost:5173/', 'http://localhost:5173'],
      ['about:srcdoc', 'null'],
      ['about:blank', 'null'],
      ['data:text/html,<script>alert(1)</script>', 'null'],
      [OTHER_ARTIFACT_URL, 'kettu-artifact://ffffffffffffffffffffffffff'],
      [OTHER_GENUI_URL, 'null'],
      [GENUI_URL, 'kettu-genui://0123456789abcdef0123456789abcdef'],
      ['chrome-error://chromewebdata/', 'null'],
    ]

    for (const [url, origin] of cases) {
      const { contents, onRevoked } = setup()
      const frame = contents.addChildFrame()
      contents.commitFrame(frame, url, origin)
      expect(isRevoked(asContents(contents)), `expected revoke for ${url} (${origin})`).toBe(true)
      expect(onRevoked).toHaveBeenCalledTimes(1)
    }
  })

  it('still strictly revokes when an untrusted subframe commits and destroys itself immediately', () => {
    for (const url of [
      'https://evil.example/',
      'about:srcdoc',
      'about:blank',
      OTHER_ARTIFACT_URL,
      OTHER_GENUI_URL,
    ]) {
      const { contents, onRevoked } = setup()
      contents.commitMissingFrame(url)
      expect(isRevoked(asContents(contents)), `expected revoke for missing frame ${url}`).toBe(true)
      expect(onRevoked).toHaveBeenCalledTimes(1)
    }
  })

  it('revokes if an isolated subframe later commits an untrusted URL or creates a nested frame', async () => {
    vi.useFakeTimers()

    // Untrusted commit on an already-isolated frame.
    const a = setup()
    const frameA = a.contents.addChildFrame()
    a.contents.startNavigation(frameA, ARTIFACT_URL)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(isRevoked(asContents(a.contents))).toBe(false)
    expect(isSubframeIsolated(asContents(a.contents), frameA.frameTreeNodeId)).toBe(true)
    a.contents.commitFrame(frameA, 'https://evil.example/', 'https://evil.example')
    expect(isRevoked(asContents(a.contents))).toBe(true)
    expect(a.onRevoked).toHaveBeenCalledTimes(1)

    // Nested frame creation inside an isolated frame.
    const b = setup()
    const frameB = b.contents.addChildFrame()
    b.contents.startNavigation(frameB, ARTIFACT_URL)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(isRevoked(asContents(b.contents))).toBe(false)
    b.contents.addChildFrame(frameB)
    expect(isRevoked(asContents(b.contents))).toBe(true)
    expect(b.onRevoked).toHaveBeenCalledTimes(1)
  })

  it('lets an opened isolated frame hold frames without costing the window its access', () => {
    const { contents, onRevoked } = setup()
    const card = contents.addChildFrame()
    contents.startNavigation(card, GENUI_URL)
    contents.commitFrame(card, GENUI_URL, 'null')
    contents.commitFrame(contents.addChildFrame(card), 'about:blank', 'null')
    contents.commitFrame(contents.addChildFrame(card), 'about:srcdoc', 'null')
    // What an address its policy refuses leaves behind.
    contents.commitFrame(contents.addChildFrame(card), 'chrome-error://chromewebdata/', 'null')
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRevoked).not.toHaveBeenCalled()

    // The page's own frames are held to the same rules as before.
    contents.commitFrame(contents.addChildFrame(), 'about:blank', 'null')
    expect(onRevoked).toHaveBeenCalledTimes(1)
  })

  it('clears teardown URL memory on main-frame reload so post-reload revoked frames cannot bypass checks', () => {
    const { contents, openedGenUi, onRevoked, onRestored } = setup()
    const frame = contents.addChildFrame()
    contents.startNavigation(frame, GENUI_URL)
    contents.commitFrame(frame, GENUI_URL, 'null')
    expect(isRevoked(asContents(contents))).toBe(false)

    // Main-frame reload clears all per-document state.
    openedGenUi.delete(GENUI_URL)
    contents.navigateMain()
    expect(onRestored).not.toHaveBeenCalled()

    // After reload, even a destroyed-frame commit for the old closed URL must revoke.
    contents.commitMissingFrame(GENUI_URL)
    expect(isRevoked(asContents(contents))).toBe(true)
    expect(onRevoked).toHaveBeenCalledTimes(1)

    // Reloading cleanly restores trust and fires onRestored once.
    contents.navigateMain()
    expect(isRevoked(asContents(contents))).toBe(false)
    expect(onRestored).toHaveBeenCalledTimes(1)
  })
})
