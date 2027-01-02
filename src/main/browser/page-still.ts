// A picture of a page as its view shows it, which stands in for the page while it is out of sight.

import type { WebContents } from 'electron'

/** How long a still of a page may take; a page that draws no frame gets no cover. */
const STILL_MS = 500

/** What a page's view shows now, or null when it cannot be read in time. */
export function stillOf(contents: WebContents): Promise<Electron.NativeImage | null> {
  if (typeof contents.capturePage !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    const finish = (image: Electron.NativeImage | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(image)
    }
    const timer = setTimeout(() => finish(null), STILL_MS)
    void contents
      .capturePage()
      .then((image) => finish(image))
      .catch(() => finish(null))
  })
}
