import { describe, expect, it } from 'vitest'
import { inlineHtml, InlineLimitError } from './inline-html'
import { cssImports, cssUrls, dynamicImports, staticImports } from './inline-html-refs'

/** The page of `files`, and how often a file of it was read. */
async function inlined(files: Record<string, string>, maxChars?: number) {
  let reads = 0
  const read = async (name: string): Promise<string | null> => {
    reads += 1
    return files[name] ?? null
  }
  const page = await inlineHtml({
    html: files['index.html']!,
    path: 'index.html',
    files: new Set(Object.keys(files)),
    readText: read,
    readDataUrl: async (name) => `data:,${await read(name)}`,
    maxChars,
  }).catch((error: unknown) => error)
  return { page, reads }
}

/** Files in layers, where each names the one below it `times` times. */
function layers(depth: number, times: number, name: string, line: (below: string) => string) {
  const files: Record<string, string> = { [`${depth}.${name}`]: '/* the last one */' }
  for (let i = 0; i < depth; i++) files[`${i}.${name}`] = line(`${i + 1}.${name}`).repeat(times)
  return files
}

describe('the limit of a page', () => {
  it('counts a module each time it is put in, and stops on the way', async () => {
    const files = {
      'index.html': '<script type="module" src="0.js"></script>',
      ...layers(6, 4, 'js', (below) => `import './${below}'\n`),
    }
    expect((await inlined(files, 20_000)).page).toBeInstanceOf(InlineLimitError)
    // Without a limit, as for an artifact, the page is as large as it gets.
    expect(((await inlined(files)).page as string).length).toBeGreaterThan(100_000)
  })

  it('does not follow a chain that is sure to become too large', async () => {
    const files = {
      'index.html': '<script type="module" src="0.js"></script>',
      ...layers(40, 1, 'js', (below) => `import('./${below}')`),
    }
    const { page, reads } = await inlined(files, 20_000)
    expect(page).toBeInstanceOf(InlineLimitError)
    expect(reads).toBeLessThan(30)
  })

  it('stops stylesheets that import each other many times and stay small', async () => {
    const files = {
      'index.html': '<link rel="stylesheet" href="0.css">',
      ...layers(5, 5, 'css', (below) => `@import "${below}";`),
      '5.css': '',
    }
    const { page, reads } = await inlined(files, 5_000)
    expect(page).toBeInstanceOf(InlineLimitError)
    expect(reads).toBeLessThan(400)
  })

  it('counts pictures in attributes, sources and styles', async () => {
    const picture = { 'a.png': 'x'.repeat(1_000) }
    for (const html of [
      '<img src="a.png">'.repeat(20),
      `<img srcset="${'a.png 1x,'.repeat(20)}">`,
      `<p style="background:${'url(a.png),'.repeat(20)}">`,
      `<style>${'b{background:url(a.png)}'.repeat(20)}</style>`,
    ]) {
      const files = { 'index.html': html, ...picture }
      expect((await inlined(files, 10_000)).page).toBeInstanceOf(InlineLimitError)
      expect((await inlined(files, 30_000)).page).toContain('data:,xxx')
    }
  })

  it('leaves a page within its limit as it is without one', async () => {
    const files = {
      'index.html':
        '<link rel="stylesheet" href="a.css"><script type="module">import "./0.js"</script>',
      'a.css': '@import "b.css" print;@import "b.css";b{background:url(a.png)}',
      'b.css': '@import "a.css";i{color:red}',
      'a.png': 'x',
      ...layers(4, 2, 'js', (below) => `import './${below}'\n`),
    }
    const { page } = await inlined(files)
    expect(page).toContain('@media print {')
    expect((await inlined(files, (page as string).length)).page).toBe(page)
  })
})

describe('the references of a text', () => {
  // What they were found with before, whose time grew with the square of the text.
  const before = {
    static: /\b((?:import|export)\s+(?:[\s\S]*?\s+from\s+)?)(["'])([^"']+)\2/g,
    dynamic: /\b(import\s*\(\s*)(["'])([^"']+)\2(\s*\))/g,
    cssImport:
      /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi,
    cssUrl: /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi,
  }
  const js = ['import', 'export', ' ', ' ', '\n', ' from ', 'from', '"', "'", 'a', '(', ')', "'a'"]
  const css = ['@import ', 'url(', 'url(', ' ', ' ', '"', "'", 'a', '"a"', ')', ')', ';']
  const cases = [
    { parts: js, old: before.static, now: staticImports, target: [3] },
    { parts: ['import(', 'import', ...js], old: before.dynamic, now: dynamicImports, target: [3] },
    { parts: css, old: before.cssImport, now: cssImports, target: [1, 2, 3, 4, 5] },
    { parts: css, old: before.cssUrl, now: cssUrls, target: [1, 2, 3] },
  ]

  it.each(cases)('are the ones the pattern $old finds', ({ parts, old, now, target }) => {
    let seed = 7
    const random = (below: number): number => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    let found = 0
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from({ length: 4 + random(20) }, () => parts[random(parts.length)]).join(
        '',
      )
      const expected = [...text.matchAll(old)].map((match) => [
        match.index,
        match.index + match[0].length,
        target.map((group) => match[group]).find((value) => value !== undefined),
      ])
      const next = now(text)
      const actual: unknown[] = []
      for (let one = next(0); one; one = next(one.end)) {
        actual.push([one.index, one.end, one.target])
        const { prefix, quote, suffix } = one
        if (quote)
          expect(text.slice(one.index, one.end)).toBe(prefix + quote + one.target + quote + suffix)
      }
      expect(actual, JSON.stringify(text)).toEqual(expected)
      found += actual.length
    }
    expect(found).toBeGreaterThan(100)
  })
})

describe('deferred scripts of the head', () => {
  const script = '<script defer src="app.js"></script>'
  const moved = '<script>start()</script>'

  it('go before the real end of the body, not before text that looks like it', async () => {
    const library = `<script>const end = "</head></body>"</script>`
    const rest = '<style>/* </body> */</style><!-- </head></body> -->'
    const files = {
      'index.html': `<head>${library}${rest}${script}</head><body><p>Hi</p>${library}</body></html>`,
      'app.js': 'start()',
    }
    expect((await inlined(files)).page).toBe(
      `<head>${library}${rest}</head><body><p>Hi</p>${library}${moved}</body></html>`,
    )
  })

  it('go before it when a file put in the page holds the text too', async () => {
    const files = {
      'index.html': `<head><script src="lib.js"></script>${script}</head><body>Hi</body >`,
      'lib.js': 'wrap("</body>")',
      'app.js': 'start()',
    }
    expect((await inlined(files)).page).toBe(
      `<head><script>wrap("</body>")</script></head><body>Hi${moved}</body >`,
    )
  })

  it('go to the end of a page that does not close its body', async () => {
    const files = { 'index.html': `<head>${script}</head><p>Hi`, 'app.js': 'start()' }
    expect((await inlined(files)).page).toBe(`<head></head><p>Hi${moved}`)
  })
})
