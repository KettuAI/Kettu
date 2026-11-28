import { fenceInlineSvgIncremental, type InlineSvgState } from './inline-svg'
import { fenceBracketMathIncremental, type BracketMathState } from './maths'

/** Combined incremental preprocessing state for `fenceInlineSvg` followed by `fenceBracketMath`. */
export interface PreprocessedMarkdown {
  markdown: string
  live: boolean
  output: string
  svg: InlineSvgState
  math: BracketMathState
}

/**
 * Runs inline SVG fencing and bracket math fencing incrementally while `markdown` grows during
 * streaming, reusing settled prefixes from `previous` so each frame scans only the unsettled tail.
 */
export function preprocessMarkdown(
  markdown: string,
  live: boolean,
  previous?: PreprocessedMarkdown,
): PreprocessedMarkdown {
  if (previous && previous.markdown === markdown && previous.live === live) return previous
  const svg = fenceInlineSvgIncremental(markdown, live, previous?.svg)
  const math = fenceBracketMathIncremental(svg.output, live, previous?.math)
  return { markdown, live, output: math.output, svg, math }
}
