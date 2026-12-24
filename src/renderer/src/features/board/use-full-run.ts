import { useEffect, useState } from 'react'
import { errorMessage } from '@renderer/lib/host'
import { loadFullEntry } from '@renderer/stores/threads'
import type { SessionCommandRun } from './command-runs-model'

export interface FullRunState {
  /** The run's output is still a digest and is being read. */
  loading: boolean
  /** Why the last read failed. */
  error: string | null
  retry: () => void
}

/**
 * Reads the output of the shown run whole, as opening its step in the thread does, when the page
 * of the thread brought only a digest of it. The run then gets its output from the thread.
 */
export function useFullRun(
  sessionId: string,
  run: SessionCommandRun | null,
  enabled: boolean,
): FullRunState {
  const entry = enabled ? run?.digestedEntry : undefined
  const [attempt, setAttempt] = useState(0)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const key = `${sessionId}:${entry?.id}:${attempt}`

  // By the entry rather than its id: a thread read again brings its digest back.
  useEffect(() => {
    if (!entry) return
    let current = true
    loadFullEntry(sessionId, entry.id).catch((error: unknown) => {
      if (current) setFailure({ key, message: errorMessage(error) })
    })
    return () => {
      current = false
    }
  }, [sessionId, entry, key])

  const error = entry && failure?.key === key ? failure.message : null
  return {
    loading: entry !== undefined && error === null,
    error,
    retry: () => setAttempt((n) => n + 1),
  }
}
