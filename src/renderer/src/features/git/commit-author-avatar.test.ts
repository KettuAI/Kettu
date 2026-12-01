import { createHash } from 'node:crypto'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearCommitAuthorAvatarCache,
  extractAuthorInitials,
  pickAuthorPalette,
  resolveCommitAuthorAvatar,
  resolveCommitAuthorAvatarUrl,
} from './commit-author-avatar'
import { CommitAuthorAvatar } from './commit-author-avatar-view'

interface FakeEvent {
  type: string
  target: FakeNode
  currentTarget: FakeNode | null
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  stopPropagation(): void
  preventDefault(): void
}

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  attributes: Map<string, string>
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
  dispatchEvent(event: FakeEvent): boolean
  readonly firstChild: FakeNode | null
  readonly lastChild: FakeNode | null
  textContent: string
  [key: string]: unknown
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  documentElement: FakeNode
  body: FakeNode
  defaultView: FakeWindow
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string }
  kettu?: { avatars?: { load: (url: string) => Promise<string | null> } }
  HTMLElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

function createFakeDom(loadAvatar?: (url: string) => Promise<string | null>): {
  window: FakeWindow
  document: FakeDocument
  container: FakeNode
} {
  const makeNode = (
    nodeType: number,
    nodeName: string,
    owner: FakeDocument | null,
    tagName?: string,
    namespaceURI?: string,
  ): FakeNode => {
    const childNodes: FakeNode[] = []
    const attributes = new Map<string, string>()
    const listeners = new Map<string, Set<(event: FakeEvent) => void>>()
    const node: FakeNode = {
      nodeType,
      nodeName,
      ...(tagName ? { tagName } : {}),
      ...(namespaceURI ? { namespaceURI } : {}),
      childNodes,
      parentNode: null,
      ownerDocument: owner,
      style: {},
      attributes,
      listeners,
      setAttribute(name, value) {
        attributes.set(name, String(value))
      },
      removeAttribute(name) {
        attributes.delete(name)
      },
      getAttribute(name) {
        return attributes.get(name) ?? null
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = node
        childNodes.push(child)
        return child
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = node
        if (!ref) {
          childNodes.push(child)
          return child
        }
        const idx = childNodes.indexOf(ref)
        if (idx >= 0) childNodes.splice(idx, 0, child)
        else childNodes.push(child)
        return child
      },
      removeChild(child) {
        const idx = childNodes.indexOf(child)
        if (idx >= 0) {
          childNodes.splice(idx, 1)
          child.parentNode = null
        }
        return child
      },
      addEventListener(type, fn) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent(event) {
        let current: FakeNode | null = node
        while (current) {
          event.currentTarget = current
          const fns = current.listeners.get(event.type)
          if (fns) {
            for (const fn of [...fns]) fn(event)
          }
          if (event.propagationStopped || !event.bubbles) break
          current = current.parentNode
        }
        return !event.defaultPrevented
      },
      get firstChild() {
        return childNodes[0] ?? null
      },
      get lastChild() {
        return childNodes[childNodes.length - 1] ?? null
      },
      get textContent(): string {
        if (nodeType === 3) return node.nodeValue ?? ''
        return childNodes.map((c) => c.textContent).join('')
      },
      set textContent(value: string) {
        if (nodeType === 3) {
          node.nodeValue = value
          return
        }
        for (const c of childNodes) c.parentNode = null
        childNodes.length = 0
        if (value) {
          const text = owner!.createTextNode(value)
          text.parentNode = node
          childNodes.push(text)
        }
      },
    }
    return node
  }

  const docListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  const fakeDoc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    defaultView: null as unknown as FakeWindow,
    listeners: docListeners,
    createElement(tag) {
      return makeNode(
        1,
        tag.toUpperCase(),
        fakeDoc,
        tag.toUpperCase(),
        'http://www.w3.org/1999/xhtml',
      )
    },
    createElementNS(ns, tag) {
      return makeNode(1, tag, fakeDoc, tag, ns)
    },
    createTextNode(text) {
      const t = makeNode(3, '#text', fakeDoc)
      t.nodeValue = text
      return t
    },
    createComment(text) {
      const c = makeNode(8, '#comment', fakeDoc)
      c.nodeValue = text
      return c
    },
    addEventListener(type, fn) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
  }

  const fakeWin: FakeWindow = {
    document: fakeDoc,
    navigator: { userAgent: 'vitest-node' },
    ...(loadAvatar ? { kettu: { avatars: { load: loadAvatar } } } : {}),
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    addEventListener() {},
    removeEventListener() {},
  }
  fakeDoc.defaultView = fakeWin
  fakeDoc.documentElement = fakeDoc.createElement('html')
  fakeDoc.body = fakeDoc.createElement('body')
  fakeDoc.documentElement.appendChild(fakeDoc.body)
  const container = fakeDoc.createElement('div')
  fakeDoc.body.appendChild(container)
  return { window: fakeWin, document: fakeDoc, container }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return out
}

function findOne(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode | null {
  return findAll(root, predicate)[0] ?? null
}

function fireError(node: FakeNode): void {
  const event: FakeEvent = {
    type: 'error',
    target: node,
    currentTarget: null,
    bubbles: false,
    cancelable: false,
    defaultPrevented: false,
    propagationStopped: false,
    stopPropagation() {
      event.propagationStopped = true
    },
    preventDefault() {
      event.defaultPrevented = true
    },
  }
  flushSync(() => {
    node.dispatchEvent(event)
  })
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe('resolveCommitAuthorAvatarUrl', () => {
  it('resolves numeric-id GitHub noreply addresses to avatars.githubusercontent.com', () => {
    expect(resolveCommitAuthorAvatar('583231+octocat@users.noreply.github.com')).toEqual({
      cacheKey: 'https://avatars.githubusercontent.com/u/583231?s=40',
      url: 'https://avatars.githubusercontent.com/u/583231?s=40',
      kind: 'github-id',
    })
    expect(
      resolveCommitAuthorAvatarUrl('  49699333+dependabot[bot]@Users.NoReply.GitHub.COM  '),
    ).toBe('https://avatars.githubusercontent.com/u/49699333?s=40')
  })

  it('resolves legacy username GitHub noreply addresses to github.com PNG URLs', () => {
    expect(resolveCommitAuthorAvatar('OctoCat@users.noreply.github.com')).toEqual({
      cacheKey: 'https://github.com/octocat.png?size=40',
      url: 'https://github.com/octocat.png?size=40',
      kind: 'github-username',
    })
    expect(resolveCommitAuthorAvatarUrl('a@users.noreply.github.com')).toBe(
      'https://github.com/a.png?size=40',
    )
  })

  it('rejects malformed GitHub noreply addresses without leaking them to Gravatar', () => {
    expect(resolveCommitAuthorAvatarUrl('bad/name@users.noreply.github.com')).toBeNull()
    expect(resolveCommitAuthorAvatarUrl('-bad@users.noreply.github.com')).toBeNull()
    expect(resolveCommitAuthorAvatarUrl('0+zero@users.noreply.github.com')).toBeNull()
  })

  it('resolves standard emails to deterministic Gravatar SHA-256 URLs with d=404', () => {
    const expectedHash = createHash('sha256').update('alice@example.com').digest('hex')
    expect(resolveCommitAuthorAvatar('  Alice@Example.COM ')).toEqual({
      cacheKey: `https://www.gravatar.com/avatar/${expectedHash}?s=40&d=404`,
      url: `https://www.gravatar.com/avatar/${expectedHash}?s=40&d=404`,
      kind: 'gravatar',
    })
  })

  it('returns null for empty or non-routable emails', () => {
    expect(resolveCommitAuthorAvatarUrl('')).toBeNull()
    expect(resolveCommitAuthorAvatarUrl('   ')).toBeNull()
    expect(resolveCommitAuthorAvatarUrl(null)).toBeNull()
    expect(resolveCommitAuthorAvatarUrl('not-an-email')).toBeNull()
    expect(resolveCommitAuthorAvatarUrl('root@localhost')).toBeNull()
  })
})

describe('extractAuthorInitials', () => {
  it('extracts two-letter initials from multi-word and delimited ASCII names', () => {
    expect(extractAuthorInitials('Alice Smith')).toBe('AS')
    expect(extractAuthorInitials('John Ronald Reuel Tolkien')).toBe('JT')
    expect(extractAuthorInitials('john.doe')).toBe('JD')
    expect(extractAuthorInitials('mary-jane')).toBe('MJ')
    expect(extractAuthorInitials('ada_lovelace')).toBe('AL')
  })

  it('extracts a single uppercase initial from single-word ASCII and bot names', () => {
    expect(extractAuthorInitials('Alice')).toBe('A')
    expect(extractAuthorInitials('octocat')).toBe('O')
    expect(extractAuthorInitials('x')).toBe('X')
    expect(extractAuthorInitials('dependabot[bot]')).toBe('D')
  })

  it('extracts the leading character cleanly for CJK names', () => {
    // Han characters (U+5F20 U+4E09)
    expect(extractAuthorInitials('\u5f20\u4e09')).toBe('\u5f20')
    // Space-separated CJK name (U+4F50 U+85E4 + space + U+5065)
    expect(extractAuthorInitials('\u4f50\u85e4 \u5065')).toBe('\u4f50')
    // Hangul name (U+AE40 U+CCA0 U+C218)
    expect(extractAuthorInitials('\uae40\ucca0\uc218')).toBe('\uae40')
    // Hiragana name (U+3055 U+304F U+3089)
    expect(extractAuthorInitials('\u3055\u304f\u3089')).toBe('\u3055')
  })

  it('falls back to email local part or question mark when name is empty', () => {
    expect(extractAuthorInitials('', 'alice.smith@example.com')).toBe('AS')
    expect(extractAuthorInitials('   ', '583231+octocat@users.noreply.github.com')).toBe('O')
    expect(extractAuthorInitials('', '')).toBe('?')
    expect(extractAuthorInitials(null, null)).toBe('?')
  })
})

describe('pickAuthorPalette', () => {
  it('returns deterministic semantic CSS token pairs with no raw color literals', () => {
    const a1 = pickAuthorPalette('Alice', 'Alice@Example.com')
    const a2 = pickAuthorPalette('Alice', 'alice@example.com')
    expect(a1).toEqual(a2)
    expect(a1.backgroundColor).toMatch(/^var\(--bot-avatar-[a-z]+-bg\)$/)
    expect(a1.color).toMatch(/^var\(--bot-avatar-[a-z]+-fg\)$/)
  })
})

describe('CommitAuthorAvatar component', () => {
  let root: Root | null = null
  let container: FakeNode
  let prevGlobals: Record<string, unknown>
  let loadAvatarMock: ReturnType<typeof vi.fn<(url: string) => Promise<string | null>>>

  const SAMPLE_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

  function setupDom(withAvatarsBridge = true): void {
    const dom = createFakeDom(withAvatarsBridge ? loadAvatarMock : undefined)
    container = dom.container
    const g = globalThis as unknown as Record<string, unknown>
    prevGlobals = {
      window: g.window,
      document: g.document,
      HTMLElement: g.HTMLElement,
      SVGElement: g.SVGElement,
      Element: g.Element,
      Node: g.Node,
      Document: g.Document,
    }
    Object.assign(g, {
      window: dom.window,
      document: dom.document,
      HTMLElement: dom.window.HTMLElement,
      SVGElement: dom.window.SVGElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      Document: dom.window.Document,
    })
  }

  beforeEach(() => {
    clearCommitAuthorAvatarCache()
    loadAvatarMock = vi.fn<(url: string) => Promise<string | null>>()
    setupDom(true)
  })

  afterEach(async () => {
    if (root) {
      flushSync(() => root!.unmount())
      root = null
    }
    await new Promise((resolve) => setImmediate(resolve))
    const g = globalThis as unknown as Record<string, unknown>
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
  })

  it('shows initials immediately, loads avatar once across duplicates, and falls back on img error without layout jump', async () => {
    let resolveLoad!: (value: string | null) => void
    loadAvatarMock.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveLoad = resolve
        }),
    )

    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(
        createElement(
          'div',
          null,
          createElement(CommitAuthorAvatar, {
            name: 'Alice Smith',
            email: '583231+octocat@users.noreply.github.com',
            size: 18,
          }),
          createElement(CommitAuthorAvatar, {
            name: 'Alice Smith',
            email: '583231+octocat@users.noreply.github.com',
            size: 18,
          }),
        ),
      )
    })

    // While loading, both avatars render crisp initials with fixed 18px box classes.
    const boxesBefore = findAll(container, (n) => n.getAttribute('data-author-avatar') !== null)
    expect(boxesBefore).toHaveLength(2)
    expect(boxesBefore[0]!.getAttribute('data-avatar-state')).toBe('initials')
    expect(boxesBefore[0]!.textContent).toBe('AS')
    const classWhileLoading = boxesBefore[0]!.getAttribute('class')
    expect(classWhileLoading).toContain('size-4.5')
    expect(classWhileLoading).toContain('shrink-0')
    expect(findOne(container, (n) => n.tagName === 'IMG')).toBeNull()

    // Deduplicated across both identical rows.
    expect(loadAvatarMock).toHaveBeenCalledTimes(1)
    expect(loadAvatarMock).toHaveBeenCalledWith(
      'https://avatars.githubusercontent.com/u/583231?s=40',
    )

    // Resolve image load -> transitions to image with the same fixed box size classes.
    resolveLoad(SAMPLE_DATA_URL)
    await flushMicrotasks()

    const boxesLoaded = findAll(container, (n) => n.getAttribute('data-author-avatar') !== null)
    expect(boxesLoaded[0]!.getAttribute('data-avatar-state')).toBe('image')
    expect(boxesLoaded[1]!.getAttribute('data-avatar-state')).toBe('image')
    expect(boxesLoaded[0]!.getAttribute('class')).toContain('size-4.5')
    const img = findOne(boxesLoaded[0]!, (n) => n.tagName === 'IMG')
    expect(img?.getAttribute('src')).toBe(SAMPLE_DATA_URL)

    // Trigger img error -> falls back cleanly to initials without changing box dimensions.
    fireError(img!)
    await flushMicrotasks()

    const boxesAfterError = findAll(container, (n) => n.getAttribute('data-author-avatar') !== null)
    expect(boxesAfterError[0]!.getAttribute('data-avatar-state')).toBe('initials')
    expect(boxesAfterError[1]!.getAttribute('data-avatar-state')).toBe('initials')
    expect(boxesAfterError[0]!.textContent).toBe('AS')
    expect(boxesAfterError[0]!.getAttribute('class')).toBe(classWhileLoading)
    expect(findOne(container, (n) => n.tagName === 'IMG')).toBeNull()
  })

  it('stays on initials badge when offline or 404 returns null', async () => {
    loadAvatarMock.mockResolvedValue(null)

    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(
        createElement(CommitAuthorAvatar, {
          name: 'Bob Builder',
          email: 'bob@example.com',
          size: 20,
        }),
      )
    })
    await flushMicrotasks()

    const box = findOne(container, (n) => n.getAttribute('data-author-avatar') !== null)
    expect(box?.getAttribute('data-avatar-state')).toBe('initials')
    expect(box?.getAttribute('class')).toContain('size-5')
    expect(box?.textContent).toBe('BB')
    expect(findOne(container, (n) => n.tagName === 'IMG')).toBeNull()
  })

  it('renders initials safely when window.kettu.avatars bridge is absent', async () => {
    const g = globalThis as unknown as Record<string, unknown>
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
    setupDom(false)

    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(
        createElement(CommitAuthorAvatar, {
          name: '\u5f20\u4e09',
          email: 'zhangsan@example.com',
        }),
      )
    })
    await flushMicrotasks()

    const box = findOne(container, (n) => n.getAttribute('data-author-avatar') !== null)
    expect(box?.getAttribute('data-avatar-state')).toBe('initials')
    expect(box?.textContent).toBe('\u5f20')
  })
})
