// 设置 › 云同步 的行组件集合（仅导出 React 组件，分区定义位于 sync-section-def.tsx）。
// 严格遵循高保真稿布局与视觉红线：打开开关为 Kettu 蓝，绝不使用任何彩色左边框或左竖条。

import {
  CloudUploadIcon,
  ComputerPhoneSyncIcon,
  Key01Icon,
  RefreshIcon,
  Shield01Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Bar } from '@renderer/components/ui/bar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { errorMessage } from '@renderer/lib/host'
import { isHosted, isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import {
  buildSyncBackendOptions,
  computeQuotaPercent,
  describeAgeBucket,
  formatKeyFingerprint,
  formatQuotaSummary,
  isConfiguredSyncBackendAvailable,
  isOwnRelaySyncBackendId,
  isSyncMasterKeyExistsError,
  isUsingOwnRelaySyncBackend,
  isUsingPluginSyncBackend,
  OFFICIAL_SYNC_BACKEND_ID,
  resolveFreePluginBackendRowState,
  resolveSyncMasterStatusRowView,
  summarizePendingApprovals,
  syncActionErrorForTarget,
  useConfigSyncStore,
  useSyncDialogStore,
  type SyncActionErrorTarget,
  type SyncBackendUnavailableReason,
} from '@renderer/stores/config-sync'
import { toast } from '@renderer/components/ui/toast'
import { closeSettings, openBot, openMarketplace, openSettings } from '@renderer/stores/view'
import {
  ControlError,
  DangerButton,
  Pill,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from './controls'
import { syncConflictTitle } from './sync-labels'

function openSyncPluginsInMarketplace(): void {
  closeSettings()
  openMarketplace({ tab: 'plugins' })
}

/** Renders the store's action error only when it belongs to `target`. */
export function SyncActionError({
  target,
  wrap = false,
}: {
  target: SyncActionErrorTarget
  wrap?: boolean
}) {
  const error = useConfigSyncStore((s) =>
    syncActionErrorForTarget(s.actionError, s.actionErrorFor, target),
  )
  return <ControlError error={error} wrap={wrap} />
}

/** 状态页头部主开关与同步状态行。 */
export function SyncMasterStatusRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const syncNow = useConfigSyncStore((s) => s.syncNow)
  const setEnabled = useConfigSyncStore((s) => s.setEnabled)
  const openKey = useSyncDialogStore((s) => s.openKey)
  const now = useNow()

  if (!state) return null

  const bucket = describeAgeBucket(state.lastSyncAt, now)
  const ageText =
    bucket.kind === 'justNow'
      ? t('sync.age.justNow')
      : bucket.kind === 'minutes'
        ? t('sync.age.minutesAgo', { count: bucket.count })
        : bucket.kind === 'hours'
          ? t('sync.age.hoursAgo', { count: bucket.count })
          : bucket.kind === 'days'
            ? t('sync.age.daysAgo', { count: bucket.count })
            : t('sync.status.neverSynced')

  const rowView = resolveSyncMasterStatusRowView(state, { busy })
  const dotTone = rowView.dotTone === 'muted' ? undefined : rowView.dotTone
  const keyMismatch = rowView.headline === 'error' && state.errorCode === 'key_mismatch'
  const statusHeadline =
    rowView.headline === 'error'
      ? keyMismatch
        ? t('sync.status.keyMismatch')
        : state.lastSyncAt === null
          ? t('sync.status.error', { message: state.error ?? '' })
          : t('sync.status.withLastSync', {
              headline: t('sync.status.error', { message: state.error ?? '' }),
              age: ageText,
            })
      : rowView.headline === 'generation_mismatch'
        ? t('sync.status.generationMismatch')
        : rowView.headline === 'syncing'
          ? t('sync.status.syncing')
          : rowView.headline === 'paused'
            ? t('sync.status.paused')
            : rowView.headline === 'synced_with_relay'
              ? t('sync.status.syncedWithRelay', { age: ageText })
              : t('sync.status.syncedCloudOnly', { age: ageText })

  const syncNowButton = (
    <SetButton
      variant="secondary"
      size="sm"
      loading={rowView.isSyncing}
      disabled={rowView.syncNowDisabled}
      icon={<Icon icon={RefreshIcon} size={14} />}
      onClick={() => void syncNow().catch(() => {})}
    >
      {t('sync.status.syncNow')}
    </SetButton>
  )

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>
          {t('sync.status.masterName')}{' '}
          {state.plan === 'pro' && <Pill className="ks-badge-pro">{t('sync.badges.pro')}</Pill>}
        </b>
        <small>
          <span className="ks-meta-line ks-meta-line--status">
            <span data-kettu-slot="status-dot" className="ks-dot" data-tone={dotTone} aria-hidden />
            <span>{statusHeadline}</span>
          </span>
        </small>
      </span>
      <span className="ui-sg-control">
        <SyncActionError target="master" />
        <span className="ks-inline-actions">
          {keyMismatch && (
            <SetButton
              variant="primary"
              size="sm"
              icon={<Icon icon={Key01Icon} size={14} />}
              onClick={() => (isWeb ? openKey('handoff', 'receive') : openKey('restore'))}
            >
              {t('sync.status.replaceKey')}
            </SetButton>
          )}
          {rowView.syncNowDisabledReason === 'paused' ? (
            <Tooltip>
              {/* A disabled button receives no pointer events, so a wrapper holds the tooltip. */}
              <TooltipTrigger render={<span className="inline-flex" />}>
                {syncNowButton}
              </TooltipTrigger>
              <TooltipContent>{t('sync.status.syncNowPausedHint')}</TooltipContent>
            </Tooltip>
          ) : (
            syncNowButton
          )}
          <SettingSwitch
            label={t('sync.status.masterName')}
            checked={state.enabled}
            disabled={rowView.masterSwitchDisabled}
            onChange={(next) => void setEnabled(next).catch(() => {})}
          />
        </span>
      </span>
    </div>
  )
}

/** 云端密文库容量条行。 */
export function SyncQuotaRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  if (!state) return null
  const percent = computeQuotaPercent(state.usedBytes, state.quotaBytes)
  const summary = formatQuotaSummary(state.usedBytes, state.quotaBytes)

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.status.quotaName')}</b>
        <small>
          {t('sync.status.quotaDesc', {
            objects: state.objectCount,
            domains: state.syncedDomainCount,
          })}
        </small>
      </span>
      <span className="ui-sg-control">
        <div className="ks-storage-bar">
          <Bar className="ks-storage-track" value={percent} label={t('sync.status.quotaName')} />
          <span className="k-fact">{summary}</span>
        </div>
      </span>
    </div>
  )
}

/** 待本机确认分组中的 S6 可执行配置门禁汇总行。 */
export function SyncPendingGateRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const openGate = useSyncDialogStore((s) => s.openGate)
  const items = state?.pendingApprovals ?? []
  if (items.length === 0) return null

  const summary = summarizePendingApprovals(items)
  const parts: string[] = []
  if (summary.mcp > 0) parts.push(t('sync.pending.partMcp', { count: summary.mcp }))
  if (summary.plugin > 0) parts.push(t('sync.pending.partPlugin', { count: summary.plugin }))
  if (summary.workflow > 0) parts.push(t('sync.pending.partWorkflow', { count: summary.workflow }))
  if (summary.sources.length > 0) {
    parts.push(t('sync.pending.fromSource', { source: summary.sources[0] }))
  }

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>
          {t('sync.pending.gateTitle', { count: summary.total })}{' '}
          <Pill className="ks-badge-warn">{t('sync.pending.badgeTodo')}</Pill>
        </b>
        <small>{parts.join(' · ')}</small>
      </span>
      <span className="ui-sg-control">
        <SetButton variant="primary" size="sm" onClick={openGate}>
          {t('sync.pending.reviewGate')}
        </SetButton>
      </span>
    </div>
  )
}

/** 待本机确认分组中的并发冲突汇总行。 */
export function SyncPendingConflictsRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const openConflict = useSyncDialogStore((s) => s.openConflict)
  const conflicts = state?.conflicts ?? []
  if (conflicts.length === 0) return null
  const first = conflicts[0]!

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>
          {t('sync.pending.conflictTitle', { count: conflicts.length })}{' '}
          <Pill>{t('sync.pending.badgeDualCopy')}</Pill>
        </b>
        <small>
          {t('sync.pending.conflictSummary', {
            title: syncConflictTitle(t, first),
            remote: first.remoteDeviceName || t('sync.pending.unnamedComputer'),
          })}
        </small>
      </span>
      <span className="ui-sg-control">
        <SetButton variant="secondary" size="sm" onClick={openConflict}>
          {t('sync.pending.compareConflicts')}
        </SetButton>
      </span>
    </div>
  )
}

/** The items automatic sync leaves out for having gone back and forth between computers. */
export function SyncPausedItemsRow() {
  const { t } = useTranslation('settings')
  const items = useConfigSyncStore((s) => s.state?.pausedItems) ?? []
  const busy = useConfigSyncStore((s) => s.busy)
  const syncing = useConfigSyncStore((s) => s.state?.status === 'syncing')
  const syncNow = useConfigSyncStore((s) => s.syncNow)
  if (items.length === 0) return null

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>
          {t('sync.pending.pausedTitle', {
            count: items.length,
            names: items.slice(0, 3).join(', '),
          })}{' '}
          <Pill className="ks-badge-warn">{t('sync.pending.badgePaused')}</Pill>
        </b>
        <small>{t('sync.pending.pausedDesc')}</small>
      </span>
      <span className="ui-sg-control">
        <SetButton
          variant="secondary"
          size="sm"
          disabled={syncing || busy !== null}
          onClick={() => void syncNow().catch(() => {})}
        >
          {t('sync.status.syncNow')}
        </SetButton>
      </span>
    </div>
  )
}

/** 待本机确认分组中的入站 Noise 密钥转交请求提示行。 */
export function SyncIncomingHandoffRow() {
  const { t } = useTranslation('settings')
  const handoff = useConfigSyncStore((s) => s.state?.handoff ?? null)
  const openKey = useSyncDialogStore((s) => s.openKey)
  if (!handoff || handoff.direction !== 'incoming' || handoff.status !== 'pending') return null

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>
          {t('sync.pending.handoffTitle')}{' '}
          <Pill className="ks-badge-warn">{t('sync.dialogs.key.waitingConfirm')}</Pill>
        </b>
        <small>
          {t('sync.pending.handoffSummary', {
            device: handoff.peerDeviceName,
            code: handoff.sasCode,
          })}
        </small>
      </span>
      <span className="ui-sg-control">
        <SetButton variant="primary" size="sm" onClick={() => openKey('recovery')}>
          {t('sync.pending.verifyHandoff')}
        </SetButton>
      </span>
    </div>
  )
}

/** 端到端加密与恢复 —— 主密钥指纹、查看恢复码与转交给新设备。 */
export function SyncMasterKeyRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const openKey = useSyncDialogStore((s) => s.openKey)
  const loadRecoveryCode = useConfigSyncStore((s) => s.loadRecoveryCode)
  const now = useNow()

  const fingerprint = formatKeyFingerprint(state?.keyFingerprint)
  const bucket = describeAgeBucket(state?.lastKeyVerifiedAt ?? null, now)
  const verifiedText =
    bucket.kind === 'justNow'
      ? t('sync.age.justNow')
      : bucket.kind === 'minutes'
        ? t('sync.age.minutesAgo', { count: bucket.count })
        : bucket.kind === 'hours'
          ? t('sync.age.hoursAgo', { count: bucket.count })
          : bucket.kind === 'days'
            ? t('sync.age.daysAgo', { count: bucket.count })
            : null

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.crypto.keyName')}</b>
        <small>
          {t('sync.crypto.fingerprintPrefix')} <span className="ks-mono-chip">{fingerprint}</span>
          {verifiedText && (
            <>
              {' · '}
              {t('sync.crypto.lastVerified', { age: verifiedText })}
            </>
          )}
        </small>
      </span>
      <span className="ui-sg-control">
        <span className="ks-inline-actions">
          <SetButton
            variant="secondary"
            size="sm"
            icon={<Icon icon={Key01Icon} size={14} />}
            onClick={() => {
              openKey('recovery')
              void loadRecoveryCode().catch(() => {})
            }}
          >
            {t('sync.crypto.viewRecovery')}
          </SetButton>
          <SetButton variant="ghost" size="sm" onClick={() => openKey('handoff', 'send')}>
            {t('sync.crypto.transferToNew')}
          </SetButton>
        </span>
      </span>
    </div>
  )
}

/** 端到端加密与恢复 —— 高信任自动密钥转交开关行（默认开启）。 */
export function SyncAutoTrustHandoffRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const setAutoTrustKeyHandoff = useConfigSyncStore((s) => s.setAutoTrustKeyHandoff)
  if (!state) return null

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.crypto.autoTrustHandoffName')}</b>
        <small>{t('sync.crypto.autoTrustHandoffDesc')}</small>
      </span>
      <span className="ui-sg-control">
        <SyncActionError target="auto-trust-handoff" />
        <SettingSwitch
          label={t('sync.crypto.autoTrustHandoffName')}
          checked={state.autoTrustPairedKeyHandoff}
          disabled={busy === 'auto-trust-handoff'}
          onChange={(next) => void setAutoTrustKeyHandoff(next).catch(() => {})}
        />
      </span>
    </div>
  )
}

/** 端到端加密与恢复 —— 可选 S6 可执行资产门禁开关行（默认关闭）。 */
export function SyncExecutableGateRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const setRequireExecutableGate = useConfigSyncStore((s) => s.setRequireExecutableGate)
  if (!state) return null

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.crypto.executableGateName')}</b>
        <small>{t('sync.crypto.executableGateDesc')}</small>
      </span>
      <span className="ui-sg-control">
        <SyncActionError target="require-executable-gate" />
        <SettingSwitch
          label={t('sync.crypto.executableGateName')}
          checked={state.requireExecutableGate}
          disabled={busy === 'require-executable-gate'}
          onChange={(next) => void setRequireExecutableGate(next).catch(() => {})}
        />
      </span>
    </div>
  )
}

/** 端到端加密与恢复 —— 本地回滚快照管理入口。 */
export function SyncSnapshotsRow() {
  const { t } = useTranslation('settings')
  const maxSnapshots = useConfigSyncStore((s) => s.state?.maxSnapshots ?? 10)
  const openConflict = useSyncDialogStore((s) => s.openConflict)

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.crypto.snapshotsName')}</b>
        <small>{t('sync.crypto.snapshotsDesc', { max: maxSnapshots })}</small>
      </span>
      <span className="ui-sg-control">
        <SetButton variant="secondary" size="sm" onClick={openConflict}>
          {t('sync.crypto.manageSnapshots')}
        </SetButton>
      </span>
    </div>
  )
}

function ownRelayUnavailableHintMap(
  t: TFunction<'settings'>,
): Record<SyncBackendUnavailableReason, string> {
  return {
    missing_access_key: t('sync.backend.ownRelayMissingKey'),
    sync_unsupported: t('sync.backend.ownRelayUnsupported'),
    probe_failed: t('sync.backend.ownRelayProbeFailed'),
  }
}

/** Storage backend selector row (supports Kettu Cloud, per-entry self-hosted relays, and plugins). */
export function SyncBackendRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const setBackend = useConfigSyncStore((s) => s.setBackend)
  if (!state) return null

  const ownRelayUnavailableHints = ownRelayUnavailableHintMap(t)
  const usingPlugin = isUsingPluginSyncBackend(state)
  const usingOwnRelay = isUsingOwnRelaySyncBackend(state)
  const backendAvailable = isConfiguredSyncBackendAvailable(state)
  const missingPluginBackend =
    !backendAvailable &&
    state.backendId !== OFFICIAL_SYNC_BACKEND_ID &&
    !isOwnRelaySyncBackendId(state.backendId)
  const ownRelayBackends = state.availableBackends.filter((item) => item.kind === 'own-relay')
  const selectedOwnRelayBackend = isOwnRelaySyncBackendId(state.backendId)
    ? (ownRelayBackends.find((item) => item.id === state.backendId) ?? ownRelayBackends[0] ?? null)
    : null
  const selectedOwnRelayUnavailable =
    selectedOwnRelayBackend?.disabled && selectedOwnRelayBackend.unavailableReason
      ? ownRelayUnavailableHints[selectedOwnRelayBackend.unavailableReason]
      : null
  const options = buildSyncBackendOptions(state, {
    officialOption: t('sync.backend.officialOption'),
    ownRelayOption: t('sync.backend.ownRelayOption'),
    ownRelayUnavailableHints,
  })
  const activeValue = options.some((option) => option.value === state.backendId)
    ? state.backendId
    : selectedOwnRelayBackend && options.some((o) => o.value === selectedOwnRelayBackend.id)
      ? selectedOwnRelayBackend.id
      : ''

  return (
    <div className="k-block">
      <div className="k-line">
        <span className="ui-sg-label">
          <b>
            {t('sync.backend.storageName')}{' '}
            {selectedOwnRelayBackend && (
              <Pill className={selectedOwnRelayBackend.disabled ? 'ks-badge-warn' : 'ks-badge-ok'}>
                {t(
                  selectedOwnRelayBackend.disabled
                    ? 'sync.backend.syncUnsupportedBadge'
                    : 'sync.backend.syncSupportedBadge',
                )}
              </Pill>
            )}
            {missingPluginBackend && (
              <Pill className="ks-badge-warn">{t('sync.backend.pluginUnavailableBadge')}</Pill>
            )}
          </b>
          <small>
            {selectedOwnRelayUnavailable
              ? selectedOwnRelayUnavailable
              : missingPluginBackend
                ? t('sync.backend.pluginUnavailableDesc')
                : usingOwnRelay
                  ? t('sync.backend.ownRelayStorageDescStateful', {
                      relay: selectedOwnRelayBackend?.name ?? t('sync.backend.ownRelayOption'),
                    })
                  : usingPlugin
                    ? t('sync.backend.pluginStorageDesc')
                    : t('sync.backend.storageDesc')}
          </small>
        </span>
        <span className="ui-sg-control">
          <span className="ks-inline-actions ks-inline-actions--wrap">
            <SettingSelect
              label={t('sync.backend.storageName')}
              value={activeValue}
              placeholder={t('sync.backend.selectBackendPlaceholder')}
              disabled={busy === 'set-backend'}
              options={options}
              onChange={(next) => void setBackend(next).catch(() => {})}
            />
            <SetButton variant="ghost" size="sm" onClick={() => openSettings('remote')}>
              {t('sync.backend.manageRelay')}
            </SetButton>
          </span>
        </span>
      </div>
      <SyncActionError target="backend" wrap />
      {ownRelayBackends.length > 1 && (
        <div className="k-inset k-inset--callout k-inset--info">
          <Icon icon={Shield01Icon} size={15} />
          <span>{t('sync.backend.ownRelayStatefulNote')}</span>
        </div>
      )}
    </div>
  )
}

/** Live relay hot-push acceleration toggle row for active sync backends. */
export function SyncRelayPushRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const setRelayPushEnabled = useConfigSyncStore((s) => s.setRelayPushEnabled)
  if (!state) return null

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.backend.relayPushName')}</b>
        <small>{t('sync.backend.relayPushDesc')}</small>
      </span>
      <span className="ui-sg-control">
        <SyncActionError target="relay-push" />
        <SettingSwitch
          label={t('sync.backend.relayPushName')}
          checked={state.relayPushEnabled}
          disabled={busy === 'relay-push'}
          onChange={(next) => void setRelayPushEnabled(next).catch(() => {})}
        />
      </span>
    </div>
  )
}

/** 危险操作 —— 重置云端加密库行。 */
export function SyncResetVaultRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const openReset = useSyncDialogStore((s) => s.openReset)
  const backendAvailable = state ? isConfiguredSyncBackendAvailable(state) : true

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.danger.resetName')}</b>
        <small>{t('sync.danger.resetDesc')}</small>
      </span>
      <span className="ui-sg-control">
        <SyncActionError target="reset-vault" />
        <DangerButton disabled={!backendAvailable} onClick={openReset}>
          {t('sync.danger.resetButton')}
        </DangerButton>
      </span>
    </div>
  )
}

/** Pro 首次引导主卡片（三动作按钮 + 双栏同步边界清单）。 */
export function SyncOnboardingHeroCard() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const enableFresh = useConfigSyncStore((s) => s.enableFresh)
  const openKey = useSyncDialogStore((s) => s.openKey)
  const backendAvailable = state ? isConfiguredSyncBackendAvailable(state) : true

  const handleEnableFresh = async () => {
    try {
      await enableFresh()
      openKey('recovery')
    } catch (error) {
      if (isSyncMasterKeyExistsError(error)) {
        toast(t('sync.onboarding.masterKeyExistsToast'), undefined, { tone: 'info' })
      }
      // Other errors are stored in actionError and rendered inline.
    }
  }

  return (
    <div className="ui-sg-card">
      <div className="ks-onboard">
        <div className="ks-onboard__head">
          <span className="ks-onboard__icon" aria-hidden>
            <Icon icon={Shield01Icon} size={18} />
          </span>
          <div>
            <h3 className="ks-onboard__title">{t('sync.onboarding.title')}</h3>
            <p className="ks-onboard__desc">{t('sync.onboarding.description')}</p>
          </div>
        </div>
        <div className="ks-onboard__actions">
          {!isWeb && (
            <SetButton
              variant="primary"
              size="md"
              loading={busy === 'enable-fresh'}
              disabled={!backendAvailable || busy === 'enable-fresh'}
              icon={<Icon icon={Key01Icon} size={14} />}
              onClick={() => void handleEnableFresh()}
            >
              {t('sync.onboarding.startFresh')}
            </SetButton>
          )}
          <SetButton
            variant={isWeb ? 'primary' : 'secondary'}
            size="md"
            disabled={!backendAvailable}
            icon={<Icon icon={ComputerPhoneSyncIcon} size={14} />}
            onClick={() => openKey('handoff', 'receive')}
          >
            {t('sync.onboarding.handoffFromPeer')}
          </SetButton>
          {!isWeb && (
            <SetButton
              variant="ghost"
              size="md"
              disabled={!backendAvailable}
              onClick={() => openKey('restore')}
            >
              {t('sync.onboarding.restoreWithCode')}
            </SetButton>
          )}
        </div>
        {isWeb && <p className="ks-onboard__desc">{t('sync.onboarding.webHostOnlyNote')}</p>}
        <SyncActionError target="onboarding-hero" wrap />
        <div className="ks-boundary-grid">
          <div className="ks-boundary-box">
            <b>{t('sync.onboarding.syncedTitle')}</b>
            <ul>
              <li>{t('sync.onboarding.syncedItem1')}</li>
              <li>{t('sync.onboarding.syncedItem2')}</li>
              <li>{t('sync.onboarding.syncedItem3')}</li>
              <li>{t('sync.onboarding.syncedItem4')}</li>
            </ul>
          </div>
          <div className="ks-boundary-box">
            <b>{t('sync.onboarding.localOnlyTitle')}</b>
            <ul>
              <li>{t('sync.onboarding.localOnlyItem1')}</li>
              <li>{t('sync.onboarding.localOnlyItem2')}</li>
              <li>{t('sync.onboarding.localOnlyItem3')}</li>
              <li>{t('sync.onboarding.localOnlyItem4')}</li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  )
}

/** 未登录态引导卡片：引导登录免费启用官方 E2EE 云同步（Free 1 GB / Pro 20 GB），或直接切换自建 Relay / 第三方插件后端。 */
export function SyncFreeHeroCard() {
  const { t } = useTranslation('settings')
  // A self-hosted web client has no account of its own: the host signs in.
  const canSignIn = !isWeb || isHosted
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const setBackend = useConfigSyncStore((s) => s.setBackend)
  const ownRelayBackends =
    state?.availableBackends.filter((item) => item.kind === 'own-relay') ?? []
  const ownRelayBackend =
    ownRelayBackends.find((item) => !item.disabled) ?? ownRelayBackends[0] ?? null
  const ownRelayUnavailableHints = ownRelayUnavailableHintMap(t)
  const ownRelayUnavailableReason =
    ownRelayBackend?.disabled && ownRelayBackend.unavailableReason
      ? ownRelayUnavailableHints[ownRelayBackend.unavailableReason]
      : null

  return (
    <div className="ui-sg-card">
      <div className="ks-onboard">
        <div className="ks-onboard__head">
          <span className="ks-onboard__icon" aria-hidden>
            <Icon icon={CloudUploadIcon} size={18} />
          </span>
          <div>
            <h3 className="ks-onboard__title">{t('sync.free.signedOutTitle')}</h3>
            <p className="ks-onboard__desc">{t('sync.free.signedOutDesc')}</p>
          </div>
        </div>
        <div className="ks-onboard__actions">
          {canSignIn && (
            <SetButton variant="primary" size="md" onClick={() => openSettings('account')}>
              {t('sync.free.signInAction')}
            </SetButton>
          )}
          {ownRelayBackend && (
            <SetButton
              variant="secondary"
              size="md"
              disabled={
                ownRelayBackend.disabled || busy === 'set-backend:plugin' || busy === 'set-backend'
              }
              loading={busy === 'set-backend:own-relay'}
              onClick={() => void setBackend(ownRelayBackend.id, 'own-relay').catch(() => {})}
            >
              {ownRelayBackends.length > 1
                ? t('sync.free.useOwnRelayNamed', { relay: ownRelayBackend.name })
                : t('sync.free.useOwnRelay')}
            </SetButton>
          )}
          <SetButton variant="secondary" size="md" onClick={openSyncPluginsInMarketplace}>
            {t('sync.free.browsePlugins')}
          </SetButton>
          {(!ownRelayBackend || ownRelayBackend.disabled) && (
            <SetButton variant="ghost" size="md" onClick={() => openSettings('remote')}>
              {t('sync.backend.manageRelay')}
            </SetButton>
          )}
        </div>
        {!canSignIn && <p className="ks-onboard__desc">{t('account.signInOnHost')}</p>}
        {ownRelayUnavailableReason && (
          <p className="ks-onboard__desc">{ownRelayUnavailableReason}</p>
        )}
        <SyncActionError target="free-hero" wrap />
      </div>
    </div>
  )
}

/** Free / 未登录态下的第三方存储后端插件引导与选择行。 */
export function SyncFreePluginBackendRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const setBackend = useConfigSyncStore((s) => s.setBackend)

  const { hasInstalledPlugins, pluginBackends, selectedBackendId } =
    resolveFreePluginBackendRowState(state)

  if (!hasInstalledPlugins) {
    return (
      <div className="ui-sg-row">
        <span className="ui-sg-label">
          <b>{t('sync.free.pluginBackendName')}</b>
          <small>{t('sync.free.pluginBackendDesc')}</small>
        </span>
        <span className="ui-sg-control">
          <SetButton variant="ghost" size="sm" onClick={openSyncPluginsInMarketplace}>
            {t('sync.free.openMarketplace')}
          </SetButton>
        </span>
      </div>
    )
  }

  const pluginOptions = buildSyncBackendOptions(
    state,
    { officialOption: t('sync.backend.officialOption') },
    { pluginsOnly: true },
  )

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.free.pluginBackendName')}</b>
        <small>{t('sync.free.pluginBackendInstalledDesc', { count: pluginBackends.length })}</small>
      </span>
      <span className="ui-sg-control">
        <SyncActionError target="free-plugin-backend" />
        <span className="ks-inline-actions ks-inline-actions--wrap">
          <SettingSelect
            label={t('sync.free.pluginBackendName')}
            value={selectedBackendId}
            placeholder={t('sync.free.selectPluginBackend')}
            disabled={
              busy === 'set-backend' ||
              busy === 'set-backend:own-relay' ||
              busy === 'set-backend:plugin'
            }
            options={pluginOptions}
            onChange={(next) => void setBackend(next, 'plugin').catch(() => {})}
          />
          <SetButton variant="ghost" size="sm" onClick={openSyncPluginsInMarketplace}>
            {t('sync.free.openMarketplace')}
          </SetButton>
        </span>
      </span>
    </div>
  )
}

/** Lists single-host / backup-only Bots cached in the sync vault for explicit local takeover. */
export function SyncRemoteBotBackupsRow() {
  const { t } = useTranslation('settings')
  const state = useConfigSyncStore((s) => s.state)
  const busy = useConfigSyncStore((s) => s.busy)
  const takeoverBot = useConfigSyncStore((s) => s.takeoverBot)
  const backups = state?.remoteBotBackups ?? []
  if (backups.length === 0) return null

  const handleTakeover = async (botId: string, name: string) => {
    try {
      const takenId = await takeoverBot(botId)
      closeSettings()
      openBot(takenId)
      toast(t('sync.optional.remoteBotBackups.takenToast', { name }), undefined, {
        tone: 'success',
      })
    } catch (error) {
      toast(errorMessage(error), undefined, {
        tone: 'warning',
      })
    }
  }

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('sync.optional.remoteBotBackups.name', { count: backups.length })}</b>
        <small>{t('sync.optional.remoteBotBackups.description')}</small>
      </span>
      <span className="ui-sg-control">
        <SyncActionError target="remote-bot-backups" />
        <span className="ks-inline-actions ks-inline-actions--wrap">
          {backups.map((item) => (
            <SetButton
              key={item.id}
              variant="secondary"
              size="sm"
              loading={busy === `takeover:${item.id}`}
              disabled={busy !== null}
              onClick={() => void handleTakeover(item.id, item.name)}
            >
              {t('sync.optional.remoteBotBackups.takeoverAction', {
                name: item.name,
                host: item.homeHostName || t('sync.optional.remoteBotBackups.otherHost'),
              })}
            </SetButton>
          ))}
        </span>
      </span>
    </div>
  )
}
