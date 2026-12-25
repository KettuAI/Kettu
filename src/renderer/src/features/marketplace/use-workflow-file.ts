// Reading a version of a workflow’s file.

import { useEffect, useState } from 'react'
import type { ApprovedWorkflow, PendingWorkflowRead } from '@shared/workflow'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'

/** The file as the host read it, the hash an approval names with it, and what was approved before a change. */
interface ReadFile {
  text: string | null
  hash: string
  approved: ApprovedWorkflow | null
  pending: PendingWorkflowRead | null
}

/** Reads the workflow's file; again when `key` changes, as the library says the file did. */
export function useWorkflowFile(workflowId: string, key: string, enabled = true) {
  const scope = useHostScope()
  const [read, setRead] = useState<ReadFile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let live = true
    scope
      .request('workflows.read', { workflowId })
      .then((result) => {
        if (!live) return
        setRead({
          text: result.text,
          hash: result.entry.hash,
          approved: result.approved ?? null,
          pending: result.pending ?? null,
        })
        setError(null)
      })
      .catch((failure: unknown) => {
        if (live) setError(errorMessage(failure))
      })
    return () => {
      live = false
    }
  }, [scope, workflowId, key, enabled, attempt])
  return { read, error, retry: () => setAttempt((n) => n + 1) }
}
