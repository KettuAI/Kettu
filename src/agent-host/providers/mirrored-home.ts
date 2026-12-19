// A mirrored folder stands in for a harness's own while it runs on a model API of the user's: a
// real folder whose entries are links to the user's, so its sign-in, sessions and settings stay in
// reach, except for the files Kettu writes fresh (an overlay of its own, which carries the
// endpoint) and the files kept out, such as a sign-in that signing out or switching the account
// would clear, which a link would pass on to the user's. What the harness saves through a link is
// what it would save in its own folder, its sessions and history; a file that is an overlay or is
// kept out never reaches the user's.

import type { Stats } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { snapshotSqliteDatabase, type SqliteMirrorEntry } from './sqlite-mirror'

export type { SqliteMirrorEntry } from './sqlite-mirror'

export type SymlinkFn = (
  target: string,
  linkPath: string,
  type?: 'dir' | 'file' | 'junction',
) => Promise<void>

const NONE: ReadonlySet<string> = new Set()

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

export async function unlinkIfSymlink(target: string): Promise<void> {
  try {
    if ((await lstat(target)).isSymbolicLink()) await unlink(target)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
}

/** The names in a folder, none when it is not there. */
export async function readEntries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    throw error
  }
}

/**
 * Makes `to` a link to `from`, or leaves it as it is when it already is one. A link to what the
 * user has since removed goes. On Windows, which lets only some users link a file, a copy stands
 * in, and `alwaysRefresh` names the files whose copy follows the user's on every start.
 */
export async function linkEntry(
  from: string,
  to: string,
  platform: NodeJS.Platform,
  createSymlink: SymlinkFn,
  alwaysRefresh: ReadonlySet<string> = NONE,
): Promise<void> {
  let fromInfo
  try {
    fromInfo = await stat(from)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ELOOP') {
      await unlinkIfSymlink(to)
      return
    }
    throw error
  }
  const isDir = fromInfo.isDirectory()
  try {
    const existing = await lstat(to)
    if (!existing.isSymbolicLink()) {
      // On Windows without symlink permission we fall back to copying files; keep copied files
      // synchronized on subsequent starts when the user's file changed.
      if (
        platform === 'win32' &&
        !isDir &&
        existing.isFile() &&
        (alwaysRefresh.has(path.basename(from)) || fromInfo.mtimeMs > existing.mtimeMs)
      ) {
        await copyFile(from, to)
      }
      // Something the harness made here before the user had one is its own; it is left alone.
      return
    }
    if ((await readlink(to)) === from) return
    await unlink(to)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
  try {
    await createSymlink(from, to, platform === 'win32' ? (isDir ? 'junction' : 'file') : undefined)
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return
    // Windows lets only some users link a file; a copy still carries it for this start.
    if (platform === 'win32' && !isDir && errorCode(error) === 'EPERM') {
      await copyFile(from, to)
      return
    }
    throw error
  }
}

export interface MirrorOptions {
  platform?: NodeJS.Platform
  createSymlink?: SymlinkFn
  /**
   * The files written fresh, by path relative to the folder with `/` between names. A function
   * is given the user's own file, or null when it has none, and returns the text to write, for a
   * settings file that carries the user's keys along with the endpoint.
   */
  overlay: Readonly<Record<string, string | ((current: string | null) => string)>>
  /** What the mirror leaves out, by path relative to the folder with `/` between names. */
  keepOut?: readonly string[]
  /**
   * Folders of the mirror, by path relative to it (`''` for the mirror itself), that link only the
   * entries named here, so that a file the harness adds to the user's folder later, such as a
   * sign-in, is never reached through the mirror. Such a folder is a real one, not a link.
   */
  onlyIn?: Readonly<Record<string, readonly string[]>>
  /**
   * Folders under `source`, by path relative to it with `/` between names, created in `source`
   * before linking so that a first run against a new or empty user folder still links them
   * instead of writing persistent data into the disposable mirror.
   */
  ensureDirs?: readonly string[]
  /**
   * SQLite databases under `source`, by path relative to it with `/` between names, that are
   * snapshotted consistently through SQLite (including active WAL frames) into `target` instead of
   * being symlinked or raw-copied. Their `-wal`, `-shm` and `-journal` sidecars are also kept out
   * of linking.
   */
  sqliteFiles?: readonly string[]
  /**
   * Folder outside `target` where immutable baseline snapshots of `sqliteFiles` are saved so that
   * changes written during the run can be diff-merged back into `source`.
   */
  sqliteBaselineDir?: string
}

/** A path as its names, or null when it names something outside its folder. */
function names(relative: string): string[] | null {
  const parts = relative.split('/')
  if (relative === '' || parts.some((part) => part === '' || part === '.' || part === '..')) {
    return null
  }
  return parts
}

async function currentText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') {
      return null
    }
    throw error
  }
}

/**
 * Makes `target`, a new folder, a mirror of the user's folder `source`, which need not exist. Only
 * the folders on the way to an overlay or kept-out file are real; every other entry is a link.
 */
export async function mirrorFolder(
  source: string,
  target: string,
  options: MirrorOptions,
): Promise<SqliteMirrorEntry[]> {
  const platform = options.platform ?? process.platform
  const createSymlink = options.createSymlink ?? symlink
  const relation = path.relative(path.resolve(source), path.resolve(target))
  if (relation === '' || (relation.split(path.sep)[0] !== '..' && !path.isAbsolute(relation))) {
    throw new Error('A mirrored folder must lie outside the folder it mirrors')
  }

  const overlaid = new Set<string>()
  const left = new Set<string>(options.keepOut ?? [])
  const real = new Set<string>()
  for (const relative of [...Object.keys(options.overlay), ...left]) {
    const parts = names(relative)
    if (!parts) throw new Error(`Mirrored folder path is not allowed: ${relative}`)
    for (let end = 1; end < parts.length; end++) real.add(parts.slice(0, end).join('/'))
  }
  for (const relative of Object.keys(options.overlay)) overlaid.add(relative)
  for (const folder of Object.keys(options.onlyIn ?? {})) {
    if (folder === '') continue
    const parts = names(folder)
    if (!parts) throw new Error(`Mirrored folder path is not allowed: ${folder}`)
    for (let end = 1; end <= parts.length; end++) real.add(parts.slice(0, end).join('/'))
  }
  const ensuredDirs: string[][] = []
  for (const relative of options.ensureDirs ?? []) {
    const parts = names(relative)
    if (!parts) throw new Error(`Mirrored folder path is not allowed: ${relative}`)
    ensuredDirs.push(parts)
  }
  const sqliteEntries: Array<{ relative: string; parts: string[] }> = []
  for (const relative of options.sqliteFiles ?? []) {
    const parts = names(relative)
    if (!parts) throw new Error(`Mirrored folder path is not allowed: ${relative}`)
    for (let end = 1; end < parts.length; end++) real.add(parts.slice(0, end).join('/'))
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      left.add(`${relative}${suffix}`)
    }
    sqliteEntries.push({ relative, parts })
  }

  for (const parts of ensuredDirs) {
    await mkdir(path.join(source, ...parts), { recursive: true, mode: 0o700 })
  }

  const build = async (relative: string): Promise<void> => {
    const from = relative === '' ? source : path.join(source, ...relative.split('/'))
    const to = relative === '' ? target : path.join(target, ...relative.split('/'))
    await mkdir(to, { recursive: true, mode: 0o700 })
    const only = options.onlyIn?.[relative]
    for (const name of await readEntries(from)) {
      if (only && !only.includes(name)) continue
      const entry = relative === '' ? name : `${relative}/${name}`
      if (left.has(entry) || overlaid.has(entry)) continue
      if (real.has(entry)) {
        // A folder on the way to a file of ours is made again here, and its other entries linked.
        const info = await stat(path.join(from, name)).catch(() => null)
        if (info?.isDirectory()) await build(entry)
        continue
      }
      await linkEntry(path.join(from, name), path.join(to, name), platform, createSymlink)
    }
  }
  await build('')

  for (const [relative, content] of Object.entries(options.overlay)) {
    const file = path.join(target, ...relative.split('/'))
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const text =
      typeof content === 'function'
        ? content(await currentText(path.join(source, ...relative.split('/'))))
        : content
    // Never through a link: the mode and `wx` keep it a file of this folder.
    await writeFile(file, text, { mode: 0o600, flag: 'wx' })
  }

  const sqliteMirrors: SqliteMirrorEntry[] = []
  for (const [index, entry] of sqliteEntries.entries()) {
    const sourceFile = path.join(source, ...entry.parts)
    const targetFile = path.join(target, ...entry.parts)
    await mkdir(path.dirname(targetFile), { recursive: true, mode: 0o700 })
    const baselineFile = options.sqliteBaselineDir
      ? path.join(options.sqliteBaselineDir, `${index}-${path.basename(targetFile)}`)
      : undefined
    const snapshotted = await snapshotSqliteDatabase(sourceFile, targetFile, baselineFile)
    sqliteMirrors.push({
      source: sourceFile,
      target: targetFile,
      baseline: snapshotted && baselineFile ? baselineFile : null,
    })
  }
  return sqliteMirrors
}

export interface RemoveLinksOps {
  readdir?: (dir: string) => Promise<string[]>
  lstat?: (entry: string) => Promise<Pick<Stats, 'isSymbolicLink' | 'isDirectory'>>
  unlink?: (entry: string) => Promise<void>
  rmdir?: (entry: string) => Promise<void>
}

/**
 * Removes every link in a mirror, leaving its own folders and files, so that deleting the rest
 * never walks into the user's folder through one. Errors on individual entries are isolated so
 * one locked or vanished entry never stops the remaining links from being unlinked.
 */
export async function removeLinks(folder: string, ops: RemoveLinksOps = {}): Promise<void> {
  const list = ops.readdir ?? readEntries
  const statEntry = ops.lstat ?? lstat
  const unlinkEntry = ops.unlink ?? unlink
  const rmdirEntry = ops.rmdir ?? rmdir
  let names: string[]
  try {
    names = await list(folder)
  } catch {
    return
  }
  for (const name of names) {
    const entry = path.join(folder, name)
    let info: Pick<Stats, 'isSymbolicLink' | 'isDirectory'>
    try {
      info = await statEntry(entry)
    } catch {
      continue
    }
    if (info.isSymbolicLink()) {
      await unlinkEntry(entry).catch(async (error: unknown) => {
        const code = errorCode(error)
        // On Windows, NTFS directory junctions and directory symlinks are removed with rmdir.
        if (code === 'EPERM' || code === 'EISDIR') {
          await rmdirEntry(entry).catch(() => {})
        }
      })
    } else if (info.isDirectory()) {
      await removeLinks(entry, ops)
    }
  }
}
