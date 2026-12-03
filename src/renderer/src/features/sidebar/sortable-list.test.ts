import { StrictMode, act, createElement, useEffect, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DragDropProvider, useDragDropManager, type DragDropManager } from '@dnd-kit/react'
import { isSortable } from '@dnd-kit/react/sortable'
import { useSessionDragSource } from '@renderer/features/split/session-drag-model'
import { SortableGroup, SortableList } from './sortable-list'

interface ListenerOptions {
  capture?: boolean
  signal?: AbortSignal
}

class FakeNodeBase {
  readonly nodeType: number
  readonly nodeName: string
  readonly tagName: string
  namespaceURI = 'http://www.w3.org/1999/xhtml'
  parentNode: FakeDomNode | null = null
  childNodes: FakeDomNode[] = []
  nodeValue: string | null = null
  ownerDocument: FakeDocument | null
  readonly style: Record<string, unknown> & {
    getPropertyValue: (name: string) => string
    setProperty: (name: string, value: string) => void
    removeProperty: (name: string) => void
  }

  constructor(tag: string, nodeType: number, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType
    this.nodeName = nodeType === 1 ? tag.toUpperCase() : tag
    this.tagName = this.nodeName
    this.ownerDocument = ownerDocument
    const styleProps: Record<string, string> = {}
    this.style = Object.assign(styleProps, {
      getPropertyValue(name: string) {
        return styleProps[name] ?? ''
      },
      setProperty(name: string, value: string) {
        styleProps[name] = value
      },
      removeProperty(name: string) {
        delete styleProps[name]
      },
    })
  }
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase {}
class FakeShadowRoot {}
class FakeKeyboardEvent {}
class FakePointerEvent {
  readonly type: string
  readonly pointerType: string
  readonly pointerId: number
  readonly isPrimary: boolean
  readonly button: number
  readonly clientX: number
  readonly clientY: number
  readonly target: FakeDomNode
  currentTarget: unknown
  defaultPrevented = false
  propagationStopped = false

  constructor(
    type: string,
    target: FakeDomNode,
    init: { clientX?: number; clientY?: number; pointerType?: string } = {},
  ) {
    this.type = type
    this.target = target
    this.currentTarget = target
    this.pointerType = init.pointerType ?? 'mouse'
    this.pointerId = 1
    this.isPrimary = true
    this.button = 0
    this.clientX = init.clientX ?? 0
    this.clientY = init.clientY ?? 0
  }

  preventDefault(): void {
    this.defaultPrevented = true
  }

  stopPropagation(): void {
    this.propagationStopped = true
  }
}

class FakeDomNode extends FakeElementBase {
  readonly attrs = new Map<string, string>()
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  readonly captureListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  rect = { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 }

  get parentElement(): FakeDomNode | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null
  }
  get isConnected(): boolean {
    if (this.ownerDocument && this === this.ownerDocument.documentElement) return true
    for (let cur = this.parentNode; cur; cur = cur.parentNode) {
      if (this.ownerDocument && cur === this.ownerDocument.documentElement) return true
    }
    return false
  }
  get className(): string {
    return this.attrs.get('class') ?? ''
  }
  set className(value: string) {
    this.attrs.set('class', value)
  }
  get id(): string {
    return this.attrs.get('id') ?? ''
  }
  set id(value: string) {
    this.attrs.set('id', value)
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }
  append(...nodes: FakeDomNode[]): void {
    for (const node of nodes) this.appendChild(node)
  }
  prepend(...nodes: FakeDomNode[]): void {
    for (let i = nodes.length - 1; i >= 0; i--) {
      this.insertBefore(nodes[i]!, this.firstChild)
    }
  }
  insertAdjacentElement(position: 'beforebegin' | 'afterend', element: FakeDomNode): FakeDomNode {
    const parent = this.parentNode
    if (!parent) return element
    if (position === 'beforebegin') return parent.insertBefore(element, this)
    const idx = parent.childNodes.indexOf(this)
    const next = idx >= 0 ? (parent.childNodes[idx + 1] ?? null) : null
    return parent.insertBefore(element, next)
  }
  replaceWith(other: FakeDomNode): void {
    const parent = this.parentNode
    if (!parent) return
    parent.insertBefore(other, this)
    parent.removeChild(this)
  }
  cloneNode(): FakeDomNode {
    return new FakeDomNode(this.tagName.toLowerCase(), this.nodeType, this.ownerDocument)
  }
  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: FakeDomNode, before: FakeDomNode | null): FakeDomNode {
    if (!before) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(before)
    child.parentNode = this
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }
  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }
  remove(): void {
    this.parentNode?.removeChild(this)
  }
  addEventListener(
    type: string,
    fn: (...args: unknown[]) => void,
    options?: boolean | ListenerOptions,
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const signal = typeof options === 'object' ? options?.signal : undefined
    if (signal?.aborted) return
    const map = capture ? this.captureListeners : this.listeners
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(fn)
    signal?.addEventListener('abort', () => this.removeEventListener(type, fn, capture), {
      once: true,
    })
  }
  removeEventListener(
    type: string,
    fn: (...args: unknown[]) => void,
    options?: boolean | ListenerOptions,
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const map = capture ? this.captureListeners : this.listeners
    map.get(type)?.delete(fn)
  }
  getRootNode(): FakeDocument | FakeDomNode {
    return this.ownerDocument ?? this
  }
  getBoundingClientRect() {
    return this.rect
  }
  contains(other: FakeDomNode | null): boolean {
    for (let cur = other; cur; cur = cur.parentNode) {
      if (cur === this) return true
    }
    return false
  }
  closest(): FakeDomNode | null {
    return null
  }
  matches(): boolean {
    return false
  }
  querySelector(): FakeDomNode | null {
    return null
  }
  querySelectorAll(): FakeDomNode[] {
    return []
  }
  getAnimations(): unknown[] {
    return []
  }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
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
  nodeType: 9
  nodeName: '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  activeElement: FakeDomNode | null
  defaultView: unknown
  listeners: Map<string, Set<(...args: unknown[]) => void>>
  captureListeners: Map<string, Set<(...args: unknown[]) => void>>
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  getSelection(): null
  getAnimations(): unknown[]
  elementFromPoint(): null
  querySelectorAll(selector: string): FakeDomNode[]
  addEventListener(
    type: string,
    fn: (...args: unknown[]) => void,
    options?: boolean | ListenerOptions,
  ): void
  removeEventListener(
    type: string,
    fn: (...args: unknown[]) => void,
    options?: boolean | ListenerOptions,
  ): void
}

function createFakeDom(): { doc: FakeDocument; container: FakeDomNode } {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const captureListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const doc: FakeDocument = Object.assign(new FakeDocumentBase(), {
    nodeType: 9 as const,
    nodeName: '#document' as const,
    documentElement: null as unknown as FakeDomNode,
    head: null as unknown as FakeDomNode,
    body: null as unknown as FakeDomNode,
    activeElement: null as FakeDomNode | null,
    defaultView: null as unknown,
    listeners,
    captureListeners,
    createElement: (tag: string) => new FakeDomNode(tag, 1, doc),
    createElementNS: (ns: string, tag: string) => {
      const node = new FakeDomNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode: (text: string) => {
      const node = new FakeDomNode('#text', 3, doc)
      node.nodeValue = String(text)
      return node
    },
    createComment: (text: string) => {
      const node = new FakeDomNode('#comment', 8, doc)
      node.nodeValue = String(text)
      return node
    },
    getSelection: () => null,
    getAnimations: () => [],
    elementFromPoint: () => null,
    querySelectorAll: () => [],
    addEventListener(
      type: string,
      fn: (...args: unknown[]) => void,
      options?: boolean | ListenerOptions,
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const map = capture ? captureListeners : listeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(
      type: string,
      fn: (...args: unknown[]) => void,
      options?: boolean | ListenerOptions,
    ) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
      const map = capture ? captureListeners : listeners
      map.get(type)?.delete(fn)
    },
  })
  const html = doc.createElement('html')
  const head = doc.createElement('head')
  const body = doc.createElement('body')
  html.appendChild(head)
  html.appendChild(body)
  doc.documentElement = html
  doc.head = head
  doc.body = body
  const container = doc.createElement('div')
  body.appendChild(container)
  return { doc, container }
}

function dispatchPointer(
  target: FakeDomNode,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  coords: { clientX: number; clientY: number },
): FakePointerEvent {
  const event = new FakePointerEvent(type, target, coords)
  const doc = target.ownerDocument
  const path: FakeDomNode[] = []
  for (let cur: FakeDomNode | null = target; cur; cur = cur.parentNode) path.push(cur)

  if (doc) {
    for (const fn of [...(doc.captureListeners.get(type) ?? [])]) {
      event.currentTarget = doc
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const cur = path[i]!
    for (const fn of [...(cur.captureListeners.get(type) ?? [])]) {
      event.currentTarget = cur
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  for (let i = 0; i < path.length; i++) {
    const cur = path[i]!
    for (const fn of [...(cur.listeners.get(type) ?? [])]) {
      event.currentTarget = cur
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  if (doc) {
    for (const fn of [...(doc.listeners.get(type) ?? [])]) {
      event.currentTarget = doc
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  return event
}

function findNode(
  root: FakeDomNode,
  predicate: (node: FakeDomNode) => boolean,
): FakeDomNode | undefined {
  if (predicate(root)) return root
  for (const child of root.childNodes) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return undefined
}

function SessionRowProbe({ sessionId, label }: { sessionId: string; label: string }) {
  const drag = useSessionDragSource(sessionId)
  return createElement('button', {
    ref: drag.ref,
    type: 'button',
    'data-probe-session': label,
  })
}

function ManagerCapture({
  onManager,
  children,
}: {
  onManager: (manager: DragDropManager | null) => void
  children?: ReactNode
}) {
  const manager = useDragDropManager()
  useEffect(() => {
    onManager(manager)
  }, [manager, onManager])
  return children ?? null
}

class FakeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): unknown[] {
    return []
  }
}

let root: Root | null = null

beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const { doc, container } = createFakeDom()
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    ShadowRoot: FakeShadowRoot,
    PointerEvent: FakePointerEvent,
    KeyboardEvent: FakeKeyboardEvent,
    MutationObserver: FakeObserver,
    ResizeObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    innerWidth: 1200,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({
      transform: 'none',
      translate: 'none',
      transition: 'none',
      boxSizing: 'border-box',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      position: 'static',
      paddingBlockStart: '0px',
      paddingBlockEnd: '0px',
      paddingInlineStart: '0px',
      paddingInlineEnd: '0px',
      borderInlineStartWidth: '0px',
      borderInlineEndWidth: '0px',
      borderBlockStartWidth: '0px',
      borderBlockEndWidth: '0px',
      getPropertyValue: () => '',
    }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    },
    cancelAnimationFrame: () => undefined,
    setTimeout,
    clearTimeout,
  }
  doc.defaultView = win
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('HTMLElement', FakeElementBase)
  vi.stubGlobal('SVGElement', FakeElementBase)
  vi.stubGlobal('Element', FakeElementBase)
  vi.stubGlobal('Node', FakeNodeBase)
  vi.stubGlobal('Document', FakeDocumentBase)
  vi.stubGlobal('HTMLIFrameElement', FakeElementBase)
  vi.stubGlobal('ShadowRoot', FakeShadowRoot)
  vi.stubGlobal('PointerEvent', FakePointerEvent)
  vi.stubGlobal('KeyboardEvent', FakeKeyboardEvent)
  vi.stubGlobal('MutationObserver', FakeObserver)
  vi.stubGlobal('ResizeObserver', FakeObserver)
  vi.stubGlobal('IntersectionObserver', FakeObserver)
  vi.stubGlobal('getComputedStyle', win.getComputedStyle)
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame)
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame)
  vi.stubGlobal('navigator', win.navigator)
  root = createRoot(container as unknown as Element)
  ;(globalThis as unknown as { __testContainer: FakeDomNode }).__testContainer = container
})

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function testContainer(): FakeDomNode {
  return (globalThis as unknown as { __testContainer: FakeDomNode }).__testContainer
}

describe('SortableList drag provider isolation (#3793)', () => {
  it('keeps nested session draggables on the outer DragDropProvider across hosts, projects, No project, and Bots', () => {
    let outerManager: DragDropManager | null = null
    const onMove = vi.fn()

    act(() => {
      root!.render(
        createElement(
          DragDropProvider,
          null,
          createElement(
            ManagerCapture,
            {
              onManager: (manager) => {
                outerManager = manager
              },
            },
            createElement(SessionRowProbe, { sessionId: 'pinned-1', label: 'pinned-1' }),
            createElement(SortableList, {
              className: 'kettu-side-hosts',
              onMove,
              children: createElement(SortableGroup, {
                id: 'host:local',
                index: 0,
                disabled: false,
                as: 'section',
                label: 'Local',
                className: 'ui-as-side__group',
                children: (hostHandleRef) =>
                  createElement(
                    'div',
                    null,
                    createElement('button', {
                      ref: hostHandleRef,
                      type: 'button',
                      'data-handle': 'host:local',
                    }),
                    createElement(SessionRowProbe, {
                      sessionId: 'no-project-1',
                      label: 'no-project-1',
                    }),
                    createElement(SortableList, {
                      onMove,
                      children: createElement(SortableGroup, {
                        id: 'bot-1',
                        index: 0,
                        disabled: false,
                        children: (botHandleRef) =>
                          createElement(
                            'div',
                            null,
                            createElement('button', {
                              ref: botHandleRef,
                              type: 'button',
                              'data-handle': 'bot-1',
                            }),
                            createElement(SessionRowProbe, {
                              sessionId: 'bot-work-1',
                              label: 'bot-work-1',
                            }),
                          ),
                      }),
                    }),
                    createElement(SortableList, {
                      onMove,
                      children: [
                        createElement(SortableGroup, {
                          key: '/proj/a',
                          id: '/proj/a',
                          index: 0,
                          disabled: false,
                          children: (projHandleRef) =>
                            createElement(
                              'div',
                              null,
                              createElement('button', {
                                ref: projHandleRef,
                                type: 'button',
                                'data-handle': '/proj/a',
                              }),
                              createElement(SessionRowProbe, {
                                sessionId: 'proj-a-1',
                                label: 'proj-a-1',
                              }),
                            ),
                        }),
                        createElement(SortableGroup, {
                          key: '/proj/b',
                          id: '/proj/b',
                          index: 1,
                          disabled: false,
                          children: (projHandleRef) =>
                            createElement(
                              'div',
                              null,
                              createElement('button', {
                                ref: projHandleRef,
                                type: 'button',
                                'data-handle': '/proj/b',
                              }),
                              createElement(SessionRowProbe, {
                                sessionId: 'proj-b-1',
                                label: 'proj-b-1',
                              }),
                            ),
                        }),
                      ],
                    }),
                  ),
              }),
            }),
          ),
        ),
      )
    })

    expect(outerManager).not.toBeNull()
    const outerDraggables = Array.from(outerManager!.registry.draggables.value)
    const sessionIds = outerDraggables
      .map((draggable) => (draggable.data as { sessionId?: string }).sessionId)
      .sort()
    expect(sessionIds).toEqual(['bot-work-1', 'no-project-1', 'pinned-1', 'proj-a-1', 'proj-b-1'])

    // Sortable groups stay isolated in each SortableList's own provider, never polluting the outer one.
    expect(outerDraggables.some((draggable) => isSortable(draggable))).toBe(false)
    expect(Array.from(outerManager!.registry.droppables.value)).toHaveLength(0)

    // Each sortable handle still received its pointerdown sensor binding from its own SortableList.
    for (const handleId of ['host:local', 'bot-1', '/proj/a', '/proj/b']) {
      const handle = findNode(
        testContainer(),
        (node) => node.getAttribute('data-handle') === handleId,
      )
      expect(handle).toBeDefined()
      expect(handle!.listeners.get('pointerdown')?.size ?? 0).toBe(1)
      expect(handle!.listeners.get('keydown')?.size ?? 0).toBe(1)
    }
  })

  it('registers duplicate session rows across sidebar groups without evicting each other', () => {
    let outerManager: DragDropManager | null = null
    const renderTree = (showProjectCopy: boolean) =>
      createElement(
        DragDropProvider,
        null,
        createElement(
          ManagerCapture,
          {
            onManager: (manager) => {
              outerManager = manager
            },
          },
          createElement(SessionRowProbe, { sessionId: 'shared-1', label: 'needs-you-copy' }),
          createElement(SortableList, {
            onMove: vi.fn(),
            children: createElement(SortableGroup, {
              id: '/proj/shared',
              index: 0,
              disabled: false,
              children: (handleRef) =>
                createElement(
                  'div',
                  null,
                  createElement('button', { ref: handleRef, type: 'button' }),
                  showProjectCopy
                    ? createElement(SessionRowProbe, {
                        sessionId: 'shared-1',
                        label: 'project-copy',
                      })
                    : null,
                ),
            }),
          }),
        ),
      )

    act(() => {
      root!.render(renderTree(true))
    })

    const both = Array.from(outerManager!.registry.draggables.value).filter(
      (draggable) => (draggable.data as { sessionId?: string }).sessionId === 'shared-1',
    )
    expect(both).toHaveLength(2)
    expect(both[0]!.id).not.toBe(both[1]!.id)

    const needsYouButton = findNode(
      testContainer(),
      (node) => node.getAttribute('data-probe-session') === 'needs-you-copy',
    )
    const projectButton = findNode(
      testContainer(),
      (node) => node.getAttribute('data-probe-session') === 'project-copy',
    )
    expect(needsYouButton?.listeners.get('pointerdown')?.size ?? 0).toBe(1)
    expect(projectButton?.listeners.get('pointerdown')?.size ?? 0).toBe(1)

    // Unmounting one copy leaves the other copy registered and bound.
    act(() => {
      root!.render(renderTree(false))
    })

    const remaining = Array.from(outerManager!.registry.draggables.value).filter(
      (draggable) => (draggable.data as { sessionId?: string }).sessionId === 'shared-1',
    )
    expect(remaining).toHaveLength(1)
    expect(needsYouButton?.listeners.get('pointerdown')?.size ?? 0).toBe(1)
  })

  it('keeps sortable handle bindings intact under StrictMode and reflects disabled and prop updates', () => {
    const renderTree = (disabled: boolean, order: string[]) =>
      createElement(
        StrictMode,
        null,
        createElement(
          DragDropProvider,
          null,
          createElement(SortableList, {
            onMove: vi.fn(),
            children: order.map((id, index) =>
              createElement(SortableGroup, {
                key: id,
                id,
                index,
                disabled,
                children: (handleRef) =>
                  createElement(
                    'div',
                    null,
                    createElement('button', {
                      ref: handleRef,
                      type: 'button',
                      'data-handle': id,
                    }),
                    createElement(SessionRowProbe, {
                      sessionId: `session-${id}`,
                      label: `session-${id}`,
                    }),
                  ),
              }),
            ),
          }),
        ),
      )

    act(() => {
      root!.render(renderTree(false, ['a', 'b']))
    })

    const handleA = findNode(testContainer(), (node) => node.getAttribute('data-handle') === 'a')
    const handleB = findNode(testContainer(), (node) => node.getAttribute('data-handle') === 'b')
    expect(handleA?.listeners.get('pointerdown')?.size ?? 0).toBe(1)
    expect(handleB?.listeners.get('pointerdown')?.size ?? 0).toBe(1)
    expect(handleA?.getAttribute('aria-disabled')).toBe('false')

    act(() => {
      root!.render(renderTree(true, ['b', 'a']))
    })

    expect(handleA?.getAttribute('aria-disabled')).toBe('true')
    expect(handleB?.getAttribute('aria-disabled')).toBe('true')

    // Removing a SortableGroup cleans up its bridge and detaches its handle listeners.
    act(() => {
      root!.render(renderTree(false, ['b']))
    })
    expect(handleA?.listeners.get('pointerdown')?.size ?? 0).toBe(0)
    expect(handleB?.listeners.get('pointerdown')?.size ?? 0).toBe(1)
  })

  it('routes pointer drags from nested sessions to the outer provider and keeps sortable handle drags on the list', async () => {
    vi.useFakeTimers()
    const outerStart = vi.fn()
    const outerEnd = vi.fn()
    const onProjectMove = vi.fn()
    const onProjectPress = vi.fn()

    act(() => {
      root!.render(
        createElement(
          DragDropProvider,
          { onDragStart: outerStart, onDragEnd: outerEnd },
          createElement(SortableList, {
            onMove: vi.fn(),
            children: createElement(SortableGroup, {
              id: 'host:local',
              index: 0,
              disabled: false,
              as: 'section',
              children: (hostHandleRef) =>
                createElement(
                  'div',
                  null,
                  createElement('button', {
                    ref: hostHandleRef,
                    type: 'button',
                    'data-handle': 'host:local',
                  }),
                  createElement(SortableList, {
                    onMove: onProjectMove,
                    onPress: onProjectPress,
                    children: createElement(SortableGroup, {
                      id: '/proj/a',
                      index: 0,
                      disabled: false,
                      children: (projHandleRef) =>
                        createElement(
                          'div',
                          null,
                          createElement('button', {
                            ref: projHandleRef,
                            type: 'button',
                            'data-handle': '/proj/a',
                          }),
                          createElement(SessionRowProbe, {
                            sessionId: 'proj-a-1',
                            label: 'proj-a-1',
                          }),
                        ),
                    }),
                  }),
                ),
            }),
          }),
        ),
      )
    })

    // Dragging a session row inside nested host + project SortableLists reaches the outer provider.
    const sessionButton = findNode(
      testContainer(),
      (node) => node.getAttribute('data-probe-session') === 'proj-a-1',
    )!
    await act(async () => {
      dispatchPointer(sessionButton, 'pointerdown', { clientX: 20, clientY: 20 })
      dispatchPointer(sessionButton, 'pointermove', { clientX: 40, clientY: 20 })
      await Promise.resolve()
    })
    expect(outerStart).toHaveBeenCalledTimes(1)
    expect(
      (outerStart.mock.calls[0]?.[0]?.operation.source?.data as { sessionId?: string } | undefined)
        ?.sessionId,
    ).toBe('proj-a-1')

    await act(async () => {
      dispatchPointer(sessionButton, 'pointerup', { clientX: 40, clientY: 20 })
      await Promise.resolve()
    })
    expect(outerEnd).toHaveBeenCalledTimes(1)
    expect(onProjectPress).not.toHaveBeenCalled()
    expect(onProjectMove).not.toHaveBeenCalled()

    // Holding a project folder handle activates the SortableList's own provider, mirrors
    // data-dragging on the SortableGroup wrapper, and fires onPress on release without travel.
    const projHandle = findNode(
      testContainer(),
      (node) => node.getAttribute('data-handle') === '/proj/a',
    )!
    const projWrapper = projHandle.parentNode!.parentNode!
    expect(projWrapper.className).toBe('kettu-side-sortable')
    expect(projWrapper.getAttribute('data-dragging')).toBeNull()

    await act(async () => {
      dispatchPointer(projHandle, 'pointerdown', { clientX: 20, clientY: 10 })
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(outerStart).toHaveBeenCalledTimes(1)
    expect(projWrapper.getAttribute('data-dragging')).toBe('true')

    await act(async () => {
      dispatchPointer(projHandle, 'pointerup', { clientX: 20, clientY: 10 })
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(onProjectPress).toHaveBeenCalledWith('/proj/a')
    expect(projWrapper.getAttribute('data-dragging')).toBeNull()
    expect(outerEnd).toHaveBeenCalledTimes(1)
  })
})
