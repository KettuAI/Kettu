import { createElement } from 'react'
// The icon's own module: the menu bar panel loads marks one by one, without the icon index.
import AiProgrammingIcon from '@hugeicons/core-free-icons/AiProgrammingIcon'

// Minion Code has no mark of its own, so a neutral glyph from the app's icon set stands in.
export const viewBox = '0 0 24 24'

/** The glyph in `currentColor`, at every size. */
export function Body() {
  return <g fill="none">{AiProgrammingIcon.map(([tag, attrs]) => createElement(tag, attrs))}</g>
}
