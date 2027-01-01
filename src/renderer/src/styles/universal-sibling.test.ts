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
