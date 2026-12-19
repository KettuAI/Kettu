import { create } from 'zustand'
import type { WebLockState, WebLockTimeoutMinutes } from '@shared/ipc'

interface WebLockStoreState {
  available: boolean
  loaded: boolean
  enabled: boolean
  autoLockMinutes: WebLockTimeoutMinutes
}

const INITIAL: WebLockStoreState = {
  available: false,
  loaded: false,
  enabled: false,
  autoLockMinutes: 15,
}

export const useWebLockStore = create<WebLockStoreState>(() => INITIAL)

let initialized = false

/** Initializes the web-lock store from `window.kettu.webLock` once per window lifecycle. */
export async function initWebLockStore(): Promise<void> {
  const api = typeof window !== 'undefined' ? window.kettu?.webLock : undefined
  if (!api) {
    useWebLockStore.setState({ available: false, loaded: true, enabled: false })
    return
  }
  if (!initialized) {
    initialized = true
    api.onChanged((next: WebLockState) => {
      useWebLockStore.setState({
        available: true,
        loaded: true,
        enabled: next.enabled,
        autoLockMinutes: next.autoLockMinutes,
      })
    })
  }
  try {
    const state = await api.getState()
    useWebLockStore.setState({
      available: true,
      loaded: true,
      enabled: state.enabled,
      autoLockMinutes: state.autoLockMinutes,
    })
  } catch {
    useWebLockStore.setState({ available: true, loaded: true })
  }
}

export function triggerWebLock(): void {
  if (!useWebLockStore.getState().enabled) return
  window.kettu?.webLock?.lock()
}
