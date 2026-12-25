// 配置 E2EE 云同步三大原生 SettingsDialog 弹窗与重置加密库确认对话框：
// 1. SyncGateDialog：S6 新机可执行资产汇总确认卡（本地 MCP 命令 / Tier 3 原生插件 / 新或变更 Workflow）；
// 2. SyncKeyDialog：S5 256-bit 恢复码四列等宽网格 + 恢复码恢复 + Noise 6 位安全码在线设备转交；
// 3. SyncConflictSnapshotDialog：并发文本冲突左右双栏对比（保留本机 / 采用远端 / 两份都保留）与最近 10 份本地快照回滚；
// 4. SyncResetVaultDialog：重置云端加密库危险操作二次确认。

import { useEffect, useState } from 'react'
import {
  Alert02Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  File02Icon,
  GitBranchIcon,
  Plug01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  ConfigSyncConflictStrategy,
  PendingExecutableApproval,
  SyncBackupSnapshot,
} from '@shared/config-sync'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { copyText } from '@renderer/lib/copy-text'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import {
  buildGateSubmitInput,
  createInitialGateSelection,
  describeAgeBucket,
  formatKeyFingerprint,
  isHighRiskPermission,
  resolveKeyDialogMode,
  resolveSyncActionErrorTarget,
  resolveSyncHandoffDialogView,
  splitRecoverySegments,
  syncActionErrorForTarget,
  toggleGateSelection,
  useConfigSyncStore,
  useSyncDialogStore,
  type KeyDialogMode,
  type SyncHandoffDialogRole,
} from '@renderer/stores/config-sync'
import { formatStorageBytes } from '@renderer/stores/remote-data-services'
import { ControlError, Pill, SetButton } from './controls'
import { syncConflictBadge, syncConflictTitle, syncSnapshotKind } from './sync-labels'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from './settings-dialog'

function useFormatRelativeAge() {
  const { t } = useTranslation('settings')
  const now = useNow()
  return (ts: number | null): string => {
    const bucket = describeAgeBucket(ts, now)
    if (bucket.kind === 'justNow') return t('sync.age.justNow')
    if (bucket.kind === 'minutes') return t('sync.age.minutesAgo', { count: bucket.count })
    if (bucket.kind === 'hours') return t('sync.age.hoursAgo', { count: bucket.count })
    if (bucket.kind === 'days') return t('sync.age.daysAgo', { count: bucket.count })
    return ''
  }
}

function formatClockTime(ts: number): string {
  const date = new Date(ts)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function formatSnapshotTime(ts: number, todayLabel: string, yesterdayLabel: string): string {
  const date = new Date(ts)
  const now = new Date()
  const time = formatClockTime(ts)
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return `${todayLabel} ${time}`
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  if (isYesterday) return `${yesterdayLabel} ${time}`
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${mm}-${dd} ${time}`
}

/** 根据待审批可执行资产类型渲染对应图标。 */
function GateItemIcon({ kind }: { kind: PendingExecutableApproval['kind'] }) {
  if (kind === 'mcp_stdio') return <Icon icon={ComputerTerminal01Icon} size={14} />
  if (kind === 'plugin_code') return <Icon icon={Plug01Icon} size={14} />
  return <Icon icon={GitBranchIcon} size={14} />
}

/** 3.1 S6 新机可执行资产汇总确认弹窗内容（随打开按列表键重初始化勾选集合）。 */
function SyncGateDialogBody({
  items,
  onClose,
}: {
  items: readonly PendingExecutableApproval[]
  onClose: () => void
}) {
  const { t } = useTranslation('settings')
  const busy = useConfigSyncStore((s) => s.busy)
  const actionError = useConfigSyncStore((s) =>
    syncActionErrorForTarget(s.actionError, s.actionErrorFor, 'dialog-gate'),
  )
  const resolveGateItems = useConfigSyncStore((s) => s.resolveGateItems)
  const formatAge = useFormatRelativeAge()
  const [selected, setSelected] = useState<Set<string>>(() => createInitialGateSelection(items))

  const selectedCount = items.filter((item) => selected.has(item.id)).length
  const submitting = busy === 'resolve-gate'

  const submit = async (action: 'approve' | 'reject') => {
    const input = buildGateSubmitInput(items, selected, action)
    if (input.approveIds.length === 0 && input.rejectIds.length === 0) return
    try {
      await resolveGateItems(input)
      if (useConfigSyncStore.getState().state?.pendingApprovals.length === 0) onClose()
    } catch {
      // Error is stored in actionError and displayed inside the dialog.
    }
  }

  return (
    <SettingsDialogContent className="ks-dialog--wide">
      <SettingsDialogHeader title={t('sync.dialogs.gate.title')}>
        {t('sync.dialogs.gate.description', { count: items.length })}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {items.length === 0 ? (
          <div className="ks-empty-note">{t('sync.dialogs.gate.empty')}</div>
        ) : (
          <div className="ks-dialog-list">
            {items.map((item) => {
              const checked = selected.has(item.id)
              const kindLabel =
                item.kind === 'mcp_stdio'
                  ? t('sync.dialogs.gate.kindMcp')
                  : item.kind === 'plugin_code'
                    ? t('sync.dialogs.gate.kindPlugin')
                    : t('sync.dialogs.gate.kindWorkflow')
              const ageText = formatAge(item.createdAt)
              const sourceLabel = item.sourceDevice?.trim() || ''
              const sourceText = sourceLabel
                ? ageText
                  ? t('sync.dialogs.gate.sourceWithAge', {
                      device: sourceLabel,
                      age: ageText,
                    })
                  : t('sync.dialogs.gate.source', { device: sourceLabel })
                : ageText
              const commandLine = item.command
                ? [item.command, ...(item.args ?? [])].join(' ').trim()
                : null

              return (
                <div key={item.id} className="ks-gate-card">
                  <Checkbox
                    checked={checked}
                    aria-label={item.itemId}
                    onCheckedChange={() =>
                      setSelected((prev) => toggleGateSelection(prev, item.id))
                    }
                  />
                  <div>
                    <div className="ks-gate-card__head">
                      <span className="ks-gate-card__title">
                        <GateItemIcon kind={item.kind} />
                        <span>{item.itemId}</span>
                        <Pill>{kindLabel}</Pill>
                      </span>
                      {sourceText && <span className="ks-gate-card__src">{sourceText}</span>}
                    </div>

                    {commandLine && (
                      <div className="ks-gate-card__cmd" data-selectable="">
                        {commandLine}
                      </div>
                    )}

                    {item.permissions && item.permissions.length > 0 && (
                      <div className="ks-gate-card__perms">
                        <span>{t('sync.dialogs.gate.permissionsLabel')}</span>
                        {item.permissions.map((perm) => (
                          <Pill
                            key={perm}
                            className={isHighRiskPermission(perm) ? 'ks-badge-danger' : undefined}
                          >
                            {perm}
                          </Pill>
                        ))}
                      </div>
                    )}

                    <div className="ks-gate-card__note">
                      {item.kind === 'mcp_stdio'
                        ? t('sync.dialogs.gate.noteMcp')
                        : item.kind === 'plugin_code'
                          ? t('sync.dialogs.gate.notePlugin')
                          : t('sync.dialogs.gate.noteWorkflow')}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        <ControlError error={actionError} wrap />
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          items.length > 0 ? (
            <SetButton
              variant="ghost"
              size="md"
              disabled={selectedCount === 0 || submitting}
              onClick={() => void submit('reject')}
            >
              {t('sync.dialogs.gate.rejectSelected')}
            </SetButton>
          ) : undefined
        }
      >
        <SetButton variant="secondary" size="md" onClick={onClose}>
          {t('sync.dialogs.gate.later')}
        </SetButton>
        {items.length > 0 && (
          <SetButton
            variant="primary"
            size="md"
            loading={submitting}
            disabled={selectedCount === 0}
            onClick={() => void submit('approve')}
          >
            {t('sync.dialogs.gate.approveSelected', { count: selectedCount })}
          </SetButton>
        )}
      </SettingsDialogFooter>
    </SettingsDialogContent>
  )
}

/** 3.1 S6 新机可执行资产汇总确认弹窗外壳。 */
function SyncGateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const items = useConfigSyncStore((s) => s.state?.pendingApprovals)
  const stableItems = items ?? []
  const selectionKey = stableItems.map((item) => item.id).join(',')

  return (
    <Dialog protected surface="permission" open={open} onOpenChange={(next) => !next && onClose()}>
      {open && <SyncGateDialogBody key={selectionKey} items={stableItems} onClose={onClose} />}
    </Dialog>
  )
}

/** 3.2 S5 端到端加密同步主密钥弹窗内容（仅在打开时挂载以自动初始化表单与读取恢复码）。 */
function SyncKeyDialogBody({
  initialMode,
  initialHandoffRole,
  onClose,
}: {
  initialMode: KeyDialogMode
  initialHandoffRole?: SyncHandoffDialogRole
  onClose: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const actionError = useConfigSyncStore((s) =>
    syncActionErrorForTarget(s.actionError, s.actionErrorFor, 'dialog-key'),
  )
  const latestRecovery = useConfigSyncStore((s) => s.latestRecovery)
  const loadRecoveryCode = useConfigSyncStore((s) => s.loadRecoveryCode)
  const restoreWithRecoveryCode = useConfigSyncStore((s) => s.restoreWithRecoveryCode)
  const requestKeyHandoff = useConfigSyncStore((s) => s.requestKeyHandoff)
  const approveKeyHandoff = useConfigSyncStore((s) => s.approveKeyHandoff)
  const rejectKeyHandoff = useConfigSyncStore((s) => s.rejectKeyHandoff)
  const setActionError = useConfigSyncStore((s) => s.setActionError)
  const openKey = useSyncDialogStore((s) => s.openKey)

  const [mode, setMode] = useState<KeyDialogMode>(() => resolveKeyDialogMode(state, initialMode))
  const [handoffRole, setHandoffRole] = useState<SyncHandoffDialogRole | undefined>(
    initialHandoffRole,
  )
  const [restoreInput, setRestoreInput] = useState('')
  const [copied, setCopied] = useState(false)

  const keyInitialized = state?.keyInitialized ?? false
  const hasCachedRecovery = latestRecovery !== null

  useEffect(() => {
    if (mode === 'recovery' && keyInitialized && !hasCachedRecovery) {
      void loadRecoveryCode().catch(() => {})
    }
  }, [mode, keyInitialized, hasCachedRecovery, loadRecoveryCode])

  const segments = latestRecovery
    ? splitRecoverySegments(latestRecovery.recoveryCode, latestRecovery.segments)
    : []
  const fingerprint = formatKeyFingerprint(
    latestRecovery?.fingerprint ?? state?.keyFingerprint ?? null,
  )
  // A transfer that ended before the dialog opened says nothing about replacing the key now.
  const [endedHandoffId] = useState(() =>
    state?.keyInitialized && state.handoff?.status !== 'pending' ? state.handoff?.requestId : null,
  )
  const handoffView = resolveSyncHandoffDialogView(
    state?.handoff && state.handoff.requestId === endedHandoffId
      ? { ...state, handoff: null }
      : state,
    handoffRole,
  )
  const pendingIncoming = handoffView.pendingIncomingHandoff
  const outgoingHandoff = handoffView.outgoingHandoff
  const onlinePeers = state?.onlinePeers ?? []

  const clearKeyDialogError = () => {
    if (
      resolveSyncActionErrorTarget(useConfigSyncStore.getState().actionErrorFor) === 'dialog-key'
    ) {
      setActionError(null)
    }
  }

  const showReceive = () => {
    clearKeyDialogError()
    setRestoreInput('')
    setHandoffRole('receive')
    setMode('handoff')
  }

  const showRestore = () => {
    clearKeyDialogError()
    setRestoreInput('')
    setMode('restore')
  }

  const copyRecovery = async () => {
    if (!latestRecovery?.recoveryCode) return
    if (!(await copyText(latestRecovery.recoveryCode))) {
      setActionError(t('common:copyFailed'), 'copy-recovery')
      return
    }
    clearKeyDialogError()
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }

  const handleRestoreSubmit = async () => {
    const trimmed = restoreInput.trim()
    if (!trimmed) return
    const replacingExistingKey = keyInitialized
    try {
      await restoreWithRecoveryCode(trimmed)
      if (replacingExistingKey) {
        toast(t('sync.dialogs.key.replaceSuccessToast'), undefined, { tone: 'success' })
      }
      onClose()
    } catch {
      // Error is stored in actionError and displayed inside the dialog.
    }
  }

  return (
    <SettingsDialogContent className="ks-dialog">
      <SettingsDialogHeader title={t('sync.dialogs.key.title')}>
        {t('sync.dialogs.key.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {/* Mode 1: view 256-bit recovery code (only when a master key is initialized). */}
        {mode === 'recovery' && keyInitialized && (
          <div className="ks-key-box">
            <div className="ks-key-head">
              <span className="ks-key-head__label">{t('sync.dialogs.key.recoveryLabel')}</span>
              <SetButton
                variant="secondary"
                size="sm"
                icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
                disabled={!latestRecovery}
                onClick={() => void copyRecovery()}
              >
                {copied ? t('sync.dialogs.key.copied') : t('sync.dialogs.key.copyCode')}
              </SetButton>
            </div>
            {segments.length > 0 ? (
              <div className="ks-key-grid" data-selectable="">
                {segments.map((seg, index) => (
                  <span key={`${seg}-${index}`} className="ks-key-seg">
                    {seg}
                  </span>
                ))}
              </div>
            ) : (
              <div className="ks-empty-note">{t('sync.dialogs.key.loadingCode')}</div>
            )}
            <div className="ks-key-warn">
              <Icon icon={Alert02Icon} size={15} />
              <span>{t('sync.dialogs.key.zeroKnowledgeWarn')}</span>
            </div>
            <div className="ks-handoff-actions">
              <SetButton variant="ghost" size="sm" onClick={showReceive}>
                {t('sync.onboarding.handoffFromPeer')}
              </SetButton>
              {!isWeb && (
                <SetButton variant="ghost" size="sm" onClick={showRestore}>
                  {t('sync.dialogs.key.replaceWithRecoveryCode')}
                </SetButton>
              )}
            </div>
          </div>
        )}

        {/* Mode 2: enter a 256-bit recovery code to restore or replace the local master key. */}
        {mode === 'restore' && (
          <div className="ks-key-box">
            <div className="ks-key-head">
              <span className="ks-key-head__label">
                {keyInitialized
                  ? t('sync.dialogs.key.replaceLabel')
                  : t('sync.dialogs.key.restoreLabel')}
              </span>
            </div>
            {keyInitialized && (
              <div className="ks-key-warn">
                <Icon icon={Alert02Icon} size={15} />
                <span>{t('sync.dialogs.key.replaceWarn')}</span>
              </div>
            )}
            <textarea
              className="ks-key-input"
              value={restoreInput}
              placeholder={t('sync.dialogs.key.restorePlaceholder')}
              aria-label={
                keyInitialized
                  ? t('sync.dialogs.key.replaceLabel')
                  : t('sync.dialogs.key.restoreLabel')
              }
              spellCheck={false}
              onChange={(e) => setRestoreInput(e.target.value)}
            />
            <div className="ks-handoff-actions">
              {keyInitialized && (
                <SetButton
                  variant="ghost"
                  size="sm"
                  disabled={busy === 'restore-code'}
                  onClick={() => {
                    clearKeyDialogError()
                    setRestoreInput('')
                    setMode('recovery')
                  }}
                >
                  {t('sync.dialogs.key.backToRecovery')}
                </SetButton>
              )}
              {keyInitialized && (
                <SetButton
                  variant="ghost"
                  size="sm"
                  disabled={busy === 'restore-code'}
                  onClick={showReceive}
                >
                  {t('sync.onboarding.handoffFromPeer')}
                </SetButton>
              )}
              <SetButton
                variant="primary"
                size="sm"
                loading={busy === 'restore-code'}
                disabled={restoreInput.trim().length < 16}
                onClick={() => void handleRestoreSubmit()}
              >
                {keyInitialized
                  ? t('sync.dialogs.key.replaceSubmit')
                  : t('sync.dialogs.key.restoreSubmit')}
              </SetButton>
            </div>
          </div>
        )}

        {/* Incoming Noise 6-digit SAS confirmation card. */}
        {pendingIncoming && (
          <div className="ks-handoff-box">
            <div className="ks-handoff-top">
              <div>
                <div className="ks-handoff-title">{t('sync.dialogs.key.incomingTitle')}</div>
                <div className="ks-handoff-sub">
                  {t('sync.dialogs.key.incomingSubtitle', {
                    device: pendingIncoming.peerDeviceName,
                    via: pendingIncoming.viaLabel,
                  })}
                </div>
              </div>
              <Pill className="ks-badge-warn">{t('sync.dialogs.key.waitingConfirm')}</Pill>
            </div>
            <div className="ks-handoff-sas-row">
              <span className="ks-handoff-sas-hint">{t('sync.dialogs.key.sasHintIncoming')}</span>
              <span className="ks-sas-code" data-selectable="">
                {pendingIncoming.sasCode}
              </span>
            </div>
            <div className="ks-handoff-actions">
              <SetButton
                variant="ghost"
                size="sm"
                loading={busy === 'reject-handoff'}
                onClick={() => void rejectKeyHandoff(pendingIncoming.requestId).catch(() => {})}
              >
                {t('sync.dialogs.key.rejectHandoff')}
              </SetButton>
              <SetButton
                variant="primary"
                size="sm"
                loading={busy === 'approve-handoff'}
                onClick={() => void approveKeyHandoff(pendingIncoming.requestId).catch(() => {})}
              >
                {t('sync.dialogs.key.approveHandoff')}
              </SetButton>
            </div>
          </div>
        )}

        {/* Mode 3: online paired-device Noise handoff (source send or target receive). */}
        {mode === 'handoff' && (
          <div className="ks-handoff-box">
            <div className="ks-handoff-top">
              <div>
                <div className="ks-handoff-title">
                  {handoffView.role === 'send'
                    ? t('sync.dialogs.key.handoffToNewTitle')
                    : t('sync.dialogs.key.handoffFromPeerTitle')}
                </div>
                <div className="ks-handoff-sub">
                  {handoffView.role === 'send'
                    ? t('sync.dialogs.key.handoffToNewDesc')
                    : t('sync.dialogs.key.handoffFromPeerDesc')}
                </div>
              </div>
              {outgoingHandoff?.status === 'pending' && (
                <Pill className="ks-badge-warn">{t('sync.dialogs.key.waitingConfirm')}</Pill>
              )}
            </div>

            {keyInitialized && handoffView.showPeerList && (
              <div className="ks-key-warn">
                <Icon icon={Alert02Icon} size={15} />
                <span>{t('sync.dialogs.key.receiveWarn')}</span>
              </div>
            )}

            {outgoingHandoff && (
              <div className="ks-handoff-sas-row">
                <span className="ks-handoff-sas-hint">
                  {outgoingHandoff.status === 'pending'
                    ? t('sync.dialogs.key.sasHintOutgoing', {
                        device: outgoingHandoff.peerDeviceName,
                      })
                    : outgoingHandoff.status === 'completed'
                      ? t('sync.dialogs.key.handoffDone')
                      : (outgoingHandoff.error ?? t('sync.dialogs.key.handoffFailed'))}
                </span>
                <span className="ks-sas-code" data-selectable="">
                  {outgoingHandoff.sasCode}
                </span>
              </div>
            )}

            {handoffView.showPeerList &&
              (onlinePeers.length === 0 ? (
                <div className="ks-empty-note">{t('sync.dialogs.key.noOnlinePeers')}</div>
              ) : (
                <div className="ks-peer-list">
                  {onlinePeers.map((peer) => (
                    <div key={peer.hostId} className="ks-peer-row">
                      <div>
                        <div className="ks-peer-row__name">{peer.name}</div>
                        <div className="ks-peer-row__meta">{peer.platform}</div>
                      </div>
                      <SetButton
                        variant="secondary"
                        size="sm"
                        loading={busy === 'request-handoff'}
                        onClick={() => void requestKeyHandoff(peer.hostId).catch(() => {})}
                      >
                        {t('sync.dialogs.key.requestFromPeer')}
                      </SetButton>
                    </div>
                  ))}
                </div>
              ))}

            {handoffView.showWaitingNewDeviceHint && (
              <div className="ks-empty-note">{t('sync.dialogs.key.waitingNewDeviceHint')}</div>
            )}

            {keyInitialized && handoffView.showPeerList && !isWeb && (
              <div className="ks-handoff-actions">
                <SetButton variant="ghost" size="sm" onClick={showRestore}>
                  {t('sync.dialogs.key.switchToRestore')}
                </SetButton>
              </div>
            )}
          </div>
        )}

        <ControlError error={actionError} wrap />
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          keyInitialized ? (
            <span className="k-fact k-mono">
              {t('sync.crypto.fingerprintLabel', { fingerprint })}
            </span>
          ) : (
            <SetButton
              variant="ghost"
              size="sm"
              onClick={() => {
                if (mode === 'restore') {
                  openKey('handoff', 'receive')
                  setHandoffRole('receive')
                  setMode('handoff')
                } else {
                  openKey('restore')
                  setMode('restore')
                }
              }}
            >
              {mode === 'restore'
                ? t('sync.dialogs.key.switchToHandoff')
                : t('sync.dialogs.key.switchToRestore')}
            </SetButton>
          )
        }
      >
        <SetButton variant="secondary" size="md" onClick={onClose}>
          {t('sync.dialogs.key.done')}
        </SetButton>
      </SettingsDialogFooter>
    </SettingsDialogContent>
  )
}

/** 3.2 S5 端到端加密同步主密钥弹窗外壳。 */
function SyncKeyDialog({
  open,
  initialMode,
  initialHandoffRole,
  onClose,
}: {
  open: boolean
  initialMode: KeyDialogMode
  initialHandoffRole?: SyncHandoffDialogRole
  onClose: () => void
}) {
  return (
    <Dialog
      protected
      surface="secret-entry"
      open={open}
      onOpenChange={(next) => !next && onClose()}
    >
      {open && (
        <SyncKeyDialogBody
          initialMode={initialMode}
          initialHandoffRole={initialHandoffRole}
          onClose={onClose}
        />
      )}
    </Dialog>
  )
}

/** 3.3 文本并发冲突对比与最近 10 份本地回滚快照弹窗。 */
function SyncConflictSnapshotDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const actionError = useConfigSyncStore((s) =>
    syncActionErrorForTarget(s.actionError, s.actionErrorFor, 'dialog-conflict'),
  )
  const resolveConflict = useConfigSyncStore((s) => s.resolveConflict)
  const restoreSnapshot = useConfigSyncStore((s) => s.restoreSnapshot)
  const formatAge = useFormatRelativeAge()
  const [confirmSnapshot, setConfirmSnapshot] = useState<SyncBackupSnapshot | null>(null)

  const conflicts = state?.conflicts ?? []
  const snapshots = state?.snapshots ?? []
  const maxSnapshots = state?.maxSnapshots ?? 10
  const automaticCount = snapshots.filter((snapshot) => snapshot.automatic).length

  const handleResolve = (id: string, strategy: ConfigSyncConflictStrategy) => {
    void resolveConflict(id, strategy).catch(() => {})
  }

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
        <SettingsDialogContent className="ks-dialog--wide">
          <SettingsDialogHeader title={t('sync.dialogs.conflict.title')}>
            {t('sync.dialogs.conflict.description')}
          </SettingsDialogHeader>
          <SettingsDialogBody>
            {conflicts.length === 0 ? (
              <div className="ks-empty-note">{t('sync.dialogs.conflict.noConflicts')}</div>
            ) : (
              <div className="ks-dialog-list">
                {conflicts.map((conflict) => {
                  const resolving = busy === `conflict:${conflict.id}`
                  const ageText = formatAge(conflict.detectedAt)
                  return (
                    <div key={conflict.id} className="ks-gate-card ks-gate-card--single">
                      <div className="ks-gate-card__head">
                        <span className="ks-gate-card__title">
                          <Icon icon={File02Icon} size={14} />
                          <span>{syncConflictTitle(t, conflict)}</span>
                          <Pill className="ks-badge-warn">{syncConflictBadge(t, conflict)}</Pill>
                        </span>
                        {ageText && (
                          <span className="ks-gate-card__src">
                            {t('sync.dialogs.conflict.occurredAt', { age: ageText })}
                          </span>
                        )}
                      </div>
                      <div className="ks-diff-grid">
                        <div className="ks-diff-col">
                          <div className="ks-diff-col__head">
                            <b>
                              {t('sync.dialogs.conflict.localVersion', {
                                device: conflict.localDeviceName,
                              })}
                            </b>
                            <span>{formatClockTime(conflict.localUpdatedAt)}</span>
                          </div>
                          <pre data-selectable="">{conflict.localPreview}</pre>
                        </div>
                        <div className="ks-diff-col">
                          <div className="ks-diff-col__head">
                            <b>
                              {conflict.remoteDeviceName
                                ? t('sync.dialogs.conflict.remoteVersion', {
                                    device: conflict.remoteDeviceName,
                                  })
                                : t('sync.dialogs.conflict.remoteVersionUnnamed')}
                            </b>
                            <span>{formatClockTime(conflict.remoteUpdatedAt)}</span>
                          </div>
                          <pre data-selectable="">{conflict.remotePreview}</pre>
                        </div>
                      </div>
                      <div className="ks-diff-actions">
                        <SetButton
                          variant="secondary"
                          size="sm"
                          disabled={resolving}
                          onClick={() => handleResolve(conflict.id, 'local')}
                        >
                          {t('sync.dialogs.conflict.keepLocal')}
                        </SetButton>
                        <SetButton
                          variant="secondary"
                          size="sm"
                          disabled={resolving}
                          onClick={() => handleResolve(conflict.id, 'remote')}
                        >
                          {t('sync.dialogs.conflict.useRemote')}
                        </SetButton>
                        {conflict.canKeepBoth && (
                          <SetButton
                            variant="primary"
                            size="sm"
                            loading={resolving}
                            onClick={() => handleResolve(conflict.id, 'both')}
                          >
                            {t('sync.dialogs.conflict.keepBoth')}
                          </SetButton>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="ks-section-sublabel">
              {t('sync.dialogs.conflict.snapshotsTitle', { max: maxSnapshots })}
            </div>
            {snapshots.length === 0 ? (
              <div className="ks-empty-note">{t('sync.dialogs.conflict.noSnapshots')}</div>
            ) : (
              <div className="ks-snap-list">
                {snapshots.map((snap, index) => (
                  <div key={snap.id} className="ks-snap-row">
                    <div>
                      <b>
                        {formatSnapshotTime(
                          snap.createdAt,
                          t('sync.age.today'),
                          t('sync.age.yesterday'),
                        )}
                        {' · '}
                        {syncSnapshotKind(t, snap)}
                      </b>
                      <small>
                        {t('sync.dialogs.conflict.snapshotMeta', {
                          domains: snap.domains.join('、'),
                          size: formatStorageBytes(snap.sizeBytes),
                        })}
                      </small>
                    </div>
                    <SetButton
                      variant={index === 0 ? 'secondary' : 'ghost'}
                      size="sm"
                      loading={busy === `snapshot:${snap.id}`}
                      onClick={() => setConfirmSnapshot(snap)}
                    >
                      {t('sync.dialogs.conflict.restoreSnapshot')}
                    </SetButton>
                  </div>
                ))}
              </div>
            )}
            <ControlError error={actionError} wrap />
          </SettingsDialogBody>
          <SettingsDialogFooter
            start={
              <span className="k-fact">
                {t('sync.dialogs.conflict.snapshotCount', {
                  manual: snapshots.length - automaticCount,
                  automatic: automaticCount,
                  max: maxSnapshots,
                })}
              </span>
            }
          >
            <SetButton variant="secondary" size="md" onClick={onClose}>
              {t('sync.dialogs.conflict.close')}
            </SetButton>
          </SettingsDialogFooter>
        </SettingsDialogContent>
      </Dialog>

      {/* 快照回滚二次确认，防止误还原覆盖当前配置 */}
      <AlertDialog
        open={confirmSnapshot !== null}
        onOpenChange={(next) => !next && setConfirmSnapshot(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('sync.dialogs.conflict.confirmRestoreTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('sync.dialogs.conflict.confirmRestoreDesc', {
                kind: confirmSnapshot ? syncSnapshotKind(t, confirmSnapshot) : '',
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('sync.dialogs.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!confirmSnapshot) return
                const targetId = confirmSnapshot.id
                setConfirmSnapshot(null)
                void restoreSnapshot(targetId).catch(() => {})
              }}
            >
              {t('sync.dialogs.conflict.confirmRestoreAction')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** 重置云端加密库危险操作二次确认对话框。 */
function SyncResetVaultDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation('settings')
  const resetCloudVault = useConfigSyncStore((s) => s.resetCloudVault)

  const handleConfirm = () => {
    onClose()
    void resetCloudVault().catch(() => {
      // Error is stored in actionError and displayed on the Cloud Sync settings page.
    })
  }

  return (
    <AlertDialog
      protected
      surface="confirm"
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('sync.danger.confirmTitle')}</AlertDialogTitle>
          <AlertDialogDescription>{t('sync.danger.confirmDescription')}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('sync.dialogs.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={handleConfirm}>
            {t('sync.danger.confirmAction')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** 挂载在设置页中的云同步弹窗宿主组件。 */
export function SyncDialogsHost() {
  const dialog = useSyncDialogStore((s) => s.dialog)
  const close = useSyncDialogStore((s) => s.close)

  return (
    <>
      <SyncGateDialog open={dialog?.kind === 'gate'} onClose={close} />
      <SyncKeyDialog
        open={dialog?.kind === 'key'}
        initialMode={dialog?.kind === 'key' ? dialog.mode : 'recovery'}
        initialHandoffRole={dialog?.kind === 'key' ? dialog.handoffRole : undefined}
        onClose={close}
      />
      <SyncConflictSnapshotDialog open={dialog?.kind === 'conflict'} onClose={close} />
      <SyncResetVaultDialog open={dialog?.kind === 'reset'} onClose={close} />
    </>
  )
}
