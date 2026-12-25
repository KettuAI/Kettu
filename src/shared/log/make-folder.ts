// Creates a folder and the ones above it. Node.js's own recursive mkdir tries forever where a
// folder exists but takes no new one and says so with ENOENT, as Linux's /proc does.

import fs from 'node:fs'
import path from 'node:path'

export const PRIVATE_DIR_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600

/** The calls it makes, which a test replaces. */
export interface FolderCalls {
  mkdir(folder: string, options: { mode?: number }): Promise<unknown>
  stat(folder: string): Promise<{ isDirectory(): boolean }>
}

export interface FolderCallsSync {
  mkdirSync(folder: string, options: { mode?: number }): unknown
  statSync(folder: string): { isDirectory(): boolean }
}

/** The folder above, when it may be all that is missing. */
function missingParent(folder: string, error: unknown): string | null {
  const parent = path.dirname(folder)
  return (error as NodeJS.ErrnoException).code === 'ENOENT' && parent !== folder ? parent : null
}

export async function makeFolder(
  folder: string,
  mode?: number,
  calls: FolderCalls = fs.promises,
): Promise<void> {
  const make = async (): Promise<unknown> => {
    try {
      await calls.mkdir(folder, { mode })
      return null
    } catch (error) {
      const exists = await calls.stat(folder).then(
        (info) => info.isDirectory(),
        () => false,
      )
      return exists ? null : error
    }
  }
  let error = await make()
  const parent = error === null ? null : missingParent(folder, error)
  if (parent !== null) {
    await makeFolder(parent, mode, calls)
    error = await make()
  }
  if (error !== null) throw error
}

export function makeFolderSync(folder: string, mode?: number, calls: FolderCallsSync = fs): void {
  const make = (): unknown => {
    try {
      calls.mkdirSync(folder, { mode })
      return null
    } catch (error) {
      try {
        return calls.statSync(folder).isDirectory() ? null : error
      } catch {
        return error
      }
    }
  }
  let error = make()
  const parent = error === null ? null : missingParent(folder, error)
  if (parent !== null) {
    makeFolderSync(parent, mode, calls)
    error = make()
  }
  if (error !== null) throw error
}

/** Restricts an existing directory to 0700 on POSIX without following symbolic links. */
export async function tightenDir(folder: string): Promise<void> {
  if (process.platform === 'win32') return
  const info = await fs.promises.lstat(folder).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return
  if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
    await fs.promises.chmod(folder, PRIVATE_DIR_MODE).catch(() => undefined)
  }
}

/** Synchronous variant of `tightenDir` for exit flushes and early startup. */
export function tightenDirSync(folder: string): void {
  if (process.platform === 'win32') return
  const info = fs.lstatSync(folder, { throwIfNoEntry: false })
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return
  if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
    try {
      fs.chmodSync(folder, PRIVATE_DIR_MODE)
    } catch {
      // Ignore filesystems that reject chmod.
    }
  }
}

/** Restricts an existing regular file to 0600 on POSIX without following symbolic links. */
export async function tightenFile(file: string): Promise<void> {
  if (process.platform === 'win32') return
  const info = await fs.promises.lstat(file).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isFile()) return
  if ((info.mode & 0o777) !== PRIVATE_FILE_MODE) {
    await fs.promises.chmod(file, PRIVATE_FILE_MODE).catch(() => undefined)
  }
}

/**
 * Ensures `folder` exists and is 0700 on POSIX without altering parent folder permissions and
 * without following symbolic links. Missing parent directories are created with default mode so
 * shared roots such as `~/.local` and `~/.local/state` keep their standard permissions.
 */
export async function ensurePrivateFolder(folder: string): Promise<void> {
  const parent = path.dirname(folder)
  if (parent !== folder) await makeFolder(parent)
  const mode = process.platform === 'win32' ? undefined : PRIVATE_DIR_MODE
  try {
    await fs.promises.mkdir(folder, { mode })
  } catch (error) {
    const exists = await fs.promises.stat(folder).then(
      (info) => info.isDirectory(),
      () => false,
    )
    if (!exists) throw error
  }
  await tightenDir(folder)
}

/** Synchronous counterpart of `ensurePrivateFolder`. */
export function ensurePrivateFolderSync(folder: string): void {
  const parent = path.dirname(folder)
  if (parent !== folder) makeFolderSync(parent)
  const mode = process.platform === 'win32' ? undefined : PRIVATE_DIR_MODE
  try {
    fs.mkdirSync(folder, { mode })
  } catch (error) {
    let exists = false
    try {
      exists = fs.statSync(folder).isDirectory()
    } catch {
      // Directory does not exist; rethrow original mkdir error below.
    }
    if (!exists) throw error
  }
  tightenDirSync(folder)
}

/**
 * Restricts an owned directory tree to 0700 (directories) and 0600 (regular files) on POSIX
 * without following symbolic links.
 */
export async function tightenPrivateTree(root: string): Promise<void> {
  if (process.platform === 'win32') return
  const walk = async (dir: string): Promise<void> => {
    const info = await fs.promises.lstat(dir).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return
    if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
      await fs.promises.chmod(dir, PRIVATE_DIR_MODE).catch(() => undefined)
    }
    const names = await fs.promises.readdir(dir).catch(() => [] as string[])
    for (const name of names) {
      const target = path.join(dir, name)
      const entry = await fs.promises.lstat(target).catch(() => null)
      if (!entry || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walk(target)
      } else if (entry.isFile() && (entry.mode & 0o777) !== PRIVATE_FILE_MODE) {
        await fs.promises.chmod(target, PRIVATE_FILE_MODE).catch(() => undefined)
      }
    }
  }
  await walk(root)
}
