// Incremental ANSI parsing, fenced-block unwrapping, and chunked history caching for shell output.

/** A shell block shows this many of the output's last lines until opened. */
export const SHELL_TAIL = 12

/** Target number of earlier lines frozen into one immutable history chunk. */
export const SHELL_HISTORY_CHUNK_LINES = 200

/** Soft character ceiling for freezing a history chunk when lines are unusually long. */
export const SHELL_HISTORY_CHUNK_CHARS = 16_384

/** The subset of ANSI foreground/weight styles a shell block keeps. */
export type AnsiTone = 'red' | 'green' | 'dim' | 'bold' | null

/** A run of output in one of the colors a shell block keeps. */
export interface AnsiRun {
  text: string
  tone: AnsiTone
}

// Every escape sequence a terminal reads: CSI (colors, cursor moves), OSC (titles, links) and the
// two-character ones.
// eslint-disable-next-line no-control-regex
const ESCAPE = /\x1b(?:\[([0-9;?]*)([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

/** Detaches a V8 sliced string from its parent backing string so older stream frames can be GC'd. */
function detachSlice(value: string): string {
  return value.length === 0 ? '' : ` ${value}`.slice(1)
}

/**
 * The text inside a single fenced code block, or null when the text is not one fenced block.
 * An inner line starting with a fence at least as long would have closed the block early, so
 * multi-block or raw Markdown output stays intact instead of losing outer backticks.
 *
 * Uses O(1) outer-fence index checks and native `indexOf` jumps instead of a lazy regex over the
 * entire payload so large streaming outputs never trigger quadratic scans or backtracking.
 */
export function unwrapFencedBlock(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed.length < 7 || !trimmed.startsWith('```') || !trimmed.endsWith('```')) return null
  let fenceLen = 3
  while (fenceLen < trimmed.length && trimmed.charCodeAt(fenceLen) === 96) fenceLen++
  const firstNl = trimmed.indexOf('\n', fenceLen)
  if (firstNl === -1) return null
  for (let i = fenceLen; i < firstNl; i++) {
    if (trimmed.charCodeAt(i) === 96) return null
  }
  const closeStart = trimmed.length - fenceLen
  if (closeStart < firstNl + 1) return null
  for (let i = closeStart; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) !== 96) return null
  }
  let body: string
  if (closeStart === firstNl + 1) {
    body = ''
  } else {
    if (trimmed.charCodeAt(closeStart - 1) !== 10) return null
    body = trimmed.slice(firstNl + 1, closeStart - 1)
  }
  if (body.length >= fenceLen) {
    const target = trimmed.slice(0, fenceLen)
    let hit = body.indexOf(target)
    while (hit !== -1) {
      const lineStart = hit === 0 ? 0 : body.lastIndexOf('\n', hit - 1) + 1
      let onlyIndent = true
      for (let i = lineStart; i < hit; i++) {
        const c = body.charCodeAt(i)
        if (c !== 32 && c !== 9) {
          onlyIndent = false
          break
        }
      }
      if (onlyIndent) return null
      const nextNl = body.indexOf('\n', hit + fenceLen)
      if (nextNl === -1) break
      hit = body.indexOf(target, nextNl + 1)
    }
  }
  return body
}

function applyAnsiSgr(params: string, tone: AnsiTone): AnsiTone {
  if (!params || params === '0' || params === '39' || params === '22') return null
  if (params === '31' || params === '91') return 'red'
  if (params === '32' || params === '92') return 'green'
  if (params === '2' || params === '90') return 'dim'
  if (params === '1') return tone ?? 'bold'
  const codes = params.split(';').map(Number)
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]
    // A foreground, background or underline color by index (5;n) or by value (2;r;g;b).
    if (code === 38 || code === 48 || code === 58) {
      i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0
      continue
    }
    if (code === 0 || code === 39 || code === 22) tone = null
    else if (code === 31 || code === 91) tone = 'red'
    else if (code === 32 || code === 92) tone = 'green'
    else if (code === 2 || code === 90) tone = 'dim'
    else if (code === 1) tone = tone ?? 'bold'
  }
  return tone
}

/**
 * Splits `text` into styled ANSI runs starting from `initialTone`, returning both the runs and
 * the tone active at the end of `text` so subsequent chunks continue seamlessly.
 */
export function parseAnsiRuns(
  text: string,
  initialTone: AnsiTone = null,
): { runs: AnsiRun[]; endTone: AnsiTone } {
  if (!text) return { runs: [], endTone: initialTone }
  if (!text.includes('\x1b')) return { runs: [{ text, tone: initialTone }], endTone: initialTone }
  const runs: AnsiRun[] = []
  let tone: AnsiTone = initialTone
  let at = 0
  const push = (part: string) => {
    if (!part) return
    const last = runs[runs.length - 1]
    if (last && last.tone === tone) last.text += part
    else runs.push({ text: part, tone })
  }
  ESCAPE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ESCAPE.exec(text)) !== null) {
    if (match.index > at) push(text.slice(at, match.index))
    at = match.index + match[0].length
    if (match[2] !== 'm') continue
    tone = applyAnsiSgr(match[1] ?? '', tone)
  }
  if (at < text.length) push(text.slice(at))
  return { runs, endTone: tone }
}

/**
 * The output split by color, keeping only red, green, dim and bold, the colors that carry
 * meaning in test and build output; every other escape sequence is dropped.
 */
export function ansiRuns(text: string, initialTone: AnsiTone = null): AnsiRun[] {
  return parseAnsiRuns(text, initialTone).runs
}

/**
 * Advances only the ANSI tone state across `text.slice(start, end)` without allocating run
 * objects, fast-pathing escape-free slices with a single `indexOf('\x1b')`.
 */
export function advanceAnsiTone(
  text: string,
  start: number,
  end: number,
  initialTone: AnsiTone = null,
): AnsiTone {
  if (start >= end) return initialTone
  const firstEsc = text.indexOf('\x1b', start)
  if (firstEsc === -1 || firstEsc >= end) return initialTone
  const slice = firstEsc === 0 && end === text.length ? text : text.slice(firstEsc, end)
  let tone: AnsiTone = initialTone
  ESCAPE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ESCAPE.exec(slice)) !== null) {
    if (match[2] === 'm') tone = applyAnsiSgr(match[1] ?? '', tone)
  }
  return tone
}

function appendAnsiRuns(
  base: readonly AnsiRun[],
  delta: string,
  prevEndTone: AnsiTone,
): { runs: readonly AnsiRun[]; endTone: AnsiTone } {
  if (!delta) return { runs: base, endTone: prevEndTone }
  const { runs: added, endTone } = parseAnsiRuns(delta, prevEndTone)
  if (added.length === 0) return { runs: base, endTone }
  if (base.length === 0) return { runs: added, endTone }
  const merged = base.slice()
  const last = merged[merged.length - 1]!
  const first = added[0]!
  let startIndex = 0
  if (last.tone === first.tone) {
    merged[merged.length - 1] = { text: last.text + first.text, tone: last.tone }
    startIndex = 1
  }
  for (let i = startIndex; i < added.length; i++) {
    merged.push(added[i]!)
  }
  return { runs: merged, endTone }
}

/** An immutable settled history chunk of command output with carried ANSI tone boundaries. */
export interface ShellOutputChunk {
  readonly id: number
  readonly start: number
  readonly end: number
  readonly lineCount: number
  readonly text: string
  readonly startTone: AnsiTone
  readonly endTone: AnsiTone
  readonly runs: readonly AnsiRun[] | null
}

/** Incremental streaming state for a shell block's line index, frozen history chunks, and tail. */
export interface ShellOutputStreamState {
  readonly generation: number
  readonly source: string
  readonly trimmed: string
  readonly frozenChunks: readonly ShellOutputChunk[]
  readonly frozenEnd: number
  readonly frozenLines: number
  readonly frozenEndTone: AnsiTone
  readonly pendingNewlines: readonly number[]
  readonly splitAt: number
  readonly earlier: number
  readonly activeEarlierRuns: readonly AnsiRun[] | null
  readonly activeEarlierEndTone: AnsiTone
  readonly shown: string
  readonly shownStartTone: AnsiTone
}

export interface ShellOutputStreamOptions {
  readonly chunkLines?: number
  readonly chunkChars?: number
}

const lazyChunkRuns = new WeakMap<ShellOutputChunk, readonly AnsiRun[]>()

/**
 * Returns the parsed ANSI runs for a frozen chunk, computing and caching them once on first read
 * if the chunk was created while collapsed.
 */
export function getShellChunkRuns(chunk: ShellOutputChunk): readonly AnsiRun[] {
  if (chunk.runs !== null) return chunk.runs
  let cached = lazyChunkRuns.get(chunk)
  if (!cached) {
    cached = parseAnsiRuns(chunk.text, chunk.startTone).runs
    lazyChunkRuns.set(chunk, cached)
  }
  return cached
}

function collectNewlines(text: string, from: number, out: number[]): void {
  let pos = from
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl === -1) break
    out.push(nl)
    pos = nl + 1
  }
}

function findNextChunkCut(
  pendingNewlines: readonly number[],
  cursor: number,
  splitPendingIdx: number,
  chunkStart: number,
  splitAt: number,
  chunkLines: number,
  chunkChars: number,
): number {
  const available = splitPendingIdx - cursor
  if (available <= 0) return -1
  if (splitAt - chunkStart < chunkChars) {
    return available >= chunkLines ? cursor + chunkLines - 1 : -1
  }
  const limit = Math.min(splitPendingIdx, cursor + chunkLines)
  for (let j = cursor; j < limit; j++) {
    if (pendingNewlines[j]! + 1 - chunkStart >= chunkChars) return j
  }
  return available >= chunkLines ? cursor + chunkLines - 1 : -1
}

/**
 * Incrementally advances a shell output's tail split, earlier-line count, frozen history chunks,
 * and ANSI tone/run cache.
 *
 * When `source` is a pure append onto `prev`, only newly appended bytes are scanned for newlines
 * and only newly settled earlier lines are ANSI-parsed; existing frozen chunks keep their exact
 * object references. Truncations, clears, sliding-window cuts, or mid-text rewrites rebuild from
 * scratch with an incremented `generation`.
 */
export function updateShellOutputStream(
  prev: ShellOutputStreamState | null,
  source: string,
  parseRuns = true,
  options?: ShellOutputStreamOptions,
): ShellOutputStreamState {
  if (prev !== null && prev.source === source) {
    if (!parseRuns || prev.earlier === 0 || prev.activeEarlierRuns !== null) return prev
    const activeText = detachSlice(prev.trimmed.slice(prev.frozenEnd, prev.splitAt))
    const parsed = parseAnsiRuns(activeText, prev.frozenEndTone)
    return {
      ...prev,
      activeEarlierRuns: parsed.runs,
      activeEarlierEndTone: parsed.endTone,
    }
  }

  const trimmed = source.endsWith('\n') ? source.slice(0, -1) : source
  if (prev !== null && prev.trimmed === trimmed) {
    if (!parseRuns || prev.earlier === 0 || prev.activeEarlierRuns !== null) {
      return { ...prev, source }
    }
    const activeText = detachSlice(trimmed.slice(prev.frozenEnd, prev.splitAt))
    const parsed = parseAnsiRuns(activeText, prev.frozenEndTone)
    return {
      ...prev,
      source,
      activeEarlierRuns: parsed.runs,
      activeEarlierEndTone: parsed.endTone,
    }
  }

  const chunkLines = Math.max(1, options?.chunkLines ?? SHELL_HISTORY_CHUNK_LINES)
  const chunkChars = Math.max(1, options?.chunkChars ?? SHELL_HISTORY_CHUNK_CHARS)

  const isAppend =
    prev !== null && trimmed.length >= prev.trimmed.length && trimmed.startsWith(prev.trimmed)

  if (!trimmed) {
    return {
      generation: prev === null ? 0 : prev.generation + 1,
      source,
      trimmed: '',
      frozenChunks: [],
      frozenEnd: 0,
      frozenLines: 0,
      frozenEndTone: null,
      pendingNewlines: [],
      splitAt: -1,
      earlier: 0,
      activeEarlierRuns: parseRuns ? [] : null,
      activeEarlierEndTone: null,
      shown: '',
      shownStartTone: null,
    }
  }

  const generation = prev === null ? 0 : isAppend ? prev.generation : prev.generation + 1
  const baseFrozenChunks = isAppend ? prev.frozenChunks : []
  let frozenEnd = isAppend ? prev.frozenEnd : 0
  let frozenLines = isAppend ? prev.frozenLines : 0
  let frozenEndTone: AnsiTone = isAppend ? prev.frozenEndTone : null

  let pendingNewlines: number[]
  let pendingCopied = false
  if (isAppend) {
    const firstNewNl = trimmed.indexOf('\n', prev.trimmed.length)
    if (firstNewNl === -1) {
      pendingNewlines = prev.pendingNewlines as number[]
    } else {
      pendingNewlines = prev.pendingNewlines.slice()
      pendingCopied = true
      pendingNewlines.push(firstNewNl)
      collectNewlines(trimmed, firstNewNl + 1, pendingNewlines)
    }
  } else {
    pendingNewlines = []
    pendingCopied = true
    collectNewlines(trimmed, 0, pendingNewlines)
  }

  const splitPendingIdx = pendingNewlines.length - SHELL_TAIL
  if (splitPendingIdx < 0) {
    return {
      generation,
      source,
      trimmed,
      frozenChunks: baseFrozenChunks,
      frozenEnd: 0,
      frozenLines: 0,
      frozenEndTone: null,
      pendingNewlines,
      splitAt: -1,
      earlier: 0,
      activeEarlierRuns: parseRuns ? [] : null,
      activeEarlierEndTone: null,
      shown: trimmed,
      shownStartTone: null,
    }
  }

  const splitAt = pendingNewlines[splitPendingIdx]!
  const earlier = frozenLines + splitPendingIdx + 1

  const prevHasActive = isAppend && prev.splitAt >= prev.frozenEnd
  const prevActiveEnd = prevHasActive ? prev.splitAt : frozenEnd
  let reusableActiveRuns: readonly AnsiRun[] | null = prevHasActive ? prev.activeEarlierRuns : null
  const reusableActiveEndTone: AnsiTone = prevHasActive ? prev.activeEarlierEndTone : frozenEndTone
  let canReuseActive = prevHasActive

  let cursor = 0
  let addedChunks: ShellOutputChunk[] | null = null
  let nextChunkId = baseFrozenChunks.length

  while (cursor < splitPendingIdx) {
    const cutIdx = findNextChunkCut(
      pendingNewlines,
      cursor,
      splitPendingIdx,
      frozenEnd,
      splitAt,
      chunkLines,
      chunkChars,
    )
    if (cutIdx === -1) break
    const chunkStart = frozenEnd
    const chunkEnd = pendingNewlines[cutIdx]! + 1
    const lineCount = cutIdx - cursor + 1
    const chunkText = detachSlice(trimmed.slice(chunkStart, chunkEnd))
    const startTone = frozenEndTone
    let runs: readonly AnsiRun[] | null = null
    let endTone: AnsiTone

    if (canReuseActive && prevActiveEnd >= chunkStart && prevActiveEnd <= chunkEnd) {
      if (parseRuns && reusableActiveRuns !== null) {
        const tailDelta = detachSlice(trimmed.slice(prevActiveEnd, chunkEnd))
        const appended = appendAnsiRuns(reusableActiveRuns, tailDelta, reusableActiveEndTone)
        runs = appended.runs
        endTone = appended.endTone
      } else if (parseRuns) {
        const parsed = parseAnsiRuns(chunkText, startTone)
        runs = parsed.runs
        endTone = parsed.endTone
      } else {
        endTone = advanceAnsiTone(trimmed, prevActiveEnd, chunkEnd, reusableActiveEndTone)
      }
      canReuseActive = false
      reusableActiveRuns = null
    } else if (parseRuns) {
      const parsed = parseAnsiRuns(chunkText, startTone)
      runs = parsed.runs
      endTone = parsed.endTone
    } else {
      endTone = advanceAnsiTone(trimmed, chunkStart, chunkEnd, startTone)
    }

    const chunk: ShellOutputChunk = {
      id: nextChunkId++,
      start: chunkStart,
      end: chunkEnd,
      lineCount,
      text: chunkText,
      startTone,
      endTone,
      runs,
    }
    if (addedChunks === null) addedChunks = [chunk]
    else addedChunks.push(chunk)

    frozenEnd = chunkEnd
    frozenLines += lineCount
    frozenEndTone = endTone
    cursor = cutIdx + 1
  }

  const frozenChunks =
    addedChunks === null ? baseFrozenChunks : [...baseFrozenChunks, ...addedChunks]
  const nextPendingNewlines =
    cursor > 0
      ? pendingNewlines.slice(cursor)
      : pendingCopied
        ? pendingNewlines
        : prev!.pendingNewlines

  let activeEarlierRuns: readonly AnsiRun[] | null
  let activeEarlierEndTone: AnsiTone

  if (addedChunks === null && prevHasActive) {
    if (splitAt === prevActiveEnd) {
      if (parseRuns) {
        if (prev!.activeEarlierRuns !== null) {
          activeEarlierRuns = prev!.activeEarlierRuns
          activeEarlierEndTone = prev!.activeEarlierEndTone
        } else {
          const activeText = detachSlice(trimmed.slice(frozenEnd, splitAt))
          const parsed = parseAnsiRuns(activeText, frozenEndTone)
          activeEarlierRuns = parsed.runs
          activeEarlierEndTone = parsed.endTone
        }
      } else {
        activeEarlierRuns = prev!.activeEarlierRuns
        activeEarlierEndTone = prev!.activeEarlierEndTone
      }
    } else if (parseRuns) {
      if (prev!.activeEarlierRuns !== null) {
        const delta = detachSlice(trimmed.slice(prevActiveEnd, splitAt))
        const appended = appendAnsiRuns(prev!.activeEarlierRuns, delta, prev!.activeEarlierEndTone)
        activeEarlierRuns = appended.runs
        activeEarlierEndTone = appended.endTone
      } else {
        const activeText = detachSlice(trimmed.slice(frozenEnd, splitAt))
        const parsed = parseAnsiRuns(activeText, frozenEndTone)
        activeEarlierRuns = parsed.runs
        activeEarlierEndTone = parsed.endTone
      }
    } else {
      activeEarlierRuns = null
      activeEarlierEndTone = advanceAnsiTone(
        trimmed,
        prevActiveEnd,
        splitAt,
        prev!.activeEarlierEndTone,
      )
    }
  } else if (parseRuns) {
    const activeText = detachSlice(trimmed.slice(frozenEnd, splitAt))
    const parsed = parseAnsiRuns(activeText, frozenEndTone)
    activeEarlierRuns = parsed.runs
    activeEarlierEndTone = parsed.endTone
  } else {
    activeEarlierRuns = null
    activeEarlierEndTone = advanceAnsiTone(trimmed, frozenEnd, splitAt, frozenEndTone)
  }

  const shown = detachSlice(trimmed.slice(splitAt + 1))

  return {
    generation,
    source,
    trimmed,
    frozenChunks,
    frozenEnd,
    frozenLines,
    frozenEndTone,
    pendingNewlines: nextPendingNewlines,
    splitAt,
    earlier,
    activeEarlierRuns,
    activeEarlierEndTone,
    shown,
    shownStartTone: activeEarlierEndTone,
  }
}
