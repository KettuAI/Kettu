import { useEffect, useState } from 'react'
import { errorMessage, host } from '@renderer/lib/host'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'

const POLL_MS = 2_000

export interface TaskOutput {
  /** The end of the output, null until the first read. */
  text: string | null
  truncated: boolean
  /** Why the last read failed; the text of an earlier read stays. */
  error: string | null
}

const UNREAD: TaskOutput = { text: null, truncated: false, error: null }

/**
 * A background task's output while `enabled`: read at once, then every `every` ms while `live`
 * (2 s unless given), and once more when the task ends.
 */
export function useTaskOutput(
  sessionId: string,
  taskId: string,
  { enabled, live, every = POLL_MS }: { enabled: boolean; live: boolean; every?: number },
): TaskOutput {
  const [output, setOutput] = useState<TaskOutput>(UNREAD)

  useEffect(() => {
    if (!enabled) return
    let current = true
    let reading = false
    let loaded = false
    let timer: ReturnType<typeof setInterval> | undefined
    const read = () => {
      if (reading) return
      reading = true
      host('sessions.taskOutput', { sessionId, taskId })
        .then((result) => {
          if (!current) return
          loaded = true
          setOutput((prev) =>
            prev.text === result.output && prev.truncated === result.truncated && !prev.error
              ? prev
              : { text: result.output, truncated: result.truncated, error: null },
          )
        })
        .catch((error: unknown) => {
          if (current) setOutput((prev) => ({ ...prev, error: errorMessage(error) }))
        })
        .finally(() => {
          reading = false
        })
    }
    const stopPolling = () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const startPolling = () => {
      if (!current || !live || timer !== undefined || isPageHidden()) return
      timer = setInterval(read, every)
    }
    if (!isPageHidden()) {
      read()
      startPolling()
    }
    const unsubscribeVisibility = subscribePageVisibility((hidden) => {
      if (!current) return
      if (hidden) {
        stopPolling()
        return
      }
      if (live || !loaded) read()
      startPolling()
    })
    return () => {
      current = false
      stopPolling()
      unsubscribeVisibility()
    }
  }, [sessionId, taskId, enabled, live, every])

  return output
}
