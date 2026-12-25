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
    dynamic: /\b(import\s*\(\s*)(["'])([^"']+)\2(\s*\))/g,
    cssImport:
      /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi,
    cssUrl: /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi,
  }
  const js = ['import', 'export', ' ', ' ', '\n', ' from ', 'from', '"', "'", 'a', '(', ')', "'a'"]
  const css = ['@import ', 'url(', 'url(', ' ', ' ', '"', "'", 'a', '"a"', ')', ')', ';']
  const cases = [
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

describe('static module imports', () => {
  function collectStatic(code: string) {
    const next = staticImports(code)
    const found: ReturnType<typeof next>[] = []
    for (let one = next(0); one; one = next(one.end)) {
      expect(code.slice(one.index, one.end)).toBe(
        one.prefix + one.quote + one.target + one.quote + one.suffix,
      )
      found.push(one)
    }
    return found.map((item) => item!.target)
  }

  it('finds side-effect imports before named imports without crossing statements', () => {
    expect(collectStatic("import './side.js';\nimport b from './b.js'")).toEqual([
      './side.js',
      './b.js',
    ])
    expect(
      collectStatic("import './a.js'\nimport './b.js'\nexport { c }\nimport d from './d.js'"),
    ).toEqual(['./a.js', './b.js', './d.js'])
    expect(collectStatic("export const x = 1;\nimport b from './b.js'")).toEqual(['./b.js'])
  })

  it('finds minified static imports and re-exports without spaces', () => {
    const code = [
      'import"./side.js";',
      'import{x}from"./x.js";',
      "import{a,b as c}from'./abc.js';",
      'import*as ns from"./ns.js";',
      'import d,{y}from"./dy.js";',
      'import e,*as all from"./all.js";',
      'export{x}from"./ex.js";',
      'export*from"./star.js";',
      'export*as z from"./z.js";',
      'export{"a-b"as c}from"./str.js";',
      'import from from"./from.js";',
    ].join('')
    expect(collectStatic(code)).toEqual([
      './side.js',
      './x.js',
      './abc.js',
      './ns.js',
      './dy.js',
      './all.js',
      './ex.js',
      './star.js',
      './z.js',
      './str.js',
      './from.js',
    ])
  })

  it('ignores import-like text inside strings, comments, template literals and regexes', () => {
    const code = [
      `const s1 = 'import "./s1.js"; import a from "./s2.js"';`,
      `const s2 = "import './s3.js'; export * from './s4.js'";`,
      `const s3 = "escaped \\"import './s5.js'\\"";`,
      `// import './c1.js'`,
      `/* import x from './c2.js' */`,
      "const t1 = `import './t1.js'`;",
      "const t2 = `head ${ { k: '}' } } import './t2.js' ${`import './t3.js'`} export * from './t4.js'`;",
      `const r1 = /"/;`,
      `import './real1.js';`,
      `const r2 = /import '.\\/r2.js'/;`,
      `const r3 = obj.import; const r4 = import.meta.url;`,
      `const dyn = import('./dyn.js');`,
      `import{ok}from"./real2.js";`,
    ].join('\n')
    expect(collectStatic(code)).toEqual(['./real1.js', './real2.js'])
  })

  it('inlines side-effect, minified and dynamic imports while leaving literal text untouched', async () => {
    const files = {
      'index.html': '<script type="module" src="main.js"></script>',
      'main.js': [
        `import './side.js';`,
        `import{val}from"./x.js";`,
        `const text = "import './side.js'";`,
        'const tpl = `import{val}from"./x.js"`;',
        `// import './side.js'`,
        `const load = () => import('./dyn.js');`,
        `console.log(val, text, tpl, load);`,
      ].join('\n'),
      'side.js': 'window.__side = true;',
      'x.js': 'export const val = 42;',
      'dyn.js': 'export default 7;',
    }
    const { page } = await inlined(files)
    expect(typeof page).toBe('string')
    const html = page as string
    expect(html).not.toMatch(/^import '\.\/side\.js'/m)
    expect(html).not.toMatch(/^import\{val\}from"\.\/x\.js"/m)
    expect(html).not.toContain("import('./dyn.js')")
    expect(html).toContain(`const text = "import './side.js'";`)
    expect(html).toContain('const tpl = `import{val}from"./x.js"`;')
    expect(html).toContain(`// import './side.js'`)
    const dataUrls = html.match(/data:text\/javascript;charset=utf-8;base64,[A-Za-z0-9+/=]+/g) ?? []
    expect(dataUrls).toHaveLength(3)
  })

  it('stays linear on repeated incomplete import and export keywords', () => {
    for (const input of [
      'import '.repeat(20_000),
      'export { '.repeat(10_000),
      'import { a, '.repeat(10_000),
    ]) {
      expect(collectStatic(input)).toEqual([])
    }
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
