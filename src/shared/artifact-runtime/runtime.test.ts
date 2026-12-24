import { afterEach, describe, expect, it, vi } from 'vitest'
import { RUNTIME_VERSION, type DriveMessage, type Pin } from './page-messages'
import { openPinForSource, start } from './runtime'

describe('openPinForSource', () => {
  it('matches an open pin anchored to the clicked source element', () => {
    const pins: Pin[] = [
      { n: 1, src: 10, answered: false },
      { n: 2, src: 24, answered: false },
    ]
    expect(openPinForSource(pins, 10)).toBe(1)
    expect(openPinForSource(pins, 24)).toBe(2)
    expect(openPinForSource(pins, 99)).toBeNull()
    expect(openPinForSource(pins, null)).toBeNull()
  })

  it('prefers the active open pin when an element has multiple open threads, else the latest', () => {
    const stacked: Pin[] = [
      { n: 1, src: 10, answered: false },
      { n: 2, src: 10, answered: false },
    ]
    expect(openPinForSource(stacked, 10)).toBe(2)

    const withActive: Pin[] = [
      { n: 1, src: 10, answered: false, active: true },
      { n: 2, src: 10, answered: false },
    ]
    expect(openPinForSource(withActive, 10)).toBe(1)
  })

  it('ignores resolved and lost pins so clicking the element still creates a new draft', () => {
    const pins: Pin[] = [
      { n: 1, src: 10, answered: false, kind: 'done' },
      { n: 2, src: 10, answered: false, kind: 'lost' },
    ]
    expect(openPinForSource(pins, 10)).toBeNull()
  })
})

describe('artifact runtime select-pick behavior', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function mountRuntime(elements: {
    parent: FakeElement
    child: FakeElement
    hitAt: (x: number, y: number) => FakeElement | null
    readyState?: 'loading' | 'complete'
    version?: number
    pathname?: string
    withMutationObserver?: boolean
  }) {
    const sent: Record<string, unknown>[] = []
    const listeners = new Map<string, Set<(event: unknown) => void>>()
    const docListeners = new Map<string, Set<(event: unknown) => void>>()
    const rafQueue: (() => void)[] = []
    let observerCallback: ((records: MutationRecord[]) => void) | null = null
    const pendingMutations: MutationRecord[] = []

    const fakeDocument = {
      readyState: elements.readyState ?? 'complete',
      documentElement: { append: () => {} },
      body: {},
      createElement: () => makeOverlayNode(),
      createRange: () => ({
        selectNodeContents: () => {},
        collapse: () => {},
      }),
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        let set = docListeners.get(type)
        if (!set) {
          set = new Set()
          docListeners.set(type, set)
        }
        set.add(fn)
      },
      querySelector: (selector: string) => {
        if (selector.includes('"m:10"')) return elements.parent
        if (selector.includes('"m:25"')) return elements.child
        return null
      },
      elementFromPoint: (x: number, y: number) => elements.hitAt(x, y),
    }

    const fakeWindow = {
      innerWidth: 800,
      innerHeight: 600,
      scrollX: 0,
      scrollY: 0,
      fetch: vi.fn(),
      parent: { postMessage: () => {} },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn)
      },
      scrollBy: () => {},
      scrollTo: () => {},
      getSelection: () => null,
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    }

    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', fakeDocument)
    vi.stubGlobal('location', {
      href: `http://127.0.0.1${elements.pathname ?? '/index.html'}`,
      origin: 'http://127.0.0.1',
      pathname: elements.pathname ?? '/index.html',
    })
    vi.stubGlobal('CSS', { supports: () => true })
    vi.stubGlobal('getComputedStyle', () => ({
      color: 'rgb(0, 0, 0)',
      backgroundColor: 'rgb(255, 255, 255)',
      fontSize: '14px',
      fontWeight: '400',
      textAlign: 'left',
      paddingTop: '0px',
      paddingRight: '0px',
      paddingBottom: '0px',
      paddingLeft: '0px',
      borderTopLeftRadius: '0px',
    }))
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    })
    vi.stubGlobal('ErrorEvent', class {})
    if (elements.withMutationObserver) {
      vi.stubGlobal(
        'MutationObserver',
        class {
          constructor(cb: (records: MutationRecord[]) => void) {
            observerCallback = cb
          }
          observe(): void {}
          disconnect(): void {}
          takeRecords(): MutationRecord[] {
            return pendingMutations.splice(0)
          }
        },
      )
    }

    start({
      v: RUNTIME_VERSION,
      transport: 'port',
      path: 'index.html',
      mark: 'm',
      ...(elements.version !== undefined ? { version: elements.version } : {}),
    })

    const port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (message: Record<string, unknown>) => sent.push(message),
      close: () => {},
    }

    const postDrive = (data: DriveMessage, ports: unknown[] = []) => {
      for (const fn of listeners.get('message') ?? []) {
        fn({ source: fakeWindow.parent, data, ports })
      }
    }

    postDrive({ v: RUNTIME_VERSION, kind: 'transport' }, [port])

    return {
      sent,
      postDrive,
      listeners,
      fakeWindow,
      dispatchWindow: (type: string) => {
        for (const fn of listeners.get(type) ?? []) fn({})
      },
      dispatchDocument: (type: string) => {
        for (const fn of docListeners.get(type) ?? []) fn({})
      },
      queueMutation: (record: Partial<MutationRecord>) => {
        pendingMutations.push(record as MutationRecord)
      },
      deliverMutations: (records: Partial<MutationRecord>[]) => {
        observerCallback?.(records as MutationRecord[])
      },
      flushRaf: () => {
        const batch = rafQueue.splice(0)
        for (const cb of batch) cb()
      },
    }
  }

  it('opens an existing open thread when clicking the element body in comment mode, while keeping child elements and edit mode distinct', () => {
    const parent = makeFakeElement('div', 'm:10', 'Card container', {
      left: 100,
      top: 100,
      right: 300,
      bottom: 220,
      width: 200,
      height: 120,
    })
    const child = makeFakeElement(
      'p',
      'm:25',
      'Inner paragraph',
      { left: 120, top: 140, right: 260, bottom: 180, width: 140, height: 40 },
      parent,
    )
    parent.childElementCount = 1

    const { sent, postDrive, flushRaf } = mountRuntime({
      parent,
      child,
      hitAt: (x, y) => {
        if (x >= 120 && x <= 260 && y >= 140 && y <= 180) return child
        if (x >= 100 && x <= 300 && y >= 100 && y <= 220) return parent
        return null
      },
    })

    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'comment',
      channel: 'channel-0001',
      accent: '#0060e2',
    })
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-pins',
      pins: [
        { n: 1, src: 10, answered: false },
        { n: 2, src: 10, answered: false },
      ],
    })
    flushRaf()

    // Clicking the parent element's body (away from the 20x20 pins at top-right) opens its latest open thread.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 110, y: 200 })
    expect(sent.at(-1)).toMatchObject({ kind: 'select', selection: null, pin: 2 })

    // Clicking pin #1's exact corner box (stacked at right-10 = 290, top-10 = 90) still opens pin #1 specifically.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 295, y: 95 })
    expect(sent.at(-1)).toMatchObject({ kind: 'select', selection: null, pin: 1 })

    // Clicking a distinct child element reports a selection so the user can create a new thread on that child.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 150, y: 160 })
    expect(sent.at(-1)).toMatchObject({
      kind: 'select',
      selection: { path: 'index.html', src: 25, tag: 'p', text: 'Inner paragraph' },
    })
    expect(sent.at(-1)).not.toHaveProperty('pin')

    // In Edit (select) mode, clicking the parent element body selects it for editing instead of opening the pin.
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'select',
      channel: 'channel-0001',
      accent: '#0060e2',
    })
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 110, y: 200 })
    expect(sent.at(-1)).toMatchObject({
      kind: 'select',
      selection: { path: 'index.html', src: 10, tag: 'div' },
    })
    expect(sent.at(-1)).not.toHaveProperty('pin')
  })

  it('creates a new selection when the element only has resolved pins', () => {
    const parent = makeFakeElement('div', 'm:10', 'Card container', {
      left: 100,
      top: 100,
      right: 300,
      bottom: 220,
      width: 200,
      height: 120,
    })
    const child = makeFakeElement('p', 'm:25', 'Unused', {
      left: 0,
      top: 0,
      right: 10,
      bottom: 10,
      width: 10,
      height: 10,
    })
    const { sent, postDrive, flushRaf } = mountRuntime({
      parent,
      child,
      hitAt: () => parent,
    })

    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'comment',
      channel: 'channel-0001',
      accent: '#0060e2',
    })
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-pins',
      pins: [{ n: 1, src: 10, answered: false, kind: 'done' }],
    })
    flushRaf()

    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 150, y: 150 })
    expect(sent.at(-1)).toMatchObject({
      kind: 'select',
      selection: {
        path: 'index.html',
        src: 10,
        tag: 'div',
        box: { x: 100, y: 100, width: 200, height: 120 },
      },
    })
    expect(sent.at(-1)).not.toHaveProperty('pin')
  })

  it('tracks live anchor bounds across rAF-throttled scroll and resize, scrolls back smoothly, and cleans up listeners', () => {
    let parentRect: FakeRect = {
      left: 100,
      top: 120,
      right: 420,
      bottom: 720,
      width: 320,
      height: 600,
    }
    const parent = makeFakeElement('div', 'm:10', 'Long container', parentRect)
    parent.getBoundingClientRect = () => parentRect
    const child = makeFakeElement('p', 'm:25', 'Inner paragraph', {
      left: 120,
      top: 160,
      right: 300,
      bottom: 200,
      width: 180,
      height: 40,
    })

    const { sent, postDrive, listeners, fakeWindow, dispatchWindow, flushRaf } = mountRuntime({
      parent,
      child,
      hitAt: () => parent,
    })

    // Reveal returns the full highlight box of the element, not a fixed 20x20 pin stub.
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-reveal',
      src: 10,
      channel: 'channel-0001',
    })
    expect(sent.at(-1)).toMatchObject({
      kind: 'select',
      selection: null,
      located: { src: 10, box: { x: 100, y: 120, width: 320, height: 600 } },
    })

    // No scroll/resize listeners before anchor tracking starts.
    expect(listeners.get('scroll')?.size ?? 0).toBe(0)
    expect(listeners.get('resize')?.size ?? 0).toBe(0)

    // Start tracking by source offset: emits immediate initial snapshot and installs listeners.
    sent.length = 0
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-anchor',
      channel: 'channel-0001',
      target: 10,
    })
    expect(listeners.get('scroll')?.size).toBe(1)
    expect(listeners.get('resize')?.size).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      kind: 'select',
      channel: 'channel-0001',
      selection: null,
      anchor: {
        box: { x: 100, y: 120, width: 320, height: 600 },
        viewport: { width: 800, height: 600 },
      },
    })

    // Multiple scroll events within a single frame coalesce into one rAF-throttled update.
    sent.length = 0
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    parentRect = { left: 100, top: -640, right: 420, bottom: -40, width: 320, height: 600 }
    dispatchWindow('scroll')
    dispatchWindow('scroll')
    dispatchWindow('scroll')
    expect(sent).toHaveLength(0)
    flushRaf()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      kind: 'select',
      anchor: {
        box: { x: 100, y: -640, width: 320, height: 600 },
        viewport: { width: 800, height: 600 },
      },
    })

    // Unchanged geometry does not emit duplicate reports.
    sent.length = 0
    nowSpy.mockReturnValue(Date.now() + 200)
    dispatchWindow('scroll')
    flushRaf()
    expect(sent).toHaveLength(0)

    // Viewport resize updates the anchor report.
    fakeWindow.innerWidth = 640
    fakeWindow.innerHeight = 480
    nowSpy.mockReturnValue(Date.now() + 300)
    dispatchWindow('resize')
    flushRaf()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      anchor: { viewport: { width: 640, height: 480 } },
    })

    // Back-to-anchor command smoothly scrolls the element back into the center of the viewport.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-scroll-anchor' })
    expect(parent.scrollIntoView).toHaveBeenCalledWith({
      block: 'center',
      inline: 'nearest',
      behavior: 'smooth',
    })

    // Stopping anchor tracking removes listeners so subsequent scrolls send nothing.
    sent.length = 0
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-anchor',
      channel: 'channel-0001',
      target: null,
    })
    expect(listeners.get('scroll')?.size ?? 0).toBe(0)
    expect(listeners.get('resize')?.size ?? 0).toBe(0)
    parentRect = { left: 100, top: 80, right: 420, bottom: 680, width: 320, height: 600 }
    dispatchWindow('scroll')
    flushRaf()
    expect(sent).toHaveLength(0)
    nowSpy.mockRestore()
  })

  it('tracks and scrolls back to a script-generated picked element with src = null', () => {
    let dynamicRect: FakeRect = {
      left: 50,
      top: 80,
      right: 250,
      bottom: 200,
      width: 200,
      height: 120,
    }
    const dynamicEl = makeFakeElement('section', '', 'Dynamic card', dynamicRect)
    dynamicEl.removeAttribute('data-kettu-src')
    dynamicEl.getBoundingClientRect = () => dynamicRect
    const unused = makeFakeElement('p', 'm:25', 'Unused', {
      left: 0,
      top: 0,
      right: 10,
      bottom: 10,
      width: 10,
      height: 10,
    })

    const { sent, postDrive, dispatchWindow, flushRaf } = mountRuntime({
      parent: dynamicEl,
      child: unused,
      hitAt: () => dynamicEl,
    })

    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'comment',
      channel: 'channel-0001',
      accent: '#0060e2',
    })
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 100, y: 120 })
    expect(sent.at(-1)).toMatchObject({
      selection: { src: null, tag: 'section', box: { x: 50, y: 80, width: 200, height: 120 } },
    })

    sent.length = 0
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-anchor',
      channel: 'channel-0001',
      target: 'picked',
    })
    expect(sent.at(-1)).toMatchObject({
      anchor: { box: { x: 50, y: 80, width: 200, height: 120 } },
    })

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    dynamicRect = { left: 50, top: 750, right: 250, bottom: 870, width: 200, height: 120 }
    dispatchWindow('scroll')
    flushRaf()
    expect(sent.at(-1)).toMatchObject({
      anchor: { box: { x: 50, y: 750, width: 200, height: 120 } },
    })

    postDrive({ v: RUNTIME_VERSION, kind: 'select-scroll-anchor', target: 'picked' })
    expect(dynamicEl.scrollIntoView).toHaveBeenCalledWith({
      block: 'center',
      inline: 'nearest',
      behavior: 'smooth',
    })
    nowSpy.mockRestore()
  })

  it('supports marquee preview, commit, union anchor tracking on scroll, item removal, and ignores marquee in comment mode', () => {
    let card1Rect: FakeRect = {
      left: 40,
      top: 60,
      right: 240,
      bottom: 180,
      width: 200,
      height: 120,
    }
    let card2Rect: FakeRect = {
      left: 260,
      top: 100,
      right: 460,
      bottom: 260,
      width: 200,
      height: 160,
    }
    const card3Rect: FakeRect = {
      left: 500,
      top: 100,
      right: 700,
      bottom: 260,
      width: 200,
      height: 160,
    }

    const section = makeFakeElement('section', 'm:5', '', {
      left: 20,
      top: 40,
      right: 720,
      bottom: 300,
      width: 700,
      height: 260,
    })
    const card1 = makeFakeElement('article', 'm:10', 'Card 1', card1Rect, section)
    const card2 = makeFakeElement('article', 'm:25', 'Card 2', card2Rect, section)
    const card3 = makeFakeElement('article', 'm:40', 'Card 3', card3Rect, section)
    card1.getBoundingClientRect = () => card1Rect
    card2.getBoundingClientRect = () => card2Rect
    section.children.push(card1, card2, card3)
    section.childElementCount = 3

    const { sent, postDrive, dispatchWindow, flushRaf } = mountRuntime({
      parent: card1,
      child: card2,
      hitAt: () => card1,
    })

    // Attach section to fake document.body so findMarqueeElements discovers it.
    ;(document.body as unknown as { children: FakeElement[] }).children = [section]
    vi.stubGlobal('getComputedStyle', (el?: unknown) => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
      color: 'rgb(0, 0, 0)',
      backgroundColor:
        el === card1 || el === card2 || el === card3 ? 'rgb(240, 240, 240)' : 'rgba(0, 0, 0, 0)',
      boxShadow: 'none',
      borderTopWidth: '0px',
      borderTopStyle: 'none',
      fontSize: '14px',
      fontWeight: '400',
      textAlign: 'left',
      paddingTop: '0px',
      paddingRight: '0px',
      paddingBottom: '0px',
      paddingLeft: '0px',
      borderTopLeftRadius: '0px',
    }))

    // In comment mode, marquee commands are ignored completely.
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'comment',
      channel: 'channel-0001',
      accent: '#0060e2',
    })
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-marquee',
      rect: { x: 30, y: 50, width: 450, height: 220 },
      commit: true,
    })
    expect(sent).toHaveLength(0)

    // Switch to select mode and preview a marquee sweep (no message sent during preview).
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'select',
      channel: 'channel-0001',
      accent: '#0060e2',
    })
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-marquee',
      rect: { x: 30, y: 50, width: 450, height: 220 },
      commit: false,
    })
    flushRaf()
    expect(sent).toHaveLength(0)

    // Commit marquee: reports card1 and card2 without the outer section container.
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-marquee',
      rect: { x: 30, y: 50, width: 450, height: 220 },
      commit: true,
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      kind: 'select',
      selection: null,
      selections: [
        { src: 10, tag: 'article', text: 'Card 1', box: { x: 40, y: 60, width: 200, height: 120 } },
        {
          src: 25,
          tag: 'article',
          text: 'Card 2',
          box: { x: 260, y: 100, width: 200, height: 160 },
        },
      ],
    })

    // Start anchor tracking with target: 'picked' -> reports the union box of card1 + card2.
    sent.length = 0
    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-anchor',
      channel: 'channel-0001',
      target: 'picked',
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      anchor: {
        box: { x: 40, y: 60, width: 420, height: 200 },
        viewport: { width: 800, height: 600 },
      },
    })

    // Scrolling updates the live union anchor bounds dynamically.
    sent.length = 0
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100)
    card1Rect = { left: 40, top: -240, right: 240, bottom: -120, width: 200, height: 120 }
    card2Rect = { left: 260, top: -200, right: 460, bottom: -40, width: 200, height: 160 }
    dispatchWindow('scroll')
    flushRaf()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      anchor: { box: { x: 40, y: -240, width: 420, height: 200 } },
    })

    // Removing index 0 shrinks the tracked union box to card2 alone immediately.
    sent.length = 0
    nowSpy.mockReturnValue(Date.now() + 200)
    postDrive({ v: RUNTIME_VERSION, kind: 'select-remove', index: 0 })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      anchor: { box: { x: 260, y: -200, width: 200, height: 160 } },
    })

    // Back-to-selection scrolls the remaining element into view smoothly.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-scroll-anchor', target: 'picked' })
    expect(card2.scrollIntoView).toHaveBeenCalledWith({
      block: 'center',
      inline: 'nearest',
      behavior: 'smooth',
    })

    nowSpy.mockRestore()
  })

  it('passes the mode keys on from an editable element only where the page takes no typing', () => {
    const at = { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }
    const child = makeFakeElement('p', 'm:25', '', at)
    const { sent, postDrive, listeners } = mountRuntime({
      parent: child,
      child,
      hitAt: () => null,
    })
    const channel = 'channel-0001'
    postDrive({ v: RUNTIME_VERSION, kind: 'select-keys', on: true, modes: true, channel })
    /** The keys passed on when `key` is pressed in an element inside ones that match `inside`. */
    const passed = (key: string, inside: string[]) => {
      const was = sent.length
      const target = {
        closest: (selector: string) =>
          selector.split(', ').some((part) => inside.some((each) => part.startsWith(each))) || null,
      }
      const code = key.length === 1 ? `Key${key.toUpperCase()}` : key
      const taken = { preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() }
      const event = { key, code, isTrusted: true, target, ...taken }
      for (const fn of listeners.get('keydown') ?? []) fn(event)
      const keys = sent.slice(was).map((message) => message.key)
      // What the element would type is not typed as well once the window has it.
      const typing = inside.length > 0 && keys.length > 0 ? 1 : 0
      expect(taken.preventDefault).toHaveBeenCalledTimes(typing)
      expect(taken.stopImmediatePropagation).toHaveBeenCalledTimes(typing)
      return keys
    }
    const marked = '[data-kettu-mode-keys]'
    expect(passed('v', [])).toEqual(['v'])
    expect(passed('v', ['[contenteditable]'])).toEqual([])
    expect(passed('v', ['[contenteditable]', marked])).toEqual(['v'])
    expect(passed('e', ['[contenteditable]', marked])).toEqual(['e'])
    expect(passed('ArrowLeft', ['[contenteditable]', marked])).toEqual([])
    expect(passed('e', ['input', marked])).toEqual([])
  })

  it('keeps in-place text edits across preview-reset cycles and ends typing on blur', () => {
    const span = makeFakeElement('span', 'm:10', 'Original text', {
      left: 10,
      top: 10,
      right: 110,
      bottom: 30,
      width: 100,
      height: 20,
    })
    const other = makeFakeElement('p', 'm:25', 'Other', {
      left: 10,
      top: 40,
      right: 110,
      bottom: 60,
      width: 100,
      height: 20,
    })

    const { sent, postDrive } = mountRuntime({
      parent: span,
      child: other,
      hitAt: () => span,
      version: 4,
    })

    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'select',
      channel: 'channel-0001',
      accent: '#0060e2',
    })
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 20, y: 20 })
    expect(sent.at(-1)).toMatchObject({
      selection: {
        src: 10,
        tag: 'span',
        version: 4,
        domText: { head: 'Original text', length: 13 },
      },
    })

    // Start in-place typing and delete all text to empty string.
    postDrive({ v: RUNTIME_VERSION, kind: 'text-edit', on: true })
    expect(span.getAttribute('contenteditable')).toBe('plaintext-only')
    span.textContent = ''
    span.dispatch('input')
    expect(sent.at(-1)).toMatchObject({ typed: { text: '', done: false } })

    // Simulate EditPanel syncing its preview (preview-reset + preview-style + preview-text).
    postDrive({ v: RUNTIME_VERSION, kind: 'preview-reset' })
    postDrive({ v: RUNTIME_VERSION, kind: 'preview-style', style: {} })
    postDrive({ v: RUNTIME_VERSION, kind: 'preview-text', text: '' })

    // The in-place deletion must NOT snap back to "Original text".
    expect(span.textContent).toBe('')

    // Blurring the element ends typing so EditPanel's preview-text works immediately afterward.
    span.dispatch('blur')
    expect(span.getAttribute('contenteditable')).toBeNull()
    expect(sent.at(-1)).toMatchObject({ typed: { text: '', done: true } })

    postDrive({ v: RUNTIME_VERSION, kind: 'preview-text', text: 'From panel' })
    expect(span.textContent).toBe('From panel')

    // Preview reset after typing ended still restores the original text cleanly.
    postDrive({ v: RUNTIME_VERSION, kind: 'preview-reset' })
    expect(span.textContent).toBe('Original text')
  })

  it('marks script-mutated static elements as scriptedText, blocks in-place typing, and ignores Kettu previews', () => {
    const staticSpan = makeFakeElement('span', 'm:10', 'Static copy', {
      left: 10,
      top: 10,
      right: 110,
      bottom: 30,
      width: 100,
      height: 20,
    })
    const dynamicSpan = makeFakeElement('span', 'm:25', 'Old copy', {
      left: 10,
      top: 50,
      right: 110,
      bottom: 70,
      width: 100,
      height: 20,
    })

    const { sent, postDrive, dispatchDocument, queueMutation, deliverMutations } = mountRuntime({
      parent: staticSpan,
      child: dynamicSpan,
      hitAt: (_x, y) => (y < 40 ? staticSpan : dynamicSpan),
      readyState: 'loading',
      pathname: '/_kettu/v/3/index.html',
      withMutationObserver: true,
    })

    // During HTML parsing: parser adding static text (no removedNodes) is NOT scripted,
    // while an inline script replacing an existing text node (removedNodes > 0) IS scripted.
    queueMutation({
      type: 'childList',
      target: staticSpan as unknown as Node,
      removedNodes: [] as unknown as NodeList,
    })
    queueMutation({
      type: 'childList',
      target: dynamicSpan as unknown as Node,
      removedNodes: [{ nodeType: 3 }] as unknown as NodeList,
    })
    dispatchDocument('DOMContentLoaded')

    postDrive({
      v: RUNTIME_VERSION,
      kind: 'select-mode',
      mode: 'select',
      channel: 'channel-0001',
      accent: '#0060e2',
    })

    // Dynamic span is reported as scriptedText and refuses text-edit.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 20, y: 60 })
    expect(sent.at(-1)).toMatchObject({
      selection: {
        src: 25,
        tag: 'span',
        scriptedText: true,
        version: 3,
        domText: { head: 'Old copy', length: 8 },
      },
    })
    postDrive({ v: RUNTIME_VERSION, kind: 'text-edit', on: true })
    expect(dynamicSpan.getAttribute('contenteditable')).toBeNull()

    // Static span is NOT scripted, and Kettu's own preview-text does not mark it scripted.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 20, y: 20 })
    expect((sent.at(-1)?.selection as Record<string, unknown>).scriptedText).toBeUndefined()

    postDrive({ v: RUNTIME_VERSION, kind: 'preview-text', text: '' })
    // Even while previewed to empty, re-describing reports the pre-preview domText and stays editable.
    postDrive({ v: RUNTIME_VERSION, kind: 'select-pick', x: 20, y: 20 })
    expect(sent.at(-1)).toMatchObject({
      selection: {
        src: 10,
        domText: { head: 'Static copy', length: 11 },
      },
    })
    expect((sent.at(-1)?.selection as Record<string, unknown>).scriptedText).toBeUndefined()

    // If a script later mutates the currently picked element after parse, runtime re-reports scriptedText once.
    sent.length = 0
    staticSpan.textContent = 'Updated by timer'
    deliverMutations([
      {
        type: 'childList',
        target: staticSpan as unknown as Node,
        removedNodes: [] as unknown as NodeList,
      },
    ])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      selection: {
        src: 10,
        scriptedText: true,
        domText: { head: 'Updated by timer', length: 16 },
      },
    })
  })
})

interface FakeRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

interface FakeElement {
  localName: string
  innerText: string
  textContent: string
  childElementCount: number
  children: FakeElement[]
  childNodes: Array<{ nodeType: number; nodeValue?: string }>
  parentElement: FakeElement | null
  isConnected: boolean
  style: { setProperty: (name: string, value: string) => void }
  getAttribute: (name: string) => string | null
  setAttribute: (name: string, value: string) => void
  removeAttribute: (name: string) => void
  addEventListener: (type: string, fn: (event: unknown) => void) => void
  removeEventListener: (type: string, fn: (event: unknown) => void) => void
  dispatch: (type: string, event?: unknown) => void
  focus: ReturnType<typeof vi.fn>
  getBoundingClientRect: () => FakeRect
  scrollIntoView: ReturnType<typeof vi.fn>
  contains: (node: unknown) => boolean
}

function makeFakeElement(
  tag: string,
  srcAttr: string,
  text: string,
  rect: FakeRect,
  parent: FakeElement | null = null,
): FakeElement {
  const attrs = new Map<string, string>([['data-kettu-src', srcAttr]])
  const elListeners = new Map<string, Set<(event: unknown) => void>>()
  const el: FakeElement = {
    localName: tag,
    innerText: text,
    textContent: text,
    childElementCount: 0,
    children: [],
    childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
    parentElement: parent,
    isConnected: true,
    style: { setProperty: () => {} },
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => {
      attrs.set(name, value)
    },
    removeAttribute: (name) => {
      attrs.delete(name)
    },
    addEventListener: (type, fn) => {
      let set = elListeners.get(type)
      if (!set) {
        set = new Set()
        elListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener: (type, fn) => {
      elListeners.get(type)?.delete(fn)
    },
    dispatch: (type, event = {}) => {
      for (const fn of elListeners.get(type) ?? []) fn(event)
    },
    focus: vi.fn(),
    getBoundingClientRect: () => rect,
    scrollIntoView: vi.fn(),
    contains: (node) => node === el,
  }
  return el
}

interface FakeOverlayNode {
  className: string
  textContent: string
  isConnected: boolean
  children: FakeOverlayNode[]
  style: {
    display: string
    left: string
    top: string
    width: string
    height: string
    setProperty: () => void
  }
  readonly lastChild: FakeOverlayNode | null
  append: (...items: FakeOverlayNode[]) => void
  remove: () => void
  attachShadow: () => { append: (...items: FakeOverlayNode[]) => void }
}

function makeOverlayNode(): FakeOverlayNode {
  const children: FakeOverlayNode[] = []
  const node: FakeOverlayNode = {
    className: '',
    textContent: '',
    isConnected: true,
    children,
    style: {
      display: '',
      left: '',
      top: '',
      width: '',
      height: '',
      setProperty: () => {},
    },
    get lastChild() {
      return children.at(-1) ?? null
    },
    append: (...items) => {
      children.push(...items)
    },
    remove: () => {},
    attachShadow: () => ({
      append: (...items) => {
        children.push(...items)
      },
    }),
  }
  return node
}

describe('artifact runtime direct web opaque-origin download interception', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function mountDirectFrame(options: {
    transport: 'port' | 'fetch'
    origin: string
    pathname: string
    fetchImpl?: ReturnType<typeof vi.fn>
  }) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const docListeners = new Map<string, Set<(event: unknown) => void>>()
    const createdLinks: Array<{
      href: string
      download: string
      rel: string
      style: { display: string }
      click: ReturnType<typeof vi.fn>
      remove: ReturnType<typeof vi.fn>
    }> = []
    const appended: unknown[] = []
    const createdBlobs: Array<{ blob: Blob; url: string }> = []
    const revokedUrls: string[] = []
    let blobSeq = 0

    const createObjectUrl = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation((obj: Blob | MediaSource) => {
        const url = `blob:null/direct-${++blobSeq}`
        createdBlobs.push({ blob: obj as Blob, url })
        return url
      })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revokedUrls.push(url)
    })

    const fakeDocument = {
      readyState: 'complete',
      documentElement: {
        append: (node: unknown) => appended.push(node),
      },
      body: {
        append: (node: unknown) => appended.push(node),
      },
      createElement: (tag: string) => {
        if (tag === 'a') {
          const link = {
            href: '',
            download: '',
            rel: '',
            style: { display: '' },
            click: vi.fn(),
            remove: vi.fn(),
          }
          createdLinks.push(link)
          return link
        }
        return makeOverlayNode()
      },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        let set = docListeners.get(type)
        if (!set) {
          set = new Set()
          docListeners.set(type, set)
        }
        set.add(fn)
      },
      querySelector: () => null,
    }

    const fetchMock = options.fetchImpl ?? vi.fn()
    const fakeWindow = {
      origin: options.origin,
      innerWidth: 800,
      innerHeight: 600,
      scrollX: 0,
      scrollY: 0,
      fetch: fetchMock,
      parent: { postMessage: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
      scrollTo: () => {},
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    }

    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', fakeDocument)
    vi.stubGlobal('location', {
      href: `http://127.0.0.1:4567${options.pathname}`,
      origin: 'http://127.0.0.1:4567',
      pathname: options.pathname,
    })

    start({
      v: RUNTIME_VERSION,
      transport: options.transport,
      path: 'index.html',
      mark: 'm',
    })

    function clickAnchor(attrs: Record<string, string>) {
      const map = new Map(Object.entries(attrs))
      const anchor = {
        hasAttribute: (name: string) => map.has(name),
        getAttribute: (name: string) => map.get(name) ?? null,
        closest: (selector: string) => (selector === 'a[href]' && map.has('href') ? anchor : null),
      }
      const event = {
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: anchor,
        preventDefault() {
          this.defaultPrevented = true
        },
      }
      for (const fn of docListeners.get('click') ?? []) fn(event)
      return event
    }

    return {
      clickAnchor,
      fetchMock,
      createdLinks,
      appended,
      createdBlobs,
      revokedUrls,
      createObjectUrl,
      hasClickListener: (docListeners.get('click')?.size ?? 0) > 0,
    }
  }

  it('intercepts same-frame <a download> clicks in opaque direct web frames and revokes the Blob URL', async () => {
    const bytes = new Uint8Array([10, 20, 30])
    const fetchImpl = vi.fn(
      async () =>
        new Response(bytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        }),
    )
    const env = mountDirectFrame({
      transport: 'port',
      origin: 'null',
      pathname: '/frame/TOKEN123/_kettu/v/1/index.html',
      fetchImpl,
    })

    const event = env.clickAnchor({ href: 'assets/poster.png', download: 'poster.png' })
    expect(event.defaultPrevented).toBe(true)

    for (let i = 0; i < 6; i++) await Promise.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:4567/frame/TOKEN123/_kettu/v/1/assets/poster.png',
    )
    expect(env.createdBlobs).toHaveLength(1)
    expect(new Uint8Array(await env.createdBlobs[0]!.blob.arrayBuffer())).toEqual(bytes)
    expect(env.createdLinks).toHaveLength(1)
    expect(env.createdLinks[0]!.href).toBe('blob:null/direct-1')
    expect(env.createdLinks[0]!.download).toBe('poster.png')
    expect(env.createdLinks[0]!.click).toHaveBeenCalledTimes(1)
    expect(env.createdLinks[0]!.remove).toHaveBeenCalledTimes(1)
    expect(env.appended).toContain(env.createdLinks[0])

    vi.advanceTimersByTime(60_000)
    expect(env.revokedUrls).toEqual(['blob:null/direct-1'])

    // Empty download attribute falls back to the decoded URL basename.
    const emptyAttr = env.clickAnchor({ href: 'assets/my%20file.png', download: '' })
    expect(emptyAttr.defaultPrevented).toBe(true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(env.createdLinks[1]!.download).toBe('my file.png')
  })

  it('ignores non-download, blob:, external, and out-of-frame links and stays inactive on desktop or virtual shells', () => {
    const direct = mountDirectFrame({
      transport: 'port',
      origin: 'null',
      pathname: '/frame/TOKEN123/_kettu/v/1/index.html',
    })
    const ignoredCases: Record<string, string>[] = [
      { href: 'assets/poster.png' },
      { href: 'blob:null/123', download: 'a.png' },
      { href: 'data:text/plain,hi', download: 'a.txt' },
      { href: 'https://example.com/a.png', download: 'a.png' },
      { href: '/assets/app.js', download: 'app.js' },
      { href: '../../../../../assets/app.js', download: 'app.js' },
    ]
    for (const attrs of ignoredCases) {
      const event = direct.clickAnchor(attrs)
      expect(event.defaultPrevented, JSON.stringify(attrs)).toBe(false)
    }
    expect(direct.fetchMock).not.toHaveBeenCalled()

    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()

    const virtual = mountDirectFrame({
      transport: 'port',
      origin: 'null',
      pathname: '/_kettu/frame',
    })
    expect(virtual.hasClickListener).toBe(false)

    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()

    const desktop = mountDirectFrame({
      transport: 'fetch',
      origin: 'kettu-artifact://abc',
      pathname: '/_kettu/v/1/index.html',
    })
    expect(desktop.hasClickListener).toBe(false)
  })
})

describe('artifact runtime content.write keepalive behavior', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function mountFetchRuntime(fetchMock: ReturnType<typeof vi.fn>) {
    const fakeWindow: Record<string, unknown> = {
      origin: 'kettu-artifact://0123456789abcdef0123456789',
      innerWidth: 800,
      innerHeight: 600,
      scrollX: 0,
      scrollY: 0,
      fetch: fetchMock,
      parent: { postMessage: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
      scrollTo: () => {},
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    }
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', {
      readyState: 'complete',
      documentElement: { append: () => {} },
      body: { append: () => {} },
      addEventListener: () => {},
      querySelector: () => null,
    })
    vi.stubGlobal('location', {
      href: 'kettu-artifact://0123456789abcdef0123456789/_kettu/v/1/index.html',
      origin: 'kettu-artifact://0123456789abcdef0123456789',
      pathname: '/_kettu/v/1/index.html',
    })
    vi.stubGlobal('ErrorEvent', class {})

    start({
      v: RUNTIME_VERSION,
      transport: 'fetch',
      path: 'index.html',
      mark: 'm',
    })

    return fakeWindow.kettu as {
      use: (cap: string) => Promise<{
        read: (version: number) => Promise<unknown>
        write: (baseVersion: number, text: string) => Promise<{ version: number }>
      } | null>
    }
  }

  it('sets keepalive on small content.write fetches, omits it for oversized/non-write requests, and falls back on TypeError', async () => {
    let failKeepaliveOnce = false
    const calls: Array<{ init: RequestInit; body: Record<string, unknown> }> = []
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      calls.push({ init, body })
      if (failKeepaliveOnce && init.keepalive) {
        failKeepaliveOnce = false
        throw new TypeError('keepalive budget exceeded')
      }
      if (body.kind === 'use') {
        return {
          json: async () => ({ v: 1, id: body.id, ok: true, value: { ops: ['read', 'write'] } }),
        }
      }
      if (body.op === 'read') {
        return {
          json: async () => ({ v: 1, id: body.id, ok: true, value: { version: 1, text: '{}' } }),
        }
      }
      return { json: async () => ({ v: 1, id: body.id, ok: true, value: { version: 2 } }) }
    })

    const kettu = mountFetchRuntime(fetchMock)
    const content = await kettu.use('content')
    expect(content).not.toBeNull()

    // Non-write calls do not use keepalive.
    await content!.read(1)
    expect(calls.at(-1)?.init.keepalive).toBeUndefined()

    // Small content.write uses keepalive so pagehide flushes survive iframe removal.
    await content!.write(1, '{"sheets":[{"name":"S1","cells":{"A1":42}}]}')
    expect(calls.at(-1)?.init.keepalive).toBe(true)

    // Oversized UTF-8 payloads (including multi-byte CJK) stay under Chromium's 64 KiB cap by omitting keepalive.
    await content!.write(2, '表'.repeat(25_000))
    expect(calls.at(-1)?.init.keepalive).toBeUndefined()

    // TypeError on keepalive falls back transparently to a regular POST while the page is still alive.
    failKeepaliveOnce = true
    const fallbackResult = await content!.write(3, '{"sheets":[{"name":"S1","cells":{}}]}')
    expect(fallbackResult).toEqual({ version: 2 })
    expect(calls.at(-2)?.init.keepalive).toBe(true)
    expect(calls.at(-1)?.init.keepalive).toBeUndefined()
  })
})

describe('artifact runtime scroll tracking and restoration', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function mountScrollRuntime(options?: {
    path?: string
    hash?: string
    readyState?: DocumentReadyState
    maxScrollY?: number
  }) {
    vi.useFakeTimers()
    const path = options?.path ?? 'index.html'
    let maxScrollY = options?.maxScrollY ?? 3000
    const winListeners = new Map<string, Set<(event: unknown) => void>>()
    const docListeners = new Map<string, Set<(event: unknown) => void>>()
    const resizeCallbacks: Array<() => void> = []
    const fetchCalls: Array<{ init: RequestInit; body: Record<string, unknown> }> = []
    const parentWindow = { postMessage: () => {} }

    const fakeWindow: {
      origin: string
      innerWidth: number
      innerHeight: number
      scrollX: number
      scrollY: number
      fetch: ReturnType<typeof vi.fn>
      parent: typeof parentWindow
      addEventListener: (type: string, fn: (event: unknown) => void) => void
      removeEventListener: (type: string, fn: (event: unknown) => void) => void
      scrollTo: ReturnType<typeof vi.fn>
      scrollBy: ReturnType<typeof vi.fn>
      sessionStorage: { getItem: () => null; setItem: () => void; removeItem: () => void }
    } = {
      origin: 'kettu-artifact://0123456789abcdef0123456789',
      innerWidth: 800,
      innerHeight: 600,
      scrollX: 0,
      scrollY: 0,
      fetch: vi.fn(async (_url: string, init: RequestInit) => {
        fetchCalls.push({ init, body: JSON.parse(String(init.body)) as Record<string, unknown> })
        return { json: async () => ({ v: 1, id: 'k', ok: true, value: null }) }
      }),
      parent: parentWindow,
      addEventListener: (type, fn) => {
        let set = winListeners.get(type)
        if (!set) {
          set = new Set()
          winListeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener: (type, fn) => {
        winListeners.get(type)?.delete(fn)
      },
      scrollTo: vi.fn((opts: { left?: number; top?: number }) => {
        fakeWindow.scrollX = Math.max(0, Number(opts.left) || 0)
        fakeWindow.scrollY = Math.max(0, Math.min(maxScrollY, Number(opts.top) || 0))
      }),
      scrollBy: vi.fn((opts: { left?: number; top?: number }) => {
        fakeWindow.scrollX = Math.max(0, fakeWindow.scrollX + (Number(opts.left) || 0))
        fakeWindow.scrollY = Math.max(
          0,
          Math.min(maxScrollY, fakeWindow.scrollY + (Number(opts.top) || 0)),
        )
      }),
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    }

    const fakeDocument = {
      readyState: options?.readyState ?? 'complete',
      documentElement: { append: () => {} },
      body: { append: () => {} },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        let set = docListeners.get(type)
        if (!set) {
          set = new Set()
          docListeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        docListeners.get(type)?.delete(fn)
      },
      querySelector: () => null,
    }

    class FakeResizeObserver {
      private readonly cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
        resizeCallbacks.push(cb)
      }
      observe() {}
      disconnect() {
        const idx = resizeCallbacks.indexOf(this.cb)
        if (idx >= 0) resizeCallbacks.splice(idx, 1)
      }
    }

    const fakeLocation = {
      href: `kettu-artifact://0123456789abcdef0123456789/_kettu/v/1/${path}${options?.hash ?? ''}`,
      origin: 'kettu-artifact://0123456789abcdef0123456789',
      pathname: `/_kettu/v/1/${path}`,
      hash: options?.hash ?? '',
    }

    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', fakeDocument)
    vi.stubGlobal('location', fakeLocation)
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal('ErrorEvent', class {})

    start({
      v: RUNTIME_VERSION,
      transport: 'fetch',
      path,
      mark: 'm',
    })

    const sendDrive = (data: Record<string, unknown>) => {
      for (const fn of [...(winListeners.get('message') ?? [])]) {
        fn({ source: parentWindow, data, ports: [] })
      }
    }
    const emitWindow = (type: string) => {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn({})
    }

    return {
      fakeWindow,
      fakeLocation,
      fetchCalls,
      sendDrive,
      emitWindow,
      setMaxScrollY(next: number) {
        maxScrollY = next
      },
      triggerResize() {
        for (const cb of [...resizeCallbacks]) cb()
      },
    }
  }

  it('tracks throttled scroll reports and flushes final offset with keepalive on pagehide', () => {
    const env = mountScrollRuntime({ path: 'guide.html' })
    env.sendDrive({
      v: RUNTIME_VERSION,
      kind: 'select-scroll-track',
      on: true,
      channel: 'chan-scroll-1',
    })

    // First scroll reports immediately on the leading edge.
    env.fakeWindow.scrollY = 420
    env.emitWindow('scroll')
    expect(env.fetchCalls).toHaveLength(1)
    expect(env.fetchCalls[0]!.body).toMatchObject({
      kind: 'select',
      channel: 'chan-scroll-1',
      scroll: { path: 'guide.html', x: 0, y: 420 },
    })

    // Subsequent rapid scroll within throttle window is deferred until timer or scrollend/pagehide.
    env.fakeWindow.scrollY = 950
    env.emitWindow('scroll')
    expect(env.fetchCalls).toHaveLength(1)

    // Pagehide flushes the latest position immediately with keepalive enabled.
    env.emitWindow('pagehide')
    expect(env.fetchCalls).toHaveLength(2)
    expect(env.fetchCalls[1]!.init.keepalive).toBe(true)
    expect(env.fetchCalls[1]!.body).toMatchObject({
      scroll: { path: 'guide.html', x: 0, y: 950 },
    })
  })

  it('restores scroll across async layout growth, ignores mismatched paths/hashes, and cancels on user input', () => {
    const env = mountScrollRuntime({ path: 'index.html', maxScrollY: 300 })
    env.sendDrive({
      v: RUNTIME_VERSION,
      kind: 'select-scroll-track',
      on: true,
      channel: 'chan-scroll-2',
    })

    // Mismatched path is ignored.
    env.sendDrive({
      v: RUNTIME_VERSION,
      kind: 'select-scroll-restore',
      path: 'other.html',
      x: 0,
      y: 1200,
      seq: 1,
    })
    expect(env.fakeWindow.scrollTo).not.toHaveBeenCalled()

    // Matching path initially clamps to available height (300) and does not report clamped 300 on pagehide.
    env.sendDrive({
      v: RUNTIME_VERSION,
      kind: 'select-scroll-restore',
      path: 'index.html',
      x: 10,
      y: 1200,
      seq: 2,
    })
    expect(env.fakeWindow.scrollY).toBe(300)
    env.emitWindow('pagehide')
    expect(env.fetchCalls).toHaveLength(0)

    // Once async content expands the page, ResizeObserver finishes restoring to exact 1200.
    env.setMaxScrollY(2400)
    env.triggerResize()
    expect(env.fakeWindow.scrollX).toBe(10)
    expect(env.fakeWindow.scrollY).toBe(1200)

    // Duplicate seq does not re-scroll after the user moves elsewhere.
    env.fakeWindow.scrollY = 400
    env.sendDrive({
      v: RUNTIME_VERSION,
      kind: 'select-scroll-restore',
      path: 'index.html',
      x: 10,
      y: 1200,
      seq: 2,
    })
    expect(env.fakeWindow.scrollY).toBe(400)

    // User wheel input cancels an in-progress clamped restore so layout growth never yanks back.
    env.setMaxScrollY(500)
    env.sendDrive({
      v: RUNTIME_VERSION,
      kind: 'select-scroll-restore',
      path: 'index.html',
      x: 0,
      y: 1500,
      seq: 3,
    })
    expect(env.fakeWindow.scrollY).toBe(500)
    env.emitWindow('wheel')
    env.fakeWindow.scrollY = 120
    env.setMaxScrollY(2400)
    env.triggerResize()
    expect(env.fakeWindow.scrollY).toBe(120)

    // Explicit URL hash anchor prevents overriding browser anchor navigation.
    env.fakeLocation.hash = '#section-4'
    env.sendDrive({
      v: RUNTIME_VERSION,
      kind: 'select-scroll-restore',
      path: 'index.html',
      x: 0,
      y: 1800,
      seq: 4,
    })
    expect(env.fakeWindow.scrollY).toBe(120)
  })
})
