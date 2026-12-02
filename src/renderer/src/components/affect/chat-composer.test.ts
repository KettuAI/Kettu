import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SelectOption } from '@renderer/features/session/composer/levels'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@hugeicons/core-free-icons', () => ({
  Alert02Icon: null,
  PencilEdit01Icon: null,
  SecurityCheckIcon: null,
  Shield01Icon: null,
  ViewIcon: null,
}))

vi.mock('@renderer/lib/platform', () => ({
  formatShortcut: (shortcut: string) => shortcut,
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => createElement('span', { 'data-glyph': '' }),
}))

import { ChatComposer } from './chat-composer'
import { useModeControl } from '@renderer/features/session/composer/mode-control'

interface FakeEvent {
  type: string
  key?: string
  code?: string
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  target: FakeDomNode | FakeDocument | null
  currentTarget: FakeDomNode | FakeDocument | null
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
}

class FakeNodeBase {}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  className = ''
  ownerDocument: FakeDocument | null
  parentNode: FakeDomNode | null = null
  childNodes: FakeDomNode[] = []
  attributes = new Map<string, string>()
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void
    removeProperty: (k: string) => void
  } = Object.assign({} as Record<string, string>, {
    setProperty(this: Record<string, string>, k: string, v: string) {
      this[k] = v
    },
    removeProperty(this: Record<string, string>, k: string) {
      delete this[k]
    },
  })
  listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  inert = false
  scrollTop = 0
  clientHeight = 240
  scrollHeight = 240
  offsetTop = 0
  offsetWidth = 392
  offsetHeight = 160

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeName = name
    this.nodeType = nodeType
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  setAttribute(attr: string, value: string): void {
    this.attributes.set(attr, String(value))
    if (attr === 'class') this.className = String(value)
    if (attr === 'inert') this.inert = true
  }

  removeAttribute(attr: string): void {
    this.attributes.delete(attr)
    if (attr === 'class') this.className = ''
    if (attr === 'inert') this.inert = false
  }

  getAttribute(attr: string): string | null {
    return this.attributes.get(attr) ?? null
  }

  hasAttribute(attr: string): boolean {
    if (attr === 'inert') return this.inert || this.attributes.has('inert')
    return this.attributes.has(attr)
  }

  getBoundingClientRect() {
    return {
      top: 300,
      left: 100,
      right: 492,
      bottom: 340,
      width: 392,
      height: 40,
    }
  }

  matches(): boolean {
    return false
  }

  closest(selector: string): FakeDomNode | null {
    const tags = selector
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => /^[a-z]+$/.test(part))
    for (let cur: FakeDomNode | null = this; cur; cur = cur.parentNode) {
      if (cur.tagName && tags.includes(cur.tagName.toLowerCase())) return cur
    }
    return null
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
    const idx = ref ? this.childNodes.indexOf(ref) : -1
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

  addEventListener(type: string, fn: (event: FakeEvent) => void, capture = false): void {
    const map = capture ? this.captureListeners : this.listeners
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(fn)
  }

  removeEventListener(type: string, fn: (event: FakeEvent) => void, capture = false): void {
    const map = capture ? this.captureListeners : this.listeners
    map.get(type)?.delete(fn)
  }

  contains(other: unknown): boolean {
    let cur = other as FakeDomNode | null
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }

  getRootNode(): FakeDocument | FakeDomNode {
    return this.ownerDocument ?? this
  }

  querySelector(selector: string): FakeDomNode | null {
    if (selector.includes('.ui-ccc__menu-head')) {
      const head = findNode(this, (node) => node.className.includes('ui-ccc__menu-head'))
      if (!head) return null
      return findNode(head, (node) => node.tagName === 'A' || node.tagName === 'BUTTON') ?? null
    }
    return null
  }

  querySelectorAll(): FakeDomNode[] {
    return []
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    if (this.tagName === 'STYLE') return ''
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
  bubbleListeners: Map<string, Set<(event: FakeEvent) => void>>
  captureListeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  querySelector(): FakeDomNode | null
  querySelectorAll(): FakeDomNode[]
  addEventListener(type: string, fn: (event: FakeEvent) => void, capture?: boolean): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void, capture?: boolean): void
}

function createFakeDom(): { doc: FakeDocument; container: FakeDomNode } {
  const bubbleListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  const captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeDomNode,
    head: null as unknown as FakeDomNode,
    body: null as unknown as FakeDomNode,
    activeElement: null,
    defaultView: null,
    bubbleListeners,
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
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn, capture = false) {
      const map = capture ? captureListeners : bubbleListeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn, capture = false) {
      const map = capture ? captureListeners : bubbleListeners
      map.get(type)?.delete(fn)
    },
  }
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

function dispatchDomEvent(
  node: FakeDomNode,
  type: string,
  extra: Partial<FakeEvent> = {},
): FakeEvent {
  const event: FakeEvent = {
    type,
    target: node,
    currentTarget: node,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true
    },
    stopPropagation() {
      event.propagationStopped = true
    },
    ...extra,
  }
  const doc = node.ownerDocument
  const path: FakeDomNode[] = []
  for (let cur: FakeDomNode | null = node; cur; cur = cur.parentNode) path.push(cur)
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
    for (const fn of [...(doc.bubbleListeners.get(type) ?? [])]) {
      event.currentTarget = doc
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  return event
}

function click(node: FakeDomNode): FakeEvent {
  return dispatchDomEvent(node, 'click')
}

function pressKey(
  node: FakeDomNode,
  key: string,
  modifiers: Partial<Pick<FakeEvent, 'code' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>> = {},
): FakeEvent {
  return dispatchDomEvent(node, 'keydown', {
    key,
    code: modifiers.code ?? key,
    shiftKey: modifiers.shiftKey ?? false,
    ctrlKey: modifiers.ctrlKey ?? false,
    metaKey: modifiers.metaKey ?? false,
    altKey: modifiers.altKey ?? false,
  })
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

function findNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const matches: FakeDomNode[] = []
  const visit = (node: FakeDomNode) => {
    if (predicate(node)) matches.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return matches
}

const MODE_CHOICES = [
  { value: 'default', name: 'Default', description: 'Ask before actions' },
  { value: 'acceptEdits', name: 'Accept edits', description: 'Auto-approve file edits' },
  { value: 'auto', name: 'Auto', description: 'Approve safe actions' },
  { value: 'plan', name: 'Plan', description: 'Read-only planning' },
  { value: 'bypassPermissions', name: 'Full access', description: 'Skip all permission prompts' },
]

function makeModeOption(value: string, choices = MODE_CHOICES): SelectOption {
  return {
    id: 'mode',
    name: 'Permission mode',
    category: 'mode',
    type: 'select',
    value,
    choices,
  }
}

let root: Root | null = null

beforeEach(() => {
  vi.useFakeTimers()
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setupDom() {
  const { doc, container } = createFakeDom()
  const win = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({
      overflowX: 'visible',
      overflowY: 'visible',
      lineHeight: '20px',
      clipPath: 'none',
    }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn: TimerHandler, delay?: number) =>
      globalThis.setTimeout(fn as () => void, delay),
    clearTimeout: (id?: number) => globalThis.clearTimeout(id),
  }
  doc.defaultView = win
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('Node', FakeNodeBase)
  vi.stubGlobal('Element', FakeElementBase)
  vi.stubGlobal('HTMLElement', FakeElementBase)
  vi.stubGlobal('Document', FakeDocumentBase)
  vi.stubGlobal('HTMLIFrameElement', FakeElementBase)
  vi.stubGlobal('getComputedStyle', win.getComputedStyle)
  return { doc, container }
}

function ModeHarness({
  initial = 'default',
  choices = MODE_CHOICES,
  onSelect,
}: {
  initial?: string
  choices?: typeof MODE_CHOICES
  onSelect: (optionId: string, value: string | boolean) => Promise<boolean>
}) {
  const [value, setValue] = useState(initial)
  const option = makeModeOption(value, choices)
  const modeControl = useModeControl(option, (optionId, next) => {
    setValue(String(next))
    return onSelect(optionId, next)
  })
  return createElement(ChatComposer, {
    ...modeControl,
    addSections: [
      {
        title: 'Add',
        rows: [{ id: 'files', label: 'Files', icon: createElement('span', null, '+') }],
      },
    ],
    models: [],
    voice: false,
    foot: null,
  })
}

describe('ChatComposer permission menu Shift+Tab cycling (#3553)', () => {
  it('cycles non-full-access permission modes in place on Shift+Tab while keeping the menu open', () => {
    const { doc, container } = setupDom()
    const picked: Array<[string, string | boolean]> = []
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(ModeHarness, {
          initial: 'default',
          onSelect: (optionId, value) => {
            picked.push([optionId, value])
            return Promise.resolve(true)
          },
        }),
      )
    })

    const approvalButton = findNode(container, (node) =>
      node.className.includes('ui-ccc__approval'),
    )!
    expect(approvalButton).toBeDefined()

    act(() => {
      click(approvalButton)
    })

    const approvalMenu = findNodes(container, (node) => node.className === 'ui-ccc__menu').find(
      (menu) => menu.getAttribute('data-open') === 'true',
    )!
    expect(approvalMenu).toBeDefined()

    const panel = findNode(approvalMenu, (node) => node.className === 'ui-ccc__menu-panel')!
    expect(doc.activeElement).toBe(panel)

    const checkedOptionName = () => {
      const checked = findNodes(approvalMenu, (node) => node.className === 'ui-ccc__option').find(
        (opt) => opt.getAttribute('aria-selected') === 'true',
      )
      return checked
        ? findNode(checked, (node) => node.className === 'ui-ccc__option-name')?.textContent
        : undefined
    }

    const activeOptionName = () => {
      const activeId = panel.getAttribute('aria-activedescendant')
      const active = findNode(approvalMenu, (node) => node.getAttribute('id') === activeId)
      return active
        ? findNode(active, (node) => node.className === 'ui-ccc__option-name')?.textContent
        : undefined
    }

    expect(checkedOptionName()).toBe('Default')

    for (const [expectedValue, expectedLabel] of [
      ['acceptEdits', 'Accept edits'],
      ['auto', 'Auto'],
      ['plan', 'Plan'],
      ['default', 'Default'],
    ] as const) {
      let event!: FakeEvent
      act(() => {
        event = pressKey(panel, 'Tab', { shiftKey: true })
      })
      expect(event.defaultPrevented).toBe(true)
      expect(approvalMenu.getAttribute('data-open')).toBe('true')
      expect(doc.activeElement).toBe(panel)
      expect(checkedOptionName()).toBe(expectedLabel)
      expect(activeOptionName()).toBe(expectedLabel)
      expect(approvalButton.textContent).toContain(expectedLabel)
      expect(picked.at(-1)).toEqual(['mode', expectedValue])
    }
  })

  it('steps out of Full access to the first safe mode on Shift+Tab while the menu is open', () => {
    const { container } = setupDom()
    const picked: Array<[string, string | boolean]> = []
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(ModeHarness, {
          initial: 'bypassPermissions',
          onSelect: (optionId, value) => {
            picked.push([optionId, value])
            return Promise.resolve(true)
          },
        }),
      )
    })

    const approvalButton = findNode(container, (node) =>
      node.className.includes('ui-ccc__approval'),
    )!
    act(() => {
      click(approvalButton)
    })

    const approvalMenu = findNodes(container, (node) => node.className === 'ui-ccc__menu').find(
      (menu) => menu.getAttribute('data-open') === 'true',
    )!
    const panel = findNode(approvalMenu, (node) => node.className === 'ui-ccc__menu-panel')!

    let event!: FakeEvent
    act(() => {
      event = pressKey(panel, 'Tab', { shiftKey: true })
    })
    expect(event.defaultPrevented).toBe(true)
    expect(approvalMenu.getAttribute('data-open')).toBe('true')
    expect(picked).toEqual([['mode', 'default']])
  })

  it('preserves plain Tab focus exit, modifier Shift+Tab passthrough, number shortcuts, arrows, and Escape', () => {
    const { doc, container } = setupDom()
    const picked: Array<[string, string | boolean]> = []
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(ModeHarness, {
          initial: 'default',
          onSelect: (optionId, value) => {
            picked.push([optionId, value])
            return Promise.resolve(true)
          },
        }),
      )
    })

    const approvalButton = findNode(container, (node) =>
      node.className.includes('ui-ccc__approval'),
    )!

    const openApprovalMenu = () => {
      act(() => {
        click(approvalButton)
      })
      const menu = findNodes(container, (node) => node.className === 'ui-ccc__menu').find(
        (item) => item.getAttribute('data-open') === 'true',
      )!
      const panel = findNode(menu, (node) => node.className === 'ui-ccc__menu-panel')!
      return { menu, panel }
    }

    // Plain Tab closes the menu and moves focus back to the trigger button without cycling.
    {
      const { menu, panel } = openApprovalMenu()
      let tabEvent!: FakeEvent
      act(() => {
        tabEvent = pressKey(panel, 'Tab', { shiftKey: false })
      })
      expect(tabEvent.defaultPrevented).toBe(false)
      expect(menu.getAttribute('data-open')).toBe('false')
      expect(doc.activeElement).toBe(approvalButton)
      expect(picked).toEqual([])
    }

    // Ctrl+Shift+Tab is not treated as mode cycling.
    {
      const { menu, panel } = openApprovalMenu()
      let modTabEvent!: FakeEvent
      act(() => {
        modTabEvent = pressKey(panel, 'Tab', { shiftKey: true, ctrlKey: true })
      })
      expect(modTabEvent.defaultPrevented).toBe(false)
      expect(menu.getAttribute('data-open')).toBe('false')
      expect(picked).toEqual([])
    }

    // Number shortcut picks the corresponding mode directly and closes the menu.
    {
      const { menu, panel } = openApprovalMenu()
      let digitEvent!: FakeEvent
      act(() => {
        digitEvent = pressKey(panel, '3')
      })
      expect(digitEvent.defaultPrevented).toBe(true)
      expect(menu.getAttribute('data-open')).toBe('false')
      expect(picked).toEqual([['mode', 'auto']])
    }

    // Arrow navigation followed by Enter selects the highlighted row.
    {
      const { menu, panel } = openApprovalMenu()
      act(() => {
        pressKey(panel, 'ArrowDown')
      })
      act(() => {
        pressKey(panel, 'Enter')
      })
      expect(menu.getAttribute('data-open')).toBe('false')
      expect(picked.at(-1)).toEqual(['mode', 'plan'])
    }

    // Escape closes the menu and restores focus to the trigger button.
    {
      const { menu, panel } = openApprovalMenu()
      let escEvent!: FakeEvent
      act(() => {
        escEvent = pressKey(panel, 'Escape')
      })
      expect(escEvent.defaultPrevented).toBe(true)
      expect(menu.getAttribute('data-open')).toBe('false')
      expect(doc.activeElement).toBe(approvalButton)
    }
  })

  it('keeps default Shift+Tab close behavior on non-approval menus and single-mode menus', () => {
    const { doc, container } = setupDom()
    const picked: Array<[string, string | boolean]> = []
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(ModeHarness, {
          initial: 'default',
          choices: [MODE_CHOICES[0]!],
          onSelect: (optionId, value) => {
            picked.push([optionId, value])
            return Promise.resolve(true)
          },
        }),
      )
    })

    // Non-approval (+) menu still closes on Shift+Tab.
    const addButton = findNode(container, (node) => node.className.includes('ui-ccc__icon-btn'))!
    act(() => {
      click(addButton)
    })
    const addMenu = findNodes(container, (node) => node.className === 'ui-ccc__menu').find(
      (menu) => menu.getAttribute('data-open') === 'true',
    )!
    const addPanel = findNode(addMenu, (node) => node.className === 'ui-ccc__menu-panel')!
    let addShiftTab!: FakeEvent
    act(() => {
      addShiftTab = pressKey(addPanel, 'Tab', { shiftKey: true })
    })
    expect(addShiftTab.defaultPrevented).toBe(false)
    expect(addMenu.getAttribute('data-open')).toBe('false')
    expect(doc.activeElement).toBe(addButton)

    // Single-choice permission menu does not intercept Shift+Tab.
    const approvalButton = findNode(container, (node) =>
      node.className.includes('ui-ccc__approval'),
    )!
    act(() => {
      click(approvalButton)
    })
    const approvalMenu = findNodes(container, (node) => node.className === 'ui-ccc__menu').find(
      (menu) => menu.getAttribute('data-open') === 'true',
    )!
    const approvalPanel = findNode(approvalMenu, (node) => node.className === 'ui-ccc__menu-panel')!
    let singleShiftTab!: FakeEvent
    act(() => {
      singleShiftTab = pressKey(approvalPanel, 'Tab', { shiftKey: true })
    })
    expect(singleShiftTab.defaultPrevented).toBe(false)
    expect(approvalMenu.getAttribute('data-open')).toBe('false')
    expect(doc.activeElement).toBe(approvalButton)
    expect(picked).toEqual([])
  })

  it('continues cycling from a server-pending mode when Shift+Tab is pressed in the menu', () => {
    const { container } = setupDom()
    const picked: Array<[string, string | boolean]> = []
    root = createRoot(container as unknown as Element)

    function PendingHarness() {
      const option: SelectOption = {
        ...makeModeOption('default'),
        pending: { value: 'acceptEdits', wait: 'turn' },
      }
      const modeControl = useModeControl(option, (optionId, next) => {
        picked.push([optionId, next])
        return Promise.resolve(true)
      })
      return createElement(ChatComposer, {
        ...modeControl,
        models: [],
        voice: false,
        foot: null,
      })
    }

    act(() => {
      root!.render(createElement(PendingHarness))
    })

    const approvalButton = findNode(container, (node) =>
      node.className.includes('ui-ccc__approval'),
    )!
    act(() => {
      click(approvalButton)
    })
    const approvalMenu = findNodes(container, (node) => node.className === 'ui-ccc__menu').find(
      (menu) => menu.getAttribute('data-open') === 'true',
    )!
    const panel = findNode(approvalMenu, (node) => node.className === 'ui-ccc__menu-panel')!

    let event!: FakeEvent
    act(() => {
      event = pressKey(panel, 'Tab', { shiftKey: true })
    })
    expect(event.defaultPrevented).toBe(true)
    expect(approvalMenu.getAttribute('data-open')).toBe('true')
    expect(picked).toEqual([['mode', 'auto']])
  })
})
