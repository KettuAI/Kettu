import { useEffect, useState } from 'react'
import type { DeviceAppearance } from '@shared/device-host'
import { DeviceAppearanceController, type DeviceAppearanceTarget } from '@shared/device-pane-state'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'

/**
 * The device's light or dark look, asked each time the menu that offers it opens. Undefined until
 * the host answers; null where it cannot tell or set it.
 */
export function useDeviceAppearance({ deviceId, sessionId, running }: DeviceAppearanceTarget): {
  appearance: DeviceAppearance | null | undefined
  onOpenChange: (shown: boolean) => void
  choose: (next: DeviceAppearance) => void
} {
  const targetKey = `${sessionId ?? ''}:${deviceId ?? ''}:${running ? 1 : 0}`
  const defaultAppearance: DeviceAppearance | null | undefined =
    deviceId && sessionId && running ? undefined : null
  const [controller] = useState(
    () => new DeviceAppearanceController({ deviceId, sessionId, running }),
  )
  const [appearanceState, setAppearanceState] = useState<{
    targetKey: string
    value: DeviceAppearance | null | undefined
  }>(() => ({ targetKey, value: controller.current() }))
  const appearance =
    appearanceState.targetKey === targetKey ? appearanceState.value : defaultAppearance

  useEffect(() => {
    controller.activate()
    return () => controller.dispose()
  }, [controller])

  useEffect(() => {
    controller.syncTarget({ deviceId, sessionId, running })
  }, [controller, deviceId, sessionId, running])

  const onOpenChange = (shown: boolean): void => {
    controller.syncTarget({ deviceId, sessionId, running })
    const { changed, token } = controller.onMenuOpenChange(shown)
    if (changed) setAppearanceState({ targetKey, value: controller.current() })
    if (!token) return
    window.kettu.devices
      .request('devices.appearance', { deviceId: token.deviceId, sessionId: token.sessionId })
      .then((result) => {
        if (controller.resolveQuery(token, result.appearance)) {
          setAppearanceState({ targetKey, value: controller.current() })
        }
      })
      .catch(() => {
        if (controller.rejectQuery(token)) {
          setAppearanceState({ targetKey, value: controller.current() })
        }
      })
  }
  const choose = (next: DeviceAppearance): void => {
    controller.syncTarget({ deviceId, sessionId, running })
    const token = controller.beginSet(next)
    if (!token) return
    setAppearanceState({ targetKey, value: controller.current() })
    window.kettu.devices
      .request('devices.setAppearance', {
        deviceId: token.deviceId,
        sessionId: token.sessionId,
        appearance: next,
      })
      .catch((error: unknown) => {
        if (controller.rollbackSet(token)) {
          setAppearanceState({ targetKey, value: controller.current() })
        }
        toast(errorMessage(error))
      })
  }

  return { appearance, onOpenChange, choose }
}
