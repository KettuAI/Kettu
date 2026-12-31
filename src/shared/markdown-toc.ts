// Pure Markdown heading parser, H1-H6 outline tree builder, and scroll active-section resolver.
// Shared across the right-side Markdown file preview and the document artifact viewer.

import { GFM, parser } from '@lezer/markdown'
import { markdownBlocks } from './artifact-document'
import { headingSlug } from './artifact-links'
import { buildLineStarts, lineNumberAtOffset } from './markdown-scroll-anchor'

/** Minimum heading count required to show the collapsible Table of Contents entry. */
export const MIN_TOC_HEADINGS = 2

/** Default width (px) for the docked Table of Contents card. */
export const DEFAULT_TOC_WIDTH = 248

/** Minimum user-resized width (px) for the docked Table of Contents card. */
export const MIN_TOC_WIDTH = 180

/** Maximum user-resized width (px) for the docked Table of Contents card. */
export const MAX_TOC_WIDTH = 380

/** Single keyboard Arrow step (px) when resizing the TOC; Shift moves four times as far. */
export const TOC_WIDTH_KEY_STEP = 16

/** Local layout storage key persisting the user's docked Table of Contents width. */
export const TOC_WIDTH_STORAGE_KEY = 'kettu:markdown-toc-width'

/** Minimal storage surface compatible with localStorage and layoutStorage across runtimes. */
export interface TocWidthStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** Clamps a desired docked TOC width (px) into `[MIN_TOC_WIDTH, MAX_TOC_WIDTH]`. */
export function clampTocWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_TOC_WIDTH
  return Math.round(Math.min(MAX_TOC_WIDTH, Math.max(MIN_TOC_WIDTH, width)))
}

/** Resolves a horizontal drag delta (px) on the right edge of the docked TOC into a clamped width. */
export function dragTocWidth(startWidth: number, deltaX: number): number {
  if (!Number.isFinite(startWidth) || !Number.isFinite(deltaX)) return clampTocWidth(startWidth)
  return clampTocWidth(startWidth + deltaX)
}

/**
 * Resolves a keyboard press on the docked TOC resizer: `Home` resets to `DEFAULT_TOC_WIDTH`,
 * `ArrowLeft`/`ArrowRight` step the clamped width, and other keys return `undefined`.
 */
export function stepTocWidth(
  currentWidth: number,
  key: string,
  shiftKey = false,
): number | undefined {
  if (key === 'Home') return DEFAULT_TOC_WIDTH
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return undefined
  const base = clampTocWidth(currentWidth)
  const step = (shiftKey ? 4 : 1) * TOC_WIDTH_KEY_STEP
  return clampTocWidth(base + (key === 'ArrowRight' ? step : -step))
}

/** Parses and validates a raw persisted docked TOC width string, falling back to `DEFAULT_TOC_WIDTH`. */
export function parseStoredTocWidth(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return DEFAULT_TOC_WIDTH
  const trimmed = raw.trim()
  if (trimmed === '') return DEFAULT_TOC_WIDTH
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return DEFAULT_TOC_WIDTH
  return clampTocWidth(parsed)
}

/** Reads and validates the persisted docked TOC width from storage, guarding unavailable storage. */
export function readStoredTocWidth(
  storage: Pick<TocWidthStorage, 'getItem'> | null | undefined,
): number {
  if (!storage) return DEFAULT_TOC_WIDTH
  try {
    return parseStoredTocWidth(storage.getItem(TOC_WIDTH_STORAGE_KEY))
  } catch {
    return DEFAULT_TOC_WIDTH
  }
}

/** Clamps and persists the docked TOC width to storage, returning the clamped width. */
export function writeStoredTocWidth(
  storage: Pick<TocWidthStorage, 'setItem'> | null | undefined,
  width: number,
): number {
  const clamped = clampTocWidth(width)
  if (!storage) return clamped
  try {
    storage.setItem(TOC_WIDTH_STORAGE_KEY, String(clamped))
  } catch {
    // Storage may be full or restricted; keep the clamped in-memory width.
  }
  return clamped
}

export type MarkdownHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6

/** A single extracted Markdown heading (H1-H6). */
export interface MarkdownHeading {
  /** Unique anchor id within the document (duplicates disambiguated as slug, slug-1, slug-2...). */
  id: string
  /** Heading depth from 1 (H1) to 6 (H6). */
  level: MarkdownHeadingLevel
  /** Normalized display text with inline Markdown formatting stripped. */
  text: string
  /** 1-based source line number where the heading begins. */
  line: number
  /** 0-based character offset where the heading begins in the raw Markdown text. */
  from: number
  /** 0-based ordinal index among extracted headings in document order. */
  index: number
}

/** A hierarchical node in an H1-H6 outline tree. */
export interface MarkdownTocNode<T extends { id: string; level: number } = MarkdownHeading> {
  item: T
  children: MarkdownTocNode<T>[]
}

/** Measured heading offset relative to a scroll container's content origin. */
export interface HeadingScrollPosition {
  id: string
  top: number
}

/** Scroll viewport metrics used to compute the currently active heading. */
export interface ActiveHeadingOptions {
  scrollTop: number
  viewportHeight: number
  scrollHeight: number
  /** Reading activation line below the viewport top in CSS pixels. */
  activationOffset?: number
  /** Optional heading explicitly picked via TOC click, pinned while near its landing offset. */
  picked?: { id: string; targetTop: number } | null
}

const HEADING_KIND_RE = /^(?:ATX|Setext)Heading([1-6])$/
const HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*)?\/?>/g
const AUTOLINK_RE = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+)>/g
const ASCII_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g

const singleStrike = { resolve: 'Strikethrough', mark: 'StrikethroughMark' }
const doubleStrike = { ...singleStrike }
const punctuation = /[\p{P}\p{S}]/u
const headingParser = parser.configure(GFM).configure({
  parseInline: [
    {
      name: 'Strikethrough',
      parse(context, next, pos) {
        if (next !== 126) return -1
        let end = pos + 1
        while (context.char(end) === 126) end++
        if (end - pos > 2) return end
        const before = /.$/su.exec(context.slice(Math.max(pos - 2, context.offset), pos))?.[0] ?? ''
        const after = /^./su.exec(context.slice(end, end + 2))?.[0] ?? ''
        const open =
          /\S/.test(after) &&
          (!punctuation.test(after) || !before.trim() || punctuation.test(before.slice(-1)))
        const close =
          /\S/.test(before) &&
          (!punctuation.test(before) || !after.trim() || punctuation.test(after))
        const delimiter = end - pos === 1 ? singleStrike : doubleStrike
        return context.addDelimiter(delimiter, pos, end, open, close)
      },
    },
  ],
})

function inlineFormattingOffsets(text: string): Set<number> {
  const prefix = '## '
  const offsets = new Set<number>()
  headingParser.parse(prefix + text).iterate({
    enter(node) {
      if (node.name !== 'EmphasisMark' && node.name !== 'StrikethroughMark') return
      for (let offset = node.from; offset < node.to; offset++) offsets.add(offset - prefix.length)
    },
  })
  return offsets
}

interface InlineSegment {
  code: boolean
  text: string
}

/** Splits inline Markdown into literal code spans and regular text runs per CommonMark backtick rules. */
function splitCodeSpans(input: string): InlineSegment[] {
  const formatting = inlineFormattingOffsets(input)
  const segments: InlineSegment[] = []
  let plain = ''
  let i = 0
  while (i < input.length) {
    // Keep escaped backticks in plain text so they never open a code span.
    if (input[i] === '\\' && input[i + 1] === '`') {
      plain += '\\`'
      i += 2
      continue
    }
    if (input[i] !== '`') {
      if (!formatting.has(i)) plain += input[i]
      i += 1
      continue
    }
    let ticks = 1
    while (i + ticks < input.length && input[i + ticks] === '`') ticks += 1
    // Find a matching closing backtick run of the exact same length.
    let close = -1
    let j = i + ticks
    while (j < input.length) {
      if (input[j] !== '`') {
        j += 1
        continue
      }
      let run = 1
      while (j + run < input.length && input[j + run] === '`') run += 1
      if (run === ticks) {
        close = j
        break
      }
      j += run
    }
    if (close < 0) {
      plain += input.slice(i, i + ticks)
      i += ticks
      continue
    }
    if (plain !== '') {
      segments.push({ code: false, text: plain })
      plain = ''
    }
    let content = input.slice(i + ticks, close)
    // CommonMark 6.1: strip one matching leading/trailing space when not all spaces.
    if (
      content.length >= 2 &&
      content.startsWith(' ') &&
      content.endsWith(' ') &&
      /[^ ]/.test(content)
    ) {
      content = content.slice(1, -1)
    }
    segments.push({ code: true, text: content })
    i = close + ticks
  }
  if (plain !== '') {
    segments.push({ code: false, text: plain })
  }
  return segments
}

/** Strips inline Markdown formatting outside code spans so TOC labels read as clean plain text. */
function stripPlainSegment(text: string): string {
  let out = text
  // Unwrap autolinks before stripping HTML tags.
  out = out.replace(AUTOLINK_RE, '$1')
  // Unwrap inline images and links (repeat to handle nested image-in-link patterns).
  for (let pass = 0; pass < 3; pass++) {
    const next = out
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    if (next === out) break
    out = next
  }
  // Remove inline HTML tags while keeping their inner text.
  out = out.replace(HTML_TAG_RE, '')
  return out.replace(ASCII_ESCAPE_RE, '$1')
}

/** Strips optional CommonMark ATX closing hash sequence (`## Title ##` -> `Title`, keeping `C#` and `Title \#`). */
function stripAtxClosingHashes(line: string): string {
  const trimmed = line.replace(/[ \t]+$/, '')
  let end = trimmed.length
  while (end > 0 && trimmed[end - 1] === '#') end -= 1
  if (end === trimmed.length) return trimmed
  // All hashes (empty heading such as `## ###`).
  if (end === 0) return ''
  // Closing hashes must be preceded by space or tab; an escaped `\#` is preceded by `\`.
  const before = trimmed[end - 1]
  if (before === ' ' || before === '\t') {
    return trimmed.slice(0, end).replace(/[ \t]+$/, '')
  }
  return trimmed
}

/** Normalizes raw inline Markdown heading text into clean display text. */
export function stripInlineMarkdown(raw: string): string {
  const segments = splitCodeSpans(raw)
  const codeSpans: string[] = []
  const placeholderPrefix = '\uE000KTOC'
  const placeholderSuffix = '\uE001'
  const masked = segments
    .map((segment) => {
      if (!segment.code) return segment.text
      const index = codeSpans.length
      codeSpans.push(segment.text)
      return `${placeholderPrefix}${index}${placeholderSuffix}`
    })
    .join('')

  const stripped = stripPlainSegment(masked)
  const restored =
    codeSpans.length === 0
      ? stripped
      : stripped.replace(/\uE000KTOC(\d+)\uE001/g, (_match, idx) => codeSpans[Number(idx)] ?? '')
  return restored.replace(/\s+/g, ' ').trim()
}

/** Extracts cleaned display text from an ATX or Setext heading block slice. */
export function extractHeadingBlockText(source: string, kind: string): string {
  if (kind.startsWith('Setext')) {
    const lines = source.split(/\r?\n/)
    // Drop the trailing Setext underline (`===` or `---`).
    const body = lines
      .slice(0, Math.max(1, lines.length - 1))
      .map((line) => line.trim())
      .join(' ')
    return stripInlineMarkdown(body)
  }
  const withoutOpen = source.replace(/\r$/, '').replace(/^[ \t]*#{1,6}(?:[ \t]+|$)/, '')
  return stripInlineMarkdown(stripAtxClosingHashes(withoutOpen))
}

/** Normalizes a heading label into a URL- and Unicode-safe base anchor slug. */
export function slugifyMarkdownHeading(text: string): string {
  return headingSlug(text)
}

/**
 * Allocates a collision-free unique anchor id for `base`, disambiguating duplicates as
 * `base`, `base-1`, `base-2`, and skipping any id already claimed by an explicit heading.
 */
export function allocateUniqueHeadingId(
  base: string,
  usedIds: Set<string>,
  counts: Map<string, number>,
): string {
  if (!usedIds.has(base)) {
    usedIds.add(base)
    if (!counts.has(base)) counts.set(base, 1)
    return base
  }
  let suffix = counts.get(base) ?? 1
  let candidate = `${base}-${suffix}`
  while (usedIds.has(candidate)) {
    suffix += 1
    candidate = `${base}-${suffix}`
  }
  usedIds.add(candidate)
  counts.set(base, suffix + 1)
  return candidate
}

/**
 * Extracts all top-level H1-H6 headings from Markdown text in document order.
 * Uses the CommonMark + GFM block grammar so `#` comments inside fenced code blocks,
 * indented code blocks, HTML comments, and blockquotes are automatically ignored.
 */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  if (!markdown) return []
  const lineStarts = buildLineStarts(markdown)
  const blocks = markdownBlocks(markdown)
  const headings: MarkdownHeading[] = []
  const usedIds = new Set<string>()
  const counts = new Map<string, number>()

  for (const block of blocks) {
    const match = HEADING_KIND_RE.exec(block.kind)
    if (!match) continue
    const level = Number(match[1]) as MarkdownHeadingLevel
    const text = extractHeadingBlockText(markdown.slice(block.from, block.to), block.kind)
    if (!text) continue
    const id = allocateUniqueHeadingId(slugifyMarkdownHeading(text), usedIds, counts)
    headings.push({
      id,
      level,
      text,
      line: lineNumberAtOffset(lineStarts, block.from),
      from: block.from,
      index: headings.length,
    })
  }

  return headings
}

/** Returns whether `markdown` has enough headings to display the Table of Contents entry. */
export function hasMarkdownToc(markdown: string): boolean {
  return extractMarkdownHeadings(markdown).length >= MIN_TOC_HEADINGS
}

/**
 * Builds a nested H1-H6 outline tree from a flat heading list in document order.
 * Handles skipped levels (e.g. H1 -> H4 -> H2) by attaching each heading under the nearest
 * preceding heading of strictly smaller level.
 */
export function buildMarkdownTocTree<T extends { id: string; level: number }>(
  headings: readonly T[],
): MarkdownTocNode<T>[] {
  const roots: MarkdownTocNode<T>[] = []
  const stack: MarkdownTocNode<T>[] = []

  for (const heading of headings) {
    const node: MarkdownTocNode<T> = { item: heading, children: [] }
    while (stack.length > 0 && stack[stack.length - 1]!.item.level >= heading.level) {
      stack.pop()
    }
    const parent = stack[stack.length - 1]
    if (parent) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
    stack.push(node)
  }

  return roots
}

/**
 * Resolves the currently active heading id for a scroll viewport.
 * Highlights the last heading above the reading line, handles bottom-of-document trailing
 * sections, and honors a clicked heading while the viewport remains near its landing scrollTop.
 */
export function findActiveHeadingId(
  positions: readonly HeadingScrollPosition[],
  options: ActiveHeadingOptions,
): string | null {
  if (positions.length === 0) return null

  const { scrollTop, viewportHeight, scrollHeight, activationOffset = 48, picked = null } = options
  const safeTop = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0
  const safeHeight = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0
  const safeScrollHeight = Number.isFinite(scrollHeight) ? Math.max(0, scrollHeight) : 0

  if (
    picked &&
    Math.abs(safeTop - picked.targetTop) <= 4 &&
    positions.some((item) => item.id === picked.id)
  ) {
    return picked.id
  }

  if (safeTop <= 1) {
    return positions[0]!.id
  }

  const atEnd =
    safeHeight > 0 && safeScrollHeight > safeHeight && safeTop + safeHeight >= safeScrollHeight - 4
  const readingLine = atEnd ? safeTop + safeHeight * 0.8 : safeTop + activationOffset

  let activeId = positions[0]!.id
  for (const item of positions) {
    if (item.top <= readingLine) {
      activeId = item.id
    }
  }
  return activeId
}
