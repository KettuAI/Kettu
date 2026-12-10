/**
 * Pure bidirectional scroll-anchor math for switching a Markdown file between rendered Preview
 * (`MarkdownReader`) and source Edit (`CodeEditor`) in the right-side Files pane (#4758).
 */

export interface MarkdownModeAnchor {
  /** 1-based source line number anchored near the top of the viewport. */
  line: number
  /** Fallback normalized scroll ratio in `[0, 1]` when block geometry cannot map cleanly. */
  ratio: number
}

export interface PreviewBlockMetric {
  /** 1-based first source line of this top-level Markdown block. */
  startLine: number
  /** 1-based inclusive last source line of this top-level Markdown block. */
  endLine: number
  /** Block top offset in px relative to the scroll container's content origin. */
  top: number
  /** Block bottom offset in px relative to the scroll container's content origin. */
  bottom: number
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

/** Precomputes the character offset of every 1-based line start in `text`. */
export function buildLineStarts(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      starts.push(i + 1)
    }
  }
  return starts
}

/** Resolves a 0-based character offset to its 1-based line number using `lineStarts`. */
export function lineNumberAtOffset(lineStarts: readonly number[], offset: number): number {
  if (lineStarts.length === 0) return 1
  const clamped = Math.max(0, Math.trunc(offset))
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid]! <= clamped) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

/** Converts `[from, to]` character spans from `documentBlocks(text)` into 1-based `[startLine, endLine]` pairs. */
export function blockLineRanges(
  text: string,
  spans: readonly (readonly [number, number])[],
): Array<readonly [number, number]> {
  const starts = buildLineStarts(text)
  const len = text.length
  return spans.map(([from, to]) => {
    const startOffset = clamp(from, 0, len)
    let endOffset = clamp(to, startOffset, len)
    // Trim trailing newline at block boundary so `endLine` stays on the block's last content line.
    if (endOffset > startOffset && text.charCodeAt(endOffset - 1) === 10) {
      endOffset -= 1
    }
    if (endOffset > startOffset && text.charCodeAt(endOffset - 1) === 13) {
      endOffset -= 1
    }
    const startLine = lineNumberAtOffset(starts, startOffset)
    const endLine = Math.max(
      startLine,
      lineNumberAtOffset(starts, Math.max(startOffset, endOffset - 1)),
    )
    return [startLine, endLine] as const
  })
}

/**
 * Computes the 1-based source line anchored at the top of the Markdown preview viewport.
 * Interpolates smoothly inside tall blocks (e.g. long code fences or lists) and falls back to
 * `fallbackRatio` when no block metrics are available.
 */
export function findPreviewAnchorLine(
  blocks: readonly PreviewBlockMetric[],
  viewportTop: number,
  totalLines: number,
  fallbackRatio: number,
): MarkdownModeAnchor {
  const safeTotal = Math.max(1, Math.trunc(totalLines))
  const safeRatio = clamp(fallbackRatio, 0, 1)
  const safeTop = Math.max(0, Number.isFinite(viewportTop) ? viewportTop : 0)

  if (safeTop <= 1) {
    return { line: 1, ratio: 0 }
  }

  if (blocks.length === 0) {
    const line = Math.max(1, Math.min(safeTotal, 1 + Math.round(safeRatio * (safeTotal - 1))))
    return { line, ratio: safeRatio }
  }

  // First block still intersecting or starting at/below the top of the viewport.
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    if (block.bottom <= safeTop + 1) continue

    const startLine = clamp(block.startLine, 1, safeTotal)
    const endLine = clamp(Math.max(block.startLine, block.endLine), startLine, safeTotal)

    if (safeTop <= block.top || block.bottom <= block.top) {
      return { line: startLine, ratio: safeRatio }
    }

    const frac = clamp((safeTop - block.top) / (block.bottom - block.top), 0, 1)
    const line = Math.round(startLine + frac * (endLine - startLine))
    return { line: clamp(line, 1, safeTotal), ratio: safeRatio }
  }

  // Viewport scrolled past the last mapped block.
  const last = blocks[blocks.length - 1]!
  return { line: clamp(last.endLine, 1, safeTotal), ratio: safeRatio }
}

/**
 * Computes the preview scroll container `scrollTop` matching a source `anchor` coming from Edit mode.
 * Maps directly onto the block containing `anchor.line`, interpolates across inter-block gaps, and
 * falls back to `anchor.ratio * maxScrollTop` when no block geometry exists.
 */
export function findPreviewScrollTopForLine(
  blocks: readonly PreviewBlockMetric[],
  anchor: MarkdownModeAnchor,
  maxScrollTop: number,
): number {
  const safeMax = Math.max(0, Number.isFinite(maxScrollTop) ? maxScrollTop : 0)
  if (safeMax === 0) return 0

  const targetLine = Math.max(1, Math.trunc(anchor.line))
  const safeRatio = clamp(anchor.ratio, 0, 1)

  if (targetLine <= 1 && safeRatio <= 0) return 0

  if (blocks.length === 0) {
    return Math.round(safeRatio * safeMax)
  }

  const first = blocks[0]!
  if (targetLine < first.startLine) {
    if (first.startLine <= 1) return 0
    const frac = clamp((targetLine - 1) / (first.startLine - 1), 0, 1)
    return clamp(Math.round(frac * first.top), 0, safeMax)
  }

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    if (targetLine >= block.startLine && targetLine <= block.endLine) {
      const span = block.endLine - block.startLine
      const frac = span > 0 ? clamp((targetLine - block.startLine) / span, 0, 1) : 0
      const height = Math.max(0, block.bottom - block.top)
      return clamp(Math.round(block.top + frac * height), 0, safeMax)
    }
    const next = blocks[i + 1]
    if (next && targetLine > block.endLine && targetLine < next.startLine) {
      const gapLines = next.startLine - block.endLine
      const frac = clamp((targetLine - block.endLine) / gapLines, 0, 1)
      const gapPx = Math.max(0, next.top - block.bottom)
      return clamp(Math.round(block.bottom + frac * gapPx), 0, safeMax)
    }
  }

  const last = blocks[blocks.length - 1]!
  if (targetLine > last.endLine) {
    const ratioTop = Math.round(safeRatio * safeMax)
    return clamp(Math.max(Math.round(last.top), ratioTop), 0, safeMax)
  }

  return clamp(Math.round(safeRatio * safeMax), 0, safeMax)
}
