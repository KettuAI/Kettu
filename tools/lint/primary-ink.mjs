// @ts-check
// Refuses --primary-foreground, the ink of a label on the primary fill, wherever that fill is not
// behind it: in a theme with a solid primary button this ink is white, so on a page or a card it
// cannot be read (#10792). A stylesheet's rule passes when it paints a primary fill itself, or when
// its selector names an element that another rule of the same file fills. In TypeScript, the class
// string that takes the ink has to take the fill too. What sits inside a filled element otherwise
// inherits its color, or uses `currentcolor`.
//
// Not followed: a custom property set to the ink, which is another name for it. The Tailwind class
// `text-primary-foreground` is a different color, the ink on `bg-primary`, and is not checked.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { locate } from './css-colors.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const DIRS = ['src/renderer', 'src/shared/theme-components']
const SCANNED = /\.(?:css|tsx?)$/
const SKIPPED = /\.(?:test|spec)\.tsx?$|\.d\.ts$/

const INK = /var\(\s*--primary-foreground\b/
const FILL = /--primary-(?:from|to|hover-from|hover-to|gradient(?:-hover)?)\b/
/** The ink as TypeScript uses it: in a `var()`, or as Tailwind's short form of one. */
const INK_IN_CODE = /(?:var\(\s*|-\(\s*)--primary-foreground\b/g
/** A fill in a class string or an inline style: `bg-(--primary-from)`, `background: 'var(--…)'`. */
const FILL_IN_CODE =
  /(?<![\w:-])(?:bg-[([][^\s'"`]*|background(?:-color|-image|Color|Image)?\s*:[^;,}]*)--primary-(?:from|to|hover-from|hover-to|gradient(?:-hover)?)\b/

const MESSAGE =
  "--primary-foreground is only for what lies on the primary fill, which is not behind this: use --link for a link, --control-on for a mark, or inherit the filled element's color"

const blank = (/** @type {string} */ text) => text.replace(/[^\n]/g, ' ')

/** @typedef {{ prop: string, value: string, offset: number }} Declaration */
/** @typedef {{ selectors: string[], declarations: Declaration[] }} Rule */

/** Splits at `separator` outside brackets and strings. @param {string} text @param {string} separator */
function splitTop(text, separator) {
  /** @type {{ text: string, offset: number }[]} */
  const parts = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote) {
      if (char === '\\') i++
      else if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(' || char === '[') depth++
    else if (char === ')' || char === ']') depth--
    else if (char === separator && depth === 0) {
      parts.push({ text: text.slice(start, i), offset: start })
      start = i + 1
    }
  }
  parts.push({ text: text.slice(start), offset: start })
  return parts
}

const normalize = (/** @type {string} */ selector) =>
  selector
    .replace(/"/g, "'")
    .replace(/\s*([>+~])\s*/g, ' $1 ')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * The rules of a stylesheet with comments blanked, nested ones with their parent's selector.
 *
 * @param {string} css
 * @param {number} [base]
 * @param {string[]} [parents]
 * @returns {Rule[]}
 */
function rulesOf(css, base = 0, parents = []) {
  /** @type {Rule[]} */
  const rules = []
  /** @type {Declaration[]} */
  const declarations = []
  let start = 0
  let quote = ''
  let depth = 0
  const declare = (/** @type {number} */ end) => {
    const text = css.slice(start, end)
    const colon = text.indexOf(':')
    if (colon === -1) return
    const lead = text.length - text.trimStart().length
    declarations.push({
      prop: text.slice(0, colon).trim().toLowerCase(),
      value: text.slice(colon + 1).trim(),
      offset: base + start + lead,
    })
  }
  for (let i = 0; i < css.length; i++) {
    const char = css[i]
    if (quote) {
      if (char === '\\') i++
      else if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(') depth++
    else if (char === ')') depth--
    else if (depth > 0) continue
    else if (char === ';') {
      declare(i)
      start = i + 1
    } else if (char === '{') {
      const prelude = css.slice(start, i).trim()
      let open = 1
      let end = i + 1
      let inner = ''
      for (; end < css.length && open > 0; end++) {
        const c = css[end]
        if (inner) {
          if (c === '\\') end++
          else if (c === inner) inner = ''
        } else if (c === '"' || c === "'") inner = c
        else if (c === '{') open++
        else if (c === '}') open--
      }
      const own = prelude.startsWith('@')
        ? parents
        : splitTop(prelude, ',').flatMap(({ text }) => {
            const selector = normalize(text)
            if (parents.length === 0) return [selector]
            return parents.map((parent) =>
              selector.includes('&') ? selector.replaceAll('&', parent) : `${parent} ${selector}`,
            )
          })
      rules.push(...rulesOf(css.slice(i + 1, end - 1), base + i + 1, own))
      i = end - 1
      start = end
    }
  }
  if (css.slice(start).trim()) declare(css.length)
  if (declarations.length > 0) rules.push({ selectors: parents, declarations })
  return rules
}

const isBackground = (/** @type {Declaration} */ { prop }) =>
  prop === 'background' || prop === 'background-color' || prop === 'background-image'

/** Whether `selector` is `filled` in another state, or something within it. */
function isWithin(/** @type {string} */ selector, /** @type {string} */ filled) {
  return selector.startsWith(filled) && /^(?:$|[\s:[.>])/.test(selector.slice(filled.length))
}

/**
 * @param {string} path
 * @param {string} text
 * @returns {string[]} one `path:line:col message` per use of the ink without its fill
 */
export function checkStylesheet(path, text) {
  if (!INK.test(text)) return []
  const rules = rulesOf(text.replace(/\/\*[\s\S]*?\*\//g, blank))
  const filled = rules
    .filter((rule) => rule.declarations.some((d) => isBackground(d) && FILL.test(d.value)))
    .flatMap((rule) => rule.selectors)
  /** @type {string[]} */
  const problems = []
  for (const { selectors, declarations } of rules) {
    const inks = declarations.filter((d) => !d.prop.startsWith('--') && INK.test(d.value))
    if (inks.length === 0) continue
    const backgrounds = declarations.filter(isBackground)
    if (backgrounds.some((d) => FILL.test(d.value))) continue
    // A rule with a background of its own covers or drops the fill, its own element's at least.
    const passes =
      backgrounds.length === 0 &&
      selectors.every((selector) => filled.some((fill) => isWithin(selector, fill)))
    if (passes) continue
    for (const { offset } of inks) {
      const { line, column } = locate(text, offset)
      problems.push(`${path}:${line}:${column} ${MESSAGE}`)
    }
  }
  return problems
}

/** The string around `index`, or the whole line when that is in none. */
function stringAround(/** @type {string} */ text, /** @type {number} */ index) {
  const start = text.lastIndexOf('\n', index) + 1
  const end = text.indexOf('\n', index)
  const line = text.slice(start, end === -1 ? text.length : end)
  for (const match of line.matchAll(/(['"`])(?:\\.|(?!\1).)*\1/g)) {
    if (start + match.index < index && index < start + match.index + match[0].length) {
      return match[0]
    }
  }
  return line
}

/**
 * @param {string} path
 * @param {string} text
 * @returns {string[]}
 */
export function checkCode(path, text) {
  /** @type {string[]} */
  const problems = []
  for (const match of text.matchAll(INK_IN_CODE)) {
    if (FILL_IN_CODE.test(stringAround(text, match.index))) continue
    const { line, column } = locate(text, match.index)
    problems.push(`${path}:${line}:${column} ${MESSAGE}`)
  }
  return problems
}

/** @param {string} path @param {string} text */
export const checkFile = (path, text) =>
  path.endsWith('.css') ? checkStylesheet(path, text) : checkCode(path, text)

/** @param {string} root @returns {string[]} forward-slash paths of the files to scan */
export function listFiles(root) {
  return DIRS.flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => SCANNED.test(file) && !SKIPPED.test(file))
      .filter((file) => !file.split(sep).includes('node_modules'))
      .map((file) =>
        relative(root, join(root, dir, file))
          .split(sep)
          .join('/'),
      ),
  ).sort()
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = listFiles(ROOT).flatMap((path) =>
    checkFile(path, readFileSync(join(ROOT, path), 'utf8')),
  )
  for (const problem of problems) console.log(problem)
  if (problems.length > 0) process.exitCode = 1
}
