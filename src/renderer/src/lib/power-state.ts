// Tracks battery / low-power status across desktop (Electron powerMonitor) and web browsers.

import { useSyncExternalStore } from 'react'
import type { PowerState } from '@shared/ipc'
import { isWeb } from './platform'

interface BatteryManagerLike {
  charging: boolean
  level: number
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

interface NavigatorWithPower extends Navigator {
  getBattery?: () => Promise<BatteryManagerLike>
  connection?: {
    saveData?: boolean
    addEventListener?: (type: string, listener: () => void) => void
  }
}

let state: PowerState = { onBattery: false, lowPower: false }
let initialized = false
const listeners = new Set<() => void>()

function publish(next: PowerState): void {
  if (next.onBattery === state.onBattery && next.lowPower === state.lowPower) return
  state = next
  for (const listener of listeners) listener()
}

function initOnce(): void {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  if (!isWeb && window.kettu?.power) {
    window.kettu.power.onChanged(publish)
    void window.kettu.power
      .get()
      .then(publish)
      .catch(() => {})
    return
  }
  const nav = navigator as NavigatorWithPower
  const readSaveData = (): boolean => nav.connection?.saveData === true
  let battery: BatteryManagerLike | null = null
  const syncWeb = (): void => {
    const onBattery = battery ? !battery.charging : false
    const lowBattery = battery ? !battery.charging && battery.level <= 0.2 : false
    publish({ onBattery, lowPower: onBattery || lowBattery || readSaveData() })
  }
  nav.connection?.addEventListener?.('change', syncWeb)
  if (typeof nav.getBattery === 'function') {
    void nav
      .getBattery()
      .then((manager) => {
        battery = manager
        syncWeb()
        manager.addEventListener?.('chargingchange', syncWeb)
        manager.addEventListener?.('levelchange', syncWeb)
      })
      .catch(() => syncWeb())
  } else {
    syncWeb()
  }
}

function subscribe(listener: () => void): () => void {
  initOnce()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isLowPowerOrBattery(): boolean {
  initOnce()
  return state.onBattery || state.lowPower
}

export function useLowPowerOrBattery(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      initOnce()
      return state.onBattery || state.lowPower
    },
    () => false,
  )
}
