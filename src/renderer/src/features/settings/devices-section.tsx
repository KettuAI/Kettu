import { useEffect, useState } from 'react'
import { SmartPhone01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { errorMessage, host } from '@renderer/lib/host'
import { useDevicePolling } from '@renderer/stores/devices'
import { useViewStore } from '@renderer/stores/view'
import { AllowedDeviceRow } from './devices-parts'
import type { RowDef, SectionDef } from './model'
import { PendingItemRow } from './rows'

/**
 * The devices agents may always use on this host, read each time the page shows; removing one
 * makes its next agent ask again.
 */
function useAllowedDevices(): {
  ids: string[] | null
  error: string | null
  forget: (deviceId: string) => void
} {
  const shown = useViewStore((s) => s.settings.open && s.settings.section === 'permissions')
  const [ids, setIds] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useDevicePolling(shown)
  useEffect(() => {
    if (!shown) return
    let cancelled = false
    host('devices.allowed', {}).then(
      (result) => !cancelled && setIds(result.deviceIds),
      (caught: unknown) => !cancelled && setError(errorMessage(caught)),
    )
    return () => {
      cancelled = true
    }
  }, [shown])
  const forget = (deviceId: string): void => {
    void host('devices.forget', { deviceId }).then(
      () => setIds((current) => current?.filter((id) => id !== deviceId) ?? null),
      (caught: unknown) => setError(errorMessage(caught)),
    )
  }
  return { ids, error, forget }
}

export function useDevicesSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { ids, error, forget } = useAllowedDevices()
  const group = { id: 'allowed-devices', label: t('devices.groups.allowed'), count: ids?.length }
  const rows: RowDef[] = [
    {
      id: 'allowed-devices',
      setting: 'devices.allowed-devices',
      searchOnly: !!ids?.length,
      group,
      layout: 'custom',
      render: () =>
        !error && ids === null ? (
          <PendingItemRow label={t('devices.allowed.loading')} />
        ) : (
          <p className="ui-ss-empty">{error ?? t('devices.allowed.none')}</p>
        ),
    },
    ...(ids ?? []).map((deviceId): RowDef => ({
      id: `device-${deviceId}`,
      setting: 'devices.allowed-devices',
      item: { name: deviceId },
      group,
      layout: 'custom',
      render: () => <AllowedDeviceRow deviceId={deviceId} onForget={() => forget(deviceId)} />,
    })),
  ]
  return {
    id: 'devices',
    title: t('sections.devices'),
    description: t('pages.devices'),
    icon: SmartPhone01Icon,
    rows,
  }
}
