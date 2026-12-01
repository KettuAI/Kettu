import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostStatus } from '@shared/remote/hosts'

vi.mock('@renderer/lib/platform', () => ({
  hasBand: false,
  isMac: true,
  isRelayPage: false,
  isWeb: false,
  platform: 'darwin',
}))

vi.mock('@renderer/lib/storage', () => ({
  readJson: <T>(_key: string, fallback: T): T => fallback,
  writeJson: vi.fn(),
}))

vi.mock('./terminals', () => ({
  reattachTerminals: vi.fn(async () => {}),
}))

const { otherHosts, useHostsStore, useOtherHost, useOtherHosts } = await import('./hosts')

const makeHost = (overrides: Partial<HostStatus> = {}): HostStatus => ({
  id: 'host-1',
  publicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  name: 'workstation',
  platform: 'linux',
  version: '0.1.41',
  addresses: [],
  deviceName: 'MyMac',
  addedAt: 1_700_000_000_000,
  removed: false,
  connection: { state: 'online', relay: 'https://relay.kettu.sh', terminal: true },
  lastOnlineAt: 1_700_000_000_000,
  ...overrides,
})

const makeStatus = (hosts: HostStatus[]) => ({
  self: {
    name: 'MyMac',
    systemName: 'MyMac',
    platform: 'darwin' as const,
    version: '0.1.41',
    model: 'MacBook Pro',
  },
  hosts,
  plainTextKey: false,
  keyFailed: false,
})

class FakeTextNode {
  readonly nodeType = 3
  readonly nodeName = '#text'
  parentNode: FakeElement | null = null
  ownerDocument: FakeDocument | null
  nodeValue: string

  constructor(value: string, ownerDocument: FakeDocument | null) {
    this.nodeValue = value
    this.ownerDocument = ownerDocument
  }

  get textContent(): string {
    return this.nodeValue
  }

  set textContent(value: string) {
    this.nodeValue = value
  }
}

class FakeElement {
  readonly nodeType = 1
  readonly nodeName: string
  readonly tagName: string
  readonly childNodes: Array<FakeElement | FakeTextNode> = []
  parentNode: FakeElement | null = null
  ownerDocument: FakeDocument | null

  constructor(tag: string, ownerDocument: FakeDocument | null) {
    this.nodeName = tag.toUpperCase()
    this.tagName = this.nodeName
    this.ownerDocument = ownerDocument
  }

  get firstChild(): FakeElement | FakeTextNode | null {
    return this.childNodes[0] ?? null
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes.length = 0
    if (value !== '') {
      const text = new FakeTextNode(value, this.ownerDocument)
      text.parentNode = this
      this.childNodes.push(text)
    }
  }

  appendChild<T extends FakeElement | FakeTextNode>(child: T): T {
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  removeChild<T extends FakeElement | FakeTextNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  insertBefore<T extends FakeElement | FakeTextNode>(
    child: T,
    ref: FakeElement | FakeTextNode | null,
  ): T {
    if (!ref) return this.appendChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

interface FakeDocument {
  nodeType: 9
  nodeName: '#document'
  documentElement: FakeElement
  body: FakeElement
  activeElement: FakeElement | null
  defaultView: unknown
  createElement(tag: string): FakeElement
  createTextNode(text: string): FakeTextNode
  addEventListener(): void
  removeEventListener(): void
}

function createFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeElement,
    body: null as unknown as FakeElement,
    activeElement: null,
    defaultView: null,
    createElement: (tag: string) => new FakeElement(tag, doc),
    createTextNode: (text: string) => new FakeTextNode(text, doc),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  doc.documentElement = new FakeElement('html', doc)
  doc.body = new FakeElement('body', doc)
  doc.documentElement.appendChild(doc.body)
  const container = new FakeElement('div', doc)
  doc.body.appendChild(container)
  return { doc, container }
}

describe('hosts store selectors', () => {
  let root: Root | null = null
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT

  beforeEach(() => {
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount()
      })
      root = null
    }
    ;(globalThis as Record<string, unknown>).window = prevWindow
    ;(globalThis as Record<string, unknown>).document = prevDocument
    ;(globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv
    useHostsStore.setState({ status: null, kept: [] })
  })

  it('caches mapped and sorted host snapshots for identical status arrays', () => {
    const hosts = [
      makeHost({ id: 'h2', name: 'beta', displayName: 'Zeta Box' }),
      makeHost({ id: 'h1', name: 'alpha' }),
    ]
    useHostsStore.setState({ status: makeStatus(hosts) })

    const state = useHostsStore.getState()
    const first = otherHosts(state)
    const second = otherHosts(state)

    expect(first).toBe(second)
    expect(first[0]).toBe(second[0])
    expect(first.map((h) => h.name)).toEqual(['alpha', 'Zeta Box'])
    expect(first[1].hostName).toBe('beta')
  })

  it('renders useOtherHosts and useOtherHost without React #185 loops when remote hosts exist', () => {
    const { doc, container } = createFakeDom()
    const win = { document: doc, HTMLIFrameElement: class {} }
    doc.defaultView = win
    ;(globalThis as Record<string, unknown>).document = doc
    ;(globalThis as Record<string, unknown>).window = win
    ;(globalThis as Record<string, unknown>).HTMLElement = FakeElement

    const hosts = [
      makeHost({ id: 'h1', name: 'linux-dev', displayName: 'Dev Server' }),
      makeHost({ id: 'h2', name: 'mac-mini' }),
    ]
    useHostsStore.setState({ status: makeStatus(hosts) })

    let renderCount = 0
    function Probe() {
      renderCount += 1
      const all = useOtherHosts()
      const one = useOtherHost('h1')
      return createElement('div', null, `${all.map((h) => h.name).join(',')}|${one?.name ?? ''}`)
    }

    root = createRoot(container as unknown as Element)
    act(() => {
      root?.render(createElement(Probe))
    })

    expect(renderCount).toBeLessThanOrEqual(2)
    expect(container.textContent).toBe('Dev Server,mac-mini|Dev Server')

    act(() => {
      useHostsStore.setState({
        status: makeStatus([
          makeHost({ id: 'h1', name: 'linux-dev', displayName: 'Renamed Server' }),
        ]),
      })
    })
    expect(container.textContent).toBe('Renamed Server|Renamed Server')
  })
})
