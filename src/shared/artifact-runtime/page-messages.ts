// The page runtime's wire format, version 1: what a client posts into an artifact's frame to drive
// it, what the page sends back, and the checks a client makes of it. Everything a page sends is
// untrusted: only the shapes below pass, each field capped.

import type { CommentPinState } from '../artifact-comments'
import {
  RUNTIME_MESSAGE_BYTES,
  RUNTIME_PATH,
  RUNTIME_VERSION,
  type RuntimeAnswer,
} from '../artifact-capabilities'
import { artifactPathProblem, isHtmlPath } from '../artifact-files'
import { MAX_ARTIFACT_SCROLL_PX } from '../artifact-scroll'
import { parseDeckReport, type DeckDrive, type DeckReport } from './deck-sheet'
import { parseDocReport, type DocDrive, type DocReport } from './document-sheet'
import { parseBookReport, type BookDrive, type BookReport } from './workbook-sheet'
import type { EmbeddedDiagramSnapshots } from '../diagram-embed'

export { RUNTIME_PATH, RUNTIME_VERSION, type RuntimeAnswer }

/** The most a page's message may be, as UTF-8 bytes. */
export const MESSAGE_BYTES = 64 * 1024
/** The most a message with the cells a user copied may be, which are longer than any report. */
export const COPY_MESSAGE_BYTES = RUNTIME_MESSAGE_BYTES

export const SNIPPET_CHARS = 120
/** The most elements a single marquee selection may report. */
export const MAX_MULTI_SELECT = 24
const TAG = /^[a-z][a-z0-9-]{0,31}$/
const CHANNEL = /^[A-Za-z0-9_-]{8,64}$/
const ID_CHARS = 64
const MAX_OFFSET = 64 * 1024 * 1024
const MAX_VERSION = 999_999_999
const MAX_PX = 10_000
const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/
export const TEXT_ALIGNS = ['left', 'center', 'right', 'justify'] as const
export type TextAlign = (typeof TEXT_ALIGNS)[number]

/** What the server tells the runtime it adds to a page. */
export interface RuntimeConfig {
  v: typeof RUNTIME_VERSION
  /** `fetch` posts to RUNTIME_PATH on the page's origin; `port` waits for the client's port. */
  transport: 'fetch' | 'port'
  /** The served file's path in its version. */
  path: string
  /** What the file's start tags are marked with, before their offsets, in this response. */
  mark: string
  /** The served version, when known, so the editor matches live text against the same version. */
  version?: number
}

/** An element's look as the page computes it, for the edit panel to start from. */
export interface ElementStyle {
  color: string | null
  background: string | null
  fontSize: number | null
  fontWeight: number | null
  textAlign: TextAlign | null
  /** Top, right, bottom, left. */
  padding: [number, number, number, number] | null
  radius: number | null
}

/** Live DOM text summary of a text-only element, used to detect script-controlled text. */
export interface DomTextSummary {
  /** Leading characters of newline-normalized textContent, capped to SNIPPET_CHARS. */
  head: string
  /** Full UTF-16 length of newline-normalized textContent. */
  length: number
}

/** What a page reports of the element picked in it. */
export interface PageSelection {
  /** The served file the element is in. */
  path: string
  /** Its start tag's offset in that file, or null for an element a script made. */
  src: number | null
  tag: string
  /** The start of its text. */
  text: string
  /** It holds text and no elements, so its text can be edited. */
  textOnly: boolean
  style: ElementStyle
  /** The tags of the elements it lies in, outermost first, up to the body; absent from older pages. */
  ancestors?: string[]
  /** Viewport-relative bounding box of the picked element in iframe CSS pixels. */
  box?: PageBox
  /** Normalized [0..1] click coordinate when clicking blank space in Comment mode. */
  point?: { x: number; y: number }
  /** True when the page runtime observed a script modifying this element's text or children. */
  scriptedText?: boolean
  /** Newline-normalized DOM textContent summary for text-only elements, before any Kettu preview. */
  domText?: DomTextSummary
  /** Artifact version the page was served from, when known. */
  version?: number
}

/** Where an element lies in its page, in CSS pixels. */
export interface PageBox {
  x: number
  y: number
  width: number
  height: number
}

/** Live viewport-relative bounds of the tracked anchor element inside the iframe. */
export interface AnchorRectReport {
  /** Element bounding box in iframe viewport CSS pixels, or null when missing or disconnected. */
  box: PageBox | null
  /** Iframe inner viewport dimensions in CSS pixels. */
  viewport: { width: number; height: number }
}

/** Current document scroll offset reported by an artifact page in CSS pixels. */
export interface PageScrollReport {
  /** Served HTML file path the scroll offset belongs to. */
  path: string
  x: number
  y: number
}

/** The page's report of a pick, or of the pick cleared. */
export interface SelectMessage {
  v: typeof RUNTIME_VERSION
  id: string
  kind: 'select'
  /** The frame's, as its client gave it with select mode. */
  channel: string
  selection: PageSelection | null
  /** Multiple elements picked together via marquee selection in select mode. */
  selections?: PageSelection[]
  /** An answer to `select-locate` instead of a pick: where the element at `src` lies, if anywhere. */
  located?: { src: number; box: PageBox | null }
  /** A key pressed in the page, outside its text fields, instead of a pick, after `select-keys`. */
  key?: PageKey | ModeKey
  /** What a document's viewer reports instead of a pick, after `select-doc`. */
  doc?: DocReport
  /** What a deck's viewer reports instead of a pick, after `select-deck`. */
  deck?: DeckReport
  /** What a workbook's viewer reports instead of a pick, after `select-book`. */
  book?: BookReport
  /** A pick that landed on a comment pin, by its number, instead of on an element. */
  pin?: number
  /** Viewport-relative bounding box of the pin's anchored element when a pin is picked. */
  pinBox?: PageBox
  /** The picked element's text as typed in place after `text-edit`; `done` once typing ends. */
  typed?: { text: string; done: boolean }
  /** Live viewport-relative bounds of the tracked anchor element while a popover is open. */
  anchor?: AnchorRectReport
  /** Current document scroll offset reported while scroll tracking is active. */
  scroll?: PageScrollReport
  /** Pin currently under the pointer in comment mode, or null when leaving a pin. */
  hoverPin?: { n: number; box: PageBox } | null
  /** Result of dropping a dragged pin onto an element (or null when nothing lies there). */
  repinned?: { n: number; selection: PageSelection | null }
  /** User scrolled or dragged inside the frame while `select-follow` was active. */
  moved?: true
}

/**
 * The most bytes `message` may be, still unchecked: more for copied cells and for what an editor
 * could not save than for the rest.
 */
export function pageMessageLimit(message: unknown): number {
  if (!isRecord(message)) return MESSAGE_BYTES
  const { book, doc, deck } = message
  const long =
    (isRecord(book) && (book.t === 'copy' || book.t === 'kept')) ||
    (isRecord(doc) && doc.t === 'kept') ||
    // A deck reports each text that waits, whole.
    (isRecord(deck) && deck.t === 'save')
  return long ? COPY_MESSAGE_BYTES : MESSAGE_BYTES
}

/** How a frame's messages are counted, each kind on its own. */
export type SelectRate = 'pick' | 'anchor' | 'save' | 'kept'

/**
 * The messages of each kind a frame may send in a second; more are dropped. An editor reports how
 * its changes save apart from the rest, which quick typing uses up: with a save's report dropped,
 * an export would wait for a save that is done, or take a version without the last changes.
 */
export const SELECT_RATES: Record<SelectRate, number> = {
  pick: 20,
  anchor: 70,
  save: 70,
  kept: 20,
}

export function selectRate({ anchor, scroll, doc, deck, book }: SelectMessage): SelectRate {
  if (anchor !== undefined || scroll !== undefined) return 'anchor'
  const t = (doc ?? deck ?? book)?.t
  return t === 'save' || t === 'kept' ? t : 'pick'
}

/**
 * The keys a page passes on while asked to, so the viewer around it keeps stepping through frames
 * once the user clicked into one.
 */
export const PAGE_KEYS = ['ArrowLeft', 'ArrowRight', 'Escape', 'g'] as const
export type PageKey = (typeof PAGE_KEYS)[number]

/**
 * The keys that change the viewer's mode, which a page passes on only while the viewer comments or
 * edits: in View they are the page's own.
 */
export const MODE_KEYS = ['v', 'c', 'e'] as const
export type ModeKey = (typeof MODE_KEYS)[number]

export function isModeKey(key: string): key is ModeKey {
  return (MODE_KEYS as readonly string[]).includes(key)
}

/** A numbered pin on an element, or on the page when `src` is null or the element is gone. */
export interface Pin {
  n: number
  src: number | null
  /** The thread has an answer, so the pin goes grey (kept for older runtimes). */
  answered: boolean
  /** `lost`: its element is gone, so it waits dashed on the page; `done`: resolved, a hollow check. */
  kind?: 'lost' | 'done'
  /** Full 7-state comment pin look; optional for backward compatibility with older clients. */
  state?: CommentPinState
  /** Unsent draft currently excluded from the send selection (dashed muted look). */
  held?: boolean
  /** Normalized 0..1 position fallback when `src` is null (e.g. point or area comments). */
  point?: { x: number; y: number }
  /** Its thread is open beside it. */
  active?: boolean
}

/** CSS colors a page draws comment pins in: the badge and its number, the ground under a lost or
 * resolved pin, and a resolved pin's check. The open thread's pin takes the accent. */
export interface PinColors {
  ink: string
  text: string
  ground: string
  done: string
  /** Optional accent/status colors for newer comment states; older runtimes ignore them. */
  attention?: string
  muted?: string
  border?: string
}

/** What a client posts into a frame. The page only receives these. */
export type DriveMessage =
  | {
      v: typeof RUNTIME_VERSION
      kind: 'select-mode'
      mode: 'select' | 'comment' | null
      channel: string
      /** The outline's color, a CSS color from the app's theme. */
      accent: string
      /** The pins' colors from the app's theme; an older client sends none. */
      pinColors?: PinColors
    }
  | { v: typeof RUNTIME_VERSION; kind: 'select-point'; x: number; y: number }
  | { v: typeof RUNTIME_VERSION; kind: 'select-leave' }
  | { v: typeof RUNTIME_VERSION; kind: 'select-pick'; x: number; y: number }
  // Resolves the element under (x, y) when dropping a dragged comment pin.
  | { v: typeof RUNTIME_VERSION; kind: 'select-repin'; n: number; x: number; y: number }
  // Live marquee drag rectangle in iframe viewport CSS pixels (`rect: null` cancels it).
  | { v: typeof RUNTIME_VERSION; kind: 'select-marquee'; rect: PageBox | null; commit?: boolean }
  // Removes one element by index from the active multi-element marquee selection.
  | { v: typeof RUNTIME_VERSION; kind: 'select-remove'; index: number }
  | {
      v: typeof RUNTIME_VERSION
      kind: 'select-source'
      src: number | null
      /** Report the element picked, as a pick by pointer does; the page then shows it edited. */
      tell?: boolean
    }
  | { v: typeof RUNTIME_VERSION; kind: 'select-pins'; pins: Pin[] }
  | { v: typeof RUNTIME_VERSION; kind: 'preview-style'; style: PreviewStyle }
  | { v: typeof RUNTIME_VERSION; kind: 'preview-text'; text: string }
  | { v: typeof RUNTIME_VERSION; kind: 'preview-reset' }
  | { v: typeof RUNTIME_VERSION; kind: 'transport' }
  // Where the element whose start tag lies at `src` is, answered as a select message's `located`.
  | { v: typeof RUNTIME_VERSION; kind: 'select-locate'; src: number; channel: string }
  // Values for the parameters the page declares, shown at once and kept until the page reloads.
  | { v: typeof RUNTIME_VERSION; kind: 'params'; values: Record<string, string | number | boolean> }
  // The frame loads the next version of this page now, which comes back where this one is scrolled.
  | { v: typeof RUNTIME_VERSION; kind: 'keep-scroll' }
  // Pass PAGE_KEYS on as select messages with `key`, or stop; `modes` does the same for MODE_KEYS.
  | {
      v: typeof RUNTIME_VERSION
      kind: 'select-keys'
      on: boolean
      modes?: boolean
      channel: string
    }
  // How a document's viewer shows its document, and what it does once.
  | DocDrive
  // Which slide a deck's viewer shows and how, and what it does once.
  | DeckDrive
  // Live snapshots of diagram artifacts embedded in a document or slide deck.
  | { v: typeof RUNTIME_VERSION; kind: 'select-diagrams'; diagrams: EmbeddedDiagramSnapshots }
  // Which sheet a workbook's viewer shows and how, and what it does once.
  | BookDrive
  // Scrolls the element whose start tag lies at `src` into view, as a thread's card asks; when
  // `channel` is given, answers with its viewport box in `located` so a popover can sit by it.
  | { v: typeof RUNTIME_VERSION; kind: 'select-reveal'; src: number; channel?: string }
  // Tracks an element's viewport-relative bounds while a popover is open; `null` stops tracking.
  | {
      v: typeof RUNTIME_VERSION
      kind: 'select-anchor'
      channel: string
      target: number | 'picked' | null
    }
  // Smoothly scrolls the tracked or targeted anchor element back into the center of the viewport.
  | { v: typeof RUNTIME_VERSION; kind: 'select-scroll-anchor'; target?: number | 'picked' }
  // Scrolls the page while a pick layer over it takes the wheel.
  | { v: typeof RUNTIME_VERSION; kind: 'select-scroll'; dx: number; dy: number }
  // Reports the page's document scroll offset as select messages with `scroll`, or stops.
  | { v: typeof RUNTIME_VERSION; kind: 'select-scroll-track'; on: boolean; channel: string }
  // Reports a user wheel or drag gesture inside the frame as `moved: true` while following.
  | { v: typeof RUNTIME_VERSION; kind: 'select-follow'; on: boolean; channel: string }
  // Restores the page's document scroll offset for `path` (instant, yielding to anchors/input).
  | {
      v: typeof RUNTIME_VERSION
      kind: 'select-scroll-restore'
      path: string
      x: number
      y: number
      seq: number
    }
  // Picks the element around the picked one, reported as a pick.
  | { v: typeof RUNTIME_VERSION; kind: 'select-up'; levels: number }
  // Lets the user type the picked element's text in place, reported as `typed`, or stops.
  | { v: typeof RUNTIME_VERSION; kind: 'text-edit'; on: boolean }

/** The properties a direct edit may write into a start tag's `style`, by their CSS names. */
export const EDITABLE_PROPERTIES = [
  'color',
  'background-color',
  'font-size',
  'font-weight',
  'text-align',
  'padding',
  'border-radius',
] as const
export type EditableProperty = (typeof EDITABLE_PROPERTIES)[number]
export type PreviewStyle = Partial<Record<EditableProperty, string>>

export const EDIT_TEXT_CHARS = 10_000

const PX = /^(0|[1-9][0-9]{0,3})(\.[0-9]{1,2})?px$/
const VALUE_CHECKS: Readonly<Record<EditableProperty, (value: string) => boolean>> = {
  color: (v) => HEX.test(v),
  'background-color': (v) => HEX.test(v),
  'font-size': (v) => PX.test(v) && parseFloat(v) >= 1,
  'font-weight': (v) => /^[1-9]00$/.test(v),
  'text-align': (v) => (TEXT_ALIGNS as readonly string[]).includes(v),
  padding: (v) => {
    const parts = v.split(' ')
    return parts.length >= 1 && parts.length <= 4 && parts.every((part) => PX.test(part))
  },
  'border-radius': (v) => PX.test(v),
}

/**
 * Whether `value` may be written as `property` in a start tag's style: a hex color, pixels, a
 * weight or an alignment, so nothing in it can end the declaration or the attribute.
 */
export function isEditableValue(property: string, value: unknown): boolean {
  return (
    typeof value === 'string' &&
    Object.hasOwn(VALUE_CHECKS, property) &&
    VALUE_CHECKS[property as EditableProperty](value)
  )
}

/** A style for the preview and the edit: each property checked, the rest dropped. */
export function checkedStyle(value: unknown): PreviewStyle | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const style: PreviewStyle = {}
  for (const [property, v] of Object.entries(value)) {
    if (!isEditableValue(property, v)) return null
    style[property as EditableProperty] = v as string
  }
  return style
}

type Fields = Record<string, unknown>

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function px(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_PX
    ? Math.round(value * 100) / 100
    : null
}

function style(value: unknown): ElementStyle {
  const o = isRecord(value) ? value : {}
  const color = (v: unknown): string | null =>
    typeof v === 'string' && HEX.test(v.toLowerCase()) ? v.toLowerCase() : null
  const weight = o.fontWeight
  const padding = o.padding
  return {
    color: color(o.color),
    background: color(o.background),
    fontSize: px(o.fontSize),
    fontWeight:
      typeof weight === 'number' && Number.isInteger(weight) && weight >= 1 && weight <= 1000
        ? weight
        : null,
    textAlign: (TEXT_ALIGNS as readonly unknown[]).includes(o.textAlign)
      ? (o.textAlign as TextAlign)
      : null,
    padding:
      Array.isArray(padding) && padding.length === 4 && padding.every((p) => px(p) !== null)
        ? (padding.map((p) => px(p)!) as [number, number, number, number])
        : null,
    radius: px(o.radius),
  }
}

/** Text from a page as one line, capped; it is only ever shown as plain text. */
export function snippet(value: unknown, max = SNIPPET_CHARS): string {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const line = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  return Array.from(line).slice(0, max).join('')
}

function selection(value: unknown): PageSelection | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const { path, src, tag, textOnly } = value
  if (typeof path !== 'string' || artifactPathProblem(path) !== null || !isHtmlPath(path)) {
    return undefined
  }
  if (
    src !== null &&
    !(Number.isSafeInteger(src) && (src as number) >= 0 && (src as number) <= MAX_OFFSET)
  ) {
    return undefined
  }
  if (typeof tag !== 'string' || !TAG.test(tag)) return undefined
  const picked: PageSelection = {
    path,
    src: src as number | null,
    tag,
    text: snippet(value.text),
    textOnly: textOnly === true,
    style: style(value.style),
  }
  const { ancestors } = value
  if (Array.isArray(ancestors)) {
    picked.ancestors = ancestors
      .slice(-ANCESTORS)
      .filter((a): a is string => typeof a === 'string' && TAG.test(a))
  }
  if (value.box !== undefined) {
    const box = parseBox(value.box)
    if (box) picked.box = box
  }
  if (isRecord(value.point)) {
    const px = value.point.x
    const py = value.point.y
    if (
      typeof px === 'number' &&
      Number.isFinite(px) &&
      px >= 0 &&
      px <= 1 &&
      typeof py === 'number' &&
      Number.isFinite(py) &&
      py >= 0 &&
      py <= 1
    ) {
      picked.point = { x: px, y: py }
    }
  }
  if (value.scriptedText === true) picked.scriptedText = true
  if (value.domText !== undefined) {
    const domText = parseDomText(value.domText)
    if (domText) picked.domText = domText
  }
  if (
    Number.isSafeInteger(value.version) &&
    (value.version as number) >= 1 &&
    (value.version as number) <= MAX_VERSION
  ) {
    picked.version = value.version as number
  }
  return picked
}

function parseDomText(value: unknown): DomTextSummary | null {
  if (!isRecord(value)) return null
  const { head, length } = value
  if (typeof head !== 'string' || !Number.isSafeInteger(length)) return null
  const n = length as number
  if (n < 0 || n > MAX_OFFSET || head.length !== Math.min(n, SNIPPET_CHARS)) return null
  return { head, length: n }
}

/** The most ancestors a pick names. */
export const ANCESTORS = 8

/** A page's `select` message, or null for anything else. */
export function parseSelectMessage(value: unknown): SelectMessage | null {
  if (!isRecord(value) || value.v !== RUNTIME_VERSION || value.kind !== 'select') return null
  const { id, channel } = value
  if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) return null
  if (typeof channel !== 'string' || !CHANNEL.test(channel)) return null
  const picked = selection(value.selection)
  if (picked === undefined) return null
  const message: SelectMessage = {
    v: RUNTIME_VERSION,
    id,
    kind: 'select',
    channel,
    selection: picked,
  }
  if (value.selections !== undefined) {
    if (
      picked !== null ||
      !Array.isArray(value.selections) ||
      value.selections.length === 0 ||
      value.selections.length > MAX_MULTI_SELECT
    ) {
      return null
    }
    const items: PageSelection[] = []
    for (const entry of value.selections) {
      const parsed = selection(entry)
      if (!parsed) return null
      items.push(parsed)
    }
    message.selections = items
  }
  if (value.located !== undefined) {
    const located = locatedOf(value.located)
    if (!located || picked !== null || message.selections) return null
    message.located = located
  }
  if (value.key !== undefined) {
    const key = [...PAGE_KEYS, ...MODE_KEYS].find((k) => k === value.key)
    if (!key || picked !== null || message.selections || message.located) return null
    message.key = key
  }
  if (value.doc !== undefined) {
    const doc = parseDocReport(value.doc)
    if (!doc || picked !== null || message.selections || message.located || message.key) return null
    message.doc = doc
  }
  if (value.deck !== undefined) {
    const deck = parseDeckReport(value.deck)
    if (
      !deck ||
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc
    ) {
      return null
    }
    message.deck = deck
  }
  if (value.book !== undefined) {
    const book = parseBookReport(value.book)
    if (
      !book ||
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc ||
      message.deck
    ) {
      return null
    }
    message.book = book
  }
  if (value.pin !== undefined) {
    const pin = value.pin
    if (!Number.isSafeInteger(pin) || (pin as number) < 1 || (pin as number) > MAX_PINS) return null
    if (
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc ||
      message.deck ||
      message.book
    ) {
      return null
    }
    message.pin = pin as number
    if (value.pinBox !== undefined) {
      const pinBox = parseBox(value.pinBox)
      if (!pinBox) return null
      message.pinBox = pinBox
    }
  } else if (value.pinBox !== undefined) {
    return null
  }
  if (value.typed !== undefined) {
    const typed = value.typed
    if (!isRecord(typed) || typeof typed.text !== 'string' || typeof typed.done !== 'boolean') {
      return null
    }
    if (
      typed.text.length > EDIT_TEXT_CHARS ||
      picked !== null ||
      message.selections ||
      message.located ||
      message.key
    ) {
      return null
    }
    if (message.pin !== undefined || message.doc || message.deck || message.book) return null
    message.typed = { text: typed.text, done: typed.done }
  }
  if (value.anchor !== undefined) {
    const anchor = anchorOf(value.anchor)
    if (
      !anchor ||
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc ||
      message.deck ||
      message.book ||
      message.pin !== undefined ||
      message.typed
    ) {
      return null
    }
    message.anchor = anchor
  }
  if (value.scroll !== undefined) {
    const scroll = scrollOf(value.scroll)
    if (
      !scroll ||
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc ||
      message.deck ||
      message.book ||
      message.pin !== undefined ||
      message.typed ||
      message.anchor
    ) {
      return null
    }
    message.scroll = scroll
  }
  if (value.hoverPin !== undefined) {
    if (
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc ||
      message.deck ||
      message.book ||
      message.pin !== undefined ||
      message.typed ||
      message.anchor ||
      message.scroll
    ) {
      return null
    }
    if (value.hoverPin === null) {
      message.hoverPin = null
    } else if (
      isRecord(value.hoverPin) &&
      Number.isSafeInteger(value.hoverPin.n) &&
      (value.hoverPin.n as number) >= 1 &&
      (value.hoverPin.n as number) <= MAX_PINS
    ) {
      const box = parseBox(value.hoverPin.box)
      if (!box) return null
      message.hoverPin = { n: value.hoverPin.n as number, box }
    } else {
      return null
    }
  }
  if (value.repinned !== undefined) {
    if (
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc ||
      message.deck ||
      message.book ||
      message.pin !== undefined ||
      message.typed ||
      message.anchor ||
      message.scroll ||
      message.hoverPin !== undefined
    ) {
      return null
    }
    if (
      !isRecord(value.repinned) ||
      !Number.isSafeInteger(value.repinned.n) ||
      (value.repinned.n as number) < 1 ||
      (value.repinned.n as number) > MAX_PINS
    ) {
      return null
    }
    const sel = selection(value.repinned.selection)
    if (sel === undefined) return null
    message.repinned = { n: value.repinned.n as number, selection: sel }
  }
  if (value.moved !== undefined) {
    if (
      value.moved !== true ||
      picked !== null ||
      message.selections ||
      message.located ||
      message.key ||
      message.doc ||
      message.deck ||
      message.book ||
      message.pin !== undefined ||
      message.typed ||
      message.anchor ||
      message.scroll ||
      message.hoverPin !== undefined ||
      message.repinned !== undefined
    ) {
      return null
    }
    message.moved = true
  }
  return message
}

/** The most pins a page draws. */
export const MAX_PINS = 1_000

function finiteCoord(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6
}

function parseBox(value: unknown): PageBox | null {
  if (!isRecord(value)) return null
  if (
    !finiteCoord(value.x) ||
    !finiteCoord(value.y) ||
    !finiteCoord(value.width) ||
    !finiteCoord(value.height) ||
    value.width < 0 ||
    value.height < 0
  ) {
    return null
  }
  return { x: value.x, y: value.y, width: value.width, height: value.height }
}

function anchorOf(value: unknown): AnchorRectReport | null {
  if (!isRecord(value)) return null
  const box = value.box === null ? null : parseBox(value.box)
  if (value.box !== null && !box) return null
  const vp = value.viewport
  if (
    !isRecord(vp) ||
    !finiteCoord(vp.width) ||
    !finiteCoord(vp.height) ||
    vp.width < 0 ||
    vp.height < 0
  ) {
    return null
  }
  return { box, viewport: { width: vp.width, height: vp.height } }
}

function locatedOf(value: unknown): { src: number; box: PageBox | null } | null {
  if (!isRecord(value)) return null
  const { src, box } = value
  if (!Number.isSafeInteger(src) || (src as number) < 0 || (src as number) > MAX_OFFSET) return null
  if (box === null) return { src: src as number, box: null }
  const parsed = parseBox(box)
  if (!parsed) return null
  return { src: src as number, box: parsed }
}

function scrollCoord(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0 || value > MAX_ARTIFACT_SCROLL_PX) return null
  const rounded = Math.round(value * 100) / 100
  return rounded === 0 ? 0 : rounded
}

function scrollOf(value: unknown): PageScrollReport | null {
  if (!isRecord(value)) return null
  const { path, x, y } = value
  if (typeof path !== 'string' || artifactPathProblem(path) !== null || !isHtmlPath(path)) {
    return null
  }
  const rx = scrollCoord(x)
  const ry = scrollCoord(y)
  if (rx === null || ry === null) return null
  return { path, x: rx, y: ry }
}

/** The most uncaught errors a page reports in one load; the runtime sends no more. */
export const PAGE_ERRORS = 20
export const ERROR_MESSAGE_CHARS = 300
const SOURCE_CHARS = 200
const MAX_LINE = 10_000_000
const LOAD = /^[A-Za-z0-9_-]{8,32}$/

/**
 * An uncaught error or unhandled rejection in a page's own script, as the page said it: only ever
 * shown as plain text and handed to an agent as data.
 */
export interface PageError {
  kind: 'error' | 'rejection'
  message: string
  /** The script's path on the artifact's origin, where the page named one. */
  source: string | null
  line: number | null
  column: number | null
}

/** A page's report of one error: the served file it is in and the page load it happened in. */
export interface PageErrorMessage {
  v: typeof RUNTIME_VERSION
  id: string
  kind: 'page-error'
  path: string
  /** The page's own random name for the load, which a reload replaces. */
  load: string
  error: PageError
}

function position(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_LINE
    ? (value as number)
    : null
}

/** A page's `page-error` message, its fields capped, or null for anything else. */
export function parsePageError(value: unknown): PageErrorMessage | null {
  if (!isRecord(value) || value.v !== RUNTIME_VERSION || value.kind !== 'page-error') return null
  const { id, path, load, error } = value
  if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) return null
  if (typeof path !== 'string' || artifactPathProblem(path) !== null || !isHtmlPath(path)) {
    return null
  }
  if (typeof load !== 'string' || !LOAD.test(load) || !isRecord(error)) return null
  const message = snippet(error.message, ERROR_MESSAGE_CHARS)
  const source = snippet(error.source, SOURCE_CHARS)
  return {
    v: RUNTIME_VERSION,
    id,
    kind: 'page-error',
    path,
    load,
    error: {
      kind: error.kind === 'rejection' ? 'rejection' : 'error',
      message: message === '' ? 'Error' : message,
      source: source === '' ? null : source,
      line: position(error.line),
      column: position(error.column),
    },
  }
}

/** A page's message by its kind: phase-owned `select` and `preview` ones, or a capability's. */
export type PageMessage =
  | { kind: 'select'; message: SelectMessage }
  | { kind: 'error'; message: PageErrorMessage }
  | { kind: 'capability'; message: Fields & { v: 1; id: string; kind: string } }

/** A message's text from a page, parsed and sorted, or null when it is not a version 1 message. */
export function parsePageMessage(value: unknown): PageMessage | null {
  if (!isRecord(value) || value.v !== RUNTIME_VERSION) return null
  const { id, kind } = value
  if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) return null
  if (typeof kind !== 'string' || kind.length > 32) return null
  if (kind.startsWith('select') || kind.startsWith('preview')) {
    const message = parseSelectMessage(value)
    return message ? { kind: 'select', message } : null
  }
  if (kind === 'page-error') {
    const message = parsePageError(value)
    return message ? { kind: 'error', message } : null
  }
  return { kind: 'capability', message: value as Fields & { v: 1; id: string; kind: string } }
}

/**
 * What a client answers a capability message with while it has no capabilities to offer: `use`
 * finds none, and anything else is unsupported.
 */
export function noCapability(message: { id: string; kind: string }): RuntimeAnswer {
  if (message.kind === 'use') return { v: RUNTIME_VERSION, id: message.id, ok: true, value: null }
  return {
    v: RUNTIME_VERSION,
    id: message.id,
    ok: false,
    error: { code: 'unsupported', message: 'Kettu offers no such capability here' },
  }
}

/** The answer to a message a client took but has nothing to return for. */
export function received(id: string): RuntimeAnswer {
  return { v: RUNTIME_VERSION, id, ok: true, value: null }
}

/** A channel for a frame's reports, which routes them to the frame that asked; not a secret. */
export function isChannel(value: unknown): value is string {
  return typeof value === 'string' && CHANNEL.test(value)
}
