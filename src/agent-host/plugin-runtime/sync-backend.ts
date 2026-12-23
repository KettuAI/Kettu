// Agent Host 侧的第三方 E2EE 云同步存储后端插件调度器：
// - 根据规范化 `backendId`（`plugin:<pluginId>:<id>`）定位已启用插件并按需唤醒其 QuickJS 脚本；
// - 通过 `hookReply` 调用 6 个纯零知识 `sync.*` 事件，严格校验入参与出参（含 domain 白名单与 2 MiB 密文 Base64 上限）；
// - 将插件缺失、超时、崩溃、非法返回等异常映射为结构化 `PluginSyncBackendAnswer`，绝不崩溃主进程。

import { isConfigSyncDomain } from '@shared/config-sync'
import { PluginRequestError, type PluginDeadline, type PluginHookReply } from '@shared/plugin-host'
import {
  isValidSyncCiphertextBase64,
  parsePluginSyncBackendId,
  parsePluginSyncDeleteItem,
  parsePluginSyncGetItem,
  parsePluginSyncListItems,
  parsePluginSyncPutItem,
  parsePluginSyncResetVault,
  parsePluginSyncStatus,
  PLUGIN_SYNC_EVENTS,
  PLUGIN_SYNC_LIMITS,
  syncBackendTrigger,
  type PluginSyncBackendAnswer,
  type PluginSyncBackendCall,
  type PluginSyncBackendDecl,
  type PluginSyncBackendInfo,
} from '@shared/plugin-sync'

/** 同步后端调度器所依赖的插件宿主最小接口。 */
export interface SyncBackendPluginClient {
  activate(pluginId: string, trigger: string): Promise<void>
  hookReply(
    pluginId: string,
    name: string,
    payload: unknown,
    deadline?: PluginDeadline,
  ): Promise<PluginHookReply>
}

export interface PluginSyncBackendDispatcherDeps {
  client: SyncBackendPluginClient
  /** 查询指定已启用插件声明的 `syncBackend`；插件未安装、未启用或无脚本时返回 null。 */
  syncBackendOf(pluginId: string): PluginSyncBackendDecl | null
  log(level: 'info' | 'warn', message: string): void
}

function formatListenerFailure(event: string, reply: PluginHookReply): string {
  const first = reply.errors[0]
  if (first !== undefined) {
    return first.replace(/^Error:\s*/, '').slice(0, 500)
  }
  return `Plugin did not handle "${event}"`
}

function errorCodeOf(error: unknown): string {
  if (error instanceof PluginRequestError) return error.code
  return 'failed'
}

export class PluginSyncBackendDispatcher {
  /** What the servers of the plugins answered last, by plugin. */
  private readonly answered = new Map<string, number>()
  private readonly settingsRevisions = new Map<string, number>()

  constructor(private readonly deps: PluginSyncBackendDispatcherDeps) {}

  /** Notes the status of an answer to the plugin's `network.fetch`. */
  noteAnswer(pluginId: string, status: number): void {
    if (this.deps.syncBackendOf(pluginId)) this.answered.set(pluginId, status)
  }

  /** Notes that the user changed a setting or a secret; returns whether a backend uses them. */
  noteSettings(pluginId: string): boolean {
    if (!this.deps.syncBackendOf(pluginId)) return false
    this.settingsRevisions.set(pluginId, (this.settingsRevisions.get(pluginId) ?? 0) + 1)
    return true
  }

  withRevisions(backends: PluginSyncBackendInfo[]): PluginSyncBackendInfo[] {
    return backends.map((backend) => {
      const settingsRevision = this.settingsRevisions.get(backend.pluginId)
      return settingsRevision === undefined ? backend : { ...backend, settingsRevision }
    })
  }

  /** 执行一次同步后端插件调用并严格校验返回值，所有异常均安全收敛为结构化错误。 */
  async invoke(call: PluginSyncBackendCall): Promise<PluginSyncBackendAnswer> {
    const parsed = parsePluginSyncBackendId(call.backendId)
    if (!parsed) {
      return {
        ok: false,
        code: 'invalid_params',
        message: `Invalid plugin sync backend id: ${String(call.backendId)}`,
      }
    }
    const { pluginId, backendId } = parsed
    const decl = this.deps.syncBackendOf(pluginId)
    if (!decl || decl.id !== backendId) {
      return {
        ok: false,
        code: 'not_found',
        message: `Sync backend plugin "${call.backendId}" is not installed or enabled`,
      }
    }

    // 入参防御性预检，避免非法 domain 或超限密文进入沙箱。
    const precheckError = this.validateRequest(call)
    if (precheckError !== null) {
      return { ok: false, code: 'invalid_params', message: precheckError }
    }

    const event = PLUGIN_SYNC_EVENTS[call.action]
    const trigger = syncBackendTrigger(backendId)

    this.answered.delete(pluginId)
    let reply: PluginHookReply
    try {
      reply = await this.ask(pluginId, trigger, event, call.payload)
    } catch (error) {
      const code = errorCodeOf(error)
      const message = error instanceof Error ? error.message : String(error)
      this.deps.log('warn', `${pluginId} failed ${event}: ${code}: ${message}`)
      return { ok: false, code, message, ...this.refusal(pluginId) }
    }

    try {
      const validated = this.validateResponse(call, event, reply)
      return { ok: true, result: validated }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.log('warn', `${pluginId} returned invalid ${event} result: ${message}`)
      return { ok: false, code: 'invalid_response', message, ...this.refusal(pluginId) }
    }
  }

  /** A plugin only throws a text, so what its server said is read from the answer itself. */
  private refusal(pluginId: string): { status?: number } {
    const status = this.answered.get(pluginId)
    return status !== undefined && status >= 400 ? { status } : {}
  }

  private validateRequest(call: PluginSyncBackendCall): string | null {
    switch (call.action) {
      case 'getStatus':
      case 'resetVault':
        return null
      case 'listItems': {
        const { sinceRevision, limit } = call.payload
        if (!Number.isSafeInteger(sinceRevision) || sinceRevision < 0) {
          return 'sinceRevision must be a non-negative integer'
        }
        if (
          limit !== undefined &&
          (!Number.isSafeInteger(limit) || limit < 1 || limit > PLUGIN_SYNC_LIMITS.maxListItems)
        ) {
          return `limit must be between 1 and ${PLUGIN_SYNC_LIMITS.maxListItems}`
        }
        return null
      }
      case 'getItem': {
        const { domain, itemId } = call.payload
        if (!isConfigSyncDomain(domain)) return `Invalid sync domain: ${String(domain)}`
        if (typeof itemId !== 'string' || itemId.length === 0) return 'itemId must be non-empty'
        return null
      }
      case 'putItem': {
        const { domain, itemId, generation, schemaVersion, ciphertextBase64 } = call.payload
        if (!isConfigSyncDomain(domain)) return `Invalid sync domain: ${String(domain)}`
        if (typeof itemId !== 'string' || itemId.length === 0) return 'itemId must be non-empty'
        if (!Number.isSafeInteger(generation) || generation < 1) {
          return 'generation must be a positive integer'
        }
        if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
          return 'schemaVersion must be a positive integer'
        }
        if (!isValidSyncCiphertextBase64(ciphertextBase64, false)) {
          return `ciphertextBase64 must be valid Base64 within ${PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes} bytes`
        }
        return null
      }
      case 'deleteItem': {
        const { domain, itemId, generation } = call.payload
        if (!isConfigSyncDomain(domain)) return `Invalid sync domain: ${String(domain)}`
        if (typeof itemId !== 'string' || itemId.length === 0) return 'itemId must be non-empty'
        if (!Number.isSafeInteger(generation) || generation < 1) {
          return 'generation must be a positive integer'
        }
        return null
      }
    }
  }

  private async ask(
    pluginId: string,
    trigger: string,
    event: string,
    payload: unknown,
  ): Promise<PluginHookReply> {
    await this.deps.client.activate(pluginId, trigger)
    try {
      return await this.deps.client.hookReply(pluginId, event, payload, 'call')
    } catch (error) {
      // 若并发卸载导致脚本进入非活跃态，重新唤醒并重试一次。
      if (!(error instanceof PluginRequestError && error.code === 'not_active')) throw error
      await this.deps.client.activate(pluginId, trigger)
      return await this.deps.client.hookReply(pluginId, event, payload, 'call')
    }
  }

  private validateResponse(
    call: PluginSyncBackendCall,
    event: string,
    reply: PluginHookReply,
  ): unknown {
    if (call.action === 'getItem') {
      if (reply.answers.length === 0) {
        throw new Error(formatListenerFailure(event, reply))
      }
      // 优先取首个非 null 对象；若所有监听器均返回 null（且至少有一个监听器运行），代表对象不存在。
      const found = reply.answers.find((item) => item !== null && item !== undefined) ?? null
      return parsePluginSyncGetItem(found, {
        domain: call.payload.domain,
        itemId: call.payload.itemId,
      })
    }

    const answer = reply.answers.find((item) => item !== null && item !== undefined)
    if (answer === undefined) {
      throw new Error(formatListenerFailure(event, reply))
    }

    switch (call.action) {
      case 'getStatus':
        return parsePluginSyncStatus(answer)
      case 'listItems':
        return parsePluginSyncListItems(answer)
      case 'putItem':
        return parsePluginSyncPutItem(answer)
      case 'deleteItem':
        return parsePluginSyncDeleteItem(answer)
      case 'resetVault':
        return parsePluginSyncResetVault(answer)
    }
  }
}
