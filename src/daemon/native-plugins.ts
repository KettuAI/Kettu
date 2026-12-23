// 无头守护进程（Daemon）侧的 Tier 3 原生插件运行时封装：
// 直接复用与桌面端一致的无 GUI 核心 `NativePluginRuntime`，强制启用 `headlessOnly: true`，
// 自动过滤 `headless !== true` 的桌面专属插件（如 Dynamic Island），
// 并在 Linux / macOS 守护进程上支持无头原生插件的验签拉取、安装、启停、重启、回滚、卸载与 3 次/分钟崩溃熔断。

import path from 'node:path'
import type {
  NativePluginId,
  NativePluginInstallProgress,
  NativePluginManifestEntry,
  NativePluginRecord,
  NativePluginsSnapshot,
  SignedReleaseManifest,
} from '@shared/native-plugins'
import type { PluginRecallList } from '@shared/plugin-recalls'
import type { ProxySettings, SettingsFile } from '@shared/settings'
import { createLogger } from '../main/log'
import {
  NativePluginRuntime,
  type NativePluginDataSocketProvisioner,
  type NativePluginDriver,
  type NativePluginLogger,
  type NativeProcessSpawner,
} from '../main/native-plugins/host'
import type { DownloadRouteOptions, NativePluginFetcher } from '../main/native-plugins/manifest'
import type { SourceChoice } from '../main/update-sources'
import { ownRelayBypassUrls, proxiedFetch } from './proxy'

/** 无头守护进程数据目录下存放 Tier 3 受管原生插件与 registry.json 的子目录名。 */
export const DAEMON_NATIVE_PLUGINS_DIR = 'native-plugins'

/** 无头原生插件宿主依赖的最小设置读接口（与 `SettingsStore` 兼容）。 */
export interface DaemonNativePluginsSettings {
  get(): {
    cloud: { enabled: boolean }
    updates: { source: SourceChoice }
    proxy: ProxySettings
    remote?: Partial<
      Pick<SettingsFile['remote'], 'ownRelayEnabled' | 'ownRelay' | 'ownRelays' | 'relayOrder'>
    >
  }
}

export interface DaemonNativePluginsOptions {
  /** 守护进程数据根目录（受管二进制与 `registry.json` 保存在 `<dataPath>/native-plugins`）。 */
  dataPath: string
  /** 当前守护进程版本号（用于清单版本匹配与请求头）。 */
  version: string
  /** 守护进程设置源；省略时需通过 `route` 直接提供下载线路。 */
  settings?: DaemonNativePluginsSettings
  /** 守护进程环境变量，用于代理请求解析（绝不传递给原生插件子进程）。 */
  env?: NodeJS.ProcessEnv
  /** 显式覆盖下载线路配置（便于测试或自定义路由）。 */
  route?: () => DownloadRouteOptions
  platform?: NodeJS.Platform
  arch?: string
  keys?: readonly string[]
  fetcher?: NativePluginFetcher
  initialCatalog?: readonly NativePluginManifestEntry[]
  spawnProcess?: NativeProcessSpawner
  socketDir?: string
  provisionDataSocket?: NativePluginDataSocketProvisioner
  log?: NativePluginLogger
  now?: () => number
  onChanged?: (snapshot: NativePluginsSnapshot) => void
  /** The latest recalls of malicious plugins, or the last ones after a moment. */
  recalls?: () => Promise<PluginRecallList | null>
  /** The list this computer kept, which is read before the first component starts. */
  keptRecalls?: () => Promise<PluginRecallList | null>
  guardRestartDelayMs?: number
  guardQuitWaitMs?: number
}

/**
 * 守护进程无头 Tier 3 原生插件宿主：
 * 始终以 `headlessOnly: true` 运行，共享与桌面端完全一致的 Ed25519 验签、SHA-256 校验、
 * 版本回滚、净化环境变量、受限 stdio JSON 帧与 3 次/分钟崩溃自动熔断机制。
 */
export class DaemonNativePlugins {
  private readonly runtime: NativePluginRuntime

  constructor(options: DaemonNativePluginsOptions) {
    const baseDir = path.join(options.dataPath, DAEMON_NATIVE_PLUGINS_DIR)
    const route =
      options.route ??
      (() => {
        const current = options.settings?.get()
        return {
          downloadSource: current?.updates.source ?? 'auto',
          cloudEnabled: current?.cloud.enabled ?? true,
        }
      })

    const fetcher: NativePluginFetcher | undefined =
      options.fetcher ??
      (options.settings
        ? (() => {
            const fetchWithProxy = proxiedFetch(
              () => options.settings!.get().proxy,
              options.env ?? process.env,
              () => ownRelayBypassUrls(options.settings!.get()),
            )
            return (url, init) => fetchWithProxy(url, init ?? {})
          })()
        : undefined)

    this.runtime = new NativePluginRuntime({
      baseDir,
      appVersion: options.version,
      platform: options.platform,
      arch: options.arch,
      headlessOnly: true,
      route,
      keys: options.keys,
      fetcher,
      initialCatalog: options.initialCatalog,
      spawnProcess: options.spawnProcess,
      socketDir: options.socketDir,
      provisionDataSocket: options.provisionDataSocket,
      log: options.log ?? createLogger('native-plugins'),
      now: options.now,
      onChanged: options.onChanged,
      recalls: options.recalls,
      keptRecalls: options.keptRecalls,
      guardRestartDelayMs: options.guardRestartDelayMs,
      guardQuitWaitMs: options.guardQuitWaitMs,
    })
  }

  /** 初始化受管注册表并拉起已安装且启用的无头原生插件（自动忽略任何桌面专属条目）。 */
  init(): Promise<void> {
    return this.runtime.init()
  }

  /** 订阅插件列表、安装进度与运行态变更。 */
  onChanged(listener: (snapshot: NativePluginsSnapshot) => void): () => void {
    return this.runtime.onChanged(listener)
  }

  /** 注册或更新一条目录项（非 `headless: true` 的条目在列出与安装时会被自动屏蔽）。 */
  registerEntry(entry: NativePluginManifestEntry, options?: { signed?: boolean }): void {
    this.runtime.registerEntry(entry, options)
  }

  /** Lets a component be started by its own owner instead of the generic process guard. */
  registerDriver(driver: NativePluginDriver): void {
    this.runtime.registerDriver(driver)
  }

  /** 批量应用经 Ed25519 验签通过的发版清单。 */
  applySignedManifest(manifest: SignedReleaseManifest): void {
    this.runtime.applySignedManifest(manifest)
  }

  /** 拉取并验签当前版本发版清单。 */
  refreshManifest(signal?: AbortSignal): Promise<SignedReleaseManifest> {
    return this.runtime.refreshManifest(signal)
  }

  /** 列出当前平台、架构与无头模式均兼容的全部 Tier 3 原生插件。 */
  list(): NativePluginRecord[] {
    return this.runtime.list()
  }

  /** 查询单个兼容的无头原生插件记录；桌面专属或不存在时返回 null。 */
  get(id: NativePluginId): NativePluginRecord | null {
    return this.runtime.get(id)
  }

  /** 判断指定无头原生插件是否已安装在受管目录中。 */
  isInstalled(id: NativePluginId): boolean {
    return this.runtime.isInstalled(id)
  }

  /** 判断指定无头原生插件是否已安装并启用。 */
  isEnabled(id: NativePluginId): boolean {
    return this.runtime.isEnabled(id)
  }

  /** 判断指定已启用无头原生插件是否持有目标权限声明。 */
  hasPermission(id: NativePluginId, permission: string): boolean {
    return this.runtime.hasPermission(id, permission)
  }

  /** 返回受管目录内已安装二进制路径；未安装或不可用时返回 null。 */
  getInstalledBinaryPath(id: NativePluginId): string | null {
    return this.runtime.getInstalledBinaryPath(id)
  }

  /** 安装指定的无头原生插件（桌面专属插件将被严格拒绝）。 */
  install(
    id: NativePluginId,
    onProgress?: (progress: NativePluginInstallProgress) => void,
  ): Promise<NativePluginRecord> {
    return this.runtime.install(id, onProgress)
  }

  /** 彻底卸载无头原生插件并清理受管目录。 */
  uninstall(id: NativePluginId): Promise<NativePluginRecord> {
    return this.runtime.uninstall(id)
  }

  /** Stops every component the recalls name, and turns on again those they no longer name. */
  applyRecalls(list: PluginRecallList): Promise<void> {
    return this.runtime.applyRecalls(list)
  }

  /** 启用或停用已安装的无头原生插件。 */
  setEnabled(id: NativePluginId, enabled: boolean): Promise<NativePluginRecord> {
    return this.runtime.setEnabled(id, enabled)
  }

  /** 手动重启无头原生插件（清除 3 次/分钟崩溃熔断计数）。 */
  restart(id: NativePluginId): Promise<NativePluginRecord> {
    return this.runtime.restart(id)
  }

  /** 回滚到上一个已保留的可用版本并重新拉起。 */
  rollback(id: NativePluginId): Promise<NativePluginRecord> {
    return this.runtime.rollback(id)
  }

  /** 生成当前状态快照。 */
  snapshot(progress: NativePluginInstallProgress | null = null): NativePluginsSnapshot {
    return this.runtime.snapshot(progress)
  }

  /** 有序停止全部运行中的无头原生插件子进程并回收本地套接字。 */
  dispose(): Promise<void> {
    return this.runtime.dispose()
  }
}

/** 创建无头守护进程 Tier 3 原生插件宿主的便捷工厂。 */
export function createDaemonNativePlugins(
  options: DaemonNativePluginsOptions,
): DaemonNativePlugins {
  return new DaemonNativePlugins(options)
}
