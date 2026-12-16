import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  fleetClientDismissId,
  fleetHarnessDismissId,
  isLocalUpdateDismissed,
} from '@shared/fleet-harness-updates'
import { usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useBrowserExtensionUpdatesStore } from '@renderer/stores/browser-extension-updates'
import { useFleetUpdatesStore } from '@renderer/stores/fleet-updates'
import { localHarnessCounts, useSessionsStore } from '@renderer/stores/sessions'
import { useUpdatesStore } from '@renderer/stores/updates'
import { appUpdateNotice } from './app-updates'
import { updateBatch, updateCard, updateItems, type UpdatesInput } from './card-model'

const NO_SESSIONS: UpdatesInput['sessions'] = []

/** What the update card and its review list show, from the updater, the agents and the sessions. */
export function useUpdates() {
  // The words come from i18n.t, so a language change has to render them again.
  useTranslation()
  const statuses = useAgentsStore(useShallow((s) => usableAgents(s.order, s.byId)))
  const taskErrors = useAgentsStore((s) => s.taskErrors)
  const status = useUpdatesStore((s) => s.status)
  const isLocalBeta = useUpdatesStore((s) => s.beta?.status?.isActiveBeta === true)
  const updatedSeen = useUpdatesStore((s) => s.updatedDismissed)
  const waiting = useUpdatesStore((s) => s.harnessWaiting)
  const queued = useUpdatesStore((s) => s.harnessQueued)
  const installing = useUpdatesStore((s) => s.harnessInstalling)
  const batch = useUpdatesStore((s) => s.harnessBatch)
  const browserExtension = useBrowserExtensionUpdatesStore((s) => s.status)
  const dismissedTaskIds = useFleetUpdatesStore((s) => s.dismissedTaskIds)
  // Harness updates are this computer's, so only its per-harness counts matter.
  const sessionCounts = useSessionsStore(useShallow((s) => localHarnessCounts(s.byId)))
  const input: UpdatesInput = {
    app: appUpdateNotice(status, updatedSeen, isLocalBeta),
    statuses,
    taskErrors,
    sessions: NO_SESSIONS,
    sessionCounts,
    waiting,
    queued,
    installing,
    batch,
    browserExtension,
  }
  const items = updateItems(input)
  const rawCard = updateCard(input)
  // When the user dismisses the multi-computer sidebar card, suppress the fallback local card
  // for the same already-dismissed local version/harnesses so it never pops up right underneath.
  const dismissible =
    rawCard !== null &&
    (rawCard.kind === 'one' || rawCard.kind === 'several' || rawCard.kind === 'failed')
  const localIds = items.flatMap((item) => {
    if (item.kind === 'app') {
      return item.notice.kind === 'updated' ? [] : [fleetClientDismissId(null, item.notice.version)]
    }
    if (item.kind === 'browser-extension') {
      return item.skipped ? [] : [item.offer.dismissId]
    }
    return item.skipped ? [] : [fleetHarnessDismissId(null, item.offer.agentId, item.offer.to)]
  })
  const suppressed = dismissible && isLocalUpdateDismissed(localIds, dismissedTaskIds)
  return {
    input,
    card: suppressed ? null : rawCard,
    items,
    batch: updateBatch(input),
  }
}
