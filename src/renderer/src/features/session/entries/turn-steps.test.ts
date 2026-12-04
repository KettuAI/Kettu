import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import i18next from 'i18next'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import type { MemoryWriteEntry, ThreadEntry, ThreadState, ToolEntry } from '@shared/thread'
import { clearFindReveal, revealFindEntry, useFindStore } from '@renderer/stores/find'
import { useThreadsStore } from '@renderer/stores/threads'

const i18nState = vi.hoisted(() => ({
  language: 'en' as 'en' | 'zh-CN',
  en: null as ReturnType<typeof i18next.createInstance> | null,
  zh: null as ReturnType<typeof i18next.createInstance> | null,
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) => {
        const inst = i18nState.language === 'zh-CN' ? i18nState.zh : i18nState.en
        return inst ? String(inst.t(key as never, options as never)) : key
      },
      i18n: { language: i18nState.language },
    }),
  }
})

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-icon': '' }),
}))

vi.mock('./entry', () => ({
  Entry: ({ entryId }: { entryId: string }) =>
    createElement('div', { 'data-mock-entry': entryId }, entryId),
}))

vi.mock('./run-group', () => ({
  RunGroup: ({ entryIds }: { entryIds: string[] }) =>
    createElement('div', { 'data-mock-run': entryIds.join(',') }, entryIds.join(',')),
}))

vi.mock('./tool-call', () => ({
  StepCard: ({ entry }: { entry: ThreadEntry }) =>
    createElement('div', { 'data-mock-step': entry.id }, entry.id),
}))

interface FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  target: FakeNode | null
  currentTarget: FakeNode | null
  preventDefault(): void
}

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName: string
  ownerDocument: FakeDocument
  parentNode: FakeNode | null
  childNodes: FakeNode[]
  nodeValue: string | null
  attributes: Map<string, string>
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  style: Record<string, string>
  textContent: string
  className: string
  setAttribute(name: string, value: string): void
  setAttributeNS(ns: string | null, name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
  dispatchEvent(event: FakeEvent): boolean
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  body: FakeNode
  defaultView: unknown
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  addEventListener(): void
  removeEventListener(): void
}

function createFakeDom(): { document: FakeDocument; window: Record<string, unknown> } {
  class FakeElementStub {}

  const makeNode = (
    nodeType: number,
    nodeName: string,
    ownerDocument: FakeDocument,
    nodeValue: string | null = null,
  ): FakeNode => {
    const node: FakeNode = {
      nodeType,
      nodeName,
      tagName: nodeName,
      ownerDocument,
      parentNode: null,
      childNodes: [],
      nodeValue,
      attributes: new Map(),
      listeners: new Map(),
      style: {},
      get textContent(): string {
        if (this.nodeType === 3) return this.nodeValue ?? ''
        return this.childNodes.map((child) => child.textContent).join('')
      },
      set textContent(value: string) {
        if (this.nodeType === 3) {
          this.nodeValue = value
          return
        }
        this.childNodes = []
        if (value) this.appendChild(ownerDocument.createTextNode(value))
      },
      get className(): string {
        return this.attributes.get('class') ?? ''
      },
      set className(value: string) {
        this.attributes.set('class', value)
      },
      setAttribute(name, value) {
        this.attributes.set(name, String(value))
      },
      setAttributeNS(_ns, name, value) {
        this.attributes.set(name, String(value))
      },
      removeAttribute(name) {
        this.attributes.delete(name)
      },
      getAttribute(name) {
        return this.attributes.get(name) ?? null
      },
      hasAttribute(name) {
        return this.attributes.has(name)
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        this.childNodes.push(child)
        return child
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = this
        if (!ref) this.childNodes.push(child)
        else {
          const idx = this.childNodes.indexOf(ref)
          if (idx < 0) this.childNodes.push(child)
          else this.childNodes.splice(idx, 0, child)
        }
        return child
      },
      removeChild(child) {
        const idx = this.childNodes.indexOf(child)
        if (idx >= 0) this.childNodes.splice(idx, 1)
        child.parentNode = null
        return child
      },
      addEventListener(type, fn) {
        let set = this.listeners.get(type)
        if (!set) {
          set = new Set()
          this.listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn)
      },
      dispatchEvent(event) {
        event.target = node
        let cur: FakeNode | null = node
        while (cur) {
          event.currentTarget = cur
          for (const fn of cur.listeners.get(event.type) ?? []) fn(event)
          cur = event.bubbles ? cur.parentNode : null
        }
        return !event.defaultPrevented
      },
    }
    return node
  }

  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    body: null as unknown as FakeNode,
    defaultView: null,
    createElement(tag) {
      return makeNode(1, tag.toUpperCase(), doc)
    },
    createElementNS(_ns, tag) {
      return makeNode(1, tag, doc)
    },
    createTextNode(text) {
      return makeNode(3, '#text', doc, text)
    },
    createComment(text) {
      return makeNode(8, '#comment', doc, text)
    },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.body = makeNode(1, 'BODY', doc)
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'vitest-node' },
    innerHeight: 900,
    HTMLElement: FakeElementStub,
    Element: FakeElementStub,
    Node: FakeElementStub,
    Document: FakeElementStub,
    HTMLIFrameElement: FakeElementStub,
    kettu: { platform: 'darwin', hostPlatform: () => 'darwin' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  }
  doc.defaultView = win
  return { document: doc, window: win }
}

function findNodes(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return out
}

function clickNode(node: FakeNode): void {
  const event: FakeEvent = {
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    target: null,
    currentTarget: null,
    preventDefault() {
      this.defaultPrevented = true
    },
  }
  flushSync(() => {
    node.dispatchEvent(event)
  })
}

function tool(id: string, overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id,
    title: 'Tool',
    toolKind: 'read',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

function thought(id: string, durationMs = 4_000): Extract<ThreadEntry, { kind: 'thought' }> {
  return { kind: 'thought', id, markdown: 'Reasoning...', streaming: false, durationMs }
}

function memoryStep(id: string): MemoryWriteEntry {
  return {
    kind: 'memory',
    id,
    layer: 'project',
    action: 'remember',
    memoryId: `mem-${id}`,
    title: 'Saved note',
    status: 'written',
    undo: null,
    draft: null,
    after: null,
  }
}

function makeThreadState(entries: ThreadEntry[]): ThreadState {
  return {
    session: {} as ThreadState['session'],
    order: entries.map((e) => e.id),
    byId: Object.fromEntries(entries.map((e) => [e.id, e])),
  }
}

describe('turn-steps auto-collapse model and component (#3811)', () => {
  let model: typeof import('./turn-steps-model')
  let TurnStepsGroup: typeof import('./turn-steps-group').TurnStepsGroup
  let fakeDom: ReturnType<typeof createFakeDom>
  const roots: Root[] = []

  beforeAll(async () => {
    fakeDom = createFakeDom()
    vi.stubGlobal('window', fakeDom.window)
    vi.stubGlobal('document', fakeDom.document)
    vi.stubGlobal('HTMLElement', fakeDom.window.HTMLElement)
    vi.stubGlobal('Element', fakeDom.window.Element)
    vi.stubGlobal('Node', fakeDom.window.Node)
    vi.stubGlobal('Document', fakeDom.window.Document)

    const en = i18next.createInstance()
    await en.init({ lng: 'en', resources: { en: { translation: enSession } } })
    const zh = i18next.createInstance()
    await zh.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhSession } } })
    i18nState.en = en
    i18nState.zh = zh

    model = await import('./turn-steps-model')
    ;({ TurnStepsGroup } = await import('./turn-steps-group'))
  })

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop()!
      flushSync(() => root.unmount())
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    model.resetTurnStepsExpanded()
    useFindStore.setState({ shown: {}, asked: {}, revealed: {} })
    useThreadsStore.setState({ replicas: {} })
    i18nState.language = 'en'
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    vi.unstubAllGlobals()
  })

  it('summarizes thinking, reads, edits, duration, and stacked category icons in English and Chinese', () => {
    const entries: ThreadEntry[] = [
      thought('h1', 4_000),
      tool('r1', { toolKind: 'read', locations: [{ path: '/repo/a.ts' }] }),
      tool('r2', { toolKind: 'read', locations: [{ path: '/repo/b.ts' }] }),
      tool('r3', { toolKind: 'read', locations: [{ path: '/repo/c.ts' }] }),
      tool('r4', { toolKind: 'read', locations: [{ path: '/repo/d.ts' }] }),
      tool('e1', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: '/repo/model-picker.tsx', oldText: 'a', newText: 'b' }],
      }),
      tool('e2', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: '/repo/model-picker.test.ts', oldText: 'c', newText: 'd' }],
      }),
    ]
    const endEntry: ThreadEntry = {
      kind: 'turn_end',
      id: 'end-1',
      stopReason: 'end_turn',
      durationMs: 18_000,
    }

    const snap = model.buildTurnStepsSnapshot('s1', entries, endEntry)
    expect(snap.stepCount).toBe(6)
    expect(snap.failedCount).toBe(0)
    expect(snap.durationMs).toBe(18_000)
    expect(snap.glyphs).toHaveLength(3)
    expect(snap.parts).toEqual([
      { kind: 'thought', count: 1, durationMs: 4_000 },
      { kind: 'read', count: 4 },
      { kind: 'edit', count: 2 },
    ])

    const enLabel = model.formatTurnStepsLabel(snap, (key, opts) =>
      String(i18nState.en!.t(key as never, opts as never)),
    )
    expect(enLabel).toBe('Completed 6 steps (Thought 4s · Read 4 files · 2 edits)')

    const zhLabel = model.formatTurnStepsLabel(snap, (key, opts) =>
      String(i18nState.zh!.t(key as never, opts as never)),
    )
    expect(zhLabel).toBe('已完成 6 个步骤（思考 4s · 读 4 个文件 · 改 2 处）')

    const snapCopy = model.buildTurnStepsSnapshot('s1', entries, endEntry)
    expect(model.sameTurnStepsSnapshot(snap, snapCopy)).toBe(true)
  })

  it('counts thought-only turns, created files, memory writes, compactions, and failed tools', () => {
    const thoughtOnly = model.buildTurnStepsSnapshot('s1', [thought('h1', 3_000)])
    expect(thoughtOnly.stepCount).toBe(1)
    expect(thoughtOnly.durationMs).toBe(3_000)
    expect(
      model.formatTurnStepsLabel(thoughtOnly, (key, opts) =>
        String(i18nState.en!.t(key as never, opts as never)),
      ),
    ).toBe('Completed 1 step (Thought 3s)')

    const mixed = model.buildTurnStepsSnapshot('s1', [
      tool('c1', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: '/repo/new.ts', oldText: null, newText: 'export {}' }],
      }),
      tool('x1', { toolKind: 'execute', status: 'failed' }),
      memoryStep('m1'),
      { kind: 'compaction', id: 'p1', status: 'completed', summary: 'Compacted' },
    ])
    expect(mixed.stepCount).toBe(4)
    expect(mixed.failedCount).toBe(1)
    expect(mixed.parts).toEqual([
      { kind: 'create', count: 1 },
      { kind: 'execute', count: 1 },
      { kind: 'memory', count: 1 },
      { kind: 'compaction', count: 1 },
    ])
  })

  it('resolves default collapsed state, manual overrides, and search reveals cleanly', () => {
    expect(model.resolveTurnStepsOpen(undefined, 0, 0)).toBe(false)
    expect(model.resolveTurnStepsOpen(true, 0, 0)).toBe(true)
    expect(model.resolveTurnStepsOpen(false, 0, 0)).toBe(false)
    // A new reveal opens even when the user previously manually collapsed the turn.
    expect(model.resolveTurnStepsOpen(false, 2, 0)).toBe(true)
    // Dismissing that reveal respects subsequent manual collapse.
    expect(model.resolveTurnStepsOpen(false, 2, 2)).toBe(false)

    model.setTurnStepsExpanded('s1', 'turn_steps:h1', true)
    model.setTurnStepsExpanded('s2', 'turn_steps:h2', true)
    model.clearSessionTurnStepsExpanded('s1')
    expect(
      model.useTurnStepsExpandedStore.getState().overrides[
        model.turnStepsOverrideKey('s1', 'turn_steps:h1')
      ],
    ).toBeUndefined()
    expect(
      model.useTurnStepsExpandedStore.getState().overrides[
        model.turnStepsOverrideKey('s2', 'turn_steps:h2')
      ],
    ).toBe(true)
  })

  it('renders collapsed by default, toggles in place, preserves manual expansion across remounts, and opens on find reveal', () => {
    const entries: ThreadEntry[] = [
      thought('h1', 4_000),
      tool('r1', { toolKind: 'read', locations: [{ path: '/repo/a.ts' }] }),
      tool('e1', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'old', newText: 'new' }],
      }),
      { kind: 'turn_end', id: 'end-1', stopReason: 'end_turn', durationMs: 12_000 },
    ]
    useThreadsStore.setState({
      replicas: {
        s1: {
          state: makeThreadState(entries),
          older: null,
          loadingOlder: false,
          olderFailure: null,
          seq: 1,
        } as unknown as ReturnType<typeof useThreadsStore.getState>['replicas'][string],
      },
    })

    const container = fakeDom.document.createElement('div')
    fakeDom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    roots.push(root)

    const renderGroup = (projectPath = '/repo') => {
      flushSync(() => {
        root.render(
          createElement(TurnStepsGroup, {
            sessionId: 's1',
            itemKey: 'turn_steps:h1',
            entryIds: ['h1', 'r1', 'e1'],
            childrenItems: [
              { key: 'run:h1', type: 'run', ids: ['h1', 'r1', 'e1'], signature: 'hgt' },
            ],
            endId: 'end-1',
            projectPath,
            agentName: 'Claude',
          }),
        )
      })
    }

    renderGroup()

    const button = () =>
      findNodes(
        container,
        (node) => node.tagName === 'BUTTON' && node.className === 'ks-turn-collapse',
      )[0]!
    expect(button().getAttribute('aria-expanded')).toBe('false')
    expect(button().textContent).toContain('Completed 2 steps (Thought 4s · Read 1 file · 1 edit)')
    expect(button().textContent).toContain('12s')
    expect(button().textContent).toContain('Auto-collapsed')
    // Lazy mount: steps are not mounted while collapsed.
    expect(findNodes(container, (node) => node.hasAttribute('data-mock-step'))).toHaveLength(0)

    // User clicks to expand in place.
    clickNode(button())
    expect(button().getAttribute('aria-expanded')).toBe('true')
    expect(button().textContent).not.toContain('Auto-collapsed')
    expect(findNodes(container, (node) => node.hasAttribute('data-mock-step'))).toHaveLength(3)

    // Re-rendering does not force the manually expanded turn back to collapsed.
    renderGroup('/repo')
    expect(button().getAttribute('aria-expanded')).toBe('true')

    // Unmounting and remounting (as in virtualization) preserves the user's manual expansion.
    flushSync(() => root.unmount())
    roots.pop()
    const remountedRoot = createRoot(container as unknown as Element)
    roots.push(remountedRoot)
    flushSync(() => {
      remountedRoot.render(
        createElement(TurnStepsGroup, {
          sessionId: 's1',
          itemKey: 'turn_steps:h1',
          entryIds: ['h1', 'r1', 'e1'],
          childrenItems: [
            { key: 'run:h1', type: 'run', ids: ['h1', 'r1', 'e1'], signature: 'hgt' },
          ],
          endId: 'end-1',
          projectPath: '/repo',
          agentName: 'Claude',
        }),
      )
    })
    expect(button().getAttribute('aria-expanded')).toBe('true')

    // User manually collapses again.
    clickNode(button())
    expect(button().getAttribute('aria-expanded')).toBe('false')

    // Find-in-session reveal targeting a nested entry automatically opens the collapsed turn.
    flushSync(() => {
      revealFindEntry('s1', 'e1', ['new'])
    })
    expect(button().getAttribute('aria-expanded')).toBe('true')
    clearFindReveal('s1')
  })

  it('renders interleaved runs and intermediate narration when expanding a multi-segment turn in Chinese', () => {
    i18nState.language = 'zh-CN'
    const entries: ThreadEntry[] = [
      thought('h1', 4_000),
      tool('r1', { toolKind: 'read', locations: [{ path: '/repo/a.ts' }] }),
      {
        kind: 'agent',
        id: 'a1',
        markdown: 'Checking more files...',
        attachments: [],
        streaming: false,
      },
      tool('e1', {
        toolKind: 'edit',
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'old', newText: 'new' }],
      }),
      { kind: 'turn_end', id: 'end-2', stopReason: 'end_turn', durationMs: 18_000 },
    ]
    useThreadsStore.setState({
      replicas: {
        s2: {
          state: makeThreadState(entries),
          older: null,
          loadingOlder: false,
          olderFailure: null,
          seq: 1,
        } as unknown as ReturnType<typeof useThreadsStore.getState>['replicas'][string],
      },
    })

    const container = fakeDom.document.createElement('div')
    fakeDom.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    roots.push(root)

    flushSync(() => {
      root.render(
        createElement(TurnStepsGroup, {
          sessionId: 's2',
          itemKey: 'turn_steps:h1',
          entryIds: ['h1', 'r1', 'a1', 'e1'],
          childrenItems: [
            { key: 'run:h1', type: 'run', ids: ['h1', 'r1'], signature: 'hg' },
            { key: 'a1', type: 'entry', id: 'a1', char: 'a' },
            { key: 'run:e1', type: 'run', ids: ['e1'], signature: 't' },
          ],
          endId: 'end-2',
          projectPath: '/repo',
          agentName: 'Claude',
        }),
      )
    })

    const btn = findNodes(
      container,
      (node) => node.tagName === 'BUTTON' && node.className === 'ks-turn-collapse',
    )[0]!
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(btn.textContent).toContain('已完成 2 个步骤（思考 4s · 读 1 个文件 · 改 1 处）')
    expect(btn.textContent).toContain('18s')
    expect(btn.textContent).toContain('自动折叠')

    clickNode(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(findNodes(container, (node) => node.hasAttribute('data-mock-run'))).toHaveLength(2)
    expect(findNodes(container, (node) => node.hasAttribute('data-mock-entry'))).toHaveLength(1)
  })

  it('keeps en and zh-CN turnCollapse locale keys synchronized', () => {
    const baseKeys = (obj: Record<string, string>) =>
      [
        ...new Set(Object.keys(obj).map((k) => k.replace(/_(zero|one|two|few|many|other)$/, ''))),
      ].sort()
    expect(baseKeys(zhSession.turnCollapse)).toEqual(baseKeys(enSession.turnCollapse))
  })
})
