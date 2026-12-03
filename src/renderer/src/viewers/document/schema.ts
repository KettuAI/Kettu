// What a document holds as the editor sees it: the nodes and marks of its Markdown, each with how
// it reads from Markdown and writes back. The editor adds its views on top; tests and the
// round trip use these alone, which need no page.

import { Node, type AnyExtension, type JSONContent } from '@tiptap/core'
import type { DOMOutputSpec, Node as PMNode } from '@tiptap/pm/model'
import { Image } from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { BlockMath, InlineMath } from '@tiptap/extension-mathematics'
import { TableKit } from '@tiptap/extension-table'
import { StarterKit } from '@tiptap/starter-kit'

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
}>({
  name: 'rawBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return { draw: null }
  },

  addNodeView() {
    const draw = this.options.draw
    if (!draw) return null
    return ({ node }) => {
      const drawn = draw(String(node.attrs.source), String(node.attrs.kind))
      if (!drawn) {
        const dom = document.createElement('div')
        dom.dataset.raw = String(node.attrs.kind)
        const pre = document.createElement('pre')
        pre.textContent = String(node.attrs.source)
        dom.append(pre)
        return { dom }
      }
      drawn.dataset.raw = String(node.attrs.kind)
      drawn.dataset.drawn = ''
      drawn.contentEditable = 'false'
      return { dom: drawn, ignoreMutation: () => true }
    }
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

// Inline maths only where it cannot be a price: `$` then no space, and a closing `$` after no space
// and before no digit, so "$5 and $10" stays text.
const InlineMaths = InlineMath.extend({
  markdownTokenizer: {
    name: 'inlineMath',
    level: 'inline',
    start: (src: string) => src.indexOf('$'),
    tokenize: (src: string) => {
      const match = /^\$(?!\$)(?=\S)((?:\\.|[^$\\\n])*?\S)\$(?![\d$])/.exec(src)
      if (!match) return undefined
      return { type: 'inlineMath', raw: match[0], latex: match[1]!.trim() }
    },
  },
})

/** What the editor adds to how nodes draw and answer clicks; the Markdown never sees it. */
export interface DocumentViews {
  heads?: CalloutOptions['heads']
  /** Draws a block kept as written; null draws its Markdown as text. */
  drawRaw?: (source: string, kind: string) => HTMLElement | null
  /** A formula clicked, to change its LaTeX. */
  onMaths?: (node: PMNode, pos: number) => void
}

/** Every extension the document's schema is made of, with their Markdown. */
export function documentExtensions({
  heads = {},
  onMaths,
  drawRaw,
}: DocumentViews = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      // Markdown has no underline.
      underline: false,
      // A link opens in the whole frame, where Kettu catches it and offers the browser.
      link: {
        openOnClick: false,
        autolink: false,
        linkOnPaste: true,
        HTMLAttributes: { target: '_self', rel: 'noreferrer', class: null },
      },
      heading: { levels: [1, 2, 3, 4, 5, 6] },
    }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Image.configure({ inline: false, allowBase64: false }),
    InlineMaths.configure({ onClick: onMaths }),
    BlockMath.configure({ onClick: onMaths }),
    Callout.configure({ heads }),
    FootnoteReference,
    FootnoteDefinition,
    RawBlock.configure({ draw: drawRaw ?? null }),
  ]
}
