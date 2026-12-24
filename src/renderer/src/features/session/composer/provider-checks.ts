import { isProviderUnreachable } from '@shared/agent-providers'
import { errorCode, hostAt } from '@renderer/lib/host'
import { getHostProviderState, reloadHostProvidersList } from '@renderer/stores/agent-providers'

/** How long a provider that did not answer waits for the next check. */
export const PROVIDER_RECHECK_MS = 30_000

type OnChecked = (running: boolean) => void

interface Check {
  watchers: Set<OnChecked>
  timer: ReturnType<typeof setTimeout> | null
  asking: boolean
}

// By host and provider, so the sessions of one provider share its checks.
const checks = new Map<string, Check>()

/** Whether the provider answers now, asked by its own host; null when that host could not say. */
async function askWhetherRunning(
  hostId: string | null,
  providerId: string,
): Promise<boolean | null> {
  try {
    const { updatedIds, failedIds } = await hostAt(hostId, 'providers.refreshModels', {
      providerIds: [providerId],
      force: true,
    })
    if (updatedIds.length > 0) await reloadHostProvidersList(hostId)
    if (failedIds && !failedIds.includes(providerId)) return true
    const provider = getHostProviderState(hostId)?.providers.find((p) => p.id === providerId)
    return !provider || !isProviderUnreachable(provider)
  } catch (error) {
    // A host from before this request cannot check, so what it last said stands.
    return errorCode(error) === 'unknown_method' ? false : null
  }
}

async function run(key: string, check: Check, hostId: string | null, providerId: string) {
  if (check.timer) clearTimeout(check.timer)
  check.timer = null
  check.asking = true
  const running = await askWhetherRunning(hostId, providerId)
  check.asking = false
  if (check.watchers.size === 0) {
    checks.delete(key)
    return
  }
  check.timer = setTimeout(() => void run(key, check, hostId, providerId), PROVIDER_RECHECK_MS)
  if (running !== null) for (const tell of [...check.watchers]) tell(running)
}

/**
 * Checks a provider at once, then every `PROVIDER_RECHECK_MS`, until the returned function is
 * called. Everyone who watches it hears of each check, and only one runs at a time.
 */
export function watchProvider(
  hostId: string | null,
  providerId: string,
  onChecked: OnChecked,
): () => void {
  const key = JSON.stringify([hostId, providerId])
  const check = checks.get(key) ?? { watchers: new Set(), timer: null, asking: false }
  checks.set(key, check)
  check.watchers.add(onChecked)
  if (!check.asking) void run(key, check, hostId, providerId)
  return () => {
    check.watchers.delete(onChecked)
    if (check.watchers.size > 0) return
    if (check.timer) clearTimeout(check.timer)
    check.timer = null
    if (!check.asking) checks.delete(key)
  }
}
