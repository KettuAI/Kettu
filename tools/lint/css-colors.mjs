// @ts-check
// Prints the color literals in the renderer's stylesheets, HTML and SVG files, which ESLint does
// not read. Exits 1 when it finds any. No dependencies.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { colorLiteralMessage, findColorLiterals, TOKEN_FILE } from './color-literals.mjs'
import { parseTokens } from './contrast.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SCANNED = /\.(?:css|html|svg)$/i
const COLOR_TOKENS_FILE = 'src/shared/themes.ts'
const VALUE_TOKENS_FILE = 'src/shared/theme-tokens.ts'
// Brand marks intentionally stay outside themes and may keep literal colors in tokens.css.
const BRAND_PROPERTIES = new Set(['app-mark', 'app-mark-tile', 'kettu-tile'])
const isBrandProperty = (/** @type {string} */ name) =>
  name.startsWith('brand-') || BRAND_PROPERTIES.has(name)

/**
 * Loads the set of documented theme color and value token names (without leading `--`) so
 * tokens.css can only hold literal colors inside those token definitions and the brand allowlist.
 *
 * @param {string} root
 * @returns {Set<string>}
 */
export function loadThemeTokenNames(root = ROOT) {
  const themesText = readFileSync(join(root, COLOR_TOKENS_FILE), 'utf8')
  const colorMatch = /export const THEME_TOKENS = \[([\s\S]*?)\] as const/.exec(themesText)
  if (!colorMatch) throw new Error(`Could not find THEME_TOKENS in ${COLOR_TOKENS_FILE}`)
  const valueText = readFileSync(join(root, VALUE_TOKENS_FILE), 'utf8')
  const valueMatch = /export const THEME_VALUE_TOKENS[^=]*= \{([\s\S]*?)\n\}/.exec(valueText)
  if (!valueMatch) throw new Error(`Could not find THEME_VALUE_TOKENS in ${VALUE_TOKENS_FILE}`)

  const names = new Set()
  for (const m of colorMatch[1].matchAll(/'([a-z0-9-]+)'/g)) names.add(m[1])
  for (const m of valueMatch[1].matchAll(/^\s+'?([a-z0-9-]+)'?\s*:\s*\{/gm)) names.add(m[1])
  if (names.size === 0) throw new Error('Loaded zero theme token names')
  return names
}

const normalizeSelector = (/** @type {string} */ selector) =>
  selector.replace(/\s+/g, ' ').replace(/"/g, "'").trim()

const isTokenDefinitionBlock = (
  /** @type {string | null} */ atRule,
  /** @type {string} */ selector,
) =>
  (atRule === null &&
    (selector === ":root, [data-theme='light']" || selector === "[data-theme='dark']")) ||
  (atRule === '@media (prefers-color-scheme: dark)' &&
    selector === ":root:not([data-theme='light'])")

/**
 * Walks top-level and at-rule-nested CSS rules in `source`, preserving offsets in the original text.
 *
 * @param {string} source comment-blanked CSS
 * @param {number} baseOffset
 * @param {string | null} atRule
 * @returns {{ selector: string, atRule: string | null, body: string, bodyOffset: number }[]}
 */
function parseRuleSpans(source, baseOffset = 0, atRule = null) {
  /** @type {{ selector: string, atRule: string | null, body: string, bodyOffset: number }[]} */
  const rules = []
  let position = 0
  for (;;) {
    const open = source.indexOf('{', position)
    if (open === -1) return rules
    let depth = 1
    let close = open + 1
    for (; close < source.length && depth > 0; close++) {
      if (source[close] === '{') depth++
      else if (source[close] === '}') depth--
    }
    const prelude = normalizeSelector(source.slice(position, open))
    const body = source.slice(open + 1, close - 1)
    const bodyOffset = baseOffset + open + 1
    if (prelude.startsWith('@')) {
      rules.push(...parseRuleSpans(body, bodyOffset, prelude))
    } else {
      rules.push({ selector: prelude, atRule, body, bodyOffset })
    }
    position = close
  }
}

/**
 * Checks `tokens.css` so no custom property outside the token definitions (`THEME_TOKENS`,
 * `THEME_VALUE_TOKENS`) and the brand allowlist holds a literal color, and no rule outside the
 * three light/dark token definition blocks defines literal colors.
 *
 * @param {string} text
 * @param {Set<string>} allowedTokens
 * @returns {string[]}
 */
export function checkTokenFile(text, allowedTokens) {
  const source = text.replace(/\/\*[\s\S]*?\*\//g, blank)
  /** @type {string[]} */
  const problems = []
  for (const rule of parseRuleSpans(source)) {
    const inTokenBlock = isTokenDefinitionBlock(rule.atRule, rule.selector)
    for (const m of rule.body.matchAll(/((--[\w-]+|[a-z][\w-]*)\s*:\s*[^;{}]+)/gi)) {
      const decl = m[1]
      const prop = m[2]
      const declOffset = rule.bodyOffset + m.index
      const literals = findColorLiterals(decl, { css: true })
      if (literals.length === 0) continue
      const isCustom = prop.startsWith('--')
      const name = isCustom ? prop.slice(2) : prop
      const allowed = isCustom && inTokenBlock && (allowedTokens.has(name) || isBrandProperty(name))
      if (allowed) continue
      for (const { index, match } of literals) {
        const { line, column } = locate(text, declOffset + index)
        const reason = !isCustom
          ? `Color literal '${match}' in ${prop}: only theme token custom properties may hold literal colors`
          : !inTokenBlock && (allowedTokens.has(name) || isBrandProperty(name))
            ? `Color literal '${match}' in ${prop} outside the light/dark token blocks: derive from theme tokens instead`
            : `Color literal '${match}' in ${prop}: custom properties outside THEME_TOKENS / THEME_VALUE_TOKENS and the brand allowlist must derive from theme tokens`
        problems.push(`${TOKEN_FILE}:${line}:${column} ${reason}`)
      }
    }
  }
  return problems
}
// The drawings tools/brand/build.mjs writes keep the brand's own colors: the app icon, its fox,
// and the glyphs, whose colors only set their masks.
const BRAND_FILES = [
  'src/renderer/src/assets/kettu-icon.svg',
  'src/renderer/src/assets/kettu-icon-ink.svg',
  'src/renderer/src/assets/kettu-icon-paper.svg',
  'src/renderer/src/assets/kettu-icon-orange-flat.svg',
  'src/renderer/src/assets/kettu-icon-ink-sheets.svg',
  'src/renderer/src/assets/kettu-icon-paper-sheets.svg',
  'src/renderer/src/assets/kettu-icon-origami-kettu.svg',
  'src/renderer/src/assets/kettu-icon-origami-warm.svg',
  'src/renderer/src/assets/kettu-icon-origami-orange.svg',
  'src/renderer/src/assets/kettu-icon-origami-ink.svg',
  'src/renderer/src/assets/kettu-icon-origami-paper.svg',
  'src/renderer/src/assets/kettu-icon-origami-night.svg',
  'src/renderer/src/assets/kettu-icon-origami-sage.svg',
  'src/renderer/src/assets/kettu-icon-origami-indigo.svg',
  'src/renderer/src/assets/kettu-icon-origami-rose.svg',
  'src/renderer/src/assets/kettu-icon-curled-warm.svg',
  'src/renderer/src/assets/kettu-icon-curled-night.svg',
  'src/renderer/src/assets/kettu-icon-curled-snow.svg',
  'src/renderer/src/assets/kettu-icon-curled-ink.svg',
  'src/renderer/src/assets/kettu-fox.svg',
  'src/renderer/src/assets/kettu-glyph-on-dark.svg',
  'src/renderer/src/assets/kettu-glyph-on-light.svg',
  // Partner model provider marks keep their vendor colors.
  'src/renderer/src/assets/providers/apikey-fan.svg',
  'src/renderer/src/assets/providers/apophiscode.svg',
  'src/renderer/src/assets/providers/codecat.svg',
  'src/renderer/src/assets/providers/flymux.svg',
  'src/renderer/src/assets/providers/hrouter.svg',
  'src/renderer/src/assets/providers/hualong.svg',
  'src/renderer/src/assets/providers/infistar.svg',
  'src/renderer/src/assets/providers/lcayun.svg',
  'src/renderer/src/assets/providers/modelgo.svg',
  'src/renderer/src/assets/providers/modelgo-lockup-black.svg',
  'src/renderer/src/assets/providers/modelgo-lockup-white.svg',
  'src/renderer/src/assets/providers/nexa.svg',
  'src/renderer/src/assets/providers/packycode.svg',
  'src/renderer/src/assets/providers/packycode-lockup.svg',
  'src/renderer/src/assets/providers/qunaapi.svg',
  'src/renderer/src/assets/providers/yuyu.svg',
  'src/renderer/src/assets/providers/zhenapi.svg',
  // Custom file-type icons keep their language brand colors (loaded via <img> URLs).
  'src/renderer/src/features/files/icons/ets.svg',
  'src/renderer/src/features/files/icons/ets-def.svg',
]

/**
 * @param {string} text
 * @param {number} index
 * @returns {{ line: number, column: number }} 1-based
 */
export function locate(text, index) {
  const before = text.slice(0, index)
  const line = before.split('\n').length
  return { line, column: index - (before.lastIndexOf('\n') + 1) + 1 }
}

// A browser reads <meta name="theme-color"> as a plain color, so it cannot name a token. One may
// repeat the page background, --bg-app, of the scheme its media query names; no other color may.
const THEME_COLOR_META = /<meta\b(?=[^>]*\bname\s*=\s*["']theme-color["'])[^>]*>/gi
const META_MEDIA = /\bmedia\s*=\s*(["'])(.*?)\1/i
const META_CONTENT = /\bcontent\s*=\s*(["'])(.*?)\1/i
const SCHEME = /\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/i

/** @param {string} text */
const blank = (text) => text.replace(/[^\n]/g, ' ')

/**
 * @param {string} css the token file's text
 * @returns {{ light: string, dark: string }} the page background in each scheme
 */
export function pageBackgrounds(css) {
  const { light, dark } = parseTokens(css)
  const get = (/** @type {Map<string, string>} */ block, /** @type {string} */ name) => {
    const value = block.get(name)
    if (value === undefined) throw new Error(`${TOKEN_FILE} has no ${name}`)
    return value
  }
  return { light: get(light, '--bg-app'), dark: get(dark, '--bg-app') }
}

/**
 * Checks the `theme-color` meta tags of a page against the token file.
 *
 * @param {string} path
 * @param {string} text
 * @param {{ light: string, dark: string }} backgrounds
 * @returns {{ text: string, problems: string[] }} the text with the content of each tag checked
 *   blanked, so the color scan does not report it again, and what was wrong with the tags
 */
function checkThemeColors(path, text, backgrounds) {
  const scanned = text.replace(/<!--[\s\S]*?-->/g, blank)
  /** @type {string[]} */
  const problems = []
  let out = text
  for (const tag of scanned.matchAll(THEME_COLOR_META)) {
    const content = META_CONTENT.exec(tag[0])
    if (!content) continue
    const media = META_MEDIA.exec(tag[0])
    const scheme = media ? SCHEME.exec(media[2])?.[1]?.toLowerCase() : 'light'
    const start = tag.index + content.index + content[0].lastIndexOf(content[2])
    const expected = scheme === 'dark' || scheme === 'light' ? backgrounds[scheme] : undefined
    if (expected === undefined || content[2].trim().toLowerCase() !== expected.toLowerCase()) {
      const { line, column } = locate(text, start)
      problems.push(
        expected === undefined
          ? `${path}:${line}:${column} theme-color needs a media of prefers-color-scheme light or dark`
          : `${path}:${line}:${column} theme-color '${content[2]}' must be the ${scheme} --bg-app, '${expected}', of ${TOKEN_FILE}`,
      )
    }
    out = out.slice(0, start) + blank(content[2]) + out.slice(start + content[2].length)
  }
  return { text: out, problems }
}

/**
 * @param {string} path forward-slash path from the repository root
 * @param {string} text
 * @param {{ light: string, dark: string }} backgrounds
 * @param {Set<string>} [allowedTokens]
 * @returns {string[]} one `path:line:col message` per literal; none for the brand's drawings
 */
export function checkFile(path, text, backgrounds, allowedTokens) {
  if (BRAND_FILES.includes(path)) return []
  if (path === TOKEN_FILE) return checkTokenFile(text, allowedTokens ?? loadThemeTokenNames())
  const markup = !path.toLowerCase().endsWith('.css')
  const meta = markup ? checkThemeColors(path, text, backgrounds) : { text, problems: [] }
  const literals = findColorLiterals(meta.text, { css: true, markup }).map(({ index, match }) => {
    const { line, column } = locate(text, index)
    return `${path}:${line}:${column} ${colorLiteralMessage(match)}`
  })
  return [...meta.problems, ...literals]
}

/** @param {string} root @returns {string[]} forward-slash paths of the files to scan */
export function listFiles(root) {
  const dir = join(root, 'src', 'renderer')
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => SCANNED.test(file) && !file.split(sep).includes('node_modules'))
    .map((file) => relative(root, join(dir, file)).split(sep).join('/'))
    .sort()
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = listFiles(ROOT)
  const backgrounds = pageBackgrounds(readFileSync(join(ROOT, TOKEN_FILE), 'utf8'))
  const allowedTokens = loadThemeTokenNames(ROOT)
  const problems = files.flatMap((path) =>
    checkFile(path, readFileSync(join(ROOT, path), 'utf8'), backgrounds, allowedTokens),
  )
  for (const problem of problems) console.log(problem)
  if (problems.length > 0) process.exitCode = 1
}
