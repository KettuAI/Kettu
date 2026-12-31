// Ends each script of the desktop app's pages with a web address as its name. The pages load over
// the app's own scheme, and what Chromium reports of a long frame names no script of such a page,
// so the log could not tell which file held the window up. Stack traces show the name too; imports,
// `import.meta.url` and the compiled code keep going by the address the script came from.

import type { Plugin } from 'vite'

/** `origin` stands for the page's own scripts and has nothing to load. */
export function scriptNames(origin: string): Plugin {
  return {
    name: 'kettu:script-names',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type !== 'chunk') continue
          const end = file.code.endsWith('\n') ? '' : '\n'
          file.code += `${end}//# sourceURL=${origin}/${file.fileName}\n`
        }
      },
    },
  }
}
