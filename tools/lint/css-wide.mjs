// @ts-check
// Prints the rules of the renderer's stylesheets that the build refuses, because with them hovering
// or a new row styles much of the page again (tools/build/plain-styles.ts). The build sees what
// Tailwind writes as well, but CI builds nothing for a change of styles alone.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { wideSelectors } from '../build/plain-selectors.ts'
import { WIDE } from '../build/plain-styles.ts'
import { listFiles } from './css-colors.mjs'
import { locate } from './css-vars.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

const problems = listFiles(ROOT)
  .filter((path) => path.toLowerCase().endsWith('.css'))
  .flatMap((path) => {
    const css = readFileSync(join(ROOT, path), 'utf8')
    return wideSelectors(css).map(({ selector, at, why }) => {
      const { line, column } = locate(css, at)
      return `${path}:${line}:${column} ${selector.replace(/\s+/g, ' ')} ${WIDE[why]}.`
    })
  })
if (problems.length > 0) {
  console.log([WIDE.remedy, ...problems].join('\n'))
  process.exitCode = 1
}
