// Pure key and Resolved History record builders moved out of overview-page.tsx to stay under the
// file-size cap.

import { useCallback, type Dispatch, type SetStateAction } from 'react'
import type { TFunction } from 'i18next'
import type { BotDeliveryAction } from '@shared/bot-delivery'
import type { BotRequest } from '@shared/bots'
import type { HomeTagTone } from '@shared/home-inbox'
import { toast } from '@renderer/components/ui/toast'
import { deliveryBaseName } from '@renderer/features/bots/bot-tasks'
import { blockingFactsOf } from './home-helpers'
import type {
  InboxEntryItem,
  InboxRequestItem,
  InboxSuggestionItem,
  SettledOutcome,
} from './inbox-model'
import type { AnsweredHold } from './home-blocking-detail'
import { refreshSessionRequests } from './use-inbox-requests'
import type { DoneBlockingItem } from './use-overview'

export type PinnedReview =
  | { kind: 'blocking'; item: InboxEntryItem; index: number; doneKey?: string }
  | { kind: 'bot_delivery'; request: BotRequest; doneKey?: string }

export interface PartialNoteFailure {
  background?: boolean
  warningTitle?: string
  note?: string
}

export function messageKey(id: string): string {
  return `msg:${id}`
}

export function botDeliveryKey(id: string): string {
  return `bot-delivery:${id}`
}

export function buildBlockingDoneItem(params: {
  item: InboxEntryItem | InboxSuggestionItem
  resolved: SettledOutcome
  decisionAnswerText?: string | null
  note?: string
  tag: { label: string; tone: HomeTagTone }
  remoteHost: string | null
  t: TFunction<'overview'>
  now?: number
}): DoneBlockingItem {
  const { item, resolved, decisionAnswerText, note, tag, remoteHost, t, now = Date.now() } = params
  const answerLabel =
    decisionAnswerText ??
    (resolved.kind === 'denied'
      ? t('inbox.answered.denied')
      : resolved.kind === 'allowed'
        ? t('inbox.answered.allowed')
        : t('inbox.answered.answered'))
  const facts =
    item.source === 'entry' && item.requestKind === 'permission'
      ? blockingFactsOf(item, remoteHost, {
          command: t('home.facts.command'),
          directory: t('home.facts.directory'),
          target: t('home.facts.target'),
          host: t('home.facts.host'),
        })
      : undefined
  return {
    key: `done-blocking:${item.key}:${now}`,
    sessionId: item.sessionId,
    taskId: item.summary.task?.taskId ?? null,
    projectPath: item.projectPath,
    hostId: item.hostId,
    agentId: item.agentId,
    agentHostId: item.agentHostId,
    botId: item.summary.bot?.botId ?? null,
    title: item.title,
    taskTitle: item.subtitleSession,
    note,
    tagLabel: tag.label,
    tagTone: tag.tone,
    askedAt: item.askedAt,
    answeredAt: now,
    answerLabel,
    declined: resolved.kind === 'denied',
    facts: facts && facts.length > 0 ? facts : undefined,
  }
}

export function botDeliveryAnswerLabel(
  req: BotRequest,
  action: BotDeliveryAction,
  t: TFunction<'overview'>,
): string {
  if (action === 'merge') {
    return req.delivery?.base
      ? t('workbench.stage.botDeliveryMerge', { base: deliveryBaseName(req.delivery.base) })
      : t('workbench.stage.botDeliveryMergeAny')
  }
  if (action === 'push_pr') return t('workbench.stage.botDeliveryPushPr')
  if (action === 'discard') return t('workbench.stage.botDeliveryDiscard')
  if (action === 'continue') return t('workbench.stage.botDeliveryContinue')
  return t('workbench.stage.botDeliveryDone')
}

export function buildBotDeliveryDoneItem(params: {
  request: BotRequest
  action: BotDeliveryAction
  note?: string
  t: TFunction<'overview'>
  now?: number
}): DoneBlockingItem {
  const { request, action, note, t, now = Date.now() } = params
  return {
    key: `done-bot-delivery:${request.id}:${now}`,
    sessionId: request.sessionId,
    taskId: null,
    projectPath: request.projectPath,
    hostId: request.targetHostId ?? null,
    agentId: request.agentId,
    agentHostId: request.targetHostId ?? null,
    botId: request.botId,
    title: request.delivery?.summary || request.title,
    taskTitle: request.projectName,
    note,
    tagLabel: t('workbench.stage.botDeliveryTag'),
    tagTone: 'info',
    askedAt: request.delivery?.reportedAt ?? request.endedAt ?? request.updatedAt,
    answeredAt: now,
    answerLabel: botDeliveryAnswerLabel(request, action, t),
    declined: action === 'discard',
  }
}

export function splicePinnedBlocking(
  ordered: readonly InboxRequestItem[],
  answeredHold: AnsweredHold | null,
  pinned: PinnedReview | null,
): readonly InboxRequestItem[] {
  const held = answeredHold?.item
    ? { item: answeredHold.item, index: answeredHold.index }
    : pinned?.kind === 'blocking'
      ? { item: pinned.item, index: pinned.index }
      : null
  if (!held || ordered.some((item) => item.key === held.item.key)) return ordered
  const next = [...ordered]
  next.splice(Math.max(0, Math.min(held.index, next.length)), 0, held.item)
  return next
}

export function splicePinnedBotDelivery<
  T extends { key: string; askedAt: number; request: BotRequest },
>(list: readonly T[], pinned: PinnedReview | null): readonly T[] {
  if (pinned?.kind !== 'bot_delivery') return list
  const key = botDeliveryKey(pinned.request.id)
  if (list.some((e) => e.key === key)) return list
  const req = pinned.request
  return [
    { key, askedAt: req.delivery?.reportedAt ?? req.endedAt ?? req.updatedAt, request: req } as T,
    ...list,
  ]
}

export function pinnedReviewKey(pinned: PinnedReview | null): string | null {
  if (!pinned) return null
  return pinned.kind === 'blocking' ? pinned.item.key : botDeliveryKey(pinned.request.id)
}

export function makeBlockingAnsweredHold(params: {
  item: InboxEntryItem | InboxSuggestionItem
  index: number
  outcome: SettledOutcome
  orderedLiveBlocking: readonly InboxRequestItem[]
  pendingBotDeliveries: readonly { key: string }[]
  firstOpenMessageId: string | null
}): AnsweredHold {
  const { item, index, outcome, orderedLiveBlocking, pendingBotDeliveries, firstOpenMessageId } =
    params
  const rest = orderedLiveBlocking.filter((c) => c.key !== item.key)
  const nextKey =
    rest[index]?.key ??
    rest[0]?.key ??
    pendingBotDeliveries[0]?.key ??
    (firstOpenMessageId ? messageKey(firstOpenMessageId) : null)
  return {
    key: item.key,
    item,
    index,
    targets: [
      { sessionId: item.sessionId, sessionTitle: item.subtitleSession, hostId: item.hostId },
    ],
    initialTargetCount: 1,
    notifiedSessionIds: [],
    undoFailure: null,
    outcome,
    nextKey,
    startedAt: Date.now(),
  }
}

export function useOverviewApprovalPin(opts: {
  pinned: PinnedReview | null
  setPinned: Dispatch<SetStateAction<PinnedReview | null>>
  orderedLiveBlocking: readonly InboxRequestItem[]
  pendingBotDeliveries: readonly { key: string }[]
  firstOpenMessageId: string | null
  blockingTagOf: (item: InboxRequestItem) => { label: string; tone: HomeTagTone }
  hostName: (hostId: string | null) => string | null
  recordDoneBlocking: (item: DoneBlockingItem) => void
  updateDoneBlockingNote: (key: string, note: string) => void
  startBlockingHold: (hold: AnsweredHold) => void
  clearLastActed: () => void
  nextReviewKeyAfter: (excludeKey: string) => string | null
  setPicked: (tab: 'open' | 'review' | 'done', key: string | null) => void
  t: TFunction<'overview'>
}) {
  const {
    pinned,
    setPinned,
    orderedLiveBlocking,
    pendingBotDeliveries,
    firstOpenMessageId,
    blockingTagOf,
    hostName,
    recordDoneBlocking,
    updateDoneBlockingNote,
    startBlockingHold,
    clearLastActed,
    nextReviewKeyAfter,
    setPicked,
    t,
  } = opts

  const pinBlocking = useCallback(
    (item: InboxEntryItem) => {
      const index = Math.max(
        0,
        orderedLiveBlocking.findIndex((c) => c.key === item.key),
      )
      setPinned({ kind: 'blocking', item, index })
    },
    [orderedLiveBlocking, setPinned],
  )

  const finishBlocking = useCallback(
    (
      item: InboxEntryItem,
      hint: 'allowed' | 'denied',
      flags?: {
        note?: string
        partial?: boolean
        background?: boolean
        warningTitle?: string
      },
    ) => {
      const idx =
        pinned?.kind === 'blocking' && pinned.item.key === item.key
          ? pinned.index
          : Math.max(
              0,
              orderedLiveBlocking.findIndex((c) => c.key === item.key),
            )
      refreshSessionRequests(item.sessionId)
      const resolved: SettledOutcome = { kind: hint, deviceName: null }
      const done = buildBlockingDoneItem({
        item,
        resolved,
        note: flags?.partial ? undefined : flags?.note,
        tag: blockingTagOf(item),
        remoteHost: item.hostId !== null ? hostName(item.hostId) : null,
        t,
      })
      recordDoneBlocking(done)
      if (flags?.partial) {
        if (flags.background) {
          if (flags.warningTitle) {
            toast(flags.warningTitle, undefined, { tone: 'warning', description: flags.note })
          }
          return
        }
        setPinned({ kind: 'blocking', item, index: idx, doneKey: done.key })
        return
      }
      clearLastActed()
      if (flags?.background) return
      setPinned(null)
      startBlockingHold(
        makeBlockingAnsweredHold({
          item,
          index: idx,
          outcome: resolved,
          orderedLiveBlocking,
          pendingBotDeliveries,
          firstOpenMessageId,
        }),
      )
    },
    [
      pinned,
      orderedLiveBlocking,
      pendingBotDeliveries,
      firstOpenMessageId,
      blockingTagOf,
      hostName,
      recordDoneBlocking,
      setPinned,
      clearLastActed,
      startBlockingHold,
      t,
    ],
  )

  const finishBotDelivery = useCallback(
    (
      req: BotRequest,
      action: BotDeliveryAction,
      note?: string,
      partial?: boolean,
      failure?: PartialNoteFailure,
    ) => {
      const done = buildBotDeliveryDoneItem({
        request: req,
        action,
        note: partial ? undefined : note,
        t,
      })
      recordDoneBlocking(done)
      if (partial) {
        if (failure?.background) {
          if (failure.warningTitle) {
            toast(failure.warningTitle, undefined, { tone: 'warning', description: failure.note })
          }
          return
        }
        setPinned({ kind: 'bot_delivery', request: req, doneKey: done.key })
        return
      }
      toast(botDeliveryAnswerLabel(req, action, t))
      if (failure?.background) return
      const nextKey = nextReviewKeyAfter(botDeliveryKey(req.id))
      setPinned(null)
      if (nextKey) setPicked('review', nextKey)
    },
    [nextReviewKeyAfter, recordDoneBlocking, setPicked, setPinned, t],
  )

  const finishPartialNote = useCallback(
    (note?: string) => {
      const key = pinnedReviewKey(pinned)
      if (note && pinned?.doneKey) updateDoneBlockingNote(pinned.doneKey, note)
      const nextKey = key ? nextReviewKeyAfter(key) : null
      setPinned(null)
      if (note) toast(t('home.replySentToast'))
      if (nextKey) setPicked('review', nextKey)
    },
    [nextReviewKeyAfter, pinned, setPicked, setPinned, t, updateDoneBlockingNote],
  )

  return { pinBlocking, finishBlocking, finishBotDelivery, finishPartialNote }
}
