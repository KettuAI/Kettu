// A server that comes as a bundle, between its download and its install: the host keeps it staged
// until the user went through what it asks for.

import type { BundlePlan } from '@shared/market-community'
import type { CatalogServer } from '@shared/marketplace'
import { toast } from '@renderer/components/ui/toast'
import { downloadToastActions } from '@renderer/features/settings/proxy-action'
import { errorMessage } from '@renderer/lib/host'
import type { HostScope } from '@renderer/stores/host-scope'
import { i18n } from '@renderer/lib/i18n'

// One array for every read without keys, since a selector that returns a new one each time renders
// for ever.
export const EMPTY_BUNDLE_KEYS: string[] = []

export function warn(message: string): void {
  toast(message, undefined, { tone: 'warning' })
}

/** Says that a bundle did not come, with another try and, for the network, the proxy's settings. */
export function notDownloaded(message: string, error: unknown, start: () => Promise<void>): void {
  const { retry, proxy } = downloadToastActions(error, () => void start())
  toast(message, retry, { tone: 'warning', secondaryAction: proxy })
}

/** The values for the host's arguments and for the key store, from the form's values by key. */
export function split(plan: BundlePlan, values: Record<string, string>) {
  const args: Record<string, string> = {}
  const env: Record<string, string> = {}
  for (const input of plan.inputs) {
    const value = values[input.key]?.trim() ?? ''
    if (input.env && value) env[input.env] = value
    if (input.args) args[input.key] = value
  }
  return { args, env }
}

export async function commit(
  scope: HostScope,
  plan: BundlePlan,
  values: Record<string, string>,
): Promise<{ server: CatalogServer; env: Record<string, string> } | null> {
  const { args, env } = split(plan, values)
  try {
    const server = await scope.request('market.bundleCommit', { token: plan.token!, values: args })
    return { server, env }
  } catch (e) {
    warn(tm('toast.installFailed', { name: plan.name, error: errorMessage(e) }))
    return null
  }
}

export function cancel(scope: HostScope, plan: BundlePlan | null): void {
  if (plan?.token) void scope.request('market.bundleCancel', { token: plan.token }).catch(() => {})
}

export const tm = i18n.getFixedT(null, 'marketplace')
