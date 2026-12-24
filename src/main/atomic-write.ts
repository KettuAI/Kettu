// How Kettu replaces a file: a temporary file beside it that only this write can have made, flushed
// to disk and renamed over it. Writes of one file take turns in this process; other files never wait.

import { randomBytes } from 'node:crypto'
import { mkdir, open, realpath, rm } from 'node:fs/promises'
import path from 'node:path'

/** The names `temporaryPath` gives, and no others: what a crash left is found by them. */
export const TEMPORARY_NAME = /\.kettu-[0-9a-f]{12}\.tmp$/

/** File systems take names of up to 255 bytes, so a long name is left out of its temporary one. */
const LONGEST_STEM = 220

function temporaryPath(file: string): string {
  const name = path.basename(file)
  const stem = Buffer.byteLength(name) > LONGEST_STEM ? '' : name
  return path.join(path.dirname(file), `${stem}.kettu-${randomBytes(6).toString('hex')}.tmp`)
}

/** Paths that differ only in case are taken for one where the file system usually does. */
function folded(file: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? file.normalize('NFC').toLowerCase()
    : file
}

/** The path without its links, as far as it exists. */
async function withoutLinks(file: string): Promise<string> {
  const missing: string[] = []
  for (let at = file; ; at = path.dirname(at)) {
    try {
      return path.join(await realpath(at), ...missing)
    } catch {
      if (path.dirname(at) === at) return file
      missing.unshift(path.basename(at))
    }
  }
}

/**
 * Runs the tasks of one path one after the other, in the order they were asked for, whether or not
 * the ones before failed. Each waits first for its path as given, which keeps that order, and then
 * for the path without links, so two spellings never run at once. Always in that order, and a task
 * must not ask for its own path again, so none waits for itself.
 */
export class PathQueue {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(file: string, task: () => Promise<T>): Promise<T> {
    const given = path.resolve(file)
    return this.turn(`given:${folded(given)}`, async () =>
      this.turn(`real:${folded(await withoutLinks(given))}`, task),
    )
  }

  private turn<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(task)
    const settled = (): void => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
    const tail: Promise<void> = result.then(settled, settled)
    this.tails.set(key, tail)
    return result
  }
}

const writes = new PathQueue()

/** Waits for the writes of the same file asked for before. */
export function inWriteTurn<T>(file: string, write: () => Promise<T>): Promise<T> {
  return writes.run(file, write)
}

/**
 * Writes a new file beside `file`, flushed to disk, and returns its path. It never opens a file or
 * link that is already there, and leaves nothing behind when it fails.
 */
export async function writeTemporary(
  file: string,
  contents: string,
  mode?: number,
): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = temporaryPath(file)
  const handle = await open(temporary, 'wx', mode)
  try {
    try {
      // The umask may have taken some of the mode away.
      if (mode !== undefined) await handle.chmod(mode)
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return temporary
}

/** Replaces `file` in its turn. Until `rename` succeeds, what was there stays as it is. */
export function replaceFile(
  file: string,
  contents: string,
  rename: (from: string, to: string) => Promise<void>,
  mode?: number,
): Promise<void> {
  return inWriteTurn(file, async () => {
    const temporary = await writeTemporary(file, contents, mode)
    try {
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  })
}
