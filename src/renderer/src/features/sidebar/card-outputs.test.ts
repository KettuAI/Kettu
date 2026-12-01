import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { SessionOutputs, SessionSummary } from '@shared/agent-host'
import type { ArtifactSummary } from '@shared/artifacts'

const artifactListShownMock = vi.fn()
const learnArtifactHostMock = vi.fn()

const mockArtifactsStore = create<{
  list: ArtifactSummary[] | null
  deleted: ArtifactSummary[] | null
  hostsRead: readonly string[]
}>(() => ({
  list: [],
  deleted: [],
  hostsRead: [],
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/features/artifacts/artifact-card.css', () => ({}))
vi.mock('@renderer/features/artifacts/kinds', () => ({ KIND_ICON: {} }))
vi.mock('@renderer/features/artifacts/model', () => ({ artifactKind: () => null }))
vi.mock('@renderer/features/artifacts/sketch', () => ({ KindSketch: () => null }))
vi.mock('@renderer/features/artifacts/thumbnails', () => ({
  useThumbnail: () => ({ state: 'loading' }),
}))
vi.mock('@renderer/features/git/gh-reference', () => ({ ReferenceIcon: () => null }))
vi.mock('@renderer/features/git/gh-reference-data', () => ({
  referenceTitleOf: () => '',
  useReferenceData: () => ({ data: null }),
}))
vi.mock('@renderer/features/session/open-link', () => ({
  sessionLinkProps: (url: string) => ({ href: url }),
}))
vi.mock('@renderer/features/shell/glyph', () => ({ Glyph: () => null }))
vi.mock('@renderer/lib/host', () => ({
  learnArtifactHost: (...args: unknown[]) => learnArtifactHostMock(...args),
}))
vi.mock('@renderer/lib/use-now', () => ({ useNow: () => 0 }))
vi.mock('@renderer/stores/artifacts', () => ({
  artifactListShown: (...args: unknown[]) => artifactListShownMock(...args),
  artifactStanding: () => 'live',
  useArtifactsStore: mockArtifactsStore,
}))
vi.mock('@renderer/stores/board', () => ({ openBoardSection: vi.fn() }))
vi.mock('@renderer/stores/git', () => ({ loadReference: vi.fn() }))
vi.mock('@renderer/stores/sessions', () => ({ hostOfSession: () => null }))
vi.mock('@renderer/stores/view', () => ({ openArtifact: vi.fn() }))

class FakeNode {}
class FakeElement extends FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  ownerDocument: FakeDocument | null
  parentNode: FakeElement | null = null
  childNodes: FakeElement[] = []
  attributes = new Map<string, string>()

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeName = name
    this.nodeType = nodeType
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v))
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k)
  }
  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    child.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }
  removeChild(child: FakeElement): FakeElement {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  get firstChild(): FakeElement | null {
    return this.childNodes[0] ?? null
  }
  get textContent(): string {
    return this.nodeType === 3
      ? (this.nodeValue ?? '')
      : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(value: string) {
    this.childNodes = []
    if (value && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(value))
    }
  }
}

interface FakeDocument {
  nodeType: 9
  nodeName: '#document'
  documentElement: FakeElement
  body: FakeElement
  defaultView: unknown
  createElement(tag: string): FakeElement
  createElementNS(ns: string, tag: string): FakeElement
  createTextNode(text: string): FakeElement
  createComment(text: string): FakeElement
  addEventListener(): void
  removeEventListener(): void
}

function setupFakeDom() {
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeElement,
    body: null as unknown as FakeElement,
    defaultView: null,
    createElement: (tag) => new FakeElement(tag, 1, doc),
    createElementNS: (ns, tag) => {
      const el = new FakeElement(tag, 1, doc)
      el.namespaceURI = ns
      return el
    },
    createTextNode: (text) => {
      const el = new FakeElement('#text', 3, doc)
      el.nodeValue = text
      return el
    },
    createComment: (text) => {
      const el = new FakeElement('#comment', 8, doc)
      el.nodeValue = text
      return el
    },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.documentElement = doc.createElement('html')
  doc.body = doc.createElement('body')
  doc.documentElement.appendChild(doc.body)
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElement,
    SVGElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    Document: Object,
    HTMLIFrameElement: FakeElement,
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('Node', FakeNode)
  vi.stubGlobal('Element', FakeElement)
  vi.stubGlobal('HTMLElement', FakeElement)
  vi.stubGlobal('HTMLIFrameElement', FakeElement)
  return { container }
}

const SUMMARY = {
  id: 'sess-1',
  agentId: 'claude-code',
  projectPath: '/tmp/project',
  title: 'Test',
  status: 'ready',
  createdAt: 1,
  updatedAt: 2,
  parentId: null,
  origin: 'user',
  archivedAt: null,
  pinnedAt: null,
  attention: null,
  pr: null,
  prs: [],
} as unknown as SessionSummary

let root: Root | null = null

beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  artifactListShownMock.mockReset()
  learnArtifactHostMock.mockReset()
})

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  vi.unstubAllGlobals()
})

describe('CardOutputs artifact list subscription gating (#3498)', () => {
  it('skips artifactListShown when outputs have no artifacts and subscribes only when artifacts exist', async () => {
    const { container } = setupFakeDom()
    const { CardOutputs } = await import('./card-outputs')
    root = createRoot(container as unknown as Element)

    const replyOnly: SessionOutputs = {
      artifacts: [],
      references: [],
      reply: 'Finished refactoring.',
      turnMs: 800,
    }
    act(() => {
      root!.render(createElement(CardOutputs, { summary: SUMMARY, outputs: replyOnly }))
    })
    expect(artifactListShownMock).not.toHaveBeenCalled()

    const withArtifact: SessionOutputs = {
      artifacts: [{ id: 'art_1', title: 'Design Spec' }],
      references: [],
      reply: 'Created spec.',
      turnMs: 1200,
    }
    act(() => {
      root!.render(createElement(CardOutputs, { summary: SUMMARY, outputs: withArtifact }))
    })
    expect(artifactListShownMock).toHaveBeenCalledTimes(1)
    expect(artifactListShownMock).toHaveBeenCalledWith(true)

    act(() => {
      root!.unmount()
      root = null
    })
    expect(artifactListShownMock).toHaveBeenCalledTimes(2)
    expect(artifactListShownMock).toHaveBeenLastCalledWith(false)
  })
})
