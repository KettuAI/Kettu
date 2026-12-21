/**
 * Pure heuristics for long thinking-block disclosures: clamped preview slicing, progressive
 * chunked mounting steps, and large-disclosure instant-toggle thresholds.
 */

/** Maximum logical lines kept when slicing a settled thinking block behind a collapsed Clamp. */
export const THOUGHT_PREVIEW_MAX_LINES = 28

/** Maximum UTF-16 code units kept when slicing a settled thinking block behind a collapsed Clamp. */
export const THOUGHT_PREVIEW_MAX_CHARS = 2_400

/** Initial Markdown chunks mounted synchronously when expanding a long settled thinking block. */
export const INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS = 1

/** Additional Markdown chunks mounted per transition frame after the initial viewport batch. */
export const PROGRESSIVE_MARKDOWN_CHUNK_STEP = 2

/** Maximum lines per settled chunk before splitting long paragraphs or unordered lists. */
export const SETTLED_CHUNK_MAX_LINES = 32

/** Minimum trailing lines kept attached to avoid tiny orphan sub-chunks at the end. */
const MIN_TRAILING_SPLIT_LINES = 8

/** Default content height (px) above which layout-driven disclosure animations switch to instant. */
export const LARGE_DISCLOSURE_DEFAULT_PX = 640

/** Minimum threshold (px) on short split panes so short cards and clamped previews still animate. */
export const LARGE_DISCLOSURE_MIN_PX = 480

/** Maximum threshold (px) on tall monitors so multi-thousand-pixel blocks never thrash layout. */
export const LARGE_DISCLOSURE_MAX_PX = 960

/** Viewport-height fraction used to scale the large-disclosure threshold across window sizes. */
export const LARGE_DISCLOSURE_VIEWPORT_RATIO = 0.85

/** Hysteresis band (px) preventing rapid oscillation right at the large-disclosure threshold. */
export const LARGE_DISCLOSURE_HYSTERESIS_PX = 80

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const DISPLAY_MATH_FENCE_RE = /^ {0,3}\$\$\s*$/
const REF_OR_FOOTNOTE_DEF_QUICK_RE = /^ {0,3}\[(?:\^[^\]\s]+|[^\]]+)\]:/m
const REF_OR_FOOTNOTE_DEF_LINE_RE = /^ {0,3}\[(?:\^[^\]\s]+|[^\]]+)\]:/

export interface ClampedThoughtPreviewOptions {
  maxLines?: number
  maxChars?: number
}

export interface ClampedThoughtPreview {
  markdown: string
  truncated: boolean
}

export interface LargeDisclosureInput {
  /** Measured height (px) of the collapsible body content. */
  contentHeight: number
  /** Visible height (px) of the enclosing scroll viewport, if known. */
  viewportHeight?: number
  /** Previous large-disclosure state for hysteresis while height is live. */
  previouslyLarge?: boolean
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

function isFenceClose(rawLine: string, fenceChar: '`' | '~', fenceLen: number): boolean {
  const trimmed = rawLine.replace(/^ {0,3}/, '').trimEnd()
  if (trimmed.length < fenceLen) return false
  const code = fenceChar.charCodeAt(0)
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) !== code) return false
  }
  return true
}

function advanceFenceState(
  rawLine: string,
  state: { fenceChar: '`' | '~' | null; fenceLen: number; inDisplayMath: boolean },
): void {
  if (state.fenceChar === null) {
    const open = FENCE_OPEN_RE.exec(rawLine)
    if (open) {
      const marker = open[1]!
      const info = open[2]!
      if (marker[0] === '~' || !info.includes('`')) {
        state.fenceChar = marker[0] as '`' | '~'
        state.fenceLen = marker.length
        return
      }
    }
    if (DISPLAY_MATH_FENCE_RE.test(rawLine)) {
      state.inDisplayMath = !state.inDisplayMath
    }
    return
  }
  if (isFenceClose(rawLine, state.fenceChar, state.fenceLen)) {
    state.fenceChar = null
    state.fenceLen = 0
  }
}

function hasDefinitionAfter(
  markdown: string,
  from: number,
  initialFence: { fenceChar: '`' | '~' | null; fenceLen: number; inDisplayMath: boolean },
): boolean {
  const rest = markdown.slice(from)
  if (!REF_OR_FOOTNOTE_DEF_QUICK_RE.test(rest)) return false
  const state = { ...initialFence }
  let pos = from
  const len = markdown.length
  while (pos <= len) {
    let end = markdown.indexOf('\n', pos)
    if (end === -1) end = len
    const rawLine =
      end > pos && markdown.charCodeAt(end - 1) === 13
        ? markdown.slice(pos, end - 1)
        : markdown.slice(pos, end)
    if (state.fenceChar === null && !state.inDisplayMath) {
      if (REF_OR_FOOTNOTE_DEF_LINE_RE.test(rawLine)) return true
    }
    advanceFenceState(rawLine, state)
    if (end === len) break
    pos = end + 1
  }
  return false
}

function safeCharCut(text: string, limit: number): number {
  let cut = Math.min(text.length, Math.max(1, limit))
  const prevCode = text.charCodeAt(cut - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && cut < text.length) {
    cut++
  }
  return cut
}

/**
 * Slices a long settled thinking block to a clean preview prefix while it sits behind a collapsed
 * `Clamp`. Preserves full content when short, when reference/footnote definitions appear later in
 * the text, and cleanly closes any open fenced code or display-math block at the cut boundary.
 */
export function sliceClampedThoughtPreview(
  markdown: string,
  options?: ClampedThoughtPreviewOptions,
): ClampedThoughtPreview {
  const maxLines = Math.max(1, options?.maxLines ?? THOUGHT_PREVIEW_MAX_LINES)
  const maxChars = Math.max(120, options?.maxChars ?? THOUGHT_PREVIEW_MAX_CHARS)
  const len = markdown.length
  if (len === 0) return { markdown, truncated: false }

  const state = { fenceChar: null as '`' | '~' | null, fenceLen: 0, inDisplayMath: false }
  let lines = 0
  let pos = 0
  let cutPos = -1

  while (pos < len) {
    let end = markdown.indexOf('\n', pos)
    if (end === -1) end = len
    const nextLineEnd = end < len ? end + 1 : len
    const rawLine =
      end > pos && markdown.charCodeAt(end - 1) === 13
        ? markdown.slice(pos, end - 1)
        : markdown.slice(pos, end)

    if (nextLineEnd > maxChars) {
      cutPos = pos === 0 ? safeCharCut(markdown, maxChars) : pos
      if (pos === 0) advanceFenceState(markdown.slice(0, cutPos), state)
      break
    }

    advanceFenceState(rawLine, state)
    lines++
    pos = nextLineEnd

    if (lines >= maxLines && pos < len) {
      cutPos = pos
      break
    }
  }

  if (cutPos === -1 || cutPos >= len) {
    return { markdown, truncated: false }
  }

  if (hasDefinitionAfter(markdown, cutPos, state)) {
    return { markdown, truncated: false }
  }

  let preview = markdown.slice(0, cutPos).replace(/\r?\n$/, '')
  if (state.fenceChar !== null) {
    preview += `\n${state.fenceChar.repeat(state.fenceLen)}`
  } else if (state.inDisplayMath) {
    preview += '\n$$'
  }

  return { markdown: preview, truncated: true }
}

/**
 * Resolves the content-height threshold (px) above which disclosure animations switch from
 * frame-by-frame layout transitions to instant expansion/collapse.
 */
export function resolveLargeDisclosureThreshold(viewportHeight?: number): number {
  if (viewportHeight === undefined || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return LARGE_DISCLOSURE_DEFAULT_PX
  }
  const scaled = Math.round(viewportHeight * LARGE_DISCLOSURE_VIEWPORT_RATIO)
  return clamp(scaled, LARGE_DISCLOSURE_MIN_PX, LARGE_DISCLOSURE_MAX_PX)
}

/**
 * Returns true when a disclosure body is tall enough that animating `grid-template-rows` or
 * `max-height` would spend frames laying out off-screen content.
 */
export function shouldUseInstantDisclosure({
  contentHeight,
  viewportHeight,
  previouslyLarge = false,
}: LargeDisclosureInput): boolean {
  if (!Number.isFinite(contentHeight) || contentHeight <= 0) return false
  const enter = resolveLargeDisclosureThreshold(viewportHeight)
  const exit = Math.max(
    LARGE_DISCLOSURE_MIN_PX - LARGE_DISCLOSURE_HYSTERESIS_PX,
    enter - LARGE_DISCLOSURE_HYSTERESIS_PX,
  )
  return contentHeight >= (previouslyLarge ? exit : enter)
}

/** Advances progressive chunk mounting toward `total` in bounded batches. */
export function nextProgressiveChunkCount(
  current: number,
  total: number,
  step = PROGRESSIVE_MARKDOWN_CHUNK_STEP,
): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  const safeStep =
    Number.isFinite(step) && step > 0 ? Math.floor(step) : PROGRESSIVE_MARKDOWN_CHUNK_STEP
  const safeCurrent = Number.isFinite(current) && current > 0 ? Math.floor(current) : 0
  return Math.min(total, safeCurrent + safeStep)
}

export interface SettledMarkdownSlice {
  text: string
  /** True when the slice ends mid-paragraph or mid-unordered-list so adjacent chunks join seamlessly. */
  continued: boolean
}

const TOP_UNORDERED_ITEM_RE = /^[-*]\s+\S/
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)\s*$/
const BLOCK_PREFIX_RE = /^(?:[ \t]|#{1,6}(?:\s|$)|>|[-*+]\s|\d+[.)]\s|\||`|~|<|\$\$)/

function updateInlineCodeFence(line: string, openRun: number): number {
  let run = openRun
  let i = 0
  while (i < line.length) {
    if (line.charCodeAt(i) === 96) {
      let len = 1
      while (i + len < line.length && line.charCodeAt(i + len) === 96) len++
      if (run === 0) run = len
      else if (run === len) run = 0
      i += len
      continue
    }
    i++
  }
  return run
}

function isPlainHardBreakLine(line: string): boolean {
  if (line.trim() === '') return false
  if (THEMATIC_BREAK_RE.test(line) || SETEXT_UNDERLINE_RE.test(line)) return false
  return !BLOCK_PREFIX_RE.test(line)
}

function isTopLevelUnorderedItem(line: string): boolean {
  return TOP_UNORDERED_ITEM_RE.test(line) && !THEMATIC_BREAK_RE.test(line)
}

/**
 * Subdivides a single settled chunk that exceeds `maxLines` (such as a 150-line single-newline
 * thinking trace or long unordered bullet list) at safe line boundaries so progressive mounting
 * and `content-visibility: auto` chunk containment apply without changing visible spacing.
 */
export function splitLongSettledChunk(
  chunk: string,
  options?: { maxLines?: number; hardBreaks?: boolean },
): SettledMarkdownSlice[] {
  const maxLines = Math.max(8, options?.maxLines ?? SETTLED_CHUNK_MAX_LINES)
  const hardBreaks = options?.hardBreaks ?? true
  if (chunk.length === 0) return [{ text: chunk, continued: false }]

  // Collect line start/end offsets in a single pass; fast-exit when already within `maxLines`.
  const starts: number[] = []
  const ends: number[] = []
  let pos = 0
  const len = chunk.length
  while (pos <= len) {
    let end = chunk.indexOf('\n', pos)
    if (end === -1) end = len
    starts.push(pos)
    ends.push(end)
    if (end === len) break
    pos = end + 1
  }
  const totalLines = starts.length
  if (totalLines <= maxLines) return [{ text: chunk, continued: false }]

  const emptyFence = { fenceChar: null as '`' | '~' | null, fenceLen: 0, inDisplayMath: false }
  if (hasDefinitionAfter(chunk, 0, emptyFence)) {
    return [{ text: chunk, continued: false }]
  }

  const state = { fenceChar: null as '`' | '~' | null, fenceLen: 0, inDisplayMath: false }
  const rawLineAt = (index: number): string => {
    const s = starts[index]!
    const e = ends[index]!
    return e > s && chunk.charCodeAt(e - 1) === 13 ? chunk.slice(s, e - 1) : chunk.slice(s, e)
  }

  const slices: SettledMarkdownSlice[] = []
  let sliceStartLine = 0
  let inlineCodeRun = 0
  let inUnorderedList = false
  let prevPlain = false
  let prevBlank = true

  for (let i = 0; i < totalLines; i++) {
    const rawLine = rawLineAt(i)
    const blank = rawLine.trim() === ''
    const inSpecialBlock = state.fenceChar !== null || state.inDisplayMath
    const linesSoFar = i - sliceStartLine
    const linesLeft = totalLines - i

    if (!inSpecialBlock && linesSoFar >= maxLines && linesLeft >= MIN_TRAILING_SPLIT_LINES) {
      if (prevBlank && !blank && inlineCodeRun === 0) {
        slices.push({
          text: chunk.slice(starts[sliceStartLine]!, starts[i]!).replace(/(?:\r?\n)+$/, ''),
          continued: false,
        })
        sliceStartLine = i
      } else if (inUnorderedList && inlineCodeRun === 0 && isTopLevelUnorderedItem(rawLine)) {
        slices.push({
          text: chunk.slice(starts[sliceStartLine]!, starts[i]!).replace(/\r?\n$/, ''),
          continued: true,
        })
        sliceStartLine = i
      } else if (hardBreaks && prevPlain && inlineCodeRun === 0 && isPlainHardBreakLine(rawLine)) {
        slices.push({
          text: chunk.slice(starts[sliceStartLine]!, starts[i]!).replace(/\r?\n$/, ''),
          continued: true,
        })
        sliceStartLine = i
      }
    }

    advanceFenceState(rawLine, state)
    const nowSpecial = state.fenceChar !== null || state.inDisplayMath
    if (nowSpecial) {
      inlineCodeRun = 0
      inUnorderedList = false
      prevPlain = false
      prevBlank = false
    } else if (blank) {
      inlineCodeRun = 0
      prevPlain = false
      prevBlank = true
    } else {
      inlineCodeRun = updateInlineCodeFence(rawLine, inlineCodeRun)
      if (isTopLevelUnorderedItem(rawLine)) {
        inUnorderedList = true
        prevPlain = false
      } else if (inUnorderedList && (rawLine.startsWith(' ') || rawLine.startsWith('\t'))) {
        prevPlain = false
      } else {
        inUnorderedList = false
        prevPlain = isPlainHardBreakLine(rawLine)
      }
      prevBlank = false
    }
  }

  if (slices.length === 0) return [{ text: chunk, continued: false }]
  slices.push({
    text: chunk.slice(starts[sliceStartLine]!),
    continued: false,
  })
  return slices
}
