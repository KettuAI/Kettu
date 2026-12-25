// `document.md` in and out of the editor without changing what nobody typed in. The Markdown is cut
// into its top-level blocks; each becomes one node of the editor, or a raw block kept as written
// when the editor could not write it back with the same meaning. Writing keeps the source of every
// block whose node is unchanged, byte for byte, and writes only the nodes that changed, so opening
// a document never makes a version and an edit changes only the blocks it touched.

import { getSchema, type JSONContent } from '@tiptap/core'
import { MarkdownManager } from '@tiptap/markdown'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import { markdownBlocks, type MarkdownBlock } from '@shared/artifact-document'
import { matchStandaloneDiagramLine } from '@shared/diagram-embed'
import {
  maskTableMathPipes,
  restoreTableMathPipeString,
  splitClosedHtmlBeforeTable,
  TABLE_MATH_PIPE_MASK,
} from '@shared/markdown-table-math'
import { documentExtensions, matchBlockMath } from './schema'

/** Blocks Markdown has no node for, kept as written. */
const RAW_KINDS = new Set(['HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock'])

/** A block as the document held it: its source, and how its node writes. */
export interface Unit {
  source: string
  canonical: string
}

/** What the next write keeps: the blocks as last read or written and what lies between them. */
export interface Base {
  lead: string
  units: Unit[]
  /** The text between each block and the next. */
  gaps: string[]
  tail: string
}

export interface Read {
  /** The editor's document. */
  content: JSONContent
  sources: string[]
  gaps: string[]
  lead: string
  tail: string
  /** Link reference definitions extracted from the document for resolving reference images/links. */
  definitions: string
}

export interface Written {
  text: string
  /** Where each top-level node of the document starts in `text`. */
  offsets: number[]
  base: Base
}

type Token = { type?: string; [key: string]: unknown }

// Fields of marked's tokens that say how a block was written, not what it says.
const MANNER = new Set(['raw', 'loose', 'codeBlockStyle', 'escaped', 'block', 'pre'])

/** Inline tokens whose words run together: one text run, however they were escaped or split. */
const TEXT_TOKENS = new Set(['text', 'escape'])

/**
 * What a token says, without how it was written: plain words with their spaces collapsed, list
 * and table structure, link targets, code and its language. Two blocks with the same say the
 * same.
 */
function meaning(token: Token): unknown {
  const out: Record<string, unknown> = {
    type: token.type === 'text' && token.tokens ? 'paragraph' : token.type,
  }
  for (const [key, value] of Object.entries(token)) {
    // An autolink has no title where the same link written out has a null one.
    if (key === 'type' || MANNER.has(key) || value === null || value === undefined) continue
    if (key === 'text' && Array.isArray(token.tokens)) continue
    if (key === 'tokens' && Array.isArray(value)) out.tokens = inline(value as Token[])
    else if (key === 'items' || key === 'header' || key === 'rows') out[key] = deep(value)
    else if (typeof value === 'string')
      out[key] = key === 'text' && token.type !== 'code' ? words(value) : value
    else if (typeof value !== 'object' || value === null) out[key] = value
    else out[key] = deep(value)
  }
  return out
}

function deep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deep)
  if (value && typeof value === 'object') {
    return 'type' in value
      ? meaning(value as Token)
      : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)]))
  }
  return value
}

function words(text: string): string {
  return text.replace(/\s+/g, ' ')
}

/** A run of tokens with neighbouring words joined, so escapes and splits do not count. */
function inline(tokens: Token[]): unknown[] {
  const out: unknown[] = []
  let run: string | null = null
  const flush = () => {
    if (run !== null && run !== '') out.push({ type: 'words', text: words(run) })
    run = null
  }
  for (const token of tokens) {
    if (token.type === 'space') continue
    if (TEXT_TOKENS.has(token.type ?? '') && !Array.isArray(token.tokens)) {
      run = (run ?? '') + String(token.text ?? '')
      continue
    }
    flush()
    out.push(meaning(token))
  }
  flush()
  return out
}

/** Soft line breaks show as spaces in Markdown, so the editor holds them as spaces. */
function softBreaks(node: JSONContent, code = false): JSONContent {
  const inCode = code || node.type === 'codeBlock'
  if (node.type === 'text' && !inCode && !node.marks?.some((m) => m.type === 'code')) {
    return node.text?.includes('\n') ? { ...node, text: node.text.replace(/\n/g, ' ') } : node
  }
  if (!node.content) return node
  return { ...node, content: node.content.map((child) => softBreaks(child, inCode)) }
}

/** 更新一段行文本对行内反引号跨行状态的影响（`openFenceLen === 0` 表示不在反引号代码片段内）。 */
function advanceInlineBackticks(line: string, openFenceLen: number): number {
  let state = openFenceLen
  for (let i = 0; i < line.length;) {
    if (line[i] !== '`') {
      i++
      continue
    }
    let run = 1
    while (i + run < line.length && line[i + run] === '`') run++
    if (state === 0) state = run
    else if (state === run) state = 0
    i += run
  }
  return state
}

/**
 * 将 `@lezer/markdown`（仅 GFM）合并进同一 `Paragraph` 块内、紧邻正文（无空行）的
 * 独立块级公式（`$$...$$` / `\[...\]`）按原文精确字节偏移拆分为独立 `MathBlock`，
 * 确保紧邻正文的块级公式既可走 `BlockMaths` 渲染，又能在未修改时保持字节级无损写回。
 */
export function documentBlocks(text: string): MarkdownBlock[] {
  const rawBlocks = markdownBlocks(text)
  const out: MarkdownBlock[] = []
  for (const block of rawBlocks) {
    if (block.kind === 'HTMLBlock') {
      const slice = text.slice(block.from, block.to)
      const htmlSplit = splitClosedHtmlBeforeTable(slice)
      if (htmlSplit) {
        out.push({ from: block.from, to: block.from + htmlSplit.htmlEnd, kind: 'HTMLBlock' })
        const tailBase = block.from + htmlSplit.tableStart
        const tailSlice = slice.slice(htmlSplit.tableStart)
        for (const sub of markdownBlocks(tailSlice)) {
          out.push({ from: tailBase + sub.from, to: tailBase + sub.to, kind: sub.kind })
        }
        continue
      }
      out.push(block)
      continue
    }
    if (block.kind !== 'Paragraph') {
      out.push(block)
      continue
    }
    const slice = text.slice(block.from, block.to)
    if (!slice.includes('$$') && !slice.includes('\\[') && !slice.includes('kettu://')) {
      out.push(block)
      continue
    }
    let pos = 0
    let paraStart = -1
    let paraEnd = -1
    let backticks = 0
    let split = false
    const parts: MarkdownBlock[] = []
    const flushPara = () => {
      if (paraStart >= 0 && paraEnd > paraStart) {
        parts.push({ from: block.from + paraStart, to: block.from + paraEnd, kind: 'Paragraph' })
      }
      paraStart = -1
      paraEnd = -1
    }
    while (pos < slice.length) {
      const nl = slice.indexOf('\n', pos)
      const lineEnd = nl < 0 ? slice.length : nl > pos && slice[nl - 1] === '\r' ? nl - 1 : nl
      const next = nl < 0 ? slice.length : nl + 1
      const line = slice.slice(pos, lineEnd)
      const diagram = backticks === 0 ? matchStandaloneDiagramLine(line) : null
      if (diagram) {
        flushPara()
        parts.push({ from: block.from + pos, to: block.from + lineEnd, kind: 'DiagramEmbed' })
        split = true
        pos = next
        continue
      }
      const matched = backticks === 0 ? matchBlockMath(slice.slice(pos)) : null
      if (matched) {
        flushPara()
        let mathEnd = pos + matched.raw.length
        while (mathEnd > pos && (slice[mathEnd - 1] === '\n' || slice[mathEnd - 1] === '\r')) {
          mathEnd--
        }
        parts.push({ from: block.from + pos, to: block.from + mathEnd, kind: 'MathBlock' })
        split = true
        pos += matched.raw.length
        continue
      }
      if (paraStart < 0) paraStart = pos
      paraEnd = lineEnd
      backticks = advanceInlineBackticks(line, backticks)
      pos = next
    }
    flushPara()
    if (split && parts.length > 0) out.push(...parts)
    else out.push(block)
  }
  return out
}

/** The link definitions a block needs to read its reference links, which are blocks of their own. */
export function definitionsOf(text: string): string {
  return markdownBlocks(text)
    .filter((block) => block.kind === 'LinkReference')
    .map((block) => text.slice(block.from, block.to))
    .filter((source) => !/^ {0,3}\[\^/.test(source))
    .join('\n')
}

function raw(source: string, kind: string): JSONContent {
  return { type: 'rawBlock', attrs: { source, kind } }
}

/** 检查节点树文本中是否已包含指定占位字符。 */
function containsChar(node: JSONContent, char: string): boolean {
  if (node.type === 'text' && node.text?.includes(char)) return true
  if (!node.content) return false
  return node.content.some((child) => containsChar(child, char))
}

/** 选取节点树文本中不存在的 Unicode 私有区哨兵字符，用于序列化期间保护行内代码首尾空白。 */
function pickCodeWhitespaceSentinel(node: JSONContent): string {
  for (let code = 0xe000; code <= 0xf8ff; code++) {
    const ch = String.fromCharCode(code)
    if (!containsChar(node, ch)) return ch
  }
  return '\u{100000}'
}

/**
 * 在序列化前为带首尾空白的行内代码（`code` mark）文本节点注入非空白哨兵，
 * 避免 `@tiptap/markdown` 的 `expelMarkWhitespace` 把空格移出反引号外侧破坏语义；
 * 同时遵循 CommonMark §6.1：若非全空白代码同时以空格起止，额外补足首尾各 1 个空格以抵消解析剥离。
 */
function protectCodeWhitespace(
  node: JSONContent,
  sentinel: string,
): { node: JSONContent; protected: boolean } {
  if (
    node.type === 'text' &&
    node.text &&
    node.marks?.some((mark) => mark.type === 'code') &&
    (/^\s/.test(node.text) || /\s$/.test(node.text))
  ) {
    let text = node.text
    const leadsSpace = text.startsWith(' ')
    const trailsSpace = text.endsWith(' ')
    if (leadsSpace && trailsSpace && text.trim() !== '') {
      text = ` ${text} `
    }
    const prefix = /^\s/.test(text) ? sentinel : ''
    const suffix = /\s$/.test(text) ? sentinel : ''
    return { node: { ...node, text: `${prefix}${text}${suffix}` }, protected: true }
  }
  if (!node.content) return { node, protected: false }
  let changed = false
  const content = node.content.map((child) => {
    const next = protectCodeWhitespace(child, sentinel)
    if (next.protected) changed = true
    return next.node
  })
  return changed ? { node: { ...node, content }, protected: true } : { node, protected: false }
}

function restoreTokenTableMathPipes(value: unknown): unknown {
  if (typeof value === 'string') return restoreTableMathPipeString(value)
  if (Array.isArray(value)) return value.map(restoreTokenTableMathPipes)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = restoreTokenTableMathPipes(v)
    return out
  }
  return value
}

function restoreJsonTableMathPipes(node: JSONContent): JSONContent {
  let changed = false
  let nextText = node.text
  if (typeof nextText === 'string' && nextText.includes(TABLE_MATH_PIPE_MASK)) {
    nextText = restoreTableMathPipeString(nextText)
    changed = true
  }
  let nextAttrs = node.attrs
  if (
    nextAttrs &&
    typeof nextAttrs.latex === 'string' &&
    nextAttrs.latex.includes(TABLE_MATH_PIPE_MASK)
  ) {
    nextAttrs = { ...nextAttrs, latex: restoreTableMathPipeString(nextAttrs.latex) }
    changed = true
  }
  let nextContent = node.content
  if (nextContent) {
    let childChanged = false
    const mapped = nextContent.map((child) => {
      const restored = restoreJsonTableMathPipes(child)
      if (restored !== child) childChanged = true
      return restored
    })
    if (childChanged) {
      nextContent = mapped
      changed = true
    }
  }
  if (!changed) return node
  return {
    ...node,
    ...(nextText !== undefined ? { text: nextText } : {}),
    ...(nextAttrs !== undefined ? { attrs: nextAttrs } : {}),
    ...(nextContent !== undefined ? { content: nextContent } : {}),
  }
}

/** Reads and writes a document's Markdown with one schema; make one per page and keep it. */
export class DocumentCodec {
  readonly schema: Schema
  private readonly manager: MarkdownManager
  // A node never changes, so how it writes is worked out once.
  private readonly written = new WeakMap<PMNode, string>()

  constructor(options?: { inlineImages?: boolean; readOnlyTaskItems?: boolean }) {
    const extensions = documentExtensions({
      inlineImages: options?.inlineImages === true,
      readOnlyTaskItems: options?.readOnlyTaskItems === true,
    })
    this.schema = getSchema(extensions)
    this.manager = new MarkdownManager({ extensions })
  }

  /** How a node writes as Markdown on its own. */
  canonical(node: JSONContent): string {
    if (node.type === 'rawBlock') return String(node.attrs?.source ?? '')
    if (node.type === 'paragraph' && !node.content?.length) return ''
    const sentinel = pickCodeWhitespaceSentinel(node)
    const guarded = protectCodeWhitespace(node, sentinel)
    const serialized = this.manager
      .serialize({ type: 'doc', content: [guarded.node] })
      .replace(/^\n+|\n+$/g, '')
    return guarded.protected ? serialized.replaceAll(sentinel, '') : serialized
  }

  private canonicalOf(node: PMNode): string {
    let text = this.written.get(node)
    if (text === undefined) {
      text = this.canonical(node.toJSON() as JSONContent)
      this.written.set(node, text)
    }
    return text
  }

  private lex(source: string): Token[] {
    const marked = this.manager.instance
    const prepared = maskTableMathPipes(source)
    const tokens = (new marked.Lexer(marked.defaults).lex(prepared) as unknown as Token[]).filter(
      (token) => token.type !== 'space' && token.type !== 'def',
    )
    return prepared !== source ? (restoreTokenTableMathPipes(tokens) as Token[]) : tokens
  }

  /** Whether `written` says what `source` says, both read with the document's link definitions. */
  private same(source: string, written: string, definitions: string): boolean {
    const tail = definitions ? `\n\n${definitions}\n` : ''
    return (
      JSON.stringify(this.lex(source + tail).map(meaning)) ===
      JSON.stringify(this.lex(written + tail).map(meaning))
    )
  }

  /** One block as the node the editor shows, or a raw block when it cannot write it back. */
  private block(
    source: string,
    kind: string,
    definitions: string,
    strict = true,
    keepRaw?: (source: string, kind: string) => boolean,
  ): JSONContent {
    if (RAW_KINDS.has(kind)) return raw(source, kind)
    if (kind === 'LinkReference' && !/^ {0,3}\[\^/.test(source)) return raw(source, kind)
    if (keepRaw?.(source, kind)) return raw(source, kind)
    try {
      const tail = definitions ? `\n\n${definitions}\n` : ''
      const prepared = maskTableMathPipes(source)
      const parsed = (this.manager.parse(prepared + tail).content ?? []).filter(
        (node) => !(node.type === 'paragraph' && !node.content?.length),
      )
      const nodes = prepared !== source ? parsed.map(restoreJsonTableMathPipes) : parsed
      if (nodes.length !== 1) return raw(source, kind)
      const node = softBreaks(nodes[0]!)
      this.schema.nodeFromJSON(node).check()
      if (!strict) return node
      return this.same(source, this.canonical(node), definitions) ? node : raw(source, kind)
    } catch {
      return raw(source, kind)
    }
  }

  /** A block's Markdown as the nodes it reads as, however many, to draw a block kept as written. */
  nodesOf(source: string, definitions = ''): JSONContent[] {
    const tail = definitions ? `\n\n${definitions}\n` : ''
    const prepared = maskTableMathPipes(source)
    const parsed = (this.manager.parse(prepared + tail).content ?? []).filter(
      (node) => !(node.type === 'paragraph' && !node.content?.length),
    )
    return prepared !== source ? parsed.map(restoreJsonTableMathPipes) : parsed
  }

  private readBlocks(
    text: string,
    strict: boolean,
    keepRaw?: (source: string, kind: string) => boolean,
  ): Read {
    const blocks = documentBlocks(text)
    const definitions = definitionsOf(text)
    const content: JSONContent[] = []
    const sources: string[] = []
    const gaps: string[] = []
    blocks.forEach((block, i) => {
      const source = text.slice(block.from, block.to)
      content.push(this.block(source, block.kind, definitions, strict, keepRaw))
      sources.push(source)
      const next = blocks[i + 1]
      if (next) gaps.push(text.slice(block.to, next.from))
    })
    const lead = blocks.length ? text.slice(0, blocks[0]!.from) : text
    const tail = blocks.length ? text.slice(blocks[blocks.length - 1]!.to) : ''
    return { content: { type: 'doc', content }, sources, gaps, lead, tail, definitions }
  }

  read(text: string): Read {
    return this.readBlocks(text, true)
  }

  /**
   * 面向只读预览的宽松读取路径：跳过面向无损写回的 `same()` 往返等价降级守卫，
   * 仅保留无对应 schema 的块及 `keepRaw` 指定保留的块为 `rawBlock`。
   */
  readForView(text: string, keepRaw?: (source: string, kind: string) => boolean): Read {
    return this.readBlocks(text, false, keepRaw)
  }

  /** What the next write keeps, once `read` became `doc` in the editor. */
  base(read: Read, doc: PMNode): Base {
    const units: Unit[] = []
    doc.forEach((node, _offset, index) => {
      const source = read.sources[index]
      if (source !== undefined) units.push({ source, canonical: this.canonicalOf(node) })
    })
    // An editor that added or dropped a node keeps nothing it cannot place.
    if (units.length !== read.sources.length) return { lead: '', units: [], gaps: [], tail: '\n' }
    return { lead: read.lead, units, gaps: read.gaps, tail: read.tail }
  }

  /** The document as Markdown, keeping every unchanged block as it was written. */
  write(doc: PMNode, base: Base): Written {
    const now: string[] = []
    doc.forEach((node) => now.push(this.canonicalOf(node)))
    const kept = align(
      base.units.map((u) => u.canonical),
      now,
    )
    let text = ''
    const offsets: number[] = []
    const units: Unit[] = []
    const gaps: string[] = []
    let previous: number | null = null
    let any = false
    now.forEach((canonical, j) => {
      if (canonical === '') {
        offsets.push(text.length)
        return
      }
      const i = kept[j]!
      const source = i >= 0 ? base.units[i]!.source : canonical
      let gap = '\n\n'
      if (!any) gap = base.lead
      else if (i >= 0 && previous !== null && previous >= 0 && i === previous + 1) {
        gap = base.gaps[previous] ?? '\n\n'
      }
      if (any) gaps.push(gap)
      text += gap
      offsets.push(text.length)
      text += source
      units.push({ source, canonical })
      previous = i
      any = true
    })
    // A document written from nothing ends its last line.
    const tail = any ? (base.units.length > 0 ? base.tail : '\n') : ''
    text += tail
    return { text, offsets, base: { lead: any ? base.lead : '', units, gaps, tail } }
  }
}

/**
 * For each of `now`, the index of the same entry of `was` kept in order, or -1 for a new one: a
 * longest common subsequence, after the shared start and end, which most edits leave long.
 */
export function align(was: readonly string[], now: readonly string[]): number[] {
  const out = new Array<number>(now.length).fill(-1)
  let start = 0
  while (start < was.length && start < now.length && was[start] === now[start]) {
    out[start] = start
    start++
  }
  let endWas = was.length
  let endNow = now.length
  while (endWas > start && endNow > start && was[endWas - 1] === now[endNow - 1]) {
    endWas--
    endNow--
    out[endNow] = endWas
  }
  const n = endWas - start
  const m = endNow - start
  if (n === 0 || m === 0) return out
  const width = m + 1
  const table = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        was[start + i] === now[start + j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
    }
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (was[start + i] === now[start + j]) {
      out[start + j] = start + i
      i++
      j++
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) i++
    else j++
  }
  return out
}

/** A run of blocks one side replaced: `from` to `to` of the base, by `blocks`. */
interface Hunk {
  from: number
  to: number
  blocks: string[]
}

function hunks(base: readonly string[], side: readonly string[]): Hunk[] {
  const kept = align(base, side)
  const out: Hunk[] = []
  let next = 0
  let pending: string[] = []
  kept.forEach((i, j) => {
    if (i < 0) {
      pending.push(side[j]!)
      return
    }
    if (i > next || pending.length) out.push({ from: next, to: i, blocks: pending })
    pending = []
    next = i + 1
  })
  if (next < base.length || pending.length)
    out.push({ from: next, to: base.length, blocks: pending })
  return out
}

/**
 * The user's blocks and another writer's, both changed from `base`, as one list: what only one
 * side changed taken from it, and where both changed the same blocks, the user's, with the place
 * of each such block in the result.
 */
export function mergeBlocks(
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
): { blocks: string[]; clashes: number[] } {
  const ours = hunks(base, mine)
  const others = hunks(base, theirs)
  const blocks: string[] = []
  const clashes: number[] = []
  let at = 0
  let a = 0
  let b = 0
  const copyTo = (end: number) => {
    while (at < end) blocks.push(base[at++]!)
  }
  while (a < ours.length || b < others.length) {
    const x = ours[a]
    const y = others[b]
    const overlap =
      x &&
      y &&
      (x.from < y.to || (x.from === y.from && x.to === y.to)) &&
      (y.from < x.to || (x.from === y.from && x.to === y.to))
    if (x && y && overlap) {
      // Both changed these blocks: the user's words stay, marked.
      const from = Math.min(x.from, y.from)
      copyTo(from)
      for (const block of x.blocks) {
        clashes.push(blocks.length)
        blocks.push(block)
      }
      at = Math.max(at, x.to, y.to)
      a++
      b++
      continue
    }
    const take = !y || (x && x.from <= y.from) ? x! : y
    copyTo(take.from)
    blocks.push(...take.blocks)
    at = Math.max(at, take.to)
    if (take === x) a++
    else b++
  }
  copyTo(base.length)
  return { blocks, clashes }
}

/** A document's blocks, each as written, for a merge. */
export function blocksOf(text: string): string[] {
  return documentBlocks(text).map((block) => text.slice(block.from, block.to))
}
