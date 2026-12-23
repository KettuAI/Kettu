// The control sockets of system ssh carry the process of the host that opened them in their name, so
// that the next host finds the connections one that crashed or was killed left open.

import { chmod, lstat, mkdtemp, readdir } from 'node:fs/promises'
import path from 'node:path'

const NAME = /^s-p([0-9a-z]+)-/

/** Where a host that cannot use the shared directory makes a short folder of its own. */
export const FALLBACK_ROOT = '/tmp'
const FALLBACK_PREFIX = 'ks-'

export function controlSocketName(unique: string): string {
  return `s-p${process.pid.toString(36)}-${unique}`
}

export async function makeFallbackDir(root: string): Promise<string> {
  const dir = await mkdtemp(path.join(root, FALLBACK_PREFIX))
  await chmod(dir, 0o700).catch(() => {})
  return dir
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Whether the host that `name`, a control socket's, carries no longer runs. */
function isLeft(name: string): boolean {
  const pid = parseInt(NAME.exec(name)?.[1] ?? '', 36)
  return Number.isSafeInteger(pid) && pid > 0 && !isRunning(pid)
}

/** The sockets in `dir` whose host no longer runs; none in a directory someone else controls. */
export async function leftControlSockets(dir: string): Promise<string[]> {
  try {
    const info = await lstat(dir)
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return []
    const names = await readdir(dir)
    return names.filter(isLeft).map((name) => path.join(dir, name))
  } catch {
    return []
  }
}

/** The folders in `root` named as `makeFallbackDir` names them; none when it cannot be read. */
export async function fallbackDirs(root: string): Promise<string[]> {
  const names = await readdir(root).catch(() => [])
  return names
    .filter((name) => name.startsWith(FALLBACK_PREFIX))
    .map((name) => path.join(root, name))
}

/**
 * The sockets in a fallback folder, when it is this user's and holds only sockets of hosts that no
 * longer run. None otherwise, nor for an empty one, which a host may have just made.
 */
export async function leftFallbackSockets(dir: string): Promise<string[]> {
  try {
    const uid = process.getuid?.()
    const info = await lstat(dir)
    if (!info.isDirectory() || info.uid !== uid) return []
    const names = await readdir(dir)
    if (!names.every(isLeft)) return []
    const files = names.map((name) => path.join(dir, name))
    const infos = await Promise.all(files.map((file) => lstat(file)))
    return infos.every((file) => file.isSocket() && file.uid === uid) ? files : []
  } catch {
    return []
  }
}
