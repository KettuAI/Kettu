import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ComputerPermission, ComputerPermissionKind } from '@shared/computer-use'
import type { FileAccessStatus } from '@shared/file-access'
import { errorMessage } from '@renderer/lib/host'
import { ControlError, Pill, SetButton, Skel } from './controls'

export type PermissionRowKind = 'full-disk-access' | ComputerPermissionKind

export function SystemPermissionControl({
  kind,
  state,
  remote,
  onChanged,
}: {
  kind: PermissionRowKind
  state: ComputerPermission | FileAccessStatus | null | undefined
  remote: boolean
  onChanged: () => void
}) {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!state) {
    return <Skel className="h-5 w-10" />
  }

  if (state === 'granted') {
    return <Pill tone="success">{t('systemPermissions.on')}</Pill>
  }

  if (remote) {
    return (
      <>
        <Pill>{t('systemPermissions.off')}</Pill>
        <span className="text-small text-tertiary">{t('systemPermissions.finishOnMac')}</span>
      </>
    )
  }

  const openSettings = async () => {
    setBusy(true)
    setError(null)
    try {
      if (kind === 'full-disk-access') {
        await window.kettu.fileAccess.openSettings()
      } else {
        await window.kettu.computer.requestPermission(kind)
      }
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
      onChanged()
    }
  }

  return (
    <>
      <ControlError error={error} />
      <Pill>{t('systemPermissions.off')}</Pill>
      <SetButton loading={busy} onClick={() => void openSettings()}>
        {t('systemPermissions.openSettings')}
      </SetButton>
    </>
  )
}
