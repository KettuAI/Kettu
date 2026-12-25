import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const stylesDir = path.dirname(fileURLToPath(import.meta.url))

function listCssFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...listCssFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.css')) files.push(full)
  }
  return files.sort()
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
}

describe('global stylesheet invalidation safety', () => {
  it('avoids universal sibling selectors (* + * / * ~ *) that invalidate unrelated subtrees on prepend', () => {
    const hits: string[] = []
    for (const file of listCssFiles(stylesDir)) {
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, index) => {
        if (/\*\s*[+~]\s*\*/.test(line)) {
          hits.push(`${path.relative(stylesDir, file)}:${index + 1}: ${line.trim()}`)
        }
      })
    }
    expect(hits).toEqual([])
  })
})
