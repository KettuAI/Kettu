// Whether a path a reply names outside the project exists. Replies are untrusted, so the lookup
// reads no content, lists nothing, and follows no link to another computer.

import type { Stats } from 'node:fs'
import { lstat, readlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OutsidePathStat } from '@shared/files'
import type { Platform } from '@shared/platform'
import { isPlainLocalPath } from '@shared/reply-file-link'

const MAX_LINKS = 40

export interface OutsidePathDeps {
  homeDir?: () => string
  lstat?(file: string): Promise<Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile'>>
  readlink?(file: string): Promise<string>
}

/** A link's target in plain form: Windows stores a junction's with a `\\?\` or `\??\` prefix. */
function plainTarget(target: string, platform: Platform): string {
  return platform === 'win32' ? target.replace(/^\\(?:\\|\?)\?\\(?=[a-z]:\\)/i, '') : target
}

/**
 * The kind of the file or folder at `raw`, an absolute or `~/` path, and its path in the platform's
 * form; null when there is none, or when it is, or a link on the way leads to, a network or device
 * path. Each segment is looked up on its own, since one `stat` would follow such a link.
 */
export async function statOutsidePath(
  raw: string,
  platform: Platform,
  deps: OutsidePathDeps = {},
): Promise<OutsidePathStat | null> {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const look = deps.lstat ?? lstat
  const read = deps.readlink ?? readlink
  const segmentsOf = (value: string): string[] =>
    value.split(platform === 'win32' ? /[\\/]+/ : /\/+/).filter((s) => s !== '' && s !== '.')

  const home = /^~[\\/]/.test(raw) ? (deps.homeDir ?? os.homedir)() : null
  const written = home === null ? raw : `${home}${paths.sep}${raw.slice(2)}`
  if (!isPlainLocalPath(written, platform)) return null

  const { root } = paths.parse(written)
  const target = paths.join(root, ...segmentsOf(written.slice(root.length)))
  const pending = segmentsOf(target.slice(root.length))
  let current = paths.normalize(root)
  let kind: OutsidePathStat['kind'] | null = 'folder'
  let links = 0
  try {
    while (pending.length > 0) {
      const segment = pending.shift()!
      if (segment === '..') {
        current = paths.dirname(current)
        continue
      }
      const next = paths.join(current, segment)
      if (!isPlainLocalPath(next, platform)) return null
      const info = await look(next)
      if (!info.isSymbolicLink()) {
        current = next
        kind = info.isDirectory() ? 'folder' : info.isFile() ? 'file' : null
        continue
      }
      if (++links > MAX_LINKS) return null
      const leads = plainTarget(await read(next), platform)
      const leadsRoot = paths.parse(leads).root
      kind = 'folder'
      if (leadsRoot !== '') {
        const local =
          platform === 'win32' ? /^[a-z]:[\\/]$/i.test(leadsRoot) : !leads.startsWith('//')
        if (!local) return null
        current = leadsRoot
      }
      pending.unshift(...segmentsOf(leads.slice(leadsRoot.length)))
    }
  } catch {
    return null
  }
  return kind === null ? null : { kind, path: target }
}
