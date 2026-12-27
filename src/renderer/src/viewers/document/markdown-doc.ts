// `document.md` in and out of the editor without changing what nobody typed in. The Markdown is cut
// into its top-level blocks; each becomes one node of the editor, or a raw block kept as written
// when the editor could not write it back with the same meaning. Writing keeps the source of every
// block whose node is unchanged, byte for byte, and writes only the nodes that changed, so opening
// a document never makes a version and an edit changes only the blocks it touched.

import { decodeHtmlEntities, getSchema, type JSONContent } from '@tiptap/core'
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
  const out: Record<string, unknown> = {}
  if (token.type !== undefined) {
    out.type = token.type === 'text' && token.tokens ? 'paragraph' : token.type
  }
  for (const [key, value] of Object.entries(token)) {
    // An autolink has no title where the same link written out has a null one.
    if (key === 'type' || MANNER.has(key) || value === null || value === undefined) continue
    if ((key === 'text' || key === 'mainContent') && Array.isArray(token.tokens)) continue
    if (key === 'tokens' && Array.isArray(value)) out.tokens = inline(value as Token[])
    else if (key === 'items' || key === 'header' || key === 'rows') out[key] = deep(value)
    else if (typeof value === 'string') {
      out[key] =
        key === 'text' && token.type !== 'code'
          ? words(token.type === 'text' ? decodeHtmlEntities(value) : value)
          : value
    } else if (typeof value !== 'object' || value === null) out[key] = value
    else out[key] = deep(value)
  }
  return out
}

function deep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deep)
  if (value && typeof value === 'object') {
    return 'type' in value || Array.isArray((value as Token).tokens)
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
      const part = String(token.text ?? '')
      run = (run ?? '') + (token.type === 'text' ? decodeHtmlEntities(part) : part)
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

interface MarkdownSentinels {
  codeWs: string
  amp: string
  lt: string
  gt: string
  lbr: string
  rbr: string
  escAmp: string
  escLt: string
  escGt: string
  escLbr: string
  escLinkLbr: string
  escLinkRbr: string
}

/** Matches HTML entities decoded by @tiptap/core's decodeHtmlEntities. */
const DECODED_HTML_ENTITY_START = /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|(?:lt|gt|quot|amp));/
const HTML_TAG_OR_COMMENT_START = /^<(?:!--|\/?[A-Za-z]|!|\?)/
const AUTOLINK_START =
  /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+)>/
const FOOTNOTE_REF_START = /^\[\^[^\]\s^]{1,40}\](?!:)/
const TASK_CHECKBOX_START = /^\[[ xX]\](?=\s|$)/
const CALLOUT_MARKER_START = /^\[!(?:note|tip|important|warning|caution)\]/i
const REF_DEF_START = /^\[[^\]\n]+\]:/
const SPECIAL_MARKDOWN_CHARS = /[&<>[\]]/

/** Picks unused private-use sentinels absent from `node` and TipTap's own U+E000/U+E001 markers. */
function pickMarkdownSentinels(node: JSONContent): MarkdownSentinels {
  const keys: Array<keyof MarkdownSentinels> = [
    'codeWs',
    'amp',
    'lt',
    'gt',
    'lbr',
    'rbr',
    'escAmp',
    'escLt',
    'escGt',
    'escLbr',
    'escLinkLbr',
    'escLinkRbr',
  ]
  const picked: string[] = []
  for (let code = 0xe100; code <= 0xf8ff && picked.length < keys.length; code++) {
    const ch = String.fromCharCode(code)
    if (ch === TABLE_MATH_PIPE_MASK || containsChar(node, ch)) continue
    picked.push(ch)
  }
  let extra = 0x100000
  while (picked.length < keys.length) {
    const ch = String.fromCodePoint(extra++)
    if (!containsChar(node, ch)) picked.push(ch)
  }
  const result = {} as Record<keyof MarkdownSentinels, string>
  keys.forEach((key, index) => {
    result[key] = picked[index]!
  })
  return result as MarkdownSentinels
}

function restoreMarkdownSentinels(text: string, s: MarkdownSentinels): string {
  const map = new Map<string, string>([
    [s.amp, '&'],
    [s.lt, '<'],
    [s.gt, '>'],
    [s.lbr, '['],
    [s.rbr, ']'],
    [s.escAmp, '\\&'],
    [s.escLt, '\\<'],
    [s.escGt, '\\>'],
    [s.escLbr, '\\['],
    [s.escLinkLbr, '&#91;'],
    [s.escLinkRbr, '&#93;'],
  ])
  let out = ''
  for (const ch of text) {
    out += map.get(ch) ?? ch
  }
  return out
}

function linkKeyOf(node: JSONContent): string | null {
  const link = node.marks?.find((mark) => mark.type === 'link')
  if (!link) return null
  return JSON.stringify(link.attrs ?? null)
}

/** Finds the matching `]` for `text[openIndex] === '['`, or -1 when unbalanced. */
function findMatchingBracket(text: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

interface InlineChunk {
  index: number
  start: number
  end: number
  linkKey: string | null
  hasMarks: boolean
  isCode: boolean
  isText: boolean
}

/**
 * Replaces `&`, `<`, `>`, `[`, and `]` in non-code text nodes with sentinels that bypass
 * `@tiptap/markdown`'s blanket HTML-entity encoding and `\[...\]` escaping, escaping only where
 * CommonMark/GFM or Kettu's math/callout/footnote syntax would otherwise misparse them.
 */
function protectInlineContent(
  children: JSONContent[],
  parentType: string,
  containerType: string | null,
  isFirstChildInContainer: boolean,
  s: MarkdownSentinels,
): { content: JSONContent[]; protected: boolean } {
  const hasCandidate = children.some(
    (child) =>
      child.type === 'text' &&
      child.text &&
      !child.marks?.some((mark) => mark.type === 'code') &&
      SPECIAL_MARKDOWN_CHARS.test(child.text),
  )
  if (!hasCandidate) return { content: children, protected: false }

  const chunks: InlineChunk[] = []
  let blockText = ''
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!
    const start = blockText.length
    if (child.type === 'hardBreak') {
      blockText += '\n'
      chunks.push({
        index: i,
        start,
        end: blockText.length,
        linkKey: null,
        hasMarks: false,
        isCode: false,
        isText: false,
      })
    } else if (child.type === 'text') {
      const isCode = Boolean(child.marks?.some((mark) => mark.type === 'code'))
      const text = child.text ?? ''
      blockText += isCode ? 'X'.repeat(text.length) : text
      chunks.push({
        index: i,
        start,
        end: blockText.length,
        linkKey: linkKeyOf(child),
        hasMarks: Boolean(child.marks?.length),
        isCode,
        isText: true,
      })
    } else {
      blockText += 'X'
      chunks.push({
        index: i,
        start,
        end: blockText.length,
        linkKey: linkKeyOf(child),
        hasMarks: Boolean(child.marks?.length),
        isCode: false,
        isText: false,
      })
    }
  }

  // Balance brackets across each contiguous link span so unmatched brackets use numeric entities
  // (never `\]`, which could pair with an earlier `\[` into inline math).
  const unmatchedLinkLbr = new Set<number>()
  const unmatchedLinkRbr = new Set<number>()
  for (let c = 0; c < chunks.length;) {
    const key = chunks[c]!.linkKey
    if (key === null) {
      c++
      continue
    }
    const spanStart = c
    while (c < chunks.length && chunks[c]!.linkKey === key) c++
    const stack: number[] = []
    for (let k = spanStart; k < c; k++) {
      const chunk = chunks[k]!
      if (!chunk.isText || chunk.isCode) continue
      for (let pos = chunk.start; pos < chunk.end; pos++) {
        const ch = blockText[pos]
        if (ch === '[') stack.push(pos)
        else if (ch === ']') {
          if (stack.length > 0) stack.pop()
          else unmatchedLinkRbr.add(pos)
        }
      }
    }
    for (const pos of stack) unmatchedLinkLbr.add(pos)
  }

  const inTableCell = containerType === 'tableCell' || containerType === 'tableHeader'
  const lineStartPossible = parentType === 'paragraph' && !inTableCell
  const inListItemStart = isFirstChildInContainer && containerType === 'listItem'
  const inBlockquoteStart = isFirstChildInContainer && containerType === 'blockquote'
  const inTaskItemFirstLine = isFirstChildInContainer && containerType === 'taskItem'

  let changed = false
  let lineStart = 0
  let lineIndex = 0
  let lineHasPrefixNode = false

  const nextContent = children.map((child, i) => {
    const chunk = chunks[i]!
    if (child.type === 'hardBreak') {
      lineStart = chunk.end
      lineIndex++
      lineHasPrefixNode = false
      return child
    }
    if (!chunk.isText || chunk.isCode || !child.text) {
      lineHasPrefixNode = true
      return child
    }

    const rawText = child.text
    if (!SPECIAL_MARKDOWN_CHARS.test(rawText)) {
      if (chunk.hasMarks || rawText.trim() !== '') lineHasPrefixNode = true
      return child
    }

    const lineEndIdx = blockText.indexOf('\n', lineStart)
    const currentLineEnd = lineEndIdx < 0 ? blockText.length : lineEndIdx
    let out = ''
    let nodeChanged = false

    for (let offset = 0; offset < rawText.length; offset++) {
      const pos = chunk.start + offset
      const ch = rawText[offset]!
      const atLineStart =
        lineStartPossible &&
        !(lineIndex === 0 && inTaskItemFirstLine) &&
        !lineHasPrefixNode &&
        !chunk.hasMarks &&
        pos - lineStart <= 3 &&
        /^ *$/.test(blockText.slice(lineStart, pos))

      if (ch === '&') {
        const rest = blockText.slice(pos)
        out += DECODED_HTML_ENTITY_START.test(rest) ? s.escAmp : s.amp
        nodeChanged = true
      } else if (ch === '<') {
        const restLine = blockText.slice(pos, currentLineEnd)
        const needsEscape =
          AUTOLINK_START.test(restLine) ||
          (HTML_TAG_OR_COMMENT_START.test(restLine) &&
            (atLineStart || restLine.indexOf('>', 1) > 0))
        out += needsEscape ? s.escLt : s.lt
        nodeChanged = true
      } else if (ch === '>') {
        out += atLineStart ? s.escGt : s.gt
        nodeChanged = true
      } else if (ch === '[') {
        const restBlock = blockText.slice(pos)
        const restLine = blockText.slice(pos, currentLineEnd)
        if (chunk.linkKey !== null) {
          out +=
            unmatchedLinkLbr.has(pos) || FOOTNOTE_REF_START.test(restBlock) ? s.escLinkLbr : s.lbr
        } else {
          const closePos = findMatchingBracket(blockText, pos)
          const afterClose = closePos >= 0 ? blockText[closePos + 1] : undefined
          const needsEscape =
            afterClose === '(' ||
            afterClose === '[' ||
            FOOTNOTE_REF_START.test(restBlock) ||
            (atLineStart &&
              (REF_DEF_START.test(restLine) ||
                (lineIndex === 0 && inListItemStart && TASK_CHECKBOX_START.test(restLine)) ||
                (lineIndex === 0 && inBlockquoteStart && CALLOUT_MARKER_START.test(restLine))))
          out += needsEscape ? s.escLbr : s.lbr
        }
        nodeChanged = true
      } else if (ch === ']') {
        if (chunk.linkKey !== null) {
          out += unmatchedLinkRbr.has(pos) ? s.escLinkRbr : s.rbr
        } else {
          out += s.rbr
        }
        nodeChanged = true
      } else {
        out += ch
      }
    }

    if (chunk.hasMarks || rawText.trim() !== '') lineHasPrefixNode = true
    if (!nodeChanged) return child
    changed = true
    return { ...child, text: out }
  })

  return changed
    ? { content: nextContent, protected: true }
    : { content: children, protected: false }
}

const INLINE_CONTAINERS = new Set(['paragraph', 'heading', 'footnoteDefinition'])

function protectMarkdownText(
  node: JSONContent,
  s: MarkdownSentinels,
  containerType: string | null = null,
  isFirstChild = false,
): { node: JSONContent; protected: boolean } {
  if (!node.content?.length || node.type === 'codeBlock') return { node, protected: false }
  if (node.type && INLINE_CONTAINERS.has(node.type)) {
    const next = protectInlineContent(node.content, node.type, containerType, isFirstChild, s)
    return next.protected
      ? { node: { ...node, content: next.content }, protected: true }
      : { node, protected: false }
  }
  let changed = false
  const content = node.content.map((child, index) => {
    const next = protectMarkdownText(child, s, node.type ?? null, index === 0)
    if (next.protected) changed = true
    return next.node
  })
  return changed ? { node: { ...node, content }, protected: true } : { node, protected: false }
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
    const sentinels = pickMarkdownSentinels(node)
    const guardedCode = protectCodeWhitespace(node, sentinels.codeWs)
    const guardedText = protectMarkdownText(guardedCode.node, sentinels)
    const serialized = this.manager
      .serialize({ type: 'doc', content: [guardedText.node] })
      .replace(/^\n+|\n+$/g, '')
    const withoutCodeWs = guardedCode.protected
      ? serialized.replaceAll(sentinels.codeWs, '')
      : serialized
    return guardedText.protected
      ? restoreMarkdownSentinels(withoutCodeWs, sentinels)
      : withoutCodeWs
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
