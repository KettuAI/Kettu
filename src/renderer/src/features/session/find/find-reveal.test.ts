import { createElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolEntry } from '@shared/thread'

const clampForceNonces: number[] = []

const { mockI18nReady } = vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        addEventListener() {},
        removeEventListener() {},
        clearTimeout: globalThis.clearTimeout,
        setTimeout: globalThis.setTimeout,
      },
    })
  }
  return { mockI18nReady: true }
})

void mockI18nReady

vi.mock('../clamp', () => ({
  Clamp: ({ children, forceOpenNonce = 0 }: { children: ReactNode; forceOpenNonce?: number }) => {
    clampForceNonces.push(forceOpenNonce)
    return createElement(
      'div',
      { 'data-clamp': '', 'data-force-open': String(forceOpenNonce) },
      children,
    )
  },
}))

vi.mock('../markdown', () => ({
  Markdown: ({ markdown }: { markdown: string }) =>
    createElement('div', { 'data-markdown': '' }, markdown),
}))

vi.mock('../entries/use-answering', () => ({
  useAnswering: () => ({ answering: null, error: null, away: false, send: async () => true }),
}))

vi.mock('@renderer/components/affect/approval-card', () => ({
  ApprovalCard: ({ preview }: { preview?: ReactNode }) =>
    createElement('div', { 'data-approval-card': '' }, preview),
}))

vi.mock('@renderer/components/affect/segmented-control', () => ({
  SegmentedControl: ({ value }: { value: string }) =>
    createElement('div', { 'data-segment-value': value }),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span'),
}))

import { clearFindReveal, revealFindEntry, useFindStore } from '@renderer/stores/find'
import { PlanCard, PlanSettled } from '../entries/plan-card'
import { useAutoExpand } from '../entries/use-opened'

interface FakeEvent {
  type: string
  target: FakeNode | null
  currentTarget: FakeNode | null
  bubbles: boolean
  defaultPrevented: boolean
  preventDefault(): void
  stopPropagation(): void
}

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  nodeValue?: string
  textContent: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  dataset: Record<string, string>
  attributes: Map<string, string>
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  setAttribute(name: string, value: string): void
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
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  addEventListener(): void
  removeEventListener(): void
}

class FakeElementStub {}

function makeFakeDom() {
  const makeNode = (
    nodeType: number,
    nodeName: string,
    ownerDocument: FakeDocument | null,
    text?: string,
  ): FakeNode => {
    const node: FakeNode = {
      nodeType,
      nodeName,
      ...(nodeType === 1 ? { tagName: nodeName } : {}),
      ...(text !== undefined ? { nodeValue: text } : {}),
      get textContent() {
        if (this.nodeType === 3) return this.nodeValue ?? ''
        return this.childNodes.map((child) => child.textContent).join('')
      },
      set textContent(value: string) {
        if (this.nodeType === 3) {
          this.nodeValue = value
          return
        }
        for (const child of this.childNodes) child.parentNode = null
        this.childNodes = []
        if (value !== '') {
          const textNode = makeNode(3, '#text', this.ownerDocument, value)
          textNode.parentNode = this
          this.childNodes.push(textNode)
        }
      },
      childNodes: [],
      parentNode: null,
      ownerDocument,
      style: {},
      dataset: {},
      attributes: new Map(),
      listeners: new Map(),
      setAttribute(name, value) {
        this.attributes.set(name, value)
        if (name.startsWith('data-')) {
          const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          this.dataset[camel] = value
        }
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
  const win = {
    document: doc,
    navigator: { userAgent: 'vitest-node' },
    HTMLElement: FakeElementStub,
    Element: FakeElementStub,
    Node: FakeElementStub,
    Document: FakeElementStub,
    HTMLIFrameElement: FakeElementStub,
    addEventListener() {},
    removeEventListener() {},
    clearTimeout: globalThis.clearTimeout,
    setTimeout: globalThis.setTimeout,
    kettu: { platform: 'darwin' },
  }
  doc.defaultView = win
  return { doc, win }
}

function collectText(node: FakeNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? ''
  return node.childNodes.map(collectText).join('')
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

function click(node: FakeNode): void {
  const event: FakeEvent = {
    type: 'click',
    target: node,
    currentTarget: node,
    bubbles: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopPropagation() {},
  }
  node.dispatchEvent(event)
}

const GLOBAL_KEYS = [
  'window',
  'document',
  'HTMLElement',
  'Element',
  'Node',
  'Document',
  'HTMLIFrameElement',
] as const
const savedGlobals: Record<string, unknown> = {}
const roots: Root[] = []

beforeEach(() => {
  clampForceNonces.length = 0
  useFindStore.setState({ shown: {}, asked: {}, revealed: {} })
  for (const key of GLOBAL_KEYS) {
    savedGlobals[key] = (globalThis as Record<string, unknown>)[key]
  }
})

afterEach(() => {
  for (const root of roots.splice(0)) {
    flushSync(() => root.unmount())
  }
  for (const key of GLOBAL_KEYS) {
    const prev = savedGlobals[key]
    if (prev === undefined) delete (globalThis as Record<string, unknown>)[key]
    else (globalThis as Record<string, unknown>)[key] = prev
  }
})

function install(doc: FakeDocument, win: Record<string, unknown>): void {
  Object.assign(globalThis, {
    window: win,
    document: doc,
    HTMLElement: FakeElementStub,
    Element: FakeElementStub,
    Node: FakeElementStub,
    Document: FakeElementStub,
    HTMLIFrameElement: FakeElementStub,
  })
}

describe('find reveal auto-expansion for plan cards and collapsible tool steps', () => {
  it('auto-expands a collapsed PlanSettled card on revealFindEntry and lets the user fold it again', () => {
    const { doc, win } = makeFakeDom()
    install(doc, win)

    const entry: ToolEntry = {
      kind: 'tool',
      id: 'plan-settled-1',
      title: 'Plan',
      toolKind: 'switch_mode',
      status: 'completed',
      planVersion: 1,
      content: [{ type: 'markdown', markdown: 'Step 1: Verify PLAN_BODY_TOKEN works' }],
      locations: [],
      permission: null,
      permissionResult: { optionId: 'approve', kind: 'allow_once' },
    }

    const container = doc.createElement('div')
    const root = createRoot(container as unknown as Element)
    roots.push(root)
    flushSync(() => {
      root.render(createElement(PlanSettled, { sessionId: 's1', entry }))
    })

    // Collapsed initially: plan markdown is not mounted.
    expect(collectText(container)).not.toContain('PLAN_BODY_TOKEN')

    // Jumping to a match inside this plan card expands it and exposes a searchable body.
    flushSync(() => {
      revealFindEntry('s1', 'plan-settled-1', ['plan_body_token'])
    })
    expect(collectText(container)).toContain('PLAN_BODY_TOKEN')
    const searchBodies = findAll(container, (n) => n.hasAttribute('data-search-body'))
    expect(searchBodies.some((n) => collectText(n).includes('PLAN_BODY_TOKEN'))).toBe(true)

    // User can still manually collapse it; a later reveal re-opens it.
    const toggle = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.getAttribute('class') === 'ks-answered__toggle',
    )[0]
    expect(toggle).toBeDefined()
    flushSync(() => click(toggle!))
    expect(collectText(container)).not.toContain('PLAN_BODY_TOKEN')

    flushSync(() => {
      revealFindEntry('s1', 'plan-settled-1', ['plan_body_token'])
    })
    expect(collectText(container)).toContain('PLAN_BODY_TOKEN')

    clearFindReveal('s1')
  })

  it('switches a revised PlanCard from changes view to full plan view when the match lies in unchanged lines', () => {
    const { doc, win } = makeFakeDom()
    install(doc, win)

    const entry: ToolEntry = {
      kind: 'tool',
      id: 'plan-pending-2',
      title: 'ExitPlanMode',
      toolKind: 'switch_mode',
      status: 'in_progress',
      planVersion: 2,
      content: [],
      locations: [],
      permission: {
        requestId: 'req-2',
        options: [{ id: 'approve', name: 'Approve', kind: 'allow_once' }],
        plan: {
          previous: 'UNCHANGED_CONTEXT_LINE\nold detail',
          markdown: 'UNCHANGED_CONTEXT_LINE\nupdated detail',
        },
      },
      permissionResult: null,
    }

    const container = doc.createElement('div')
    const root = createRoot(container as unknown as Element)
    roots.push(root)
    flushSync(() => {
      root.render(
        createElement(PlanCard, {
          ref: null,
          sessionId: 's1',
          entry,
          agentName: 'Agent',
        }),
      )
    })

    // Revised plan starts in changes diff view, where unchanged lines are folded.
    expect(collectText(container)).not.toContain('UNCHANGED_CONTEXT_LINE')

    // Searching for text in an unchanged line switches to full plan view and opens Clamp.
    flushSync(() => {
      revealFindEntry('s1', 'plan-pending-2', ['unchanged_context_line'])
    })
    expect(collectText(container)).toContain('UNCHANGED_CONTEXT_LINE')
    expect(clampForceNonces.at(-1)).toBeGreaterThan(0)
  })

  it('forces useAutoExpand open on a new reveal nonce while preserving manual collapse', () => {
    const { doc, win } = makeFakeDom()
    install(doc, win)

    let latestState: ReturnType<typeof useAutoExpand> | null = null
    function Harness({ forceNonce }: { forceNonce: number }) {
      latestState = useAutoExpand(false, 'pref', forceNonce)
      return createElement('div', null, latestState.open ? 'open' : 'closed')
    }

    const container = doc.createElement('div')
    const root = createRoot(container as unknown as Element)
    roots.push(root)

    flushSync(() => root.render(createElement(Harness, { forceNonce: 0 })))
    expect(latestState!.open).toBe(false)
    expect(latestState!.opened).toBe(false)

    flushSync(() => root.render(createElement(Harness, { forceNonce: 1 })))
    expect(latestState!.open).toBe(true)
    expect(latestState!.opened).toBe(true)

    flushSync(() => latestState!.onOpenChange(false))
    expect(latestState!.open).toBe(false)

    flushSync(() => root.render(createElement(Harness, { forceNonce: 2 })))
    expect(latestState!.open).toBe(true)
  })
})
