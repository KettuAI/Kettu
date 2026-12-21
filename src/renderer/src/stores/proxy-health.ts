// Local host proxy health state powering the sidebar proxy-unreachable card and false-sign-in
// suppression. Dismissing a card hides only the banner for the current unreachable proxy address
// in memory; false sign-in suppression stays active until the proxy recovers.

import { create } from 'zustand'
import type { ProxyHealthStatus } from '@shared/proxy-health'
import { host } from '@renderer/lib/host'

export interface ProxyHealthStore {
  status: ProxyHealthStatus | null
  dismissedKey: string | null
}

/** Key identifying the currently displayed proxy outage for in-memory card dismissal. */
export function proxyNoticeKey(status: ProxyHealthStatus | null): string | null {
  if (!status || status.state !== 'unreachable' || !status.proxyUrl) return null
  const scope = status.scope ?? 'global'
  const agents = scope === 'agent' ? status.affectedAgents.join(',') : ''
  return `${scope}:${status.proxyUrl}:${agents}`
}

export const useProxyHealthStore = create<ProxyHealthStore>()(() => ({
  status: null,
  dismissedKey: null,
}))

/** Applies a `proxy.healthChanged` event from the local agent host. */
export function receiveProxyHealth(status: ProxyHealthStatus): void {
  useProxyHealthStore.setState((state) => {
    const nextKey = proxyNoticeKey(status)
    return {
      status,
      // Auto-clear dismissal once the proxy recovers or switches to a different unreachable endpoint.
      dismissedKey: nextKey !== null && state.dismissedKey === nextKey ? state.dismissedKey : null,
    }
  })
}

/** Hides the current proxy-unreachable sidebar card until the proxy changes or recovers. */
export function dismissProxyHealthNotice(): void {
  useProxyHealthStore.setState((state) => ({
    dismissedKey: proxyNoticeKey(state.status),
  }))
}

/** Fetches the local agent host's current proxy health snapshot on startup or reconnect. */
export async function loadProxyHealth(): Promise<void> {
  try {
    const status = await host('proxy.status', undefined)
    receiveProxyHealth(status)
  } catch {
    // Older hosts without `proxy.status` simply stay null without failing bootstrap.
  }
}
