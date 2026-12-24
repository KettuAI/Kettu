// Removes the temporary files that writes left in Kettu's data when the app or the computer went
// down before they were renamed into place. Only a plain file with the exact kind of name
// `atomic-write.ts` gives, a day old at least, is one; anything in doubt stays.

import type { Dirent } from 'node:fs'
import { lstat, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { TEMPORARY_NAME } from '../../main/atomic-write'

const DAY_MS = 86_400_000
/** Long after the start, which has more to read than this. */
const DELAY_MS = 60_000
const MAX_DEPTH = 6
const MAX_FOLDERS = 20_000
/** The user's own work, installed programs and Chromium's data, which no such write goes to. */
const NOT_KETTU_STATE = new Set([
  'agents',
  'blob_storage',
  'Cache',
  'Code Cache',
  'Crashpad',
  'GPUCache',
  'harness-homes',
  'harnesses',
  'IndexedDB',
  'Local Storage',
  'Partitions',
  'scratch',
  'Service Worker',
])
const NEVER_ENTERED = new Set(['.git', 'node_modules'])

/** Removes the leftovers under `root` and says how many there were. Follows no links. */
export async function sweepLeftoverWrites(root: string, now = Date.now()): Promise<number> {
  let removed = 0
  let folders = 0
  const pending = [{ dir: root, depth: 0 }]
  for (let at = pending.pop(); at && folders < MAX_FOLDERS; at = pending.pop()) {
    folders++
    const { dir, depth } = at
    const entries = await readdir(dir, { withFileTypes: true }).catch((): Dirent[] => [])
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const skipped =
          NEVER_ENTERED.has(entry.name) || (depth === 0 && NOT_KETTU_STATE.has(entry.name))
        if (!skipped && depth < MAX_DEPTH) pending.push({ dir: file, depth: depth + 1 })
      } else if (entry.isFile() && TEMPORARY_NAME.test(entry.name)) {
        if (await removeIfOld(file, now)) removed++
      }
    }
  }
  return removed
}

async function removeIfOld(file: string, now: number): Promise<boolean> {
  try {
    const info = await lstat(file)
    // Another name for it means that somebody uses it.
    if (!info.isFile() || info.nlink > 1 || !(now - info.mtimeMs > DAY_MS)) return false
    await unlink(file)
    return true
  } catch {
    return false
  }
}

/** Sweeps once in the background, a while from now, without keeping the process alive for it. */
export function sweepLeftoverWritesLater(root: string, log: (message: string) => void): void {
  setTimeout(() => {
    void sweepLeftoverWrites(root).then((removed) => {
      if (removed > 0) log(`Removed ${removed} temporary file(s) that unfinished writes left`)
    })
  }, DELAY_MS).unref()
}
