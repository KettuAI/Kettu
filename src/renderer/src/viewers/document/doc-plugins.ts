// What the editor draws over the document's own nodes and never writes: the window's marks (what
// changed, the block a comment is on, the room for that comment, the section an agent is writing),
// colored code, code blocks' heads, drawn diagrams and the captions under pictures. It also keeps the section an agent
// is writing from being typed in.

import {
  ArrowExpand01Icon,
  Copy01Icon,
  SourceCodeIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { Extension } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state'
import {
  Decoration,
  DecorationSet,
  type EditorView,
  type NodeView,
  type ViewMutationRecord,
} from '@tiptap/pm/view'
import type { DocQuoteRange } from '@shared/artifact-comments'
import { hashDocumentText } from '@shared/artifact-runtime/document-sheet'
import { snippet } from '@shared/artifact-runtime/page-messages'
import { wordDiff } from '@shared/word-diff'
import { drawTex, renderTex } from '@renderer/features/session/markdown/tex'
import { plainLines } from './agent-cursor'
import { isMathCodeLanguage } from './schema'

/** What the window marks, by the index of the document's top-level nodes. */
export interface Marks {
  changed: ReadonlyMap<number, 'added' | 'changed'>
  /** The version tag after a changed section's heading. */
  tags: ReadonlyMap<number, string>
  /** Passages a version removed, before the node at `index` (the end for the last), with their words while Changes is on. */
  removed: readonly { index: number; words: string | null }[]
  /** A changed block's earlier and current words while Changes is on, shown in place of it. */
  before: ReadonlyMap<number, { was: string; now: string; level: number | null }>
  step: number | null
  focus: number | null
  quote: string | null
  quoteRange?: DocQuoteRange
  /** The nodes an agent is writing, from and to, its tag, optional mark drawer, and its cursor when the window knows. */
  held: {
    from: number
    to: number
    tag: string
    mark?: ((into: HTMLElement) => () => void) | null
    cursor: AgentCursor | null
  } | null
  room: { index: number; height: number } | null
  byline: readonly string[] | null
}

export const NO_MARKS: Marks = {
  changed: new Map(),
  tags: new Map(),
  removed: [],
  before: new Map(),
  step: null,
  focus: null,
  quote: null,
  held: null,
  room: null,
  byline: null,
}

/** An agent's cursor in what it holds: its mark and name, what it wrote so far and replaces. */
export interface AgentCursor {
  /** Draws the agent's mark into an element of the cursor's flag. */
  mark: (into: HTMLElement) => () => void
  name: string
  text: string | null
  replacing: string | null
  live: boolean
}

const marksKey = new PluginKey<{ marks: Marks; set: DecorationSet; held: Held | null }>('kdMarks')

interface Held {
  from: number
  to: number
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  node.contentEditable = 'false'
  return node
}

/** A block's earlier and current words, the removed struck and the added marked. */
function diffElement(was: string, now: string, level: number | null): HTMLElement {
  const block = el(level ? `h${Math.min(6, level)}` : 'p', 'kd-diff')
  for (const part of wordDiff(was, now)) {
    const span = document.createElement(
      part.op === 'same' ? 'span' : part.op === 'removed' ? 'del' : 'ins',
    )
    span.textContent = part.text
    if (part.op !== 'same') span.className = part.op === 'removed' ? 'kd-del' : 'kd-ins'
    block.append(span)
  }
  return block
}

function heldRange(doc: PMNode, marks: Marks): Held | null {
  if (!marks.held) return null
  let from = -1
  let to = -1
  doc.forEach((node, offset, index) => {
    if (index === marks.held!.from) from = offset
    if (index < marks.held!.to) to = offset + node.nodeSize
  })
  return from < 0 || to < 0 ? null : { from, to }
}

interface QuoteSegment {
  text: string
  docFrom: number
  docTo: number
  atomic: boolean
  leaf?: boolean
}

/**
 * Collects text, leaf-text, and inter-block separator spans inside `node` paired with their
 * document positions, matching `doc.textBetween(from, to, ' ')` as used when capturing quotes.
 */
function quoteSegments(node: PMNode, offset: number, includeLeafText: boolean): QuoteSegment[] {
  const segments: QuoteSegment[] = []
  let firstBlock = true
  node.descendants((child, pos) => {
    const docFrom = offset + 1 + pos
    if (child.isText && child.text) {
      segments.push({
        text: child.text,
        docFrom,
        docTo: docFrom + child.text.length,
        atomic: false,
      })
      return false
    }
    const leaf = includeLeafText && child.isLeaf ? child.type.spec.leafText?.(child) : undefined
    if (child.isBlock && (child.isTextblock || Boolean(leaf))) {
      if (firstBlock) firstBlock = false
      else segments.push({ text: ' ', docFrom, docTo: docFrom, atomic: true })
    }
    if (child.isLeaf) {
      if (leaf) {
        segments.push({
          text: leaf,
          docFrom,
          docTo: docFrom + child.nodeSize,
          atomic: true,
          leaf: true,
        })
      }
      return false
    }
    return true
  })
  return segments
}

function matchExact(
  segments: readonly QuoteSegment[],
  quote: string,
): { from: number; to: number } | null {
  if (!quote) return null
  const full = segments.map((s) => s.text).join('')
  const at = full.indexOf(quote)
  if (at < 0) return null
  const last = at + quote.length
  let seen = 0
  let from = -1
  let to = -1
  for (const seg of segments) {
    const start = seen
    const end = seen + seg.text.length
    if (from < 0 && at >= start && at < end) {
      from = seg.atomic ? seg.docFrom : seg.docFrom + (at - start)
    }
    if (to < 0 && last > start && last <= end) {
      to = seg.atomic ? seg.docTo : seg.docFrom + (last - start)
    }
    seen = end
  }
  return from >= 0 && to > from ? { from, to } : null
}

function matchCollapsed(
  segments: readonly QuoteSegment[],
  quote: string,
): { from: number; to: number } | null {
  const needle = quote.replace(/\s+/g, ' ').trim()
  if (!needle) return null
  let collapsed = ''
  const starts: number[] = []
  const ends: number[] = []
  let inSpace = false
  for (const seg of segments) {
    for (let i = 0; i < seg.text.length; i++) {
      const ch = seg.text[i]!
      const from = seg.atomic ? seg.docFrom : seg.docFrom + i
      const to = seg.atomic ? seg.docTo : seg.docFrom + i + 1
      if (/\s/.test(ch)) {
        if (!collapsed) continue
        if (inSpace) {
          ends[ends.length - 1] = to
        } else {
          collapsed += ' '
          starts.push(from)
          ends.push(to)
          inSpace = true
        }
      } else {
        collapsed += ch
        starts.push(from)
        ends.push(to)
        inSpace = false
      }
    }
  }
  if (inSpace) {
    collapsed = collapsed.slice(0, -1)
    starts.pop()
    ends.pop()
  }
  const at = collapsed.indexOf(needle)
  if (at < 0) return null
  const from = starts[at]!
  const to = ends[at + needle.length - 1]!
  return to > from ? { from, to } : null
}

/**
 * Finds `quote` inside `node` and maps it to ProseMirror document positions, counting leaf nodes
 * with `leafText` (expanding partial hits on an atomic leaf to wrap the whole leaf) and falling
 * back to prose without leafText so legacy pre-leafText quotes spanning formulas still highlight.
 */
function findQuoteRange(
  node: PMNode,
  offset: number,
  quote: string,
  range?: DocQuoteRange,
): { from: number; to: number } | null {
  // A block can move intact between versions, or its contents may have changed under the range.
  if (range && range.to <= node.content.size) {
    const { from, to } = range
    const words = node.textBetween(from, to, ' ').replace(/\s+/g, ' ').trim()
    if (snippet(words) === quote && hashDocumentText(words) === range.hash) {
      return { from: offset + 1 + from, to: offset + 1 + to }
    }
  }
  const withLeaves = quoteSegments(node, offset, true)
  const hit = matchExact(withLeaves, quote) ?? matchCollapsed(withLeaves, quote)
  if (hit || !withLeaves.some((s) => s.leaf)) return hit
  const textOnly = quoteSegments(node, offset, false)
  return matchExact(textOnly, quote) ?? matchCollapsed(textOnly, quote)
}

function build(doc: PMNode, marks: Marks): DecorationSet {
  const out: Decoration[] = []
  const count = doc.childCount
  doc.forEach((node, offset, index) => {
    const attrs: Record<string, string> = {}
    const change = marks.changed.get(index)
    if (change) attrs['data-changed'] = change
    const tag = marks.tags.get(index)
    if (tag && node.type.name === 'heading') attrs['data-tag'] = tag
    if (marks.step === index) attrs['data-step'] = ''
    if (marks.focus === index) attrs['data-on'] = ''
    const held = marks.held && index >= marks.held.from && index < marks.held.to
    if (held) attrs['data-writing'] = ''
    const before = marks.before.get(index)
    if (before) attrs['data-replaced'] = ''
    if (Object.keys(attrs).length) {
      out.push(Decoration.node(offset, offset + node.nodeSize, attrs))
    }
    for (const gone of marks.removed.filter((r) => r.index === index)) {
      out.push(
        Decoration.widget(
          offset,
          () => (gone.words ? el('div', 'kd-removed', gone.words) : el('div', 'kd-gone')),
          { side: -1, key: `gone-${index}-${gone.words ?? ''}`, ignoreSelection: true },
        ),
      )
    }
    if (before) {
      out.push(
        Decoration.widget(offset, () => diffElement(before.was, before.now, before.level), {
          side: -1,
          key: `diff-${index}-${before.was}-${before.now}`,
          ignoreSelection: true,
        }),
      )
    }
    if (held && index === marks.held!.from && !marks.held!.cursor) {
      const heldInfo = marks.held!
      out.push(
        Decoration.widget(
          offset,
          () => {
            const pill = el('div', 'kd-writer')
            if (heldInfo.mark) {
              const mark = el('span', 'kd-writer-mark')
              pill.append(mark, el('span', '', heldInfo.tag))
              const undraw = heldInfo.mark(mark)
              ;(pill as HTMLElement & { undraw?: () => void }).undraw = undraw
            } else {
              pill.append(el('span', 'kd-writer-dots'), el('span', '', heldInfo.tag))
            }
            return pill
          },
          {
            side: -1,
            key: `writer-${heldInfo.tag}-${heldInfo.mark ? 'm' : 'd'}`,
            ignoreSelection: true,
            destroy: (node) => (node as HTMLElement & { undraw?: () => void }).undraw?.(),
          },
        ),
      )
    }
    if (marks.focus === index && marks.quote) {
      const range = findQuoteRange(node, offset, marks.quote, marks.quoteRange)
      if (range) out.push(Decoration.inline(range.from, range.to, { class: 'kd-cmark' }))
    }
    if (marks.room?.index === index) {
      const height = marks.room.height
      out.push(
        Decoration.widget(
          offset + node.nodeSize,
          () => {
            const room = el('div', 'kd-room')
            room.style.height = `${height}px`
            return room
          },
          { side: 1, key: `room-${height}`, ignoreSelection: true },
        ),
      )
    }
    if (index === 0 && marks.byline?.length) {
      const words = marks.byline
      const at = node.type.name === 'heading' ? offset + node.nodeSize : offset
      out.push(
        Decoration.widget(
          at,
          () => {
            const line = el('div', 'kd-byline')
            words.forEach((word, i) => {
              if (i > 0) line.append(el('i', '', '·'))
              line.append(el('span', '', word))
            })
            return line
          },
          { side: at === offset ? -1 : 1, key: `byline-${words.join('|')}`, ignoreSelection: true },
        ),
      )
    }
  })
  if (marks.held?.cursor) out.push(...cursorDecorations(doc, marks.held, marks.held.cursor))
  for (const gone of marks.removed.filter((r) => r.index >= count)) {
    out.push(
      Decoration.widget(
        doc.content.size,
        () => (gone.words ? el('div', 'kd-removed', gone.words) : el('div', 'kd-gone')),
        { side: 1, key: `gone-end-${gone.words ?? ''}`, ignoreSelection: true },
      ),
    )
  }
  return DecorationSet.create(doc, out)
}

/**
 * The text of the top-level nodes `from` to `to`, its characters' positions in the document, and
 * where each text block ends.
 */
function textOf(doc: PMNode, from: number, to: number) {
  let text = ''
  const at: number[] = []
  let lastEnd = -1
  doc.forEach((node, offset, index) => {
    if (index < from || index >= to) return
    node.descendants((child, pos) => {
      if (child.isTextblock) lastEnd = offset + 1 + pos + 1 + child.content.size
      if (!child.isText || !child.text) return
      for (let i = 0; i < child.text.length; i++) at.push(offset + 1 + pos + i)
      text += child.text
    })
  })
  return { text, at, lastEnd }
}

/**
 * The agent's caret with its flag and what it wrote so far, after the last line of the text it
 * replaces where that is found, else at the end of what it holds; the line it replaces struck
 * while new words take its place.
 */
function cursorDecorations(
  doc: PMNode,
  held: NonNullable<Marks['held']>,
  cursor: AgentCursor,
): Decoration[] {
  const { text, at, lastEnd } = textOf(doc, held.from, held.to)
  const old = plainLines(cursor.replacing ?? '')
  const line = old.at(-1) ?? ''
  const found = line ? text.lastIndexOf(line) : -1
  let pos = lastEnd
  const out: Decoration[] = []
  let fresh = ''
  if (cursor.live && cursor.text !== null) {
    const wrote = plainLines(cursor.text).join('\n')
    const was = old.join('\n')
    fresh = wrote.startsWith(was) ? wrote.slice(was.length) : wrote
    if (!wrote.startsWith(was) && found >= 0 && old.length === 1) {
      out.push(
        Decoration.inline(at[found]!, at[found + line.length - 1]! + 1, { class: 'kd-agent-del' }),
      )
    }
  }
  if (found >= 0) pos = at[found + line.length - 1]! + 1
  if (pos < 0) return out
  out.push(
    Decoration.widget(
      pos,
      () => {
        const wrap = el('span', 'kd-agent')
        if (fresh) wrap.append(el('span', 'kd-agent-fresh', fresh))
        const caret = el('span', 'kd-agent-caret')
        if (!cursor.live) caret.dataset.idle = ''
        const flag = el('span', 'kd-agent-flag')
        const mark = el('span', 'kd-agent-mark')
        flag.append(mark, el('span', '', cursor.name))
        caret.append(flag)
        wrap.append(caret)
        const undraw = cursor.mark(mark)
        // At a line's end the flag would run past the column, so it hangs to the caret's left.
        const fit = new ResizeObserver(() => {
          const column = wrap.closest('.kd-prose')
          if (!column) return
          delete flag.dataset.end
          if (flag.getBoundingClientRect().right > column.getBoundingClientRect().right) {
            flag.dataset.end = ''
          }
        })
        queueMicrotask(() => {
          const column = wrap.closest('.kd-prose')
          if (column) fit.observe(column)
        })
        ;(wrap as HTMLElement & { undraw?: () => void }).undraw = () => {
          fit.disconnect()
          undraw()
        }
        return wrap
      },
      {
        side: 1,
        key: `agent-${cursor.name}-${cursor.live}-${fresh}`,
        ignoreSelection: true,
        destroy: (node) => (node as HTMLElement & { undraw?: () => void }).undraw?.(),
      },
    ),
  )
  return out
}

/** Sets what the window marks. */
export function setMarks(view: EditorView, marks: Marks): void {
  view.dispatch(view.state.tr.setMeta(marksKey, marks).setMeta('addToHistory', false))
}

/** Whether the change at `from` to `to` touches what an agent is writing. */
export function touchesHeld(state: EditorState, from: number, to: number): boolean {
  const held = marksKey.getState(state)?.held
  return !!held && from < held.to && to > held.from
}

/** A transaction that changes the document from the window's side, such as another version. */
export const REMOTE = 'kdRemote'

export const DocMarks = Extension.create<{ onHeld?: () => void }>({
  name: 'kdMarks',
  addOptions() {
    return { onHeld: undefined }
  },
  addProseMirrorPlugins() {
    let lastHeldAt = 0
    const onHeld = this.options.onHeld
    return [
      new Plugin({
        key: marksKey,
        state: {
          init: (_, state) => ({
            marks: NO_MARKS,
            set: DecorationSet.empty,
            held: heldRange(state.doc, NO_MARKS),
          }),
          apply: (tr, value, _old, state) => {
            const marks = tr.getMeta(marksKey) as Marks | undefined
            if (marks)
              return { marks, set: build(state.doc, marks), held: heldRange(state.doc, marks) }
            if (!tr.docChanged) return value
            // A remote change can move the nodes the marks name, so they are placed again.
            if (tr.getMeta(REMOTE)) {
              return {
                marks: value.marks,
                set: build(state.doc, value.marks),
                held: heldRange(state.doc, value.marks),
              }
            }
            const held = value.held
              ? { from: tr.mapping.map(value.held.from, 1), to: tr.mapping.map(value.held.to, -1) }
              : null
            return { marks: value.marks, set: value.set.map(tr.mapping, tr.doc), held }
          },
        },
        props: {
          decorations: (state) => marksKey.getState(state)?.set,
        },
        // A section an agent is writing takes no typing until its turn ends.
        filterTransaction: (tr, state) => {
          if (!tr.docChanged || tr.getMeta(REMOTE)) return true
          const held = marksKey.getState(state)?.held
          if (!held) return true
          let touches = false
          for (const step of tr.steps) {
            step.getMap().forEach((from, to) => {
              if (from <= held.to && to >= held.from) touches = true
            })
          }
          if (touches && onHeld) {
            const now = Date.now()
            if (now - lastHeldAt >= 400) {
              lastHeldAt = now
              onHeld()
            }
          }
          return !touches
        },
      }),
    ]
  },
})

/** A code block's colors, from Shiki's tokens with the light and the dark color of each. */
export type Highlight = (
  code: string,
  language: string,
  done: () => void,
) => { tokens: { content: string; htmlStyle?: Record<string, string> }[][] } | null

const codeKey = new PluginKey<DecorationSet>('kdCode')
const colored = new WeakMap<PMNode, { from: number; to: number; style: string }[]>()

function codeColors(doc: PMNode, highlight: Highlight, again: () => void): DecorationSet {
  const out: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'codeBlock') return true
    const language = String(node.attrs.language ?? '')
    if (!language || language === 'mermaid') return false
    let spans = colored.get(node)
    if (!spans) {
      const result = highlight(node.textContent, language, again)
      if (!result) return false
      spans = []
      let at = 0
      for (const line of result.tokens) {
        for (const token of line) {
          const style = token.htmlStyle
          const css = style
            ? Object.entries(style)
                .map(([key, value]) => `${key}:${value}`)
                .join(';')
            : ''
          if (css) spans.push({ from: at, to: at + token.content.length, style: css })
          at += token.content.length
        }
        at += 1
      }
      colored.set(node, spans)
    }
    for (const span of spans) {
      out.push(Decoration.inline(pos + 1 + span.from, pos + 1 + span.to, { style: span.style }))
    }
    return false
  })
  return DecorationSet.create(doc, out)
}

/** Colors code blocks by their language. */
export function codeHighlight(highlight: Highlight): Extension {
  return Extension.create({
    name: 'kdCode',
    addProseMirrorPlugins() {
      let view: EditorView | null = null
      let frame = 0
      // Each pass adds a callback to every block still waiting, so recoloring once per callback
      // doubles the passes with each block. One pass per frame serves them all.
      const again = () => {
        if (frame) return
        frame = requestAnimationFrame(() => {
          frame = 0
          view?.dispatch(view.state.tr.setMeta(codeKey, true))
        })
      }
      return [
        new Plugin({
          key: codeKey,
          view: (editorView) => {
            view = editorView
            return {
              destroy: () => {
                cancelAnimationFrame(frame)
                frame = 0
                view = null
              },
            }
          },
          state: {
            init: (_, state) => codeColors(state.doc, highlight, again),
            apply: (tr, set, _old, state) =>
              tr.docChanged || tr.getMeta(codeKey) ? codeColors(state.doc, highlight, again) : set,
          },
          props: { decorations: (state) => codeKey.getState(state) },
        }),
      ]
    },
  })
}

/** Draws a diagram's picture into `into`, from its Mermaid source. */
export type DrawDiagram = (code: string, into: HTMLElement) => void

/** Optional interactive preview actions for rendered Mermaid diagrams and embedded images. */
export interface PictureOptions {
  openDiagram?: {
    label: string
    editLabel?: string
    onOpen: (code: string, from: HTMLElement) => void
    /** Whether clicking the rendered diagram itself opens it (false in comment mode). */
    canClick?: () => boolean
  }
  openImage?: {
    label: string
    onOpen: (src: string, alt: string, from: HTMLElement) => void
    /** Whether single-clicking the image opens it (e.g. view mode). */
    canSingleClick?: () => boolean
    /** Whether double-clicking the image opens it (false in comment mode). */
    canDoubleClick?: () => boolean
  }
}

interface PicturePluginState {
  active: number
  set: DecorationSet
}

const pictureKey = new PluginKey<PicturePluginState>('kdPictures')
const mathCodeRenderable = new WeakMap<PMNode, boolean>()

/** 缓存判断 `math`/`latex`/`tex` 围栏代码块能否通过 KaTeX 成功渲染，失败时保留原代码块源码。 */
function canRenderMathCode(node: PMNode): boolean {
  let ok = mathCodeRenderable.get(node)
  if (ok === undefined) {
    const code = node.textContent.trim()
    ok = code.length > 0 && renderTex(code, true).ok
    mathCodeRenderable.set(node, ok)
  }
  return ok
}

function isSpecialCodeBlock(node: PMNode): boolean {
  if (node.type.name !== 'codeBlock') return false
  const language = String(node.attrs.language ?? '')
  return language === 'mermaid' || (isMathCodeLanguage(language) && canRenderMathCode(node))
}

/**
 * Position of the mermaid/math code block that currently holds the whole selection while editing,
 * or -1 otherwise. Avoiding full decoration rebuilds unless this changes keeps drag-selection
 * across prose and diagrams free of widget reconciliation churn.
 */
function activeSpecialCodePos(state: EditorState, editable: boolean): number {
  if (!editable) return -1
  const { selection } = state
  if (selection instanceof NodeSelection && isSpecialCodeBlock(selection.node)) {
    return selection.from
  }
  const { $from, from, to } = selection
  for (let depth = $from.depth; depth >= 1; depth--) {
    const node = $from.node(depth)
    if (!isSpecialCodeBlock(node)) continue
    const pos = $from.before(depth)
    if (from >= pos && to <= pos + node.nodeSize) return pos
  }
  return -1
}

function hasTextSelection(): boolean {
  const selection = window.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim() !== '')
}

class ImageView implements NodeView {
  readonly dom: HTMLElement
  private readonly img: HTMLImageElement
  private readonly button: HTMLButtonElement
  private node: PMNode

  constructor(
    node: PMNode,
    private readonly openImage: NonNullable<PictureOptions['openImage']>,
  ) {
    this.node = node
    this.dom = document.createElement('div')
    this.dom.className = 'kd-image'
    this.dom.contentEditable = 'false'
    this.img = document.createElement('img')
    this.img.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (this.openImage.canSingleClick && !this.openImage.canSingleClick()) return
      if (hasTextSelection()) return
      event.preventDefault()
      event.stopPropagation()
      this.open()
    })
    this.img.addEventListener('dblclick', (event) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (this.openImage.canDoubleClick && !this.openImage.canDoubleClick()) return
      event.preventDefault()
      event.stopPropagation()
      this.open()
    })
    const actions = el('div', 'kd-diagram-actions')
    this.button = document.createElement('button')
    this.button.type = 'button'
    this.button.className = 'kd-diagram-btn'
    this.button.setAttribute('aria-label', openImage.label)
    this.button.title = openImage.label
    this.button.append(glyph(ArrowExpand01Icon))
    this.button.addEventListener('mousedown', (event) => event.preventDefault())
    this.button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      this.open()
    })
    actions.append(this.button)
    this.dom.append(this.img, actions)
    this.render()
  }

  private render(): void {
    const src = this.node.attrs.src
    if (typeof src === 'string' && src) this.img.setAttribute('src', src)
    else this.img.removeAttribute('src')
    const alt = this.node.attrs.alt
    if (typeof alt === 'string') this.img.alt = alt
    else this.img.removeAttribute('alt')
    const title = this.node.attrs.title
    if (typeof title === 'string' && title) this.img.title = title
    else this.img.removeAttribute('title')
  }

  private open(): void {
    const src = typeof this.node.attrs.src === 'string' ? this.node.attrs.src : ''
    if (!src) return
    const alt = typeof this.node.attrs.alt === 'string' ? this.node.attrs.alt : ''
    this.openImage.onOpen(src, alt, this.img)
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false
    this.node = node
    this.render()
    return true
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof Node && this.button.contains(event.target)
  }

  ignoreMutation(): boolean {
    return true
  }
}

/**
 * Diagrams drawn under their Mermaid source, KaTeX math blocks drawn under `math`/`latex`/`tex`
 * fences (which show their source only while the caret is in them or when KaTeX cannot render),
 * and the words under a picture from its title.
 */
export function pictures(
  draw: DrawDiagram,
  theme: () => string,
  options?: PictureOptions,
): Extension {
  const decorate = (state: EditorState, editable: boolean): DecorationSet => {
    const out: Decoration[] = []
    const { from, to } = state.selection
    let diagramIndex = 0
    state.doc.descendants((node, pos) => {
      if (node.type.name === 'codeBlock') {
        const language = String(node.attrs.language ?? '')
        const code = node.textContent
        const end = pos + node.nodeSize
        const inside = editable && from >= pos && to <= end
        if (language === 'mermaid') {
          const index = diagramIndex++
          if (!inside) out.push(Decoration.node(pos, end, { 'data-source-hidden': '' }))
          out.push(
            Decoration.widget(
              end,
              (view) => {
                const wrap = el('div', 'kd-diagram-wrap')
                wrap.dataset.pos = String(pos)
                const box = el('div', 'kd-diagram')
                box.dataset.pos = String(pos)
                if (options?.openDiagram) box.dataset.interactive = ''
                draw(code, box)
                wrap.append(box)
                if (options?.openDiagram) {
                  const open = options.openDiagram
                  const trigger = () => {
                    if (box.dataset.state !== 'drawn') return
                    open.onOpen(code, box)
                  }
                  box.addEventListener('click', (event) => {
                    if (event.defaultPrevented || event.button !== 0) return
                    if (open.canClick && !open.canClick()) return
                    if (hasTextSelection()) return
                    event.preventDefault()
                    event.stopPropagation()
                    trigger()
                  })
                  const actions = el('div', 'kd-diagram-actions')
                  if (editable && open.editLabel) {
                    const editButton = document.createElement('button')
                    editButton.type = 'button'
                    editButton.className = 'kd-diagram-btn'
                    editButton.setAttribute('aria-label', open.editLabel)
                    editButton.title = open.editLabel
                    editButton.append(glyph(SourceCodeIcon))
                    editButton.addEventListener('mousedown', (event) => event.preventDefault())
                    editButton.addEventListener('click', (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      // Locate the nth mermaid block dynamically in case edits shifted earlier positions.
                      let seen = 0
                      let found = -1
                      view.state.doc.descendants((candidate, at) => {
                        if (found >= 0) return false
                        if (
                          candidate.type.name === 'codeBlock' &&
                          String(candidate.attrs.language ?? '') === 'mermaid'
                        ) {
                          if (seen === index) found = at
                          seen += 1
                          return false
                        }
                        return true
                      })
                      if (found < 0) return
                      const target = Math.min(found + 1, view.state.doc.content.size)
                      view.dispatch(
                        view.state.tr.setSelection(
                          TextSelection.near(view.state.doc.resolve(target)),
                        ),
                      )
                      view.focus()
                    })
                    actions.append(editButton)
                  }
                  const expandButton = document.createElement('button')
                  expandButton.type = 'button'
                  expandButton.className = 'kd-diagram-btn'
                  expandButton.setAttribute('aria-label', open.label)
                  expandButton.title = open.label
                  expandButton.append(glyph(ArrowExpand01Icon))
                  expandButton.addEventListener('mousedown', (event) => event.preventDefault())
                  expandButton.addEventListener('click', (event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    trigger()
                  })
                  actions.append(expandButton)
                  wrap.append(actions)
                }
                return wrap
              },
              {
                side: -1,
                key: `diagram-${theme()}-${editable ? 'e' : 'v'}-${index}-${code}`,
                ignoreSelection: true,
              },
            ),
          )
          return false
        }
        if (isMathCodeLanguage(language) && canRenderMathCode(node)) {
          const trimmed = code.trim()
          if (!inside) out.push(Decoration.node(pos, end, { 'data-source-hidden': '' }))
          out.push(
            Decoration.widget(
              end,
              () => {
                const box = el('div', 'tiptap-mathematics-render kd-math-block')
                box.dataset.type = 'block-math'
                box.dataset.latex = trimmed
                box.dataset.pos = String(pos)
                const inner = document.createElement('div')
                inner.className = 'block-math-inner'
                drawTex(trimmed, true, inner)
                box.append(inner)
                return box
              },
              { side: -1, key: `math-code-${trimmed}`, ignoreSelection: true },
            ),
          )
          return false
        }
        return false
      }
      if (node.type.name === 'image') {
        const $pos = state.doc.resolve(pos)
        const parent = $pos.parent
        const grandParentName = $pos.depth >= 2 ? $pos.node($pos.depth - 1).type.name : ''
        const inTableCell = grandParentName === 'tableCell' || grandParentName === 'tableHeader'
        const standalone =
          !node.isInline ||
          (!inTableCell &&
            parent.type.name === 'paragraph' &&
            parent.childCount === 1 &&
            node.marks.length === 0)
        if (node.isInline && standalone) {
          out.push(Decoration.node(pos, pos + node.nodeSize, { 'data-standalone-image': '' }))
        }
        const title = String(node.attrs.title ?? '')
        if (title && standalone) {
          out.push(
            Decoration.widget(pos + node.nodeSize, () => el('div', 'kd-caption', title), {
              side: -1,
              key: `caption-${title}`,
              ignoreSelection: true,
            }),
          )
        }
        return false
      }
      return true
    })
    return DecorationSet.create(state.doc, out)
  }
  return Extension.create({
    name: 'kdPictures',
    addProseMirrorPlugins() {
      const editor = this.editor
      return [
        new Plugin({
          key: pictureKey,
          state: {
            init: (_, state) => ({
              active: activeSpecialCodePos(state, editor.isEditable),
              set: decorate(state, editor.isEditable),
            }),
            apply: (tr, value, _old, state) => {
              const active = activeSpecialCodePos(state, editor.isEditable)
              if (tr.docChanged || active !== value.active || tr.getMeta(pictureKey)) {
                return { active, set: decorate(state, editor.isEditable) }
              }
              return value
            },
          },
          props: {
            decorations: (state) => pictureKey.getState(state)?.set,
            ...(options?.openImage
              ? { nodeViews: { image: (node) => new ImageView(node, options.openImage!) } }
              : {}),
          },
        }),
      ]
    },
  })
}

/** Draws the pictures again, as after the theme or editing changed. */
export function redrawPictures(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(pictureKey, true).setMeta('addToHistory', false))
}

/** What a code block's copy button says, and how the window that shows it writes the clipboard. */
export interface CodeCopy {
  label: string
  copiedLabel: string
  /** Resolves once the code is on the clipboard; rejects when it could not be written. */
  write: (text: string) => Promise<void>
}

const COPIED_MS = 1500
const SVG = 'http://www.w3.org/2000/svg'

/** A Hugeicons icon drawn at the 1.9 stroke the app's icon buttons use. */
function glyph(icon: IconSvgElement): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  for (const [tag, attrs] of icon as unknown as [string, Record<string, string | number>][]) {
    const part = document.createElementNS(SVG, tag)
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'key') continue
      part.setAttribute(
        key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`),
        key === 'strokeWidth' ? '1.9' : String(value),
      )
    }
    svg.append(part)
  }
  return svg
}

/**
 * A code block with a head above its scrolling code: the language as written and a copy button.
 * The head is the editor's alone; the Markdown and the code's text never see it.
 */
class CodeBlockView implements NodeView {
  readonly dom: HTMLElement
  readonly contentDOM: HTMLElement
  private readonly head: HTMLElement
  private readonly language: HTMLElement
  private readonly button: HTMLButtonElement
  private node: PMNode
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    node: PMNode,
    private readonly copy: CodeCopy,
  ) {
    this.node = node
    this.dom = document.createElement('div')
    this.dom.className = 'kd-code-block'
    this.head = document.createElement('div')
    this.head.className = 'kd-code-head'
    this.head.contentEditable = 'false'
    this.language = document.createElement('span')
    this.language.className = 'kd-code-lang'
    this.button = document.createElement('button')
    this.button.type = 'button'
    this.button.className = 'kd-code-copy'
    this.show(false)
    // Keeps the selection, and the passage it reads, where it was.
    this.button.addEventListener('mousedown', (event) => event.preventDefault())
    this.button.addEventListener('click', () => this.write())
    this.head.append(this.language, this.button)
    const pre = document.createElement('pre')
    this.contentDOM = document.createElement('code')
    pre.append(this.contentDOM)
    this.dom.append(this.head, pre)
    this.render()
  }

  private render(): void {
    const language = String(this.node.attrs.language ?? '')
    this.language.textContent = language
    if (language) this.dom.dataset.language = language
    else delete this.dom.dataset.language
    this.contentDOM.className = language ? `language-${language}` : ''
  }

  private show(copied: boolean): void {
    const label = copied ? this.copy.copiedLabel : this.copy.label
    this.button.setAttribute('aria-label', label)
    this.button.title = label
    this.button.toggleAttribute('data-copied', copied)
    this.button.replaceChildren(glyph(copied ? Tick02Icon : Copy01Icon))
  }

  private write(): void {
    // The tick shows only once the clipboard holds the code.
    const text = this.node.textContent
    void Promise.resolve()
      .then(() => this.copy.write(text))
      .then(
        () => {
          clearTimeout(this.timer)
          this.show(true)
          this.timer = setTimeout(() => this.show(false), COPIED_MS)
        },
        () => {},
      )
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false
    this.node = node
    this.render()
    return true
  }

  stopEvent(event: Event): boolean {
    return event.target instanceof Node && this.head.contains(event.target)
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    return mutation.type !== 'selection' && !this.contentDOM.contains(mutation.target)
  }

  destroy(): void {
    clearTimeout(this.timer)
  }
}

/** Gives code blocks a head with their language and a button that copies their code. */
export function codeBlockHeads(copy: CodeCopy): Extension {
  return Extension.create({
    name: 'kdCodeHeads',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: new PluginKey('kdCodeHeads'),
          props: { nodeViews: { codeBlock: (node) => new CodeBlockView(node, copy) } },
        }),
      ]
    },
  })
}
