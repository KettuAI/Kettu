// What the document viewer and the window that holds it say to each other while the document is
// shown as a sheet in the artifact viewer. The window drives the viewer with one state, which says
// how to lay the document out and what to mark, and with asks such as a format for the words
// selected; the viewer reports its layout, a block picked to comment on, the words selected, where
// the caret is and how a typed change is saving. What the viewer reports is the page's, untrusted:
// only the shapes below pass, each field capped, and it is only ever data.

import { RUNTIME_VERSION } from '../artifact-capabilities'
import type { ChangedPassage } from '../artifact-changes'
import type { DocQuoteRange } from '../artifact-comments'
import { imagePathOf, isImagePath } from '../artifact-document'
import { artifactPathProblem } from '../artifact-files'
import { isKeptLength, KEPT_WHOLE_CHARS } from '../artifact-kept'
import { parseArtifactLink } from '../artifact-links'
import { isValidDiagramId, isValidDiagramPageId } from '../diagram-embed'

/**
 * The most headings a layout report carries, and the most tracked blocks; the viewer drops the
 * last ones when a report would pass MESSAGE_BYTES.
 */
export const DOC_HEADINGS = 300
export const DOC_PLACES = 400
/** The most offsets the window asks the viewer to track. */
export const DOC_TRACKED = 400
/** The most characters of a heading's text and of selected words a report carries. */
export const DOC_TEXT_CHARS = 120
export const DOC_QUOTE_CHARS = 300

/** The most characters of a block a failed save carries, as it was and as typed. */
export const DOC_KEPT_CHARS = 8000

/** The most characters of code a copy carries; the message's own byte cap still applies. */
export const DOC_COPY_CHARS = 60_000
/** The most characters of Mermaid source a diagram preview report carries. */
export const DOC_DIAGRAM_CHARS = 50_000
/** The highest number a copy is told apart by. */
const MAX_COPY_ID = 1_000_000_000

const MAX_OFFSET = 64 * 1024 * 1024
const MAX_PX = 1_000_000
const SLUG = /^[\p{L}\p{N}_-]{1,80}$/u
const TAG = /^[a-z][a-z0-9-]{0,31}$/
const TEXT_HASH = /^[0-9a-f]{16}$/

/** Where something lies in the viewer's document, in CSS pixels from its top left. */
export interface DocBox {
  x: number
  y: number
  width: number
  height: number
}

/** A heading of the shown version: where it starts in the Markdown, its section's slug and place. */
export interface DocHeading {
  at: number
  level: number
  slug: string
  text: string
  y: number
}

/** Where a block the window asked for lies, by where it starts in the Markdown. */
export interface DocPlace {
  at: number
  y: number
  height: number
}

/** A block typed in that did not save: where it starts, its Markdown as it was and as typed. */
export interface DocKept {
  at: number
  was: string
  now: string
  /** How many characters `now` replaces, in a long edit, whose `was` is left empty. */
  cut?: number
  /** The base version the diff span applies to; absent from older viewers. */
  version?: number
  /** 16-hex-char fingerprint of the full target document text, used to detect landed flushes. */
  hash?: string
  /** True when kept as a safety net for an unmount flush that should auto-save if still pending. */
  autoSave?: boolean
}

export type DocKeptResolution =
  { kind: 'already-saved' } | { kind: 'patched'; text: string } | { kind: 'conflict' }

/** What the window's tools ask the editor to do to the selection or at the caret. */
export const DOC_COMMANDS = [
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'quote',
  'codeBlock',
  'bulletList',
  'orderedList',
  'taskList',
  'table',
  'rule',
  'callout',
  'math',
  'diagram',
  'bold',
  'italic',
  'strike',
  'code',
  'link',
] as const
export type DocCommand = (typeof DOC_COMMANDS)[number]

/** The kinds of block the caret can be in, as the window's tools name them. */
export const DOC_BLOCKS = [
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'heading',
  'quote',
  'codeBlock',
  'bulletList',
  'orderedList',
  'taskList',
  'table',
  'callout',
  'other',
] as const
export type DocBlock = (typeof DOC_BLOCKS)[number]

/** The marks the caret's words carry. */
export const DOC_MARKS = ['bold', 'italic', 'strike', 'code', 'link'] as const
export type DocMark = (typeof DOC_MARKS)[number]

/** How a typed change is saving: the version it saved as, and whether Undo can take it back. */
export type DocSaveState = 'editing' | 'saving' | 'saved' | 'failed' | 'conflict' | 'refused'

export type DocReport =
  | {
      t: 'layout'
      /** The version laid out. */
      version: number
      height: number
      headings: DocHeading[]
      places: DocPlace[]
      /** Where an agent's cursor is drawn; absent when none is, and from older viewers. */
      agent?: { y: number; height: number }
    }
  /** A block clicked in comment mode: where it starts, its element and the start of its words. */
  | { t: 'pick'; at: number; tag: string; text: string; box: DocBox }
  /** Words selected in one block, or the selection gone when `at` is null. */
  | {
      t: 'select'
      at: number
      tag: string
      text: string
      quote: string
      quoteRange?: DocQuoteRange
      box: DocBox
      final?: boolean
    }
  | { t: 'select'; at: null }
  /**
   * Where the caret is while the document is typed in: its block's kind, the marks on its words,
   * whether it is in a table, whether Undo and Redo can, and the block it is in for a comment, by
   * where it starts, with the caret's box; null when the document has no caret.
   */
  | {
      t: 'format'
      block: DocBlock | null
      marks: DocMark[]
      table: boolean
      undo: boolean
      redo: boolean
      caret: { at: number; tag: string; text: string; box: DocBox } | null
    }
  | {
      t: 'save'
      state: DocSaveState
      version: number | null
      undo: boolean
      /**
       * What was typed and did not save, for the window to hand back in a later frame; null once
       * nothing waits. Older viewers leave it out.
       */
      kept?: DocKept | null
    }
  /** An edit not saved yet that is too long for a save report, numbered in the order made. */
  | { t: 'kept'; seq: number; kept: DocKept }
  /** Code the viewer asks the window to put on the clipboard, which it cannot write itself. */
  | { t: 'copy'; id: number; text: string }
  /** A Mermaid diagram the user asked to open larger in the window's viewer. */
  | { t: 'diagram'; code: string }
  /** An embedded document image under `images/` the user asked to open larger. */
  | { t: 'image'; src: string; alt: string }
  /** The user chose Diagram from `/` or an inline prompt; open the diagram picker in the window. */
  | { t: 'pick-diagram' }
  /** The user clicked an embedded diagram artifact to open it in the viewer. */
  | { t: 'open-diagram'; id: string; page?: string }
  /** The user clicked a `kettu://artifact/...` link inside the document. */
  | { t: 'open-artifact'; href: string }
  /** The user asked to view an embedded diagram artifact larger in the media viewer. */
  | { t: 'expand-diagram'; id: string; page?: string }
  /** The user clicked Restore on a deleted diagram placeholder. */
  | { t: 'restore-diagram'; id: string }
  /** The user clicked Retry on an unavailable diagram placeholder. */
  | { t: 'retry-diagram'; id: string }
  /** Asks the host scroller to reveal a newly inserted block (e.g. a diagram) in view. */
  | { t: 'reveal'; box: DocBox }
  /** User attempted to edit text inside a section currently held by an agent's turn. */
  | { t: 'held' }
  /** User scrolled or dragged (>4px) inside the document viewer, stopping active follow. */
  | { t: 'moved' }

/**
 * An agent writing the document: the section it holds, by its slug, or null for all of it, the
 * words of its tag, and where its cursor is when the window knows: its agent, for the mark, and
 * name, the text it wrote so far and the text that replaces, and whether its call still runs.
 */
export interface DocWriting {
  section: string | null
  tag: string
  /** Agent id for the section pill mark when no live cursor is drawn; absent from older windows. */
  agent?: string
  cursor?: {
    agent: string
    name: string
    text: string | null
    replacing: string | null
    live: boolean
  } | null
}

/** How the window wants the document shown. */
export interface DocState {
  /** The window, as it names itself to the host; older windows leave it out. */
  client?: string
  /** The window scrolls the sheet and the viewer lays the whole document out at its height. */
  embed: boolean
  /** The room on either side of the text, in pixels. */
  pad: number
  /** The type size, in percent. */
  size: number
  theme: 'light' | 'dark'
  mode: 'view' | 'comment' | 'edit'
  /** The version to show, read through the content capability when it is not the one loaded. */
  version: number
  /** The blocks whose places the layout reports, by where they start in the Markdown. */
  track: number[]
  /**
   * What the shown version changed from `from`, to mark; null for nothing. `sections` is the
   * version that last changed each section, by its slug, when it is not the shown one.
   */
  marks: {
    from: number
    passages: ChangedPassage[]
    sections?: Readonly<Record<string, number>>
  } | null
  /** Show the earlier words beside the new ones in the text. */
  changes: boolean
  /** The block being visited, a changed passage or a heading landed on, by where it starts. */
  step: number | null
  /** The block a comment is being written on or a thread is open under, outlined. */
  focus: number | null
  /** Motion is reduced: nothing flashes. Older windows leave it out. */
  still?: boolean
  /**
   * An agent writing the document, by the section's slug, or null for all of it, with the words
   * of its tag; left out or null when no agent writes. Older windows leave it out.
   */
  writing?: DocWriting | null
  /** What an earlier frame typed and could not save, to show again as typed. */
  kept?: DocKept | null
  /** Laid out for a narrow place such as the side panel: smaller type, less room around it. */
  compact?: boolean
  /** Room left open under a block, by where it starts, for the comment the window shows there. */
  room?: { at: number; height: number } | null
  /** The words of the focused block a comment is on, marked in the text. */
  quote?: string | null
  quoteRange?: DocQuoteRange
  /** The line under the title: who wrote it, its project, its date and its version. */
  byline?: string[]
}

/** What the window asks of the viewer once: undo or redo typing, save again, or a command. */
export type DocAsk =
  | 'undo'
  | 'redo'
  | 'retry'
  | DocCommand
  | { op: 'insert-diagram'; id: string; page?: string; alt: string }

export type DocDrive =
  | { v: typeof RUNTIME_VERSION; kind: 'select-doc'; channel: string; state: DocState }
  | { v: typeof RUNTIME_VERSION; kind: 'select-doc-do'; do: DocAsk }
  // The part of the frame the window shows while it scrolls the sheet, in the frame's pixels.
  | { v: typeof RUNTIME_VERSION; kind: 'select-doc-view'; top: number; height: number }
  // Whether the window put a copy's code on the clipboard.
  | { v: typeof RUNTIME_VERSION; kind: 'select-doc-copied'; id: number; ok: boolean }

/** Whether the window's ask is one this viewer knows. */
export function isDocAsk(value: unknown): value is DocAsk {
  if (
    value === 'undo' ||
    value === 'redo' ||
    value === 'retry' ||
    (DOC_COMMANDS as readonly unknown[]).includes(value)
  ) {
    return true
  }
  if (!isRecord(value) || value.op !== 'insert-diagram') return false
  return (
    isValidDiagramId(value.id) &&
    (value.page === undefined || isValidDiagramPageId(value.page)) &&
    typeof value.alt === 'string' &&
    value.alt.length <= DOC_TEXT_CHARS
  )
}

/** Whether `value` is a copy's number as a report carries it. */
export function isCopyId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_COPY_ID
}

/** The event the document viewer dispatches on its window for the page script to report. */
export const DOC_REPORT_EVENT = 'kettu:document-report'

type Fields = Record<string, unknown>

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function offset(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_OFFSET
    ? (value as number)
    : null
}

export function parseDocQuoteRange(value: unknown): DocQuoteRange | null {
  if (!isRecord(value)) return null
  const from = offset(value.from)
  const to = offset(value.to)
  const hash = value.hash
  if (typeof hash !== 'string' || !TEXT_HASH.test(hash)) return null
  return from !== null && to !== null && from < to ? { from, to, hash } : null
}

function px(value: unknown, signed = false): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value <= MAX_PX &&
    value >= (signed ? -MAX_PX : 0)
    ? Math.round(value * 100) / 100
    : null
}

/** Text from the page on one line, capped; null when it is not text. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const line = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  return Array.from(line).slice(0, max).join('')
}

function box(value: unknown): DocBox | null {
  if (!isRecord(value)) return null
  const x = px(value.x, true)
  const y = px(value.y, true)
  const width = px(value.width)
  const height = px(value.height)
  return x === null || y === null || width === null || height === null
    ? null
    : { x, y, width, height }
}

/**
 * What the page says it typed, or null when it is not that or too long to keep; `long` takes one of
 * any length a document may have.
 */
export function parseDocKept(value: unknown, long = false): DocKept | null {
  if (!isRecord(value)) return null
  const at = offset(value.at)
  const { was, now, version, hash, autoSave, cut } = value
  if (at === null || typeof was !== 'string' || typeof now !== 'string') return null
  if (was.length > DOC_KEPT_CHARS) return null
  if (now.length > (long ? KEPT_WHOLE_CHARS : DOC_KEPT_CHARS)) return null
  if (cut !== undefined && (!long || was !== '' || version === undefined || !isKeptLength(cut))) {
    return null
  }
  if (version !== undefined && (!Number.isSafeInteger(version) || (version as number) < 1)) {
    return null
  }
  if (hash !== undefined && (typeof hash !== 'string' || !TEXT_HASH.test(hash))) return null
  if (autoSave !== undefined && typeof autoSave !== 'boolean') return null
  return {
    at,
    was,
    now,
    ...(cut !== undefined && { cut }),
    ...(version !== undefined && { version: version as number }),
    ...(hash !== undefined && { hash }),
    ...(autoSave !== undefined && { autoSave }),
  }
}

/** Deterministic 64-bit (16-hex-char) non-cryptographic fingerprint of document Markdown text. */
export function hashDocumentText(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 ^= code & 0xff
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (code >>> 8) ^ (code & 0xff)
    h2 = Math.imul(h2, 0x01000193) ^ (i & 0xff)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

/**
 * Computes the minimal single changed span between `was` and `now`, or null when unchanged or
 * larger than `DOC_KEPT_CHARS`; with `long`, one of any length the document may have.
 */
export function docKeptOf(
  was: string,
  now: string,
  version?: number | null,
  autoSave?: boolean,
  long = false,
): DocKept | null {
  if (was === now) return null
  let start = 0
  while (start < was.length && start < now.length && was[start] === now[start]) start++
  let end = 0
  while (
    end < was.length - start &&
    end < now.length - start &&
    was[was.length - 1 - end] === now[now.length - 1 - end]
  ) {
    end++
  }
  const before = was.slice(start, was.length - end)
  const after = now.slice(start, now.length - end)
  const cut = before.length > DOC_KEPT_CHARS || after.length > DOC_KEPT_CHARS
  if (cut && (!long || after.length > KEPT_WHOLE_CHARS)) return null
  const validVersion =
    typeof version === 'number' && Number.isSafeInteger(version) && version >= 1
      ? version
      : undefined
  if (cut && validVersion === undefined) return null
  return {
    at: start,
    was: cut ? '' : before,
    now: after,
    ...(cut && { cut: before.length }),
    ...(validVersion !== undefined && { version: validVersion }),
    hash: hashDocumentText(now),
    ...(autoSave !== undefined && { autoSave }),
  }
}

/**
 * Reconciles a kept document edit span against the currently loaded version:
 * - `'already-saved'` when `loaded.text` already matches `kept.hash` (unmount flush landed)
 * - `'patched'` when the base version matches (when known) and the span still applies cleanly
 * - `'conflict'` when the document diverged to different content
 */
export function applyDocKept(
  loaded: { version: number; text: string },
  kept: DocKept,
): DocKeptResolution {
  if (kept.hash !== undefined && hashDocumentText(loaded.text) === kept.hash) {
    return { kind: 'already-saved' }
  }
  if (
    (kept.version === undefined || loaded.version === kept.version) &&
    kept.at <= loaded.text.length &&
    loaded.text.startsWith(kept.was, kept.at)
  ) {
    const end = kept.at + (kept.cut ?? kept.was.length)
    const text = loaded.text.slice(0, kept.at) + kept.now + loaded.text.slice(end)
    if (kept.hash === undefined || hashDocumentText(text) === kept.hash) {
      return { kind: 'patched', text }
    }
  }
  return { kind: 'conflict' }
}

function heading(value: unknown): DocHeading | null {
  if (!isRecord(value)) return null
  const at = offset(value.at)
  const y = px(value.y)
  const words = text(value.text, DOC_TEXT_CHARS)
  const { level, slug } = value
  if (at === null || y === null || words === null) return null
  if (!Number.isInteger(level) || (level as number) < 1 || (level as number) > 6) return null
  if (typeof slug !== 'string' || !SLUG.test(slug)) return null
  return { at, level: level as number, slug, text: words, y }
}

function place(value: unknown): DocPlace | null {
  if (!isRecord(value)) return null
  const at = offset(value.at)
  const y = px(value.y)
  const height = px(value.height)
  return at === null || y === null || height === null ? null : { at, y, height }
}

function list<T>(value: unknown, max: number, each: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value) || value.length > max) return null
  const out: T[] = []
  for (const item of value) {
    const parsed = each(item)
    if (parsed === null) return null
    out.push(parsed)
  }
  return out
}

const SAVE_STATES: readonly DocSaveState[] = [
  'editing',
  'saving',
  'saved',
  'failed',
  'conflict',
  'refused',
]

/** A report of the document viewer's, or null for anything else. */
export function parseDocReport(value: unknown): DocReport | null {
  if (!isRecord(value)) return null
  switch (value.t) {
    case 'layout': {
      const version = value.version
      const height = px(value.height)
      const headings = list(value.headings, DOC_HEADINGS, heading)
      const places = list(value.places, DOC_PLACES, place)
      if (!Number.isSafeInteger(version) || (version as number) < 1) return null
      if (height === null || !headings || !places) return null
      const agent = isRecord(value.agent)
        ? { y: px(value.agent.y), height: px(value.agent.height) }
        : null
      return {
        t: 'layout',
        version: version as number,
        height,
        headings,
        places,
        ...(agent && agent.y !== null && agent.height !== null
          ? { agent: { y: agent.y, height: agent.height } }
          : {}),
      }
    }
    case 'pick': {
      const at = offset(value.at)
      const words = text(value.text, DOC_TEXT_CHARS)
      const where = box(value.box)
      if (at === null || words === null || !where) return null
      if (typeof value.tag !== 'string' || !TAG.test(value.tag)) return null
      return { t: 'pick', at, tag: value.tag, text: words, box: where }
    }
    case 'select': {
      if (value.at === null) return { t: 'select', at: null }
      const at = offset(value.at)
      const words = text(value.text, DOC_TEXT_CHARS)
      const quote = text(value.quote, DOC_QUOTE_CHARS)
      const quoteRange = parseDocQuoteRange(value.quoteRange)
      if (value.quoteRange !== undefined && !quoteRange) return null
      const where = box(value.box)
      if (at === null || words === null || !quote || !where) return null
      if (typeof value.tag !== 'string' || !TAG.test(value.tag)) return null
      return {
        t: 'select',
        at,
        tag: value.tag,
        text: words,
        quote,
        ...(quoteRange && { quoteRange }),
        box: where,
        ...(value.final === true ? { final: true } : {}),
      }
    }
    case 'format': {
      const block = value.block === null ? null : DOC_BLOCKS.find((b) => b === value.block)
      if (
        block === undefined ||
        !Array.isArray(value.marks) ||
        value.marks.length > DOC_MARKS.length
      )
        return null
      const marks: DocMark[] = []
      for (const mark of value.marks) {
        const known = DOC_MARKS.find((m) => m === mark)
        if (!known) return null
        if (!marks.includes(known)) marks.push(known)
      }
      if (typeof value.table !== 'boolean') return null
      if (typeof value.undo !== 'boolean' || typeof value.redo !== 'boolean') return null
      let caret: Extract<DocReport, { t: 'format' }>['caret'] = null
      if (value.caret !== null) {
        if (!isRecord(value.caret)) return null
        const at = offset(value.caret.at)
        const words = text(value.caret.text, DOC_TEXT_CHARS)
        const where = box(value.caret.box)
        const tag = value.caret.tag
        if (at === null || words === null || !where) return null
        if (typeof tag !== 'string' || !TAG.test(tag)) return null
        caret = { at, tag, text: words, box: where }
      }
      return {
        t: 'format',
        block,
        marks,
        table: value.table,
        undo: value.undo,
        redo: value.redo,
        caret,
      }
    }
    case 'save': {
      const state = SAVE_STATES.find((s) => s === value.state)
      const version = value.version
      if (!state || typeof value.undo !== 'boolean') return null
      if (version !== null && (!Number.isSafeInteger(version) || (version as number) < 1)) {
        return null
      }
      const save = {
        t: 'save',
        state,
        version: version as number | null,
        undo: value.undo,
      } as const
      if (value.kept === undefined) return save
      return { ...save, kept: value.kept === null ? null : parseDocKept(value.kept) }
    }
    case 'kept': {
      const kept = parseDocKept(value.kept, true)
      return kept && isKeptLength(value.seq) ? { t: 'kept', seq: value.seq, kept } : null
    }
    case 'copy': {
      if (!isCopyId(value.id)) return null
      if (typeof value.text !== 'string' || value.text.length > DOC_COPY_CHARS) return null
      return { t: 'copy', id: value.id, text: value.text }
    }
    case 'diagram': {
      if (typeof value.code !== 'string') return null
      if (value.code.trim().length === 0 || value.code.length > DOC_DIAGRAM_CHARS) return null
      return { t: 'diagram', code: value.code }
    }
    case 'image': {
      if (typeof value.src !== 'string') return null
      const normalized = imagePathOf(value.src)
      if (!normalized || artifactPathProblem(normalized) !== null || !isImagePath(normalized)) {
        return null
      }
      const alt = value.alt === undefined ? '' : text(value.alt, DOC_TEXT_CHARS)
      if (alt === null) return null
      return { t: 'image', src: normalized, alt }
    }
    case 'pick-diagram':
      return { t: 'pick-diagram' }
    case 'open-diagram':
    case 'expand-diagram': {
      if (!isValidDiagramId(value.id)) return null
      if (value.page !== undefined && !isValidDiagramPageId(value.page)) return null
      return {
        t: value.t,
        id: value.id,
        ...(value.page !== undefined ? { page: value.page } : {}),
      }
    }
    case 'open-artifact':
      return typeof value.href === 'string' &&
        value.href.length <= 2048 &&
        parseArtifactLink(value.href) !== null
        ? { t: 'open-artifact', href: value.href }
        : null
    case 'restore-diagram':
    case 'retry-diagram':
      return isValidDiagramId(value.id) ? { t: value.t, id: value.id } : null
    case 'reveal': {
      const where = box(value.box)
      return where ? { t: 'reveal', box: where } : null
    }
    case 'held':
      return { t: 'held' }
    case 'moved':
      return { t: 'moved' }
    default:
      return null
  }
}

/** The headings the outline lists: a lone top heading is the document's title, not a section. */
export function outlineHeadings(headings: readonly DocHeading[]): readonly DocHeading[] {
  const first = headings[0]
  if (!first || first.level !== 1) return headings
  return headings.some((h, i) => i > 0 && h.level === 1) ? headings : headings.slice(1)
}
