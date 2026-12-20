import { fenceBareMathIncremental, type BareMathState } from '@shared/markdown-bare-tex'
import { fenceInlineSvgIncremental, type InlineSvgState } from './inline-svg'
import { fenceBracketMathIncremental, type BracketMathState } from './maths'

/**
 * Combined incremental preprocessing state for `fenceInlineSvg`, `fenceBracketMath`, and
 * `fenceBareMath`.
 */
export interface PreprocessedMarkdown {
  markdown: string
  live: boolean
  output: string
  svg: InlineSvgState
  math: BracketMathState
  bareMath: BareMathState
}

/**
 * Runs inline SVG fencing, bracket math fencing, and conservative bare-TeX block fencing
 * incrementally while `markdown` grows during streaming, reusing settled prefixes from `previous`
 * so each frame scans only the unsettled tail.
 */
export function preprocessMarkdown(
  markdown: string,
  live: boolean,
  previous?: PreprocessedMarkdown,
  trustedAppend = false,
  validateBareTex?: (tex: string) => boolean,
): PreprocessedMarkdown {
  if (
    previous &&
    previous.markdown === markdown &&
    previous.live === live &&
    previous.bareMath.validate === validateBareTex
  ) {
    return previous
  }
  const svg = fenceInlineSvgIncremental(markdown, live, previous?.svg, trustedAppend)
  const svgAppended = trustedAppend && !svg.active && !previous?.svg.active
  const math = fenceBracketMathIncremental(svg.output, live, previous?.math, svgAppended)
  const mathAppended = svgAppended && !math.active && !previous?.math.active
  const bareMath = fenceBareMathIncremental(
    math.output,
    live,
    previous?.bareMath,
    mathAppended,
    validateBareTex,
  )
  return { markdown, live, output: bareMath.output, svg, math, bareMath }
}
