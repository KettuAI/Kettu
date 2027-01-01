import type { DeviceInfo } from '@shared/device-host'
import { canRecordDeviceVideo, canTakeDeviceScreenshot } from '@shared/device-pane-state'
import { useDevicesStore } from '@renderer/stores/devices'
import { canRecord } from './device-capture'

/** Whether the device runs and nothing keeps it from being shown. */
export function isDeviceRunning(device: DeviceInfo): boolean {
  return device.problems.length === 0 && (device.state === 'booted' || device.state === 'connected')
}

/** What can be taken of the device's screen now, and since when a recording of it runs. */
export function useCapture(device: DeviceInfo): {
  screenshot: boolean
  record: boolean
  since: number | null
} {
  const stream = useDevicesStore((s) => s.streams[device.id])
  const since = useDevicesStore((s) =>
    s.recording?.deviceId === device.id ? s.recording.since : null,
  )
  const running = isDeviceRunning(device)
  return {
    screenshot: canTakeDeviceScreenshot(running, stream),
    record: canRecordDeviceVideo(running, stream, canRecord()),
    since,
  }
}
