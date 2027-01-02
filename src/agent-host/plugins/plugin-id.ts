// The id of an installed plugin, which follows from where it came from.

import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { gitPluginKey } from '@shared/plugin-git'
import type { PluginSource } from '@shared/plugins'
import { githubSource } from '../marketplace/tarball'
import { pathKey } from '../paths'
import type { PluginRecord } from './store'

/** A reinstall of the same commit gets its own directory; a rollback advances updatedAt. */
export function installRevision(record: PluginRecord): string {
  return `${record.dir}:${record.updatedAt}`
}

function sourceKey(source: PluginSource, platform: Platform): string {
  if (source.kind === 'git') return gitPluginKey(source)
  if (source.kind === 'local') {
    // A new .zip of a plugin updates it, wherever that file is and whatever its name.
    if (source.zip !== undefined) return `zip:${source.zip}`
    const resolved = (platform === 'win32' ? path.win32 : path.posix).resolve(source.path)
    return `local:${pathKey(resolved, platform)}`
  }
  if (source.kind === 'kettu') return `kettu:${source.id}`
  const github = githubSource(source.url)
  return github
    ? `github:${github.owner}/${github.repo}/${github.path}`.toLowerCase()
    : `github:${source.url}`
}

export function pluginId(
  source: PluginSource,
  platform: Platform = process.platform as Platform,
): string {
  return `p${createHash('sha256').update(sourceKey(source, platform)).digest('hex').slice(0, 12)}`
}
