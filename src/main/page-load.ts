// How much each window's page held when it last told, for the log to name once it is gone. Only
// the page knows, and a page that ran out of memory cannot say it any more.

import type { WebContents } from 'electron'
import type { PageLoad } from '@shared/crashes'

const loads = new WeakMap<WebContents, { load: PageLoad; at: number }>()

export function notePageLoad(contents: WebContents, load: PageLoad): void {
  loads.set(contents, { load, at: Date.now() })
}

/** The last load the page told, and how long ago. */
export function lastPageLoad(
  contents: WebContents,
): (PageLoad & { secondsAgo: number }) | undefined {
  const last = loads.get(contents)
  return last && { ...last.load, secondsAgo: Math.round((Date.now() - last.at) / 1000) }
}

/** The same, once: a page that loads again starts anew. */
export function takePageLoad(contents: WebContents): ReturnType<typeof lastPageLoad> {
  const last = lastPageLoad(contents)
  loads.delete(contents)
  return last
}
