// 配置 E2EE 云同步渲染层状态 Store，以及设置页三态推导、格式化与三大原生弹窗交互纯函数。

import { create } from 'zustand'
import {
  isSyncMasterKeyExistsError,
  type ConfigSyncBotTakeoverFallback,
  type ConfigSyncConflictItem,
  type ConfigSyncConflictStrategy,
  type ConfigSyncDomainKey,
  type ConfigSyncRecoveryCodeResult,
  type ConfigSyncResolveGateInput,
  type ConfigSyncState,
  type PendingExecutableApproval,
  type SyncHandoffDialogRole,
} from '@shared/config-sync'
import { useBotsStore } from './bots'
import { formatStorageBytes } from './remote-data-services'

export {
  buildSyncBackendOptions,
  isConfiguredSyncBackendAvailable,
  isOwnRelaySyncBackendId,
  isSyncMasterKeyExistsError,
  isUsingOwnRelaySyncBackend,
  isUsingPluginSyncBackend,
  listInstalledPluginBackends,
  OFFICIAL_SYNC_BACKEND_ID,
  OWN_RELAY_SYNC_BACKEND_ID,
  parseOwnRelaySyncBackendId,
  resolveFreePluginBackendRowState,
  resolveSyncHandoffDialogView,
  resolveSyncMasterStatusRowView,
  resolveSyncPageMode,
  shouldShowOnboardingBackendRow,
  shouldShowSyncRelayPushRow,
  SYNC_MASTER_KEY_EXISTS_CODE,
  SYNC_MASTER_KEY_EXISTS_MESSAGE,
  type FreePluginBackendRowState,
  type SyncBackendSelectOption,
  type SyncBackendUnavailableReason,
  type SyncHandoffDialogRole,
  type SyncHandoffDialogViewState,
  type SyncMasterStatusHeadline,
  type SyncMasterStatusRowView,
  type SyncMasterStatusTone,
  type SyncNowDisabledReason,
  type SyncPageMode,
} from '@shared/config-sync'

/** 主密钥弹窗打开时的初始焦点模式。 */
export type KeyDialogMode = 'recovery' | 'restore' | 'handoff'

/** 将主密钥指纹格式化为紧凑形式（`kt-xxxx…xxxx`）。 */
export function formatKeyFingerprint(fingerprint: string | null | undefined): string {
  const raw = fingerprint?.trim()
  if (!raw) return '—'
  const cleaned = raw.replace(/^kt-/i, '')
  if (cleaned.length <= 10) return `kt-${cleaned}`
  return `kt-${cleaned.slice(0, 4)}…${cleaned.slice(-4)}`
}

/** 计算云端密文库容量条百分比（启用后有数据至少显示 2% 便于视觉辨识）。 */
export function computeQuotaPercent(usedBytes: number, quotaBytes: number | null): number {
  if (!quotaBytes || quotaBytes <= 0 || usedBytes <= 0) return 0
  const ratio = (usedBytes / quotaBytes) * 100
  return Math.min(100, Math.max(2, Math.round(ratio)))
}

/** 格式化云端密文库用量文本（如 `1.4 MB / 20 GB`）。 */
export function formatQuotaSummary(usedBytes: number, quotaBytes: number | null): string {
  const used = formatStorageBytes(usedBytes)
  if (!quotaBytes || quotaBytes <= 0) return used
  return `${used} / ${formatStorageBytes(quotaBytes)}`
}

/** 将完整恢复码切分为 4 列等宽网格分段；优先复用后端返回的分段数组。 */
export function splitRecoverySegments(code: string, segments?: readonly string[]): string[] {
  if (segments && segments.length > 0) return [...segments]
  return code
    .trim()
    .split(/[\s-]+/)
    .filter((part) => part.length > 0)
}

/** 统计待本机确认可执行资产各类型数量，用于横幅摘要文案。 */
export interface GateCategoryCounts {
  total: number
  mcp: number
  plugin: number
  workflow: number
  sources: string[]
}

export function summarizePendingApprovals(
  items: readonly PendingExecutableApproval[],
): GateCategoryCounts {
  let mcp = 0
  let plugin = 0
  let workflow = 0
  const sources: string[] = []
  for (const item of items) {
    if (item.kind === 'mcp_stdio') mcp += 1
    else if (item.kind === 'plugin_code') plugin += 1
    else if (item.kind === 'workflow') workflow += 1
    const source = item.sourceDevice?.trim() ?? ''
    if (source && !sources.includes(source)) sources.push(source)
  }
  return { total: items.length, mcp, plugin, workflow, sources }
}

/** S6 门禁确认弹窗初始化选择集合（默认全选，用户可按条目反选）。 */
export function createInitialGateSelection(
  items: readonly PendingExecutableApproval[],
): Set<string> {
  return new Set(items.map((item) => item.id))
}

/** 切换 S6 门禁单条勾选状态（不可变更新）。 */
export function toggleGateSelection(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

/** 按用户勾选集合构造「确认并启用」或「拒绝所选」提交载荷，未勾选项保留待后续处理。 */
export function buildGateSubmitInput(
  items: readonly PendingExecutableApproval[],
  selected: ReadonlySet<string>,
  action: 'approve' | 'reject',
): ConfigSyncResolveGateInput {
  const chosenIds = items.filter((item) => selected.has(item.id)).map((item) => item.id)
  return action === 'approve'
    ? { approveIds: chosenIds, rejectIds: [] }
    : { approveIds: [], rejectIds: chosenIds }
}

/** 判定单个高危权限标签是否需要以红色危险徽章强调。 */
export function isHighRiskPermission(permission: string): boolean {
  const normalized = permission.trim().toLowerCase()
  return (
    normalized.includes('forward') ||
    normalized.includes('stream') ||
    normalized.includes('exec') ||
    normalized.includes('shell') ||
    normalized.includes('fs') ||
    normalized.includes('computer') ||
    normalized.includes('network')
  )
}

/** 决定主密钥弹窗应展示的面板模式。 */
export function resolveKeyDialogMode(
  state: ConfigSyncState | null,
  requested: KeyDialogMode,
): KeyDialogMode {
  if (state?.handoff && state.handoff.status === 'pending') {
    if (state.handoff.direction === 'incoming') return 'recovery'
    return 'handoff'
  }
  if (!state?.keyInitialized && requested === 'recovery') return 'restore'
  return requested
}

/** 读取冲突列表中当前应当选中的冲突 ID。 */
export function pickActiveConflict(
  conflicts: readonly ConfigSyncConflictItem[],
  currentId: string | null,
): ConfigSyncConflictItem | null {
  if (conflicts.length === 0) return null
  if (currentId) {
    const matched = conflicts.find((item) => item.id === currentId)
    if (matched) return matched
  }
  return conflicts[0] ?? null
}

/** 格式化相对时间（分钟/小时/天，用于最近同步与冲突时间提示）。 */
export function describeAgeBucket(
  timestampMs: number | null,
  nowMs: number,
):
  | { kind: 'none' }
  | { kind: 'justNow' }
  | { kind: 'minutes'; count: number }
  | { kind: 'hours'; count: number }
  | { kind: 'days'; count: number } {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return { kind: 'none' }
  const diffMs = Math.max(0, nowMs - timestampMs)
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return { kind: 'justNow' }
  if (minutes < 60) return { kind: 'minutes', count: minutes }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return { kind: 'hours', count: hours }
  return { kind: 'days', count: Math.floor(hours / 24) }
}

export interface ConfigSyncStore {
  state: ConfigSyncState | null
  loaded: boolean
  busy: string | null
  actionError: string | null
  actionErrorFor: string | null
  latestRecovery: ConfigSyncRecoveryCodeResult | null
  setActionError: (message: string | null, action?: string | null) => void
  clearRecoveryCache: () => void
  refresh: () => Promise<void>
  enableFresh: () => Promise<ConfigSyncRecoveryCodeResult>
  restoreWithRecoveryCode: (code: string) => Promise<void>
  requestKeyHandoff: (targetHostId?: string) => Promise<void>
  approveKeyHandoff: (requestId: string) => Promise<void>
  rejectKeyHandoff: (requestId: string) => Promise<void>
  loadRecoveryCode: () => Promise<ConfigSyncRecoveryCodeResult>
  setEnabled: (enabled: boolean) => Promise<void>
  setDomainEnabled: (domain: ConfigSyncDomainKey, enabled: boolean) => Promise<void>
  setBotPersonasBackupOnly: (backupOnly: boolean) => Promise<void>
  takeoverBot: (botId: string, fallback?: ConfigSyncBotTakeoverFallback) => Promise<string>
  setRelayPushEnabled: (enabled: boolean) => Promise<void>
  setAutoTrustKeyHandoff: (enabled: boolean) => Promise<void>
  setRequireExecutableGate: (enabled: boolean) => Promise<void>
  setBackend: (backendId: string, source?: 'own-relay' | 'plugin') => Promise<void>
  syncNow: () => Promise<void>
  resolveGateItems: (input: ConfigSyncResolveGateInput) => Promise<void>
  resolveConflict: (id: string, strategy: ConfigSyncConflictStrategy) => Promise<void>
  restoreSnapshot: (snapshotId: string) => Promise<void>
  resetCloudVault: () => Promise<void>
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function retainMatchingRecovery(
  prevRecovery: ConfigSyncRecoveryCodeResult | null,
  nextState: ConfigSyncState,
): ConfigSyncRecoveryCodeResult | null {
  if (!prevRecovery || !nextState.keyInitialized) return null
  if (nextState.keyFingerprint && prevRecovery.fingerprint !== nextState.keyFingerprint) {
    return null
  }
  return prevRecovery
}

function isDialogActionError(action: string | null): boolean {
  if (!action) return false
  return (
    action === 'restore-code' ||
    action === 'request-handoff' ||
    action === 'approve-handoff' ||
    action === 'reject-handoff' ||
    action === 'get-recovery' ||
    action === 'resolve-gate' ||
    action === 'reset-vault' ||
    action.startsWith('conflict:') ||
    action.startsWith('snapshot:')
  )
}

export const useConfigSyncStore = create<ConfigSyncStore>()((set) => {
  const runAction = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    set({ busy: name, actionError: null, actionErrorFor: null })
    try {
      return await fn()
    } catch (error) {
      set({ actionError: errorMessageOf(error), actionErrorFor: name })
      throw error
    } finally {
      set({ busy: null })
    }
  }

  return {
    state: null,
    loaded: false,
    busy: null,
    actionError: null,
    actionErrorFor: null,
    latestRecovery: null,
    setActionError: (message, action = null) =>
      set({ actionError: message, actionErrorFor: message ? action : null }),
    clearRecoveryCache: () => set({ latestRecovery: null }),
    refresh: async () => {
      try {
        const next = await window.kettu.configSync.getState()
        set((prev) => ({
          state: next,
          loaded: true,
          latestRecovery: retainMatchingRecovery(prev.latestRecovery, next),
        }))
      } catch (error) {
        console.warn('读取配置云同步状态失败', error)
        set({ loaded: true })
      }
    },
    enableFresh: async () => {
      set({ busy: 'enable-fresh', actionError: null, actionErrorFor: null })
      try {
        const { state, recovery } = await window.kettu.configSync.enableFresh()
        set({ state, latestRecovery: recovery, loaded: true })
        return recovery
      } catch (error) {
        if (isSyncMasterKeyExistsError(error)) {
          // Concurrent key creation or stale UI state: refresh immediately so the settings page
          // switches back to the management view and lets the caller display a localized notice.
          try {
            const next = await window.kettu.configSync.getState()
            set((prev) => ({
              state: next,
              loaded: true,
              latestRecovery: retainMatchingRecovery(prev.latestRecovery, next),
              actionError: null,
              actionErrorFor: null,
            }))
          } catch {
            set({ actionError: errorMessageOf(error), actionErrorFor: 'enable-fresh' })
          }
          throw error
        }
        set({ actionError: errorMessageOf(error), actionErrorFor: 'enable-fresh' })
        throw error
      } finally {
        set({ busy: null })
      }
    },
    restoreWithRecoveryCode: (code) =>
      runAction('restore-code', async () => {
        const state = await window.kettu.configSync.restoreWithRecoveryCode(code)
        set({ state, latestRecovery: null, loaded: true })
      }),
    requestKeyHandoff: (targetHostId) =>
      runAction('request-handoff', async () => {
        const state = await window.kettu.configSync.requestKeyHandoff(targetHostId)
        set({ state, loaded: true })
      }),
    approveKeyHandoff: (requestId) =>
      runAction('approve-handoff', async () => {
        const state = await window.kettu.configSync.approveKeyHandoff(requestId)
        set({ state, loaded: true })
      }),
    rejectKeyHandoff: (requestId) =>
      runAction('reject-handoff', async () => {
        const state = await window.kettu.configSync.rejectKeyHandoff(requestId)
        set({ state, loaded: true })
      }),
    loadRecoveryCode: () =>
      runAction('get-recovery', async () => {
        const recovery = await window.kettu.configSync.getRecoveryCode()
        set({ latestRecovery: recovery })
        return recovery
      }),
    setEnabled: (enabled) =>
      runAction('set-enabled', async () => {
        const state = await window.kettu.configSync.setEnabled(enabled)
        set({ state, loaded: true })
      }),
    setDomainEnabled: (domain, enabled) =>
      runAction(`domain:${domain}`, async () => {
        const state = await window.kettu.configSync.setDomainEnabled(domain, enabled)
        set({ state, loaded: true })
      }),
    setBotPersonasBackupOnly: (backupOnly) =>
      runAction('bot-personas-backup-only', async () => {
        const state = await window.kettu.configSync.setBotPersonasBackupOnly(backupOnly)
        set({ state, loaded: true })
      }),
    takeoverBot: (botId, fallback) =>
      runAction(`takeover:${botId}`, async () => {
        const { botId: takenId, state } = await window.kettu.configSync.takeoverBot(botId, fallback)
        set({ state, loaded: true })
        await useBotsStore
          .getState()
          .load(null)
          .catch(() => {})
        return takenId
      }),
    setRelayPushEnabled: (enabled) =>
      runAction('relay-push', async () => {
        const state = await window.kettu.configSync.setRelayPushEnabled(enabled)
        set({ state, loaded: true })
      }),
    setAutoTrustKeyHandoff: (enabled) =>
      runAction('auto-trust-handoff', async () => {
        const state = await window.kettu.configSync.setAutoTrustKeyHandoff(enabled)
        set({ state, loaded: true })
      }),
    setRequireExecutableGate: (enabled) =>
      runAction('require-executable-gate', async () => {
        const state = await window.kettu.configSync.setRequireExecutableGate(enabled)
        set({ state, loaded: true })
      }),
    setBackend: (backendId, source) =>
      runAction(source ? `set-backend:${source}` : 'set-backend', async () => {
        const state = await window.kettu.configSync.setBackend(backendId)
        set({ state, loaded: true })
      }),
    syncNow: () =>
      runAction('sync-now', async () => {
        const state = await window.kettu.configSync.syncNow()
        set({ state, loaded: true })
      }),
    resolveGateItems: (input) =>
      runAction('resolve-gate', async () => {
        const state = await window.kettu.configSync.resolveGateItems(input)
        set({ state, loaded: true })
      }),
    resolveConflict: (id, strategy) =>
      runAction(`conflict:${id}`, async () => {
        const state = await window.kettu.configSync.resolveConflict({ id, strategy })
        set({ state, loaded: true })
      }),
    restoreSnapshot: (snapshotId) =>
      runAction(`snapshot:${snapshotId}`, async () => {
        const state = await window.kettu.configSync.restoreSnapshot(snapshotId)
        set({ state, loaded: true })
      }),
    resetCloudVault: () =>
      runAction('reset-vault', async () => {
        try {
          const state = await window.kettu.configSync.resetCloudVault()
          set({ state, latestRecovery: null, loaded: true })
        } catch (error) {
          // Re-read current state so partial failures after remote reset reflect reality in UI.
          await window.kettu.configSync
            .getState()
            .then((state) => {
              set((prev) => ({
                state,
                loaded: true,
                latestRecovery: retainMatchingRecovery(prev.latestRecovery, state),
              }))
            })
            .catch(() => {})
          throw error
        }
      }),
  }
})

let initialized = false

/** 在桌面端启动时订阅配置云同步状态变更并读取初始快照。 */
export async function initConfigSync(): Promise<void> {
  if (initialized) return
  initialized = true
  window.kettu.configSync.onChange((state) => {
    useConfigSyncStore.setState((prev) => ({
      state,
      loaded: true,
      latestRecovery: retainMatchingRecovery(prev.latestRecovery, state),
      ...(state.keyInitialized && prev.actionErrorFor === 'enable-fresh'
        ? { actionError: null, actionErrorFor: null }
        : {}),
    }))
  })
  await useConfigSyncStore.getState().refresh()
}

export type ActiveSyncDialog =
  | null
  | { kind: 'gate' }
  | { kind: 'key'; mode: KeyDialogMode; handoffRole?: SyncHandoffDialogRole }
  | { kind: 'conflict' }
  | { kind: 'reset' }

interface SyncDialogStore {
  dialog: ActiveSyncDialog
  openGate: () => void
  openKey: (mode: KeyDialogMode, handoffRole?: SyncHandoffDialogRole) => void
  openConflict: () => void
  openReset: () => void
  close: () => void
}

/** 统一管理云同步设置页弹窗开关，保证同一时刻只挂载单一弹窗实例。 */
export const useSyncDialogStore = create<SyncDialogStore>()((set) => ({
  dialog: null,
  openGate: () => set({ dialog: { kind: 'gate' } }),
  openKey: (mode, handoffRole) =>
    set({
      dialog: {
        kind: 'key',
        mode,
        ...(mode === 'handoff'
          ? {
              handoffRole:
                handoffRole ??
                (useConfigSyncStore.getState().state?.keyInitialized ? 'send' : 'receive'),
            }
          : {}),
      },
    }),
  openConflict: () => set({ dialog: { kind: 'conflict' } }),
  openReset: () => {
    useConfigSyncStore.getState().setActionError(null)
    set({ dialog: { kind: 'reset' } })
  },
  close: () => {
    const store = useConfigSyncStore.getState()
    if (isDialogActionError(store.actionErrorFor)) {
      store.setActionError(null)
    }
    set({ dialog: null })
  },
}))
