// The files in Kettu's data folder that are there but could not be read, as while another program
// holds one open. Kettu runs on without what they hold: each stays as it is and nothing is saved
// to it, until trying again reads it.

import { basename } from 'node:path'
import { readJsonFile, type JsonFileWriter } from './json-file'
import type { Logger } from './log'

/** Reads the file again and takes what it holds; false while it still does not read. */
type Retry = () => Promise<boolean>

const files = new Map<string, Retry>()
const listeners = new Set<(names: string[]) => void>()
let retrying: Promise<string[]> | null = null

function changed(): void {
  const names = unreadFiles()
  for (const listener of listeners) listener(names)
}

/** The names of the files that are not read, without their folders. */
export function unreadFiles(): string[] {
  return [...new Set([...files.keys()].map((path) => basename(path)))].sort()
}

export function isUnread(path: string): boolean {
  return files.has(path)
}

export function onUnreadFiles(listener: (names: string[]) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function noteUnread(path: string, retry: Retry): void {
  files.set(path, retry)
  changed()
}

/** For a file whose reader holds nothing of it: it is saved to again once it reads. */
export function noteUnreadUntilReadable(path: string): void {
  noteUnread(path, async () => (await readJsonFile(path)).kind !== 'failed')
}

/** The file was read, or written whole by the user's own act, such as signing in again. */
export function forgetUnread(path: string): void {
  if (files.delete(path)) changed()
}

/** Tries every one again, and answers the names of those that still do not read. */
export function retryUnread(): Promise<string[]> {
  retrying ??= (async () => {
    await Promise.all(
      [...files].map(async ([path, retry]) => {
        if (await retry().catch(() => false)) forgetUnread(path)
        // A store that loaded itself anew to try may have left another here.
        else if (files.has(path)) files.set(path, retry)
      }),
    )
    return unreadFiles()
  })().finally(() => {
    retrying = null
  })
  return retrying
}

/**
 * Keeps `writer` from saving over the file at `path`, which did not read, until it does. `take`
 * then gets what it holds; one that is gone by then leaves the store as it is.
 */
export function holdUnread(
  path: string,
  reason: string,
  { writer, log, take }: { writer: JsonFileWriter; log: Logger; take: (value: unknown) => void },
): void {
  log.error(`Could not read ${path}: ${reason}; it stays as it is and nothing is saved to it`)
  writer.hold()
  noteUnread(path, async () => {
    const read = await readJsonFile(path)
    if (read.kind === 'failed' || read.kind === 'unreadable') return false
    if (read.kind === 'ok') take(read.value)
    writer.release()
    return true
  })
}
