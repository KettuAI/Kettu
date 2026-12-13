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
  trustedAppend = false,
): PreprocessedMarkdown {
  if (previous && previous.markdown === markdown && previous.live === live) return previous
  const svg = fenceInlineSvgIncremental(markdown, live, previous?.svg, trustedAppend)
  const svgAppended = trustedAppend && !svg.active && !previous?.svg.active
  const math = fenceBracketMathIncremental(svg.output, live, previous?.math, svgAppended)
  return { markdown, live, output: math.output, svg, math }
}
