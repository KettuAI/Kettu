// 设置 › 远程访问 中的「端口隧道」与「文件收件箱」分组组件。
// 严格遵循远程主机只读安全边界：Web 客户端或查看其他配对主机时仅展示只读禁用态与平铺提示条。

import { useEffect, useState } from 'react'
import { Folder01Icon, SquareLock02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext } from '@renderer/lib/host-features'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { describeAgeBucket } from '@renderer/stores/config-sync'
import {
  chooseLocalInboxDir,
  disconnectAllLocalForwards,
  formatInboxDirDisplay,
  formatStorageBytes,
  groupActiveUserForwards,
  INBOX_MIN_FREE_PRESETS,
  isRemoteDataReadOnly,
  openLocalInboxDir,
  refreshRemoteDataServices,
  resolveRemoteDataSnapshot,
  useRemoteDataServicesStore,
} from '@renderer/stores/remote-data-services'
import { ControlError, Pill, SetButton, SettingSelect, SettingSwitch } from './controls'
import { useApply } from './use-apply'

/** 订阅并合成当前作用域下的端口隧道与文件收件箱状态。 */
function useScopedRemoteData() {
  const { hostId, useSettingsStore } = useHostScope()
  const readOnly = isRemoteDataReadOnly(isWeb, hostId)
  const allowUserForwards = useSettingsStore((s) => s.settings.remote.allowUserForwards)
  const inboxSetting = useSettingsStore((s) => s.settings.remote.inbox)
  const localUserForwards = useRemoteDataServicesStore((s) => s.userForwards)
  const localInbox = useRemoteDataServicesStore((s) => s.inbox)
  const busy = useRemoteDataServicesStore((s) => s.busy)

  useEffect(() => {
    if (!readOnly) void refreshRemoteDataServices()
  }, [readOnly])

  const snapshot = resolveRemoteDataSnapshot({
    readOnly,
    allowUserForwardsSetting: allowUserForwards,
    inboxSetting,
    localUserForwards,
    localInbox,
  })
  return { readOnly, snapshot, busy }
}

/** 端口隧道总开关行：本机可切换，远端主机只读禁用；开启态展示柔和「已开启」状态标签。 */
export function UserForwardsToggleRow() {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { readOnly, snapshot } = useScopedRemoteData()
  const [apply, error] = useApply()
  const enabled = snapshot.userForwards.enabled
  const stateLabel = enabled ? t('remote.tunnels.stateOn') : t('remote.tunnels.stateOff')
  const description = readOnly
    ? t(onHost.host ? 'remote.tunnels.readOnlyHostLine' : 'remote.tunnels.readOnlyGenericLine', {
        host: onHost.host ?? '',
        state: stateLabel,
      })
    : enabled
      ? t('remote.tunnels.toggle.activeDescription')
      : t('remote.tunnels.toggle.description')

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>
          {t('remote.tunnels.toggle.name')}
          {enabled && !readOnly && (
            <>
              {' '}
              <Pill tone="success">{t('remote.tunnels.stateOn')}</Pill>
            </>
          )}
        </b>
        <small>{description}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSwitch
          label={t('remote.tunnels.toggle.name')}
          checked={enabled}
          disabled={readOnly}
          onChange={(next) => apply({ remote: { allowUserForwards: next } })}
        />
      </span>
    </div>
  )
}

/** 当前活跃端口隧道行：按来源设备聚合展示端口芯片，并提供一键「断开全部」。 */
export function ActiveUserForwardsRow() {
  const { t } = useTranslation('settings')
  const { readOnly, snapshot, busy } = useScopedRemoteData()
  const [error, setError] = useState<string | null>(null)
  const groups = groupActiveUserForwards(snapshot.userForwards.activeTunnels)
  const hasActive = groups.length > 0

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('remote.tunnels.active.name')}</b>
        <small>
          {hasActive ? (
            <span className="ks-meta-line">
              {groups.map((item) => (
                <span key={item.deviceId} className="ks-meta-line">
                  <span className="ks-dot" data-tone="ok" aria-hidden />
                  <span>
                    {t('remote.tunnels.active.deviceSummary', {
                      device: item.deviceName,
                      via:
                        item.via === 'direct'
                          ? t('remote.tunnels.active.viaDirect')
                          : t('remote.tunnels.active.viaRelay'),
                    })}
                  </span>
                  {item.endpoints.map((endpoint) => (
                    <span key={endpoint} className="ks-mono-chip">
                      {endpoint}
                    </span>
                  ))}
                </span>
              ))}
            </span>
          ) : (
            t('remote.tunnels.active.empty')
          )}
        </small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        {hasActive && !readOnly && (
          <SetButton
            variant="ghost"
            size="sm"
            loading={busy}
            onClick={() => {
              setError(null)
              void disconnectAllLocalForwards().catch((err: unknown) => setError(errorMessage(err)))
            }}
          >
            {t('remote.tunnels.active.disconnectAll')}
          </SetButton>
        )}
      </span>
    </div>
  )
}

/** 只读监听端口发现行：端口隧道开启时自动生效，仅暴露回环端口与进程短名。 */
export function PortDiscoveryRow() {
  const { t } = useTranslation('settings')
  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('remote.tunnels.discovery.name')}</b>
        <small>{t('remote.tunnels.discovery.description')}</small>
      </span>
      <span className="ui-sg-control">
        <Pill>{t('remote.tunnels.discovery.autoEnabled')}</Pill>
      </span>
    </div>
  )
}

/** 文件收件箱接收目录行：展示等宽路径芯片与剩余可用磁盘空间，本机支持更改与访达打开。 */
export function InboxDirRow() {
  const { t } = useTranslation('settings')
  const { readOnly, snapshot, busy } = useScopedRemoteData()
  const [error, setError] = useState<string | null>(null)
  const { inbox } = snapshot
  const displayDir = formatInboxDirDisplay(inbox.resolvedDir)

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{t('remote.inbox.dir.name')}</b>
        <small>
          <span className="ks-mono-chip" title={inbox.resolvedDir}>
            {displayDir}
          </span>
          {inbox.freeBytes !== null && (
            <>
              {' · '}
              {t('remote.inbox.dir.freeSpace', { size: formatStorageBytes(inbox.freeBytes) })}
            </>
          )}
        </small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        {!readOnly && (
          <span className="ks-inline-actions">
            <SetButton
              variant="secondary"
              size="sm"
              loading={busy}
              onClick={() => {
                setError(null)
                void chooseLocalInboxDir().catch((err: unknown) => setError(errorMessage(err)))
              }}
            >
              {t('remote.inbox.dir.change')}
            </SetButton>
            <button
              type="button"
              className="ui-as-icon-btn"
              aria-label={t('remote.inbox.dir.openInManager', { manager: fileManagerName() })}
              title={t('remote.inbox.dir.openInManager', { manager: fileManagerName() })}
              onClick={() => {
                setError(null)
                void openLocalInboxDir().catch((err: unknown) => setError(errorMessage(err)))
              }}
            >
              <Icon icon={Folder01Icon} size={15} />
            </button>
          </span>
        )}
      </span>
    </div>
  )
}

/** 文件收件箱接收前弹窗确认开关行。 */
export function InboxConfirmRow() {
  const { t } = useTranslation('settings')
  const { readOnly, snapshot } = useScopedRemoteData()
  const [apply, error] = useApply()

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{t('remote.inbox.confirm.name')}</b>
        <small>{t('remote.inbox.confirm.description')}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSwitch
          label={t('remote.inbox.confirm.name')}
          checked={snapshot.inbox.requireConfirm}
          disabled={readOnly}
          onChange={(next) => apply({ remote: { inbox: { requireConfirm: next } } })}
        />
      </span>
    </div>
  )
}

/** 文件收件箱最低剩余磁盘空间保护下拉选择行。 */
export function InboxMinFreeRow() {
  const { t } = useTranslation('settings')
  const { readOnly, snapshot } = useScopedRemoteData()
  const [apply, error] = useApply()
  const currentBytes = snapshot.inbox.minFreeBytes
  const hasPreset = INBOX_MIN_FREE_PRESETS.some((item) => item.bytes === currentBytes)
  const options = [
    ...INBOX_MIN_FREE_PRESETS.map((item) => ({
      value: String(item.bytes),
      label: item.label,
    })),
    ...(hasPreset
      ? []
      : [{ value: String(currentBytes), label: formatStorageBytes(currentBytes) }]),
  ]

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{t('remote.inbox.minFree.name')}</b>
        <small>{t('remote.inbox.minFree.description')}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSelect
          label={t('remote.inbox.minFree.name')}
          value={String(currentBytes)}
          disabled={readOnly}
          options={options}
          onChange={(raw) => {
            const parsed = Number(raw)
            if (Number.isFinite(parsed) && parsed >= 0) {
              apply({ remote: { inbox: { minFreeBytes: parsed } } })
            }
          }}
        />
      </span>
    </div>
  )
}

/** 最近接收文件摘要行（仅本机且存在最近接收记录时展示）。 */
export function InboxRecentRow() {
  const { t } = useTranslation('settings')
  const { readOnly, snapshot } = useScopedRemoteData()
  const now = useNow()
  const [error, setError] = useState<string | null>(null)
  const latest = snapshot.inbox.recent[0]
  if (readOnly || !latest) return null

  const bucket = describeAgeBucket(latest.receivedAt, now)
  const timeText =
    bucket.kind === 'justNow'
      ? t('sync.age.justNow')
      : bucket.kind === 'minutes'
        ? t('sync.age.minutesAgo', { count: bucket.count })
        : bucket.kind === 'hours'
          ? t('sync.age.hoursAgo', { count: bucket.count })
          : bucket.kind === 'days'
            ? t('sync.age.daysAgo', { count: bucket.count })
            : ''

  const detailParts = [
    latest.filename,
    formatStorageBytes(latest.sizeBytes),
    t('remote.inbox.recent.fromDevice', { device: latest.deviceName }),
    ...(timeText ? [timeText] : []),
    ...(latest.sha256Verified ? [t('remote.inbox.recent.verified')] : []),
  ]

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('remote.inbox.recent.name')}</b>
        <small>{detailParts.join(' · ')}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SetButton
          variant="ghost"
          size="sm"
          onClick={() => {
            setError(null)
            void openLocalInboxDir().catch((err: unknown) => setError(errorMessage(err)))
          }}
        >
          {t('remote.inbox.recent.openDir')}
        </SetButton>
      </span>
    </div>
  )
}

/** 远程查看其他主机时位于端口隧道/收件箱下方的柔和只读安全边界提示（无彩色左竖条）。 */
export function RemoteDataReadOnlyNote() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  if (!isRemoteDataReadOnly(isWeb, hostId)) return null
  return (
    <div className="ks-readonly-note" role="note">
      <Icon icon={SquareLock02Icon} size={15} />
      <span>{t('remote.tunnels.readOnlyBanner')}</span>
    </div>
  )
}
