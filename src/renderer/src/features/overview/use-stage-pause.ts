import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { HomeKeyAction } from '@shared/home-inbox'
import { AnswerPause, pauseHandlers } from '@renderer/lib/answer-pause'
import {
  deliveryKey,
  inboxKey,
  isOwnAnswer,
  reminderKey,
  suggestionKey,
} from '@renderer/lib/own-answers'
import { answerKeyOf } from '@renderer/features/session/use-waiting-pause'
import type { InboxRequestItem } from './inbox-model'

/** What the reading stage shows; only `item` holds a request to answer. */
export type StageShown =
  | { kind: 'item'; key: string; answerKey: string | null; title: string }
  /** A session whose requests are still being read. */
  | { kind: 'loading'; key: string }
  /** The requests picked to answer together. */
  | { kind: 'batch' }
  /** What the user just answered, before `nextKey` follows it. */
  | { kind: 'hold'; key: string; answerKey: string | null; nextKey: string | null }

/** The actions of the desk's shortcuts that act on the request shown. */
const ON_SHOWN = new Set<HomeKeyAction['type']>(['primary', 'decline', 'pick-option', 'later'])

export function blockingAnswerKey(item: InboxRequestItem): string | null {
  if (item.source === 'entry') return answerKeyOf(item.sessionId, item.entry)
  return item.source === 'suggestion' ? suggestionKey(item.suggestion.id) : null
}

type StageItem =
  | { kind: 'blocking'; key: string; item: InboxRequestItem }
  | {
      kind: 'bot_delivery'
      key: string
      request: { id: string; title: string; delivery?: { summary: string } }
    }
  | { kind: 'reminder'; key: string; item: { title: string; reminder: { sessionId: string } } }
  | { kind: 'message'; key: string; item: { id: string; title: string } }

export function stageItem(entry: StageItem): StageShown {
  const { key } = entry
  switch (entry.kind) {
    case 'blocking': {
      const { item } = entry
      if (item.source === 'loading') return { kind: 'loading', key }
      return { kind: 'item', key, answerKey: blockingAnswerKey(item), title: item.title }
    }
    case 'bot_delivery': {
      const { id, title, delivery } = entry.request
      return { kind: 'item', key, answerKey: deliveryKey(id), title: delivery?.summary || title }
    }
    case 'reminder': {
      const { title, reminder } = entry.item
      return { kind: 'item', key, answerKey: reminderKey(reminder.sessionId), title }
    }
    case 'message':
      return { kind: 'item', key, answerKey: inboxKey(entry.item.id), title: entry.item.title }
  }
}

const idOf = (shown: StageShown | null): string | null =>
  shown === null
    ? null
    : shown.kind === 'batch'
      ? 'batch'
      : shown.kind === 'item'
        ? `item:${shown.key}:${shown.answerKey}`
        : `${shown.kind}:${shown.key}`

/**
 * Pauses the reading stage when another request took the place of the one shown by itself, and not
 * by the user's answer or choice. `picked` is the row the user chose, `view` all else they choose
 * what is shown with, and `busy` is set while an action of theirs on many requests runs.
 */
export function useStagePause({
  stage,
  shown,
  picked,
  view,
  busy,
}: {
  stage: RefObject<HTMLElement | null>
  shown: StageShown | null
  picked: string | null
  view: string
  busy: boolean
}) {
  const [pause] = useState(() => new AnswerPause())
  const last = useRef({ shown, picked, view })
  // The request left by itself, while what follows it is not on screen yet.
  const left = useRef(false)

  useLayoutEffect(() => {
    const from = last.current
    last.current = { shown, picked, view }
    if (idOf(from.shown) === idOf(shown)) return
    // The next one after an answer is picked by the page.
    const next = from.shown?.kind === 'hold' ? from.shown.nextKey : undefined
    const chosen = from.view !== view || (from.picked !== picked && picked !== next)
    if (!from.shown || !shown || chosen || shown.kind === 'batch') {
      left.current = false
      pause.end()
      return
    }
    if (shown.kind === 'hold') {
      left.current = shown.answerKey !== null && !isOwnAnswer(shown.answerKey)
      pause.end()
      return
    }
    if (from.shown.kind === 'item') {
      const { answerKey } = from.shown
      left.current = !busy && (answerKey === null || !isOwnAnswer(answerKey))
    } else if (from.shown.kind === 'batch') {
      left.current = !busy
    }
    if (!left.current) return
    pause.start(stage.current)
    if (shown.kind !== 'item') return
    left.current = false
    pause.say(shown.title)
  }, [shown, picked, view, busy, stage, pause])
  useLayoutEffect(() => () => pause.end(), [pause])

  const handlers = useMemo(
    () => pauseHandlers((target) => !target.closest('.k-ov-narrow-bar'), pause),
    [pause],
  )
  const dropsKey = useCallback(
    (action: HomeKeyAction, event: KeyboardEvent) =>
      ON_SHOWN.has(action.type) && pause.dropsKey(event.key, event.repeat),
    [pause],
  )
  return useMemo(() => ({ handlers, pause, dropsKey }), [handlers, pause, dropsKey])
}
