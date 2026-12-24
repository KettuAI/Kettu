// The way to the proxy's settings from a message about a download that nothing came through for.

import type { ToastActionSpec } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { openSettingsRow } from '@renderer/stores/view'
import { openHostSettingsRow } from './host-sections'

/** Without a host it is the one Settings is at, or the window's. */
export function openProxySettings(hostId?: string | null): void {
  if (hostId === undefined) openSettingsRow('advanced', null, 'proxy')
  else openHostSettingsRow(hostId, 'advanced', null, 'proxy')
}

/** Whether the host said that a request failed on the network, where the proxy may help. */
function failedOnNetwork(error: unknown): boolean {
  const data = (error as { data?: { network?: unknown } | null } | null)?.data
  return data?.network === true
}

/** The toast's actions for a failed download: another try, and the proxy when it may help. */
export function downloadToastActions(
  error: unknown,
  retry: () => void,
): { retry: ToastActionSpec; proxy?: ToastActionSpec } {
  const network = failedOnNetwork(error)
  return {
    retry: {
      label: i18n.t(network ? 'settings:agents.task.tryAgain' : 'common:actions.retry'),
      onClick: retry,
    },
    ...(network
      ? {
          proxy: {
            label: i18n.t('settings:agents.task.proxySettings'),
            onClick: () => openProxySettings(),
          },
        }
      : {}),
  }
}
