// 配置 E2EE 云同步主进程 IPC 参数校验与通道注册模块。
// 所有通道统一通过主进程安全门禁（isTrusted + mayUse + whenSettled）注册。

import { isHarnessId } from '@shared/agents'
import {
  BOT_DESCRIPTION_CHARS,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  normalizeBotAvatar,
  normalizeBotLimits,
} from '@shared/bots'
import {
  isConfigSyncDomainKey,
  type ConfigSyncBotTakeoverFallback,
  type ConfigSyncConflictStrategy,
  type ConfigSyncDomainKey,
  type ConfigSyncResolveConflictInput,
  type ConfigSyncResolveGateInput,
} from '@shared/config-sync'
import type { IpcInvokeChannel, IpcInvokeResult } from '@shared/ipc'
import type { ConfigSyncService } from './service'

/** IPC 层依赖的配置同步服务能力子集。 */
export type ConfigSyncIpcHost = Pick<
  ConfigSyncService,
  | 'getState'
  | 'enableFresh'
  | 'restoreWithRecoveryCode'
  | 'requestKeyHandoff'
  | 'approveKeyHandoff'
  | 'rejectKeyHandoff'
  | 'getRecoveryCode'
  | 'setEnabled'
  | 'setDomainEnabled'
  | 'setBotPersonasBackupOnly'
  | 'takeoverBot'
  | 'setRelayPushEnabled'
  | 'setAutoTrustKeyHandoff'
  | 'setRequireExecutableGate'
  | 'setBackend'
  | 'syncNow'
  | 'resolveGateItems'
  | 'resolveConflict'
  | 'restoreSnapshot'
  | 'resetCloudVault'
>

/** 与 `src/main/ipc.ts` 内 `handle` 一致的安全 IPC 注册签名。 */
export type SafeConfigSyncHandle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  fn: (
    caller: { window: unknown; event: unknown },
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

const CONFLICT_STRATEGIES: ReadonlySet<string> = new Set<ConfigSyncConflictStrategy>([
  'local',
  'remote',
  'both',
])

function nonEmptyStringArg(value: unknown, name: string, maxLen = 256): string {
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen || trimmed.includes('\0')) {
    throw new Error(`${name} is invalid`)
  }
  return trimmed
}

function booleanArg(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`)
  return value
}

function optionalHostIdArg(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  return nonEmptyStringArg(value, 'targetHostId', 128)
}

function domainKeyArg(value: unknown): ConfigSyncDomainKey {
  if (!isConfigSyncDomainKey(value)) {
    throw new Error(`Unknown config sync domain "${String(value)}"`)
  }
  return value
}

function stringArrayArg(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > 500) {
    throw new Error(`${name} must be an array of IDs`)
  }
  return value.map((item) => nonEmptyStringArg(item, name, 256))
}

function resolveGateInputArg(value: unknown): ConfigSyncResolveGateInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('resolveGateItems input must be an object')
  }
  const rec = value as Record<string, unknown>
  return {
    approveIds: rec.approveIds === undefined ? [] : stringArrayArg(rec.approveIds, 'approveIds'),
    rejectIds: rec.rejectIds === undefined ? [] : stringArrayArg(rec.rejectIds, 'rejectIds'),
  }
}

function resolveConflictInputArg(value: unknown): ConfigSyncResolveConflictInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('resolveConflict input must be an object')
  }
  const rec = value as Record<string, unknown>
  const id = nonEmptyStringArg(rec.id, 'conflictId', 256)
  if (typeof rec.strategy !== 'string' || !CONFLICT_STRATEGIES.has(rec.strategy)) {
    throw new Error(`Invalid conflict resolution strategy "${String(rec.strategy)}"`)
  }
  return { id, strategy: rec.strategy as ConfigSyncConflictStrategy }
}

const BOT_ID_RE = /^bot-[a-z0-9]{6,24}$/

/** Validates a Bot ID passed over IPC or HostAdmin for explicit local takeover. */
export function parseTakeoverBotId(value: unknown): string {
  const id = nonEmptyStringArg(value, 'botId', 64)
  if (!BOT_ID_RE.test(id)) throw new Error('botId is invalid')
  return id
}

/** Validates an optional offline fallback persona snapshot passed during explicit Bot takeover. */
export function parseBotTakeoverFallback(
  value: unknown,
): ConfigSyncBotTakeoverFallback | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('fallback must be an object')
  }
  const rec = value as Record<string, unknown>
  const name = nonEmptyStringArg(rec.name, 'fallback.name', BOT_NAME_CHARS)
  const handle = nonEmptyStringArg(rec.handle, 'fallback.handle', 64)
  if (typeof rec.agentId !== 'string' || !isHarnessId(rec.agentId)) {
    throw new Error('fallback.agentId is invalid')
  }
  const avatar = normalizeBotAvatar(rec.avatar)
  const safeAvatar =
    avatar && avatar.kind !== 'image'
      ? avatar
      : ({ kind: 'preset', preset: 'fox', palette: 'fox' } as const)
  const description =
    typeof rec.description === 'string' ? rec.description.slice(0, BOT_DESCRIPTION_CHARS) : ''
  const roleMarkdown =
    typeof rec.roleMarkdown === 'string' ? rec.roleMarkdown.slice(0, BOT_ROLE_CHARS) : ''
  const model =
    rec.model === null || rec.model === undefined
      ? null
      : typeof rec.model === 'string'
        ? rec.model.slice(0, 200)
        : null
  const effort =
    rec.effort === null || rec.effort === undefined
      ? null
      : typeof rec.effort === 'string'
        ? rec.effort.slice(0, 200)
        : null
  const limits =
    rec.limits && typeof rec.limits === 'object' && !Array.isArray(rec.limits)
      ? normalizeBotLimits(rec.limits as Partial<ConfigSyncBotTakeoverFallback['limits']>)
      : undefined
  return {
    name,
    handle,
    description,
    avatar: safeAvatar,
    agentId: rec.agentId,
    model,
    effort,
    roleMarkdown,
    ...(limits ? { limits } : {}),
  }
}

/** 注册全部配置 E2EE 云同步 IPC 调用通道。 */
export function registerConfigSyncIpc(
  handle: SafeConfigSyncHandle,
  service: ConfigSyncIpcHost,
): void {
  handle('config-sync:get-state', 0, () => service.getState())
  handle('config-sync:enable-fresh', 0, () => service.enableFresh())
  handle('config-sync:restore-recovery-code', 1, (_, code) =>
    service.restoreWithRecoveryCode(nonEmptyStringArg(code, 'recoveryCode', 512)),
  )
  handle('config-sync:request-key-handoff', 1, (_, targetHostId) =>
    service.requestKeyHandoff(optionalHostIdArg(targetHostId)),
  )
  handle('config-sync:approve-key-handoff', 1, (_, requestId) =>
    service.approveKeyHandoff(nonEmptyStringArg(requestId, 'requestId', 128)),
  )
  handle('config-sync:reject-key-handoff', 1, (_, requestId) =>
    service.rejectKeyHandoff(nonEmptyStringArg(requestId, 'requestId', 128)),
  )
  handle('config-sync:get-recovery-code', 0, () => service.getRecoveryCode())
  handle('config-sync:set-enabled', 1, (_, enabled) =>
    service.setEnabled(booleanArg(enabled, 'enabled')),
  )
  handle('config-sync:set-domain-enabled', 2, (_, domain, enabled) =>
    service.setDomainEnabled(domainKeyArg(domain), booleanArg(enabled, 'enabled')),
  )
  handle('config-sync:set-bot-personas-backup-only', 1, (_, backupOnly) =>
    service.setBotPersonasBackupOnly(booleanArg(backupOnly, 'backupOnly')),
  )
  handle('config-sync:takeover-bot', 2, (_, botId, fallback) =>
    service.takeoverBot(parseTakeoverBotId(botId), parseBotTakeoverFallback(fallback)),
  )
  handle('config-sync:set-relay-push-enabled', 1, (_, enabled) =>
    service.setRelayPushEnabled(booleanArg(enabled, 'enabled')),
  )
  handle('config-sync:set-auto-trust-handoff', 1, (_, enabled) =>
    service.setAutoTrustKeyHandoff(booleanArg(enabled, 'enabled')),
  )
  handle('config-sync:set-require-executable-gate', 1, (_, enabled) =>
    service.setRequireExecutableGate(booleanArg(enabled, 'enabled')),
  )
  handle('config-sync:set-backend', 1, (_, backendId) =>
    service.setBackend(nonEmptyStringArg(backendId, 'backendId', 128)),
  )
  handle('config-sync:sync-now', 0, () => service.syncNow())
  handle('config-sync:resolve-gate-items', 1, (_, input) =>
    service.resolveGateItems(resolveGateInputArg(input)),
  )
  handle('config-sync:resolve-conflict', 1, (_, input) =>
    service.resolveConflict(resolveConflictInputArg(input)),
  )
  handle('config-sync:restore-snapshot', 1, (_, snapshotId) =>
    service.restoreSnapshot(nonEmptyStringArg(snapshotId, 'snapshotId', 128)),
  )
  handle('config-sync:reset-cloud-vault', 0, () => service.resetCloudVault())
}
