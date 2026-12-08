// Tier 2 QuickJS 插件远程数据原语 API：
// - `remote.hosts.list`（权限：`remote.hosts`）
// - `remote.forward.listPorts` / `open` / `close` / `list`（权限：`remote.forward`）
// - `remote.inbox.status` / `send`（权限：`remote.stream`）
// - `remote.stream.send`（权限：`remote.stream`，单条消息 UTF-8 JSON 上限 256 KiB）
// 每项调用均由 `PluginHostClient` 强制走 `missingPermission` 鉴权，并在此层完成严格参数校验后桥接至主进程与 `remote-host`。

import path from 'node:path'
import type {
  PluginRemoteAnswer,
  PluginRemoteCall,
  PluginRemoteForwardTunnel,
  PluginRemoteHostSummary,
  PluginRemoteInboxSendResult,
  PluginRemoteInboxStatus,
  PluginRemotePortSummary,
} from '@shared/plugin-remote'
import { encodeTier2Message, TIER2_MAX_MESSAGE_BYTES } from '@shared/plugin-stream-bus'
import { isValidChannelName } from '@shared/remote/data-lane'
import { sanitizeInboxFilename } from '@shared/remote/inbox'
import { isValidForwardPort } from '@shared/remote/user-forwards'
import type { PluginApiCall } from './call'

const MAX_HOST_ID_CHARS = 128
const MAX_TUNNEL_ID_CHARS = 128
const MAX_FILE_PATH_CHARS = 4096

/** 远程数据原语执行器依赖（由 AgentHost 注入，桥接至主进程与 remote-host）。 */
export interface PluginRemoteDeps {
  call(pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseHostId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_HOST_ID_CHARS) {
    throw new Error('hostId must be a non-empty string')
  }
  return value.trim()
}

function parseTunnelId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > MAX_TUNNEL_ID_CHARS
  ) {
    throw new Error('tunnelId must be a non-empty string')
  }
  return value.trim()
}

function parseFilePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_FILE_PATH_CHARS ||
    value.includes('\0')
  ) {
    throw new Error('filePath must be a valid non-empty absolute path')
  }
  if (!path.isAbsolute(value) && !path.win32.isAbsolute(value)) {
    throw new Error('filePath must be an absolute path')
  }
  return value
}

/** 构造 Tier 2 插件远程数据原语函数表；未注入桥接时依然保留精确 `permission` 字段以便优先触发缺权拦截。 */
export function remoteCalls(deps?: PluginRemoteDeps): Record<string, PluginApiCall> {
  const invoke = async (
    pluginId: string,
    call: PluginRemoteCall,
    name: string,
  ): Promise<unknown> => {
    if (!deps) {
      throw new Error(`${name} is unavailable in this host`)
    }
    const answer = await deps.call(pluginId, call)
    if (!answer.ok) {
      throw new Error(`${answer.code}: ${answer.message}`)
    }
    return answer.result
  }

  return {
    'remote.hosts.list': {
      permission: 'remote.hosts',
      run: ({ pluginId }) =>
        invoke(pluginId, { kind: 'hosts.list' }, 'remote.hosts.list') as Promise<
          PluginRemoteHostSummary[]
        >,
    },
    'remote.forward.listPorts': {
      permission: 'remote.forward',
      run: async ({ pluginId }, [hostId]) =>
        (await invoke(
          pluginId,
          { kind: 'forward.listPorts', hostId: parseHostId(hostId) },
          'remote.forward.listPorts',
        )) as PluginRemotePortSummary[],
    },
    'remote.forward.open': {
      permission: 'remote.forward',
      run: async ({ pluginId }, [params]) => {
        if (!isRecord(params)) {
          throw new Error('remote.forward.open expects an options object')
        }
        const hostId = parseHostId(params.hostId)
        if (!isValidForwardPort(params.remotePort)) {
          throw new Error('remotePort must be an integer between 1 and 65535')
        }
        let localPort: number | undefined
        if (params.localPort !== undefined) {
          if (
            typeof params.localPort !== 'number' ||
            !Number.isInteger(params.localPort) ||
            params.localPort < 0 ||
            params.localPort > 65535
          ) {
            throw new Error('localPort must be 0 or an integer between 1 and 65535')
          }
          if (params.localPort > 0) localPort = params.localPort
        }
        return (await invoke(
          pluginId,
          {
            kind: 'forward.open',
            hostId,
            remotePort: params.remotePort,
            ...(localPort !== undefined ? { localPort } : {}),
          },
          'remote.forward.open',
        )) as PluginRemoteForwardTunnel
      },
    },
    'remote.forward.close': {
      permission: 'remote.forward',
      run: async ({ pluginId }, [tunnelId]) =>
        invoke(
          pluginId,
          { kind: 'forward.close', tunnelId: parseTunnelId(tunnelId) },
          'remote.forward.close',
        ),
    },
    'remote.forward.list': {
      permission: 'remote.forward',
      run: async ({ pluginId }) =>
        (await invoke(
          pluginId,
          { kind: 'forward.list' },
          'remote.forward.list',
        )) as PluginRemoteForwardTunnel[],
    },
    'remote.inbox.status': {
      permission: 'remote.stream',
      run: async ({ pluginId }) =>
        (await invoke(
          pluginId,
          { kind: 'inbox.status' },
          'remote.inbox.status',
        )) as PluginRemoteInboxStatus,
    },
    'remote.inbox.send': {
      permission: 'remote.stream',
      run: async ({ pluginId }, [params]) => {
        if (!isRecord(params)) {
          throw new Error('remote.inbox.send expects an options object')
        }
        const hostId = parseHostId(params.hostId)
        const filePath = parseFilePath(params.filePath)
        let fileName: string | undefined
        if (params.fileName !== undefined) {
          const sanitized = sanitizeInboxFilename(params.fileName)
          if (!sanitized) {
            throw new Error('fileName is invalid or unsafe')
          }
          fileName = sanitized
        }
        return (await invoke(
          pluginId,
          {
            kind: 'inbox.send',
            hostId,
            filePath,
            ...(fileName !== undefined ? { fileName } : {}),
          },
          'remote.inbox.send',
        )) as PluginRemoteInboxSendResult
      },
    },
    'remote.stream.send': {
      permission: 'remote.stream',
      run: async ({ pluginId }, [params]) => {
        if (!isRecord(params)) {
          throw new Error('remote.stream.send expects an options object')
        }
        const hostId = parseHostId(params.hostId)
        if (!isValidChannelName(params.channel)) {
          throw new Error(`Invalid channel name: ${String(params.channel)}`)
        }
        // 在 agent-host 侧提前校验可序列化性与 256 KiB UTF-8 JSON 硬上限，避免超大载荷跨进程复制。
        try {
          encodeTier2Message(params.payload)
        } catch (error) {
          throw new Error(
            error instanceof Error
              ? error.message
              : `Payload must be JSON-serializable within ${TIER2_MAX_MESSAGE_BYTES} bytes`,
            { cause: error },
          )
        }
        return invoke(
          pluginId,
          {
            kind: 'stream.send',
            hostId,
            channel: params.channel,
            payload: params.payload,
          },
          'remote.stream.send',
        )
      },
    },
  }
}
