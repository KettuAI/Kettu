// The plugins the user's other computers have, as the encrypted sync of settings reads and applies
// them here. What a plugin keeps secret never leaves the computer, and a plugin loaded from a
// folder belongs to the computer that folder is on. The service runs these changes one at a time
// with its own, and stays the owner of the records.

import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { isAgentId, type AgentId } from '@shared/agents'
import {
  withLocalAgents,
  type HostSyncInstalledPlugin,
  type HostSyncPluginItem,
} from '@shared/config-sync-bridge'
import { isPluginNoticeKind, type PluginNoticeKind } from '@shared/plugin-channels'
import { settingTravels } from '@shared/plugin-settings'
import { checkSetting, type InstalledKettuPlugin, type PluginSource } from '@shared/plugins'
import { logText } from '../localized-error'
import { isNativeBinaryPackagePath } from './access'
import type { PluginPackage } from './package'
import { ProgramNeeded } from './program-shelf'
import type { PluginsDeps } from './service'
import { keepValue } from './setting-targets'
import type { PluginRecord, PluginsFile } from './store'

/** 递归检测插件解包目录是否包含原生二进制文件（跳过符号链接）。 */
async function packageDirHasNativeBinary(dir: string, depth = 0): Promise<boolean> {
  if (depth > 12) return false
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (await packageDirHasNativeBinary(full, depth + 1)) return true
      continue
    }
    if (!entry.isFile()) continue
    const info = await lstat(full).catch(() => null)
    if (!info?.isFile()) continue
    if (isNativeBinaryPackagePath(entry.name)) return true
  }
  return false
}

/** 计算与主进程 `provider.ts` 对齐的非开发插件稳定同步标识。 */
function stablePluginSyncId(source: PluginSource): string | null {
  if (source.kind === 'local' || source.kind === 'git') return null
  if (source.kind === 'kettu') return `kettu:${source.id}`
  try {
    const parsed = new URL(source.url)
    parsed.username = ''
    parsed.password = ''
    return `github:${parsed.toString()}`
  } catch {
    return `github:${source.url}`
  }
}

export interface PluginSyncResult {
  status: 'installed' | 'updated' | 'skipped'
  warning?: string
}

/** What this needs of the service; each change runs inside the service's queue. */
export interface PluginSyncHost<Fetched extends { pkg: PluginPackage }> {
  load(): Promise<PluginsFile>
  installed(record: PluginRecord): InstalledKettuPlugin
  packageDir(record: PluginRecord): string
  /** The id a source's plugin has on this computer. */
  idOf(source: PluginSource): string
  fetch(source: PluginSource): Promise<Fetched>
  put(id: string, source: PluginSource, fetched: Fetched): Promise<PluginRecord>
  setEnabled(record: PluginRecord, enabled: boolean): Promise<boolean>
  uninstall(id: string): Promise<void>
  /** Keeps a changed record, and tells its script of the settings that changed. */
  changed(record: PluginRecord, settings: readonly string[]): Promise<void>
}

export function localOnlyPlugin(record: PluginRecord): boolean {
  return record.development || record.source.kind === 'local' || record.source.kind === 'git'
}

export class PluginSync<Fetched extends { pkg: PluginPackage }> {
  constructor(
    private readonly deps: Pick<PluginsDeps, 'log' | 'count'>,
    private readonly host: PluginSyncHost<Fetched>,
  ) {}

  /** 导出供配置 E2EE 云同步使用的已安装插件快照，并附带原生能力/原生二进制/本地命令特征标记。 */
  async list(localOnly?: string[]): Promise<HostSyncInstalledPlugin[]> {
    const file = await this.host.load()
    if (file.incomplete)
      throw new Error('The installed plugin inventory could not be read completely')
    for (const id of file.removedLocalIds ?? []) if (!file.plugins[id]) localOnly?.push(id)
    const records = Object.values(file.plugins).sort((a, b) =>
      a.contents.title.localeCompare(b.contents.title),
    )
    const out: HostSyncInstalledPlugin[] = []
    for (const record of records) {
      if (localOnlyPlugin(record)) localOnly?.push(record.id)
      if (record.source.kind === 'git') continue
      // A recall is this host's own to act on, so what syncs is what the user chose.
      const enabled = record.recall?.wasEnabled ?? record.enabled
      // What a script added here comes back from the script, not from another computer.
      const base = { ...this.host.installed(record), enabled }
      delete base.added
      if (record.development || record.source.kind === 'local') {
        out.push(base)
        continue
      }
      const hasNative = record.contents.native === true
      const hasStdio = record.contents.servers.some((server) => server.type === 'stdio')
      const hasNativeBinary =
        hasNative || hasStdio || (await packageDirHasNativeBinary(this.host.packageDir(record)))
      out.push(hasNativeBinary ? { ...base, hasNativeBinary: true } : base)
    }
    return out
  }

  /**
   * 应用来自云同步的便携插件条目（已通过主进程 S6 门禁校验）：
   * - 已有非开发插件：仅合并更新非密钥设置、`toolAgents`、`channelKinds` 与启停态，严禁覆盖或清空本机密钥；
   * - 远端新增插件：按 `source` 走既有插件下载与安全校验管线安装，并校验能力未超出已审批范围后恢复非密钥设置；
   * - 任何单插件下载/安装失败均捕获为清晰告警，绝不阻断其余同步项。
   */
  async upsert(item: HostSyncPluginItem): Promise<PluginSyncResult> {
    const source = item.source
    if (!source || (source.kind !== 'kettu' && source.kind !== 'github')) {
      return {
        status: 'skipped',
        warning: `Skipped plugin sync item with unsupported source: ${item.id}`,
      }
    }
    const file = await this.host.load()
    const targetId = this.host.idOf(source)
    let record =
      file.plugins[targetId] ??
      Object.values(file.plugins).find(
        (candidate) =>
          !candidate.development &&
          candidate.source.kind !== 'local' &&
          stablePluginSyncId(candidate.source) === item.id,
      )

    if (record) {
      if (record.development || record.source.kind === 'local') {
        return {
          status: 'skipped',
          warning: `Skipped local development plugin during sync: ${record.id}`,
        }
      }
      await this.take(record, item)
      return { status: 'updated' }
    }

    // 远端新增插件：通过既有下载与包安全检查管线拉取并安装
    let fetched: Fetched
    try {
      fetched = await this.host.fetch(source)
    } catch (error) {
      const message = `Failed to download synced plugin ${item.id}: ${logText(error)}`
      this.deps.log('warn', message)
      return { status: 'skipped', warning: message }
    }

    // 纵深防线：核对实际下载包的能力未超出 S6 审批清单，防范远端包能力膨胀绕过门禁
    const actualHasScript = fetched.pkg.contents.script !== null
    const actualHasNative =
      fetched.pkg.contents.native === true ||
      fetched.pkg.contents.servers.some((server) => server.type === 'stdio') ||
      fetched.pkg.files.some((entry) => isNativeBinaryPackagePath(entry.path))
    const approvedPerms = new Set(item.permissions ?? [])
    const extraPerms = fetched.pkg.contents.permissions.filter((perm) => !approvedPerms.has(perm))
    if (
      (actualHasScript && !item.hasScript) ||
      (actualHasNative && !item.hasNativeBinary) ||
      extraPerms.length > 0
    ) {
      const message = `Refused to install synced plugin ${item.id}: package capabilities exceed approved manifest`
      this.deps.log('warn', message)
      return { status: 'skipped', warning: message }
    }

    try {
      record = await this.host.put(targetId, source, fetched)
      if (source.kind === 'kettu' && record.revision) {
        this.deps.count?.(source.id, record.revision, 'install')
      }
    } catch (error) {
      if (error instanceof ProgramNeeded) throw error
      const message = `Failed to install synced plugin ${item.id}: ${logText(error)}`
      this.deps.log('warn', message)
      return { status: 'skipped', warning: message }
    }

    await this.take(record, item)
    return { status: 'installed' }
  }

  /**
   * 同步卸载远端已删除的非本地开发插件；绝不误删本地开发目录插件。
   */
  async remove(stableId: string): Promise<{ removed: boolean; warning?: string }> {
    const file = await this.host.load()
    const target = Object.values(file.plugins).find(
      (candidate) =>
        !candidate.development &&
        candidate.source.kind !== 'local' &&
        stablePluginSyncId(candidate.source) === stableId,
    )
    if (!target) return { removed: false }
    try {
      await this.host.uninstall(target.id)
      return { removed: true }
    } catch (error) {
      const message = `Failed to uninstall synced plugin ${stableId}: ${logText(error)}`
      this.deps.log('warn', message)
      return { removed: false, warning: message }
    }
  }

  /** Takes what the user chose for the plugin on another computer. */
  private async take(record: PluginRecord, item: HostSyncPluginItem): Promise<void> {
    const merged = this.merge(record, item)
    const switched = await this.host.setEnabled(record, Boolean(item.enabled))
    if (merged.changed || switched) await this.host.changed(record, merged.settingKeys)
  }

  /**
   * 合并便携插件中的非密钥设置、`toolAgents` 与 `channelKinds`，绝不触碰任何 `secret` 设置或密钥库。
   */
  private merge(
    record: PluginRecord,
    item: HostSyncPluginItem,
  ): { changed: boolean; settingKeys: string[] } {
    const settingKeys: string[] = []
    let metaChanged = false

    for (const [key, rawValue] of Object.entries(item.values ?? {})) {
      const setting = record.contents.settings.find((decl) => decl.key === key)
      // 严禁写入或清空任何 secret 声明项
      if (!setting || !settingTravels(setting.type)) continue
      const checked = checkSetting(setting, rawValue)
      if ('error' in checked) continue
      if (keepValue(record, setting, checked.value)) settingKeys.push(key)
    }

    if (item.toolAgents !== undefined) {
      const nextAgents: 'all' | AgentId[] =
        item.toolAgents === 'all'
          ? 'all'
          : withLocalAgents(
              [...new Set(item.toolAgents.filter((id) => isAgentId(id)))],
              record.toolAgents,
            )
      if (JSON.stringify(nextAgents) !== JSON.stringify(record.toolAgents)) {
        record.toolAgents = nextAgents
        metaChanged = true
      }
    }

    if (item.channelKinds !== undefined) {
      const declaredChannels = new Set((record.contents.channels ?? []).map((ch) => ch.id))
      const nextChannelKinds: Record<string, PluginNoticeKind[]> = {}
      for (const [channelId, rawKinds] of Object.entries(item.channelKinds)) {
        if (!declaredChannels.has(channelId) || !Array.isArray(rawKinds)) continue
        const kinds = [...new Set(rawKinds.filter(isPluginNoticeKind))]
        if (kinds.length > 0) nextChannelKinds[channelId] = kinds
      }
      if (JSON.stringify(nextChannelKinds) !== JSON.stringify(record.channelKinds)) {
        record.channelKinds = nextChannelKinds
        metaChanged = true
      }
    }

    return {
      changed: settingKeys.length > 0 || metaChanged,
      settingKeys,
    }
  }
}
