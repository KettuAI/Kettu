import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionOutputs, SessionSummary } from '@shared/agent-host'

const hostMock = vi.fn<(...args: unknown[]) => Promise<SessionOutputs>>()

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
}))

import {
  clearSessionOutputsCache,
  invalidateSessionOutputs,
  prefetchOutputs,
  useOutputs,
} from './use-outputs'

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    agentId: 'claude-code',
    projectPath: '/work/kettu',
    scratch: false,
    title: 'Test session',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1,
    updatedAt: 100,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function makeOutputs(overrides: Partial<SessionOutputs> = {}): SessionOutputs {
  return {
    artifacts: [{ id: 'art_1', title: 'Spec' }],
    references: ['https://github.com/KettuAI/Kettu/pull/3065'],
    reply: 'Done.',
    turnMs: 1200,
    ...overrides,
  }
}

function Probe({ summary }: { summary: SessionSummary }) {
  const outputs = useOutputs(summary)
  return createElement('div', {
    'data-ready': outputs ? 'yes' : 'no',
    'data-reply': outputs?.reply ?? '',
  })
}

describe('use-outputs prefetchOutputs and caching', () => {
  beforeEach(() => {
    hostMock.mockReset()
    clearSessionOutputsCache()
  })

  afterEach(() => {
    clearSessionOutputsCache()
  })

  it('caches prefetched outputs per id:updatedAt and makes them immediately available to useOutputs', async () => {
    const sample = makeOutputs()
    hostMock.mockResolvedValueOnce(sample)
    const summary = makeSummary({ id: 'sess-1', updatedAt: 100 })

    // Before prefetch, initial synchronous render is still loading.
    expect(renderToStaticMarkup(createElement(Probe, { summary }))).toContain('data-ready="no"')

    const first = await prefetchOutputs(summary)
    expect(first).toEqual(sample)
    expect(hostMock).toHaveBeenCalledTimes(1)
    expect(hostMock).toHaveBeenCalledWith('sessions.outputs', { sessionId: 'sess-1' })

    // Calling prefetchOutputs again for the same version hits the cache without another host call.
    const second = await prefetchOutputs(summary)
    expect(second).toBe(sample)
    expect(hostMock).toHaveBeenCalledTimes(1)

    // Once prefetched, useOutputs resolves synchronously on the first render (no height jump).
    const html = renderToStaticMarkup(createElement(Probe, { summary }))
    expect(html).toContain('data-ready="yes"')
    expect(html).toContain('data-reply="Done."')
  })

  it('deduplicates concurrent in-flight requests for the same id:updatedAt', async () => {
    let resolveFetch!: (value: SessionOutputs) => void
    hostMock.mockImplementationOnce(
      () =>
        new Promise<SessionOutputs>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const summary = makeSummary({ id: 'sess-2', updatedAt: 200 })

    const p1 = prefetchOutputs(summary)
    const p2 = prefetchOutputs(summary)
    expect(p1).toBe(p2)
    expect(hostMock).toHaveBeenCalledTimes(1)

    const sample = makeOutputs({ reply: 'Deduped' })
    resolveFetch(sample)
    expect(await p1).toEqual(sample)
    expect(await p2).toEqual(sample)
  })

  it('refetches when updatedAt advances and ignores stale out-of-order responses', async () => {
    let resolveStale!: (value: SessionOutputs) => void
    let resolveFresh!: (value: SessionOutputs) => void
    hostMock
      .mockImplementationOnce(
        () =>
          new Promise<SessionOutputs>((resolve) => {
            resolveStale = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<SessionOutputs>((resolve) => {
            resolveFresh = resolve
          }),
      )

    const staleSummary = makeSummary({ id: 'sess-3', updatedAt: 100 })
    const freshSummary = makeSummary({ id: 'sess-3', updatedAt: 200 })

    const pStale = prefetchOutputs(staleSummary)
    const pFresh = prefetchOutputs(freshSummary)
    expect(hostMock).toHaveBeenCalledTimes(2)

    const fresh = makeOutputs({ reply: 'Fresh' })
    const stale = makeOutputs({ reply: 'Stale' })
    resolveFresh(fresh)
    expect(await pFresh).toEqual(fresh)

    // Late arrival of the older request must not overwrite the newer cached version.
    resolveStale(stale)
    expect(await pStale).toEqual(stale)

    const html = renderToStaticMarkup(createElement(Probe, { summary: freshSummary }))
    expect(html).toContain('data-ready="yes"')
    expect(html).toContain('data-reply="Fresh"')
  })

  it('does not cache failed fetches so a later hover can retry', async () => {
    hostMock.mockRejectedValueOnce(new Error('offline'))
    const summary = makeSummary({ id: 'sess-4', updatedAt: 100 })

    const failed = await prefetchOutputs(summary)
    expect(failed).toEqual({ artifacts: [], references: [], reply: null, turnMs: null })
    expect(renderToStaticMarkup(createElement(Probe, { summary }))).toContain('data-ready="no"')

    const recovered = makeOutputs({ reply: 'Recovered' })
    hostMock.mockResolvedValueOnce(recovered)
    expect(await prefetchOutputs(summary)).toEqual(recovered)
    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(renderToStaticMarkup(createElement(Probe, { summary }))).toContain(
      'data-reply="Recovered"',
    )
  })

  it('clears cached and in-flight entries on clearSessionOutputsCache without stale repopulation', async () => {
    let resolveOld!: (value: SessionOutputs) => void
    hostMock.mockImplementationOnce(
      () =>
        new Promise<SessionOutputs>((resolve) => {
          resolveOld = resolve
        }),
    )
    const summary = makeSummary({ id: 'sess-5', updatedAt: 100 })

    const oldPromise = prefetchOutputs(summary)
    expect(hostMock).toHaveBeenCalledTimes(1)

    clearSessionOutputsCache()

    // A new prefetch after clearing starts a fresh request rather than reusing the cleared in-flight one.
    const nextOutputs = makeOutputs({ reply: 'After clear' })
    hostMock.mockResolvedValueOnce(nextOutputs)
    expect(await prefetchOutputs(summary)).toEqual(nextOutputs)
    expect(hostMock).toHaveBeenCalledTimes(2)

    // Clearing again and resolving the pre-clear promise must not repopulate the cache.
    clearSessionOutputsCache()
    resolveOld(makeOutputs({ reply: 'Ghost' }))
    await oldPromise
    expect(renderToStaticMarkup(createElement(Probe, { summary }))).toContain('data-ready="no"')
  })

  it('skips host requests when session id is empty', async () => {
    const empty = await prefetchOutputs({ id: '', updatedAt: 0 })
    expect(empty).toEqual({ artifacts: [], references: [], reply: null, turnMs: null })
    expect(hostMock).not.toHaveBeenCalled()
  })
})

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeDomNode[] = []
  parentNode: FakeDomNode | null = null
  ownerDocument: FakeDocument | null
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeType === 1 ? name.toUpperCase() : name
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const index = ref ? this.childNodes.indexOf(ref) : -1
    if (index >= 0) this.childNodes.splice(index, 0, child)
    else this.childNodes.push(child)
    return child
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  getRootNode(): FakeDocument | FakeDomNode {
    return this.ownerDocument ?? this
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '' && this.ownerDocument) {
      const text = this.ownerDocument.createTextNode(String(value))
      text.parentNode = this
      this.childNodes.push(text)
    }
  }
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  defaultView: FakeWindow
  activeElement: FakeDomNode | null
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  addEventListener(): void
  removeEventListener(): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string }
  HTMLElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  addEventListener(): void
  removeEventListener(): void
}

function createFakeDom(): { window: FakeWindow; document: FakeDocument } {
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    defaultView: null as unknown as FakeWindow,
    activeElement: null,
    documentElement: null as unknown as FakeDomNode,
    head: null as unknown as FakeDomNode,
    body: null as unknown as FakeDomNode,
    createElement(tag: string) {
      return new FakeDomNode(tag, 1, doc)
    },
    createElementNS(ns: string, tag: string) {
      const node = new FakeDomNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode(text: string) {
      const node = new FakeDomNode('#text', 3, doc)
      node.nodeValue = String(text)
      return node
    },
    createComment(text: string) {
      const node = new FakeDomNode('#comment', 8, doc)
      node.nodeValue = String(text)
      return node
    },
    addEventListener() {},
    removeEventListener() {},
  }
  const html = new FakeDomNode('html', 1, doc)
  const head = new FakeDomNode('head', 1, doc)
  const body = new FakeDomNode('body', 1, doc)
  html.appendChild(head)
  html.appendChild(body)
  doc.documentElement = html
  doc.head = head
  doc.body = body
  doc.activeElement = body

  const win: FakeWindow = {
    document: doc,
    navigator: { userAgent: 'vitest' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  return { window: win, document: doc }
}

async function flushAsyncAct(fn: () => void = () => {}): Promise<void> {
  await act(async () => {
    fn()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function OutputsHarness({
  summary,
  onValue,
}: {
  summary: SessionSummary | null | undefined
  onValue: (value: SessionOutputs | null) => void
}) {
  const value = useOutputs(summary)
  onValue(value)
  return createElement('div', { 'data-reply': value?.reply ?? 'null' })
}

describe('useOutputs stale-while-revalidate (#3500)', () => {
  const prevGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    HTMLElement: globalThis.HTMLElement,
    SVGElement: globalThis.SVGElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Document: globalThis.Document,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  let fakeDoc: FakeDocument
  let container: FakeDomNode
  let root: Root | null = null

  beforeEach(() => {
    hostMock.mockReset()
    clearSessionOutputsCache()
    const dom = createFakeDom()
    fakeDoc = dom.document
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      HTMLElement: dom.window.HTMLElement,
      SVGElement: dom.window.SVGElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      Document: dom.window.Document,
      HTMLIFrameElement: dom.window.HTMLIFrameElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    container = fakeDoc.createElement('div')
    fakeDoc.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount()
      })
      root = null
    }
    clearSessionOutputsCache()
    Object.assign(globalThis, prevGlobals)
  })

  it('keeps the previous outputs for the same session while revalidating after updatedAt advances', async () => {
    let resolveFirst!: (value: SessionOutputs) => void
    let resolveSecond!: (value: SessionOutputs) => void
    hostMock
      .mockImplementationOnce(
        () =>
          new Promise<SessionOutputs>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<SessionOutputs>((resolve) => {
            resolveSecond = resolve
          }),
      )

    const onValue = vi.fn<(value: SessionOutputs | null) => void>()
    const initialSummary = makeSummary({ id: 'sess-swr', updatedAt: 100 })
    act(() => {
      root!.render(createElement(OutputsHarness, { summary: initialSummary, onValue }))
    })
    expect(onValue).toHaveBeenLastCalledWith(null)
    expect(hostMock).toHaveBeenCalledTimes(1)

    const firstOutputs = makeOutputs({ reply: 'First turn' })
    await flushAsyncAct(() => resolveFirst(firstOutputs))
    expect(onValue).toHaveBeenLastCalledWith(firstOutputs)

    // Sending a message advances updatedAt; useOutputs must keep firstOutputs without flickering to null.
    const nextSummary = makeSummary({ id: 'sess-swr', updatedAt: 200 })
    onValue.mockClear()
    act(() => {
      root!.render(createElement(OutputsHarness, { summary: nextSummary, onValue }))
    })
    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(onValue.mock.calls.map(([arg]) => arg)).not.toContain(null)
    expect(onValue).toHaveBeenLastCalledWith(firstOutputs)

    const secondOutputs = makeOutputs({ reply: 'Second turn' })
    await flushAsyncAct(() => resolveSecond(secondOutputs))
    expect(onValue).toHaveBeenLastCalledWith(secondOutputs)
  })

  it('keeps stale same-session outputs across invalidateSessionOutputs revision bumps even when initially served from cache', async () => {
    const firstOutputs = makeOutputs({ reply: 'Prefetched' })
    hostMock.mockResolvedValueOnce(firstOutputs)
    const summary = makeSummary({ id: 'sess-rev', updatedAt: 100 })
    await prefetchOutputs(summary)

    let resolveRefetch!: (value: SessionOutputs) => void
    hostMock.mockImplementationOnce(
      () =>
        new Promise<SessionOutputs>((resolve) => {
          resolveRefetch = resolve
        }),
    )

    const onValue = vi.fn<(value: SessionOutputs | null) => void>()
    act(() => {
      root!.render(createElement(OutputsHarness, { summary, onValue }))
    })
    expect(onValue).toHaveBeenLastCalledWith(firstOutputs)

    onValue.mockClear()
    act(() => {
      invalidateSessionOutputs('sess-rev')
    })
    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(onValue.mock.calls.map(([arg]) => arg)).not.toContain(null)
    expect(onValue).toHaveBeenLastCalledWith(firstOutputs)

    const updatedOutputs = makeOutputs({ reply: 'Refetched after dismiss' })
    await flushAsyncAct(() => resolveRefetch(updatedOutputs))
    expect(onValue).toHaveBeenLastCalledWith(updatedOutputs)
  })

  it('never leaks outputs when switching sessionId, when summary becomes null/undefined, or after clearSessionOutputsCache', async () => {
    const sess1Outputs = makeOutputs({ reply: 'Session 1' })
    let resolveSess2!: (value: SessionOutputs) => void
    let resolveReload!: (value: SessionOutputs) => void
    hostMock
      .mockResolvedValueOnce(sess1Outputs)
      .mockImplementationOnce(
        () =>
          new Promise<SessionOutputs>((resolve) => {
            resolveSess2 = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<SessionOutputs>((resolve) => {
            resolveReload = resolve
          }),
      )

    const onValue = vi.fn<(value: SessionOutputs | null) => void>()
    const s1 = makeSummary({ id: 'sess-a', updatedAt: 100 })
    const s2 = makeSummary({ id: 'sess-b', updatedAt: 100 })
    await flushAsyncAct(() => {
      root!.render(createElement(OutputsHarness, { summary: s1, onValue }))
    })
    expect(onValue).toHaveBeenLastCalledWith(sess1Outputs)

    // Switching to an uncached session must immediately return null rather than sess-a's outputs.
    act(() => {
      root!.render(createElement(OutputsHarness, { summary: s2, onValue }))
    })
    expect(onValue).toHaveBeenLastCalledWith(null)

    const sess2Outputs = makeOutputs({ reply: 'Session 2' })
    await flushAsyncAct(() => resolveSess2(sess2Outputs))
    expect(onValue).toHaveBeenLastCalledWith(sess2Outputs)

    // Clearing summary to null / undefined returns null.
    act(() => {
      root!.render(createElement(OutputsHarness, { summary: null, onValue }))
    })
    expect(onValue).toHaveBeenLastCalledWith(null)
    act(() => {
      root!.render(createElement(OutputsHarness, { summary: undefined, onValue }))
    })
    expect(onValue).toHaveBeenLastCalledWith(null)

    // Returning to sess-a reads its cached outputs synchronously.
    act(() => {
      root!.render(createElement(OutputsHarness, { summary: s1, onValue }))
    })
    expect(onValue).toHaveBeenLastCalledWith(sess1Outputs)

    // Clearing the global cache (e.g. account switch) drops stale data immediately and refetches.
    act(() => {
      clearSessionOutputsCache()
    })
    expect(onValue).toHaveBeenLastCalledWith(null)
    expect(hostMock).toHaveBeenCalledTimes(3)

    const reloaded = makeOutputs({ reply: 'New account' })
    await flushAsyncAct(() => resolveReload(reloaded))
    expect(onValue).toHaveBeenLastCalledWith(reloaded)
  })

  it('preserves previous same-session outputs if a background revalidation fails', async () => {
    const firstOutputs = makeOutputs({ reply: 'Stable' })
    hostMock.mockResolvedValueOnce(firstOutputs).mockRejectedValueOnce(new Error('transient error'))

    const onValue = vi.fn<(value: SessionOutputs | null) => void>()
    await flushAsyncAct(() => {
      root!.render(
        createElement(OutputsHarness, {
          summary: makeSummary({ id: 'sess-err', updatedAt: 100 }),
          onValue,
        }),
      )
    })
    expect(onValue).toHaveBeenLastCalledWith(firstOutputs)

    await flushAsyncAct(() => {
      root!.render(
        createElement(OutputsHarness, {
          summary: makeSummary({ id: 'sess-err', updatedAt: 200 }),
          onValue,
        }),
      )
    })
    expect(onValue).toHaveBeenLastCalledWith(firstOutputs)
  })
})
