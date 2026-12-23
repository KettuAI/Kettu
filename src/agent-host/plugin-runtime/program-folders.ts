// The folders that hold the named pipes of an opened app, in the system's temporary folder. The
// names are needed only until the app has its ends open. What a host that was killed left behind
// is cleared by a later one.

import { lstat, mkdtemp, readdir, rm, rmdir, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runTool } from '../process-tree'

const PREFIX = 'kettu-program-'
/** `mkdtemp` ends the name with six characters of its own. */
const NAME = /^kettu-program-[A-Za-z0-9]{6}$/
export const PIPE_NAMES = ['in', 'out', 'err'] as const

const LSOF = '/usr/sbin/lsof'
const TOOL_MS = 10_000
/** Whoever makes a folder has its pipes open well before this. */
const MIN_AGE_MS = 60_000
/** Long enough after the start that whatever an earlier host left is old enough by then. */
const CLEAR_AFTER_MS = 90_000
/** How often an app is asked whether it has its ends, each time after twice the wait. */
const LOOKS = 9
const LOOK_MS = 60

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const makeProgramFolder = (): Promise<string> => mkdtemp(path.join(os.tmpdir(), PREFIX))

export const removeProgramFolder = (folder: string): Promise<void> =>
  rm(folder, { recursive: true, force: true }).catch(() => {})

/** The named pipes in `lsof -F ftin`, by their inode; their names go once they are removed. */
export function openPipes(listed: string): Set<string> {
  const found = new Set<string>()
  let pipe = false
  for (const line of listed.split('\n')) {
    if (line.startsWith('f')) pipe = false
    else if (line.startsWith('t')) pipe = line === 'tFIFO'
    else if (line.startsWith('i') && pipe) found.add(line.slice(1))
  }
  return found
}

const inodeOf = async (file: string): Promise<string> =>
  String((await lstat(file, { bigint: true })).ino)

/**
 * Removes the folder once the app has all three pipes as its input, output and errors. One that
 * never shows them keeps its folder until whoever opened it lets go of it.
 */
export async function removeOnceOpen(folder: string, pid: number): Promise<void> {
  try {
    const pipes = await Promise.all(PIPE_NAMES.map((name) => inodeOf(path.join(folder, name))))
    for (let look = 0; look < LOOKS; look++) {
      if (look > 0) await delay(LOOK_MS * 2 ** (look - 1))
      const args = ['-w', '-n', '-P', '-a', '-d', '0,1,2', '-p', String(pid), '-F', 'fti']
      const open = openPipes(await runTool(LSOF, args, TOOL_MS).catch(() => ''))
      if (pipes.every((pipe) => open.has(pipe))) return await removeProgramFolder(folder)
    }
  } catch {
    // It is gone already.
  }
}

/** The pipes the user's processes have open, by inode; null when that cannot be told. */
async function pipesInUse(uid: number): Promise<Set<string> | null> {
  const args = ['-w', '-n', '-P', '-a', '-u', String(uid), '-d', '^txt,^mem,^cwd', '-F', 'fti']
  const listed = await runTool(LSOF, args, TOOL_MS).catch(() => '')
  // A list without this process is no list of them all.
  return listed.split('\n').includes(`p${process.pid}`) ? openPipes(listed) : null
}

/**
 * The pipes of a folder that is surely one of these and no longer being made: a folder of the
 * user's, for nobody else, with nothing in it but the user's named pipes. Null for any other.
 */
async function pipesOfLeftFolder(
  folder: string,
  uid: number,
  now: number,
): Promise<{ file: string; inode: string }[] | null> {
  const own = await lstat(folder)
  // `lstat` tells a link from the folder it leads to.
  if (!own.isDirectory() || own.uid !== uid || (own.mode & 0o077) !== 0) return null
  if (now - Math.max(own.mtimeMs, own.ctimeMs) < MIN_AGE_MS) return null
  const pipes: { file: string; inode: string }[] = []
  for (const name of await readdir(folder)) {
    if (!(PIPE_NAMES as readonly string[]).includes(name)) return null
    const file = path.join(folder, name)
    const pipe = await lstat(file, { bigint: true })
    if (!pipe.isFIFO() || pipe.uid !== BigInt(uid)) return null
    pipes.push({ file, inode: String(pipe.ino) })
  }
  return pipes
}

export interface ClearOptions {
  dir: string
  uid: number
  now?: number
  inUse?: (uid: number) => Promise<Set<string> | null>
}

/** Removes the folders earlier hosts left in `dir`, less those a running program still uses. */
export async function clearLeftFolders({
  dir,
  uid,
  now = Date.now(),
  inUse = pipesInUse,
}: ClearOptions): Promise<void> {
  const names = (await readdir(dir).catch(() => [])).filter((name) => NAME.test(name))
  const left: { folder: string; pipes: { file: string; inode: string }[] }[] = []
  for (const name of names) {
    const folder = path.join(dir, name)
    const pipes = await pipesOfLeftFolder(folder, uid, now).catch(() => null)
    if (pipes) left.push({ folder, pipes })
  }
  if (left.length === 0) return
  const open = await inUse(uid)
  if (!open) return
  for (const { folder, pipes } of left) {
    if (pipes.some(({ inode }) => open.has(inode))) continue
    try {
      for (const { file } of pipes) await unlink(file)
      // Takes only an empty folder, so nothing that came meanwhile goes with it.
      await rmdir(folder)
    } catch {
      // Another host clears them as well.
    }
  }
}

/** Clears what earlier hosts left, a while after this one started; only macOS has any. */
export function clearLeftFoldersLater(): void {
  const uid = process.getuid?.()
  if (process.platform !== 'darwin' || uid === undefined) return
  setTimeout(() => void clearLeftFolders({ dir: os.tmpdir(), uid }), CLEAR_AFTER_MS).unref()
}
