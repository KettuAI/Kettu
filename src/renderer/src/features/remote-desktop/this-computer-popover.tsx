// This computer's status pill in the Remote Desktop title bar and its settings popover.
// Shares settings keys, permission polling, and update paths with Settings › Remote access.

import { useState } from 'react'
import {
  ArrowDown01Icon,
  ComputerIcon,
  SmartPhone01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  RemoteDesktopHostStatus,
  RemoteDesktopPermissionKind,
  RemoteDesktopQuality,
  RemoteDesktopSettings,
} from '@shared/remote-desktop'
import { Icon } from '@renderer/components/affect/app-shell'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { Segmented } from '@renderer/features/settings/segmented'
import { errorMessage } from '@renderer/lib/host'
import { isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { refreshRemoteDesktopHostStatus, requestRemoteDesktop } from './remote-desktop-client'
import {
  requestOwnRemoteDesktopPermission,
  saveOwnRemoteDesktopSettings,
  useOwnRemoteDesktopStatus,
} from './own-remote-desktop'

const QUALITIES: readonly RemoteDesktopQuality[] = ['smooth', 'auto', 'crisp', 'native']

function isMobileDeviceName(name: string | undefined): boolean {
  if (!name) return false
  return /iphone|ipad|phone|android|pixel|galaxy|huawei|xiaomi|oppo|vivo/i.test(name)
}

export function ThisComputerStatusButton({
  status: hubStatus,
}: {
  status: RemoteDesktopHostStatus | null
}) {
  const { t } = useTranslation('remoteDesktop')
  const { t: ts } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [requestingPerm, setRequestingPerm] = useState<RemoteDesktopPermissionKind | null>(null)

  const rdSettings = useSettingsStore((s) => s.settings.remoteDesktop)
  const remoteEnabled = useSettingsStore((s) => s.settings.remote.enabled)
  const allowRemoteAgent = useSettingsStore(
    (s) => s.settings.computerUse.allowRemoteAgentAutomation,
  )
  const updateLocalSettings = useSettingsStore((s) => s.update)

  // While the popover is open, actively poll macOS permissions just like Settings › Remote access.
  const [polledStatus, setPolledStatus] = useOwnRemoteDesktopStatus(open && !isWeb && isMac)
  const status = polledStatus ?? hubStatus

  if (isWeb || (!isMac && !isWindows)) return null

  const machineKey = isMac ? 'mac' : 'pc'
  const noProgram = status !== null && !status.installed
  const enabled = rdSettings.enabled && !noProgram
  const viewerCount = status?.viewerCount ?? 0
  const activeController = status?.activeController ?? null
  const missingScreen = isMac && enabled && status !== null && !status.permissions.screenRecording
  const missingAccessibility =
    isMac && enabled && status !== null && !status.permissions.accessibility
  const missingPermissions = isMac && enabled && status !== null && !status.permissionsReady

  const buttonTone: 'on' | 'off' | 'warn' | 'live' =
    enabled && viewerCount > 0 ? 'live' : !enabled ? 'off' : missingPermissions ? 'warn' : 'on'

  const buttonLabel =
    buttonTone === 'live'
      ? activeController
        ? t(`hub.own.controlling.${machineKey}`, { device: activeController.deviceName })
        : t(`hub.own.connectedCount.${machineKey}`, { count: viewerCount })
      : buttonTone === 'warn'
        ? t(`hub.own.missingPermissions.${machineKey}`)
        : buttonTone === 'off'
          ? t(`hub.own.off.${machineKey}`)
          : t(`hub.own.on.${machineKey}`)

  const allowDesc = noProgram
    ? ts('remote.remoteDesktop.noProgram')
    : !enabled
      ? t('hub.own.allowOffDesc')
      : !remoteEnabled
        ? ts('remote.remoteDesktop.needsRemote')
        : missingScreen && missingAccessibility
          ? t('hub.own.missingBothDesc')
          : missingScreen
            ? t('hub.own.missingScreenDesc')
            : missingAccessibility
              ? t('hub.own.missingAccessibilityDesc')
              : t('hub.own.allowOnDesc')

  const updateRd = (patch: Partial<RemoteDesktopSettings>): void => {
    void saveOwnRemoteDesktopSettings(patch)
      .then(() => refreshRemoteDesktopHostStatus(null))
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  const handleDisconnectAll = async (): Promise<void> => {
    setDisconnecting(true)
    try {
      await requestRemoteDesktop(null, 'remoteDesktop.disconnectAll', {})
      await refreshRemoteDesktopHostStatus(null)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDisconnecting(false)
    }
  }

  const handleRequestPermission = async (kind: RemoteDesktopPermissionKind): Promise<void> => {
    setRequestingPerm(kind)
    try {
      const next = await requestOwnRemoteDesktopPermission(kind)
      setPolledStatus(next)
      void refreshRemoteDesktopHostStatus(null)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setRequestingPerm(null)
    }
  }

  const qualityOptions = QUALITIES.map((quality) => ({
    value: quality,
    label: ts(`remote.remoteDesktop.quality.${quality}`),
  }))
  const otherViewers = Math.max(0, viewerCount - 1)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="k-rd-own app-region-no-drag"
            data-k={buttonTone}
            aria-label={buttonLabel}
            title={buttonLabel}
          />
        }
      >
        <i className="k-rd-dot" aria-hidden />
        <span className="k-rd-cut">{buttonLabel}</span>
        <Icon icon={ArrowDown01Icon} size={12} stroke={2.2} />
      </PopoverTrigger>

      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        className="k-rd-pop"
        aria-label={t(`hub.own.dialogLabel.${machineKey}`)}
      >
        {enabled && viewerCount > 0 && (
          <div className="k-rd-pop__row k-rd-pop__guest">
            <Icon
              icon={
                isMobileDeviceName(activeController?.deviceName) ? SmartPhone01Icon : ComputerIcon
              }
              size={20}
              stroke={1.7}
            />
            <span className="k-rd-pop__text">
              <strong className="k-rd-pop__guest-title">
                {activeController
                  ? t('hub.own.guestControlling', { device: activeController.deviceName })
                  : t('hub.own.guestConnected', { count: viewerCount })}
              </strong>
              {otherViewers > 0 && (
                <small>{t('hub.own.otherViewers', { count: otherViewers })}</small>
              )}
            </span>
            <button
              type="button"
              className="k-rd-btn"
              data-v="danger"
              disabled={disconnecting}
              onClick={() => void handleDisconnectAll()}
            >
              {t('viewer.disconnect')}
            </button>
          </div>
        )}

        <div className="k-rd-pop__row k-rd-pop__row--tall">
          <span className="k-rd-pop__text">
            <span>{t('hub.own.allow')}</span>
            <small>{allowDesc}</small>
          </span>
          <Switch
            aria-label={t('hub.own.allow')}
            checked={enabled}
            disabled={noProgram}
            onCheckedChange={(on) => updateRd({ enabled: on })}
          />
        </div>

        {enabled && (
          <>
            <div className="k-rd-pop__row k-rd-pop__row--tall">
              <span className="k-rd-pop__text">
                <span>{t('hub.own.allowAgent')}</span>
                <small>{t('hub.own.allowAgentDesc')}</small>
              </span>
              <Switch
                aria-label={t('hub.own.allowAgent')}
                checked={allowRemoteAgent}
                onCheckedChange={(on) => {
                  void updateLocalSettings({
                    computerUse: { allowRemoteAgentAutomation: on },
                  }).catch((error: unknown) =>
                    toast(errorMessage(error), undefined, { tone: 'warning' }),
                  )
                }}
              />
            </div>

            <div className="k-rd-pop__row k-rd-pop__quality">
              <span>{t('hub.own.quality')}</span>
              <Segmented<RemoteDesktopQuality>
                size="md"
                fullWidth
                label={t('hub.own.quality')}
                value={rdSettings.defaultQuality}
                options={qualityOptions}
                onChange={(defaultQuality) => updateRd({ defaultQuality })}
              />
            </div>

            <div className="k-rd-pop__row">
              <span className="k-rd-pop__text">{ts('remote.remoteDesktop.lock.name')}</span>
              <Switch
                aria-label={ts('remote.remoteDesktop.lock.name')}
                checked={rdSettings.autoLockOnDisconnect}
                onCheckedChange={(autoLockOnDisconnect) => updateRd({ autoLockOnDisconnect })}
              />
            </div>

            <div className="k-rd-pop__row">
              <span className="k-rd-pop__text">{ts('remote.remoteDesktop.clipboard.name')}</span>
              <Switch
                aria-label={ts('remote.remoteDesktop.clipboard.name')}
                checked={rdSettings.shareClipboard}
                onCheckedChange={(shareClipboard) => updateRd({ shareClipboard })}
              />
            </div>

            <div className="k-rd-pop__row">
              <span className="k-rd-pop__text">{ts('remote.remoteDesktop.modifiers.name')}</span>
              <Switch
                aria-label={ts('remote.remoteDesktop.modifiers.name')}
                checked={rdSettings.smartModifierMap}
                onCheckedChange={(smartModifierMap) => updateRd({ smartModifierMap })}
              />
            </div>

            {isMac && (
              <>
                <PermissionRow
                  label={t('hub.own.screenRecording')}
                  granted={status?.permissions.screenRecording === true}
                  busy={requestingPerm === 'screenRecording'}
                  onGrant={() => void handleRequestPermission('screenRecording')}
                />
                <PermissionRow
                  label={t('hub.own.accessibility')}
                  granted={status?.permissions.accessibility === true}
                  busy={requestingPerm === 'accessibility'}
                  onGrant={() => void handleRequestPermission('accessibility')}
                />
              </>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

function PermissionRow({
  label,
  granted,
  busy,
  onGrant,
}: {
  label: string
  granted: boolean
  busy: boolean
  onGrant: () => void
}) {
  const { t } = useTranslation('remoteDesktop')
  return (
    <div className="k-rd-pop__row">
      <span className="k-rd-pop__text">{label}</span>
      {granted ? (
        <span className="k-rd-ok">
          <Icon icon={Tick02Icon} size={14} stroke={2.2} />
          <span>{t('hub.own.granted')}</span>
        </span>
      ) : (
        <button type="button" className="k-rd-btn" disabled={busy} onClick={onGrant}>
          {t('hub.own.grant')}
        </button>
      )}
    </div>
  )
}
