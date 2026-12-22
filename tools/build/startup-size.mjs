// @ts-check
// Fails when a page of the built app reads more code as it opens than its budget. One static import
// of a large package from code that every start runs puts the whole package there, and nothing
// else shows it: the app works as before, only later. What is over belongs behind an `import()`.
//
//   pnpm build:only && node tools/build/startup-size.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const RENDERER = 'out/renderer'
const MB = 1_000_000

// A little over what each page reads today. Raise one only for code that its first frame needs.
/** @type {Record<string, number>} */
const BUDGETS = {
  'index.html': 8.0 * MB,
  'tray.html': 1.2 * MB,
}

// The bundler puts a chunk's imports first, after one line naming what the chunk loads later, so
// nothing in its strings is taken for one.
const LATER = /^const __vite__mapDeps=[^\n]*\n/
const IMPORT = /\s*import\s*(?:[^"'()]*?\bfrom\s*)?["']([^"']+)["']\s*;?/y
const EXPORT_FROM = /\bexport\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^{}]*\})\s*from\s*["'](\.[^"']+)["']/g

/**
 * @param {string} code
 * @returns {string[]}
 */
function staticImports(code) {
  const found = [...code.matchAll(EXPORT_FROM)].map((match) => match[1] ?? '')
  IMPORT.lastIndex = LATER.exec(code)?.[0].length ?? 0
  for (let match = IMPORT.exec(code); match; match = IMPORT.exec(code)) found.push(match[1] ?? '')
  return found.filter((name) => name.startsWith('.'))
}

/**
 * Every script a page reads before it runs, with its size.
 * @param {string} page
 */
function startupScripts(page) {
  const html = readFileSync(join(RENDERER, page), 'utf8')
  /** @type {Map<string, number>} */
  const sizes = new Map()
  const waiting = [...html.matchAll(/<script[^>]*\bsrc="\.\/([^"]+)"/g)].map((match) =>
    join(RENDERER, match[1] ?? ''),
  )
  if (waiting.length === 0) throw new Error(`${page} has no script`)
  for (let file = waiting.pop(); file; file = waiting.pop()) {
    if (sizes.has(file)) continue
    const code = readFileSync(file)
    sizes.set(file, code.length)
    for (const name of staticImports(code.toString('utf8'))) waiting.push(join(file, '..', name))
  }
  // A page of one script means the bundler writes imports in a way this does not read.
  if (sizes.size < 2) throw new Error(`Found no imports in the script of ${page}`)
  return sizes
}

let over = false
for (const [page, budget] of Object.entries(BUDGETS)) {
  const sizes = startupScripts(page)
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  const line = `${page}: ${(total / MB).toFixed(2)} MB in ${sizes.size} scripts, budget ${(budget / MB).toFixed(2)} MB`
  if (total <= budget) {
    console.log(line)
    continue
  }
  over = true
  console.error(`::error::${line}. Load what the first frame does not need with import().`)
  const largest = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 15)
  for (const [file, size] of largest) console.error(`  ${(size / MB).toFixed(2)} MB  ${file}`)
}
if (over) process.exit(1)
