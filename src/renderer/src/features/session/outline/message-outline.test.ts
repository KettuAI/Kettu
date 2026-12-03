import {
  act,
  createElement,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import { userText } from '../entries/user-text'
import type { OutlineRow } from './use-outline'

interface CapturedDropdown {
  open: boolean | undefined
  onOpenChange?: (next: boolean, details?: { reason?: string; cancel?: () => void }) => void
  anchor?: { getBoundingClientRect: () => DOMRect } | RefObject<HTMLElement | null> | null
  items: CapturedMenuItem[]
}

interface CapturedMenuItem {
  label: string
  disabled: boolean
  onClick?: (event: { stopPropagation: () => void }) => void
  onContextMenu?: (event: Partial<ReactMouseEvent>) => void
}

interface CapturedHoverCard {
  open: boolean | undefined
  onOpenChange?: (next: boolean, details?: { cancel?: () => void }) => void
  anchor?: unknown
  alignOffset?: number
  collisionAvoidance?: unknown
  onPointerEnter?: () => void
  onPointerLeave?: () => void
}

interface CapturedCard {
  open: boolean
  rows: readonly OutlineRow[]
  onOpenChange: (open: boolean, details: { reason?: string; cancel: () => void }) => void
  onRowContextMenu: (event: Partial<ReactMouseEvent>, row: OutlineRow, index: number) => void
}

interface CapturedOutlineButton {
  label: string
  highlighted: boolean
  onPointerEnter?: () => void
  onClick?: () => void
  onContextMenu?: (event: Partial<ReactMouseEvent>) => void
}

const {
  hostMock,
  toastMock,
  jumpToMock,
  askFindMatchMock,
  writeTextMock,
  stateBag,
  capturedDropdowns,
  capturedHoverCards,
  capturedCards,
} = vi.hoisted(() => ({
  hostMock: vi.fn(),
  toastMock: vi.fn(),
  jumpToMock: vi.fn().mockResolvedValue(true),
  askFindMatchMock: vi.fn(),
  writeTextMock: vi.fn<(text: string) => Promise<void>>(),
  stateBag: {
    rows: [] as OutlineRow[],
    replicas: {} as Record<
      string,
      { state: { order: string[]; byId: Record<string, ThreadEntry> } }
    >,
  },
  capturedDropdowns: [] as CapturedDropdown[],
  capturedHoverCards: [] as CapturedHoverCard[],
  capturedCards: [] as CapturedCard[],
}))

let activeDropdown: CapturedDropdown | null = null

function textContentOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContentOf).join('')
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props
    return textContentOf(props?.children)
  }
  return ''
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  MenuGlyph: () => null,
}))

vi.mock('@renderer/components/glide-highlight', () => ({
  GlideHighlight: () => null,
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => null,
}))

vi.mock('@renderer/stores/find', () => ({
  askFindMatch: (...args: unknown[]) => askFindMatchMock(...args),
  useFindStore: (selector: (state: { shown: Record<string, undefined> }) => unknown) =>
    selector({ shown: {} }),
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: {
    getState: () => ({ replicas: stateBag.replicas }),
  },
}))

vi.mock('@renderer/lib/format', () => ({
  clockTime: () => '9:41 AM',
  monthDay: () => 'Dec 1',
  daysBefore: () => 0,
}))

vi.mock('./use-jump', () => ({
  useJumpToMessage: () => ({ jumpTo: jumpToMock, waiting: null }),
}))

vi.mock('./use-outline', () => ({
  useOutline: () => ({ rows: stateBag.rows, opened: vi.fn() }),
}))

vi.mock('./outline-card', () => ({
  CARD_CHROME: 50,
  OutlineCard: (props: CapturedCard) => {
    capturedCards.push(props)
    return null
  },
}))

vi.mock('./use-rail-box', () => ({
  useRailBox: () => ({ height: 800, room: true }),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (next: boolean, details?: { reason?: string; cancel?: () => void }) => void
    children?: ReactNode
  }) => {
    const record: CapturedDropdown = { open, onOpenChange, items: [] }
    capturedDropdowns.push(record)
    const previous = activeDropdown
    activeDropdown = record
    try {
      return createElement('div', { 'data-dropdown': open ? 'open' : 'closed' }, children)
    } finally {
      activeDropdown = previous
    }
  },
  DropdownMenuTrigger: ({ className }: { className?: string }) =>
    createElement('button', { type: 'button', className }),
  DropdownMenuContent: ({
    anchor,
    children,
  }: {
    anchor?: CapturedDropdown['anchor']
    children?: ReactNode
  }) => {
    const owner = activeDropdown ?? capturedDropdowns.at(-1) ?? null
    if (owner) owner.anchor = anchor
    return createElement('div', { 'data-dropdown-content': '' }, children)
  },
  DropdownMenuItem: ({
    disabled,
    onClick,
    onContextMenu,
    children,
  }: {
    disabled?: boolean
    onClick?: (event: { stopPropagation: () => void }) => void
    onContextMenu?: (event: Partial<ReactMouseEvent>) => void
    children?: ReactNode
  }) => {
    const owner = activeDropdown ?? capturedDropdowns.at(-1) ?? null
    if (owner) {
      owner.items.push({
        label: textContentOf(children),
        disabled: Boolean(disabled),
        onClick,
        onContextMenu,
      })
    }
    return createElement(
      'button',
      { type: 'button', disabled: Boolean(disabled) },
      textContentOf(children),
    )
  },
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (next: boolean, details?: { cancel?: () => void }) => void
    children?: ReactNode
  }) => {
    capturedHoverCards.push({ open, onOpenChange })
    return createElement('div', { 'data-hover-card': open ? 'open' : 'closed' }, children)
  },
  HoverCardContent: ({
    ref,
    anchor,
    alignOffset,
    collisionAvoidance,
    onPointerEnter,
    onPointerLeave,
    children,
  }: {
    ref?: RefObject<HTMLDivElement | null>
    anchor?: unknown
    alignOffset?: number
    collisionAvoidance?: unknown
    onPointerEnter?: () => void
    onPointerLeave?: () => void
    children?: ReactNode
  }) => {
    const current = capturedHoverCards.at(-1)
    if (current) {
      current.anchor = anchor
      current.alignOffset = alignOffset
      current.collisionAvoidance = collisionAvoidance
      current.onPointerEnter = onPointerEnter
      current.onPointerLeave = onPointerLeave
    }
    return createElement('div', { ref, 'data-hover-card-content': '' }, children)
  },
}))

import { copyOutlinePrompt, hasCopyablePrompt, loadedPromptText } from './copy-prompt'
import { MessageOutline } from './message-outline'
import { alignOutlineList, dashCount, dashOffset, LIST_PAD, LIST_ROW, messageOffset } from './rail'

interface FakeElement {
  nodeType: number
  nodeName: string
  tagName: string
  className: string
  id: string
  dataset: Record<string, string>
  attributes: Map<string, string>
  props: Record<string, unknown>
  childNodes: FakeElement[]
  children: FakeElement[]
  parentNode: FakeElement | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  clientHeight: number
  offsetHeight: number
  scrollTop: number
  textContent: string
  listeners: Map<string, Set<(event: unknown) => void>>
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
  appendChild(child: FakeElement): FakeElement
  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement
  removeChild(child: FakeElement): FakeElement
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  getBoundingClientRect(): { left: number; top: number; width: number; height: number }
  querySelector(selector: string): FakeElement | null
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  body: FakeElement
  defaultView: unknown
  elementsById: Map<string, FakeElement>
  createElement(tag: string): FakeElement
  createTextNode(text: string): FakeElement
  createComment(text: string): FakeElement
  getElementById(id: string): FakeElement | null
  addEventListener(): void
  removeEventListener(): void
}

function makeFakeDom() {
  const elementsById = new Map<string, FakeElement>()
  const makeEl = (tag: string, ownerDocument: FakeDocument | null): FakeElement => {
    const el: FakeElement = {
      nodeType: tag === '#text' ? 3 : tag === '#comment' ? 8 : 1,
      nodeName: tag.startsWith('#') ? tag : tag.toUpperCase(),
      tagName: tag.startsWith('#') ? '' : tag.toUpperCase(),
      className: '',
      id: '',
      dataset: {},
      attributes: new Map(),
      props: {},
      childNodes: [],
      children: [],
      parentNode: null,
      ownerDocument,
      style: {},
      clientHeight: 240,
      offsetHeight: 10,
      scrollTop: 0,
      textContent: '',
      listeners: new Map(),
      addEventListener(type, listener) {
        let set = this.listeners.get(type)
        if (!set) this.listeners.set(type, (set = new Set()))
        set.add(listener)
      },
      removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener)
      },
      appendChild(child) {
        child.parentNode = this
        this.childNodes.push(child)
        if (child.nodeType === 1) this.children.push(child)
        return child
      },
      insertBefore(child, ref) {
        child.parentNode = this
        const idx = ref ? this.childNodes.indexOf(ref) : -1
        if (idx >= 0) this.childNodes.splice(idx, 0, child)
        else this.childNodes.push(child)
        if (child.nodeType === 1) {
          const elIdx = ref ? this.children.indexOf(ref) : -1
          if (elIdx >= 0) this.children.splice(elIdx, 0, child)
          else this.children.push(child)
        }
        return child
      },
      removeChild(child) {
        const idx = this.childNodes.indexOf(child)
        if (idx >= 0) this.childNodes.splice(idx, 1)
        const elIdx = this.children.indexOf(child)
        if (elIdx >= 0) this.children.splice(elIdx, 1)
        child.parentNode = null
        return child
      },
      setAttribute(name, value) {
        this.attributes.set(name, value)
        if (name === 'class') this.className = value
        if (name === 'id') {
          if (this.id) elementsById.delete(this.id)
          this.id = value
          if (value) elementsById.set(value, this)
        }
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          this.dataset[key] = value
        }
      },
      removeAttribute(name) {
        this.attributes.delete(name)
        if (name === 'class') this.className = ''
        if (name === 'id') {
          if (this.id) elementsById.delete(this.id)
          this.id = ''
        }
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          delete this.dataset[key]
        }
      },
      getAttribute(name) {
        return this.attributes.get(name) ?? null
      },
      getBoundingClientRect() {
        return { left: 0, top: 200, width: 36, height: 100 }
      },
      querySelector() {
        return null
      },
    }
    return el
  }

  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    body: null as unknown as FakeElement,
    defaultView: null,
    elementsById,
    createElement(tag) {
      return makeEl(tag, doc)
    },
    createTextNode(text) {
      const node = makeEl('#text', doc)
      node.textContent = text
      return node
    },
    createComment() {
      return makeEl('#comment', doc)
    },
    getElementById(id) {
      return elementsById.get(id) ?? null
    },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.body = makeEl('body', doc)
  const StubElement = class {}
  const win = {
    document: doc,
    HTMLElement: StubElement,
    Element: StubElement,
    Node: StubElement,
    Document: StubElement,
    HTMLIFrameElement: StubElement,
    navigator: { clipboard: { writeText: writeTextMock } },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  return { doc, win, makeEl }
}

function collectText(el: FakeElement): string {
  if (el.nodeType === 3) return el.textContent
  return el.childNodes.map(collectText).join('')
}

function findReactProps(el: FakeElement): Record<string, unknown> {
  for (const key of Object.keys(el as unknown as Record<string, unknown>)) {
    if (key.startsWith('__reactProps$')) {
      return (el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}
    }
  }
  return {}
}

function findElements(
  root: FakeElement,
  predicate: (el: FakeElement) => boolean,
  out: FakeElement[] = [],
): FakeElement[] {
  if (predicate(root)) out.push(root)
  for (const child of root.childNodes) findElements(child, predicate, out)
  return out
}

function outlineButtons(container: FakeElement): CapturedOutlineButton[] {
  const hoverContent = findElements(container, (el) =>
    el.attributes.has('data-hover-card-content'),
  )[0]
  if (!hoverContent) return []
  return findElements(
    hoverContent,
    (el) => el.tagName === 'BUTTON' && el.className.split(/\s+/).includes('ks-outline__item'),
  ).map((el) => {
    const props = findReactProps(el)
    return {
      label: collectText(el),
      highlighted: el.attributes.has('data-highlighted'),
      onPointerEnter: props.onPointerEnter as (() => void) | undefined,
      onClick: props.onClick as (() => void) | undefined,
      onContextMenu: props.onContextMenu as ((event: Partial<ReactMouseEvent>) => void) | undefined,
    }
  })
}

function railElement(container: FakeElement): FakeElement {
  const rail = findElements(container, (el) => el.className.split(/\s+/).includes('ks-outline'))[0]
  if (!rail) throw new Error('Expected .ks-outline rail element')
  return rail
}

function latestHoverCard(): CapturedHoverCard {
  const card = capturedHoverCards.at(-1)
  if (!card) throw new Error('Expected HoverCard render')
  return card
}

function latestContextMenu(): CapturedDropdown {
  const menu = capturedDropdowns.at(-1)
  if (!menu) throw new Error('Expected the context DropdownMenu render')
  return menu
}

function latestCard(): CapturedCard {
  const card = capturedCards.at(-1)
  if (!card) throw new Error('Expected OutlineCard render')
  return card
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function userEntry(
  id: string,
  content: Extract<ThreadEntry, { kind: 'user' }>['content'],
): ThreadEntry {
  return { kind: 'user', id, content }
}

const roots: Root[] = []

function mountOutline(sessionId = 's-1') {
  const { doc, win, makeEl } = makeFakeDom()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('HTMLElement', win.HTMLElement)
  vi.stubGlobal('Element', win.Element)
  vi.stubGlobal('Node', win.Node)
  vi.stubGlobal('Document', win.Document)
  vi.stubGlobal('HTMLIFrameElement', win.HTMLIFrameElement)
  vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0)
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )

  const viewport = { current: makeEl('div', doc) as unknown as HTMLDivElement }
  const content = { current: makeEl('div', doc) as unknown as HTMLDivElement }
  const container = doc.createElement('div')
  const root = createRoot(container as unknown as Element)
  roots.push(root)

  const render = (nextSessionId = sessionId) => {
    act(() => {
      root.render(
        createElement(MessageOutline, {
          sessionId: nextSessionId,
          working: false,
          viewport,
          content,
          jumps: { reveal: vi.fn().mockResolvedValue(undefined), hold: vi.fn() },
        }),
      )
    })
  }
  render(sessionId)

  const openHoverList = () => {
    const rail = railElement(container)
    const railProps = findReactProps(rail)
    const onPointerEnter = railProps.onPointerEnter as
      ((event: Partial<ReactPointerEvent>) => void) | undefined
    act(() => {
      onPointerEnter?.({ clientY: 200 })
      vi.advanceTimersByTime(160)
    })
  }

  return { container, render, openHoverList }
}

beforeEach(() => {
  vi.useFakeTimers()
  hostMock.mockReset()
  toastMock.mockReset()
  jumpToMock.mockReset().mockResolvedValue(true)
  askFindMatchMock.mockReset()
  writeTextMock.mockReset().mockResolvedValue(undefined)
  capturedDropdowns.length = 0
  capturedHoverCards.length = 0
  capturedCards.length = 0
  stateBag.rows = [
    { entryId: 'u1', pos: 0, label: 'Short summary title', titled: true, text: 'Full', at: null },
    {
      entryId: 'u2',
      pos: 4,
      label: 'Truncated first line...',
      titled: false,
      text: 'Truncated first line...',
      at: null,
    },
    { entryId: 'u3', pos: 8, label: '', titled: false, text: '', at: null },
  ]
  stateBag.replicas = {
    's-1': {
      state: {
        order: ['u1', 'u2', 'u3'],
        byId: {
          u1: userEntry('u1', [
            { type: 'text', text: 'Full prompt line 1\nFull prompt line 2\nWith extra detail' },
            { type: 'ref', ref: { kind: 'link', uri: 'https://kettu.sh/docs', name: 'Docs' } },
          ]),
          u2: userEntry('u2', [
            {
              type: 'text',
              text: 'Truncated first line...\nSecond paragraph that is not in outline',
            },
          ]),
          u3: userEntry('u3', [
            {
              type: 'ref',
              ref: {
                kind: 'image',
                mimeType: 'image/png',
                data: 'abc',
              },
            },
          ]),
        },
      },
    },
  }
  vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } })
})

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!
    act(() => root.unmount())
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('copy-prompt helpers', () => {
  it('extracts full text and link URIs matching the user message Copy action', () => {
    expect(
      userText([
        { type: 'text', text: 'First paragraph\nSecond line' },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'x' } },
        { type: 'ref', ref: { kind: 'link', uri: 'https://example.com', name: 'Example' } },
        { type: 'text', text: 'Closing note' },
      ]),
    ).toBe('First paragraph\nSecond line\nhttps://example.com\nClosing note')
  })

  it('treats empty or whitespace-only prompts as non-copyable', async () => {
    expect(hasCopyablePrompt('')).toBe(false)
    expect(hasCopyablePrompt('   \n\t  ')).toBe(false)
    expect(hasCopyablePrompt('hello')).toBe(true)

    expect(loadedPromptText('s-1', 'u3')).toBe('')
    const copied = await copyOutlinePrompt('s-1', 'u3', 'Prompt copied')
    expect(copied).toBe(false)
    expect(writeTextMock).not.toHaveBeenCalled()
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('falls back to sessions.entry for unloaded pages and surfaces errors via toast', async () => {
    delete stateBag.replicas['s-1']!.state.byId.u2
    hostMock.mockResolvedValueOnce(
      userEntry('u2', [{ type: 'text', text: 'Loaded from host\nLine 2' }]),
    )

    const ok = await copyOutlinePrompt('s-1', 'u2', 'Prompt copied')
    expect(ok).toBe(true)
    expect(hostMock).toHaveBeenCalledWith('sessions.entry', { sessionId: 's-1', entryId: 'u2' })
    expect(writeTextMock).toHaveBeenCalledWith('Loaded from host\nLine 2')
    expect(toastMock).toHaveBeenCalledWith('Prompt copied')

    hostMock.mockRejectedValueOnce(new Error('Host offline'))
    const failed = await copyOutlinePrompt('s-1', 'u2', 'Prompt copied')
    expect(failed).toBe(false)
    expect(toastMock).toHaveBeenCalledWith('Host offline')
  })
})

describe('MessageOutline right-click copy prompt', () => {
  it('opens the context menu on right-click without jumping and copies the full prompt text', async () => {
    const { container, openHoverList } = mountOutline()
    openHoverList()
    expect(latestHoverCard().open).toBe(true)

    const buttons = outlineButtons(container)
    expect(buttons).toHaveLength(3)

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    act(() => {
      buttons[0]!.onContextMenu?.({
        clientX: 120,
        clientY: 260,
        preventDefault,
        stopPropagation,
      })
    })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(jumpToMock).not.toHaveBeenCalled()
    expect(askFindMatchMock).not.toHaveBeenCalled()

    const context = latestContextMenu()
    expect(context.open).toBe(true)
    expect(
      (context.anchor as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect(),
    ).toMatchObject({ x: 120, y: 260, width: 0, height: 0 })
    expect(context.items).toHaveLength(1)
    expect(context.items[0]!.label).toBe('thread.outline.copyPrompt')
    expect(context.items[0]!.disabled).toBe(false)

    const itemStop = vi.fn()
    act(() => {
      context.items[0]!.onClick?.({ stopPropagation: itemStop })
      context.onOpenChange?.(false, { reason: 'item-press' })
    })
    await flushMicrotasks()

    expect(itemStop).toHaveBeenCalledTimes(1)
    expect(jumpToMock).not.toHaveBeenCalled()
    expect(writeTextMock).toHaveBeenCalledTimes(1)
    expect(writeTextMock).toHaveBeenCalledWith(
      'Full prompt line 1\nFull prompt line 2\nWith extra detail\nhttps://kettu.sh/docs',
    )
    expect(toastMock).toHaveBeenCalledWith('thread.outline.copiedPrompt')
    expect(latestContextMenu().open).toBe(false)
  })

  it('keeps the outline popover open and row highlighted while the context menu is open', () => {
    const { container, openHoverList } = mountOutline()
    openHoverList()
    expect(latestHoverCard().open).toBe(true)

    act(() => {
      latestHoverCard().onPointerEnter?.()
      outlineButtons(container)[0]!.onContextMenu?.({
        clientX: 140,
        clientY: 280,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })

    // Moving the pointer across another row and out of the hover card + rail must not collapse it.
    const cancelHoverClose = vi.fn()
    act(() => {
      outlineButtons(container)[1]!.onPointerEnter?.()
      latestHoverCard().onPointerLeave?.()
      const railProps = findReactProps(railElement(container))
      ;(railProps.onPointerLeave as (() => void) | undefined)?.()
      latestHoverCard().onOpenChange?.(false, { cancel: cancelHoverClose })
      vi.advanceTimersByTime(1000)
    })

    expect(cancelHoverClose).toHaveBeenCalledTimes(1)
    expect(latestHoverCard().open).toBe(true)
    expect(outlineButtons(container)[0]!.highlighted).toBe(true)
    expect(outlineButtons(container)[1]!.highlighted).toBe(false)

    // Dismissing via outside press when pointer left closes both menus cleanly.
    act(() => {
      latestContextMenu().onOpenChange?.(false, { reason: 'outside-press' })
    })
    expect(latestContextMenu().open).toBe(false)
    expect(latestHoverCard().open).toBe(false)
  })

  it('keeps the popover open after Escape when the pointer is still inside the list', () => {
    const { container, openHoverList } = mountOutline()
    openHoverList()

    act(() => {
      latestHoverCard().onPointerEnter?.()
      outlineButtons(container)[0]!.onContextMenu?.({
        clientX: 100,
        clientY: 240,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })

    act(() => {
      latestContextMenu().onOpenChange?.(false, { reason: 'escape-key' })
      vi.advanceTimersByTime(1000)
    })

    expect(latestContextMenu().open).toBe(false)
    expect(latestHoverCard().open).toBe(true)
  })

  it('disables Copy prompt for empty or attachment-only items without writing to the clipboard', async () => {
    const { container, openHoverList } = mountOutline()
    openHoverList()

    act(() => {
      outlineButtons(container)[2]!.onContextMenu?.({
        clientX: 110,
        clientY: 320,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })

    const context = latestContextMenu()
    expect(context.open).toBe(true)
    expect(context.items[0]!.disabled).toBe(true)

    act(() => {
      context.items[0]!.onClick?.({ stopPropagation: vi.fn() })
    })
    await flushMicrotasks()

    expect(writeTextMock).not.toHaveBeenCalled()
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('prefetches unloaded older entries once via sessions.entry and copies the full text', async () => {
    delete stateBag.replicas['s-1']!.state.byId.u2
    let resolveEntry!: (entry: ThreadEntry) => void
    hostMock.mockImplementationOnce(
      () =>
        new Promise<ThreadEntry>((resolve) => {
          resolveEntry = resolve
        }),
    )

    const { container, openHoverList } = mountOutline()
    openHoverList()

    act(() => {
      outlineButtons(container)[1]!.onContextMenu?.({
        clientX: 130,
        clientY: 300,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })

    expect(hostMock).toHaveBeenCalledTimes(1)
    expect(hostMock).toHaveBeenCalledWith('sessions.entry', { sessionId: 's-1', entryId: 'u2' })
    expect(latestContextMenu().items[0]!.disabled).toBe(false)

    // Clicking Copy prompt while the prefetch is still in flight reuses the single RPC.
    act(() => {
      latestContextMenu().items[0]!.onClick?.({ stopPropagation: vi.fn() })
      latestContextMenu().onOpenChange?.(false, { reason: 'item-press' })
    })
    expect(hostMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveEntry(userEntry('u2', [{ type: 'text', text: 'Full historical prompt\nLine 2' }]))
      await flushMicrotasks()
    })

    expect(writeTextMock).toHaveBeenCalledWith('Full historical prompt\nLine 2')
    expect(toastMock).toHaveBeenCalledWith('thread.outline.copiedPrompt')
  })

  it('disables Copy prompt for unloaded entries that turn out to have no copyable text', async () => {
    delete stateBag.replicas['s-1']!.state.byId.u2
    hostMock.mockResolvedValueOnce(
      userEntry('u2', [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'x' } }]),
    )

    const { container, openHoverList } = mountOutline()
    openHoverList()

    await act(async () => {
      outlineButtons(container)[1]!.onContextMenu?.({
        clientX: 130,
        clientY: 300,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
      await flushMicrotasks()
    })

    expect(latestContextMenu().items[0]!.disabled).toBe(true)
  })

  it('also supports right-clicking rows inside the outline card', async () => {
    const { container } = mountOutline()

    const keys = findElements(container, (el) =>
      el.className.split(/\s+/).includes('ks-outline__keys'),
    )[0]
    if (!keys) throw new Error('Expected the outline keyboard button')
    act(() => {
      ;(findReactProps(keys).onClick as (event: { stopPropagation: () => void }) => void)({
        stopPropagation: vi.fn(),
      })
    })
    expect(latestCard().open).toBe(true)

    const cancelCardClose = vi.fn()
    act(() => {
      latestCard().onRowContextMenu(
        {
          clientX: 150,
          clientY: 220,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        },
        latestCard().rows[0]!,
        0,
      )
      latestCard().onOpenChange(false, { cancel: cancelCardClose })
    })

    expect(cancelCardClose).toHaveBeenCalledTimes(1)
    expect(latestCard().open).toBe(true)
    expect(latestContextMenu().open).toBe(true)
    expect(jumpToMock).not.toHaveBeenCalled()

    act(() => {
      latestContextMenu().items[0]!.onClick?.({ stopPropagation: vi.fn() })
      latestContextMenu().onOpenChange?.(false, { reason: 'item-press' })
    })
    await flushMicrotasks()

    expect(writeTextMock).toHaveBeenCalledWith(
      'Full prompt line 1\nFull prompt line 2\nWith extra detail\nhttps://kettu.sh/docs',
    )
    expect(toastMock).toHaveBeenCalledWith('thread.outline.copiedPrompt')
  })

  it('closes an open context menu when switching sessions', () => {
    const { container, render, openHoverList } = mountOutline('s-1')
    openHoverList()

    act(() => {
      outlineButtons(container)[0]!.onContextMenu?.({
        clientX: 120,
        clientY: 260,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })
    expect(latestContextMenu().open).toBe(true)

    render('s-2')
    expect(latestContextMenu().open).toBe(false)
  })

  it('keeps en and zh-CN outline copy locale keys defined and synchronized', () => {
    expect(enSession.thread.outline.copyPrompt).toBe('Copy prompt')
    expect(enSession.thread.outline.copiedPrompt).toBe('Prompt copied')
    expect(zhSession.thread.outline.copyPrompt).toBe('复制提示词')
    expect(zhSession.thread.outline.copiedPrompt).toBe('已复制提示词')
  })
})

function parseTranslateY(value: string | undefined): number {
  if (!value) return 0
  const match = /^0\s+(-?\d+(?:\.\d+)?)px$/.exec(value.trim())
  return match ? Number(match[1]) : 0
}

function hoverContentElement(container: FakeElement): FakeElement {
  const el = findElements(container, (node) => node.attributes.has('data-hover-card-content'))[0]
  if (!el) throw new Error('Expected HoverCardContent element')
  return el
}

describe('outline list alignment math', () => {
  it('matches dashOffset when each message has its own dash and subdivides when compressed', () => {
    expect(messageOffset(3, 7, 7, 5)).toBe(dashOffset(3, 7, 5))
    const compressedFirst = messageOffset(0, 40, 10, 5)
    const compressedSecond = messageOffset(1, 40, 10, 5)
    expect(compressedSecond - compressedFirst).toBeCloseTo(2.5, 5)
  })

  it('keeps short lists level with every dash by translating the frame within bounds', () => {
    const rows = 7
    const maxList = 480
    const boundTop = 48
    const boundBottom = 792
    const railTop = 420
    const anchor = 5

    let currentTop: number | null = null
    for (const index of [5, 4, 3, 2, 1, 0, 6]) {
      const targetY = railTop + messageOffset(index, rows, rows, anchor)
      const aligned = alignOutlineList({
        index,
        rowCount: rows,
        maxList,
        targetY,
        boundTop,
        boundBottom,
        currentTop,
      })
      const rowCenter = aligned.top + LIST_PAD + index * LIST_ROW + LIST_ROW / 2 - aligned.scroll
      expect(aligned.scroll).toBe(0)
      expect(rowCenter).toBeCloseTo(targetY, 5)
      expect(aligned.top).toBeGreaterThanOrEqual(boundTop)
      currentTop = aligned.top
    }
  })

  it('absorbs long-list movement with scrolling first and moves the frame once scroll hits an end', () => {
    const rows = 40
    const maxList = 480
    const boundTop = 48
    const boundBottom = 792
    const railTop = 420
    const dashes = dashCount(rows, 800)
    const anchor = Math.floor(dashes / 2)

    const initialTarget = railTop + messageOffset(20, rows, dashes, anchor)
    const initial = alignOutlineList({
      index: 20,
      rowCount: rows,
      maxList,
      targetY: initialTarget,
      boundTop,
      boundBottom,
      currentTop: null,
    })

    // Moving a couple of rows in the middle keeps the frame completely steady via scrollTop.
    const midTarget = railTop + messageOffset(18, rows, dashes, anchor)
    const mid = alignOutlineList({
      index: 18,
      rowCount: rows,
      maxList,
      targetY: midTarget,
      boundTop,
      boundBottom,
      currentTop: initial.top,
    })
    expect(mid.top).toBe(initial.top)
    expect(mid.scroll).toBeLessThan(initial.scroll)
    expect(mid.top + LIST_PAD + 18 * LIST_ROW + LIST_ROW / 2 - mid.scroll).toBeCloseTo(midTarget, 5)

    // Moving to row 0 hits scrollTop = 0, so the frame shifts to keep row 0 level and fully visible.
    const firstTarget = railTop + messageOffset(0, rows, dashes, anchor)
    const first = alignOutlineList({
      index: 0,
      rowCount: rows,
      maxList,
      targetY: firstTarget,
      boundTop,
      boundBottom,
      currentTop: mid.top,
    })
    expect(first.scroll).toBe(0)
    expect(first.top).toBeGreaterThan(mid.top)
    expect(first.top + LIST_PAD + LIST_ROW / 2).toBeCloseTo(firstTarget, 5)

    // Sweeping from row 0 down through every row keeps each pointed row inside the list and aligned.
    let currentTop = first.top
    for (let index = 1; index < rows; index++) {
      const targetY = railTop + messageOffset(index, rows, dashes, anchor)
      const next = alignOutlineList({
        index,
        rowCount: rows,
        maxList,
        targetY,
        boundTop,
        boundBottom,
        currentTop,
      })
      const rowTopInList = LIST_PAD + index * LIST_ROW - next.scroll
      const rowBottomInList = rowTopInList + LIST_ROW
      expect(rowTopInList).toBeGreaterThanOrEqual(LIST_PAD - 1e-6)
      expect(rowBottomInList).toBeLessThanOrEqual(maxList - LIST_PAD + 1e-6)
      expect(next.top).toBeGreaterThanOrEqual(boundTop)
      expect(next.top + maxList).toBeLessThanOrEqual(boundBottom)
      expect(next.top + rowTopInList + LIST_ROW / 2).toBeCloseTo(targetY, 5)
      currentTop = next.top
    }
  })

  it('absorbs viewport boundary clamping through list scroll on initial open', () => {
    const rows = 50
    const maxList = 480
    const boundTop = 48
    const boundBottom = 792
    const targetY = 660
    const aligned = alignOutlineList({
      index: 35,
      rowCount: rows,
      maxList,
      targetY,
      boundTop,
      boundBottom,
      currentTop: null,
    })
    expect(aligned.top + maxList).toBeLessThanOrEqual(boundBottom)
    expect(aligned.top + LIST_PAD + 35 * LIST_ROW + LIST_ROW / 2 - aligned.scroll).toBeCloseTo(
      targetY,
      5,
    )
  })
})

describe('MessageOutline pointer follow alignment', () => {
  it('keeps the highlighted row level while moving on the rail and freezes when entering the list', () => {
    stateBag.rows = Array.from({ length: 7 }, (_, i) => ({
      entryId: `u${i + 1}`,
      pos: i * 2,
      label: `Prompt ${i + 1}`,
      titled: true,
      text: `Prompt ${i + 1}`,
      at: null,
    }))
    const { container } = mountOutline()
    const rail = railElement(container)
    const railTop = rail.getBoundingClientRect().top
    const railProps = findReactProps(rail)
    const onPointerEnter = railProps.onPointerEnter as (event: Partial<ReactPointerEvent>) => void
    const onPointerMove = railProps.onPointerMove as (event: Partial<ReactPointerEvent>) => void
    const onPointerLeave = railProps.onPointerLeave as () => void

    // Enter near dash 5 (rest offset = (5 - 3) * 5 = +10px -> clientY = 210) and wait for open.
    act(() => {
      onPointerEnter({ clientY: railTop + 10 })
      vi.advanceTimersByTime(160)
    })

    const initialHover = latestHoverCard()
    expect(initialHover.open).toBe(true)
    expect(initialHover.collisionAvoidance).toEqual({
      side: 'none',
      align: 'shift',
      fallbackAxisSide: 'none',
    })
    const baseTop = railTop + (initialHover.alignOffset ?? 0)
    const listEl = hoverContentElement(container)
    expect(baseTop + LIST_PAD + 5 * LIST_ROW + LIST_ROW / 2 - listEl.scrollTop).toBeCloseTo(
      railTop + dashOffset(5, 7, 5),
      5,
    )

    // Move two dashes up to index 3 (20px up along the rail -> clientY = railTop - 10).
    act(() => {
      onPointerMove({ clientY: railTop - 10 })
    })
    const dyAtRow3 = parseTranslateY(listEl.style.translate)
    const expectedTarget3 = railTop + dashOffset(3, 7, 5)
    expect(
      baseTop + dyAtRow3 + LIST_PAD + 3 * LIST_ROW + LIST_ROW / 2 - listEl.scrollTop,
    ).toBeCloseTo(expectedTarget3, 5)
    expect(outlineButtons(container)[3]!.highlighted).toBe(true)

    // Slide horizontally into the list: position stays locked even when hovering another row inside.
    act(() => {
      onPointerLeave()
      latestHoverCard().onPointerEnter?.()
      outlineButtons(container)[0]!.onPointerEnter?.()
    })
    expect(parseTranslateY(listEl.style.translate)).toBe(dyAtRow3)
    expect(listEl.scrollTop).toBe(0)
    expect(outlineButtons(container)[0]!.highlighted).toBe(true)
  })

  it('uses scrollTop first for long lists before translating the popup frame', () => {
    stateBag.rows = Array.from({ length: 30 }, (_, i) => ({
      entryId: `u${i + 1}`,
      pos: i * 2,
      label: `Message ${i + 1}`,
      titled: true,
      text: `Message ${i + 1}`,
      at: null,
    }))
    const { container } = mountOutline()
    const rail = railElement(container)
    const railTop = rail.getBoundingClientRect().top
    const railProps = findReactProps(rail)
    const onPointerEnter = railProps.onPointerEnter as (event: Partial<ReactPointerEvent>) => void
    const onPointerMove = railProps.onPointerMove as (event: Partial<ReactPointerEvent>) => void

    // Enter at the middle dash (15 of 30, rest offset = +2.5px -> clientY = railTop + 2.5).
    act(() => {
      onPointerEnter({ clientY: railTop + 3 })
      vi.advanceTimersByTime(160)
    })

    const listEl = hoverContentElement(container)
    const initialScroll = listEl.scrollTop
    const initialTranslate = parseTranslateY(listEl.style.translate)
    expect(initialScroll).toBeGreaterThan(0)
    expect(initialTranslate).toBe(0)

    // Move two dashes up: scroll absorbs the shift while the popup frame stays stationary.
    act(() => {
      onPointerMove({ clientY: railTop - 17 })
    })
    expect(listEl.scrollTop).toBeLessThan(initialScroll)
    expect(parseTranslateY(listEl.style.translate)).toBe(0)
  })
})
