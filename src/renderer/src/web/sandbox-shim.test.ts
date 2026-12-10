import { afterEach, describe, expect, it, vi } from 'vitest'
import { DOWNLOAD_URL_REVOKE_MS, start, type SandboxShimConfig } from './sandbox-shim'

interface FakeAnchorElement {
  href: string
  download: string
  rel: string
  style: { display: string }
  attributes: Map<string, string>
  hasAttribute: (name: string) => boolean
  getAttribute: (name: string) => string | null
  closest: (selector: string) => FakeAnchorElement | null
  click: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
}

interface FakeClickEvent {
  defaultPrevented: boolean
  button: number
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  target: unknown
  preventDefault: () => void
}

function makeAnchor(attrs: Record<string, string>): FakeAnchorElement {
  const map = new Map(Object.entries(attrs))
  const el: FakeAnchorElement = {
    href: attrs.href ?? '',
    download: attrs.download ?? '',
    rel: attrs.rel ?? '',
    style: { display: '' },
    attributes: map,
    hasAttribute: (name) => map.has(name),
    getAttribute: (name) => map.get(name) ?? null,
    closest: (selector) => (selector === 'a[href]' && map.has('href') ? el : null),
    click: vi.fn(),
    remove: vi.fn(),
  }
  return el
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('sandbox-shim click interception', () => {
  const openPorts: MessagePort[] = []

  afterEach(() => {
    for (const port of openPorts.splice(0)) {
      port.onmessage = null
      port.close()
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function mountShim(
    config: SandboxShimConfig,
    vfsFiles: Record<string, { type: string; bytes: Uint8Array } | null>,
  ) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const { port1, port2 } = new MessageChannel()
    openPorts.push(port1, port2)
    const vfsRequests: string[] = []
    port1.onmessage = (event: MessageEvent) => {
      const req = event.data as { id?: number; path?: string }
      if (typeof req?.id !== 'number' || typeof req.path !== 'string') return
      vfsRequests.push(req.path)
      const entry = vfsFiles[req.path]
      if (!entry) {
        port1.postMessage({ id: req.id, ok: false })
        return
      }
      const copy = entry.bytes.slice().buffer
      port1.postMessage({ id: req.id, ok: true, type: entry.type, bytes: copy }, [copy])
    }
    port1.start()

    const docListeners = new Map<string, Set<(event: unknown) => void>>()
    const winListeners = new Map<string, Set<(event: unknown) => void>>()
    const createdLinks: FakeAnchorElement[] = []
    const appendedLinks: FakeAnchorElement[] = []
    const parentMessages: unknown[] = []
    const createdBlobs: Array<{ blob: Blob; url: string }> = []
    const revokedUrls: string[] = []
    let blobSeq = 0

    const createObjectUrl = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation((obj: Blob | MediaSource) => {
        const url = `blob:null/mock-${++blobSeq}`
        createdBlobs.push({ blob: obj as Blob, url })
        return url
      })
    const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revokedUrls.push(url)
    })

    const fakeDocument = {
      readyState: 'complete',
      documentElement: {
        nodeType: 1,
        localName: 'html',
        hasAttribute: () => false,
        querySelectorAll: () => [],
        append: (node: FakeAnchorElement) => {
          appendedLinks.push(node)
        },
      },
      body: {
        append: (node: FakeAnchorElement) => {
          appendedLinks.push(node)
        },
      },
      createElement: (tag: string) => {
        if (tag !== 'a') throw new Error(`Unexpected createElement(${tag})`)
        const link = makeAnchor({})
        // Simulate real DOM behavior: clicking a created <a> with a blob: href bubbles a click
        // event up to document so the test also proves we never re-intercept our own blob link.
        link.click = vi.fn(() => {
          link.attributes.set('href', link.href)
          link.attributes.set('download', link.download)
          dispatchClick(link)
        })
        createdLinks.push(link)
        return link
      },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        let set = docListeners.get(type)
        if (!set) {
          set = new Set()
          docListeners.set(type, set)
        }
        set.add(fn)
      },
    }

    class FakeXHR {
      open(): void {}
      send(): void {}
    }

    class FakeMutationObserver {
      observe(): void {}
      disconnect(): void {}
    }

    const fakeParent = {
      postMessage: vi.fn((msg: unknown) => {
        parentMessages.push(msg)
      }),
    }

    const fakeWindow: Record<string, unknown> = {
      __kettuVfsPort: port2,
      __kettuSandboxNonce: 'nonce-4904',
      fetch: vi.fn(),
      Response,
      Headers,
      Blob,
      XMLHttpRequest: FakeXHR,
      parent: fakeParent,
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        let set = winListeners.get(type)
        if (!set) {
          set = new Set()
          winListeners.set(type, set)
        }
        set.add(fn)
      },
    }

    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', fakeDocument)
    vi.stubGlobal('location', {
      origin: 'https://app.kettu.sh',
      href: 'https://app.kettu.sh/_kettu/frame#nonce-4904',
      pathname: '/_kettu/frame',
    })
    vi.stubGlobal('MutationObserver', FakeMutationObserver)

    start(config)

    function dispatchClick(
      target: unknown,
      overrides: Partial<FakeClickEvent> = {},
    ): FakeClickEvent {
      const event: FakeClickEvent = {
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target,
        preventDefault() {
          this.defaultPrevented = true
        },
        ...overrides,
      }
      for (const fn of docListeners.get('click') ?? []) fn(event)
      return event
    }

    return {
      dispatchClick,
      createdLinks,
      appendedLinks,
      createdBlobs,
      revokedUrls,
      createObjectUrl,
      revokeObjectUrl,
      parentMessages,
      vfsRequests,
    }
  }

  it('intercepts VFS <a download> links, downloads via temporary Blob URL, and revokes it afterward', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    const env = mountShim(
      { baseDir: '', files: ['index.html', 'assets/poster.png'] },
      { 'assets/poster.png': { type: 'image/png', bytes: pngBytes } },
    )

    const anchor = makeAnchor({ href: 'assets/poster.png', download: 'custom-poster.png' })
    const event = env.dispatchClick(anchor)

    expect(event.defaultPrevented).toBe(true)
    expect(
      env.parentMessages.some((m) => (m as { kettuSandbox?: string }).kettuSandbox === 'navigate'),
    ).toBe(false)

    await flushAsync()

    expect(env.vfsRequests).toEqual(['assets/poster.png'])
    expect(env.createdBlobs).toHaveLength(1)
    expect(env.createdBlobs[0]!.blob.type).toBe('image/png')
    expect(new Uint8Array(await env.createdBlobs[0]!.blob.arrayBuffer())).toEqual(pngBytes)

    expect(env.createdLinks).toHaveLength(1)
    const tempLink = env.createdLinks[0]!
    expect(tempLink.href).toBe('blob:null/mock-1')
    expect(tempLink.download).toBe('custom-poster.png')
    expect(tempLink.rel).toBe('noopener')
    expect(env.appendedLinks).toContain(tempLink)
    expect(tempLink.click).toHaveBeenCalledTimes(1)
    expect(tempLink.remove).toHaveBeenCalledTimes(1)

    // Object URL stays alive until the scheduled revoke window elapses, then is released.
    expect(env.revokedUrls).toEqual([])
    vi.advanceTimersByTime(DOWNLOAD_URL_REVOKE_MS - 1)
    expect(env.revokedUrls).toEqual([])
    vi.advanceTimersByTime(1)
    expect(env.revokedUrls).toEqual(['blob:null/mock-1'])
  })

  it('falls back to the decoded VFS basename when download attribute is empty and supports subdirectories', async () => {
    const csvBytes = new TextEncoder().encode('a,b\n1,2\n')
    const env = mountShim(
      { baseDir: 'pages/', files: ['pages/index.html', 'assets/my report.csv'] },
      { 'assets/my report.csv': { type: 'text/csv; charset=utf-8', bytes: csvBytes } },
    )

    const anchor = makeAnchor({ href: '../assets/my%20report.csv?v=2#top', download: '' })
    const child = {
      closest: (sel: string) => anchor.closest(sel),
    }
    const event = env.dispatchClick(child)

    expect(event.defaultPrevented).toBe(true)
    await flushAsync()

    expect(env.createdLinks).toHaveLength(1)
    expect(env.createdLinks[0]!.download).toBe('my report.csv')
    expect(new Uint8Array(await env.createdBlobs[0]!.blob.arrayBuffer())).toEqual(csvBytes)
  })

  it('downloads VFS HTML files and target=_blank links when download attribute is present instead of navigating', async () => {
    const htmlBytes = new TextEncoder().encode('<h1>Export</h1>')
    const env = mountShim(
      { baseDir: '', files: ['index.html', 'export.html'] },
      { 'export.html': { type: 'text/html; charset=utf-8', bytes: htmlBytes } },
    )

    const anchor = makeAnchor({ href: 'export.html', download: 'saved.html', target: '_blank' })
    const event = env.dispatchClick(anchor)

    expect(event.defaultPrevented).toBe(true)
    await flushAsync()

    expect(
      env.parentMessages.some((m) => (m as { kettuSandbox?: string }).kettuSandbox === 'navigate'),
    ).toBe(false)
    expect(env.createdLinks).toHaveLength(1)
    expect(env.createdLinks[0]!.download).toBe('saved.html')
  })

  it('supports repeated downloads of the same VFS file using cached bytes without detaching the buffer', async () => {
    const payload = new Uint8Array([1, 2, 3, 4])
    const env = mountShim(
      { baseDir: '', files: ['index.html', 'data.bin'] },
      { 'data.bin': { type: 'application/octet-stream', bytes: payload } },
    )

    const anchor = makeAnchor({ href: 'data.bin', download: 'data.bin' })
    env.dispatchClick(anchor)
    await flushAsync()
    env.dispatchClick(anchor)
    await flushAsync()

    expect(env.vfsRequests).toEqual(['data.bin'])
    expect(env.createdBlobs).toHaveLength(2)
    expect(new Uint8Array(await env.createdBlobs[0]!.blob.arrayBuffer())).toEqual(payload)
    expect(new Uint8Array(await env.createdBlobs[1]!.blob.arrayBuffer())).toEqual(payload)

    vi.advanceTimersByTime(DOWNLOAD_URL_REVOKE_MS)
    expect(env.revokedUrls).toEqual(['blob:null/mock-1', 'blob:null/mock-2'])
  })

  it('leaves blob:, data:, external, and unknown download links native while keeping relative HTML navigation', async () => {
    const env = mountShim({ baseDir: '', files: ['index.html', 'next.html'] }, {})

    for (const href of [
      'blob:null/existing',
      'data:text/plain,hello',
      'https://example.com/file.zip',
      'assets/missing.png',
    ]) {
      const event = env.dispatchClick(makeAnchor({ href, download: 'file' }))
      expect(event.defaultPrevented, href).toBe(false)
    }
    await flushAsync()
    expect(env.createObjectUrl).not.toHaveBeenCalled()

    // A regular relative HTML link without `download` still asks the parent to navigate.
    const navEvent = env.dispatchClick(makeAnchor({ href: 'next.html?tab=2' }))
    expect(navEvent.defaultPrevented).toBe(true)
    expect(env.parentMessages).toContainEqual({
      kettuSandbox: 'navigate',
      nonce: 'nonce-4904',
      path: 'next.html',
      search: '?tab=2',
    })
  })

  it('prevents navigation without creating an object URL when a VFS file read returns null', async () => {
    const env = mountShim(
      { baseDir: '', files: ['index.html', 'assets/broken.png'] },
      { 'assets/broken.png': null },
    )

    const event = env.dispatchClick(makeAnchor({ href: 'assets/broken.png', download: '' }))
    expect(event.defaultPrevented).toBe(true)
    await flushAsync()

    expect(env.vfsRequests).toEqual(['assets/broken.png'])
    expect(env.createObjectUrl).not.toHaveBeenCalled()
    expect(env.createdLinks).toHaveLength(0)
  })
})
