import {
  Moon02Icon,
  PaintBoardIcon,
  RecordIcon,
  RotateClockwiseIcon,
  ShutDownIcon,
  Sun03Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DeviceInfo } from '@shared/device-host'
import type { TabWindowShape } from '@shared/tab-window'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { PaneBody, PaneContext } from '@renderer/features/shell/panel-button'
import { useTitleMenu } from '@renderer/features/shell/pane-title'
import { pressDeviceButton, shutDownDevice } from '@renderer/stores/devices'
import { isDeviceRunning, useCapture } from './capture'
import { CaptureTools } from './capture-tools'
import { startRecording } from './device-capture'
import { DeviceShown } from './device-stage'
import { useDeviceAppearance } from './use-device-appearance'

const keepShape = (shape: TabWindowShape): void => window.kettu.tabWindows?.shape(shape)

/** A device in a window of its own, whose title row has its tools. */
export function DeviceWindowPane({
  sessionId,
  device,
  readOnly,
  narrow,
}: {
  sessionId: string
  device: DeviceInfo
  readOnly: boolean
  /** The title row has room for one of the tools. */
  narrow: boolean
}) {
  const { t } = useTranslation('devices')
  const running = isDeviceRunning(device)
  const { record, since } = useCapture(device)
  const { appearance, onOpenChange, choose } = useDeviceAppearance({
    deviceId: device.id,
    sessionId,
    running,
  })
  useTitleMenu(
    () => {
      const recording: MenuItem[] =
        narrow && since === null
          ? [
              {
                label: t('actions.record'),
                icon: RecordIcon,
                disabled: !record,
                onSelect: () => startRecording(device),
              },
            ]
          : []
      if (readOnly) return recording
      const held = !running || device.operator?.control.kind === 'agent'
      const items: MenuItem[] = [
        ...recording,
        {
          label: t('buttons.rotate'),
          icon: RotateClockwiseIcon,
          disabled: held,
          onSelect: () => pressDeviceButton(sessionId, device.id, 'rotate'),
        },
        {
          label: t('more.appearance'),
          icon: PaintBoardIcon,
          disabled: !appearance,
          submenu: [
            {
              label: t('more.light'),
              icon: Sun03Icon,
              checked: appearance === 'light',
              onSelect: () => choose('light'),
            },
            {
              label: t('more.dark'),
              icon: Moon02Icon,
              checked: appearance === 'dark',
              onSelect: () => choose('dark'),
            },
          ],
        },
      ]
      if (device.kind !== 'physical') {
        items.push({
          label: t('more.shutDown'),
          icon: ShutDownIcon,
          disabled: device.state === 'shutdown',
          onSelect: () => void shutDownDevice(sessionId, device.id),
        })
      }
      return items.map((item, index) => (index === 0 ? { ...item, divider: true } : item))
    },
    () => onOpenChange(true),
  )
  return (
    <PaneBody data-devices-panel="">
      <PaneContext tools={<CaptureTools device={device} sessionId={sessionId} narrow={narrow} />} />
      <div className="kp-body">
        <DeviceShown
          device={device}
          sessionId={sessionId}
          readOnly={readOnly}
          onShape={keepShape}
        />
      </div>
    </PaneBody>
  )
}
