// Prepares workflow YAML before saving to a host: strips `limits.parallel` for hosts running
// older Kettu versions (< 0.1.109) and surfaces a clear notice that tasks there run 3 steps at a time.

import { prepareWorkflowYamlForHost, type HostWorkflowYamlResult } from '@shared/workflow-parallel'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostsStore } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'

/** Last reported Kettu version for `hostId`, or null for the local desktop host / unknown. */
export function hostVersionOf(hostId: string | null): string | null {
  if (hostId !== null) {
    const state = useHostsStore.getState()
    return (
      state.status?.hosts?.find((h) => h.id === hostId)?.version ??
      state.kept.find((h) => h.id === hostId)?.version ??
      null
    )
  }
  return isWeb ? (useWebHostStore.getState().host?.version ?? null) : null
}

/**
 * Strips `limits.parallel` when saving a workflow to a computer whose Kettu version predates
 * `WORKFLOW_PARALLEL_SINCE`, returning the prepared YAML and a notice message/toast helper.
 */
export function prepareWorkflowForHostSave(
  yaml: string,
  hostId: string | null,
): Omit<HostWorkflowYamlResult, 'notice'> & {
  notice: string | null
  notifyIfStripped: () => void
} {
  const version = hostVersionOf(hostId)
  const prepared = prepareWorkflowYamlForHost(yaml, version)
  const notice = prepared.notice
    ? i18n.t('tasks:editor.parallelStrippedToast', { version: prepared.notice.hostVersion })
    : null
  return {
    text: prepared.text,
    strippedParallel: prepared.strippedParallel,
    invalidParallel: prepared.invalidParallel,
    previousParallel: prepared.previousParallel,
    notice,
    notifyIfStripped: () => {
      if (notice) toast(notice, undefined, { tone: 'info' })
    },
  }
}
