import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../..')
const PATCH_PATH = resolve(ROOT, 'patches/pdfjs-dist@6.5.438.patch')
const LOCKFILE_PATH = resolve(ROOT, 'pnpm-lock.yaml')
const VIEWER_PATH = resolve(ROOT, 'node_modules/pdfjs-dist/web/pdf_viewer.mjs')

const NODE_ELEMENT = 1
const NODE_TEXT = 3

interface MockEvent {
  type: string
  clipboardData?: { setData: (type: string, value: string) => void }
  preventDefault?: () => void
  stopPropagation?: () => void
}

type ListenerEntry = {
  listener: (event: MockEvent) => void
  signal?: AbortSignal
}

class MockEventTarget {
  private readonly listeners = new Map<string, Set<ListenerEntry>>()

  addEventListener(
    type: string,
    listener: (event: MockEvent) => void,
    options?: { signal?: AbortSignal } | null,
  ): void {
    const signal = options?.signal
    if (signal?.aborted) return
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    const entry: ListenerEntry = { listener, signal }
    bucket.add(entry)
    signal?.addEventListener(
      'abort',
      () => {
        bucket?.delete(entry)
      },
      { once: true },
    )
  }

  dispatchEvent(event: MockEvent): void {
    const bucket = this.listeners.get(event.type)
    if (!bucket) return
    for (const entry of [...bucket]) {
      if (entry.signal?.aborted) continue
      entry.listener(event)
    }
  }
}

class MockClassList {
  private readonly tokens = new Set<string>()
  reads = 0
  writes = 0

  setFromString(value: string): void {
    this.tokens.clear()
    for (const token of value.split(/\s+/)) {
      if (token) this.tokens.add(token)
    }
  }

  add(...tokens: string[]): void {
    for (const token of tokens) {
      this.writes += 1
      this.tokens.add(token)
    }
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) {
      this.writes += 1
      this.tokens.delete(token)
    }
  }

  contains(token: string): boolean {
    this.reads += 1
    return this.tokens.has(token)
  }
}

class MockStyle {
  private _width = ''
  private _height = ''
  private _userSelect = ''
  reads = 0
  writes = 0

  get width(): string {
    this.reads += 1
    return this._width
  }
  set width(value: string) {
    this.writes += 1
    this._width = value
  }

  get height(): string {
    this.reads += 1
    return this._height
  }
  set height(value: string) {
    this.writes += 1
    this._height = value
  }

  get userSelect(): string {
    return this._userSelect
  }
  set userSelect(value: string) {
    this.writes += 1
    this._userSelect = value
  }
}

class MockNode extends MockEventTarget {
  readonly nodeType: number
  parentNode: MockElement | null = null
  childNodes: MockNode[] = []

  constructor(nodeType: number) {
    super()
    this.nodeType = nodeType
  }

  get parentElement(): MockElement | null {
    return this.parentNode
  }

  get previousSibling(): MockNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
  }

  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? (this.parentNode.childNodes[idx + 1] ?? null)
      : null
  }

  contains(other: MockNode | null): boolean {
    let cur: MockNode | null = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
}

class MockText extends MockNode {
  textContent: string

  constructor(text: string) {
    super(NODE_TEXT)
    this.textContent = text
  }
}

class MockElement extends MockNode {
  readonly tagName: string
  readonly classList = new MockClassList()
  readonly style = new MockStyle()
  tabIndex = 0
  hidden = false
  childListMutations = 0
  lastElementChildReads = 0

  constructor(tagName: string) {
    super(NODE_ELEMENT)
    this.tagName = tagName.toUpperCase()
  }

  get className(): string {
    return ''
  }

  set className(value: string) {
    this.classList.setFromString(value)
  }

  get lastElementChild(): MockElement | null {
    this.lastElementChildReads += 1
    for (let i = this.childNodes.length - 1; i >= 0; i -= 1) {
      const child = this.childNodes[i]
      if (child instanceof MockElement) return child
    }
    return null
  }

  private detachChild(node: MockNode): void {
    if (!node.parentNode) return
    const idx = node.parentNode.childNodes.indexOf(node)
    if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    node.parentNode = null
  }

  append(...nodes: MockNode[]): void {
    for (const node of nodes) {
      this.detachChild(node)
      node.parentNode = this
      this.childNodes.push(node)
      this.childListMutations += 1
    }
  }

  insertBefore(node: MockNode, referenceNode: MockNode | null): MockNode {
    this.detachChild(node)
    node.parentNode = this
    if (referenceNode === null) {
      this.childNodes.push(node)
    } else {
      const idx = this.childNodes.indexOf(referenceNode)
      if (idx < 0) this.childNodes.push(node)
      else this.childNodes.splice(idx, 0, node)
    }
    this.childListMutations += 1
    return node
  }

  replaceChildren(...nodes: MockNode[]): void {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    this.childListMutations += 1
    if (nodes.length > 0) this.append(...nodes)
  }

  closest(selector: string): MockElement | null {
    const className = selector.startsWith('.') ? selector.slice(1) : selector
    if (this.classList.contains(className)) return this
    let cur = this.parentNode
    while (cur) {
      if (cur.classList.contains(className)) return cur
      cur = cur.parentNode
    }
    return null
  }
}

function commonAncestor(a: MockNode, b: MockNode): MockNode {
  const ancestors = new Set<MockNode>()
  let cur: MockNode | null = a
  while (cur) {
    ancestors.add(cur)
    cur = cur.parentNode
  }
  cur = b
  while (cur) {
    if (ancestors.has(cur)) return cur
    cur = cur.parentNode
  }
  return a
}

function treeOrder(root: MockNode, out: MockNode[] = []): MockNode[] {
  out.push(root)
  for (const child of root.childNodes) treeOrder(child, out)
  return out
}

function rootOf(node: MockNode): MockNode {
  let cur: MockNode = node
  while (cur.parentNode) cur = cur.parentNode
  return cur
}

class MockRange {
  static readonly START_TO_START = 0
  static readonly START_TO_END = 1
  static readonly END_TO_END = 2
  static readonly END_TO_START = 3

  cloneCount = 0

  constructor(
    readonly startContainer: MockNode,
    readonly startOffset: number,
    readonly endContainer: MockNode,
    readonly endOffset: number,
  ) {}

  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset
  }

  get commonAncestorContainer(): MockNode {
    return commonAncestor(this.startContainer, this.endContainer)
  }

  intersectsNode(node: MockNode): boolean {
    if (this.collapsed) return node.contains(this.startContainer)
    if (node.contains(this.startContainer) || node.contains(this.endContainer)) return true
    const order = treeOrder(rootOf(node))
    const startIdx = order.indexOf(this.startContainer)
    const endIdx = order.indexOf(this.endContainer)
    const nodeIdx = order.indexOf(node)
    if (startIdx < 0 || endIdx < 0 || nodeIdx < 0) return false
    return nodeIdx >= Math.min(startIdx, endIdx) && nodeIdx <= Math.max(startIdx, endIdx)
  }

  compareBoundaryPoints(how: number, sourceRange: MockRange): number {
    if (how === MockRange.END_TO_END) {
      return this.endContainer === sourceRange.endContainer &&
        this.endOffset === sourceRange.endOffset
        ? 0
        : 1
    }
    if (how === MockRange.START_TO_END) {
      return this.startContainer === sourceRange.endContainer &&
        this.startOffset === sourceRange.endOffset
        ? 0
        : 1
    }
    return 1
  }

  cloneRange(): MockRange {
    this.cloneCount += 1
    return new MockRange(this.startContainer, this.startOffset, this.endContainer, this.endOffset)
  }
}

class MockSelection {
  private ranges: MockRange[] = []
  private text = ''

  setRanges(ranges: MockRange[], text = ''): void {
    this.ranges = ranges
    this.text = text
  }

  clear(): void {
    this.ranges = []
    this.text = ''
  }

  get rangeCount(): number {
    return this.ranges.length
  }

  getRangeAt(index: number): MockRange {
    return this.ranges[index]!
  }

  toString(): string {
    return this.text
  }
}

class MockDocument extends MockEventTarget {
  readonly documentElement = new MockElement('html')
  readonly body = new MockElement('body')
  readonly selection = new MockSelection()

  constructor() {
    super()
    this.documentElement.append(this.body)
  }

  createElement(tagName: string): MockElement {
    return new MockElement(tagName)
  }

  getSelection(): MockSelection {
    return this.selection
  }
}

class MockWindow extends MockEventTarget {}

interface TextLayerBuilderInstance {
  div: MockElement
  render: (params: { viewport: object }) => Promise<void>
  cancel: () => void
}

type TextLayerBuilderCtor = new (params: {
  pdfPage: { streamTextContent: () => object }
  abortSignal?: AbortSignal
}) => TextLayerBuilderInstance

/**
 * Extracts `class TextLayerBuilder` from `pdf_viewer.mjs`, ensuring the current worktree patch
 * (`patches/pdfjs-dist@6.5.438.patch`) is applied even when `node_modules` is symlinked to a
 * checkout from before `pnpm install`.
 */
function loadPatchedTextLayerBuilderSource(): string {
  const viewerSource = readFileSync(VIEWER_PATH, 'utf8')
  const start = viewerSource.indexOf('class TextLayerBuilder {')
  const end = viewerSource.indexOf('\n;// ./web/xfa_layer_builder.js', start)
  if (start < 0 || end < 0) throw new Error('Could not locate TextLayerBuilder in pdf_viewer.mjs')
  const classSource = viewerSource.slice(start, end)
  if (classSource.includes('#dirtyTextLayers')) return classSource

  // Worktree has symlinked pre-install node_modules: apply the post-image of the current patch
  // onto the upstream TextLayerBuilder class skeleton so tests always exercise the live patch.
  const patchText = readFileSync(PATCH_PATH, 'utf8')
  const hunks = patchText
    .split(/^@@ [^\n]+ @@[^\n]*\n/m)
    .slice(1)
    .map((body) => {
      const lines = body.split('\n')
      if (lines.at(-1) === '') lines.pop()
      const pre = lines
        .filter((line) => !line.startsWith('+'))
        .map((line) => (line.startsWith(' ') || line.startsWith('-') ? line.slice(1) : line))
      const post = lines
        .filter((line) => !line.startsWith('-'))
        .map((line) => (line.startsWith(' ') || line.startsWith('+') ? line.slice(1) : line))
      return { pre, post }
    })

  // Normalize the installed class back to the unmodified `#enableGlobalSelectionListener` body
  // using exact method boundaries, then apply the hunks directly.
  const enableHeader = '  static #enableGlobalSelectionListener(globalAbortSignal) {'
  const enableIdx = classSource.indexOf(enableHeader)
  const firefoxMarker = '      if (isFirefoxOrModernChromium === undefined) {'
  const firefoxIdx = classSource.indexOf(firefoxMarker, enableIdx)
  if (enableIdx < 0 || firefoxIdx < 0) {
    throw new Error('Could not locate #enableGlobalSelectionListener in TextLayerBuilder')
  }

  let patched = classSource
  // Apply hunk 1 (static #dirtyTextLayers), hunk 2 (mousedown), hunk 3 (#removeGlobalSelectionListener).
  for (const hunk of hunks.slice(0, 3)) {
    const preBlock = hunk.pre.join('\n')
    const postBlock = hunk.post.join('\n')
    if (!patched.includes(preBlock)) {
      throw new Error(`Patch hunk did not match TextLayerBuilder:\n${preBlock}`)
    }
    patched = patched.replace(preBlock, postBlock)
  }

  // Replace `#enableGlobalSelectionListener` up to `isFirefoxOrModernChromium` with hunk 4..6 post-images.
  const enablePost = [
    enableHeader,
    '    if (this.#selectionChangeAC) {',
    '      return;',
    '    }',
    '    this.#selectionChangeAC = new AbortController();',
    '    const signal = globalAbortSignal ? AbortSignal.any([this.#selectionChangeAC.signal, globalAbortSignal]) : this.#selectionChangeAC.signal;',
  ]
  const hunk4 = hunks[3]!
  const hunk5 = hunks[4]!
  const hunk6 = hunks[5]!
  const hunk7 = hunks[6]!
  const hunk8 = hunks[7]!

  const afterSignal = hunk4.post.slice(3)
  const pointerDownBody = ['      isPointerDown = true;', '    }, {', '      signal']
  const hunk5Body = hunk5.post
  const keyupClose = ['    });']
  const hunk6Body = hunk6.post
  const hunk7Body = hunk7.post.slice(0, -2)

  const newEnablePrefix = [
    ...enablePost,
    ...afterSignal,
    ...pointerDownBody,
    ...hunk5Body,
    ...keyupClose,
    ...hunk6Body,
    '      for (let i = 0; i < selection.rangeCount; i++) {',
    '        const range = selection.getRangeAt(i);',
    ...hunk7Body,
    '',
  ].join('\n')

  const curEnableIdx = patched.indexOf(enableHeader)
  const curFirefoxIdx = patched.indexOf(firefoxMarker, curEnableIdx)
  patched = patched.slice(0, curEnableIdx) + newEnablePrefix + patched.slice(curFirefoxIdx)

  // Apply final hunk 8 (legacy endDiv dirty tracking).
  const pre8 = hunk8.pre.join('\n')
  const post8 = hunk8.post.join('\n')
  if (!patched.includes(pre8)) {
    throw new Error(`Final patch hunk did not match TextLayerBuilder:\n${pre8}`)
  }
  patched = patched.replace(pre8, post8)
  return patched
}

async function createHarness(pageCount: number) {
  const doc = new MockDocument()
  const win = new MockWindow()

  class FakeTextLayer {
    textDivs: MockElement[] = []
    textContentItemsStr: string[] = []
    private readonly container: MockElement
    private readonly label: string

    constructor(params: { container: MockElement; textContentSource: { label: string } }) {
      this.container = params.container
      this.label = params.textContentSource.label
    }

    async render(): Promise<void> {
      const span = new MockElement('span')
      span.append(new MockText(this.label))
      const tail = new MockElement('span')
      tail.append(new MockText(`${this.label} tail`))
      this.container.append(span, tail)
      this.textDivs.push(span, tail)
      this.textContentItemsStr.push(this.label, `${this.label} tail`)
    }

    cancel(): void {}
  }

  const classSource = loadPatchedTextLayerBuilderSource()
  const instantiate = new Function(
    'document',
    'window',
    'Node',
    'Range',
    'navigator',
    'getComputedStyle',
    'TextLayer',
    'normalizeUnicode',
    'removeNullCharacters',
    'stopEvent',
    `${classSource}\nreturn TextLayerBuilder;`,
  ) as (...args: unknown[]) => TextLayerBuilderCtor

  const TextLayerBuilder = instantiate(
    doc,
    win,
    { ELEMENT_NODE: NODE_ELEMENT, TEXT_NODE: NODE_TEXT },
    MockRange,
    { userAgent: 'Mozilla/5.0 AppleWebKit/537.36 Chrome/144.0.0.0 Safari/537.36' },
    () => ({ getPropertyValue: () => '' }),
    FakeTextLayer,
    (value: string) => value,
    (value: string) => value,
    (event: MockEvent) => {
      event.preventDefault?.()
      event.stopPropagation?.()
    },
  )

  const pdfViewer = new MockElement('div')
  pdfViewer.className = 'pdfViewer'
  doc.body.append(pdfViewer)

  const composer = new MockElement('div')
  composer.className = 'cm-content'
  const inputText = new MockText('typing in chat composer')
  composer.append(inputText)
  doc.body.append(composer)

  const pages: Array<{
    builder: TextLayerBuilderInstance
    span: MockElement
    text: MockText
    endOfContent: MockElement
  }> = []

  for (let i = 0; i < pageCount; i += 1) {
    const page = new MockElement('div')
    page.className = 'page'
    const builder = new TextLayerBuilder({
      pdfPage: { streamTextContent: () => ({ label: `Page ${i + 1}` }) },
    })
    builder.div.style.width = '600px'
    builder.div.style.height = '800px'
    page.append(builder.div)
    pdfViewer.append(page)
    await builder.render({ viewport: {} })
    const span = builder.div.childNodes[0] as MockElement
    const text = span.childNodes[0] as MockText
    const endOfContent = builder.div.lastElementChild!
    pages.push({ builder, span, text, endOfContent })
  }

  const resetCounters = () => {
    for (const p of pages) {
      p.builder.div.childListMutations = 0
      p.builder.div.lastElementChildReads = 0
      p.builder.div.classList.reads = 0
      p.builder.div.classList.writes = 0
      p.endOfContent.style.reads = 0
      p.endOfContent.style.writes = 0
    }
  }

  const totalReads = (subset = pages) =>
    subset.reduce(
      (sum, p) =>
        sum +
        p.builder.div.lastElementChildReads +
        p.builder.div.classList.reads +
        p.endOfContent.style.reads,
      0,
    )

  const totalWrites = (subset = pages) =>
    subset.reduce(
      (sum, p) =>
        sum +
        p.builder.div.childListMutations +
        p.builder.div.classList.writes +
        p.endOfContent.style.writes,
      0,
    )

  resetCounters()

  const cleanup = () => {
    for (const p of pages) p.builder.cancel()
  }

  return { doc, win, inputText, pages, resetCounters, totalReads, totalWrites, cleanup }
}

describe('pdfjs-dist TextLayerBuilder selection patch (#5609)', () => {
  it('keeps pnpm-lock.yaml patch hash in sync and drops redundant double-scan helpers', () => {
    const patch = readFileSync(PATCH_PATH, 'utf8')
    const hash = createHash('sha256').update(patch).digest('hex')
    const lockfile = readFileSync(LOCKFILE_PATH, 'utf8')

    expect(patch).not.toContain('hasDirtyTextLayer')
    expect(patch).toContain('#dirtyTextLayers')
    expect(lockfile).toContain(`hash: ${hash}`)
    expect(lockfile).toContain(`6.5.438(patch_hash=${hash})`)
  })

  it('performs zero textLayer reads or writes while typing outside a large PDF', async () => {
    const h = await createHarness(20)
    try {
      const caretRange = new MockRange(h.inputText, 5, h.inputText, 5)
      h.doc.selection.setRanges([caretRange])

      for (let i = 0; i < 25; i += 1) {
        h.doc.dispatchEvent({ type: 'selectionchange' })
        h.doc.dispatchEvent({ type: 'keyup' })
      }
      h.doc.dispatchEvent({ type: 'pointerup' })
      h.win.dispatchEvent({ type: 'blur' })

      expect(h.totalReads()).toBe(0)
      expect(h.totalWrites()).toBe(0)
      expect(caretRange.cloneCount).toBe(0)
    } finally {
      h.cleanup()
    }
  })

  it('resets only dirty pages in a single pass for pointer drag, cross-page selection, and clear', async () => {
    const h = await createHarness(20)
    try {
      const p1 = h.pages[1]!
      const p2 = h.pages[2]!
      const p3 = h.pages[3]!
      const cleanPages = h.pages.filter((_, idx) => idx < 1 || idx > 3)

      // Start dragging across pages 2..4 (indices 1..3).
      p1.builder.div.dispatchEvent({ type: 'mousedown' })
      h.doc.dispatchEvent({ type: 'pointerdown' })
      const crossPage = new MockRange(p1.text, 0, p3.text, 4)
      h.doc.selection.setRanges([crossPage], 'Page 2 Page 3 Page 4')
      h.doc.dispatchEvent({ type: 'selectionchange' })

      expect(p1.builder.div.classList.contains('selecting')).toBe(true)
      expect(p2.builder.div.classList.contains('selecting')).toBe(true)
      expect(p3.builder.div.classList.contains('selecting')).toBe(true)
      expect(p3.builder.div.lastElementChild).not.toBe(p3.endOfContent)
      expect(h.totalWrites(cleanPages)).toBe(0)

      // Shrink selection to pages 2..3: only page 4 resets; untouched clean pages are not scanned.
      h.resetCounters()
      const shrunk = new MockRange(p1.text, 0, p2.text, 4)
      h.doc.selection.setRanges([shrunk], 'Page 2 Page 3')
      h.doc.dispatchEvent({ type: 'selectionchange' })

      expect(p3.builder.div.classList.contains('selecting')).toBe(false)
      expect(p3.builder.div.lastElementChild).toBe(p3.endOfContent)
      expect(p3.endOfContent.style.width).toBe('')
      expect(p3.endOfContent.style.height).toBe('')
      expect(h.totalReads(cleanPages)).toBe(0)
      expect(h.totalWrites(cleanPages)).toBe(0)

      // Clear selection via pointerup: only dirty pages 2..3 reset in one pass (each field read once).
      h.resetCounters()
      h.doc.dispatchEvent({ type: 'pointerup' })

      expect(h.totalReads(cleanPages)).toBe(0)
      expect(h.totalWrites(cleanPages)).toBe(0)
      expect(p1.builder.div.lastElementChildReads).toBe(1)
      expect(p1.builder.div.classList.reads).toBe(1)
      expect(p2.builder.div.lastElementChildReads).toBe(1)
      expect(p2.builder.div.classList.reads).toBe(1)
      expect(p1.builder.div.classList.contains('selecting')).toBe(false)
      expect(p2.builder.div.classList.contains('selecting')).toBe(false)

      // Subsequent unrelated typing does zero reads/writes across all 20 pages.
      h.resetCounters()
      h.doc.selection.setRanges([new MockRange(h.inputText, 2, h.inputText, 2)])
      h.doc.dispatchEvent({ type: 'selectionchange' })
      h.doc.dispatchEvent({ type: 'keyup' })
      expect(h.totalReads()).toBe(0)
      expect(h.totalWrites()).toBe(0)
    } finally {
      h.cleanup()
    }
  })

  it('handles canceling a dirty page and clearing empty selection cleanly', async () => {
    const h = await createHarness(5)
    try {
      const p0 = h.pages[0]!
      const p1 = h.pages[1]!

      p0.builder.div.dispatchEvent({ type: 'mousedown' })
      h.doc.dispatchEvent({ type: 'pointerdown' })
      h.doc.selection.setRanges([new MockRange(p0.text, 0, p1.text, 3)])
      h.doc.dispatchEvent({ type: 'selectionchange' })

      // Cancel dirty page 0 mid-selection, then clear selection.
      p0.builder.cancel()
      h.resetCounters()
      h.doc.selection.clear()
      h.doc.dispatchEvent({ type: 'selectionchange' })

      expect(p1.builder.div.classList.contains('selecting')).toBe(false)
      expect(p1.builder.div.lastElementChild).toBe(p1.endOfContent)
      expect(h.totalReads(h.pages.slice(2))).toBe(0)
    } finally {
      h.cleanup()
    }
  })
})
