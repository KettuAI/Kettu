// @ts-check
// Checks a release's notes with the parser the release notes dialog uses, before anything is
// built: they go into the signed update files, so they cannot be corrected after publishing.
// It reads them from $NOTES or from a file:
//
//   node --no-warnings --experimental-transform-types tools/workflow/check-release-notes.mjs notes.md
//
// Entries read `- **Area** Name: one sentence (#N, thanks @login).`, and fixes the same without a
// name. tools/contributors/release-notes.mjs drafts them with their credits. A release nobody
// outside the project contributed to says so with the line `<!-- no outside contributors -->`.
// No dependencies.

import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

// The parser's own imports leave the extension out, which bundlers fill in and Node.js does not.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      const url = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(url))) return nextResolve(url.href, context)
    }
    return nextResolve(specifier, context)
  },
})

/**
 * What this script reads of the parser's result. Its own types would pull src/shared into this
 * project, which type-checks under stricter rules.
 *
 * @typedef {{
 *   category: 'added' | 'improved' | 'fixed'
 *   area: string | null
 *   lead: string | null
 *   body: string
 *   prs: Array<{ number: number }>
 * }} Item
 * @typedef {{ mode: 'structured' | 'markdown', bilingual: boolean, items: Item[] }} Notes
 */

/** @type {{ parseReleaseNotes: (notes: string, locale: 'en' | 'zh-CN') => Notes }} */
const { parseReleaseNotes } = await import(
  new URL('../../src/shared/release-notes-parser.ts', import.meta.url).href
)

const NO_CONTRIBUTORS = '<!-- no outside contributors -->'
const CREDIT = /@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?/g

/** How wide an area may be before the dialog's column cuts it, in Latin letters. */
const AREA_WIDTH = { en: 14, 'zh-CN': 12 }

/** @param {string} text */
const widthOf = (text) =>
  [...text].reduce((width, char) => width + (/[\u4e00-\u9fff]/.test(char) ? 2 : 1), 0)

/**
 * @param {string} notes
 * @returns {string[]} what is wrong, empty when the notes are fine
 */
function problemsOf(notes) {
  /** @type {string[]} */
  const problems = []
  /** @type {Record<string, string>} */
  const contents = {}
  const [english = '', chinese = ''] = notes.replace(/\r\n/g, '\n').split(/^## 中文$/m)

  for (const locale of /** @type {const} */ (['en', 'zh-CN'])) {
    const parsed = parseReleaseNotes(notes, locale)
    if (parsed.mode !== 'structured' || !parsed.bilingual) {
      problems.push(`${locale}: the dialog cannot split these notes into sections`)
    }
    for (const item of parsed.items) {
      const entry = `${locale}: "${(item.lead ?? item.body).slice(0, 60)}"`
      if (!item.area) problems.push(`${entry} has no area; write **Area** without a colon`)
      else if (widthOf(item.area) > AREA_WIDTH[locale]) {
        problems.push(`${entry} has an area too long for its column: ${item.area}`)
      }
      if (item.category !== 'fixed' && !item.lead) problems.push(`${entry} has no name`)
      if (item.prs.length === 0) problems.push(`${entry} has no change number`)
    }
    contents[locale] = JSON.stringify([
      parsed.items.map((item) => [item.category, item.prs.map((pr) => pr.number)]),
      (locale === 'en' ? english : chinese).match(CREDIT) ?? [],
    ])
  }

  if (contents.en !== contents['zh-CN']) {
    problems.push('The two languages list different entries, change numbers or credits')
  }
  if (!notes.match(CREDIT) && !notes.includes(NO_CONTRIBUTORS)) {
    problems.push(
      'No contributor is credited; tools/contributors/release-notes.mjs lists them, ' +
        `or add the line ${NO_CONTRIBUTORS}`,
    )
  }
  return problems
}

const file = process.argv[2]
const problems = problemsOf(file ? readFileSync(file, 'utf8') : (process.env.NOTES ?? ''))
if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exitCode = 1
} else {
  console.log('The release notes dialog can show these notes')
}
