// Where an agent's artifact write lands, told from its tool call's arguments: whole ones, or the
// prefix of their JSON that has arrived so far while the agent streams them.

import { ARTIFACT_ENTRY, isHtmlPath } from '@shared/artifact-files'
import { type ArtifactPlace, slidePlace } from '@shared/artifact-links'
import {
  documentParagraphs,
  documentSections,
  paragraphAt,
  paragraphPlace,
  slideTitle,
} from '@shared/artifact-changes'
import { type CellRange, parseCell, rangeName } from '@shared/artifact-sheet'
import { parseDeck } from '@shared/artifact-slides'
import { type ArtifactTypeName, CONTENT_ENTRIES } from '@shared/artifact-types'
import type { CanvasDoc } from '@shared/canvas-doc'
import { nodeName } from '@shared/diagram/drawing'
import { parseDiagram } from '@shared/diagram/format'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonPath = (string | number)[]

/**
 * The value of a prefix of a JSON text: what has arrived of it, with its last string cut where the
 * text ends and a number, literal or key that has not fully arrived left out. `open` is the path to
 * that cut string, null when no string was cut; `value` is undefined when nothing has arrived.
 */
export function partialJson(text: string): { value: Json | undefined; open: JsonPath | null } {
  let i = 0
  let open: JsonPath | null = null
  const path: JsonPath = []
  const space = (): void => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++
  }
  // A string from its opening quote; `cut` when the text ends inside it.
  const string = (): { value: string; cut: boolean } => {
    i++
    let out = ''
    while (i < text.length) {
      const c = text[i]!
      if (c === '"') {
        i++
        return { value: out, cut: false }
      }
      if (c !== '\\') {
        out += c
        i++
        continue
      }
      const e = text[i + 1]
      if (e === undefined) break
      if (e === 'u') {
        const hex = text.slice(i + 2, i + 6)
        if (hex.length < 4) break
        out += String.fromCharCode(parseInt(hex, 16))
        i += 6
        continue
      }
      out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[e] ?? e
      i += 2
    }
    i = text.length
    return { value: out, cut: true }
  }
  const value = (): Json | undefined => {
    space()
    const c = text[i]
    if (c === undefined) return undefined
    if (c === '"') {
      const s = string()
      if (s.cut) open = [...path]
      return s.value
    }
    if (c === '{') {
      i++
      const obj: { [key: string]: Json } = {}
      for (;;) {
        space()
        if (i >= text.length) return obj
        if (text[i] === '}') {
          i++
          return obj
        }
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] !== '"') return obj
        const key = string()
        if (key.cut) return obj
        space()
        if (text[i] !== ':') return obj
        i++
        path.push(key.value)
        const v = value()
        path.pop()
        if (v === undefined) return obj
        obj[key.value] = v
      }
    }
    if (c === '[') {
      i++
      const arr: Json[] = []
      for (;;) {
        space()
        if (i >= text.length) return arr
        if (text[i] === ']') {
          i++
          return arr
        }
        if (text[i] === ',') {
          i++
          continue
        }
        path.push(arr.length)
        const v = value()
        path.pop()
        if (v === undefined) return arr
        arr.push(v)
      }
    }
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64))
    // A token that runs to the end of the text may not have fully arrived.
    if (!m || i + m[0].length >= text.length) {
      i = text.length
      return undefined
    }
    i += m[0].length
    return JSON.parse(m[0]) as Json
  }
  const result = value()
  return { value: result, open }
}

/** What a write call names: its artifact, and the part of it that its arguments end on so far. */
export interface WriteTarget {
  id: string
  /** The file, null for the entry its kind edits by default. */
  path: string | null
  /** The text an edit replaces, once it has fully arrived; null for a whole file. */
  replacing: string | null
  /** What it writes there, so far. */
  text: string | null
  /** A canvas frame its canvas operations name. */
  frame: string | null
}

function record(value: Json | undefined): { [key: string]: Json } | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function str(value: Json | undefined): string | null {
  return typeof value === 'string' ? value : null
}

/**
 * The target of an update_artifact call from its arguments, whole or a prefix with `open` the path
 * to the string cut at its end; null before its artifact's id has arrived, and for other tools. A
 * new artifact has no viewer open yet, so only changes count.
 */
export function writeTarget(
  tool: string,
  input: Json | undefined,
  open: JsonPath | null = null,
): WriteTarget | null {
  if (tool !== 'update_artifact') return null
  const args = record(input)
  const id = str(args?.id)
  if (!args || !id || (open?.[0] === 'id' && open.length === 1)) return null
  const cut = (p: JsonPath): boolean =>
    open !== null && open.length === p.length && p.every((k, n) => open[n] === k)
  const base: WriteTarget = { id, path: null, replacing: null, text: null, frame: null }
  // The key arriving now is the one written; with none, edits are the most precise of them.
  const keys = ['edits', 'files', 'html', 'canvas'] as const
  const last = keys.find((key) => key === open?.[0])
  const which = last ?? keys.find((key) => key in args)
  const edits = Array.isArray(args.edits) ? args.edits : null
  const files = Array.isArray(args.files) ? args.files : null
  if (which === 'edits' && edits?.length) {
    const n = edits.length - 1
    const edit = record(edits[n])
    if (!edit) return base
    const oldText = str(edit.old_text)
    return {
      ...base,
      path: str(edit.path),
      replacing: oldText !== null && !cut(['edits', n, 'old_text']) ? oldText : null,
      text: str(edit.new_text),
    }
  }
  if (which === 'files' && files?.length) {
    const file = record(files[files.length - 1])
    const path = str(file?.path)
    if (!file || path === null || cut(['files', files.length - 1, 'path'])) return base
    return { ...base, path, text: str(file.content) }
  }
  if (which === 'html') return { ...base, path: ARTIFACT_ENTRY, text: str(args.html) }
  if (which === 'canvas' && Array.isArray(args.canvas)) {
    for (let n = args.canvas.length - 1; n >= 0; n--) {
      const op = record(args.canvas[n])
      const object = record(op?.object)
      const frame = object?.type === 'page' ? str(object.id) : op?.op === 'set' ? str(op.id) : null
      if (frame) return { ...base, frame }
    }
  }
  return base
}

/**
 * The path of keys and indexes to the value at `offset` in a JSON text, as deep as the text is
 * well formed there: ["slides", 2, "title"] inside a deck's third slide's title.
 */
export function jsonPathAt(text: string, offset: number): JsonPath {
  const stack: { key: string | number | null; array: boolean; index: number }[] = []
  let pendingKey: string | null = null
  let afterColon = false
  let i = 0
  const current = (): JsonPath => stack.flatMap((frame) => (frame.key === null ? [] : [frame.key]))
  while (i < text.length && i <= offset) {
    const c = text[i]!
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const top = stack[stack.length - 1]
      const isKey = top && !top.array && !afterColon
      if (offset > i && offset <= j) {
        const path = current()
        if (top?.array) path.push(top.index)
        else if (!isKey && pendingKey !== null) path.push(pendingKey)
        return path
      }
      if (isKey) {
        try {
          pendingKey = JSON.parse(text.slice(i, j + 1)) as string
        } catch {
          pendingKey = null
        }
      }
      i = j + 1
      continue
    }
    if (c === ':') afterColon = true
    else if (c === ',') {
      afterColon = false
      const top = stack[stack.length - 1]
      if (top?.array) top.index++
      else pendingKey = null
    } else if (c === '{' || c === '[') {
      const top = stack[stack.length - 1]
      const key = top ? (top.array ? top.index : pendingKey) : null
      stack.push({ key, array: c === '[', index: 0 })
      pendingKey = null
      afterColon = false
    } else if (c === '}' || c === ']') {
      stack.pop()
      afterColon = false
    }
    i++
  }
  const path = current()
  const top = stack[stack.length - 1]
  if (top?.array) path.push(top.index)
  else if (pendingKey !== null && afterColon) path.push(pendingKey)
  return path
}

/** What a place is resolved against: the version the write starts from. */
export interface WriteBase {
  type: ArtifactTypeName | null
  canvas: CanvasDoc | null
  /** A text file of the version, null when it has none at that path. */
  text(path: string): string | null
}

const CELL_KEY = /"([A-Z]{1,3}[1-9]\d{0,6})"\s*:/g

/** The range spanning the cells named as keys in `texts`, null when none is. */
function keysRange(texts: readonly (string | null)[]): string | null {
  let range: CellRange | null = null
  for (const text of texts) {
    if (!text) continue
    for (const m of text.matchAll(CELL_KEY)) {
      const at = parseCell(m[1]!)
      if (!at) continue
      range = range
        ? {
            r1: Math.min(range.r1, at.row),
            c1: Math.min(range.c1, at.col),
            r2: Math.max(range.r2, at.row),
            c2: Math.max(range.c2, at.col),
          }
        : { r1: at.row, c1: at.col, r2: at.row, c2: at.col }
    }
  }
  return range ? rangeName(range) : null
}

/**
 * Where the target lands in `base`: the place and the file. The place is null when it cannot be
 * told, as for a whole file replaced or a passage the file does not hold.
 */
export function writePlace(
  base: WriteBase,
  target: WriteTarget,
): { place: ArtifactPlace | null; path: string } {
  const path = target.path ?? (base.type ? CONTENT_ENTRIES[base.type] : ARTIFACT_ENTRY)
  if (target.frame) return { place: { kind: 'frame', id: target.frame }, path }
  const frame = base.canvas?.pages.find((page) => page.file === path)
  if (frame) return { place: { kind: 'frame', id: frame.id }, path }
  if (base.canvas) return { place: null, path }
  const text = base.text(path)
  const at = target.replacing !== null && text !== null ? text.indexOf(target.replacing) : -1
  if (base.type === 'document' && path === CONTENT_ENTRIES.document) {
    if (at < 0 || text === null) return { place: null, path }
    const section = [...documentSections(text)].reverse().find((s) => s.from <= at)
    if (!section?.slug) return { place: null, path }
    const paragraph = paragraphAt(documentParagraphs(text), at)
    // A write to the heading itself names the section alone.
    const own = paragraph && paragraph.section === section.slug && paragraph.from <= at
    return {
      place: (own && paragraphPlace(paragraph)) || { kind: 'section', slug: section.slug },
      path,
    }
  }
  if (base.type === 'slides' && path === CONTENT_ENTRIES.slides) {
    if (at < 0 || text === null) return { place: null, path }
    const where = jsonPathAt(text, at)
    if (where[0] !== 'slides' || typeof where[1] !== 'number') return { place: null, path }
    const parsed = parseDeck(text)
    const slide = parsed && 'deck' in parsed ? parsed.deck.slides[where[1]] : undefined
    return { place: slidePlace(where[1] + 1, slide ? slideTitle(slide) : null), path }
  }
  if (base.type === 'sheet' && path === CONTENT_ENTRIES.sheet) {
    if (text === null) return { place: null, path }
    const where = at >= 0 ? jsonPathAt(text, at) : []
    let sheetIndex = where[0] === 'sheets' && typeof where[1] === 'number' ? where[1] : null
    let names: string[]
    try {
      const book = JSON.parse(text) as { sheets?: { name?: unknown }[] }
      names = (book.sheets ?? []).map((s) => (typeof s.name === 'string' ? s.name : ''))
    } catch {
      return { place: null, path }
    }
    if (sheetIndex === null && names.length === 1) sheetIndex = 0
    const sheet = sheetIndex === null ? undefined : names[sheetIndex]
    if (!sheet) return { place: null, path }
    const range =
      keysRange([target.text]) ??
      keysRange([target.replacing]) ??
      (where[2] === 'cells' && typeof where[3] === 'string' && parseCell(where[3])
        ? where[3]
        : null)
    return { place: range ? { kind: 'range', sheet, range } : null, path }
  }
  if (base.type === 'diagram' && path === CONTENT_ENTRIES.diagram) {
    const parsed = at >= 0 && text !== null ? parseDiagram(text) : null
    if (!parsed || !('diagram' in parsed)) return { place: null, path }
    const where = jsonPathAt(text!, at)
    const page = where[0] === 'pages' ? parsed.diagram.pages[Number(where[1])] : undefined
    if (!page) return { place: null, path }
    // An edge is written at the node it leaves.
    const id =
      where[2] === 'nodes'
        ? page.nodes[Number(where[3])]?.id
        : where[2] === 'edges'
          ? page.edges[Number(where[3])]?.from
          : undefined
    return { place: id ? { kind: 'node', page: page.id, id } : { kind: 'page', id: page.id }, path }
  }
  if (!base.type && isHtmlPath(path)) return { place: { kind: 'file', path }, path }
  return { place: null, path }
}

/**
 * What a place is called in `base`, as a card names where an agent writes: a section's heading, a
 * slide's title, a frame's name, a sheet's name with its range or a page file's name; null when it
 * has none, as a slide without a title.
 */
export function placeName(
  base: WriteBase,
  place: ArtifactPlace | null,
  path: string,
): string | null {
  switch (place?.kind) {
    case undefined:
      return null
    case 'node': {
      const node = diagramPage(base, path, place.page)?.nodes.find((n) => n.id === place.id)
      return node ? nodeName(node) : null
    }
    case 'frame':
    case 'page':
      if (base.type === 'diagram') return diagramPage(base, path, place.id)?.name ?? null
      return base.canvas?.pages.find((page) => page.id === place.id)?.name ?? null
    case 'section': {
      const text = base.text(path)
      return text === null
        ? null
        : (documentSections(text).find((s) => s.slug === place.slug)?.heading ?? null)
    }
    case 'slide': {
      const text = base.text(path)
      const parsed = text === null ? null : parseDeck(text)
      const slide = parsed && 'deck' in parsed ? parsed.deck.slides[place.number - 1] : undefined
      return slide ? slideTitle(slide) : null
    }
    case 'range':
      return `${place.sheet} ${place.range}`
    case 'file':
      return place.path.split('/').pop() ?? place.path
  }
}

function diagramPage(base: WriteBase, path: string, id: string) {
  const text = base.text(path)
  const parsed = text === null ? null : parseDiagram(text)
  return parsed && 'diagram' in parsed ? parsed.diagram.pages.find((page) => page.id === id) : null
}
