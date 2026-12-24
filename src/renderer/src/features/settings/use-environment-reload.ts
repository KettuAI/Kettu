import { useState } from 'react'
import { useRefresh } from '@renderer/components/refresh'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'

/**
 * Reload environment and what came of it, until it is pressed again. A read that failed is an
 * answer too, not a rejected request: the environment then carries the reason.
 */
export function useEnvironmentReload(): {
  reload: () => void
  reloading: boolean
  outcome: 'reloaded' | 'failed' | null
  error: string | null
} {
  const { useAgentsStore } = useHostScope()
  const refresh = useRefresh()
  const [result, setResult] = useState<{ error: string | null } | null>(null)
  const readFailed = useAgentsStore(
    (s) => s.environment?.readFailed === true || s.environment?.source === 'fallback',
  )
  const warning = useAgentsStore((s) => s.environment?.warning ?? null)
  const reload = () => {
    setResult(null)
    refresh
      .run(() => useAgentsStore.getState().reloadEnvironment())
      .then(
        () => setResult({ error: null }),
        (e: unknown) => setResult({ error: errorMessage(e) }),
      )
  }
  const error = result && (result.error ?? (readFailed ? warning : null))
  return {
    reload,
    reloading: refresh.phase === 'turning',
    outcome: !result ? null : error !== null || readFailed ? 'failed' : 'reloaded',
    error,
  }
}
