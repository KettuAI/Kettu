import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { BotRequest, BotView } from '@shared/bots'
import { useBotChatOfSession } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { resolveBotRequestSource, type ResolvedBotRequestSource } from './bot-tasks'

/**
 * Resolves a Bot request's historical source (originating chat, handing-off Bot or normal session,
 * channel, routine, webhook, or mention) consistently across work history rows and task details.
 */
export function useBotRequestSource(
  bot: BotView,
  request: Pick<BotRequest, 'source'>,
  variant: 'record' | 'detail' = 'detail',
): ResolvedBotRequestSource {
  const { t } = useTranslation('bots')
  const source = request.source
  // The chat it came from may be one the view leaves out; `bot` has it once it is loaded.
  useBotChatOfSession(bot, source.kind === 'main' ? source.sessionId : null)
  const sourceSession = useSessionsStore((s) =>
    source.sessionId ? s.byId[source.sessionId] : undefined,
  )
  const botsById = useBotsStore((s) => (source.kind === 'handoff' ? s.byId : undefined))
  const handoffRequestBotId = useBotsStore((s) => {
    if (source.kind !== 'handoff' || !source.sessionId) return undefined
    for (const item of Object.values(s.requestsById)) {
      if (item.sessionId === source.sessionId) return item.botId
    }
    return undefined
  })
  const routine = useRoutinesStore((s) =>
    source.kind === 'routine' && source.routineId ? s.byId[source.routineId] : undefined,
  )

  return useMemo(() => {
    const sessionsById =
      source.sessionId && sourceSession ? { [source.sessionId]: sourceSession } : undefined
    const routinesById =
      source.kind === 'routine' && source.routineId && routine
        ? { [source.routineId]: routine }
        : undefined
    const requestsById =
      source.kind === 'handoff' && source.sessionId && handoffRequestBotId
        ? {
            [source.sessionId]: {
              botId: handoffRequestBotId,
              sessionId: source.sessionId,
            },
          }
        : undefined
    return resolveBotRequestSource(
      request,
      {
        bot,
        botsById,
        sessionsById,
        routinesById,
        requestsById,
      },
      { t, variant },
    )
  }, [bot, botsById, handoffRequestBotId, request, routine, source, sourceSession, t, variant])
}
