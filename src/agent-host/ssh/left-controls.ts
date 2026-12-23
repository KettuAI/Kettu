// The control sockets of system ssh carry the process of the host that opened them in their name, so
// that the next host finds the connections one that crashed or was killed left open.

import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'

const NAME = /^s-p([0-9a-z]+)-/

export function controlSocketName(unique: string): string {
  return `s-p${process.pid.toString(36)}-${unique}`
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** The sockets in `dir` whose host no longer runs; none in a directory someone else controls. */
export async function leftControlSockets(dir: string): Promise<string[]> {
  try {
    const info = await lstat(dir)
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return []
    const names = await readdir(dir)
    return names.flatMap((name) => {
      const pid = parseInt(NAME.exec(name)?.[1] ?? '', 36)
      return Number.isSafeInteger(pid) && pid > 0 && !isRunning(pid) ? [path.join(dir, name)] : []
    })
  } catch {
    return []
  }
}
