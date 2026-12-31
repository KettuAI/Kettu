import { useMemo } from 'react'
import { sessionHost } from '@renderer/lib/host'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { sessionKey, useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { cardIdOf } from './entries/workflow-tools'
import { gapSplitIndex, signatureOf, withoutHidden } from './thread-items'
import { placeWorkflows, type WorkflowPlaces } from './workflow-places'

const NO_ENTRIES: readonly string[] = []
const NOTHING_KNOWN = '?'

function useWorkflowPlaces(
  sessionId: string,
  order: readonly string[],
  signature: string,
): { places: WorkflowPlaces; signature: string } {
  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath)
  const key = sessionKey(
    sessionId,
    projectPath ? hostOfSession({ projectPath }) : sessionHost(sessionId),
  )
  const cards = useMemo(() => {
    const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId ?? {}
    return order.flatMap((id, i) => {
      const entry = signature[i] === 'f' ? byId[id] : undefined
      return (entry?.kind === 'tool' && cardIdOf(entry)) || []
    })
  }, [sessionId, order, signature])
  // One word per card, so the thread is laid out again only when a card starts a workflow.
  const known = useSuggestionsStore((s) => {
    const status = cards.length > 0 ? s.sessions[key]?.status : undefined
    return cards
      .map((id) => {
        const answer = s.byId[id]?.answer
        if (!answer) return status === 'loaded' || status === 'error' ? '' : NOTHING_KNOWN
        return answer.kind === 'started' ? answer.taskId : ''
      })
      .join(' ')
  })
  return useMemo(() => {
    const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId ?? {}
    const tasks = known.split(' ')
    return placeWorkflows(order, signature, byId, (cardId) => {
      const task = cardId ? tasks[cards.indexOf(cardId)] : ''
      return task === NOTHING_KNOWN ? undefined : task || null
    })
  }, [sessionId, order, signature, cards, known])
}

/**
 * A thread's entries as it shows them, with their signature: without the ones it does not draw, and
 * with what came of each workflow either in the workflow's card or an entry of its own.
 */
export function useThreadOrder(sessionId: string) {
  const allOrder = useThreadsStore((s) => s.replicas[sessionId]?.state?.order)
  const allSignature = useThreadsStore((s) => signatureOf(s.replicas[sessionId]?.state))
  const gapBeforeId = useThreadsStore((s) => s.replicas[sessionId]?.gap?.beforeEntryId ?? null)
  const { places, signature: placed } = useWorkflowPlaces(
    sessionId,
    allOrder ?? NO_ENTRIES,
    allSignature,
  )
  const { order, signature } = useMemo(
    () => withoutHidden(allOrder ?? [], placed),
    [allOrder, placed],
  )
  const gapIndex = useMemo(
    () => gapSplitIndex(allOrder ?? [], placed, gapBeforeId),
    [allOrder, placed, gapBeforeId],
  )
  return { allOrder, order, signature, gapIndex, gapBeforeId, places }
}
