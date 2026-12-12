// Redirects css-tree's runtime JSON loaders (`lib/data.js`, `lib/version.js`, and their CJS peers)
// to the pre-inlined modules css-tree ships under `dist/` (the same mapping its `browser` field
// declares). Without this, Node/SSR bundles for Electron main and the standalone daemon emit
// `createRequire` calls against `../data/patch.json`, `../package.json`, and `mdn-data/css/*.json`,
// which do not exist beside `out/main/` or `out/daemon/`.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Plugin } from 'vite'

const require = createRequire(import.meta.url)

const REDIRECTS: ReadonlyArray<readonly [suffix: string, target: string]> = [
  ['/css-tree/lib/data.js', 'dist/data.js'],
  ['/css-tree/lib/version.js', 'dist/version.js'],
  ['/css-tree/cjs/data.cjs', 'dist/data.cjs'],
  ['/css-tree/cjs/version.cjs', 'dist/version.cjs'],
]

export function csstreeInlineTarget(resolvedId: string, pkgRoot: string): string | null {
  const normalized = resolvedId.replaceAll('\\', '/')
  for (const [suffix, target] of REDIRECTS) {
    if (normalized.endsWith(suffix)) {
      return join(pkgRoot, target)
    }
  }
  return null
}

export function csstreeInlineData(): Plugin {
  const pkgRoot = dirname(require.resolve('css-tree/package.json'))
  return {
    name: 'kettu:csstree-inline-data',
    enforce: 'pre',
    async resolveId(id, importer, options) {
      if (!id.includes('data') && !id.includes('version')) return null
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true })
      if (!resolved) return null
      return csstreeInlineTarget(resolved.id, pkgRoot)
    },
  }
}
