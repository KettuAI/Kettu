// The controls of Remote Desktop's rows on Settings' Remote access page.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { acceleratorKeys, defaultStopShortcut } from '@shared/computer-use'
import type {
  RemoteDesktopHostStatus,
  RemoteDesktopPermissionKind,
  RemoteDesktopQuality,
  RemoteDesktopSettings,
} from '@shared/remote-desktop'
import { Kbd, KbdGroup } from '@renderer/components/ui/kbd'
import {
  ControlError,
  Pill,
  Segmented,
  SetButton,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { platform } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'

type Status = RemoteDesktopHostStatus | null

/** Writes one of the settings, and keeps what went wrong beside its control. */
function useSave(): [string | null, (patch: Partial<RemoteDesktopSettings>) => void] {
  const [error, setError] = useState<string | null>(null)
  const save = (patch: Partial<RemoteDesktopSettings>): void => {
    setError(null)
    window.kettu.settings
      .update({ remoteDesktop: patch })
      .catch((e: unknown) => setError(errorMessage(e)))
  }
  return [error, save]
}

export function Toggle({
  setting,
  label,
  disabled = false,
}: {
  setting: 'enabled' | 'autoLockOnDisconnect' | 'smartModifierMap' | 'shareClipboard'
  label: string
  disabled?: boolean
}) {
  const checked = useSettingsStore((s) => s.settings.remoteDesktop[setting])
  const [error, save] = useSave()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked && !disabled}
        disabled={disabled}
        onChange={(on) => save({ [setting]: on })}
      />
    </>
  )
}

export function Quality({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettingsStore((s) => s.settings.remoteDesktop.defaultQuality)
  const [error, save] = useSave()
  const options = (['smooth', 'auto', 'crisp', 'native'] as const).map((quality) => ({
    value: quality,
    label: t(`remote.remoteDesktop.quality.${quality}`),
  }))
  return (
    <>
      <ControlError error={error} />
      <Segmented<RemoteDesktopQuality>
        label={label}
        value={value}
        options={options}
        onChange={(defaultQuality) => save({ defaultQuality })}
      />
    </>
  )
}

export function Permission({
  kind,
  status,
  onStatus,
}: {
  kind: RemoteDesktopPermissionKind
  status: Status
  onStatus: (status: Status) => void
}) {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!status) return null
  if (status.permissions[kind]) {
    return <Pill tone="success">{t('computer.permission.granted')}</Pill>
  }
  const ask = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      onStatus(
        await window.kettu.remoteDesktop.request('remoteDesktop.requestPermission', {
          permission: kind,
        }),
      )
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={error} />
      <SetButton loading={busy} onClick={() => void ask()}>
        {t('computer.permission.ask')}
      </SetButton>
    </>
  )
}

/** What the switch's row says: how to stop a session, or who is connected. */
export function SwitchText({ status }: { status: Status }): ReactNode {
  const { t } = useTranslation('settings')
  const stop = useSettingsStore((s) => s.settings.computerUse.stopShortcut)
  const count = status?.viewerCount ?? 0
  return (
    <>
      {count > 0
        ? t('remote.remoteDesktop.connected', { count })
        : t('remote.remoteDesktop.description')}{' '}
      <span className="inline-flex items-center gap-1 whitespace-nowrap">
        {t('remote.remoteDesktop.stop')}
        <KbdGroup>
          {acceleratorKeys(stop || defaultStopShortcut(platform), platform).map((key) => (
            <Kbd key={key}>{key}</Kbd>
          ))}
        </KbdGroup>
      </span>
    </>
  )
}
