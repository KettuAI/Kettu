// Tells a page that is slow to load from one that hangs: neither ends its load, but only the first
// shows signs of life meanwhile.

import type { WebContents } from 'electron'

/**
 * Watches a page from the start. The function it returns says when the page last showed that its
 * load gets on, in ms since the epoch: the load began, data arrived, or the page was heard. Data is
 * reported by the page's main thread, so a page that hangs there reports none.
 */
export function watchLoad(contents: WebContents): () => number {
  let aliveAt = Date.now()
  const alive = (): void => {
    aliveAt = Date.now()
  }
  contents.on('did-start-loading', alive)
  contents.on('audio-state-changed', alive)
  contents.debugger.on('message', (_event, method) => {
    if (method === 'Network.dataReceived') alive()
  })
  return () => (!contents.isDestroyed() && contents.isCurrentlyAudible() ? Date.now() : aliveAt)
}
