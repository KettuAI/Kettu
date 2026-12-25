import { fenceBareMathIncremental, type BareMathState } from '@shared/markdown-bare-tex'
import { maskTableMathPipesIncremental, type TableMathState } from '@shared/markdown-table-math'
import { joinCodeNotes, mayHoldReplyCards } from '@shared/reply-cards'
import { fenceInlineSvgIncremental, type InlineSvgState } from './inline-svg'
import { fenceBracketMathIncremental, type BracketMathState } from './maths'

/**
 * Combined incremental preprocessing state for `fenceInlineSvg`, `fenceBracketMath`,
 * `fenceBareMath`, and `maskTableMathPipes`.
 */
export interface PreprocessedMarkdown {
  markdown: string
  live: boolean
  output: string
  svg: InlineSvgState
  math: BracketMathState
  bareMath: BareMathState
  tableMath: TableMathState
}

/**
 * Runs inline SVG fencing, bracket math fencing, conservative bare-TeX block fencing, and GFM
 * table math-pipe masking incrementally while `markdown` grows during streaming, reusing settled
 * prefixes from `previous` so each frame scans only the unsettled tail.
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
  // The notes of a code card come as a table after its block, and belong into it.
  const joined = mayHoldReplyCards(markdown) ? joinCodeNotes(markdown) : markdown
  const appended = trustedAppend && joined === markdown
  const svg = fenceInlineSvgIncremental(joined, live, previous?.svg, appended)
  const svgAppended = appended && !svg.active && !previous?.svg.active
  const math = fenceBracketMathIncremental(svg.output, live, previous?.math, svgAppended)
  const mathAppended = svgAppended && !math.active && !previous?.math.active
  const bareMath = fenceBareMathIncremental(
    math.output,
    live,
    previous?.bareMath,
    mathAppended,
    validateBareTex,
  )
  const bareAppended = mathAppended && !bareMath.active && !previous?.bareMath.active
  const tableMath = maskTableMathPipesIncremental(
    bareMath.output,
    live,
    previous?.tableMath,
    bareAppended,
  )
  return { markdown, live, output: tableMath.output, svg, math, bareMath, tableMath }
}
