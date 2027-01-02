// Resolves the `virtual:kettu-mermaid` specifier directly to the `mermaid` package already
// bundled with `@streamdown/mermaid` so Kettu shares one Mermaid instance for parsing and
// fallback rendering without adding a duplicate dependency.

import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

const VIRTUAL_ID = 'virtual:kettu-mermaid'

export function mermaidCore(): Plugin {
  const streamdownDir = realpathSync(
    fileURLToPath(new URL('../../node_modules/@streamdown/mermaid', import.meta.url)),
  )
  const mermaidEntry = createRequire(join(streamdownDir, 'package.json')).resolve('mermaid')
  return {
    name: 'kettu:mermaid-core',
    resolveId(id) {
      if (id === VIRTUAL_ID) return mermaidEntry
      return null
    },
  }
}
