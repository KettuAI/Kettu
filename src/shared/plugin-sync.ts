// 插件声明的可插拔 E2EE 云同步存储后端共享契约与严格运行时校验器：
// - 定义 `extensions["sh.kettu"].syncBackend` 清单声明与规范化后端 ID（`plugin:<pluginId>:<id>`）；
// - 定义 6 个纯零知识 `sync.*` 插件事件的请求/响应契约（仅传密文 Base64 与元数据，绝不含明文或主密钥）；
// - 对所有跨沙箱返回值执行严格类型、`domain` 白名单与 2 MiB 密文 Base64 体积上限校验。

import { isConfigSyncDomain, type ConfigSyncDomain } from './config-sync'
import type { PluginTexts } from './plugins'

/** 清单中 `syncBackend.id` 的合法短标识符（小写字母开头，仅含小写字母、数字和连字符）。 */
export const PLUGIN_SYNC_BACKEND_ID = /^[a-z][a-z0-9-]{0,39}$/

/** 已安装插件 ID 格式校验（与 `src/shared/plugins.ts` 中 `PLUGIN_ID` 保持一致）。 */
const INSTALLED_PLUGIN_ID = /^p[0-9a-f]{12}$/

/** 唤醒同步后端插件脚本的激活触发器前缀。 */
export const PLUGIN_SYNC_TRIGGER_PREFIX = 'syncBackend:'

/** 规范化插件同步后端 ID 的前缀。 */
const SYNC_BACKEND_PREFIX = 'plugin:'

/** 同步后端清单与跨沙箱载荷上限约束。 */
export const PLUGIN_SYNC_LIMITS = {
  title: 80,
  description: 300,
  /** 单条对象密文 Base64 体积硬上限（2 MiB）。 */
  maxCiphertextBase64Bytes: 2 * 1024 * 1024,
  maxItemIdChars: 256,
  maxEtagChars: 256,
  maxDeviceIdChars: 128,
  maxListItems: 5_000,
} as const

/** 同步后端插件的 6 个零知识事件名。 */
export const PLUGIN_SYNC_EVENTS = {
  getStatus: 'sync.getStatus',
  listItems: 'sync.listItems',
  getItem: 'sync.getItem',
  putItem: 'sync.putItem',
  deleteItem: 'sync.deleteItem',
  resetVault: 'sync.resetVault',
} as const

export type PluginSyncAction = keyof typeof PLUGIN_SYNC_EVENTS
export type PluginSyncEventName = (typeof PLUGIN_SYNC_EVENTS)[PluginSyncAction]

/** 清单 `extensions["sh.kettu"].syncBackend` 声明结构。 */
export interface PluginSyncBackendDecl {
  id: string
  /** 按语言标签映射的展示名称，至少包含一种非空语言。 */
  title: PluginTexts
  /** 可选按语言标签映射的简介。 */
  description?: PluginTexts
}

/** `agent-host` 上报给主进程的已启用同步后端插件摘要。 */
export interface PluginSyncBackendInfo {
  /** 规范化全局唯一后端 ID：`plugin:<pluginId>:<backendId>`。 */
  id: string
  pluginId: string
  backendId: string
  name: string
  description?: string
  /** Changes with the settings and secrets of the plugin. */
  settingsRevision?: number
}

/** 构造同步后端插件的激活触发器。 */
export function syncBackendTrigger(backendId: string): string {
  return `${PLUGIN_SYNC_TRIGGER_PREFIX}${backendId}`
}

/** Whether an activation trigger belongs to a plugin's `syncBackend` declaration. */
export function isSyncBackendTrigger(trigger: string): boolean {
  return (
    trigger.startsWith(PLUGIN_SYNC_TRIGGER_PREFIX) &&
    PLUGIN_SYNC_BACKEND_ID.test(trigger.slice(PLUGIN_SYNC_TRIGGER_PREFIX.length))
  )
}

/** Whether a plugin script's activation list declares a `syncBackend` capability. */
export function hasSyncBackendActivation(activation: readonly string[]): boolean {
  return activation.some(isSyncBackendTrigger)
}

/** 构造防碰撞的规范化同步后端 ID：`plugin:<pluginId>:<backendId>`。 */
export function pluginSyncBackendId(pluginId: string, backendId: string): string {
  return `${SYNC_BACKEND_PREFIX}${pluginId}:${backendId}`
}

/** 解析规范化同步后端 ID；非插件后端或格式非法时返回 null。 */
export function parsePluginSyncBackendId(
  fullId: string,
): { pluginId: string; backendId: string } | null {
  if (!fullId.startsWith(SYNC_BACKEND_PREFIX)) return null
  const rest = fullId.slice(SYNC_BACKEND_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) return null
  const pluginId = rest.slice(0, colon)
  const backendId = rest.slice(colon + 1)
  if (!INSTALLED_PLUGIN_ID.test(pluginId) || !PLUGIN_SYNC_BACKEND_ID.test(backendId)) {
    return null
  }
  return { pluginId, backendId }
}

/** `sync.getStatus` 事件返回值。 */
export interface PluginSyncStatusResult {
  generation: number
  nextRevision: number
  itemCount: number
  usedBytes: number
  quotaBytes: number | null
}

/** `sync.listItems` 请求参数。 */
export interface PluginSyncListItemsRequest {
  sinceRevision: number
  limit?: number
}

/** `sync.listItems` 返回的单条远端对象摘要。 */
export interface PluginSyncListItem {
  domain: ConfigSyncDomain
  itemId: string
  revision: number
  etag: string
  schemaVersion: number
  sizeBytes: number
  deleted: boolean
  tombstoneExpiresAt: number | null
  deviceId: string | null
  updatedAt: number
}

/** `sync.listItems` 事件返回值。 */
export interface PluginSyncListItemsResult {
  generation: number
  latestRevision: number
  hasMore: boolean
  items: PluginSyncListItem[]
}

/** `sync.getItem` 请求参数。 */
export interface PluginSyncGetItemRequest {
  domain: ConfigSyncDomain
  itemId: string
}

/** `sync.getItem` 事件返回值（不存在时返回 null）。 */
export interface PluginSyncGetItemObject extends PluginSyncListItem {
  ciphertextBase64: string
}

export type PluginSyncGetItemResult = PluginSyncGetItemObject | null

/** `sync.putItem` 请求参数（仅含密文 Base64 与元数据）。 */
export interface PluginSyncPutItemRequest {
  domain: ConfigSyncDomain
  itemId: string
  generation: number
  expectedEtag: string | null
  /**
   * Set when the item must not exist yet: a live one is a conflict. Plugins from before 0.1.100 do
   * not know it, so the host reads the item before and after such a write as well.
   */
  ifNoneMatch?: '*'
  schemaVersion: number
  ciphertextBase64: string
  deviceId?: string
}

/** `sync.putItem` 事件返回值。 */
export type PluginSyncPutItemResult =
  | { ok: true; revision: number; etag: string; sizeBytes: number; updatedAt: number }
  | { ok: false; conflict: true; currentEtag: string; currentRevision: number }

/** `sync.deleteItem` 请求参数。 */
export interface PluginSyncDeleteItemRequest {
  domain: ConfigSyncDomain
  itemId: string
  generation: number
  expectedEtag: string | null
  deviceId?: string
}

const DELETE_FAILURES = ['etag_mismatch', 'not_found', 'vault_generation_mismatch'] as const

/** `sync.deleteItem` 事件返回值。 */
export type PluginSyncDeleteItemResult =
  | { ok: true; revision: number; etag: string; tombstoneExpiresAt: number }
  | {
      ok: false
      conflict: true
      currentEtag: string
      currentRevision: number
      /** Why nothing was deleted. Without it the host asks the plugin for the item. */
      reason?: (typeof DELETE_FAILURES)[number]
      /** The generation of the vault, with `vault_generation_mismatch`. */
      currentGeneration?: number
    }

/** `sync.resetVault` 事件返回值。 */
export interface PluginSyncResetVaultResult {
  generation: number
  nextRevision: number
  updatedAt: number
}

/** 主进程调用 `agent-host` 执行某插件同步后端动作的请求载荷。 */
export type PluginSyncBackendCall =
  | { backendId: string; action: 'getStatus'; payload: Record<string, never> }
  | { backendId: string; action: 'listItems'; payload: PluginSyncListItemsRequest }
  | { backendId: string; action: 'getItem'; payload: PluginSyncGetItemRequest }
  | { backendId: string; action: 'putItem'; payload: PluginSyncPutItemRequest }
  | { backendId: string; action: 'deleteItem'; payload: PluginSyncDeleteItemRequest }
  | { backendId: string; action: 'resetVault'; payload: Record<string, never> }

/** `agent-host` 返回给主进程的同步后端插件调用结果。 */
export type PluginSyncBackendAnswer =
  | { ok: true; result: unknown }
  /** `status` is what the server answered last, when it refused the plugin's request. */
  | { ok: false; code: string; message: string; status?: number }

/** 严格 Base64 格式正则（标准 Base64 字符集，4 字节对齐且允许尾部 `=` / `==` 填充）。 */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** 校验密文 Base64 合法性与 2 MiB 体积硬上限。 */
export function isValidSyncCiphertextBase64(value: unknown, allowEmpty = false): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0) return allowEmpty
  if (value.length > PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes) return false
  return BASE64_RE.test(value)
}

function parseSyncListItem(raw: unknown, at: string): PluginSyncListItem {
  if (!isRecord(raw)) throw new Error(`${at} must be an object`)
  if (!isConfigSyncDomain(raw.domain)) {
    throw new Error(`${at}.domain is not an allowed sync domain: ${String(raw.domain)}`)
  }
  if (
    typeof raw.itemId !== 'string' ||
    raw.itemId.length === 0 ||
    raw.itemId.length > PLUGIN_SYNC_LIMITS.maxItemIdChars
  ) {
    throw new Error(`${at}.itemId must be a non-empty string`)
  }
  if (!isNonNegativeInt(raw.revision)) {
    throw new Error(`${at}.revision must be a non-negative integer`)
  }
  if (typeof raw.etag !== 'string' || raw.etag.length > PLUGIN_SYNC_LIMITS.maxEtagChars) {
    throw new Error(`${at}.etag must be a string`)
  }
  if (!isPositiveInt(raw.schemaVersion)) {
    throw new Error(`${at}.schemaVersion must be a positive integer`)
  }
  if (!isNonNegativeInt(raw.sizeBytes)) {
    throw new Error(`${at}.sizeBytes must be a non-negative integer`)
  }
  if (typeof raw.deleted !== 'boolean') {
    throw new Error(`${at}.deleted must be a boolean`)
  }
  if (raw.tombstoneExpiresAt !== null && !isNonNegativeFinite(raw.tombstoneExpiresAt)) {
    throw new Error(`${at}.tombstoneExpiresAt must be a non-negative number or null`)
  }
  if (
    raw.deviceId !== null &&
    (typeof raw.deviceId !== 'string' || raw.deviceId.length > PLUGIN_SYNC_LIMITS.maxDeviceIdChars)
  ) {
    throw new Error(`${at}.deviceId must be a string or null`)
  }
  if (!isNonNegativeFinite(raw.updatedAt)) {
    throw new Error(`${at}.updatedAt must be a non-negative number`)
  }
  return {
    domain: raw.domain,
    itemId: raw.itemId,
    revision: raw.revision,
    etag: raw.etag,
    schemaVersion: raw.schemaVersion,
    sizeBytes: raw.sizeBytes,
    deleted: raw.deleted,
    tombstoneExpiresAt: raw.tombstoneExpiresAt,
    deviceId: raw.deviceId,
    updatedAt: raw.updatedAt,
  }
}

/** 严格校验 `sync.getStatus` 返回值。 */
export function parsePluginSyncStatus(raw: unknown): PluginSyncStatusResult {
  if (!isRecord(raw)) throw new Error('sync.getStatus must return an object')
  if (!isNonNegativeInt(raw.generation)) {
    throw new Error('sync.getStatus.generation must be a non-negative integer')
  }
  if (!isNonNegativeInt(raw.nextRevision)) {
    throw new Error('sync.getStatus.nextRevision must be a non-negative integer')
  }
  if (!isNonNegativeInt(raw.itemCount)) {
    throw new Error('sync.getStatus.itemCount must be a non-negative integer')
  }
  if (!isNonNegativeInt(raw.usedBytes)) {
    throw new Error('sync.getStatus.usedBytes must be a non-negative integer')
  }
  if (raw.quotaBytes !== null && !isNonNegativeInt(raw.quotaBytes)) {
    throw new Error('sync.getStatus.quotaBytes must be a non-negative integer or null')
  }
  return {
    generation: raw.generation,
    nextRevision: raw.nextRevision,
    itemCount: raw.itemCount,
    usedBytes: raw.usedBytes,
    quotaBytes: raw.quotaBytes,
  }
}

/** 严格校验 `sync.listItems` 返回值（含每条目的 `domain` 白名单与数组长度上限）。 */
export function parsePluginSyncListItems(raw: unknown): PluginSyncListItemsResult {
  if (!isRecord(raw)) throw new Error('sync.listItems must return an object')
  if (!isNonNegativeInt(raw.generation)) {
    throw new Error('sync.listItems.generation must be a non-negative integer')
  }
  if (!isNonNegativeInt(raw.latestRevision)) {
    throw new Error('sync.listItems.latestRevision must be a non-negative integer')
  }
  if (typeof raw.hasMore !== 'boolean') {
    throw new Error('sync.listItems.hasMore must be a boolean')
  }
  if (!Array.isArray(raw.items) || raw.items.length > PLUGIN_SYNC_LIMITS.maxListItems) {
    throw new Error(
      `sync.listItems.items must be an array of at most ${PLUGIN_SYNC_LIMITS.maxListItems} entries`,
    )
  }
  const items = raw.items.map((entry, idx) =>
    parseSyncListItem(entry, `sync.listItems.items[${idx}]`),
  )
  return {
    generation: raw.generation,
    latestRevision: raw.latestRevision,
    hasMore: raw.hasMore,
    items,
  }
}

/** 严格校验 `sync.getItem` 返回值（含 `domain` 白名单与 2 MiB 密文 Base64 上限）。 */
export function parsePluginSyncGetItem(
  raw: unknown,
  expected?: { domain: ConfigSyncDomain; itemId: string },
): PluginSyncGetItemResult {
  if (raw === null) return null
  const base = parseSyncListItem(raw, 'sync.getItem')
  if (expected && (base.domain !== expected.domain || base.itemId !== expected.itemId)) {
    throw new Error('sync.getItem returned a mismatched domain or itemId')
  }
  const ciphertextBase64 = (raw as Record<string, unknown>).ciphertextBase64
  if (!isValidSyncCiphertextBase64(ciphertextBase64, base.deleted)) {
    throw new Error(
      `sync.getItem.ciphertextBase64 must be valid Base64 within ${PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes} bytes`,
    )
  }
  return {
    ...base,
    ciphertextBase64,
  }
}

/** 严格校验 `sync.putItem` 返回值。 */
export function parsePluginSyncPutItem(raw: unknown): PluginSyncPutItemResult {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
    throw new Error('sync.putItem must return an object with boolean ok')
  }
  if (raw.ok) {
    if (!isNonNegativeInt(raw.revision)) {
      throw new Error('sync.putItem.revision must be a non-negative integer')
    }
    if (
      typeof raw.etag !== 'string' ||
      raw.etag.length === 0 ||
      raw.etag.length > PLUGIN_SYNC_LIMITS.maxEtagChars
    ) {
      throw new Error('sync.putItem.etag must be a non-empty string')
    }
    if (!isNonNegativeInt(raw.sizeBytes)) {
      throw new Error('sync.putItem.sizeBytes must be a non-negative integer')
    }
    if (!isNonNegativeFinite(raw.updatedAt)) {
      throw new Error('sync.putItem.updatedAt must be a non-negative number')
    }
    return {
      ok: true,
      revision: raw.revision,
      etag: raw.etag,
      sizeBytes: raw.sizeBytes,
      updatedAt: raw.updatedAt,
    }
  }
  if (raw.conflict !== true) {
    throw new Error('sync.putItem failure must declare conflict: true')
  }
  if (
    typeof raw.currentEtag !== 'string' ||
    raw.currentEtag.length > PLUGIN_SYNC_LIMITS.maxEtagChars
  ) {
    throw new Error('sync.putItem.currentEtag must be a string')
  }
  if (!isNonNegativeInt(raw.currentRevision)) {
    throw new Error('sync.putItem.currentRevision must be a non-negative integer')
  }
  return {
    ok: false,
    conflict: true,
    currentEtag: raw.currentEtag,
    currentRevision: raw.currentRevision,
  }
}

/** 严格校验 `sync.deleteItem` 返回值。 */
export function parsePluginSyncDeleteItem(raw: unknown): PluginSyncDeleteItemResult {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
    throw new Error('sync.deleteItem must return an object with boolean ok')
  }
  if (raw.ok) {
    if (!isNonNegativeInt(raw.revision)) {
      throw new Error('sync.deleteItem.revision must be a non-negative integer')
    }
    if (typeof raw.etag !== 'string' || raw.etag.length > PLUGIN_SYNC_LIMITS.maxEtagChars) {
      throw new Error('sync.deleteItem.etag must be a string')
    }
    if (!isNonNegativeFinite(raw.tombstoneExpiresAt)) {
      throw new Error('sync.deleteItem.tombstoneExpiresAt must be a non-negative number')
    }
    return {
      ok: true,
      revision: raw.revision,
      etag: raw.etag,
      tombstoneExpiresAt: raw.tombstoneExpiresAt,
    }
  }
  if (raw.conflict !== true) {
    throw new Error('sync.deleteItem failure must declare conflict: true')
  }
  if (
    typeof raw.currentEtag !== 'string' ||
    raw.currentEtag.length > PLUGIN_SYNC_LIMITS.maxEtagChars
  ) {
    throw new Error('sync.deleteItem.currentEtag must be a string')
  }
  if (!isNonNegativeInt(raw.currentRevision)) {
    throw new Error('sync.deleteItem.currentRevision must be a non-negative integer')
  }
  const reason = DELETE_FAILURES.find((known) => known === raw.reason)
  return {
    ok: false,
    conflict: true,
    currentEtag: raw.currentEtag,
    currentRevision: raw.currentRevision,
    ...(reason ? { reason } : {}),
    ...(isPositiveInt(raw.currentGeneration) ? { currentGeneration: raw.currentGeneration } : {}),
  }
}

/** 严格校验 `sync.resetVault` 返回值。 */
export function parsePluginSyncResetVault(raw: unknown): PluginSyncResetVaultResult {
  if (!isRecord(raw)) throw new Error('sync.resetVault must return an object')
  if (!isPositiveInt(raw.generation)) {
    throw new Error('sync.resetVault.generation must be a positive integer')
  }
  if (!isNonNegativeInt(raw.nextRevision)) {
    throw new Error('sync.resetVault.nextRevision must be a non-negative integer')
  }
  if (!isNonNegativeFinite(raw.updatedAt)) {
    throw new Error('sync.resetVault.updatedAt must be a non-negative number')
  }
  return {
    generation: raw.generation,
    nextRevision: raw.nextRevision,
    updatedAt: raw.updatedAt,
  }
}
