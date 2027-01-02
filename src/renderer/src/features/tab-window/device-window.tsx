import { useEffect } from 'react'
import { Unlink01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { disconnectHint, markOf, systemOf } from '@renderer/features/devices/device-marks'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { TabMark } from '@renderer/features/shell/tab-mark'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import { closeDevice, useDevicePolling, useDevicesStore } from '@renderer/stores/devices'
import { PaneWindow } from './pane-window'
import type { SessionTab } from './terminal-tab'
import { DEVICE_NARROW, useNarrowerThan } from './title-room'
import { useWindowName } from './window-items'
import { TabName } from './window-menu'

const DeviceWindowPane = lazyPart(() =>
  import('@renderer/features/devices/device-window-pane').then((module) => ({
    default: module.DeviceWindowPane,
  })),
)

/**
 * A phone or a tablet in a window of its own, which keeps the device's proportions and turns with
 * it. It closes once the session no longer holds the device.
 */
export function DeviceTabWindow(tab: SessionTab) {
  const { sessionId, id } = tab
  const { t } = useTranslation(['devices', 'shell'])
  const readOnly = useSessionBotWorkReadOnly(sessionId)
  const narrow = useNarrowerThan(DEVICE_NARROW)
  const device = useDevicesStore((s) =>
    s.devices.find((entry) => entry.id === id && entry.sessionId === sessionId),
  )
  const gone = useDevicesStore((s) => s.loaded && s.error === null) && !device
  const name = device?.name ?? t('devices:title')
  const control = device?.operator?.control.kind
  useDevicePolling()
  useWindowName(name)
  useEffect(() => {
    if (gone) window.close()
  }, [gone])
  if (!device) return null
  return (
    <PaneWindow
      pane="devices"
      tab={tab}
      lead={
        <TabName
          icon={
            <TabMark
              icon={<PaneIcon icon={markOf(device)} size={16} />}
              control={control === 'agent' || control === 'asks' ? control : null}
            />
          }
          name={name}
        >
          {!narrow && device.osVersion && <span className="k-tw-system">{systemOf(device)}</span>}
        </TabName>
      }
      ending={
        readOnly
          ? null
          : {
              label: t('shell:tabWindow.endDevice'),
              description: disconnectHint(t, device),
              icon: Unlink01Icon,
              run: () => void closeDevice(sessionId, device.id),
            }
      }
    >
      <DeviceWindowPane sessionId={sessionId} device={device} readOnly={readOnly} narrow={narrow} />
    </PaneWindow>
  )
}
