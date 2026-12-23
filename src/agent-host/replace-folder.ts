// Puts a finished folder in the place of another without a moment in which neither can be had
// again: the one before is moved aside, the new one renamed into place, and only then the old one
// removed. The name an old folder has meanwhile says whose it is, so one that a crash left behind
// is found again, put back when its place is empty and removed when it is not.

import { randomBytes } from 'node:crypto'
import { lstat, readdir, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import { HostError } from './errors'
import { t } from './i18n'
import { renameWithRetry } from './storage'

const RM_DIR = { recursive: true, force: true, maxRetries: 4, retryDelay: 50 } as const
/** `.replaced-<name>-<when, in ms>-<random>`: nothing else is ever put back or removed here. */
const REPLACED = /^\.replaced-(.+)-(\d{13})-[0-9a-f]{12}$/

/** The changes to the folders in a folder, one after another. */
const changes = new Map<string, Promise<unknown>>()
const recoveries = new Map<string, Promise<boolean>>()

function changing<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const next = (changes.get(dir) ?? Promise.resolve()).then(run)
  const settled = next
    .catch(() => {})
    .then(() => {
      if (changes.get(dir) === settled) changes.delete(dir)
    })
  changes.set(dir, settled)
  return next
}

/** A new name beside `target` for what is there now, while something else takes its place. */
export function replacedPath(target: string): string {
  const id = `${Date.now()}-${randomBytes(6).toString('hex')}`
  return path.join(path.dirname(target), `.replaced-${path.basename(target)}-${id}`)
}

/** The name a folder had before it was moved aside; null for any other folder. */
export function replacedName(name: string): string | null {
  return REPLACED.exec(name)?.[1] ?? null
}

/** The folders in `dir` that were moved aside, by the name each had, the newest first. */
async function leftovers(dir: string): Promise<Map<string, string[]>> {
  const found = new Map<string, { at: string; when: number }[]>()
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const match = REPLACED.exec(entry.name)
    // A link is none of these, whatever its name is.
    if (!match || !entry.isDirectory()) continue
    const item = { at: path.join(dir, entry.name), when: Number(match[2]) }
    found.set(match[1]!, [...(found.get(match[1]!) ?? []), item])
  }
  return new Map(
    [...found].map(([name, items]) => [
      name,
      items.sort((a, b) => b.when - a.when).map((item) => item.at),
    ]),
  )
}

/** What a folder's place holds; `other` is what is not Kettu's to judge, such as a link. */
export async function placeState(target: string): Promise<'empty' | 'folder' | 'other'> {
  try {
    if (!(await lstat(target)).isDirectory()) return 'other'
    return (await readdir(target)).length === 0 ? 'empty' : 'folder'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'empty' : 'other'
  }
}

/** Renames a folder into a place `placeState` calls empty. */
export async function moveIntoEmpty(from: string, target: string): Promise<void> {
  // Windows renames no folder over an empty one.
  await rmdir(target).catch(() => {})
  await renameWithRetry(from, target)
}

/**
 * Moves the finished folder `staged` to `target`, beside or on the same disk, in place of what is
 * there. When that fails, what was there is back before the error is thrown, and `staged` is the
 * caller's to remove; when it cannot go back, it is kept and the error says where.
 */
export async function replaceFolder(
  staged: string,
  target: string,
  movedAside?: () => void | Promise<void>,
): Promise<void> {
  const dir = path.dirname(target)
  await changing(dir, async () => {
    const aside = replacedPath(target)
    let moved = false
    try {
      await renameWithRetry(target, aside)
      moved = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      if (moved) await movedAside?.()
      await renameWithRetry(staged, target)
    } catch (error) {
      if (moved) await putBack(aside, target, error)
      throw error
    }
    // One that is still in use goes at the next start or the next update.
    if (moved) await rm(aside, RM_DIR).catch(() => {})
    const old = (await leftovers(dir)).get(path.basename(target)) ?? []
    for (const folder of old) await rm(folder, RM_DIR).catch(() => {})
  })
}

async function putBack(aside: string, target: string, error: unknown): Promise<void> {
  try {
    await renameWithRetry(aside, target)
  } catch (backError) {
    throw new HostError(
      'internal',
      t('replaceFolder.notPutBack', {
        name: path.basename(target),
        error: (error as Error).message,
        reason: (backError as Error).message,
        path: aside,
      }),
    )
  }
}

/** Removes a folder for good, with what replacing it left behind first, so nothing brings it back. */
export async function removeFolder(target: string): Promise<void> {
  const dir = path.dirname(target)
  await changing(dir, async () => {
    const old = (await leftovers(dir)).get(path.basename(target)) ?? []
    for (const folder of old) await rm(folder, RM_DIR)
    await rm(target, RM_DIR)
  })
}

/**
 * Settles what a crash left of replacing the folders in `dir`: the newest old folder goes back
 * where its place is empty and `wanted` does not refuse its name, and the old folders of a place
 * that holds one are removed. True when a folder was put back. While a folder in `dir` is being
 * replaced it does nothing, since what is aside then is in use.
 */
export function recoverFolders(
  dir: string,
  wanted: (name: string) => boolean = () => true,
): Promise<boolean> {
  const under = recoveries.get(dir)
  if (under) return under
  if (changes.has(dir)) return Promise.resolve(false)
  const run = changing(dir, async () => {
    let restored = false
    for (const [name, folders] of await leftovers(dir)) {
      const target = path.join(dir, name)
      const state = await placeState(target)
      if (state === 'other') continue
      if (state === 'empty') {
        if (!wanted(name)) continue
        try {
          await moveIntoEmpty(folders[0]!, target)
        } catch {
          // It stays, for the next try.
          continue
        }
        folders.shift()
        restored = true
      }
      for (const folder of folders) await rm(folder, RM_DIR).catch(() => {})
    }
    return restored
  }).finally(() => recoveries.delete(dir))
  recoveries.set(dir, run)
  return run
}
