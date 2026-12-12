import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { csstreeInlineTarget } from '../../tools/build/csstree-inline-data.ts'

const require = createRequire(import.meta.url)

describe('csstreeInlineData build plugin', () => {
  const pkgRoot = dirname(require.resolve('css-tree/package.json'))

  it('redirects css-tree runtime JSON loaders to pre-inlined dist modules', () => {
    expect(csstreeInlineTarget('/repo/node_modules/css-tree/lib/data.js', pkgRoot)).toBe(
      join(pkgRoot, 'dist/data.js'),
    )
    expect(csstreeInlineTarget('/repo/node_modules/css-tree/lib/version.js', pkgRoot)).toBe(
      join(pkgRoot, 'dist/version.js'),
    )
    expect(csstreeInlineTarget('C:\\repo\\node_modules\\css-tree\\cjs\\data.cjs', pkgRoot)).toBe(
      join(pkgRoot, 'dist/data.cjs'),
    )
    expect(csstreeInlineTarget('C:\\repo\\node_modules\\css-tree\\cjs\\version.cjs', pkgRoot)).toBe(
      join(pkgRoot, 'dist/version.cjs'),
    )
    expect(
      csstreeInlineTarget('/repo/node_modules/css-tree/lib/parser/index.js', pkgRoot),
    ).toBeNull()
    expect(csstreeInlineTarget('/repo/node_modules/other-pkg/lib/data.js', pkgRoot)).toBeNull()
  })

  it('targets exist and contain no runtime JSON require calls', () => {
    for (const rel of ['dist/data.js', 'dist/version.js', 'dist/data.cjs', 'dist/version.cjs']) {
      const text = readFileSync(join(pkgRoot, rel), 'utf8')
      expect(text.length).toBeGreaterThan(0)
      expect(text).not.toContain('createRequire')
      expect(text).not.toContain('patch.json')
      expect(text).not.toContain('mdn-data')
    }
  })
})
