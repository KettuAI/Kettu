// 客户端原生插件（Tier 3）的 IPC 参数校验与通道注册模块。
// 所有通道统一通过主进程安全门禁（isTrusted + mayUse + whenSettled）注册，
// 拒绝来自非受信任页面、浮层或 DevTools 的调用。

import type { IpcInvokeChannel, IpcInvokeResult } from '@shared/ipc'
import { isNativePluginId, type NativePluginId } from '@shared/native-plugins'
import { isRecallId } from '../../agent-host/plugins/recall-match'
import type { ClientNativePluginHost } from './host'

/** IPC 层依赖的原生插件宿主能力子集。 */
export type NativePluginIpcHost = Pick<
  ClientNativePluginHost,
  | 'list'
  | 'install'
  | 'uninstall'
  | 'setEnabled'
  | 'restart'
  | 'checkForUpdates'
  | 'update'
  | 'deferUpdate'
  | 'rollback'
>

/** 主进程安全 IPC 注册函数签名（与 `src/main/ipc.ts` 内的 `handle` 保持一致）。 */
export type SafeIpcHandle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  fn: (
    caller: { window: unknown; event: unknown },
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

/** 严格校验客户端原生插件 ID 参数，防止路径穿越或类型注入。 */
export function nativePluginIdArg(value: unknown): NativePluginId {
  if (!isNativePluginId(value)) {
    throw new Error('无效的客户端原生插件 ID')
  }
  return value
}

/** 严格校验启停开关布尔值参数。 */
export function nativePluginEnabledArg(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new Error('启用状态必须是布尔值')
  }
  return value
}

/** The id of the recall the user said yes to; null when they were not asked. */
export function acceptedRecallArg(value: unknown): string | undefined {
  if (value === null) return undefined
  if (typeof value !== 'string' || !isRecallId(value)) {
    throw new Error('acceptRecall must be the id of a recall, or null')
  }
  return value
}

/** 注册客户端原生插件的 9 个标准调用通道。 */
export function registerNativePluginIpc(handle: SafeIpcHandle, host: NativePluginIpcHost): void {
  handle('native-plugins:list', 0, () => host.list())
  handle('native-plugins:install', 2, (_, id, acceptRecall) =>
    host.install(nativePluginIdArg(id), undefined, acceptedRecallArg(acceptRecall)),
  )
  handle('native-plugins:uninstall', 1, (_, id) => host.uninstall(nativePluginIdArg(id)))
  handle('native-plugins:set-enabled', 3, (_, id, enabled, acceptRecall) =>
    host.setEnabled(
      nativePluginIdArg(id),
      nativePluginEnabledArg(enabled),
      acceptedRecallArg(acceptRecall),
    ),
  )
  handle('native-plugins:restart', 1, (_, id) => host.restart(nativePluginIdArg(id)))
  handle('native-plugins:check-updates', 1, (_, id) =>
    host.checkForUpdates(id === undefined || id === null ? undefined : nativePluginIdArg(id)),
  )
  handle('native-plugins:update', 1, (_, id) => host.update(nativePluginIdArg(id)))
  handle('native-plugins:defer-update', 2, (_, id, defer) =>
    host.deferUpdate(
      nativePluginIdArg(id),
      defer === undefined ? true : nativePluginEnabledArg(defer),
    ),
  )
  handle('native-plugins:rollback', 1, (_, id) => host.rollback(nativePluginIdArg(id)))
}
