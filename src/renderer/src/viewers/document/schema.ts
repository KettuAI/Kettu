// What a document holds as the editor sees it: the nodes and marks of its Markdown, each with how
// it reads from Markdown and writes back. The editor adds its views on top; tests and the
// round trip use these alone, which need no page.

import {
  Mark,
  mergeAttributes,
  Node,
  type AnyExtension,
  type JSONContent,
  type NodeViewRenderer,
} from '@tiptap/core'
import type { DOMOutputSpec, Node as PMNode } from '@tiptap/pm/model'
import { NodeSelection, Plugin } from '@tiptap/pm/state'
import { Image, type ImageOptions } from '@tiptap/extension-image'
import { TaskItem, TaskList, type TaskItemOptions } from '@tiptap/extension-list'
import { BlockMath, InlineMath } from '@tiptap/extension-mathematics'
import { TableKit } from '@tiptap/extension-table'
import { StarterKit } from '@tiptap/starter-kit'
import { parseArtifactLink } from '@shared/artifact-links'
import { formatDiagramMarkdown, parseDiagramRef } from '@shared/diagram-embed'
import { formulaSource } from '@renderer/features/session/markdown/formula-copy'
import { drawTex, KATEX_OPTIONS, type TexError } from '@renderer/features/session/markdown/tex'

/** The callouts GitHub's Markdown knows, written `> [!NOTE]`. */
export const CALLOUT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type CalloutKind = (typeof CALLOUT_KINDS)[number]

const CALLOUT_START = /^ {0,3}> ?\[!(note|tip|important|warning|caution)\]([^\n]*)(?:\n|$)/i

/** The lines of a quote after its first, while they keep its `>`; a blank line ends it. */
function quoteLines(src: string): string {
  let end = 0
  for (;;) {
    const next = src.indexOf('\n', end)
    const line = next < 0 ? src.slice(end) : src.slice(end, next)
    if (!/^ {0,3}>/.test(line)) return src.slice(0, end)
    end = next < 0 ? src.length : next + 1
    if (next < 0) return src.slice(0, end)
  }
}

/** How the editor draws a callout's head: its kind's word and icon, which writing never sees. */
export interface CalloutOptions {
  heads: Partial<Record<CalloutKind, { label: string; icon: DOMOutputSpec }>>
}

/** A callout: a quote that opens with `[!NOTE]` or another kind, drawn as a tinted box. */
export const Callout = Node.create<CalloutOptions>({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,

  addOptions() {
    return { heads: {} }
  },

  addAttributes() {
    return {
      kind: { default: 'note' satisfies CalloutKind },
      // Words after the marker on its line, which some writers use as a title.
      title: { default: '' },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-callout]',
        getAttrs: (element) => ({
          kind: (element as HTMLElement).dataset.callout ?? 'note',
          title: (element as HTMLElement).dataset.title ?? '',
        }),
      },
    ]
  },

  renderHTML({ node }) {
    const attrs = { 'data-callout': node.attrs.kind, 'data-title': node.attrs.title || undefined }
    const head = this.options.heads[node.attrs.kind as CalloutKind]
    if (!head) return ['div', attrs, 0]
    return [
      'div',
      attrs,
      [
        'div',
        { class: 'kd-callout-head', contenteditable: 'false' },
        head.icon,
        ['span', {}, (node.attrs.title as string) || head.label],
      ],
      ['div', { class: 'kd-callout-body' }, 0],
    ]
  },

  markdownTokenizer: {
    name: 'callout',
    level: 'block',
    start: (src: string) => {
      const match = /^ {0,3}> ?\[!/m.exec(src)
      return match ? match.index : -1
    },
    tokenize: (src, _tokens, lexer) => {
      const head = CALLOUT_START.exec(src)
      if (!head) return undefined
      const rest = quoteLines(src.slice(head[0].length))
      const inner = rest
        .split('\n')
        .map((line) => line.replace(/^ {0,3}> ?/, ''))
        .join('\n')
      return {
        type: 'callout',
        raw: head[0] + rest,
        kind: head[1]!.toLowerCase(),
        title: head[2]!.trim(),
        tokens: lexer.blockTokens(inner),
      }
    },
  },

  parseMarkdown: (token, helpers) => {
    const parse = helpers.parseBlockChildren ?? helpers.parseChildren
    const content = parse(token.tokens ?? [])
    return helpers.createNode(
      'callout',
      { kind: token.kind as string, title: (token.title as string | undefined) ?? '' },
      content.length > 0 ? content : [{ type: 'paragraph' }],
    )
  },

  renderMarkdown: (node: JSONContent, h) => {
    const title = node.attrs?.title ? ` ${node.attrs.title as string}` : ''
    const head = `> [!${String(node.attrs?.kind ?? 'note').toUpperCase()}]${title}`
    const body = (node.content ?? []).map((child, index) =>
      (h.renderChild?.(child, index) ?? h.renderChildren([child]))
        .split('\n')
        .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
        .join('\n'),
    )
    return [head, body.join('\n>\n')].filter((part) => part !== '').join('\n')
  },
})

const FOOTNOTE_LABEL = /^[^\]\s^]{1,40}$/

/** A footnote's mark in the text, `[^label]`, drawn as its number raised. */
export const FootnoteReference = Node.create({
  name: 'footnoteReference',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return { label: { default: '1' } }
  },

  parseHTML() {
    return [
      {
        tag: 'sup[data-footnote]',
        getAttrs: (element) => ({ label: (element as HTMLElement).dataset.footnote ?? '1' }),
      },
    ]
  },

  renderHTML({ node }) {
    return ['sup', { 'data-footnote': node.attrs.label }, String(node.attrs.label)]
  },

  markdownTokenizer: {
    name: 'footnoteReference',
    level: 'inline',
    start: (src: string) => src.indexOf('[^'),
    tokenize: (src) => {
      const match = /^\[\^([^\]\s^]{1,40})\](?!:)/.exec(src)
      if (!match) return undefined
      return { type: 'footnoteReference', raw: match[0], label: match[1] }
    },
  },

  parseMarkdown: (token, helpers) =>
    helpers.createNode('footnoteReference', { label: token.label as string }),

  renderMarkdown: (node: JSONContent) => `[^${String(node.attrs?.label ?? '1')}]`,
})

/** A footnote's words, `[^label]: words`, drawn small with its number. */
export const FootnoteDefinition = Node.create({
  name: 'footnoteDefinition',
  group: 'block',
  content: 'inline*',
  defining: true,

  addAttributes() {
    return { label: { default: '1' } }
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-footnote-definition]',
        getAttrs: (element) => ({
          label: (element as HTMLElement).dataset.footnoteDefinition ?? '1',
        }),
      },
    ]
  },

  renderHTML({ node }) {
    return ['div', { 'data-footnote-definition': node.attrs.label }, 0]
  },

  markdownTokenizer: {
    name: 'footnoteDefinition',
    level: 'block',
    start: (src: string) => {
      const match = /^ {0,3}\[\^/m.exec(src)
      return match ? match.index : -1
    },
    tokenize: (src, _tokens, lexer) => {
      // One paragraph: the line and the indented lines that continue it.
      const match = /^ {0,3}\[\^([^\]\s^]{1,40})\]:[ \t]*([^\n]*(?:\n(?: {2,}|\t)[^\n]+)*)\n?/.exec(
        src,
      )
      if (!match || !FOOTNOTE_LABEL.test(match[1]!)) return undefined
      const words = match[2]!.replace(/\n[ \t]+/g, '\n')
      return {
        type: 'footnoteDefinition',
        raw: match[0],
        label: match[1],
        text: words,
        tokens: lexer.inlineTokens(words),
      }
    },
  },

  parseMarkdown: (token, helpers) =>
    helpers.createNode(
      'footnoteDefinition',
      { label: token.label as string },
      helpers.parseInline(token.tokens ?? []),
    ),

  renderMarkdown: (node: JSONContent, h) =>
    `[^${String(node.attrs?.label ?? '1')}]: ${h.renderChildren(node.content ?? []).replace(/\n/g, '\n    ')}`,
})

/**
 * A block kept as its Markdown: what the editor cannot write back as it was written, such as raw
 * HTML or a link definition. It is never typed in and is written back byte for byte.
 */
export const RawBlock = Node.create<{
  /** Draws a block whose Markdown the editor reads but cannot write back, such as a mixed list. */
  draw: ((source: string, kind: string) => HTMLElement | null) | null
  /** 是否允许作为整块原子节点被选中；只读预览应关闭，避免单击触发整块 NodeSelection。 */
  selectable: boolean
}>({
  name: 'rawBlock',
  group: 'block',
  atom: true,
  selectable() {
    return this.options.selectable
  },
  draggable: false,

  addOptions() {
    return { draw: null, selectable: true }
  },

  addNodeView() {
    const draw = this.options.draw
    if (!draw) return null
    return ({ node, editor }) => {
      const drawn = draw(String(node.attrs.source), String(node.attrs.kind))
      // 只读态放行浏览器原生鼠标与文本划选事件，避免 ProseMirror 单击捕获为整块选区。
      const stopEvent = () => !editor.isEditable
      if (!drawn) {
        const dom = document.createElement('div')
        dom.dataset.raw = String(node.attrs.kind)
        const pre = document.createElement('pre')
        pre.textContent = String(node.attrs.source)
        dom.append(pre)
        return { dom, stopEvent }
      }
      drawn.dataset.raw = String(node.attrs.kind)
      drawn.dataset.drawn = ''
      drawn.contentEditable = 'false'
      return { dom: drawn, ignoreMutation: () => true, stopEvent }
    }
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (tr) => {
          // 只读态禁止派发指向 rawBlock 的整块 NodeSelection，保留内部局部文本拖选能力。
          if (
            !this.editor.isEditable &&
            tr.selectionSet &&
            tr.selection instanceof NodeSelection &&
            tr.selection.node.type.name === this.name
          ) {
            return false
          }
          return true
        },
      }),
    ]
  },

  addAttributes() {
    return {
      source: { default: '' },
      // The parser's name for the block, which says how it shows.
      kind: { default: '' },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-raw]',
        getAttrs: (element) => ({
          source: (element as HTMLElement).textContent ?? '',
          kind: (element as HTMLElement).dataset.raw ?? '',
        }),
      },
    ]
  },

  renderHTML({ node }) {
    return ['div', { 'data-raw': node.attrs.kind }, ['pre', {}, String(node.attrs.source)]]
  },

  renderMarkdown: (node: JSONContent) => String(node.attrs?.source ?? ''),
})

const INLINE_KATEX_OPTIONS = { ...KATEX_OPTIONS, displayMode: false } as const
const BLOCK_KATEX_OPTIONS = { ...KATEX_OPTIONS, displayMode: true } as const

/** 可作为块级数学公式渲染的围栏代码块语言标识。 */
const MATH_CODE_LANGUAGES = new Set(['math', 'latex', 'tex'])

/** 判断围栏代码块的语言标识是否属于数学公式语言（大小写不敏感）。 */
export function isMathCodeLanguage(language: string | null | undefined): boolean {
  return !!language && MATH_CODE_LANGUAGES.has(language.trim().toLowerCase())
}

/** 判断 `src[index]` 前方是否存在奇数个连续反斜杠（即处于转义状态）。 */
function isEscaped(src: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && src[i] === '\\'; i--) slashes++
  return (slashes & 1) === 1
}

/** 判断字符是否为水平空白或换行。 */
function isWhitespaceChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

/** 判断自 `nlIndex`（指向 `\n`）起是否构成段落分隔空行（`\n[ \t]*\r?\n`）。 */
function isBlankLineBreak(src: string, nlIndex: number): boolean {
  let j = nlIndex + 1
  while (j < src.length && (src[j] === ' ' || src[j] === '\t' || src[j] === '\r')) j++
  return j < src.length && src[j] === '\n'
}

/** 在 `src` 中定位最早出现的未转义行内公式起点（`$`、`\\(` 或 `\\[`）。 */
function findInlineMathStart(src: string): number {
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === '$') {
      if (!isEscaped(src, i)) return i
    } else if (ch === '\\') {
      const next = src[i + 1]
      if ((next === '(' || next === '[') && !isEscaped(src, i)) return i
    }
  }
  return -1
}

type InlineMathToken =
  { type: 'inlineMath'; raw: string; latex: string } | { type: 'text'; raw: string; text: string }

/** 解析行内 `\(...\)` 或 `\[...\]` 公式（不跨反引号与空行，兼容内部 `\\` 换行）；空公式按原文保留。 */
function tokenizeBackslashInlineMath(src: string): InlineMathToken | undefined {
  const opener = src[1]
  if (src[0] !== '\\' || (opener !== '(' && opener !== '[')) return undefined
  const closer = opener === '(' ? ')' : ']'
  for (let i = 2; i < src.length; i++) {
    const ch = src[i]
    if (ch === '`') return undefined
    if (ch === '\n' && isBlankLineBreak(src, i)) return undefined
    if (ch === '\\') {
      const next = src[i + 1]
      if (next === closer) {
        const raw = src.slice(0, i + 2)
        const latex = src.slice(2, i).trim()
        if (!latex) return { type: 'text', raw, text: raw }
        return { type: 'inlineMath', raw, latex }
      }
      // 连续两个反斜杠（如 LaTeX 换行 `\\`）作为整体跳过，避免误把 `\\)` 识别为闭合。
      if (next === '\\') i++
    }
  }
  return undefined
}

/** 解析嵌入段落中的行内 `$$...$$` 公式（不跨反引号与空行，兼容内部 `\$`）；空公式与连续 3+ `$` 整段按原文保留。 */
function tokenizeDoubleDollarInlineMath(src: string): InlineMathToken | undefined {
  if (!src.startsWith('$$')) return undefined
  // 连续 3 个及以上 `$`（如 `$$$$`）整段作为普通文本消耗，防止尾部 `$$` 被误当成后续公式起点。
  if (src[2] === '$') {
    let runEnd = 3
    while (src[runEnd] === '$') runEnd++
    const raw = src.slice(0, runEnd)
    return { type: 'text', raw, text: raw }
  }
  for (let i = 2; i < src.length; i++) {
    const ch = src[i]
    if (ch === '`') return undefined
    if (ch === '\n' && isBlankLineBreak(src, i)) return undefined
    if (ch === '\\') {
      const next = src[i + 1]
      if (next && next !== '\n' && next !== '`') i++
      continue
    }
    if (ch === '$') {
      let runEnd = i + 1
      while (src[runEnd] === '$') runEnd++
      if (runEnd - i === 2) {
        const raw = src.slice(0, runEnd)
        const latex = src.slice(2, i).trim()
        // 空公式 `$$ $$` 必须整段作为普通文本消耗，防止其闭合 `$$` 与后文另一个 `$$` 配对吞掉正文。
        if (!latex) return { type: 'text', raw, text: raw }
        return { type: 'inlineMath', raw, latex }
      }
      i = runEnd - 1
    }
  }
  return undefined
}

const SHELL_VAR_SEPARATOR = /^[,;:/([{=|+、，；：（【《]$/
const SHELL_VAR_START = /^[A-Za-z_{]$/
const SHELL_VAR_BODY = /^(?:[A-Za-z_][A-Za-z0-9_]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/

/** 解析遵循 Pandoc 规则的单 `$...$` 行内公式（避免误判 `$5 and $10` 价格、相邻 shell 变量与跨反引号代码）。 */
function tokenizeSingleDollarInlineMath(
  src: string,
): { type: 'inlineMath'; raw: string; latex: string } | undefined {
  if (src[0] !== '$' || src[1] === '$' || !src[1]) return undefined
  if (src[1] === '`' || isWhitespaceChar(src[1])) return undefined
  for (let i = 1; i < src.length; i++) {
    const ch = src[i]
    if (ch === '`') return undefined
    if (ch === '\n' && isBlankLineBreak(src, i)) return undefined
    if (ch === '\\') {
      const next = src[i + 1]
      if (next && next !== '\n' && next !== '`') i++
      continue
    }
    if (ch === '$') {
      const prev = src[i - 1]
      if (isWhitespaceChar(prev)) return undefined
      const after = src[i + 1]
      if (after === '$' || (after !== undefined && after >= '0' && after <= '9')) return undefined
      const body = src.slice(1, i)
      if (
        after !== undefined &&
        SHELL_VAR_START.test(after) &&
        ((prev !== undefined && SHELL_VAR_SEPARATOR.test(prev)) || SHELL_VAR_BODY.test(body))
      ) {
        return undefined
      }
      const latex = body.trim()
      if (!latex) return undefined
      return { type: 'inlineMath', raw: src.slice(0, i + 1), latex }
    }
  }
  return undefined
}

/** 判断从 `index` 到行尾（`\r?\n` 或字符串结尾）是否仅含水平空白，并返回包含换行的行尾偏移。 */
function trailingBlankLineEnd(src: string, index: number): number {
  let i = index
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i++
  if (i === src.length) return i
  if (src[i] === '\r' && src[i + 1] === '\n') return i + 2
  if (src[i] === '\n') return i + 1
  return -1
}

/** 返回从 `start` 起当前行的内容结束位置（不含 `\r?\n`）及下一行起始位置。 */
function lineBounds(src: string, start: number): { end: number; next: number } {
  const nl = src.indexOf('\n', start)
  if (nl < 0) return { end: src.length, next: src.length }
  const end = nl > start && src[nl - 1] === '\r' ? nl - 1 : nl
  return { end, next: nl + 1 }
}

/**
 * 在 `src` 开头（允许 0–3 空格缩进）匹配独立的块级公式 `$$...$$` 或 `\[...\]`（单行或多行）。
 * 若同一行闭合标记后仍有正文内容，返回 `null`，交由段落 + 行内公式规则处理。
 */
export function matchBlockMath(src: string): { raw: string; latex: string } | null {
  let indent = 0
  while (indent < 3 && src[indent] === ' ') indent++
  const isDollar = src.startsWith('$$', indent) && src[indent + 2] !== '$'
  const isBracket = !isDollar && src.startsWith('\\[', indent)
  if (!isDollar && !isBracket) return null

  const openerEnd = indent + 2
  const first = lineBounds(src, openerEnd)

  // 1. 尝试单行块级公式：闭合标记位于同一行且其后到行尾仅有空白。
  if (isDollar) {
    for (let i = openerEnd; i < first.end; i++) {
      const ch = src[i]
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === '$' && src[i + 1] === '$' && src[i + 2] !== '$') {
        const lineEnd = trailingBlankLineEnd(src, i + 2)
        if (lineEnd < 0) return null
        const latex = src.slice(openerEnd, i).trim()
        return latex ? { raw: src.slice(0, lineEnd), latex } : null
      }
    }
  } else {
    for (let i = openerEnd; i < first.end; i++) {
      if (src[i] === '\\') {
        if (src[i + 1] === ']') {
          const lineEnd = trailingBlankLineEnd(src, i + 2)
          if (lineEnd < 0) return null
          const latex = src.slice(openerEnd, i).trim()
          return latex ? { raw: src.slice(0, lineEnd), latex } : null
        }
        if (src[i + 1] === '\\') i++
      }
    }
  }

  // 2. 多行块级公式：向下逐行寻找独立闭合行或行尾闭合标记。
  if (first.next >= src.length) return null
  let pos = first.next
  while (pos < src.length) {
    const { end, next } = lineBounds(src, pos)
    let trimEnd = end
    while (trimEnd > pos && (src[trimEnd - 1] === ' ' || src[trimEnd - 1] === '\t')) trimEnd--

    if (isDollar) {
      let lineIndent = pos
      while (lineIndent < trimEnd && lineIndent - pos < 3 && src[lineIndent] === ' ') lineIndent++
      if (trimEnd - lineIndent === 2 && src.startsWith('$$', lineIndent)) {
        const latex = src.slice(openerEnd, pos).trim()
        return latex ? { raw: src.slice(0, next), latex } : null
      }
      if (
        trimEnd >= pos + 2 &&
        src[trimEnd - 2] === '$' &&
        src[trimEnd - 1] === '$' &&
        src[trimEnd - 3] !== '$' &&
        !isEscaped(src, trimEnd - 2)
      ) {
        const latex = src.slice(openerEnd, trimEnd - 2).trim()
        return latex ? { raw: src.slice(0, next), latex } : null
      }
    } else {
      let lineIndent = pos
      while (lineIndent < trimEnd && lineIndent - pos < 3 && src[lineIndent] === ' ') lineIndent++
      if (trimEnd - lineIndent === 2 && src.startsWith('\\]', lineIndent)) {
        const latex = src.slice(openerEnd, pos).trim()
        return latex ? { raw: src.slice(0, next), latex } : null
      }
      if (
        trimEnd >= pos + 2 &&
        src[trimEnd - 2] === '\\' &&
        src[trimEnd - 1] === ']' &&
        !isEscaped(src, trimEnd - 2)
      ) {
        const latex = src.slice(openerEnd, trimEnd - 2).trim()
        return latex ? { raw: src.slice(0, next), latex } : null
      }
    }

    if (next <= pos) break
    pos = next
  }
  return null
}

/** Writes the formula source with KaTeX's error span marked, never leaving the container blank. */
function renderMathErrorSource(target: HTMLElement, latex: string, error: TexError): void {
  const doc = target.ownerDocument
  const code = doc.createElement('code')
  code.title = error.message
  const shown = latex || '$$'
  const start = latex ? error.start : 0
  const end = latex ? error.end : shown.length
  const before = shown.slice(0, start)
  const bad = shown.slice(start, end)
  const after = shown.slice(end)
  if (before) code.append(before)
  if (bad) {
    const mark = doc.createElement('mark')
    mark.textContent = bad
    code.append(mark)
  }
  if (after) code.append(after)
  target.replaceChildren(code)
}

// 对齐对话区的行内数学公式识别能力：支持 Pandoc 规则单 `$...$`、`\(...\)`、行内 `\[...\]` 与行内 `$$...$$`。
const InlineMaths = InlineMath.extend({
  extendNodeSchema(extension) {
    return extension.name === InlineMath.name
      ? { leafText: (node: PMNode) => formulaSource(String(node.attrs.latex ?? ''), false) }
      : {}
  },
  renderText({ node }) {
    return formulaSource(String(node.attrs.latex ?? ''), false)
  },
  markdownTokenizer: {
    name: 'inlineMath',
    level: 'inline',
    start: (src: string) => findInlineMathStart(src),
    tokenize: (src: string) =>
      tokenizeBackslashInlineMath(src) ??
      tokenizeDoubleDollarInlineMath(src) ??
      tokenizeSingleDollarInlineMath(src),
  },
  addNodeView() {
    return ({ node, getPos }) => {
      const latex = String(node.attrs.latex ?? '')
      const wrapper = document.createElement('span')
      wrapper.className = 'tiptap-mathematics-render'
      if (this.editor.isEditable) wrapper.classList.add('tiptap-mathematics-render--editable')
      wrapper.dataset.type = 'inline-math'
      wrapper.setAttribute('data-latex', latex)
      const error = drawTex(latex, false, wrapper)
      if (error) {
        renderMathErrorSource(wrapper, latex, error)
        wrapper.classList.add('inline-math-error')
      }
      const handleClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = getPos()
        if (pos == null) return
        this.options.onClick?.(node, pos)
      }
      if (this.options.onClick) wrapper.addEventListener('click', handleClick)
      return {
        dom: wrapper,
        destroy() {
          wrapper.removeEventListener('click', handleClick)
        },
      }
    }
  },
})

// 扩展块级数学公式：支持 0–3 空格缩进、内部 `\$`、多行 display 环境及 `\[...\]` 语法。
const BlockMaths = BlockMath.extend({
  extendNodeSchema(extension) {
    return extension.name === BlockMath.name
      ? { leafText: (node: PMNode) => formulaSource(String(node.attrs.latex ?? ''), true) }
      : {}
  },
  renderText({ node }) {
    return formulaSource(String(node.attrs.latex ?? ''), true)
  },
  markdownTokenizer: {
    name: 'blockMath',
    level: 'block',
    start: (src: string) => {
      const match = /^ {0,3}(?:\$\$(?!\$)|\\\[)/m.exec(src)
      return match ? match.index : -1
    },
    tokenize: (src: string) => {
      const matched = matchBlockMath(src)
      if (!matched) return undefined
      return { type: 'blockMath', raw: matched.raw, latex: matched.latex }
    },
  },
  addNodeView() {
    return ({ node, getPos }) => {
      const latex = String(node.attrs.latex ?? '')
      const wrapper = document.createElement('div')
      const inner = document.createElement('div')
      wrapper.className = 'tiptap-mathematics-render'
      if (this.editor.isEditable) wrapper.classList.add('tiptap-mathematics-render--editable')
      inner.className = 'block-math-inner'
      wrapper.dataset.type = 'block-math'
      wrapper.setAttribute('data-latex', latex)
      const error = drawTex(latex, true, inner)
      if (error) {
        renderMathErrorSource(wrapper, latex, error)
        wrapper.classList.add('block-math-error')
      } else {
        wrapper.append(inner)
      }
      const handleClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = getPos()
        if (pos == null) return
        this.options.onClick?.(node, pos)
      }
      if (this.options.onClick) wrapper.addEventListener('click', handleClick)
      return {
        dom: wrapper,
        destroy() {
          wrapper.removeEventListener('click', handleClick)
        },
      }
    }
  },
})

/**
 * 为 `rawBlock` 的静态序列化 DOM 补齐 KaTeX 公式渲染：
 * `DOMSerializer.fromSchema` 只会输出空的 `[data-type="*-math"]` 节点及原始 `pre > code`，
 * 此函数将其水合为真实的 KaTeX DOM，渲染失败时保留原 LaTeX 源码而非空白。
 */
export function hydrateRawMath(container: HTMLElement, draw: typeof drawTex = drawTex): void {
  const doc = container.ownerDocument
  for (const el of Array.from(
    container.querySelectorAll<HTMLElement>('span[data-type="inline-math"]'),
  )) {
    const latex = el.getAttribute('data-latex') ?? ''
    el.classList.add('tiptap-mathematics-render')
    const error = draw(latex, false, el)
    if (error) {
      renderMathErrorSource(el, latex, error)
      el.classList.add('inline-math-error')
    } else {
      el.classList.remove('inline-math-error')
    }
  }
  for (const el of Array.from(
    container.querySelectorAll<HTMLElement>('div[data-type="block-math"]'),
  )) {
    const latex = el.getAttribute('data-latex') ?? ''
    el.classList.add('tiptap-mathematics-render')
    const inner = doc.createElement('div')
    inner.className = 'block-math-inner'
    const error = draw(latex, true, inner)
    if (error) {
      renderMathErrorSource(el, latex, error)
      el.classList.add('block-math-error')
    } else {
      el.classList.remove('block-math-error')
      el.replaceChildren(inner)
    }
  }
  for (const pre of Array.from(container.querySelectorAll<HTMLElement>('pre'))) {
    const code = pre.querySelector('code')
    if (!code) continue
    const langMatch = /\blanguage-([^\s]+)/i.exec(code.className)
    if (!langMatch || !isMathCodeLanguage(langMatch[1])) continue
    const latex = (code.textContent ?? '').trim()
    if (!latex) continue
    const wrapper = doc.createElement('div')
    wrapper.className = 'tiptap-mathematics-render kd-math-block'
    wrapper.dataset.type = 'block-math'
    wrapper.dataset.latex = latex
    const inner = doc.createElement('div')
    inner.className = 'block-math-inner'
    if (draw(latex, true, inner) === null) {
      wrapper.append(inner)
      pre.replaceWith(wrapper)
    }
  }
}

// 放宽行内代码 mark 互斥规则（仅排斥自身）并降低优先级使其始终作为最内层 mark，
// 兼容 GFM 加粗/斜体/删除线/链接与行内代码共存且确保 Markdown 往返序列化层级正确。
// When inlineImages is enabled, keep single-image paragraphs wrapped so inline image nodes remain
// valid inside block containers (doc, blockquote, callout, listItem, taskItem, tableCell).
function documentStarterKit(inlineImages: boolean) {
  return StarterKit.extend({
    addExtensions() {
      return (this.parent?.() ?? []).map((extension) => {
        if (extension.type === 'mark' && extension.name === 'code') {
          return (extension as Mark).extend({ excludes: 'code', priority: 50 })
        }
        if (inlineImages && extension.type === 'node' && extension.name === 'paragraph') {
          return (extension as Node).extend({
            parseMarkdown(token, helpers) {
              const tokens = token.tokens ?? []
              const content = helpers.parseInline(tokens)
              if (
                tokens.length === 1 &&
                tokens[0]?.type === 'text' &&
                (tokens[0].raw === '&nbsp;' ||
                  tokens[0].text === '&nbsp;' ||
                  tokens[0].raw === '\u00a0' ||
                  tokens[0].text === '\u00a0') &&
                content.length === 1 &&
                content[0]?.type === 'text' &&
                (content[0].text === '&nbsp;' || content[0].text === '\u00a0')
              ) {
                return helpers.createNode('paragraph', undefined, [])
              }
              return helpers.createNode('paragraph', undefined, content)
            },
          })
        }
        return extension
      })
    },
  })
}

const DocumentStarterKit = documentStarterKit(false)
const InlineImageDocumentStarterKit = documentStarterKit(true)

const DIAGRAM_EMBED_START = /^ {0,3}!\[[^\r\n\]]*\]\(<?kettu:\/\/artifact\//m
const DIAGRAM_EMBED_LINE =
  /^ {0,3}!\[([^\]\r\n]*)\]\(<?(kettu:\/\/artifact\/[^)\s>]+)>?\)[ \t]*(?:\r?\n|$)/

/** A live embedded diagram artifact (`![Title](kettu://artifact/<id>[/page/<pageId>])`). */
export const DiagramEmbed = Node.create<{ nodeView: NodeViewRenderer | null }>({
  name: 'diagramEmbed',
  group: 'block',
  atom: true,
  draggable: false,
  selectable() {
    return this.editor?.isEditable ?? false
  },

  addOptions() {
    return { nodeView: null }
  },

  addAttributes() {
    return {
      id: { default: '' },
      page: { default: '' },
      alt: { default: '' },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'figure[data-diagram-embed]',
        getAttrs: (element) => {
          const el = element as HTMLElement
          return {
            id: el.dataset.diagramId ?? '',
            page: el.dataset.diagramPage ?? '',
            alt: el.dataset.diagramAlt ?? '',
          }
        },
      },
    ]
  },

  renderHTML({ node }) {
    return [
      'figure',
      {
        'data-diagram-embed': '',
        'data-diagram-id': String(node.attrs.id ?? ''),
        'data-diagram-page': String(node.attrs.page ?? ''),
        'data-diagram-alt': String(node.attrs.alt ?? ''),
      },
    ]
  },

  addNodeView() {
    return this.options.nodeView ?? null
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (tr) => {
          if (
            !this.editor.isEditable &&
            tr.selectionSet &&
            tr.selection instanceof NodeSelection &&
            tr.selection.node.type.name === this.name
          ) {
            return false
          }
          return true
        },
      }),
    ]
  },

  markdownTokenizer: {
    name: 'diagramEmbed',
    level: 'block',
    start: (src: string) => {
      const match = DIAGRAM_EMBED_START.exec(src)
      return match ? match.index : -1
    },
    tokenize: (src) => {
      const match = DIAGRAM_EMBED_LINE.exec(src)
      if (!match) return undefined
      const ref = parseDiagramRef(match[2]!)
      if (!ref) return undefined
      return {
        type: 'diagramEmbed',
        raw: match[0],
        id: ref.id,
        page: ref.page ?? '',
        alt: match[1] ?? '',
      }
    },
  },

  parseMarkdown: (token, helpers) =>
    helpers.createNode('diagramEmbed', {
      id: String(token.id ?? ''),
      page: String(token.page ?? ''),
      alt: String(token.alt ?? ''),
    }),

  renderMarkdown: (node: JSONContent) => {
    const id = String(node.attrs?.id ?? '')
    const page = String(node.attrs?.page ?? '')
    const alt = String(node.attrs?.alt ?? '')
    return formatDiagramMarkdown({ id, ...(page ? { page } : {}) }, alt)
  },
})

const DocumentImage = Image.extend<ImageOptions & { nodeView: NodeViewRenderer | null }>({
  addOptions() {
    return {
      ...this.parent?.(),
      inline: false,
      allowBase64: false,
      HTMLAttributes: {},
      resize: false,
      nodeView: null,
    }
  },
  addNodeView() {
    return this.options.nodeView ?? null
  },
})

interface DocumentTaskItemOptions extends TaskItemOptions {
  readOnly: boolean
}

/**
 * Task list item whose checkbox becomes non-interactive (`disabled`, non-focusable) whenever the
 * document is read-only while preserving its native checkbox role, checked state, and label for
 * assistive technology.
 */
const DocumentTaskItem = TaskItem.extend<DocumentTaskItemOptions>({
  addOptions() {
    const parent = this.parent?.()
    return {
      nested: true,
      HTMLAttributes: {},
      taskListTypeName: 'taskList',
      ...parent,
      readOnly: false,
    }
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'li',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { 'data-type': this.name }),
      [
        'label',
        [
          'input',
          {
            type: 'checkbox',
            checked: node.attrs.checked ? 'checked' : null,
            ...(this.options.readOnly ? { disabled: 'disabled', tabindex: '-1' } : {}),
          },
        ],
        ['span'],
      ],
      ['div', 0],
    ]
  },
  addNodeView() {
    const parentView = this.parent?.()
    if (!parentView) return null
    return (props) => {
      const view = parentView(props)
      const checkbox = view.dom.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (!checkbox) return view
      const syncReadOnly = () => {
        const isReadOnly =
          this.options.readOnly || (!props.editor.isEditable && !this.options.onReadOnlyChecked)
        checkbox.disabled = isReadOnly
        if (isReadOnly) checkbox.tabIndex = -1
        else checkbox.removeAttribute('tabindex')
      }
      syncReadOnly()
      const onUpdate = () => syncReadOnly()
      props.editor.on('update', onUpdate)
      const parentUpdate = view.update
      const parentDestroy = view.destroy
      return {
        ...view,
        update: (updatedNode, decorations, innerDecorations) => {
          const kept = parentUpdate
            ? parentUpdate(updatedNode, decorations, innerDecorations)
            : true
          if (kept) syncReadOnly()
          return kept
        },
        destroy: () => {
          props.editor.off('update', onUpdate)
          parentDestroy?.()
        },
      }
    }
  },
})

/** What the editor adds to how nodes draw and answer clicks; the Markdown never sees it. */
export interface DocumentViews {
  heads?: CalloutOptions['heads']
  /** Draws a block kept as written; null draws its Markdown as text. */
  drawRaw?: (source: string, kind: string) => HTMLElement | null
  /** 是否允许 rawBlock 在节点层面触发 NodeSelection（默认 true，纯只读预览可设为 false）。 */
  rawSelectable?: boolean
  /** A formula clicked, to change its LaTeX. */
  onMaths?: (node: PMNode, pos: number) => void
  /** Renders a live embedded diagram block in the document viewer. */
  diagramNodeView?: NodeViewRenderer
  /** Renders a standalone image (used to give baked published diagrams wide/scroll framing). */
  imageNodeView?: NodeViewRenderer
  /** Treats Markdown images as inline nodes (used by read-only file previews so inline, linked, list, and table images render natively). */
  inlineImages?: boolean
  /** Renders task-list checkboxes as read-only (`disabled`, non-focusable) in static/read-only views. */
  readOnlyTaskItems?: boolean
}

/** Every extension the document's schema is made of, with their Markdown. */
export function documentExtensions({
  heads = {},
  onMaths,
  drawRaw,
  rawSelectable = true,
  diagramNodeView,
  imageNodeView,
  inlineImages = false,
  readOnlyTaskItems = false,
}: DocumentViews = {}): AnyExtension[] {
  return [
    (inlineImages ? InlineImageDocumentStarterKit : DocumentStarterKit).configure({
      // Markdown has no underline.
      underline: false,
      // A link opens in the whole frame, where Kettu catches it and offers the browser;
      // internal `kettu://artifact/...` links are kept here and handed to the host on click.
      link: {
        openOnClick: false,
        autolink: false,
        linkOnPaste: true,
        isAllowedUri: (url, ctx) => parseArtifactLink(url) !== null || ctx.defaultValidate(url),
        HTMLAttributes: { target: '_self', rel: 'noreferrer', class: null },
      },
      heading: { levels: [1, 2, 3, 4, 5, 6] },
    }),
    TableKit.configure({ table: { resizable: false, renderWrapper: true } }),
    TaskList,
    DocumentTaskItem.configure({ nested: true, readOnly: readOnlyTaskItems }),
    DocumentImage.configure({
      inline: inlineImages,
      allowBase64: false,
      HTMLAttributes: inlineImages ? { 'data-md-image': '' } : {},
      nodeView: imageNodeView ?? null,
    }),
    DiagramEmbed.configure({ nodeView: diagramNodeView ?? null }),
    InlineMaths.configure({ onClick: onMaths, katexOptions: INLINE_KATEX_OPTIONS }),
    BlockMaths.configure({ onClick: onMaths, katexOptions: BLOCK_KATEX_OPTIONS }),
    Callout.configure({ heads }),
    FootnoteReference,
    FootnoteDefinition,
    RawBlock.configure({ draw: drawRaw ?? null, selectable: rawSelectable }),
  ]
}
