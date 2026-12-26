// Pure key and Resolved History record builders moved out of overview-page.tsx to stay under the
// file-size cap.

import type { TFunction } from 'i18next'
import type { BotDeliveryAction } from '@shared/bot-delivery'
import type { BotRequest } from '@shared/bots'
import type { HomeTagTone } from '@shared/home-inbox'
import { deliveryBaseName } from '@renderer/features/bots/bot-tasks'
import { blockingFactsOf } from './home-helpers'
import type { InboxEntryItem, InboxSuggestionItem, SettledOutcome } from './inbox-model'
import type { DoneBlockingItem } from './use-overview'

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
