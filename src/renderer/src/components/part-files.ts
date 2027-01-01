// Whether the files of a part can be read, asked before the part is imported ahead of its use. A
// page remembers a module that did not load: every later `import()` of it fails at once, also the
// one of a real click, and a module preload is remembered the same way. A plain request is not.

declare global {
  interface Window {
    /** While set, an `import()` only tells it the files it reads (tools/build/part-files.ts). */
    __partFiles?: (urls: string[]) => void
  }
}

/** Set once a real `import()` failed: no telling which parts need the file it did not get. */
let importFailed = false
if (import.meta.env.PROD) {
  window.addEventListener('vite:preloadError', () => {
    importFailed = true
  })
}

/** Reads all files that `load` imports and the page does not have yet; false when one is missing. */
export async function filesCame(load: () => Promise<unknown>): Promise<boolean> {
  // A dev server and the tests have no such files: they serve each module for itself.
  if (!import.meta.env.PROD) return true
  // A page opened from its own file may not request others; they are beside it on the disk.
  if (location.protocol === 'file:') return true
  if (importFailed) return false
  const asked = filesOf(load)
  if (asked.length === 0) return false
  const here = new Set<string>()
  for (const link of document.querySelectorAll('link')) here.add(link.href)
  for (const script of document.scripts) here.add(script.src)
  const missing = [...new Set(asked)].filter((url) => !here.has(url))
  const came = await Promise.all(missing.map((url) => fileCame(url).catch(() => false)))
  return came.every(Boolean)
}

/** Nothing when the part's files are not known, as for one that only its own file makes up. */
function filesOf(load: () => Promise<unknown>): string[] {
  const urls: string[] = []
  window.__partFiles = (asked) => void urls.push(...asked)
  try {
    load().catch(() => {})
  } finally {
    delete window.__partFiles
  }
  return urls
}

async function fileCame(url: string): Promise<boolean> {
  const response = await fetch(url)
  // A web server may answer with its page for a file that a newer version has replaced.
  if (!response.ok || response.headers.get('content-type')?.includes('text/html')) return false
  // Until its end, as a file can also break off.
  await response.arrayBuffer()
  return true
}
