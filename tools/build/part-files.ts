// Lets a page ask which files an `import()` reads, without reading them. Only Vite's own helper
// around each `import()` knows them, so it gets a second way in: while `window.__partFiles` is set,
// it hands them over and imports nothing. See src/renderer/src/components/part-files.ts.

import type { Plugin } from 'vite'

const HELPER = '\0vite/preload-helper.js'
const PRELOAD = 'export const __vitePreload = '

const ASK = `
export const __vitePreload = (load, files, importer) => {
  const ask = window.__partFiles
  if (!ask) return preloadPart(load, files, importer)
  ask((files ?? []).map((file) => new URL(assetsURL(file, importer), import.meta.url).href))
  return new Promise(() => {})
}
`

export function partFiles(): Plugin {
  let changed = false
  return {
    name: 'kettu:part-files',
    apply: 'build',
    transform(code, id) {
      if (id !== HELPER) return
      if (!code.includes(PRELOAD) || !code.includes('const assetsURL = ')) {
        this.error('Vite changed its preload helper, so tools/build/part-files.ts must follow.')
      }
      changed = true
      return { code: code.replace(PRELOAD, 'const preloadPart = ') + ASK, map: null }
    },
    buildEnd(error) {
      if (!error && !changed) this.error('Vite loads its preload helper from somewhere else now.')
    },
  }
}
