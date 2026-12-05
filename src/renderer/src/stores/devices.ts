import { useEffect } from 'react'
import { create } from 'zustand'
import type { DeviceEnvironment, DeviceInfo, DeviceOperator } from '@shared/device-host'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useSessionsStore } from '@renderer/stores/sessions'
import { isSurfaceKind } from '@renderer/stores/surface-tabs'
import { useViewStore } from '@renderer/stores/view'

interface DevicesStore {
  environment: DeviceEnvironment | null
  /** Every device of this computer, as the device host last listed them. */
  devices: DeviceInfo[]
  loaded: boolean
  error: string | null
  /** The device each session's pane shows. */
  selected: Record<string, string>
  /** Sessions whose agent opened a device while the panel showed another pane. */
  unseen: Record<string, true>
  /** A device the pane is opening, booting it first when it is off. */
  opening: Record<string, string>
  /** How the stream of each device a pane shows is doing, as its screen last heard. */
  streams: Record<string, DeviceStream>
  /** The device whose screen is being recorded, and since when. */
  recording: { deviceId: string; since: number } | null
}

export interface DeviceStream {
  state: 'starting' | 'live' | 'stopped' | 'error'
  error: string | null
  /** A picture was drawn, which stays under a stream that ended. */
  drawn: boolean
}

export const useDevicesStore = create<DevicesStore>()(() => ({
  environment: null,
  devices: [],
  loaded: false,
  error: null,
  selected: {},
  unseen: {},
  opening: {},
  streams: {},
  recording: null,
}))

/** Why the host refused: its own words, or the pane's for a session that is full. */
function refusal(error: unknown): string {
  const data = (error as { data?: { limit?: unknown } } | null)?.data
  return typeof data?.limit === 'number'
    ? i18n.t('devices:add.full', { count: data.limit })
    : errorMessage(error)
}

// 记录当前窗口内处于可见态的设备列表界面数量，仅在 > 0 时请求宿主开启周期轮询。
let pollConsumers = 0

function syncHostPolling(active: boolean): void {
  const method = active ? 'devices.watchList' : 'devices.unwatchList'
  // 忽略旧版远端宿主可能返回的 unknown_method，避免界面打开报错。
  void window.kettu.devices.request(method, {}).catch(() => undefined)
}

/** 持有设备列表按需轮询引用；首个观察者接入时保留上次列表并立即刷新，全部离开后停止轮询。 */
export function retainDevicePolling(): () => void {
  let released = false
  pollConsumers += 1
  if (pollConsumers === 1) syncHostPolling(true)
  void loadDevices()
  return () => {
    if (released) return
    released = true
    pollConsumers = Math.max(0, pollConsumers - 1)
    if (pollConsumers === 0) syncHostPolling(false)
  }
}

/** 声明当前组件可见时需要实时设备列表轮询。 */
export function useDevicePolling(active = true): void {
  useEffect(() => {
    if (!active) return
    return retainDevicePolling()
  }, [active])
}

/** Lists the devices and what this computer can run, once the pane or the toggle needs them. */
export async function loadDevices(): Promise<void> {
  try {
    const [environment, devices] = await Promise.all([
      window.kettu.devices.request('devices.environment', {}),
      window.kettu.devices.request('devices.list', {}),
    ])
    useDevicesStore.setState({ environment, devices, loaded: true, error: null })
  } catch (error) {
    useDevicesStore.setState({ loaded: true, error: errorMessage(error) })
  }
}

/** The devices a session holds, in the order the host lists them. */
export function devicesOf(devices: DeviceInfo[], sessionId: string | null): DeviceInfo[] {
  return sessionId ? devices.filter((device) => device.sessionId === sessionId) : []
}

export async function openDevice(sessionId: string, deviceId: string): Promise<void> {
  useDevicesStore.setState((s) => ({
    opening: { ...s.opening, [sessionId]: deviceId },
    error: null,
  }))
  try {
    const info = await window.kettu.devices.request('devices.open', { deviceId, sessionId })
    useDevicesStore.setState((s) => ({ selected: { ...s.selected, [sessionId]: info.id } }))
  } catch (error) {
    // The user closed it themselves while it booted.
    if ((error as { data?: { reason?: unknown } } | null)?.data?.reason === 'closed') return
    toast(refusal(error))
  } finally {
    useDevicesStore.setState((s) => {
      const opening = { ...s.opening }
      delete opening[sessionId]
      return { opening }
    })
  }
}

export async function closeDevice(
  sessionId: string,
  deviceId: string,
  shutdown = false,
): Promise<void> {
  try {
    await window.kettu.devices.request('devices.close', { deviceId, sessionId, shutdown })
  } catch (error) {
    toast(errorMessage(error))
  }
}

/** Takes a device another session holds into this one. */
export async function moveDevice(sessionId: string, deviceId: string): Promise<void> {
  try {
    const info = await window.kettu.devices.request('devices.move', { deviceId, sessionId })
    useDevicesStore.setState((s) => ({ selected: { ...s.selected, [sessionId]: info.id } }))
  } catch (error) {
    toast(refusal(error))
  }
}

/** Take over or Hand back a device a turn uses, from the session's pane or its composer's label. */
export function controlDevice(
  method: 'devices.takeOver' | 'devices.handBack',
  deviceId: string,
  sessionId: string,
): void {
  void window.kettu.devices
    .request(method, { deviceId, sessionId })
    .catch((error: unknown) => toast(errorMessage(error)))
}

/** Shuts a simulator or emulator down; its tab stays, to start it again. */
export async function shutDownDevice(sessionId: string, deviceId: string): Promise<void> {
  try {
    await window.kettu.devices.request('devices.shutdown', { deviceId, sessionId })
  } catch (error) {
    toast(errorMessage(error))
  }
}

export function setDeviceStream(deviceId: string, stream: DeviceStream | null): void {
  useDevicesStore.setState((s) => {
    const streams = { ...s.streams }
    if (stream) streams[deviceId] = stream
    else delete streams[deviceId]
    return { streams }
  })
}

export function selectDevice(sessionId: string, deviceId: string): void {
  useDevicesStore.setState((s) => ({ selected: { ...s.selected, [sessionId]: deviceId } }))
}

export function seenDevices(sessionId: string): void {
  useDevicesStore.setState((s) => {
    if (!s.unseen[sessionId]) return s
    const unseen = { ...s.unseen }
    delete unseen[sessionId]
    return { unseen }
  })
}

/**
 * Follows the device list the host sends. A device an agent opens shows in its session's panel
 * when that panel shows nothing else; one showing another pane keeps it, and the toggle gets a dot.
 */
export function initDevices(): void {
  window.kettu.devices.onEvent((event) => {
    if (event.type === 'devices.changed') {
      useDevicesStore.setState({ devices: event.devices, loaded: true })
    }
  })
  // From main, so a window that never opened the pane still hears it; a web page hears it from
  // the device host itself.
  const opened = ({ sessionId, deviceId }: { sessionId: string; deviceId: string }): void => {
    if (!useSessionsStore.getState().byId[sessionId]) return
    useDevicesStore.setState((s) => ({ selected: { ...s.selected, [sessionId]: deviceId } }))
    void loadDevices()
    const shown = useViewStore.getState().sidePane[sessionId]
    if (shown === undefined || shown === 'surfaces') {
      useViewStore.setState((s) => ({ sidePane: { ...s.sidePane, [sessionId]: 'devices' } }))
    } else if (!isSurfaceKind(shown)) {
      // A terminal or a page showing has the device's tab beside its own in the row.
      useDevicesStore.setState((s) => ({ unseen: { ...s.unseen, [sessionId]: true } }))
    }
  }
  window.kettu.devices.onOpened(opened)
  window.kettu.devices.onEvent((event) => {
    if (event.type === 'device.opened' && isWeb) opened(event)
  })
  window.kettu.devices.onConnection((state) => {
    if (state !== 'connected') return
    if (pollConsumers > 0) {
      syncHostPolling(true)
      void loadDevices()
      return
    }
    if (useDevicesStore.getState().devices.some((device) => device.sessionId !== null)) {
      void loadDevices()
    }
  })
}

/**
 * The device the status line names: the one the user holds first, then the one the agent acts on,
 * then any device the turn uses; null when none is used.
 */
export function deviceInUse(
  devices: DeviceInfo[],
  sessionId: string,
): (DeviceInfo & { operator: DeviceOperator }) | null {
  let found: (DeviceInfo & { operator: DeviceOperator }) | null = null
  const rank = (operator: DeviceOperator): number =>
    operator.control.kind === 'you'
      ? 2
      : operator.control.kind === 'agent' && operator.control.acting
        ? 1
        : 0
  for (const device of devices) {
    const operator = device.operator
    if (!operator || device.sessionId !== sessionId) continue
    if (!found || rank(operator) > rank(found.operator)) found = { ...device, operator }
  }
  return found
}
