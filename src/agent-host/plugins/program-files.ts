// What a plugin's program is made of on the disk: every file with its hash, whether it runs, and
// every link. One hash over that list is kept when the checked archive is unpacked, and the list
// is made again before each start, so what runs is what was checked.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readlink } from 'node:fs/promises'
import path from 'node:path'

export type ProgramFile =
  { path: string; sha256: string; size: number; runs: boolean } | { path: string; link: string }

export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** The hash over the list of a program's files, in whatever order they were found. */
export function programHash(files: readonly ProgramFile[]): string {
  const lines = files
    .map((file) => {
      // Some file systems write an accent another way than they were given it.
      const at = file.path.normalize('NFC')
      return JSON.stringify(
        'link' in file
          ? [at, 'link', file.link.normalize('NFC')]
          : [at, file.runs ? 'program' : 'file', file.size, file.sha256],
      )
    })
    .sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

/** The files under `root` as they are now. Anything but files, folders and links is refused. */
export async function listProgram(root: string, windows: boolean): Promise<ProgramFile[]> {
  const files: ProgramFile[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const relative = `${prefix}${entry.name}`
      if (entry.isSymbolicLink()) {
        files.push({ path: relative, link: (await readlink(full)).replaceAll('\\', '/') })
      } else if (entry.isDirectory()) {
        await walk(full, `${relative}/`)
      } else if (entry.isFile()) {
        const info = await lstat(full)
        files.push({
          path: relative,
          sha256: await hashFile(full),
          size: info.size,
          // Windows keeps no such bit, so there the archive's is not compared.
          runs: !windows && (info.mode & 0o111) !== 0,
        })
      } else {
        throw new Error(`${relative} is no file`)
      }
    }
  }
  await walk(root, '')
  return files
}
