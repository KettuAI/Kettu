// What the window keeps on this device in local storage, such as drafts and its layout, belongs to
// the page's address. When the page moved from its file to the app's scheme, it moved with it.

import { WebContentsView, type WebContents } from 'electron'

const TIMEOUT_MS = 8_000

type StoredItem = [key: string, value: string]

/**
 * Adds what is not there yet, so moving again after a run that was cut short finishes it and never
 * writes over something newer. Runs in the page, so it uses nothing of this file.
 */
export function addItems(items: StoredItem[], storage: Pick<Storage, 'getItem' | 'setItem'>): true {
  for (const [key, value] of items) {
    if (storage.getItem(key) === null) storage.setItem(key, value)
  }
  return true
}

async function move(contents: WebContents, from: string, to: string): Promise<number> {
  await contents.loadFile(from)
  const items = (await contents.executeJavaScript('Object.entries(localStorage)')) as StoredItem[]
  if (items.length === 0) return 0
  await contents.loadURL(to)
  await contents.executeJavaScript(`(${addItems})(${JSON.stringify(items)}, localStorage)`)
  contents.session.flushStorageData()
  return items.length
}

/**
 * Copies the local storage of the `file:` pages, reached through the empty page `from`, to the
 * origin of `to`, the same page over the app's scheme, and answers how many items there were. The
 * copy left behind is what an earlier version finds. Rejects when it could not be moved whole.
 */
export async function moveLocalState(from: string, to: string): Promise<number> {
  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  const contents = view.webContents
  let timer: NodeJS.Timeout | undefined
  try {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    return await Promise.race([
      move(contents, from, to),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('It took too long')), TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
    contents.close()
  }
}
