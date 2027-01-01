import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function listFiles(dir: string, extension: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...listFiles(full, extension))
    else if (entry.isFile() && entry.name.endsWith(extension)) files.push(full)
  }
  return files.sort()
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
}

/** The parts of a selector from left to right, each with the combinator that follows it. */
function compounds(selector: string): { text: string; next: string }[] {
  const parts: { text: string; next: string }[] = []
  let text = ''
  let depth = 0
  for (const char of selector.trim().replace(/\s+/g, ' ')) {
    if (char === '(' || char === '[') depth++
    if (char === ')' || char === ']') depth--
    if (depth > 0 || !/[ >+~]/.test(char)) text += char
    else if (text) {
      parts.push({ text, next: char })
      text = ''
    } else if (char !== ' ' && parts.length > 0) parts.at(-1)!.next = char
  }
  return text ? [...parts, { text, next: '' }] : parts
}

/** Each selector of a stylesheet on its own, with the line its rule starts on. */
function selectors(css: string): { selector: string; line: number }[] {
  const found: { selector: string; line: number }[] = []
  for (const match of css.matchAll(/([^{};]+)\{/g)) {
    const list = match[1]!
    if (/^\s*@/.test(list)) continue
    const start = match.index + list.length - list.trimStart().length
    const line = css.slice(0, start).split('\n').length
    let depth = 0
    let from = 0
    for (let i = 0; i <= list.length; i++) {
      if (list[i] === '(') depth++
      if (list[i] === ')') depth--
      if (i < list.length && (list[i] !== ',' || depth > 0)) continue
      found.push({ selector: list.slice(from, i), line })
      from = i + 1
    }
  }
  return found
}

/** A stylesheet, and the app's own ones it imports. */
function withImports(file: string): string[] {
  const imports = stripCssComments(readFileSync(file, 'utf8')).matchAll(/@import\s+'(\.[^']+)'/g)
  const own = [...imports].flatMap(([, name]) => withImports(path.join(path.dirname(file), name!)))
  return [file, ...own]
}

describe('global stylesheet invalidation safety', () => {
  it('avoids universal sibling selectors (* + * / * ~ *) that invalidate unrelated subtrees on prepend', () => {
    const hits: string[] = []
    for (const file of listFiles(source, '.css')) {
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, index) => {
        if (/\*\s*[+~]\s*\*/.test(line)) {
          hits.push(`${path.relative(source, file)}:${index + 1}: ${line.trim()}`)
        }
      })
    }
    expect(hits).toEqual([])
  })
  it('avoids group-has and peer-has classes, which restyle all they hold on any change in it', () => {
    // They compile to `:is(<group>:has(...) *)`. Name the group instead: `in-[[data-slot=x]:has(...)]:`.
    const hits = listFiles(source, '.tsx').filter((file) =>
      /\b(?:group|peer)-has-(?:\[|data-|[a-z-]+[/:])/.test(readFileSync(file, 'utf8')),
    )
    expect(hits.map((file) => path.relative(source, file))).toEqual([])
  })
  it('names the element :has() or its place is tested on when its descendants are styled', () => {
    // For `div:has(.x) b`, Blink tests :has() on every div around a <b>, up to the app's root, and
    // marks each for good: from then on whatever is added anywhere restyles all it holds, and with
    // :nth-child() or :last-child whatever is added beside it. Name the element with a class or an
    // attribute, or style its children with `>`.
    const hits = listFiles(source, '.css').flatMap((file) =>
      selectors(stripCssComments(readFileSync(file, 'utf8')))
        .filter(({ selector }) =>
          compounds(selector).some(({ text, next }) => {
            if (next !== ' ' || !/:has\(|:nth-|:(?:first|last|only)-(?:child|of-type)/.test(text))
              return false
            let named = text
            while (/\([^()]*\)/.test(named)) named = named.replace(/\([^()]*\)/g, '')
            return !/[.#[&]/.test(named)
          }),
        )
        .map(({ selector, line }) => `${path.relative(source, file)}:${line}: ${selector.trim()}`),
    )
    expect(hits).toEqual([])
  })
  it('registers custom properties at the start, since a later one restyles every element', () => {
    // Put it in styles/registered-properties.css.
    const atStart = new Set([
      ...withImports(path.join(source, 'styles/globals.css')),
      // bootstrap() adds it before the first render.
      path.join(source, 'styles/scrollbars.css'),
    ])
    const hits = [...listFiles(source, '.css'), ...listFiles(source, '.tsx')].filter(
      (file) =>
        !atStart.has(file) &&
        !file.endsWith('.test.tsx') &&
        /@property\s+--/.test(stripCssComments(readFileSync(file, 'utf8'))),
    )
    expect(hits.map((file) => path.relative(source, file))).toEqual([])
  })
})
