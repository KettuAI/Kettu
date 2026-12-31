// An unreadable Git inventory entry can leave both user data and live Marketplace items behind.
import { lstat } from 'node:fs/promises'
import { pluginItem } from '@shared/plugins'
import type { HostSettings } from '@shared/settings'
import type { PluginSettings, PluginsService } from './service'
import { rememberRemoval } from './install-undo'
import { hasGitPackage, type PluginRecord } from './store'

export async function gitRecovery(id: string, dir: string, settings: PluginSettings) {
  const folder = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  const owned = (item: { id: string }) => pluginItem(item.id)?.pluginId === id
  const skills = settings.skills.filter(owned)
  const servers = settings.servers.filter(owned)
  return folder || skills.length || servers.length ? { skills, servers } : undefined
}

export type GitRecovery = NonNullable<Awaited<ReturnType<typeof gitRecovery>>>

/** A script can register a formerly packaged item after the installation completes. */
export function keepRecoveredAccess(record: PluginRecord, prior: GitRecovery) {
  for (const kind of ['skills', 'servers'] as const) {
    for (const item of prior[kind]) {
      if (!record.kept[kind].includes(item.id)) rememberRemoval(record, kind, item.id, item)
    }
  }
}

/** Hold back orphaned Git items in the host only. The settings owner retains the user's choices. */
export class MissingGitPlugins {
  private readonly missing = new Set<string>()
  private original?: HostSettings

  async load(plugins: PluginsService, settings: HostSettings) {
    const { skills, mcp } = settings.marketplace
    const ids = new Set([...skills, ...mcp].map((item) => pluginItem(item.id)?.pluginId))
    for (const id of ids) {
      // If the package directory itself is unreadable, keep its orphaned tools off too.
      if (
        id &&
        !plugins.packageDirOf(id) &&
        (await hasGitPackage(plugins.folderOf(id)).catch(() => true))
      )
        this.missing.add(id)
    }
  }

  blocks(itemId: string): boolean {
    const owner = pluginItem(itemId)
    return owner !== null && this.missing.has(owner.pluginId)
  }

  protect(settings: HostSettings): HostSettings {
    if (!this.missing.size) return settings
    this.original = settings
    const off = <T extends { id: string }>(item: T) =>
      this.blocks(item.id) ? { ...item, on: false } : item
    const { marketplace } = settings
    return {
      ...settings,
      marketplace: {
        ...marketplace,
        skills: marketplace.skills.map(off),
        mcp: marketplace.mcp.map(off),
      },
    }
  }

  restored(plugins: PluginsService) {
    const before = this.missing.size
    for (const id of this.missing) if (plugins.packageDirOf(id)) this.missing.delete(id)
    if (this.missing.size === before) return
    const settings = this.original
    this.original = undefined
    return settings
  }
}
