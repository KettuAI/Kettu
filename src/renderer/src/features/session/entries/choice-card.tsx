import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentId, PendingQuestion } from '@shared/thread'
import type { ExperimentLabels } from '@renderer/components/affect/experiment-card'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'

/** What every question card shares: the agent's mark, the waiting tag and the last row's words. */
export function useChoiceCard(
  sessionId: string,
  override?: { agentId?: AgentId | null; hostId?: string | null },
) {
  const { t } = useTranslation('session')
  const sessionAgentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const sessionHostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const agentId = override?.agentId !== undefined ? override.agentId : sessionAgentId
  const hostId = override?.hostId !== undefined ? override.hostId : sessionHostId
  // A Bot's session asks as the Bot: its avatar and name in the agent's place (unless overridden for an escalated work card).
  const botRef = useSessionsStore((s) =>
    override?.agentId !== undefined ? null : (s.byId[sessionId]?.bot ?? null),
  )
  const bot = useBotsStore((s) => (botRef ? s.byId[botRef.botId] : undefined))
  const botName = bot?.name ?? botRef?.botName ?? null
  const labels = useMemo<Partial<ExperimentLabels>>(
    () => ({
      pickOne: t('question.hint.one'),
      pickAny: t('question.hint.any'),
      picked: (count) => t('question.picked', { count }),
      ownAnswer: t('question.ownAnswer'),
      typing: t('question.typing'),
    }),
    [t],
  )
  return {
    botName,
    kind: 'choice' as const,
    className: 'ks-question',
    mark: bot ? (
      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={16} />
    ) : agentId ? (
      <AgentMark agent={agentId} size={16} hostId={hostId} />
    ) : undefined,
    status: { label: t('question.asksYou'), tone: 'amber' as const },
    lead: null,
    trigger: 'click' as const,
    defaultOpen: true,
    closeOnOutside: false,
    labels,
  }
}

export function hintOf(
  t: ReturnType<typeof useTranslation<'session'>>['t'],
  question: PendingQuestion,
): string {
  if (question.secret) return t('question.secretHint')
  if (question.options.length === 0) return t('question.typing')
  if (question.multiSelect)
    return t(question.allowsText ? 'question.hint.anyOrOwn' : 'question.hint.any')
  return t(question.allowsText ? 'question.hint.oneOrOwn' : 'question.hint.one')
}
