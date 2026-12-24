import { useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import type { ThreadEntry } from '@shared/thread'
import { entryToInboxItem } from '@renderer/features/overview/inbox-model'
import { AnswerPause, movedElsewhere, pauseHandlers } from '@renderer/lib/answer-pause'
import {
  channelReplyKey,
  entryKey,
  isOwnAnswer,
  requestKey,
  suggestionKey,
} from '@renderer/lib/own-answers'
import { entryIdAt } from '@renderer/lib/protected-surface'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { cardIdOf } from './entries/workflow-tools'
import { pauseCardKeys, waitingEntries } from './waiting-card'

/** What an answer to a waiting entry is noted under. */
export function answerKeyOf(sessionId: string, entry: ThreadEntry): string {
  if ((entry.kind === 'tool' || entry.kind === 'bot_work_request') && entry.permission) {
    return requestKey(entry.permission.requestId)
  }
  if (entry.kind === 'bot_channel_reply') return channelReplyKey(entry.replyId)
  const suggestion = entry.kind === 'tool' ? cardIdOf(entry) : null
  return suggestion ? suggestionKey(suggestion) : entryKey(sessionId, entry.id)
}

function titleOf(sessionId: string, entry: ThreadEntry): string {
  const suggestion = entry.kind === 'tool' ? cardIdOf(entry) : null
  if (suggestion) {
    return useSuggestionsStore.getState().byId[suggestion]?.workflow.name ?? ''
  }
  const summary = useSessionsStore.getState().byId[sessionId]
  return (summary && entryToInboxItem(entry, summary, undefined)?.title) ?? ''
}

/**
 * Pauses the thread's waiting cards when one of them was handled elsewhere and another took its
 * place, under the pointer or as the one the keys answer. `handlers` go on the session's root.
 */
export function useWaitingPause(sessionId: string, root: RefObject<HTMLElement | null>) {
  const [{ clicks, keys }] = useState(() => ({
    clicks: new AnswerPause(),
    keys: new AnswerPause(),
  }))

  useLayoutEffect(() => {
    const stateOf = () => useThreadsStore.getState().replicas[sessionId]?.state
    const keysOf = (entries: ThreadEntry[]) => entries.map((entry) => answerKeyOf(sessionId, entry))
    let state = stateOf()
    let before = keysOf(waitingEntries(sessionId))
    const check = () => {
      state = stateOf()
      const entries = waitingEntries(sessionId)
      if (entries.length === 0 && before.length === 0) return
      const after = keysOf(entries)
      const moved = movedElsewhere(before, after, isOwnAnswer)
      before = after
      if (moved.clicks) clicks.start(root.current)
      if (!moved.keys) return
      keys.start(null)
      keys.say(titleOf(sessionId, entries[0]!))
    }
    const stops = [
      useThreadsStore.subscribe(() => {
        if (stateOf() !== state) check()
      }),
      useSuggestionsStore.subscribe(check),
      pauseCardKeys(sessionId, keys),
    ]
    return () => {
      for (const stop of stops) stop()
      clicks.end()
      keys.end()
    }
  }, [sessionId, root, clicks, keys])

  const handlers = useMemo(() => {
    const onWaitingCard = (target: Element) => {
      const id = entryIdAt(target)
      return id !== null && waitingEntries(sessionId).some((entry) => entry.id === id)
    }
    return pauseHandlers(onWaitingCard, clicks, keys)
  }, [sessionId, clicks, keys])
  return { handlers, keys }
}
